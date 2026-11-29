import CryptoKit
import Foundation

actor T3IrohTunnelStore {
    private let identity: T3IrohIdentity
    private var tunnels: [UUID: IrohTunnel] = [:]
    private var gateways: [UUID: IrohGateway] = [:]
    private var gatewayTunnels: [UUID: (gateway: UUID, tunnel: IrohGatewayTunnel)] = [:]
    private var closed = false

    init(keychainService: String) {
        identity = T3IrohIdentity(service: keychainService)
    }

    func endpointId() throws -> String {
        try deviceEndpointId(secretKey: identity.bytes())
    }

    func peerEndpointId(_ endpoint: String) throws -> String {
        try deviceEndpointId(secretKey: peerKey(endpoint))
    }

    private func peerKey(_ endpoint: String) throws -> Data {
        guard endpoint.utf8.count == 64,
              endpoint.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }) else {
            throw Failure.invalidPeer
        }
        let seed = SymmetricKey(data: try identity.bytes())
        let context = Data(("T3 Iroh peer v1:" + endpoint).utf8)
        return Data(HMAC<SHA256>.authenticationCode(for: context, using: seed))
    }

    func open(endpoint: String, addresses: [String], relay: String?) throws -> Lease {
        guard !closed else { throw Failure.unavailable }
        let tunnel = try IrohTunnel.open(
            secretKey: peerKey(endpoint), remote: endpoint, addresses: addresses, relay: relay
        )
        guard let port = try tunnel.port() else { throw Failure.unavailable }
        let handle = UUID()
        tunnels[handle] = tunnel
        return Lease(handle: handle, port: port)
    }

    func prepareGateway(endpoint: String, addresses: [String], relay: String?) async throws -> (UUID, [ListedGatewayTarget]) {
        guard !closed else { throw Failure.unavailable }
        let gateway = try await IrohGateway.connect(
            secretKey: peerKey(endpoint), remote: endpoint, addresses: addresses, relay: relay
        )
        guard !closed else {
            try? await gateway.close()
            throw Failure.unavailable
        }
        let handle = UUID()
        gateways[handle] = gateway
        return (handle, gateway.initialTargets())
    }

    func refreshGateway(handle: UUID) async throws -> [ListedGatewayTarget] {
        guard let gateway = gateways[handle] else { throw Failure.unavailable }
        return try await gateway.refreshTargets()
    }

    func openGatewayTarget(handle: UUID, endpoint: String, environment: String) async throws -> Lease {
        guard let gateway = gateways[handle] else { throw Failure.unavailable }
        let tunnel = try await gateway.openTarget(endpoint: endpoint, environment: environment)
        guard gateways[handle] != nil else {
            try? await tunnel.close()
            throw Failure.unavailable
        }
        let lease = UUID()
        gatewayTunnels[lease] = (handle, tunnel)
        return Lease(handle: lease, port: tunnel.port())
    }

    func closeGateway(handle: UUID) async throws {
        guard let gateway = gateways.removeValue(forKey: handle) else { return }
        gatewayTunnels = gatewayTunnels.filter { $0.value.gateway != handle }
        try await gateway.close()
    }

    func networkChanged() async {
        for tunnel in tunnels.values {
            try? tunnel.networkChanged()
        }
        for gateway in Array(gateways.values) {
            try? await gateway.networkChanged()
        }
    }

    func closeAll() async {
        closed = true
        for tunnel in tunnels.values {
            try? tunnel.close()
        }
        tunnels.removeAll()
        let oldGateways = Array(gateways.values)
        gateways.removeAll()
        gatewayTunnels.removeAll()
        for gateway in oldGateways {
            try? await gateway.close()
        }
    }

    func close(handle: UUID) async throws {
        if let forwarder = gatewayTunnels.removeValue(forKey: handle) {
            try await forwarder.tunnel.close()
        } else {
            try tunnels.removeValue(forKey: handle)?.close()
        }
    }

    struct Lease: Sendable {
        let handle: UUID
        let port: UInt16
    }

    enum Failure: Error {
        case unavailable
        case invalidPeer
    }
}
