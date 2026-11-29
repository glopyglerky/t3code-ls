use std::{
    collections::{BTreeMap, BTreeSet},
    io,
    net::{Ipv4Addr, SocketAddr},
    path::PathBuf,
};

use serde::Deserialize;
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    sync::watch,
};

use crate::{Admission, BridgeError, EndpointId, admission_file::read_private_file};

pub const GATEWAY_ALPN: &[u8] = b"t3-code-ls/gateway/1";
const MAX_TARGETS: usize = 64;
const MAX_CALLERS: usize = 1024;
const MAX_ENVIRONMENT_BYTES: usize = 256;
const LIST_TARGETS: u8 = 1;
const OPEN_TARGET: u8 = 2;

#[derive(Clone, Debug, Deserialize, Eq, Ord, PartialEq, PartialOrd)]
#[serde(deny_unknown_fields)]
pub struct GatewayTarget {
    pub endpoint: EndpointId,
    pub environment: String,
}

impl GatewayTarget {
    pub fn new(endpoint: EndpointId, environment: String) -> Result<Self, BridgeError> {
        let target = Self {
            endpoint,
            environment,
        };
        if !target.valid() {
            return Err(BridgeError::Configuration(
                "invalid gateway environment ID length",
            ));
        }
        Ok(target)
    }

    fn valid(&self) -> bool {
        (1..=MAX_ENVIRONMENT_BYTES).contains(&self.environment.len())
    }
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct Grant {
    pub(crate) address: SocketAddr,
    generation: u64,
}

#[derive(Debug, Default)]
struct Policy {
    revision: u64,
    last_generation: u64,
    addresses: Option<BTreeMap<GatewayTarget, SocketAddr>>,
    callers: BTreeMap<EndpointId, BTreeMap<GatewayTarget, Grant>>,
}

#[derive(Clone, Debug)]
pub struct GatewayAdmission {
    policy: watch::Sender<Policy>,
}

impl Default for GatewayAdmission {
    fn default() -> Self {
        Self {
            policy: watch::channel(Policy::default()).0,
        }
    }
}

impl GatewayAdmission {
    pub fn replace(
        &self,
        targets: impl IntoIterator<Item = (GatewayTarget, SocketAddr)>,
        callers: impl IntoIterator<Item = (EndpointId, Vec<GatewayTarget>)>,
    ) -> Result<bool, BridgeError> {
        let mut addresses = BTreeMap::new();
        let mut endpoints = BTreeSet::new();
        let mut environments = BTreeSet::new();
        let mut backends = BTreeSet::new();
        for (target, address) in targets {
            if addresses.len() == MAX_TARGETS
                || !target.valid()
                || !address.ip().is_loopback()
                || address.port() == 0
                || !endpoints.insert(target.endpoint)
                || !environments.insert(target.environment.clone())
                || !backends.insert(address)
            {
                return Err(BridgeError::Configuration(
                    "invalid or duplicate gateway target",
                ));
            }
            addresses.insert(target, address);
        }
        let mut wanted = BTreeMap::new();
        for (caller, targets) in callers {
            if wanted.len() == MAX_CALLERS
                || targets.is_empty()
                || targets.len() > MAX_TARGETS
                || wanted.contains_key(&caller)
            {
                return Err(BridgeError::Configuration(
                    "invalid or duplicate gateway caller",
                ));
            }
            let mut grants = BTreeMap::new();
            for target in targets {
                let address = addresses.get(&target).ok_or(BridgeError::Configuration(
                    "gateway grant references an unknown target",
                ))?;
                if grants.insert(target, *address).is_some() {
                    return Err(BridgeError::Configuration("duplicate gateway grant"));
                }
            }
            wanted.insert(caller, grants);
        }

        let mut result = Ok(false);
        self.policy.send_if_modified(|previous| {
            let next = previous.reconcile(addresses, wanted);
            match next {
                Ok(Some(next)) => {
                    *previous = next;
                    result = Ok(true);
                    true
                }
                Ok(None) => false,
                Err(error) => {
                    result = Err(error);
                    false
                }
            }
        });
        result
    }

