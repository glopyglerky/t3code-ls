use std::{future::Future, io, net::SocketAddr, path::PathBuf, time::Duration};

use clap::{Args, Parser, Subcommand};
use t3_code_ls_transport::{
    Admission, AdmissionFile, EndpointAddr, EndpointId, Forwarder, GatewayAdmission, GatewayFile,
    Host, HostConfig, Limits, Network, RelayUrl, load_or_create_identity,
};

#[derive(Parser)]
#[command(version, about = "Authenticated Iroh byte transport for T3 Code LS")]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Args)]
struct Routing {
    /// Bind Iroh UDP only on localhost, for isolated local validation.
    #[arg(long, conflicts_with_all = ["relay", "public_discovery"])]
    loopback: bool,
    /// Use explicitly configured relays without public address publication.
    #[arg(long, conflicts_with = "public_discovery")]
    relay: Vec<RelayUrl>,
    /// Opt in to Number 0 public relays and public endpoint discovery.
    #[arg(long)]
    public_discovery: bool,
}

impl Routing {
    fn network(&self) -> Network {
        if self.loopback {
            Network::Loopback
        } else if self.public_discovery {
            Network::Public
        } else if self.relay.is_empty() {
            Network::Direct
        } else {
            Network::Relays(self.relay.clone())
        }
    }
    fn uses_relay(&self) -> bool {
        self.public_discovery || !self.relay.is_empty()
    }
}

