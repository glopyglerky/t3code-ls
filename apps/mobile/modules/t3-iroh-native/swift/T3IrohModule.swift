import ExpoModulesCore

#if T3_IROH_ENABLED
import Foundation
import Network
import UIKit

public final class T3IrohModule: Module {
    private let tunnels = T3IrohTunnelStore(
        keychainService: (Bundle.main.bundleIdentifier ?? "T3Code") + ".iroh"
    )

    private let pathMonitor = NWPathMonitor()
    private let networkQueue = DispatchQueue(label: "T3Iroh.network", qos: .utility)
    private var foregroundObserver: NSObjectProtocol?
    private var observingNetwork = false

    public func definition() -> ModuleDefinition {
        Name("T3Iroh")
        Events("networkPathChanged")

        OnCreate {
            self.startNetworkMonitoring()
        }
        OnDestroy {
            self.stopNetworkMonitoring()
        }

        AsyncFunction("networkChanged") { () async in
            await self.tunnels.networkChanged()
        }

        Function("connectionRetryDelay") {
            (failureCount: Double, random: Double, firstLoss: Bool) -> Int? in
            guard failureCount.isFinite, failureCount >= 0,
                  failureCount.rounded(.towardZero) == failureCount else { return nil }
            return connectionRetryDelay(
                failureCount: UInt32(min(failureCount, Double(UInt32.max))),
                random: random,
                firstLoss: firstLoss
            ).map(Int.init)
        }

        AsyncFunction("deviceEndpointId") { () async throws -> String in
            try await self.tunnels.endpointId()
        }

        AsyncFunction("exportEndpointId") { () async throws -> Void in
            let publicId = try await self.tunnels.endpointId()
            let url = URL.documentsDirectory.appending(path: "t3-iroh-device-id.txt")
            try Data(publicId.utf8).write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            let directory = URL.documentsDirectory
            let prefix = "t3-iroh-host-"
            for file in try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: [.fileSizeKey, .isRegularFileKey]) {
                let name = file.deletingPathExtension().lastPathComponent
                guard file.pathExtension == "txt", name.hasPrefix(prefix),
                      let id = UUID(uuidString: String(name.dropFirst(prefix.count))),
                      let properties = try? file.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey]),
                      properties.isRegularFile == true, properties.fileSize == 64,
                      let peer = try? String(contentsOf: file, encoding: .utf8),
                      let local = try? await self.tunnels.peerEndpointId(peer) else { continue }
                let result = directory.appending(path: prefix + id.uuidString.lowercased() + ".id")
                try Data(local.utf8).write(to: result, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            }
        }

        AsyncFunction("writeRouteSummary") { (value: String) throws in
            guard value.utf8.count <= 16384 else { return }
            let url = URL.documentsDirectory.appending(path: "t3-iroh-route-summary.json")
            try Data(value.utf8).write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        }

        AsyncFunction("pendingEnrollments") { () throws -> [String: String] in
            var pending: [String: String] = [:]
            for url in try FileManager.default.contentsOfDirectory(at: URL.documentsDirectory, includingPropertiesForKeys: [.fileSizeKey, .isRegularFileKey]) {
                guard let name = Self.enrollmentId(url),
                      let values = try? url.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey]),
                      values.isRegularFile == true,
                      let size = values.fileSize, size <= 8192,
                      let text = try? String(contentsOf: url, encoding: .utf8) else { continue }
                pending[name] = text
            }
            return pending
        }

        AsyncFunction("recordEnrollment") { (name: String, completed: Bool) throws in
            guard let id = UUID(uuidString: name) else { throw Failure.invalidEnrollment }
            let directory = URL.documentsDirectory
            let filename = "t3-iroh-pair-" + id.uuidString.lowercased()
            let status = directory.appending(path: filename + ".status")
            try Data((completed ? "paired" : "failed").utf8).write(to: status, options: .atomic)
            if completed {
                let input = directory.appending(path: filename + ".json")
                try FileManager.default.removeItem(at: input)
            }
        }

        AsyncFunction("open") {
            (endpoint: String, addresses: [String], relay: String?) async throws -> [String: String] in
            let lease = try await self.tunnels.open(endpoint: endpoint, addresses: addresses, relay: relay)
            return [
                "handle": lease.handle.uuidString,
                "port": String(lease.port),
            ]
        }

        AsyncFunction("prepareGateway") {
            (endpoint: String, addresses: [String], relay: String?) async throws -> [String: Any] in
            let (handle, targets) = try await self.tunnels.prepareGateway(
                endpoint: endpoint, addresses: addresses, relay: relay
            )
            return ["handle": handle.uuidString, "targets": targets.map(Self.gatewayTarget)]
        }

        AsyncFunction("refreshGateway") { (handle: String) async throws -> [[String: String]] in
            guard let id = UUID(uuidString: handle) else { throw Failure.invalidHandle }
            return try await self.tunnels.refreshGateway(handle: id).map(Self.gatewayTarget)
        }

        AsyncFunction("openGatewayTarget") {
            (handle: String, endpoint: String, environment: String) async throws -> [String: String] in
            guard let id = UUID(uuidString: handle) else { throw Failure.invalidHandle }
            let lease = try await self.tunnels.openGatewayTarget(
                handle: id, endpoint: endpoint, environment: environment
            )
            return ["handle": lease.handle.uuidString, "port": String(lease.port)]
        }

        AsyncFunction("closeGateway") { (handle: String) async throws in
            guard let id = UUID(uuidString: handle) else { throw Failure.invalidHandle }
            try await self.tunnels.closeGateway(handle: id)
        }

        AsyncFunction("close") { (handle: String) async throws in
            guard let id = UUID(uuidString: handle) else { throw Failure.invalidHandle }
            try await self.tunnels.close(handle: id)
        }
    }

    private func startNetworkMonitoring() {
        networkQueue.async { [weak self] in
            guard let self, !self.observingNetwork else { return }
            self.observingNetwork = true
            self.pathMonitor.pathUpdateHandler = { [weak self] path in
                guard path.status == .satisfied else { return }
                self?.refreshNetwork()
            }
            self.pathMonitor.start(queue: self.networkQueue)
            self.foregroundObserver = NotificationCenter.default.addObserver(
                forName: UIApplication.didBecomeActiveNotification, object: nil, queue: nil
            ) { [weak self] _ in
                self?.networkQueue.async { [weak self] in self?.refreshNetwork() }
            }
        }
    }

    private func refreshNetwork() {
        guard observingNetwork else { return }
        Task { [weak self, tunnels = self.tunnels] in
            await tunnels.networkChanged()
            self?.networkQueue.async { [weak self] in
                guard let self, self.observingNetwork else { return }
                self.sendEvent("networkPathChanged", [:])
            }
        }
    }

    private func stopNetworkMonitoring() {
        networkQueue.async {
            self.observingNetwork = false
            self.pathMonitor.cancel()
            self.pathMonitor.pathUpdateHandler = nil
            if let observer = self.foregroundObserver {
                NotificationCenter.default.removeObserver(observer)
                self.foregroundObserver = nil
            }
            Task { await self.tunnels.closeAll() }
        }
    }

    private static func gatewayTarget(_ target: ListedGatewayTarget) -> [String: String] {
        ["endpoint": target.endpoint, "environment": target.environment]
    }

    private static func enrollmentId(_ url: URL) -> String? {
        let prefix = "t3-iroh-pair-"
        let name = url.deletingPathExtension().lastPathComponent
        guard url.pathExtension == "json", name.hasPrefix(prefix) else { return nil }
        let id = String(name.dropFirst(prefix.count))
        return UUID(uuidString: id)?.uuidString.lowercased() == id ? id : nil
    }

    enum Failure: Error {
        case invalidHandle
        case invalidEnrollment
    }
}

#else
public final class T3IrohModule: Module {
    public func definition() -> ModuleDefinition {
        Name("T3IrohUnavailable")
    }
}
#endif
