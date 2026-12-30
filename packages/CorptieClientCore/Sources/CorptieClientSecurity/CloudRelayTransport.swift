import Foundation
@_spi(AuthenticatedRelay) import CorptieClientCore
import OSLog

/// Deliberately excludes localized descriptions, URLs, bodies and credentials.
public enum ConnectionDiagnostic {
    /// WebSocket close reasons are remotely supplied. Only fixed protocol
    /// reasons may be logged; never emit arbitrary close text.
    public static func closeReason(_ data: Data?) -> String {
        guard let data, data.count <= 120, let reason = String(data: data, encoding: .utf8) else { return "absent" }
        let known = ["unknown relay connection", "relay peer is offline", "relay backpressure limit reached",
            "invalid encrypted frame header", "sender is not part of relay connection",
            "account relay connection limit reached", "peer disconnected", "device revoked", "account revoked",
            "account authorization revoked", "login expired"]
        return known.contains(reason) ? reason : "unclassified"
    }
    public static func failure(_ error: any Error) -> String {
        if error is CancellationError { return "cancelled" }
        if let update = error as? ClientUpdateRequired { return "update-required:" + update.target.rawValue }
        if let error = error as? URLError { return "url:\(error.code.rawValue)" }
        if let error = error as? CloudRelayTransportError { return "relay:\(error)" }
        if let error = error as? CloudRelayCryptoError { return "crypto:\(error)" }
        if error is DecodingError { return "protocol-decode" }
        if error as? CloudOAuthRefreshError == .invalidGrant { return "oauth:invalid-grant" }
        if let error = error as? CredentialVaultError {
            if case .keychain(let status) = error { return "keychain:\(status)" }
            return "keychain:invalid-identity"
        }
        if let error = error as? ClientServiceFailure {
            let known = ["GRANT_REVOKED", "GRANT_EXPIRED", "INVALID_DEVICE_PROOF", "ACCESS_EXPIRED",
                "LOCAL_BACKEND_UNAVAILABLE", "DEVICE_REVOKED", "INVALID_CREDENTIAL", "ROUTE_NOT_AVAILABLE", "RATE_LIMITED", "DEVICE_AUTH_REQUIRED",
                "IMAGE_SIZE_LIMIT", "IMAGE_UPLOAD_REQUIRES_HOST_UPDATE", "IMAGE_CAPABILITY_UNSUPPORTED",
                "INVALID_IMAGE_UPLOAD", "INVALID_IMAGE_CHUNK", "IMAGE_UPLOAD_OFFSET_CONFLICT",
                "IMAGE_UPLOAD_HASH_MISMATCH", "IMAGE_UPLOAD_INCOMPLETE", "IMAGE_UPLOAD_STORAGE_FULL",
                "CHAT_IMAGE_FORMAT_UNSUPPORTED", "CHAT_IMAGE_SIZE_INVALID", "BODY_TOO_LARGE"]
            return "http:\(error.statusCode):\(known.contains(error.code) ? error.code : "other")"
        }
        if let error = error as? ClientConnectionError {
            if case .httpStatus(let status) = error { return "http:\(status)" }
            return error == .invalidCredential ? "invalidCredential" : "clientConnection"
        }
        return "unclassified"
    }
}

public enum CloudRelayTransportError: Error, Equatable, Sendable {
    case invalidControlMessage
    case invalidApplicationMessage
    case disconnected
    case responseTooLarge
    case unsupportedRequest
}

public protocol CloudRelaySecureChannel: Sendable {
    func send(_ plaintext: Data) async throws
    func receive() async throws -> Data
    func close() async
}

struct CloudRelaySSEBuffer {
    private(set) var remainder = Data()
    private var suffix: UInt32 = 0
    mutating func append(_ byte: UInt8) -> Data? {
        remainder.append(byte)
        suffix = (suffix << 8) | UInt32(byte)
        guard remainder.count >= 16 * 1024 || suffix & 0xffff == 0x0a0a || suffix == 0x0d0a0d0a else { return nil }
        let event = remainder
        remainder = Data()
        return event
    }
}

/// Only exact connection IDs previously owned by this agent can be ignored.
struct CloudRelayClosedConnectionWindow {
    private(set) var entries: [UUID: Date] = [:]
    mutating func record(_ id: UUID, at now: Date = Date()) {
        entries = entries.filter { $0.value > now }
        entries[id] = now.addingTimeInterval(60)
        if entries.count > 256, let oldest = entries.min(by: { $0.value < $1.value })?.key {
            entries.removeValue(forKey: oldest)
        }
    }
    func contains(_ id: UUID, at now: Date = Date()) -> Bool {
        entries[id].map { $0 > now && $0.timeIntervalSince(now) <= 60 } ?? false
    }
}

public struct CloudRelayApplicationMessage: Codable, Equatable, Sendable {
    public enum Kind: String, Codable, Sendable {
        case request, response, chunk, cancel, syncOpen, hostSyncOpen, syncData, syncClose
    }
    public let kind: Kind
    public let id: UUID
    public let method: String?
    public let path: String?
    public let headers: [String: String]?
    public let status: Int?
    public let body: Data?
    public let final: Bool?

    public static func request(id: UUID, method: String, path: String, headers: [String: String], body: Data? = nil, final: Bool = true) -> Self {
        .init(kind: .request, id: id, method: method, path: path, headers: headers, status: nil, body: body, final: final)
    }

    public static func response(id: UUID, status: Int, headers: [String: String]) -> Self {
        .init(kind: .response, id: id, method: nil, path: nil, headers: headers, status: status, body: nil, final: nil)
    }

    public static func chunk(id: UUID, body: Data, final: Bool) -> Self {
        .init(kind: .chunk, id: id, method: nil, path: nil, headers: nil, status: nil, body: body, final: final)
    }

    public static func cancel(id: UUID) -> Self {
        .init(kind: .cancel, id: id, method: nil, path: nil, headers: nil, status: nil, body: nil, final: nil)
    }

    static func sync(_ kind: Kind, _ id: UUID, body: Data? = nil, final: Bool? = nil, status: Int? = nil,
                     principal: UUID? = nil) -> Self {
        .init(kind: kind, id: id, method: nil, path: nil,
              headers: principal.map { ["x-corptie-host-principal": $0.uuidString.lowercased()] },
              status: status, body: body, final: final)
    }

    // An optional target constraint, never a credential. The gateway verifies it
    // against the live route belonging to the authenticated peer.
    func targetPrincipal() throws -> UUID? {
        guard let value = headers?["x-corptie-host-principal"] else { return nil }
        guard let principal = UUID(uuidString: value) else { throw CloudRelayTransportError.invalidApplicationMessage }
        return principal
    }
}

/// Exactly one JSON message per logical WebSocket frame. Relay chunks retain
/// frame boundaries, so a disconnect never delivers a partial transaction.
private struct RelaySyncBuffer {
    var bytes = Data()
    mutating func append(_ chunk: CloudRelayApplicationMessage) throws -> Data? {
        guard let body = chunk.body, !body.isEmpty, body.count <= CloudRelayHTTPClient.maximumChunkBytes,
              let final = chunk.final, bytes.count <= SessionSyncClient.maximumBytes - body.count else {
            throw CloudRelayTransportError.invalidApplicationMessage
        }
        bytes.append(body)
        guard final else { return nil }
        defer { bytes = Data() }
        return bytes
    }
}