    pub(crate) fn targets(&self, caller: EndpointId) -> (u64, Vec<GatewayTarget>) {
        let policy = self.policy.borrow();
        let targets = policy
            .callers
            .get(&caller)
            .map(|entries| entries.keys().cloned().collect())
            .unwrap_or_default();
        (policy.revision, targets)
    }

    pub(crate) fn grant(&self, caller: EndpointId, target: &GatewayTarget) -> Option<Grant> {
        self.policy.borrow().grant(caller, target)
    }

    pub(crate) async fn revoked(&self, caller: EndpointId, target: &GatewayTarget, grant: Grant) {
        let mut policy = self.policy.subscribe();
        loop {
            if policy
                .borrow_and_update()
                .grant(caller, target)
                .map(|g| g.generation)
                != Some(grant.generation)
            {
                return;
            }
            if policy.changed().await.is_err() {
                return;
            }
        }
    }
}

impl Policy {
    fn grant(&self, caller: EndpointId, target: &GatewayTarget) -> Option<Grant> {
        self.callers.get(&caller)?.get(target).copied()
    }

    fn reconcile(
        &self,
        addresses: BTreeMap<GatewayTarget, SocketAddr>,
        wanted: BTreeMap<EndpointId, BTreeMap<GatewayTarget, SocketAddr>>,
    ) -> Result<Option<Self>, BridgeError> {
        // Replacing a target's backend under an existing listener would invalidate
        // the client's authenticated environment descriptor for that listener.
        if self
            .addresses
            .as_ref()
            .is_some_and(|previous| previous != &addresses)
        {
            return Err(BridgeError::Configuration(
                "gateway target changes require a host restart",
            ));
        }
        if self.addresses.is_some()
            && self.callers.len() == wanted.len()
            && wanted.iter().all(|(caller, targets)| {
                self.callers.get(caller).is_some_and(|grants| {
                    grants.len() == targets.len()
                        && targets.iter().all(|(target, address)| {
                            grants
                                .get(target)
                                .is_some_and(|grant| grant.address == *address)
                        })
                })
            })
        {
            return Ok(None);
        }
        let exhaustion = BridgeError::Configuration("gateway policy generation exhausted");
        let mut next = Self {
            revision: self.revision.checked_add(1).ok_or(exhaustion)?,
            last_generation: self.last_generation,
            addresses: Some(addresses),
            callers: BTreeMap::new(),
        };
        for (caller, targets) in wanted {
            let mut grants = BTreeMap::new();
            for (target, address) in targets {
                let grant = match self.grant(caller, &target).filter(|g| g.address == address) {
                    Some(grant) => grant,
                    None => {
                        next.last_generation = next.last_generation.checked_add(1).ok_or(
                            BridgeError::Configuration("gateway grant generation exhausted"),
                        )?;
                        Grant {
                            address,
                            generation: next.last_generation,
                        }
                    }
                };
                grants.insert(target, grant);
            }
            next.callers.insert(caller, grants);
        }
        Ok(Some(next))
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct FileTarget {
    endpoint: EndpointId,
    environment: String,
    port: u16,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct FileCaller {
    peer: EndpointId,
    targets: Vec<GatewayTarget>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct FilePolicy {
    targets: Vec<FileTarget>,
    callers: Vec<FileCaller>,
}

pub struct GatewayFile {
    path: PathBuf,
    routes: GatewayAdmission,
    peers: Admission,
}

impl GatewayFile {
    pub fn load(path: PathBuf, routes: GatewayAdmission, peers: Admission) -> io::Result<Self> {
        let file = Self {
            path,
            routes,
            peers,
        };
        file.reload()?;
        Ok(file)
    }

    pub fn reload(&self) -> io::Result<bool> {
        let policy: FilePolicy = serde_json::from_str(&read_private_file(&self.path)?)?;
        if policy
            .callers
            .iter()
            .any(|caller| !self.peers.permits(caller.peer))
        {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "gateway caller is absent from the peer allowlist",
            ));
        }
        self.routes
            .replace(
                policy.targets.into_iter().map(|target| {
                    (
                        GatewayTarget {
                            endpoint: target.endpoint,
                            environment: target.environment,
                        },
                        SocketAddr::from((Ipv4Addr::LOCALHOST, target.port)),
                    )
                }),
                policy
                    .callers
                    .into_iter()
                    .map(|caller| (caller.peer, caller.targets)),
            )
            .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))
    }
}

pub(crate) enum Request {
    List,
    Open(GatewayTarget),
}

#[repr(u8)]
#[derive(Clone, Copy)]
pub(crate) enum Status {
    Ok = 0,
    Denied = 1,
    InvalidRequest = 2,
    Unavailable = 3,
}

impl Request {
    pub(crate) async fn read(reader: &mut (impl AsyncRead + Unpin)) -> io::Result<Self> {
        match reader.read_u8().await? {
            LIST_TARGETS => Ok(Self::List),
            OPEN_TARGET => read_target(reader).await.map(Self::Open),
            _ => Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "unknown gateway opcode",
            )),
        }
    }

    pub(crate) async fn write(&self, writer: &mut (impl AsyncWrite + Unpin)) -> io::Result<()> {
        match self {
            Self::List => writer.write_u8(LIST_TARGETS).await,
            Self::Open(target) => {
                writer.write_u8(OPEN_TARGET).await?;
                write_target(writer, target).await
            }
        }
    }
}

