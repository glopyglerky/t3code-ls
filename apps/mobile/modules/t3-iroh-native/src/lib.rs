#![forbid(unsafe_code)]

use std::{
    net::{Ipv4Addr, SocketAddr},
    sync::{Arc, Mutex, OnceLock},
    time::Duration,
};
use t3_code_ls_core::connection::{retry_delay_ms, session_loss_retry_delay_ms};
use t3_code_ls_transport::{
    EndpointAddr, EndpointId, Forwarder, GatewayClient, GatewayForwarder, GatewayTarget, Limits,
    Network, RelayUrl, SecretKey,
};
use tokio::runtime::{Builder, Runtime};

uniffi::setup_scaffolding!();

#[derive(Debug, thiserror::Error, uniffi::Error)]
pub enum TunnelError {
    #[error("Invalid Iroh device identity")]
    InvalidIdentity,
    #[error("Invalid Iroh route")]
    InvalidRoute,
    #[error("Iroh runtime is unavailable")]
    Runtime,
    #[error("Iroh tunnel could not be started or stopped")]
    Transport,
}

fn device_key(bytes: &[u8]) -> Result<SecretKey, TunnelError> {
    Ok(SecretKey::from_bytes(
        bytes.try_into().map_err(|_| TunnelError::InvalidIdentity)?,
    ))
}

#[uniffi::export]
pub fn device_endpoint_id(secret_key: Vec<u8>) -> Result<String, TunnelError> {
    Ok(device_key(&secret_key)?.public().to_string())
}

#[uniffi::export]
pub fn connection_retry_delay(failure_count: u32, random: f64, first_loss: bool) -> Option<u32> {
    if !(0.0..=1.0).contains(&random) {
        return None;
    }
    let millis = if first_loss {
        session_loss_retry_delay_ms(random)
    } else {
        retry_delay_ms(failure_count, random)
    };
    u32::try_from(millis).ok()
}

fn runtime() -> Result<&'static Runtime, TunnelError> {
    static RUNTIME: OnceLock<Result<Runtime, std::io::Error>> = OnceLock::new();
    RUNTIME
        .get_or_init(|| {
            Builder::new_multi_thread()
                .worker_threads(2)
                .enable_all()
                .build()
        })
        .as_ref()
        .map_err(|_| TunnelError::Runtime)
}

fn peer_route(
    remote: String,
    addresses: Vec<String>,
    relay: Option<String>,
) -> Result<(Network, EndpointAddr), TunnelError> {
    let peer = remote
        .parse::<EndpointId>()
        .map_err(|_| TunnelError::InvalidRoute)?;
    if addresses.len() > 16 {
        return Err(TunnelError::InvalidRoute);
    }
    let use_discovery = addresses.is_empty() && relay.is_none();
    let mut remote = EndpointAddr::new(peer);
    for address in addresses {
        remote = remote.with_ip_addr(
            address
                .parse::<SocketAddr>()
                .map_err(|_| TunnelError::InvalidRoute)?,
        );
    }
    let network = match relay {
        Some(relay) => {
            let relay: RelayUrl = relay.parse().map_err(|_| TunnelError::InvalidRoute)?;
            remote = remote.with_relay_url(relay.clone());
            Network::Relays(vec![relay])
        }
        None if use_discovery => Network::Public,
        None => Network::Direct,
    };
    Ok((network, remote))
}

#[derive(uniffi::Object)]
pub struct IrohTunnel {
    forwarder: Mutex<Option<Forwarder>>,
}

#[uniffi::export]
impl IrohTunnel {
    #[uniffi::constructor]
    pub fn open(
        secret_key: Vec<u8>,
        remote: String,
        addresses: Vec<String>,
        relay: Option<String>,
    ) -> Result<Arc<Self>, TunnelError> {
        let secret = device_key(&secret_key)?;
        let (network, remote) = peer_route(remote, addresses, relay)?;
        let forwarder = runtime()?
            .block_on(Forwarder::bind(
                secret,
                network,
                remote,
                SocketAddr::from((Ipv4Addr::LOCALHOST, 0)),
                Limits::default(),
            ))
            .map_err(|_| TunnelError::Transport)?;
        Ok(Arc::new(Self {
            forwarder: Mutex::new(Some(forwarder)),
        }))
    }

    pub fn port(&self) -> Result<Option<u16>, TunnelError> {
        let forwarder = self.forwarder.lock().map_err(|_| TunnelError::Runtime)?;
        Ok(forwarder
            .as_ref()
            .map(|forwarder| forwarder.local_addr().port()))
    }