private struct RelaySyncSocket: SessionSyncSocket {
    let id: UUID
    let client: CloudRelayHTTPClient
    let stream: AsyncThrowingStream<Data, Error>
    func send(_ text: String) async throws { try await client.sendSync(Data(text.utf8), id: id) }
    func receive() async throws -> Data {
        var iterator = stream.makeAsyncIterator()
        guard let bytes = try await iterator.next() else { throw CloudRelayTransportError.disconnected }
        return bytes
    }
    func close() { Task { await client.closeSync(id) } }
}

private func relaySyncChunks(_ bytes: Data, id: UUID, send: @Sendable (CloudRelayApplicationMessage) async throws -> Void) async throws {
    guard !bytes.isEmpty, bytes.count <= SessionSyncClient.maximumBytes else { throw CloudRelayTransportError.responseTooLarge }
    for start in stride(from: 0, to: bytes.count, by: CloudRelayHTTPClient.maximumChunkBytes) {
        try Task.checkCancellation()
        let end = min(bytes.count, start + CloudRelayHTTPClient.maximumChunkBytes)
        try await send(.sync(.syncData, id, body: bytes.subdata(in: start..<end), final: end == bytes.count))
    }
}

public actor CloudRelayHTTPClient {
    public static let maximumRequestBytes = 8 * 1_024 * 1_024

    // Creation carries up to 20 MiB of media encoded in one JSON body.
    static func requestLimit(method: String?, path: String?) -> Int {
        guard method == "POST", let path,
              path.hasSuffix("/client/v1/chats/create") ||
              (path.contains("/client/v1/projects/") && path.hasSuffix("/worker-sessions")) else { return maximumRequestBytes }
        return 29 * 1_024 * 1_024
    }
    public static let maximumResponseBytes = 20 * 1_024 * 1_024
    public static let maximumChunkBytes = 16 * 1_024

    private struct PendingData {
        let url: URL
        var response: HTTPURLResponse?
        var body = Data()
        let continuation: CheckedContinuation<(Data, HTTPURLResponse), Error>
    }

    private struct PendingStream {
        let url: URL
        var response: HTTPURLResponse?
        let head: CheckedContinuation<HTTPURLResponse, Error>
        let stream: AsyncThrowingStream<Data, Error>.Continuation
        let idleTimeout: TimeInterval
        var lastActivity = ContinuousClock.now
        var receivedBytes = 0
    }

    private enum Pending { case data(PendingData), stream(PendingStream) }

    private let endpoint: BackendEndpoint
    private let channel: any CloudRelaySecureChannel
    private let diagnosticID = UUID()
    private static let log = Logger(subsystem: "com.corptie.connection", category: "MobileRelayHTTP")
    private var pending: [UUID: Pending] = [:]
    private var receiver: Task<Void, Never>?
    private var terminalError: Error?
    private var deadlines: [UUID: Task<Void, Never>] = [:]
    private struct SyncStream {
        let stream: AsyncThrowingStream<Data, Error>.Continuation
        var buffer = RelaySyncBuffer()
    }
    private var syncStreams: [UUID: SyncStream] = [:]

    public init(endpoint: BackendEndpoint, channel: any CloudRelaySecureChannel) {
        self.endpoint = endpoint
        self.channel = channel
    }

    deinit { receiver?.cancel(); for task in deadlines.values { task.cancel() } }

    public func isUsable() -> Bool { terminalError == nil }

    /// Direct Cloud access must never ask the host to provision LAN credentials.
    public static func connect(to target: CloudDevice, endpoint: BackendEndpoint,
                               credential: CloudCredential) async throws -> CloudRelayHTTPClient {
        let channel = try await CloudRelayClientChannel.connect(cloudEndpoint: endpoint,
            accessToken: credential.tokens.accessToken, deviceID: credential.identity.id,
            target: target, deviceKey: CloudRelayDeviceKey(rawRepresentation: credential.identity.privateKey))
        return CloudRelayHTTPClient(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!), channel: channel)
    }

    public nonisolated func workspaceIdentity(for target: CloudDevice) async throws -> ClientWorkspaceScope {
        let identity = try await ClientDeviceConnectionAPI(transport: transport()).routeIdentity(timeout: 10)
        guard target.isDesktopHost, target.revokedAt == nil, identity.cloudHostID == target.id,
              let server = UUID(uuidString: identity.serverId), let principal = UUID(uuidString: identity.deviceId)
        else { throw CredentialVaultError.invalidIdentity }
        return ClientWorkspaceScope(hostID: server, principalID: principal)
    }

    public nonisolated func transport(sessionSyncCache: SessionSyncCache? = nil, workspaceScope: ClientWorkspaceScope? = nil) -> BackendTransport {
        BackendTransport(endpoint: endpoint, data: { [weak self] request in
            guard let self else { throw CloudRelayTransportError.disconnected }
            return try await self.data(for: request)
        }, bytes: { [weak self] request in
            guard let self else { throw CloudRelayTransportError.disconnected }
            return try await self.bytes(for: request)
        }, sessionSyncSocket: { [weak self] in
            guard let self else { throw CloudRelayTransportError.disconnected }
            return try await self.openSync()
        }, hostSyncSocket: { [weak self] target, principal in
            guard let self else { throw CloudRelayTransportError.disconnected }
            return try await self.openSync(target: target, principal: principal)
        }, sessionSyncCache: sessionSyncCache, workspaceScope: workspaceScope)
    }

    private func openSync(target: UUID? = nil, principal: UUID? = nil) async throws -> any SessionSyncSocket {
        try startReceiver()
        let id = UUID()
        let pair = AsyncThrowingStream<Data, Error>.makeStream(bufferingPolicy: .bufferingOldest(4))
        syncStreams[id] = SyncStream(stream: pair.continuation)
        do {
            let message = CloudRelayApplicationMessage.sync(target == nil ? .syncOpen : .hostSyncOpen, id,
                body: target.map { Data($0.uuidString.utf8) }, principal: principal)
            try await channel.send(JSONEncoder().encode(message))
            return RelaySyncSocket(id: id, client: self, stream: pair.stream)
        } catch {
            syncStreams.removeValue(forKey: id)?.stream.finish(throwing: error)
            throw error
        }
    }

    fileprivate func sendSync(_ bytes: Data, id: UUID) async throws {
        guard syncStreams[id] != nil else { throw CloudRelayTransportError.disconnected }
        try await relaySyncChunks(bytes, id: id) { [channel] chunk in
            try await channel.send(JSONEncoder().encode(chunk))
        }
    }

    fileprivate func closeSync(_ id: UUID) async {
        guard let slot = syncStreams.removeValue(forKey: id) else { return }
        slot.stream.finish()
        try? await channel.send(JSONEncoder().encode(CloudRelayApplicationMessage.sync(.syncClose, id)))
    }

    public func close() async {
        receiver?.cancel()
        receiver = nil
        await channel.close()
        failAll(CloudRelayTransportError.disconnected)
    }

    private func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        try startReceiver()
        let messages = try makeRequest(request)
        let message = messages[0]
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                pending[message.id] = .data(PendingData(url: request.url!, continuation: continuation))
                Self.log.debug("Request start: channel=\(self.diagnosticID, privacy: .public) request=\(message.id, privacy: .public) kind=data")
                armDeadline(message.id, seconds: min(30, request.timeoutInterval))
                Task { await self.send(messages) }
            }
        } onCancel: { Task { await self.cancel(message.id) } }
    }

    private func bytes(for request: URLRequest) async throws -> (BackendByteStream, HTTPURLResponse) {
        try startReceiver()
        let messages = try makeRequest(request)
        let message = messages[0]
        // A state snapshot can arrive as many Relay frames before the UI starts
        // consuming. Buffer chunks, not individual bytes, to keep memory bounded.
        let pair = AsyncThrowingStream<Data, Error>.makeStream(bufferingPolicy: .bufferingOldest(512))
        pair.continuation.onTermination = { [weak self] _ in
            Task { await self?.cancel(message.id) }
        }
        // Only the reader owns the stream. Retaining it in pending would prevent
        // onTermination when an event decoder throws between reads.
        let response: HTTPURLResponse = try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                pending[message.id] = .stream(PendingStream(
                    url: request.url!, head: continuation, stream: pair.continuation,
                    idleTimeout: min(35, request.timeoutInterval)
                ))
                armDeadline(message.id, seconds: min(10, request.timeoutInterval))
                Self.log.info("Stream start: channel=\(self.diagnosticID, privacy: .public) request=\(message.id, privacy: .public)")
                Task { await self.send(messages) }
            }
        } onCancel: { Task { await self.cancel(message.id) } }
        return (BackendByteStream(chunks: pair.stream), response)
    }

    private func startReceiver() throws {
        if let terminalError { throw terminalError }
        guard receiver == nil else { return }
        receiver = Task { [weak self] in
            guard let self else { return }
            do {
                while !Task.isCancelled { try await self.consume(self.channel.receive()) }
            } catch is CancellationError { await self.failAll(CancellationError()) }
            catch {
                ClientFailureDiagnostics.log(error, operation: "relay.receive")
                await self.failAll(error)
            }
        }
    }

    private func send(_ messages: [CloudRelayApplicationMessage]) async {
        guard let id = messages.first?.id else { return }
        do {
            for message in messages {
                guard pending[id] != nil else { return }
                try Task.checkCancellation()
                try await channel.send(try JSONEncoder().encode(message))
                await Task.yield()
            }
        }
        catch {
            ClientFailureDiagnostics.log(error, operation: "relay.send")
            fail(id, error)
        }
    }

    private func cancel(_ id: UUID, error: Error = CancellationError()) async {
        guard pending[id] != nil else { return }
        fail(id, error)
        try? await channel.send(JSONEncoder().encode(CloudRelayApplicationMessage.cancel(id: id)))
    }

    private func consume(_ payload: Data) async throws {
        let message = try JSONDecoder().decode(CloudRelayApplicationMessage.self, from: payload)
        if message.kind == .syncClose {
            let error: any Error = message.status == 426 ? SyncMergeError.unsupported : CloudRelayTransportError.disconnected
            syncStreams.removeValue(forKey: message.id)?.stream.finish(throwing: error)
            return
        }
        if message.kind == .syncData {
            if let bytes = try syncStreams[message.id]?.buffer.append(message),
               case .dropped = syncStreams[message.id]?.stream.yield(bytes) {
                syncStreams[message.id]?.stream.finish(throwing: CloudRelayTransportError.responseTooLarge)
                Task { await closeSync(message.id) }
            }
            return
        }
        guard var current = pending[message.id] else { return }
        switch (message.kind, current) {
        case (.response, .data(var value)):
            Self.log.debug("Response head: request=\(message.id, privacy: .public) status=\(message.status ?? 0)")
            value.response = try response(message, url: value.url)
            current = .data(value)
        case (.response, .stream(var value)):
            Self.log.info("Stream head: request=\(message.id, privacy: .public) status=\(message.status ?? 0)")
            value.lastActivity = .now
            let response = try response(message, url: value.url)
            value.response = response
            value.head.resume(returning: response)
            current = .stream(value)
            armDeadline(message.id, seconds: value.idleTimeout)
        case (.chunk, .data(var value)):
            guard value.response != nil, let body = message.body, let final = message.final else { throw CloudRelayTransportError.invalidApplicationMessage }
            guard value.body.count + body.count <= Self.maximumResponseBytes else {
                fail(message.id, CloudRelayTransportError.responseTooLarge); return
            }
            value.body.append(body)
            if final {
                pending.removeValue(forKey: message.id)
                deadlines.removeValue(forKey: message.id)?.cancel()
                value.continuation.resume(returning: (value.body, value.response!))
                return
            }
            current = .data(value)
        case (.chunk, .stream(var value)):
            guard value.response != nil, let body = message.body, let final = message.final else { throw CloudRelayTransportError.invalidApplicationMessage }
            armDeadline(message.id, seconds: value.idleTimeout)
            value.lastActivity = .now
            value.receivedBytes += body.count
            current = .stream(value)
            for start in stride(from: 0, to: body.count, by: 16 * 1_024) {
                let end = min(body.count, start + 16 * 1_024)
                if case .dropped = value.stream.yield(body.subdata(in: start..<end)) {
                    await cancel(message.id, error: CloudRelayTransportError.responseTooLarge)
                    return
                }
            }
            if final {
                pending.removeValue(forKey: message.id)
                deadlines.removeValue(forKey: message.id)?.cancel()
                Self.log.info("Stream complete: request=\(message.id, privacy: .public) receivedBytes=\(value.receivedBytes)")
                value.stream.finish()
                return
            }
        default: throw CloudRelayTransportError.invalidApplicationMessage
        }
        pending[message.id] = current
    }

    private func response(_ message: CloudRelayApplicationMessage, url: URL) throws -> HTTPURLResponse {
        guard let status = message.status, (100...599).contains(status),
              let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: message.headers ?? [:]) else {
            throw CloudRelayTransportError.invalidApplicationMessage
        }
        return response
    }

    private func makeRequest(_ request: URLRequest) throws -> [CloudRelayApplicationMessage] {
        guard let url = request.url, endpoint.contains(url), let method = request.httpMethod,
              ["GET", "POST", "PUT", "PATCH", "DELETE"].contains(method),
              request.httpBodyStream == nil else { throw CloudRelayTransportError.unsupportedRequest }
        let body = request.httpBody
        guard (body?.count ?? 0) <= Self.requestLimit(method: method, path: url.path) else { throw CloudRelayTransportError.unsupportedRequest }
        var components = URLComponents(url: url, resolvingAgainstBaseURL: false)!
        components.scheme = nil; components.host = nil; components.port = nil; components.user = nil; components.password = nil; components.fragment = nil
        guard let path = components.string, path.hasPrefix("/"), path.utf8.count <= 8_192 else { throw CloudRelayTransportError.unsupportedRequest }
        let allowed = Set(["accept", "content-type", "if-none-match", "if-match", "last-event-id", "x-corptie-request-id", "x-corptie-detail-capabilities", "x-corptie-route-info", "range", "if-range"])
        let headers = (request.allHTTPHeaderFields ?? [:]).reduce(into: [String: String]()) { result, entry in
            let name = entry.key.lowercased()
            if allowed.contains(name) || (name == "x-corptie-host-principal" && path.hasPrefix("/client/v1/hosts/")) {
                result[name] = entry.value
            }
        }
        let id = UUID()
        guard let body, !body.isEmpty else {
            return [.request(id: id, method: method, path: path, headers: headers)]
        }
        var messages = [CloudRelayApplicationMessage.request(
            id: id, method: method, path: path, headers: headers, final: false
        )]
        var offset = 0
        while offset < body.count {
            let end = min(body.count, offset + Self.maximumChunkBytes)
            messages.append(.chunk(id: id, body: body.subdata(in: offset..<end), final: end == body.count))
            offset = end
        }
        return messages
    }

    private func fail(_ id: UUID, _ error: Error) {
        deadlines.removeValue(forKey: id)?.cancel()
        guard let value = pending.removeValue(forKey: id) else { return }
        Self.log.info("Request ended: channel=\(self.diagnosticID, privacy: .public) request=\(id, privacy: .public) reason=\(ConnectionDiagnostic.failure(error), privacy: .public)")
        switch value {
        case .data(let pending): pending.continuation.resume(throwing: error)
        case .stream(let pending):
            if pending.response == nil { pending.head.resume(throwing: error) }
            pending.stream.finish(throwing: error)
        }
    }

    private func armDeadline(_ id: UUID, seconds: TimeInterval) {
        deadlines.removeValue(forKey: id)?.cancel()
        deadlines[id] = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(max(0.01, seconds))) }
            catch { return }
            guard let self else { return }
            await self.expire(id)
        }
    }

    private func expire(_ id: UUID) async {
        guard let value = pending[id] else { return }
        switch value {
        case .data:
            Self.log.error("Deadline: request=\(id, privacy: .public) phase=data")
        case .stream(let stream):
            Self.log.error("Deadline: request=\(id, privacy: .public) phase=\(stream.response == nil ? "stream-head" : "stream-idle", privacy: .public) receivedBytes=\(stream.receivedBytes) lastActivityAgo=\(String(describing: stream.lastActivity.duration(to: .now)), privacy: .public)")
        }
        fail(id, URLError(.timedOut))
        try? await channel.send(JSONEncoder().encode(CloudRelayApplicationMessage.cancel(id: id)))
    }

    private func failAll(_ error: Error) {
        Self.log.info("Channel ended: channel=\(self.diagnosticID, privacy: .public) pending=\(self.pending.count) reason=\(ConnectionDiagnostic.failure(error), privacy: .public)")
        terminalError = error
        for slot in syncStreams.values { slot.stream.finish(throwing: error) }
        syncStreams.removeAll()
        let ids = Array(pending.keys)
        for id in ids { fail(id, error) }
    }
}

