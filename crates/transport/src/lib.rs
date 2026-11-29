#![forbid(unsafe_code)]

mod admission_file;
mod bridge;
mod gateway;
mod identity;

pub use admission_file::AdmissionFile;
pub use bridge::{
    ALPN, Admission, BridgeError, Forwarder, GatewayClient, GatewayForwarder, Host, HostConfig,
    Limits, Network, Stats,
};
pub use gateway::{GATEWAY_ALPN, GatewayAdmission, GatewayFile, GatewayTarget, GatewayTargets};
pub use identity::load_or_create_identity;
pub use iroh::{EndpointAddr, EndpointId, RelayUrl, SecretKey};