    pub fn network_changed(&self) -> Result<(), TunnelError> {
        let forwarder = self.forwarder.lock().map_err(|_| TunnelError::Runtime)?;
        if let Some(forwarder) = forwarder.as_ref() {
            runtime()?.block_on(forwarder.network_changed());
        }
        Ok(())
    }

    pub fn close(&self) -> Result<(), TunnelError> {
        let forwarder = self
            .forwarder
            .lock()
            .map_err(|_| TunnelError::Runtime)?
            .take();
        if let Some(forwarder) = forwarder {
            runtime()?
                .block_on(forwarder.shutdown())
                .map_err(|_| TunnelError::Transport)?;
        }
        Ok(())
    }
}

#[derive(Clone, uniffi::Record)]
pub struct ListedGatewayTarget {
    pub endpoint: String,
    pub environment: String,
}

#[derive(uniffi::Object)]
pub struct IrohGateway {
    client: Arc<GatewayClient>,
    listed: Vec<ListedGatewayTarget>,
}

fn as_listed(targets: Vec<GatewayTarget>) -> Vec<ListedGatewayTarget> {
    targets
        .into_iter()
        .map(|target| ListedGatewayTarget {
            endpoint: target.endpoint.to_string(),
            environment: target.environment,
        })
        .collect()
}

#[uniffi::export]
impl IrohGateway {
    #[uniffi::constructor]
    pub async fn connect(
        secret_key: Vec<u8>,
        remote: String,
        addresses: Vec<String>,
        relay: Option<String>,
    ) -> Result<Arc<Self>, TunnelError> {
        let key = device_key(&secret_key)?;
        let (network, remote) = peer_route(remote, addresses, relay)?;
        runtime()?
            .spawn(async move {
                let limits = Limits::default();
                let (client, listed) = tokio::time::timeout(Duration::from_secs(60), async {
                    let client = GatewayClient::bind(key, network, remote, limits).await?;
                    let listed = as_listed(client.targets().await?.targets);
                    Ok::<_, t3_code_ls_transport::BridgeError>((client, listed))
                })
                .await
                .map_err(|_| TunnelError::Transport)?
                .map_err(|_| TunnelError::Transport)?;
                Ok(Arc::new(Self {
                    client: Arc::new(client),
                    listed,
                }))
            })
            .await
            .map_err(|_| TunnelError::Runtime)?
    }

    pub fn initial_targets(&self) -> Vec<ListedGatewayTarget> {
        self.listed.clone()
    }

    pub async fn refresh_targets(&self) -> Result<Vec<ListedGatewayTarget>, TunnelError> {
        let client = self.client.clone();
        runtime()?
            .spawn(async move {
                tokio::time::timeout(Duration::from_secs(45), client.targets())
                    .await
                    .map_err(|_| TunnelError::Transport)?
                    .map(|targets| as_listed(targets.targets))
                    .map_err(|_| TunnelError::Transport)
            })
            .await
            .map_err(|_| TunnelError::Runtime)?
    }

    pub async fn open_target(
        &self,
        endpoint: String,
        environment: String,
    ) -> Result<Arc<IrohGatewayTunnel>, TunnelError> {
        let endpoint = endpoint
            .parse::<EndpointId>()
            .map_err(|_| TunnelError::InvalidRoute)?;
        let target =
            GatewayTarget::new(endpoint, environment).map_err(|_| TunnelError::InvalidRoute)?;
        let client = self.client.clone();
        runtime()?
            .spawn(async move {
                let lease = client
                    .listen(target, SocketAddr::from((Ipv4Addr::LOCALHOST, 0)))
                    .await
                    .map_err(|_| TunnelError::Transport)?;
                Ok(Arc::new(IrohGatewayTunnel {
                    port: lease.local_addr().port(),
                    forwarder: Mutex::new(Some(lease)),
                }))
            })
            .await
            .map_err(|_| TunnelError::Runtime)?
    }

    pub async fn network_changed(&self) -> Result<(), TunnelError> {
        let client = self.client.clone();
        runtime()?
            .spawn(async move { client.network_changed().await })
            .await
            .map_err(|_| TunnelError::Runtime)
    }

    pub async fn close(&self) -> Result<(), TunnelError> {
        let client = self.client.clone();
        runtime()?
            .spawn(async move { client.shutdown().await })
            .await
            .map_err(|_| TunnelError::Runtime)
    }
}