public actor CloudRelayClientChannel: CloudRelaySecureChannel {
    private static let log = Logger(subsystem: "com.corptie.connection", category: "MobileRelaySocket")
    private struct Control: Decodable {
        struct Peer: Decodable {
            let id: UUID
            let displayName: String
            let publicKey: String
        }
        let type: String
        let protocolVersion: Int?
        let connectionId: UUID?
        let deviceId: UUID?
        let peer: Peer?
        let reason: String?
    }

    private let session: URLSession
    private let socket: URLSessionWebSocketTask
    private let cipher: CloudRelayCipherSession

    private init(session: URLSession, socket: URLSessionWebSocketTask, cipher: CloudRelayCipherSession) {
        self.session = session
        self.socket = socket
        self.cipher = cipher
    }

    public static func connect(
        cloudEndpoint: BackendEndpoint,
        accessToken: String,
        deviceID: UUID,
        target: CloudDevice,
        deviceKey: CloudRelayDeviceKey
    ) async throws -> CloudRelayClientChannel {
        let started = ContinuousClock.now
        Self.log.info("Connect started")
        var components = URLComponents(url: cloudEndpoint.baseURL, resolvingAgainstBaseURL: false)!
        components.scheme = components.scheme == "https" ? "wss" : "ws"
        components.path = "/v1/relay"
        components.queryItems = [URLQueryItem(name: "deviceId", value: deviceID.uuidString.lowercased()), URLQueryItem(name: "role", value: "client")]
        guard let url = components.url else { throw CloudRelayTransportError.invalidControlMessage }
        var request = URLRequest(url: url)
        request.timeoutInterval = 10
        try CloudDPoP.authorize(&request, accessToken: accessToken, provider: cloudEndpoint.proofProvider)
        let session = URLSession(configuration: .ephemeral, delegate: CloudRelayWebSocketDelegate(), delegateQueue: nil)
        let socket = session.webSocketTask(with: request)
        socket.maximumMessageSize = 512 * 1_024
        socket.resume()
        // Bound all relay control/crypto handshake stages, not just URL loading.
        let deadline = Task {
            do { try await Task.sleep(for: .seconds(10)) } catch { return }
            socket.cancel(with: .goingAway, reason: nil)
            session.invalidateAndCancel()
        }
        defer { deadline.cancel() }
        do {
            return try await withTaskCancellationHandler {
            let ready = try await receiveControl(socket)
            guard ready.type == "ready", ready.deviceId == deviceID, let version = ready.protocolVersion
            else { throw CloudRelayTransportError.invalidControlMessage }
            try CloudRelayRouting.check(version)
            Self.log.info("Cloud socket ready: elapsed=\(String(describing: started.duration(to: .now)), privacy: .public)")
            let connect = try JSONSerialization.data(withJSONObject: [
                "type": "connect", "targetDeviceId": target.id.uuidString.lowercased(), "requestId": UUID().uuidString
            ])
            try await socket.send(.string(String(decoding: connect, as: UTF8.self)))
            let connected = try await receiveControl(socket)
            if connected.type == "rejected" {
                if connected.reason == "HOST_OFFLINE" { throw CloudRelayTransportError.disconnected }
                throw ClientConnectionError.httpStatus(403)
            }
            guard connected.type == "connected", connected.peer?.id == target.id,
                  target.isDesktopHost, target.revokedAt == nil, connected.peer?.publicKey == target.publicKey,
                  let connectionID = connected.connectionId,
                  let encodedKey = connected.peer?.publicKey, let peerKey = Data(base64Encoded: encodedKey) else {
                throw CloudRelayTransportError.invalidControlMessage
            }
            let handshake = try CloudRelayHandshake(
                connectionID: connectionID, role: .client,
                staticPrivateKey: deviceKey.privateKey, peerStaticPublicKeyData: peerKey
            )
            try await socket.send(.data(routingHeader(connectionID) + handshake.makeHello()))
            let peerFrame = try await receiveBinary(socket)
            guard peerFrame.count == 17 + 67, peerFrame.prefix(17) == routingHeader(connectionID) else {
                throw CloudRelayCryptoError.invalidHello
            }
            let cipher = try handshake.complete(peerHello: Data(peerFrame.dropFirst(17)))
            Self.log.info("E2E handshake ready: connection=\(connectionID, privacy: .public) elapsed=\(String(describing: started.duration(to: .now)), privacy: .public)")
            try Task.checkCancellation()
            return CloudRelayClientChannel(session: session, socket: socket, cipher: cipher)
            } onCancel: {
                socket.cancel(with: .goingAway, reason: nil)
                session.invalidateAndCancel()
            }
        } catch {
            ClientFailureDiagnostics.log(error, operation: "relay.connect")
            let status = (socket.response as? HTTPURLResponse)?.statusCode
            if !Task.isCancelled, !(error is CancellationError),
               !((error as NSError).domain == NSURLErrorDomain && (error as NSError).code == NSURLErrorCancelled) {
                Self.log.error("Connect failed: http=\(status ?? 0) closeCode=\(socket.closeCode.rawValue) elapsed=\(String(describing: started.duration(to: .now)), privacy: .public) reason=\(ConnectionDiagnostic.failure(error), privacy: .public)")
            }
            socket.cancel(with: .protocolError, reason: nil)
            session.invalidateAndCancel()
            if status == 401 || status == 403 { throw ClientConnectionError.httpStatus(status!) }
            throw error
        }
    }

    public func send(_ plaintext: Data) async throws {
        try await socket.send(.data(try await cipher.seal(plaintext)))
    }

    public func receive() async throws -> Data {
        do {
            while true {
                switch try await socket.receive() {
                case .data(let data): return try await cipher.open(data)
                case .string(let value):
                    if let control = try? JSONDecoder().decode(Control.self, from: Data(value.utf8)), control.type == "disconnected" {
                        Self.log.info("Peer disconnected: reason=\(ConnectionDiagnostic.closeReason(control.reason.map { Data($0.utf8) }), privacy: .public)")
                        throw CloudRelayTransportError.disconnected
                    }
                @unknown default: throw CloudRelayTransportError.disconnected
                }
            }
        } catch {
            ClientFailureDiagnostics.log(error, operation: "relay.mobileReceive")
            Self.log.info("Mobile cloud receive ended: closeCode=\(self.socket.closeCode.rawValue) peerReason=\(ConnectionDiagnostic.closeReason(self.socket.closeReason), privacy: .public) reason=\(ConnectionDiagnostic.failure(error), privacy: .public)")
            if socket.closeCode.rawValue == 4003 { throw ClientConnectionError.invalidCredential }
            throw error
        }
    }

    public func close() async {
        Self.log.info("Mobile socket closing: initiator=local")
        socket.cancel(with: .normalClosure, reason: nil)
        session.invalidateAndCancel()
    }

    private static func receiveControl(_ socket: URLSessionWebSocketTask) async throws -> Control {
        while true {
            switch try await socket.receive() {
            case .string(let text): return try JSONDecoder().decode(Control.self, from: Data(text.utf8))
            case .data: continue
            @unknown default: throw CloudRelayTransportError.invalidControlMessage
            }
        }
    }

    private static func receiveBinary(_ socket: URLSessionWebSocketTask) async throws -> Data {
        while true {
            switch try await socket.receive() {
            case .data(let data): return data
            case .string: continue
            @unknown default: throw CloudRelayTransportError.invalidControlMessage
            }
        }
    }
}

