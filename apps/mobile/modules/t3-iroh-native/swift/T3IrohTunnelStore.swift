import CryptoKit
import Foundation

actor T3IrohTunnelStore {
    private let identity: T3IrohIdentity
    private var tunnels: [UUID: IrohTunnel] = [:]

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
        let tunnel = try IrohTunnel.open(
            secretKey: peerKey(endpoint), remote: endpoint, addresses: addresses, relay: relay
        )
        guard let port = try tunnel.port() else { throw Failure.unavailable }
        let handle = UUID()
        tunnels[handle] = tunnel
        return Lease(handle: handle, port: port)
    }

    func networkChanged() {
        for tunnel in tunnels.values {
            try? tunnel.networkChanged()
        }
    }

    func closeAll() {
        for tunnel in tunnels.values {
            try? tunnel.close()
        }
        tunnels.removeAll()
    }

    func close(handle: UUID) throws {
        try tunnels.removeValue(forKey: handle)?.close()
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
