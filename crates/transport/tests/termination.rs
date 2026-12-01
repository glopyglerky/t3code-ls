#![cfg(unix)]

use std::{
    net::SocketAddr,
    os::unix::fs::PermissionsExt,
    path::Path,
    process::Stdio,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};

use iroh::{
    Endpoint, EndpointAddr,
    endpoint::{Connection, ConnectionError, presets},
};
use t3_code_ls_transport::{ALPN, SecretKey, load_or_create_identity};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
    process::{Child, ChildStderr, Command},
    task::JoinSet,
    time::timeout,
};

const START_LIMIT: Duration = Duration::from_secs(10);
const CLOSE_LIMIT: Duration = Duration::from_secs(3);

struct Process {
    child: Child,
    stderr: BufReader<ChildStderr>,
}

impl Process {
    async fn start(mut command: Command) -> (Self, serde_json::Value) {
        let mut child = command
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let mut stdout = BufReader::new(child.stdout.take().unwrap());
        let stderr = BufReader::new(child.stderr.take().unwrap());
        let mut line = String::new();
        timeout(START_LIMIT, stdout.read_line(&mut line))
            .await
            .expect("CLI did not become ready")
            .unwrap();
        let ready = serde_json::from_str(&line).expect("CLI did not report its listener");
        (Self { child, stderr }, ready)
    }

    fn signal(&self, signal: &str) {
        assert!(
            std::process::Command::new("/bin/kill")
                .args([signal, &self.child.id().unwrap().to_string()])
                .status()
                .unwrap()
                .success()
        );
    }

    async fn reload(&mut self, expected: &str) {
        self.signal("-HUP");
        let mut line = String::new();
        timeout(CLOSE_LIMIT, self.stderr.read_line(&mut line))
            .await
            .expect("SIGHUP policy reload was not reported")
            .unwrap();
        assert!(line.contains(expected), "unexpected policy result: {line}");
    }

    async fn stop(&mut self, connection: &Connection, signal: &str, role: &str) {
        let start = Instant::now();
        self.signal(signal);
        let reason = timeout(CLOSE_LIMIT, connection.closed())
            .await
            .expect("peer did not receive graceful QUIC close within three seconds");
        assert!(
            matches!(reason, ConnectionError::ApplicationClosed(_)),
            "peer must receive the owner's explicit close, got {reason:?}"
        );
        let closed_after = start.elapsed();
        let exit = timeout(CLOSE_LIMIT, self.child.wait())
            .await
            .expect("CLI did not complete shutdown")
            .unwrap();
        assert!(
            exit.success(),
            "normal termination must exit successfully: {exit}"
        );
        eprintln!(
            "{}",
            serde_json::json!({
                "role": role,
                "signal": signal,
                "peerCloseMs": closed_after.as_secs_f64() * 1000.0,
                "processExitMs": start.elapsed().as_secs_f64() * 1000.0,
                "explicitQuicClose": true
            })
        );
    }
}

async fn endpoint(key: SecretKey) -> Endpoint {
    Endpoint::builder(presets::Minimal)
        .clear_ip_transports()
        .bind_addr("127.0.0.1:0")
        .unwrap()
        .secret_key(key)
        .alpns(vec![ALPN.to_vec()])
        .bind()
        .await
        .unwrap()
}

async fn echo_backend() -> (SocketAddr, Arc<AtomicUsize>, JoinSet<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let count = Arc::new(AtomicUsize::new(0));
    let observed = count.clone();
    let mut tasks = JoinSet::new();
    tasks.spawn(async move {
        let mut clients = JoinSet::new();
        loop {
            tokio::select! {
                accepted = listener.accept() => {
                    let (socket, _) = accepted.unwrap();
                    observed.fetch_add(1, Ordering::SeqCst);
                    clients.spawn(async move {
                        let (mut read, mut write) = socket.into_split();
                        let _ = tokio::io::copy(&mut read, &mut write).await;
                    });
                }
                Some(_) = clients.join_next(), if !clients.is_empty() => {}
            }
        }
    });
    (address, count, tasks)
}

fn serve_command(identity: &Path, target: SocketAddr, grant: &str, policy_file: bool) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_t3-code-ls"));
    command.arg("serve").arg("--identity").arg(identity);
    command.args(["--target", &target.to_string(), "--loopback"]);
    command.args([
        if policy_file {
            "--allow-file"
        } else {
            "--allow"
        },
        grant,
    ]);
    command
}

async fn exchange(connection: &Connection, byte: u8) {
    timeout(START_LIMIT, async {
        let (mut send, mut recv) = connection.open_bi().await.unwrap();
        send.write_all(&[byte]).await.unwrap();
        send.finish().unwrap();
        let mut response = [0];
        recv.read_exact(&mut response).await.unwrap();
        assert_eq!(response, [byte]);
    })
    .await
    .unwrap();
}