#[derive(uniffi::Object)]
pub struct IrohGatewayTunnel {
    port: u16,
    forwarder: Mutex<Option<GatewayForwarder>>,
}

#[uniffi::export]
impl IrohGatewayTunnel {
    pub fn port(&self) -> u16 {
        self.port
    }

    pub async fn close(&self) -> Result<(), TunnelError> {
        let forwarder = self
            .forwarder
            .lock()
            .map_err(|_| TunnelError::Runtime)?
            .take();
        if let Some(forwarder) = forwarder {
            runtime()?
                .spawn(forwarder.shutdown())
                .await
                .map_err(|_| TunnelError::Runtime)?
                .map_err(|_| TunnelError::Transport)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retry_delay_accepts_upstream_jitter_and_caps_failures() {
        assert_eq!(connection_retry_delay(0, 0.5, false), Some(1_500));
        assert_eq!(connection_retry_delay(u32::MAX, 1.0, false), Some(300_000));
        assert_eq!(connection_retry_delay(0, 0.5, true), Some(188));
        assert_eq!(connection_retry_delay(0, f64::NAN, false), None);
        assert_eq!(connection_retry_delay(0, -0.1, true), None);
    }

    #[test]
    fn endpoint_id_matches_the_tunnel_key() {
        let key = vec![0x43; 32];
        let expected = device_key(&key).unwrap().public().to_string();
        assert_eq!(device_endpoint_id(key).unwrap(), expected);
        assert!(matches!(
            device_endpoint_id(vec![0; 31]),
            Err(TunnelError::InvalidIdentity)
        ));
    }

    #[test]
    fn invalid_peer_identity_is_rejected() {
        let key = vec![0x43; 32];
        let peer = String::from("not an endpoint ID");
        assert!(matches!(
            IrohTunnel::open(key, peer, Vec::new(), None),
            Err(TunnelError::InvalidRoute)
        ));
    }

    #[test]
    fn network_change_wakes_the_same_tunnel_and_preserves_live_streams() {
        use t3_code_ls_transport::{Admission, Host, HostConfig};
        use tokio::{
            io::{AsyncReadExt, AsyncWriteExt},
            net::{TcpListener, TcpStream},
            time::{Duration, timeout},
        };

        runtime().unwrap().block_on(async {
            timeout(Duration::from_secs(15), async {
                let loopback = SocketAddr::from((Ipv4Addr::LOCALHOST, 0));
                let backend = TcpListener::bind(loopback).await.unwrap();
                let key = SecretKey::generate();
                let admission = Admission::new();
                let host = Host::bind(
                    SecretKey::generate(),
                    Network::Loopback,
                    HostConfig::new(backend.local_addr().unwrap(), admission.clone()),
                )
                .await
                .unwrap();
                let forwarder = Forwarder::bind(
                    key.clone(),
                    Network::Loopback,
                    host.addr(),
                    loopback,
                    Limits::default(),
                )
                .await
                .unwrap();
                let local = forwarder.local_addr();
                let endpoint_id = forwarder.id();
                let tunnel = Arc::new(IrohTunnel {
                    forwarder: Mutex::new(Some(forwarder)),
                });

                let mut denied = TcpStream::connect(local).await.unwrap();
                let _ = denied.write_all(b"failed request").await;
                let mut byte = [0];
                assert!(matches!(denied.read(&mut byte).await, Ok(0) | Err(_)));
                assert_eq!(host.stats().rejected_peers, 1);
                assert_eq!(host.stats().backend_attempts, 0);
                assert!(admission.grant(key.public()));

                let wake = tunnel.clone();
                tokio::task::spawn_blocking(move || wake.network_changed())
                    .await
                    .unwrap()
                    .unwrap();
                assert_eq!(tunnel.port().unwrap(), Some(local.port()));
                assert_eq!(
                    tunnel.forwarder.lock().unwrap().as_ref().unwrap().id(),
                    endpoint_id
                );
                let mut connection = TcpStream::connect(local).await.unwrap();
                connection.write_all(b"first").await.unwrap();
                let (mut service, _) = backend.accept().await.unwrap();
                let mut request = [0; 5];
                service.read_exact(&mut request).await.unwrap();
                assert_eq!(&request, b"first");
                service.write_all(b"ready").await.unwrap();
                connection.read_exact(&mut request).await.unwrap();
                assert_eq!(&request, b"ready");

                let wake = tunnel.clone();
                tokio::task::spawn_blocking(move || wake.network_changed())
                    .await
                    .unwrap()
                    .unwrap();
                connection.write_all(b"after").await.unwrap();
                service.read_exact(&mut request).await.unwrap();
                assert_eq!(&request, b"after");
                service.write_all(b"alive").await.unwrap();
                connection.read_exact(&mut request).await.unwrap();
                assert_eq!(&request, b"alive");
                assert_eq!(tunnel.port().unwrap(), Some(local.port()));
                assert_eq!(host.stats().backend_attempts, 1);

                tokio::task::spawn_blocking(move || tunnel.close())
                    .await
                    .unwrap()
                    .unwrap();
                host.shutdown().await.unwrap();
            })
            .await
            .unwrap();
        });
    }

    async fn delay_first_datagram(
        remote: SocketAddr,
        delay: Duration,
    ) -> (SocketAddr, tokio::task::JoinHandle<()>) {
        let proxy = tokio::net::UdpSocket::bind((Ipv4Addr::LOCALHOST, 0))
            .await
            .unwrap();
        let address = proxy.local_addr().unwrap();
        let task = tokio::spawn(async move {
            let mut packet = [0; 65536];
            let (length, phone) = proxy.recv_from(&mut packet).await.unwrap();
            // Deliberate packet hold exercises the real cold handshake deadline.
            tokio::time::sleep(delay).await;
            proxy.send_to(&packet[..length], remote).await.unwrap();
            loop {
                let (length, source) = proxy.recv_from(&mut packet).await.unwrap();
                let destination = if source == remote { phone } else { remote };
                proxy.send_to(&packet[..length], destination).await.unwrap();
            }
        });
        (address, task)
    }

    #[test]
    fn a_slow_cold_gateway_keeps_the_initial_target_list() {
        use t3_code_ls_transport::{Admission, GatewayAdmission, Host, HostConfig};
        use tokio::{net::TcpListener, time::timeout};

        runtime().unwrap().block_on(async {
            timeout(Duration::from_secs(20), async {
                let loopback = SocketAddr::from((Ipv4Addr::LOCALHOST, 0));
                let backend = TcpListener::bind(loopback).await.unwrap();
                let key = SecretKey::generate();
                let admission = Admission::new();
                admission.grant(key.public());
                let target = GatewayTarget::new(key.public(), "slow-cellular".into()).unwrap();
                let routes = GatewayAdmission::default();
                routes
                    .replace(
                        [(target.clone(), backend.local_addr().unwrap())],
                        [(key.public(), vec![target])],
                    )
                    .unwrap();
                let host = Host::bind(
                    SecretKey::generate(),
                    Network::Loopback,
                    HostConfig::new(backend.local_addr().unwrap(), admission).with_gateway(routes),
                )
                .await
                .unwrap();
                let host_address = *host.addr().ip_addrs().next().unwrap();
                let (proxy_address, proxy_task) =
                    delay_first_datagram(host_address, Duration::from_secs(5)).await;
                let connected = IrohGateway::connect(
                    key.to_bytes().to_vec(),
                    host.id().to_string(),
                    vec![proxy_address.to_string()],
                    None,
                )
                .await;
                let result = match connected {
                    Ok(gateway) => {
                        let targets = gateway.initial_targets();
                        gateway.close().await.unwrap();
                        Ok(targets)
                    }
                    Err(error) => Err(error),
                };
                proxy_task.abort();
                host.shutdown().await.unwrap();
                assert!(
                    result.is_ok(),
                    "a gateway with a five-second handshake delay must connect: {:?}",
                    result.as_ref().err()
                );
                assert_eq!(result.unwrap()[0].environment, "slow-cellular");
            })
            .await
            .unwrap();
        });
    }

    #[test]
    fn a_slow_cold_tunnel_does_not_drop_the_first_request() {
        use t3_code_ls_transport::{Admission, Host, HostConfig};
        use tokio::{
            io::{AsyncReadExt, AsyncWriteExt},
            net::{TcpListener, TcpStream},
            time::timeout,
        };

        runtime().unwrap().block_on(async {
            timeout(Duration::from_secs(30), async {
                let loopback = SocketAddr::from((Ipv4Addr::LOCALHOST, 0));
                let backend = TcpListener::bind(loopback).await.unwrap();
                let key = SecretKey::generate();
                let admission = Admission::new();
                admission.grant(key.public());
                let host = Host::bind(
                    SecretKey::generate(),
                    Network::Loopback,
                    HostConfig::new(backend.local_addr().unwrap(), admission),
                )
                .await
                .unwrap();
                let host_address = *host.addr().ip_addrs().next().unwrap();
                let (proxy_address, proxy_task) =
                    delay_first_datagram(host_address, Duration::from_secs(12)).await;
                let serving = tokio::spawn(async move {
                    let (mut socket, _) = backend.accept().await.unwrap();
                    let mut bytes = [0; 5];
                    socket.read_exact(&mut bytes).await.unwrap();
                    assert_eq!(&bytes, b"hello");
                    socket.write_all(b"ready").await.unwrap();
                });
                let remote = host.id().to_string();
                let tunnel = tokio::task::spawn_blocking(move || {
                    IrohTunnel::open(
                        key.to_bytes().to_vec(),
                        remote,
                        vec![proxy_address.to_string()],
                        None,
                    )
                })
                .await
                .unwrap()
                .unwrap();
                let address =
                    SocketAddr::from((Ipv4Addr::LOCALHOST, tunnel.port().unwrap().unwrap()));
                let mut socket = TcpStream::connect(address).await.unwrap();
                socket.write_all(b"hello").await.unwrap();
                let mut response = [0; 5];
                let received = socket.read_exact(&mut response).await;
                let attempts = host.stats().backend_attempts;
                tokio::task::spawn_blocking(move || tunnel.close())
                    .await
                    .unwrap()
                    .unwrap();
                proxy_task.abort();
                serving.abort();
                host.shutdown().await.unwrap();
                assert!(
                    received.is_ok(),
                    "the first request must survive a twelve-second handshake delay: {received:?}"
                );
                assert_eq!(&response, b"ready");
                assert_eq!(attempts, 1);
            })
            .await
            .unwrap();
        });
    }

    #[test]
    fn a_slow_target_refresh_keeps_the_authenticated_gateway() {
        use iroh::{Endpoint, Watcher, endpoint::presets};
        use t3_code_ls_transport::GATEWAY_ALPN;
        use tokio::{
            io::{AsyncReadExt, AsyncWriteExt},
            time::{sleep, timeout},
        };

        runtime().unwrap().block_on(async {
            timeout(Duration::from_secs(15), async {
                let endpoint = Endpoint::builder(presets::Minimal)
                    .clear_ip_transports()
                    .bind_addr((Ipv4Addr::LOCALHOST, 0))
                    .unwrap()
                    .alpns(vec![GATEWAY_ALPN.to_vec()])
                    .bind()
                    .await
                    .unwrap();
                let mut addresses = endpoint.watch_addr();
                while addresses.get().is_empty() {
                    addresses.updated().await.unwrap();
                }
                let route = addresses.get();
                let key = SecretKey::generate();
                let expected_peer = key.public();
                let server = endpoint.clone();
                let serving = tokio::spawn(async move {
                    let connection = server.accept().await.unwrap().await.unwrap();
                    assert_eq!(connection.remote_id(), expected_peer);
                    for reply in 0..2 {
                        let (mut send, mut recv) = connection.accept_bi().await.unwrap();
                        assert_eq!(recv.read_u8().await.unwrap(), 1);
                        if reply == 1 {
                            // Delay the application reply; Iroh may choose another
                            // path after a handshake, so a UDP proxy cannot impose this.
                            sleep(Duration::from_secs(5)).await;
                        }
                        send.write_u8(0).await.unwrap();
                        send.write_u64(1).await.unwrap();
                        send.write_u16(1).await.unwrap();
                        send.write_all(expected_peer.as_bytes()).await.unwrap();
                        send.write_u16(13).await.unwrap();
                        send.write_all(b"slow-cellular").await.unwrap();
                        send.finish().unwrap();
                    }
                    connection.closed().await;
                });
                let gateway = IrohGateway::connect(
                    key.to_bytes().to_vec(),
                    endpoint.id().to_string(),
                    route.ip_addrs().map(ToString::to_string).collect(),
                    None,
                )
                .await
                .unwrap();
                assert_eq!(gateway.initial_targets()[0].environment, "slow-cellular");
                let refreshed = gateway.refresh_targets().await;
                serving.abort();
                gateway.close().await.unwrap();
                endpoint.close().await;
                assert!(
                    refreshed.is_ok(),
                    "a five-second target reply must not reject the gateway: {:?}",
                    refreshed.as_ref().err()
                );
                assert_eq!(refreshed.unwrap()[0].environment, "slow-cellular");
            })
            .await
            .unwrap();
        });
    }
}
