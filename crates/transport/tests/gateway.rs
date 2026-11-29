use std::{io, net::SocketAddr, time::Duration};

use iroh::{Endpoint, endpoint::presets};
use t3_code_ls_transport::{
    Admission, Forwarder, GATEWAY_ALPN, GatewayAdmission, GatewayClient, GatewayFile,
    GatewayTarget, Host, HostConfig, Limits, Network, SecretKey,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    time::timeout,
};

fn local() -> SocketAddr {
    "127.0.0.1:0".parse().unwrap()
}

fn target(environment: &str) -> GatewayTarget {
    GatewayTarget::new(SecretKey::generate().public(), environment.into()).unwrap()
}

async fn exchange(socket: &mut TcpStream, backend: u8, request: &[u8]) {
    socket.write_all(request).await.unwrap();
    let mut response = vec![0; request.len() + 1];
    socket.read_exact(&mut response).await.unwrap();
    assert_eq!(response[0], backend);
    assert_eq!(&response[1..], request);
}

async fn serve_echo(listener: TcpListener, marker: u8) {
    loop {
        let (mut socket, _) = listener.accept().await.unwrap();
        tokio::spawn(async move {
            socket.write_u8(marker).await.unwrap();
            let (mut reader, mut writer) = socket.split();
            if tokio::io::copy(&mut reader, &mut writer).await.is_ok() {
                let _ = writer.shutdown().await;
            }
        });
    }
}

async fn assert_gone(socket: &mut TcpStream) {
    match socket.read_u8().await {
        Err(err)
            if matches!(
                err.kind(),
                io::ErrorKind::UnexpectedEof
                    | io::ErrorKind::ConnectionReset
                    | io::ErrorKind::ConnectionAborted
                    | io::ErrorKind::BrokenPipe
            ) => {}
        other => panic!("unexpected response after closure: {other:?}"),
    }
}