async fn check_serve(signal: &str, policy_file: bool) {
    timeout(Duration::from_secs(30), async {
        let temp = tempfile::tempdir().unwrap();
        let identity = temp.path().join("host.key");
        let client_key = SecretKey::generate();
        let allowed = client_key.public().to_string();
        let policy = temp.path().join("allowed-peers");
        if policy_file {
            std::fs::write(&policy, format!("{allowed}\n")).unwrap();
            std::fs::set_permissions(&policy, std::fs::Permissions::from_mode(0o600)).unwrap();
        }
        let grant = if policy_file { policy.to_str().unwrap() } else { &allowed };
        let (target, calls, _backend) = echo_backend().await;
        let client = endpoint(client_key).await;
        let (mut child, ready) = Process::start(serve_command(&identity, target, grant, policy_file)).await;
        let address: EndpointAddr = serde_json::from_value(ready["endpoint"].clone()).unwrap();
        let first = timeout(START_LIMIT, client.connect(address.clone(), ALPN))
            .await.unwrap().unwrap();
        exchange(&first, b'a').await;
        if policy_file {
            std::fs::write(&policy, "invalid endpoint id\n").unwrap();
            child.reload("peer allowlist reload rejected").await;
            exchange(&first, b'b').await;
            std::fs::write(&policy, format!("{allowed}\n{}\n", SecretKey::generate().public())).unwrap();
            child.reload("peer allowlist reloaded").await;
            exchange(&first, b'c').await;
        }
        child.stop(&first, signal, if policy_file { "serve-policy" } else { "serve-explicit" }).await;
        let start = Instant::now();
        let (mut restarted, ready) = Process::start(serve_command(&identity, target, grant, policy_file)).await;
        let new_address: EndpointAddr = serde_json::from_value(ready["endpoint"].clone()).unwrap();
        assert_eq!(new_address.id, address.id, "restart must preserve the host identity");
        let second = timeout(CLOSE_LIMIT, client.connect(new_address, ALPN))
            .await.expect("fresh connection stalled after graceful close").unwrap();
        exchange(&second, b'd').await;
        assert!(start.elapsed() < CLOSE_LIMIT, "same-identity restart was not prompt");
        assert_eq!(calls.load(Ordering::SeqCst), if policy_file { 4 } else { 2 },
            "only explicit requests may reach the backend");
        eprintln!("{}", serde_json::json!({"role":"serve", "restartRoundTripMs":start.elapsed().as_secs_f64()*1000.0, "backendRequests":calls.load(Ordering::SeqCst)}));
        restarted.stop(&second, signal, "serve-restarted").await;
        client.close().await;
    })
    .await
    .unwrap();
}

fn forward_command(identity: &Path, remote: &EndpointAddr) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_t3-code-ls"));
    command.arg("forward").arg("--identity").arg(identity);
    command.args(["--remote", &remote.id.to_string(), "--loopback"]);
    for address in remote.ip_addrs() {
        command.args(["--address", &address.to_string()]);
    }
    command
}

async fn check_forward(signal: &str) {
    timeout(Duration::from_secs(30), async {
        let temp = tempfile::tempdir().unwrap();
        let identity = temp.path().join("forwarder.key");
        let expected_peer = load_or_create_identity(&identity).unwrap().public();
        let host = endpoint(SecretKey::generate()).await;
        let address = host.addr();
        for byte in [b'a', b'b'] {
            let start = Instant::now();
            let (mut child, ready) = Process::start(forward_command(&identity, &address)).await;
            assert_eq!(ready["endpoint_id"].as_str().unwrap(), expected_peer.to_string());
            let listen: SocketAddr = ready["listen"].as_str().unwrap().parse().unwrap();
            let accepting = host.clone();
            let mut exchanges = JoinSet::new();
            exchanges.spawn(async move {
                let connection = accepting.accept().await.unwrap().await.unwrap();
                assert_eq!(connection.remote_id(), expected_peer);
                let (mut send, mut recv) = connection.accept_bi().await.unwrap();
                let mut request = [0];
                recv.read_exact(&mut request).await.unwrap();
                assert_eq!(request, [byte]);
                send.write_all(&request).await.unwrap();
                send.finish().unwrap();
                connection
            });
            let mut socket = TcpStream::connect(listen).await.unwrap();
            socket.write_all(&[byte]).await.unwrap();
            let mut response = [0];
            timeout(START_LIMIT, socket.read_exact(&mut response)).await.unwrap().unwrap();
            assert_eq!(response, [byte]);
            let connection = exchanges.join_next().await.unwrap().unwrap();
            assert!(start.elapsed() < CLOSE_LIMIT, "same-identity forwarder start stalled");
            eprintln!("{}", serde_json::json!({"role":"forward", "roundTripMs":start.elapsed().as_secs_f64()*1000.0, "request":byte}));
            child.stop(&connection, signal, "forward").await;
        }
        host.close().await;
    })
    .await
    .unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn sigterm_serve_closes_established_peer_and_reconnects_promptly() {
    check_serve("-TERM", false).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn sigterm_policy_serve_keeps_sighup_and_closes_established_peer() {
    check_serve("-TERM", true).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn sigterm_forward_closes_established_peer_and_reconnects_promptly() {
    check_forward("-TERM").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ctrl_c_policy_serve_still_closes_established_peer() {
    check_serve("-INT", true).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ctrl_c_forward_still_closes_established_peer() {
    check_forward("-INT").await;
}