#[derive(Subcommand)]
enum Command {
    /// Create or read a persistent identity; prints only its public endpoint ID.
    Identity {
        #[arg(long)]
        identity: PathBuf,
    },
    /// Expose one fixed loopback service to explicitly granted endpoint IDs.
    Serve {
        #[arg(long)]
        identity: PathBuf,
        /// Explicit loopback IP:port of an authenticated T3 server.
        #[arg(long)]
        target: SocketAddr,
        /// Endpoint ID to grant. Repeat for each client; empty means deny everyone.
        #[arg(long, conflicts_with = "allow_file")]
        allow: Vec<EndpointId>,
        /// File containing one peer endpoint ID per line; SIGHUP reloads it on Unix.
        /// Rejected reloads retain the previous complete allowlist.
        #[arg(long, conflicts_with = "allow")]
        allow_file: Option<PathBuf>,
        /// Private JSON policy for explicit gateway callers and fixed loopback targets.
        #[arg(long)]
        gateway_file: Option<PathBuf>,
        #[command(flatten)]
        routing: Routing,
    },
    /// Validate gateway and peer policy files without loading a key or binding a socket.
    CheckGateway {
        #[arg(long)]
        allow_file: PathBuf,
        #[arg(long)]
        gateway_file: PathBuf,
    },
    /// Bind a local loopback port and forward bytes to one pinned remote endpoint.
    Forward {
        #[arg(long)]
        identity: PathBuf,
        #[arg(long)]
        remote: EndpointId,
        /// Known direct UDP address of the remote Iroh endpoint. Repeat if needed.
        #[arg(long)]
        address: Vec<SocketAddr>,
        /// Known remote Iroh relay URL. Repeat if needed.
        #[arg(long)]
        remote_relay: Vec<RelayUrl>,
        #[arg(long, default_value = "127.0.0.1:0")]
        listen: SocketAddr,
        #[command(flatten)]
        routing: Routing,
    },
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    match Cli::parse().command {
        Command::Identity { identity } => {
            let key = load_or_create_identity(&identity)?;
            println!("{}", key.public());
        }
        Command::CheckGateway {
            allow_file,
            gateway_file,
        } => {
            let admission = Admission::new();
            AdmissionFile::load(allow_file, admission.clone())?;
            GatewayFile::load(gateway_file, GatewayAdmission::default(), admission)?;
        }
        Command::Serve {
            identity,
            target,
            allow,
            allow_file,
            gateway_file,
            routing,
        } => {
            let key = load_or_create_identity(&identity)?;
            let admission = Admission::new();
            #[cfg(not(unix))]
            if allow_file.is_some() || gateway_file.is_some() {
                return Err("policy file reload requires Unix SIGHUP support".into());
            }
            let reload = if let Some(path) = allow_file {
                Some(AdmissionFile::load(path, admission.clone())?)
            } else {
                admission.reconcile(&allow)?;
                None
            };
            let gateway = GatewayAdmission::default();
            let gateway_reload = gateway_file
                .map(|path| GatewayFile::load(path, gateway.clone(), admission.clone()))
                .transpose()?;
            let mut config = HostConfig::new(target, admission);
            if gateway_reload.is_some() {
                config = config.with_gateway(gateway);
            }
            let shutdown = shutdown_signal()?;
            tokio::pin!(shutdown);
            let host = Host::bind(key, routing.network(), config).await?;
            if routing.uses_relay() {
                tokio::select! {
                    result = host.online(Duration::from_secs(30)) => result?,
                    result = &mut shutdown => {
                        result?;
                        host.shutdown().await?;
                        return Ok(());
                    }
                }
            }
            println!(
                "{}",
                serde_json::json!({"endpoint": host.addr(), "target": target.to_string()})
            );
            #[cfg(unix)]
            if reload.is_some() || gateway_reload.is_some() {
                use tokio::signal::unix::{SignalKind, signal};
                let mut hup = signal(SignalKind::hangup())?;
                loop {
                    tokio::select! {
                        result = &mut shutdown => {
                            result?;
                            break;
                        }
                        received = hup.recv() => {
                            if received.is_none() {
                                return Err("SIGHUP monitoring stopped".into());
                            }
                            if let Some(file) = &reload {
                                report_reload("peer allowlist", file.reload());
                            }
                            if let Some(file) = &gateway_reload {
                                report_reload("gateway policy", file.reload());
                            }
                        }
                    }
                }
            } else {
                shutdown.await?;
            }
            #[cfg(not(unix))]
            {
                let _ = (reload, gateway_reload);
                shutdown.await?;
            }
            host.shutdown().await?;
        }
        Command::Forward {
            identity,
            remote,
            address,
            remote_relay,
            listen,
            routing,
        } => {
            let key = load_or_create_identity(&identity)?;
            let mut remote = EndpointAddr::new(remote);
            for address in address {
                remote = remote.with_ip_addr(address);
            }
            for relay in remote_relay {
                remote = remote.with_relay_url(relay);
            }
            let shutdown = shutdown_signal()?;
            let mut forwarder =
                Forwarder::bind(key, routing.network(), remote, listen, Limits::default()).await?;
            println!(
                "{}",
                serde_json::json!({"endpoint_id": forwarder.id().to_string(), "listen": forwarder.local_addr().to_string()})
            );
            tokio::select! {
                result = forwarder.wait() => result?,
                result = shutdown => result?,
            }
            forwarder.shutdown().await?;
        }
    }
    Ok(())
}

// Service managers use SIGTERM. Register it before advertising readiness so
// normal restarts send QUIC close instead of leaving peers on an idle timeout.
fn shutdown_signal() -> io::Result<impl Future<Output = io::Result<()>>> {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let mut terminate = signal(SignalKind::terminate())?;
        Ok(async move {
            tokio::select! {
                result = tokio::signal::ctrl_c() => result,
                received = terminate.recv() => received
                    .ok_or_else(|| io::Error::other("SIGTERM monitoring stopped")),
            }
        })
    }
    #[cfg(not(unix))]
    {
        Ok(tokio::signal::ctrl_c())
    }
}

#[cfg(unix)]
fn report_reload(name: &str, result: std::io::Result<bool>) {
    match result {
        Ok(changed) => eprintln!("t3-code-ls: {name} reloaded (changed={changed})"),
        Err(error) => {
            eprintln!("t3-code-ls: {name} reload rejected; previous grants preserved: {error}")
        }
    }
}