#[tokio::test]
async fn two_targets_share_one_quic_connection_and_isolate_lifetimes() {
    timeout(Duration::from_secs(20), async {
        let a = target("local environment");
        let b = target("second-環境");
        let backend_a = TcpListener::bind(local()).await.unwrap();
        let backend_b = TcpListener::bind(local()).await.unwrap();
        let addr_a = backend_a.local_addr().unwrap();
        let addr_b = backend_b.local_addr().unwrap();
        let echo_a = tokio::spawn(serve_echo(backend_a, b'A'));
        let echo_b = tokio::spawn(serve_echo(backend_b, b'B'));
        let key = SecretKey::generate();
        let peer = key.public();
        let targets = [(a.clone(), addr_a), (b.clone(), addr_b)];
        let admission = Admission::new();
        admission.grant(peer);
        let routes = GatewayAdmission::default();
        let grant_all = || routes.replace(targets.clone(), [(peer, vec![a.clone(), b.clone()])]);
        assert!(grant_all().unwrap());
        let host = Host::bind(
            SecretKey::generate(),
            Network::Loopback,
            HostConfig::new(addr_a, admission.clone()).with_gateway(routes.clone()),
        )
        .await
        .unwrap();
        let gateway = GatewayClient::bind(
            key.clone(),
            Network::Loopback,
            host.addr(),
            Limits::default(),
        )
        .await
        .unwrap();
        let listed = gateway.targets().await.unwrap();
        assert_eq!(listed.targets.len(), 2);
        assert!(listed.targets.contains(&a) && listed.targets.contains(&b));

        let fa = gateway.listen(a.clone(), local()).await.unwrap();
        let fb = gateway.listen(b.clone(), local()).await.unwrap();
        let mut sa = TcpStream::connect(fa.local_addr()).await.unwrap();
        let mut sb = TcpStream::connect(fb.local_addr()).await.unwrap();
        tokio::join!(
            exchange(&mut sa, b'A', b"Authorization: Bearer from-phone"),
            exchange(&mut sb, b'B', b"DPoP: from-phone"),
        );
        assert_eq!(host.stats().gateway_connections, 1);
        assert_eq!(host.stats().backend_attempts, 2);
        assert!(!grant_all().unwrap());
        assert_eq!(gateway.targets().await.unwrap().revision, listed.revision);
        gateway.network_changed().await;
        sa.write_all(b"a after refresh").await.unwrap();
        sb.write_all(b"b after refresh").await.unwrap();
        let mut received = [0; 15];
        sa.read_exact(&mut received).await.unwrap();
        assert_eq!(&received, b"a after refresh");
        sb.read_exact(&mut received).await.unwrap();
        assert_eq!(&received, b"b after refresh");

        let wrong = GatewayTarget::new(b.endpoint, "wrong environment".into()).unwrap();
        let invalid = gateway.listen(wrong, local()).await.unwrap();
        let mut denied = TcpStream::connect(invalid.local_addr()).await.unwrap();
        denied
            .write_all(b"must not be read by a backend")
            .await
            .unwrap();
        assert_gone(&mut denied).await;
        assert_eq!(host.stats().backend_attempts, 2);
        invalid.shutdown().await.unwrap();

        assert!(
            routes
                .replace(targets.clone(), [(peer, vec![b.clone()])])
                .unwrap()
        );
        assert!(grant_all().unwrap());
        assert_gone(&mut sa).await;
        sb.write_all(b"healthy").await.unwrap();
        let mut received = [0; 7];
        sb.read_exact(&mut received).await.unwrap();
        assert_eq!(&received, b"healthy");

        let mut reopened = TcpStream::connect(fa.local_addr()).await.unwrap();
        exchange(&mut reopened, b'A', b"new stream").await;
        fa.shutdown().await.unwrap();
        assert_gone(&mut reopened).await;
        sb.shutdown().await.unwrap();
        assert_gone(&mut sb).await;
        assert_eq!(host.stats().gateway_connections, 1);
        assert_eq!(host.stats().backend_attempts, 3);

        let direct = Forwarder::bind(
            key,
            Network::Loopback,
            host.addr(),
            local(),
            Limits::default(),
        )
        .await
        .unwrap();
        exchange(
            &mut TcpStream::connect(direct.local_addr()).await.unwrap(),
            b'A',
            b"legacy connect/1",
        )
        .await;
        direct.shutdown().await.unwrap();

        admission.revoke(peer);
        assert!(gateway.targets().await.is_err());
        gateway.shutdown().await;
        assert!(gateway.listen(b, local()).await.is_err());
        fb.shutdown().await.unwrap();
        host.shutdown().await.unwrap();
        echo_a.abort();
        echo_b.abort();
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn malformed_stalled_and_ungranted_requests_skip_the_backend() {
    timeout(Duration::from_secs(12), async {
        let backend = TcpListener::bind(local()).await.unwrap();
        let key = SecretKey::generate();
        let without_grant = SecretKey::generate();
        let admission = Admission::new();
        admission.grant(key.public());
        admission.grant(without_grant.public());
        let a = target("known");
        let routes = GatewayAdmission::default();
        let addr = backend.local_addr().unwrap();
        routes
            .replace([(a.clone(), addr)], [(key.public(), vec![a])])
            .unwrap();
        let mut host_config = HostConfig::new(addr, admission).with_gateway(routes);
        host_config.limits.connect_timeout = Duration::from_millis(600);
        let host = Host::bind(SecretKey::generate(), Network::Loopback, host_config)
            .await
            .unwrap();
        for caller in [without_grant, SecretKey::generate()] {
            let denied =
                GatewayClient::bind(caller, Network::Loopback, host.addr(), Limits::default())
                    .await
                    .unwrap();
            assert!(denied.targets().await.is_err());
            denied.shutdown().await;
        }
        let raw = Endpoint::builder(presets::Minimal)
            .clear_ip_transports()
            .bind_addr(local())
            .unwrap()
            .secret_key(key)
            .bind()
            .await
            .unwrap();
        let conn = raw.connect(host.addr(), GATEWAY_ALPN).await.unwrap();
        let (mut malformed, mut response) = conn.open_bi().await.unwrap();
        malformed.write_all(&[238]).await.unwrap();
        assert_eq!(response.read_u8().await.unwrap(), 2);
        let (mut stalled, mut response) = conn.open_bi().await.unwrap();
        stalled.write_all(&[2]).await.unwrap();
        assert!(response.read_u8().await.is_err());
        assert_eq!(host.stats().backend_attempts, 0);
        raw.close().await;
        host.shutdown().await.unwrap();
    })
    .await
    .unwrap();
}

#[test]
fn failed_file_reload_preserves_last_complete_policy() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("gateway.json");
    let peer = SecretKey::generate().public();
    let a = target("not a UUID");
    let admission = Admission::new();
    admission.grant(peer);
    let routes = GatewayAdmission::default();
    let valid = serde_json::json!({
        "targets": [{"endpoint":a.endpoint,"environment":a.environment,"port":3773}],
        "callers": [{"peer":peer,"targets":[{"endpoint":a.endpoint,"environment":a.environment}]}],
    });
    std::fs::write(&path, valid.to_string()).unwrap();
    let file = GatewayFile::load(path.clone(), routes, admission).unwrap();
    assert!(!file.reload().unwrap());
    std::fs::write(&path, "{").unwrap();
    assert!(file.reload().is_err());
    let mut remapped = valid.clone();
    remapped["targets"][0]["port"] = serde_json::json!(3780);
    std::fs::write(&path, remapped.to_string()).unwrap();
    assert!(file.reload().is_err());
    std::fs::write(path, valid.to_string()).unwrap();
    assert!(!file.reload().unwrap());
}

#[tokio::test]
async fn dropped_target_is_not_replayed_or_allowed_to_interrupt_its_sibling() {
    timeout(Duration::from_secs(12), async {
        let failing = TcpListener::bind(local()).await.unwrap();
        let healthy = TcpListener::bind(local()).await.unwrap();
        let failing_port = failing.local_addr().unwrap();
        let healthy_port = healthy.local_addr().unwrap();
        let healthy_backend = tokio::spawn(serve_echo(healthy, b'B'));
        let key = SecretKey::generate();
        let admission = Admission::new();
        admission.grant(key.public());
        let a = target("failure");
        let b = target("healthy");
        let routes = GatewayAdmission::default();
        routes
            .replace(
                [(a.clone(), failing_port), (b.clone(), healthy_port)],
                [(key.public(), vec![a.clone(), b.clone()])],
            )
            .unwrap();
        let host = Host::bind(
            SecretKey::generate(),
            Network::Loopback,
            HostConfig::new(healthy_port, admission).with_gateway(routes),
        )
        .await
        .unwrap();
        let gateway = GatewayClient::bind(key, Network::Loopback, host.addr(), Limits::default())
            .await
            .unwrap();
        gateway.targets().await.unwrap();
        let fa = gateway.listen(a, local()).await.unwrap();
        let fb = gateway.listen(b, local()).await.unwrap();

        let mut healthy_stream = TcpStream::connect(fb.local_addr()).await.unwrap();
        exchange(&mut healthy_stream, b'B', b"initial").await;
        let mut first = TcpStream::connect(fa.local_addr()).await.unwrap();
        first.write_all(b"original").await.unwrap();
        let (mut backend, _) = failing.accept().await.unwrap();
        let mut original = [0; 8];
        backend.read_exact(&mut original).await.unwrap();
        assert_eq!(&original, b"original");
        drop(backend);
        assert_gone(&mut first).await;
        drop(failing);

        let mut unavailable = TcpStream::connect(fa.local_addr()).await.unwrap();
        unavailable.write_all(b"unavailable").await.unwrap();
        assert_gone(&mut unavailable).await;
        healthy_stream.write_all(b"still open").await.unwrap();
        let mut received = [0; 10];
        healthy_stream.read_exact(&mut received).await.unwrap();
        assert_eq!(&received, b"still open");

        let recovered = TcpListener::bind(failing_port).await.unwrap();
        let mut fresh = TcpStream::connect(fa.local_addr()).await.unwrap();
        fresh.write_all(b"new").await.unwrap();
        fresh.shutdown().await.unwrap();
        let (mut backend, _) = recovered.accept().await.unwrap();
        let mut received = Vec::new();
        backend.read_to_end(&mut received).await.unwrap();
        assert_eq!(received, b"new");
        assert_eq!(host.stats().backend_attempts, 4);
        assert_eq!(host.stats().gateway_connections, 1);

        fa.shutdown().await.unwrap();
        fb.shutdown().await.unwrap();
        gateway.shutdown().await;
        host.shutdown().await.unwrap();
        healthy_backend.abort();
    })
    .await
    .unwrap();
}
