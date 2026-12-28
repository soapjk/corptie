import Foundation

/// A short-lived inspection can authorize starting the installed release or
/// upgrading to one signed target, only through the local desktop admin route.
public struct BackendUpgradePacket: Decodable, Sendable {
    public enum WorkloadPolicy: String, Sendable {
        case interruptPendingApprovals, interruptAll
    }

    public enum State: String, Decodable, Sendable {
        case available, current, newer, busy, transferring, verifying, activating, reconnecting
        case transferInterrupted = "transfer_interrupted"
        case transferStalled = "transfer_stalled"
        case transferLocked = "transfer_locked"
        case checkingResult = "checking_result"
        case sshAuthenticationFailed = "ssh_authentication_failed"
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
        case serviceUnresponsive = "service_unresponsive"
        case offlineWorkPending = "offline_work_pending"
        case running
        case startupFailed = "startup_failed"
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

        public var canCancel: Bool { self == .waitingForIdle || self == .transferring || self == .reconnecting || self == .verifying }

        public var isProgress: Bool {
            switch self {
            case .waitingForIdle, .transferring, .reconnecting, .checkingResult, .verifying, .activating, .draining, .backingUp, .switching,
                 .starting, .migrating, .cancelling: true
            default: false
            }
        }
    }

    public struct Version: Codable, Equatable, Sendable {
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
    public let receivedBytes: Int64?
    public let totalBytes: Int64?
    public let reusedBytes: Int64?
    public let bytesPerSecond: Int64?
    public let adoption: Bool?
    public let offline: Bool?
    public let canInterruptApprovals: Bool?
    public let canForce: Bool?

    public var canUpgrade: Bool {
        state == .available && inspectionId != nil && current != nil && target?.buildId != nil
            && offline != nil && canInterruptApprovals != nil
    }

    public var canStart: Bool {
        offline == true && inspectionId != nil && current?.buildId != nil
    }

    public var needsBackup: Bool {
        guard let old = current?.schemaVersion, let new = target?.schemaVersion else { return true }
        return old < new
    }

    private static func upgradeRequest(transport: BackendTransport, action: String, connectionID: String,
        expectedHostIdentity: String, inspection: UUID? = nil, operation: UUID, workloadPolicy: WorkloadPolicy? = nil) throws -> URLRequest {
        guard transport.endpoint.isLoopback, transport.workspaceScope == nil else {
            throw ClientConnectionError.outsideEndpoint
        }
        var request = try transport.endpoint.request(path: ["internal", "client-devices", action])
        request.httpMethod = "POST"
        request.timeoutInterval = 90
        request.setValue("desktop", forHTTPHeaderField: "X-Corptie-Local-Client")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        var body = ["connectionId": connectionID, "expectedHostIdentity": expectedHostIdentity,
                    "operationId": operation.uuidString.lowercased()]
        body["inspectionId"] = inspection?.uuidString.lowercased()
        body["workloadPolicy"] = workloadPolicy?.rawValue
        request.httpBody = try JSONEncoder().encode(body)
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

    /// Attach to the existing operation. A dropped status stream never resubmits an install.
    public static func watch(transport: BackendTransport, connectionID: String, expectedHostIdentity: String,
                             operation: UUID, target: Version, progress: @Sendable (Self) async -> Void) async throws -> Self {
        let request = try upgradeRequest(transport: transport, action: "backend-upgrade-watch", connectionID: connectionID,
            expectedHostIdentity: expectedHostIdentity, operation: operation)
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
            if packet.receivedBytes != nil || packet.totalBytes != nil || packet.reusedBytes != nil {
                guard let received = packet.receivedBytes, let total = packet.totalBytes, let reused = packet.reusedBytes,
                      received >= 0, received <= total, total <= 2_147_483_648,
                      reused >= 0, reused <= 2_147_483_648 - total, (packet.bytesPerSecond ?? 0) >= 0 else {
                    throw ClientConnectionError.invalidResponse
                }
            }
            if packet.state.isProgress {
                await progress(packet)
                continue
            }
            if packet.state == .completed {
                guard packet.serverId != nil, target.buildId != nil, packet.current == target else {
                    throw ClientConnectionError.invalidResponse
                }
            }
            return packet
        }
        throw URLError(.networkConnectionLost)
    }
}
