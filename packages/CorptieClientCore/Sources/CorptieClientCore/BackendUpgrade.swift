import Foundation

/// A host check is a short-lived offer for one immutable release. Only the
/// desktop management client can redeem the offer over its local admin route.
public struct BackendUpgradePacket: Decodable, Sendable {
    public enum WorkloadPolicy: String, Sendable {
        case interruptPendingApprovals, interruptAll
    }

    public enum State: String, Decodable, Sendable {
        case available, current, newer, busy, transferring, verifying, activating
        case draining, switching, starting, migrating, completed, cancelling, cancelled, failed, reconciling
        case backingUp = "backing_up"
        case waitingForIdle = "waiting_for_idle"
        case inProgress = "in_progress"
        case releaseUnavailable = "release_unavailable"
        case channelMismatch = "channel_mismatch"
        case releaseConflict = "release_conflict"
        case requiresAdoption = "requires_adoption"
        case unsupportedPlatform = "unsupported_platform"
        case unsafeInstallation = "unsafe_installation"
        case launcherUnsupported = "launcher_unsupported"
        case notInstalled = "not_installed"
        case serviceMismatch = "service_mismatch"
        case serviceOffline = "service_offline"
        case supervisorUnsupported = "supervisor_unsupported"
        case gatewayUnavailable = "gateway_unavailable"
        case invalidSignature = "invalid_signature"
        case invalidArchive = "invalid_archive"
        case insufficientSpace = "insufficient_space"
        case inspectionChanged = "inspection_changed"
        case releaseExists = "release_exists"
        case schemaConflict = "schema_conflict"
        case backupFailed = "backup_failed"
        case stopTimeout = "stop_timeout"
        case startupTimeout = "startup_timeout"
        case installationFailed = "installation_failed"
        case recoveryRequired = "recovery_required"
        case sshUnavailable = "ssh_unavailable"
        case cancelUnavailable = "cancel_unavailable"
        case forceAccepted = "force_accepted"
        case forceUnavailable = "force_unavailable"
        case rolledBack = "rolled_back"

        public var canCancel: Bool { self == .waitingForIdle || self == .transferring || self == .verifying }

        public var isProgress: Bool {
            switch self {
            case .waitingForIdle, .transferring, .verifying, .activating, .draining, .backingUp, .switching,
                 .starting, .migrating, .cancelling: true
            default: false
            }
        }
    }

    public struct Version: Decodable, Sendable {
        public let version: String
        public let commit: String?
        public let buildId: String?
        public let schemaVersion: Int?
        public var label: String {
            guard let commit else { return version }
            return version + " · " + String(commit.prefix(8))
        }
    }

    public struct Blocker: Decodable, Sendable {
        public struct Detail: Decodable, Sendable {
            public let project: String
            public let session: String
            public let reason: String
            public let elapsedSeconds: Int?
        }

        public let kind: String
        public let count: Int
        public let details: [Detail]?
    }

    public let state: State
    public let blockers: [Blocker]?
    public let reason: State?
    public let current: Version?
    public let target: Version?
    public let serverId: UUID?
    public let inspectionId: UUID?
    public let operationId: UUID?
    public let lastOperation: UUID?
    public let lastState: State?
    public let progress: Int?
    public let adoption: Bool?
    public let canInterruptApprovals: Bool?
    public let canForce: Bool?

    public var canUpgrade: Bool {
        state == .available && inspectionId != nil && current != nil && target?.buildId != nil && canInterruptApprovals != nil
    }

    public var needsBackup: Bool {
        guard let old = current?.schemaVersion, let new = target?.schemaVersion else { return true }
        return old < new
    }

    private static func upgradeRequest(transport: BackendTransport, action: String, connectionID: String,
        expectedHostIdentity: String, inspection: UUID, operation: UUID, workloadPolicy: WorkloadPolicy) throws -> URLRequest {
        guard transport.endpoint.isLoopback, transport.workspaceScope == nil else {
            throw ClientConnectionError.outsideEndpoint
        }
        var request = try transport.endpoint.request(path: ["internal", "client-devices", action])
        request.httpMethod = "POST"
        request.timeoutInterval = 90
        request.setValue("desktop", forHTTPHeaderField: "X-Corptie-Local-Client")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode([
            "connectionId": connectionID, "expectedHostIdentity": expectedHostIdentity,
            "inspectionId": inspection.uuidString.lowercased(), "operationId": operation.uuidString.lowercased(),
            "workloadPolicy": workloadPolicy.rawValue
        ])
        return request
    }

    public static func forceWaiting(transport: BackendTransport, connectionID: String, expectedHostIdentity: String,
                                    inspection: UUID, operation: UUID) async throws -> State {
        let request = try upgradeRequest(transport: transport, action: "backend-upgrade-force", connectionID: connectionID,
            expectedHostIdentity: expectedHostIdentity, inspection: inspection, operation: operation, workloadPolicy: .interruptAll)
        let (data, _) = try await transport.data(for: request)
        let receipt = try JSONDecoder().decode(Self.self, from: data)
        guard receipt.state == .forceAccepted || receipt.state == .forceUnavailable else {
            throw ClientConnectionError.invalidResponse
        }
        return receipt.state
    }

    public static func install(transport: BackendTransport, connectionID: String, expectedHostIdentity: String,
                               inspection: UUID, operation: UUID, target: Version, workloadPolicy: WorkloadPolicy,
                               progress: @Sendable (Self) async -> Void) async throws -> Self {
        let request = try upgradeRequest(transport: transport, action: "backend-upgrade", connectionID: connectionID,
            expectedHostIdentity: expectedHostIdentity, inspection: inspection, operation: operation, workloadPolicy: workloadPolicy)
        let (stream, _) = try await transport.bytes(for: request)
        return try await receive(stream, operation: operation, target: target, progress: progress)
    }

    public static func receive<S: AsyncSequence>(_ bytes: S, operation: UUID, target: Version,
        progress: @Sendable (Self) async -> Void) async throws -> Self where S.Element == UInt8 {
        var line = Data()
        let decoder = JSONDecoder()
        for try await byte in bytes {
            if byte != 10 {
                guard line.count < 8192 else { throw ClientConnectionError.invalidResponse }
                line.append(byte)
                continue
            }
            if line.isEmpty { continue } // idle heartbeat
            let packet = try decoder.decode(Self.self, from: line)
            line.removeAll(keepingCapacity: true)
            guard packet.operationId == operation, (0...100).contains(packet.progress ?? 0) else {
                throw ClientConnectionError.invalidResponse
            }
            if packet.state.isProgress {
                await progress(packet)
                continue
            }
            if packet.state == .completed {
                guard packet.serverId != nil, let installed = packet.current, target.buildId != nil,
                      installed.buildId == target.buildId, installed.commit == target.commit,
                      installed.version == target.version, installed.schemaVersion == target.schemaVersion else {
                    throw ClientConnectionError.invalidResponse
                }
            }
            return packet
        }
        throw ClientConnectionError.invalidResponse
    }
}