private func routingHeader(_ connectionID: UUID) -> Data {
    Data([CloudRelayRouting.version]) + CloudRelayHandshake.connectionData(connectionID)
}

private final class CloudRelayWebSocketDelegate: NSObject, URLSessionTaskDelegate, Sendable {
    func urlSession(
        _ session: URLSession, task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest
    ) async -> URLRequest? { nil }
}

public actor CloudRelayMacAgent {
    private static let log = Logger(subsystem: "com.corptie.connection", category: "MacRelay")
    private struct Control: Decodable {
        struct Peer: Decodable {
            let id: UUID
            let displayName: String
            let deviceIcon: DeviceIcon?
            let publicKey: String

            var registration: [String: String] {
                var fields = ["cloudDeviceId": id.uuidString.lowercased(), "name": displayName]
                fields["deviceIcon"] = deviceIcon?.rawValue
                return fields
            }
        }
        let type: String
        let protocolVersion: Int?
        let connectionId: UUID?
        let deviceId: UUID?
        let peer: Peer?
        let reason: String?
    }

    private struct Connection {
        final class Upload {
            let request: CloudRelayApplicationMessage
            let limit: Int
            var body = Data()
            init(request: CloudRelayApplicationMessage) {
                self.request = request
                limit = CloudRelayHTTPClient.requestLimit(method: request.method, path: request.path)
            }
        }
        let handshake: CloudRelayHandshake
        let peer: Control.Peer
        var cipher: CloudRelayCipherSession?
        var requests: [UUID: Task<Void, Never>] = [:]
        var uploads: [UUID: Upload] = [:]
        var registration: Task<Void, Error>?
        var syncSockets: [UUID: any SessionSyncSocket] = [:]
        var syncBuffers: [UUID: RelaySyncBuffer] = [:]
    }

    private let session: URLSession
    private let socket: URLSessionWebSocketTask
    private let localTransport: BackendTransport
    private let deviceKey: CloudRelayDeviceKey
    private var connections: [UUID: Connection] = [:]
    private var closedConnections = CloudRelayClosedConnectionWindow()
    private let sendScheduler = CloudRelaySendScheduler()

    private init(
        session: URLSession,
        socket: URLSessionWebSocketTask,
        localTransport: BackendTransport,
        deviceKey: CloudRelayDeviceKey
    ) {
        self.session = session
        self.socket = socket
        self.localTransport = localTransport
        self.deviceKey = deviceKey
    }

    public static func connect(
        cloudEndpoint: BackendEndpoint,
        accessToken: String,
        deviceID: UUID,
        localBackend: BackendEndpoint,
        localAccessToken: String,
        deviceKey: CloudRelayDeviceKey
    ) async throws -> CloudRelayMacAgent {
        guard localBackend.isLoopback else { throw CloudRelayTransportError.unsupportedRequest }
        var components = URLComponents(url: cloudEndpoint.baseURL, resolvingAgainstBaseURL: false)!
        components.scheme = components.scheme == "https" ? "wss" : "ws"
        components.path = "/v1/relay"
        components.queryItems = [URLQueryItem(name: "deviceId", value: deviceID.uuidString.lowercased()), URLQueryItem(name: "role", value: "host")]
        guard let url = components.url else { throw CloudRelayTransportError.invalidControlMessage }
        var request = URLRequest(url: url)
        try CloudDPoP.authorize(&request, accessToken: accessToken, provider: cloudEndpoint.proofProvider)
        let session = URLSession(configuration: .ephemeral, delegate: CloudRelayWebSocketDelegate(), delegateQueue: nil)
        let socket = session.webSocketTask(with: request)
        socket.maximumMessageSize = 512 * 1_024
        socket.resume()
        do {
            guard case .string(let text) = try await socket.receive() else { throw CloudRelayTransportError.invalidControlMessage }
            let ready = try JSONDecoder().decode(Control.self, from: Data(text.utf8))
            guard ready.type == "ready", ready.deviceId == deviceID, let version = ready.protocolVersion
            else { throw CloudRelayTransportError.invalidControlMessage }
            try CloudRelayRouting.check(version)
        } catch {
            socket.cancel(with: .protocolError, reason: nil)
            session.invalidateAndCancel()
            throw error
        }
        return try CloudRelayMacAgent(
            session: session,
            socket: socket,
            localTransport: BackendTransport(endpoint: localBackend, bearerToken: localAccessToken),
            deviceKey: deviceKey
        )
    }

    /// Runs until the authenticated socket closes. Callers own retry/backoff
    /// and token refresh so account policy remains outside the relay protocol.
    private var renewAfter = Date.distantFuture
    private var renewOnUse: (@Sendable () async -> Date?)?
    private var renewal: Task<Void, Never>?

    private func checkActiveLogin() {
        guard renewAfter <= Date(), renewal == nil, let renewOnUse else { return }
        renewal = Task {
            defer { renewal = nil }
            renewAfter = await renewOnUse() ?? Date().addingTimeInterval(30)
        }
    }

    public func run(renewAfter: Date = .distantFuture,
                    renewOnUse: (@Sendable () async -> Date?)? = nil) async throws {
        self.renewAfter = renewAfter
        self.renewOnUse = renewOnUse
        defer { renewal?.cancel(); self.renewOnUse = nil; terminate() }
        Self.log.info("Mac cloud socket ready")
        do {
            while !Task.isCancelled {
                switch try await socket.receive() {
                case .string(let text): try handleControl(Data(text.utf8))
                case .data(let frame): try await handleFrame(frame)
                @unknown default: throw CloudRelayTransportError.disconnected
                }
            }
        } catch {
            ClientFailureDiagnostics.log(error, operation: "relay.macReceive")
            if !Task.isCancelled, !(error is CancellationError),
               !((error as NSError).domain == NSURLErrorDomain && (error as NSError).code == NSURLErrorCancelled) {
                Self.log.error("Mac cloud socket ended: closeCode=\(self.socket.closeCode.rawValue) peerReason=\(ConnectionDiagnostic.closeReason(self.socket.closeReason), privacy: .public) connections=\(self.connections.count) reason=\(ConnectionDiagnostic.failure(error), privacy: .public)")
            }
            if socket.closeCode.rawValue == 4003 { throw ClientConnectionError.invalidCredential }
            throw error
        }
    }

    public func close() {
        terminate()
    }

    private func handleControl(_ data: Data) throws {
        let control = try JSONDecoder().decode(Control.self, from: data)
        if control.type == "incoming", let id = control.connectionId, let peer = control.peer,
           let peerKey = Data(base64Encoded: peer.publicKey) {
            let handshake = try CloudRelayHandshake(
                connectionID: id, role: .host,
                staticPrivateKey: deviceKey.privateKey, peerStaticPublicKeyData: peerKey
            )
            connections[id] = Connection(handshake: handshake, peer: peer)
            Self.log.info("Peer incoming: connection=\(id, privacy: .public)")
            Task { [weak self] in try? await self?.sendRaw(routingHeader(id) + handshake.makeHello()) }
            return
        }
        if control.type == "disconnected", let id = control.connectionId {
            Self.log.info("Peer disconnected: connection=\(id, privacy: .public) reason=\(ConnectionDiagnostic.closeReason(control.reason.map { Data($0.utf8) }), privacy: .public)")
            removeConnection(id)
            return
        }
        if control.type == "device_revoked", let deviceID = control.deviceId {
            for id in connections.keys.filter({ connections[$0]?.peer.id == deviceID }) { removeConnection(id) }
            Task { [weak self] in await self?.revokeCloudGrant(deviceID: deviceID) }
            return
        }
        if control.type == "account_revoked" {
            for id in Array(connections.keys) { removeConnection(id) }
            Task { [weak self] in await self?.revokeCloudGrant(deviceID: nil) }
            return
        }
        if control.type != "ready" { throw CloudRelayTransportError.invalidControlMessage }
    }

    private func handleFrame(_ frame: Data) async throws {
        guard frame.count >= 17, frame[0] == CloudRelayRouting.version else {
            throw CloudRelayCryptoError.invalidFrame
        }
        let connectionID = try uuid(frame.subdata(in: 1..<17))
        guard var connection = connections[connectionID] else {
            if closedConnections.contains(connectionID) { return }
            throw CloudRelayTransportError.invalidControlMessage
        }
        if connection.cipher == nil {
            connection.cipher = try connection.handshake.complete(peerHello: Data(frame.dropFirst(17)))
            connections[connectionID] = connection
            Self.log.info("E2E handshake ready: connection=\(connectionID, privacy: .public)")
            return
        }
        let plaintext = try await connection.cipher!.open(frame)
        // A request can finish or a peer can be revoked while the cipher
        // actor is opening the frame. Mutate the current connection record.
        guard let live = connections[connectionID] else { return }
        connection = live
        let message = try JSONDecoder().decode(CloudRelayApplicationMessage.self, from: plaintext)
        switch message.kind {
        case .syncOpen, .hostSyncOpen:
            checkActiveLogin()
            guard connection.syncSockets[message.id] == nil,
                  connection.requests[message.id] == nil else { throw CloudRelayTransportError.invalidApplicationMessage }
            do {
                try await registerPeer(connectionID: connectionID)
                let target = message.body.flatMap { String(data: $0, encoding: .utf8) }.flatMap(UUID.init(uuidString:))
                guard message.kind == .syncOpen || target != nil else { throw CloudRelayTransportError.invalidApplicationMessage }
                let channel = try await localTransport.openSessionSyncSocket(relayPeerID: connection.peer.id,
                    targetHostID: message.kind == .hostSyncOpen ? target : nil,
                    targetPrincipalID: message.kind == .hostSyncOpen ? try message.targetPrincipal() : nil)
                guard connections[connectionID] != nil else { channel.close(); return }
                connections[connectionID]?.syncSockets[message.id] = channel
                connections[connectionID]?.syncBuffers[message.id] = RelaySyncBuffer()
                connections[connectionID]?.requests[message.id] = Task { [weak self] in
                    await self?.forwardSync(channel, id: message.id, connectionID: connectionID)
                }
            } catch {
                try? await send(.sync(.syncClose, message.id), on: connectionID)
            }
        case .syncData:
            guard let channel = connection.syncSockets[message.id] else { return }
            if let bytes = try connections[connectionID]?.syncBuffers[message.id]?.append(message) {
                guard let text = String(data: bytes, encoding: .utf8) else { throw CloudRelayTransportError.invalidApplicationMessage }
                do { try await channel.send(text) }
                catch {
                    guard connections[connectionID]?.syncSockets[message.id] != nil else { return }
                    endSync(message.id, on: connectionID)
                    let status = (error as? SyncMergeError) == .unsupported ? 426 : nil
                    try? await send(.sync(.syncClose, message.id, status: status), on: connectionID)
                }
            }
        case .syncClose:
            endSync(message.id, on: connectionID)
        case .request:
            checkActiveLogin()
            guard connection.requests[message.id] == nil, connection.uploads[message.id] == nil,
                  let final = message.final else { throw CloudRelayTransportError.invalidApplicationMessage }
            if final {
                connection.requests[message.id] = Task { [weak self] in await self?.serve(message, connectionID: connectionID) }
            } else {
                connection.uploads[message.id] = Connection.Upload(request: message)
            }
            connections[connectionID] = connection
        case .chunk:
            guard let upload = connection.uploads[message.id], let body = message.body, let final = message.final,
                  upload.body.count + body.count <= upload.limit else {
                throw CloudRelayTransportError.invalidApplicationMessage
            }
            upload.body.append(body)
            if final {
                connection.uploads.removeValue(forKey: message.id)
                let request = CloudRelayApplicationMessage.request(
                    id: upload.request.id,
                    method: upload.request.method ?? "",
                    path: upload.request.path ?? "",
                    headers: upload.request.headers ?? [:],
                    body: upload.body
                )
                connection.requests[message.id] = Task { [weak self] in await self?.serve(request, connectionID: connectionID) }
                connections[connectionID] = connection
            }
        case .cancel:
            connection.requests.removeValue(forKey: message.id)?.cancel()
            connection.uploads.removeValue(forKey: message.id)
            connections[connectionID] = connection
        case .response: throw CloudRelayTransportError.invalidApplicationMessage
        }
    }

    private func endSync(_ id: UUID, on connectionID: UUID, cancelReader: Bool = true) {
        guard let channel = connections[connectionID]?.syncSockets.removeValue(forKey: id) else { return }
        connections[connectionID]?.syncBuffers.removeValue(forKey: id)
        let reader = connections[connectionID]?.requests.removeValue(forKey: id)
        if cancelReader { reader?.cancel() }
        channel.close()
    }

    private func forwardSync(_ channel: any SessionSyncSocket, id: UUID, connectionID: UUID) async {
        var status: Int?
        do {
            while !Task.isCancelled {
                let bytes = try await channel.receive()
                try await relaySyncChunks(bytes, id: id) { chunk in
                    try await self.send(chunk, on: connectionID, priority: .interactive)
                }
            }
        } catch SyncMergeError.unsupported { status = 426 }
        catch { }
        if connections[connectionID]?.syncSockets[id] != nil {
            endSync(id, on: connectionID, cancelReader: false)
            try? await send(.sync(.syncClose, id, status: status), on: connectionID)
        }
    }

    private func serve(_ message: CloudRelayApplicationMessage, connectionID: UUID) async {
        let started = ContinuousClock.now
        Self.log.debug("Local request start: connection=\(connectionID, privacy: .public) request=\(message.id, privacy: .public)")
        do {
            guard let connection = connections[connectionID] else { throw CloudRelayTransportError.disconnected }
            if message.path != "/client/v1/cloud/offline-lan-grant" {
                try await registerPeer(connectionID: connectionID)
            }
            let request = try message.path == "/client/v1/cloud/offline-lan-grant"
                ? cloudGrantRequest(message, peer: connection.peer)
                : Self.localRequest(message, peerID: connection.peer.id, endpoint: localTransport.endpoint)
            let responsePriority = CloudRelaySendPriority.response(to: request)
            if responsePriority == .image {
                let trace = request.value(forHTTPHeaderField: "X-Corptie-Request-Id").flatMap(UUID.init(uuidString:))?.uuidString ?? "absent"
                Self.log.info("Image relay started: request=\(message.id, privacy: .public) clientRequest=\(trace, privacy: .public)")
            }
            if request.value(forHTTPHeaderField: "Accept")?.hasPrefix("text/event-stream") == true {
                let (bytes, response) = try await localTransport.bytes(for: request)
                Self.log.info("Local stream head: connection=\(connectionID, privacy: .public) request=\(message.id, privacy: .public) status=\(response.statusCode) elapsed=\(String(describing: started.duration(to: .now)), privacy: .public)")
                try await send(.response(id: message.id, status: response.statusCode, headers: Self.responseHeaders(response)), on: connectionID)
                var buffer = CloudRelaySSEBuffer()
                var lastFlushLog = ContinuousClock.now
                var flushedBytes = 0
                var streamPriority = CloudRelaySendPriority.interactive
                for try await byte in bytes {
                    try Task.checkCancellation()
                    if let chunk = buffer.append(byte) {
                        let prefix = String(decoding: chunk.prefix(256), as: UTF8.self)
                        if prefix.hasPrefix("id:") || prefix.hasPrefix("event:") {
                            streamPriority = prefix.contains("event: timeline-snapshot") || prefix.contains("event: control-snapshot")
                                ? .background : (prefix.contains("event: command-receipt") || prefix.contains("event: heartbeat") ? .control : .interactive)
                        }
                        try await send(.chunk(id: message.id, body: chunk, final: false), on: connectionID, priority: streamPriority)
                        flushedBytes += chunk.count
                        if lastFlushLog.duration(to: .now) >= .seconds(10) {
                            Self.log.info("Stream relay progress: request=\(message.id, privacy: .public) sentBytes=\(flushedBytes)")
                            lastFlushLog = .now
                        }
                        await Task.yield()
                    }
                }
                try await send(.chunk(id: message.id, body: buffer.remainder, final: true), on: connectionID, priority: streamPriority)
            } else if request.httpMethod == "GET" {
                // Pull at most one chunk ahead. Awaiting the shared writer
                // propagates history pacing back to the local HTTP producer.
                let (bytes, response) = try await localTransport.bytes(for: request)
                try await send(.response(id: message.id, status: response.statusCode, headers: Self.responseHeaders(response)), on: connectionID)
                var chunk = Data()
                var total = 0
                for try await byte in bytes {
                    try Task.checkCancellation()
                    chunk.append(byte); total += 1
                    guard total <= CloudRelayHTTPClient.maximumResponseBytes else { throw CloudRelayTransportError.responseTooLarge }
                    if chunk.count == CloudRelayHTTPClient.maximumChunkBytes {
                        try await send(.chunk(id: message.id, body: chunk, final: false), on: connectionID, priority: responsePriority)
                        chunk.removeAll(keepingCapacity: true)
                    }
                }
                try await send(.chunk(id: message.id, body: chunk, final: true), on: connectionID, priority: responsePriority)
                Self.log.info("History response: request=\(message.id, privacy: .public) status=\(response.statusCode) bytes=\(total) elapsed=\(String(describing: started.duration(to: .now)), privacy: .public)")
            } else {
                let (body, response) = try await localTransport.data(for: request)
                Self.log.debug("Local response: request=\(message.id, privacy: .public) status=\(response.statusCode) bytes=\(body.count) elapsed=\(String(describing: started.duration(to: .now)), privacy: .public)")
                guard body.count <= CloudRelayHTTPClient.maximumResponseBytes else { throw CloudRelayTransportError.responseTooLarge }
                try await send(.response(id: message.id, status: response.statusCode, headers: Self.responseHeaders(response)), on: connectionID)
                if body.isEmpty {
                    try await send(.chunk(id: message.id, body: Data(), final: true), on: connectionID)
                } else {
                    for offset in stride(from: 0, to: body.count, by: CloudRelayHTTPClient.maximumChunkBytes) {
                        try Task.checkCancellation()
                        let end = min(body.count, offset + CloudRelayHTTPClient.maximumChunkBytes)
                        try await send(.chunk(id: message.id, body: body.subdata(in: offset..<end), final: end == body.count), on: connectionID, priority: responsePriority)
                        await Task.yield()
                    }
                }
            }
        } catch is CancellationError { }
        catch let failure as ClientServiceFailure {
            ClientFailureDiagnostics.log(failure, operation: "relay.localRequest")
            Self.log.error("Local request failed: request=\(message.id, privacy: .public) reason=\(ConnectionDiagnostic.failure(failure), privacy: .public)")
            await sendFailure(id: message.id, status: failure.statusCode, code: failure.code, connectionID: connectionID)
        } catch let failure as ClientConnectionError {
            ClientFailureDiagnostics.log(failure, operation: "relay.localRequest")
            Self.log.error("Local request failed: request=\(message.id, privacy: .public) reason=\(ConnectionDiagnostic.failure(failure), privacy: .public)")
            let status: Int
            if case .httpStatus(let value) = failure { status = value } else { status = 502 }
            await sendFailure(id: message.id, status: status, code: "LOCAL_BACKEND_UNAVAILABLE", connectionID: connectionID)
        } catch {
            ClientFailureDiagnostics.log(error, operation: "relay.localRequest")
            if !Task.isCancelled, !((error as NSError).domain == NSURLErrorDomain && (error as NSError).code == NSURLErrorCancelled) {
                Self.log.error("Local request failed: request=\(message.id, privacy: .public) reason=\(ConnectionDiagnostic.failure(error), privacy: .public)")
            }
            await sendFailure(id: message.id, status: 502, code: "LOCAL_BACKEND_UNAVAILABLE", connectionID: connectionID)
        }
        connections[connectionID]?.requests.removeValue(forKey: message.id)
        Self.log.debug("Local request finished: request=\(message.id, privacy: .public) elapsed=\(String(describing: started.duration(to: .now)), privacy: .public)")
    }

    private func cloudGrantRequest(_ message: CloudRelayApplicationMessage, peer: Control.Peer) throws -> URLRequest {
        guard message.method == "POST", message.body?.isEmpty != false else {
            throw CloudRelayTransportError.unsupportedRequest
        }
        var request = try localTransport.endpoint.request(path: ["internal", "client-devices", "cloud-grant"])
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(peer.registration)
        return request
    }

    private func revokeCloudGrant(deviceID: UUID?) async {
        do {
            var request = try localTransport.endpoint.request(path: ["internal", "client-devices", "cloud-revoke"])
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            let revokedDevice: Any = deviceID?.uuidString.lowercased() ?? NSNull()
            request.httpBody = try JSONSerialization.data(withJSONObject: [
                "cloudDeviceId": revokedDevice
            ])
            _ = try await localTransport.data(for: request)
        } catch {
            ClientFailureDiagnostics.log(error, operation: "relay.revokeCloudGrant")
            // The Mac controller performs a full device reconciliation on reconnect.
        }
    }

    private func registerPeer(connectionID: UUID) async throws {
        guard var connection = connections[connectionID] else { throw CloudRelayTransportError.disconnected }
        if let registration = connection.registration { return try await registration.value }
        let peer = connection.peer, transport = localTransport
        let registration = Task {
            var request = try transport.endpoint.request(path: ["internal", "client-devices", "cloud-register"])
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONEncoder().encode(peer.registration)
            _ = try await transport.data(for: request)
        }
        connection.registration = registration; connections[connectionID] = connection
        do { try await registration.value }
        catch {
            ClientFailureDiagnostics.log(error, operation: "relay.registerPeer")
            connections[connectionID]?.registration = nil; throw error
        }
        guard connections[connectionID] != nil else { throw CloudRelayTransportError.disconnected }
    }

    static func localRequest(_ message: CloudRelayApplicationMessage, peerID: UUID, endpoint: BackendEndpoint) throws -> URLRequest {
        guard let method = message.method, ["GET", "POST", "PUT", "PATCH", "DELETE"].contains(method),
              let path = message.path, path.hasPrefix("/client/"), !path.contains("\\"),
              let relative = URL(string: path, relativeTo: endpoint.baseURL),
              endpoint.contains(relative.absoluteURL),
              (message.body?.count ?? 0) <= CloudRelayHTTPClient.requestLimit(method: method, path: path) else {
            throw CloudRelayTransportError.unsupportedRequest
        }
        var request = URLRequest(url: relative.absoluteURL)
        request.httpMethod = method
        request.httpBody = message.body
        let allowed = Set(["accept", "content-type", "if-none-match", "if-match", "last-event-id", "x-corptie-request-id", "x-corptie-detail-capabilities", "x-corptie-route-info", "range", "if-range"])
        for (name, value) in message.headers ?? [:] where allowed.contains(name.lowercased()) {
            request.setValue(value, forHTTPHeaderField: name)
        }
        if path.hasPrefix("/client/v1/hosts/"), let principal = try message.targetPrincipal() {
            request.setValue(principal.uuidString.lowercased(), forHTTPHeaderField: "X-Corptie-Host-Principal")
        }
        // The peer comes from the authenticated cloud control plane AND the
        // completed E2E handshake, never from mobile HTTP headers or a body.
        request.setValue(peerID.uuidString.lowercased(), forHTTPHeaderField: "X-Corptie-Relay-Cloud-Device-Id")
        return request
    }

    private func sendFailure(id: UUID, status: Int, code: String, connectionID: UUID) async {
        let data = (try? JSONEncoder().encode(["code": code])) ?? Data()
        try? await send(.response(id: id, status: status, headers: ["Content-Type": "application/json"]), on: connectionID)
        try? await send(.chunk(id: id, body: data, final: true), on: connectionID)
    }

    static func responseHeaders(_ response: HTTPURLResponse) -> [String: String] {
        let allowed = Set(["content-type", "content-length", "content-encoding", "content-range", "accept-ranges", "etag", "cache-control", "x-corptie-revision", "x-corptie-image-variant"])
        return response.allHeaderFields.reduce(into: [:]) { result, entry in
            guard let name = entry.key as? String, let value = entry.value as? String, allowed.contains(name.lowercased()) else { return }
            result[name] = value
        }
    }

    private func send(_ message: CloudRelayApplicationMessage, on connectionID: UUID,
                      priority: CloudRelaySendPriority = .control) async throws {
        let plaintext = try JSONEncoder().encode(message)
        try await sendScheduler.send(bytes: plaintext.count + 41, priority: priority) { [weak self] in
            guard let self else { throw CloudRelayTransportError.disconnected }
            try await self.sealAndSend(plaintext, on: connectionID)
        }
    }

    private func sealAndSend(_ plaintext: Data, on connectionID: UUID) async throws {
        guard let cipher = connections[connectionID]?.cipher else { throw CloudRelayTransportError.disconnected }
        try await sendRaw(try await cipher.seal(plaintext))
    }

    private func sendRaw(_ data: Data) async throws { try await socket.send(.data(data)) }

    private func removeConnection(_ id: UUID) {
        guard let removed = connections.removeValue(forKey: id) else { return }
        closedConnections.record(id)
        Self.log.info("Peer removed: connection=\(id, privacy: .public) requests=\(removed.requests.count) uploads=\(removed.uploads.count)")
        removed.registration?.cancel()
        for channel in removed.syncSockets.values { channel.close() }
        for task in removed.requests.values { task.cancel() }
    }

    private func terminate() {
        Task { await sendScheduler.close() }
        for id in Array(connections.keys) { removeConnection(id) }
        socket.cancel(with: .normalClosure, reason: nil)
        session.invalidateAndCancel()
    }

    private func uuid(_ data: Data) throws -> UUID {
        guard data.count == 16 else { throw CloudRelayTransportError.invalidApplicationMessage }
        let bytes = [UInt8](data)
        let tuple: uuid_t = (bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7], bytes[8], bytes[9], bytes[10], bytes[11], bytes[12], bytes[13], bytes[14], bytes[15])
        return UUID(uuid: tuple)
    }
}