pub(crate) async fn read_status(reader: &mut (impl AsyncRead + Unpin)) -> io::Result<()> {
    match reader.read_u8().await? {
        n if n == Status::Ok as u8 => Ok(()),
        n if n == Status::Denied as u8 => Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "gateway target denied",
        )),
        n if n == Status::Unavailable as u8 => Err(io::Error::new(
            io::ErrorKind::ConnectionRefused,
            "gateway target unavailable",
        )),
        _ => Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "gateway rejected request",
        )),
    }
}

async fn read_target(reader: &mut (impl AsyncRead + Unpin)) -> io::Result<GatewayTarget> {
    let mut key = [0; 32];
    reader.read_exact(&mut key).await?;
    let len = usize::from(reader.read_u16().await?);
    if !(1..=MAX_ENVIRONMENT_BYTES).contains(&len) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid gateway environment ID length",
        ));
    }
    let mut environment = vec![0; len];
    reader.read_exact(&mut environment).await?;
    let environment = String::from_utf8(environment)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
    let endpoint = EndpointId::from_bytes(&key)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
    Ok(GatewayTarget {
        endpoint,
        environment,
    })
}

async fn write_target(
    writer: &mut (impl AsyncWrite + Unpin),
    target: &GatewayTarget,
) -> io::Result<()> {
    if !target.valid() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid gateway environment ID length",
        ));
    }
    writer.write_all(target.endpoint.as_bytes()).await?;
    writer.write_u16(target.environment.len() as u16).await?;
    writer.write_all(target.environment.as_bytes()).await
}

#[derive(Debug)]
pub struct GatewayTargets {
    pub revision: u64,
    pub targets: Vec<GatewayTarget>,
}

impl GatewayTargets {
    pub(crate) async fn read(reader: &mut (impl AsyncRead + Unpin)) -> io::Result<Self> {
        read_status(reader).await?;
        let revision = reader.read_u64().await?;
        let count = usize::from(reader.read_u16().await?);
        if count == 0 || count > MAX_TARGETS {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "invalid gateway target count",
            ));
        }
        let mut targets = Vec::with_capacity(count);
        let mut endpoints = BTreeSet::new();
        let mut environments = BTreeSet::new();
        for _ in 0..count {
            let target = read_target(reader).await?;
            if !endpoints.insert(target.endpoint)
                || !environments.insert(target.environment.clone())
            {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "duplicate listed gateway target",
                ));
            }
            targets.push(target);
        }
        Ok(Self { revision, targets })
    }

    pub(crate) async fn write(&self, writer: &mut (impl AsyncWrite + Unpin)) -> io::Result<()> {
        writer.write_u8(Status::Ok as u8).await?;
        writer.write_u64(self.revision).await?;
        writer.write_u16(self.targets.len() as u16).await?;
        for target in &self.targets {
            write_target(writer, target).await?;
        }
        Ok(())
    }
}
