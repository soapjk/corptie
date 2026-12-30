import Foundation
import Security
import os

public struct DevicePairingFailure: Error, Sendable {
    public let code: String
}

public struct ClientServiceFailure: LocalizedError, Equatable, Sendable {
    public let statusCode: Int
    public let code: String
    public let message: String?
    public let busyContext: ClientWorktreeBusyContext?
    public let candidate: ClientIntegrationCandidate?
    public let candidateDiff: ClientWorktreeCandidateDiff?
    public let diagnosis: ClientWorktreeDeliveryDiagnosis?

    public var errorDescription: String? { message.map { "\($0)（\(code)）" } ?? code }

    public init(statusCode: Int, code: String, message: String? = nil, busyContext: ClientWorktreeBusyContext? = nil,
                candidate: ClientIntegrationCandidate? = nil, candidateDiff: ClientWorktreeCandidateDiff? = nil,
                diagnosis: ClientWorktreeDeliveryDiagnosis? = nil) {
        self.statusCode = statusCode
        self.code = code
        self.message = message == code ? nil : message
        self.busyContext = busyContext
        self.candidate = candidate
        self.candidateDiff = candidateDiff
        self.diagnosis = diagnosis
    }
}

public struct BackendByteStream: AsyncSequence, Sendable {
    public typealias Element = UInt8
    fileprivate final class NativeOwner: Sendable {
        let bytes: URLSession.AsyncBytes
        init(_ bytes: URLSession.AsyncBytes) { self.bytes = bytes }
        deinit { bytes.task.cancel() }
    }
    public struct AsyncIterator: AsyncIteratorProtocol {
        private let owner: NativeOwner?
        private var native: URLSession.AsyncBytes.AsyncIterator?
        private var bytes: AsyncThrowingStream<UInt8, Error>.Iterator?
        private var chunks: AsyncThrowingStream<Data, Error>.Iterator?
        private var chunk = Data()
        private var offset = 0

        fileprivate init(native: NativeOwner) { owner = native; self.native = native.bytes.makeAsyncIterator() }
        fileprivate init(bytes: AsyncThrowingStream<UInt8, Error>.Iterator) { owner = nil; self.bytes = bytes }
        fileprivate init(chunks: AsyncThrowingStream<Data, Error>.Iterator) { owner = nil; self.chunks = chunks }

        public mutating func next() async throws -> UInt8? {
            if var native {
                let value = try await native.next()
                self.native = native
                return value
            }
            if var bytes {
                let value = try await bytes.next()
                self.bytes = bytes
                return value
            }
            if Task.isCancelled, var chunks {
                _ = try await chunks.next() // Deliver cancellation to the relay continuation.
                throw CancellationError()
            }
            if offset < chunk.count {
                defer { offset += 1 }
                return chunk[offset]
            }
            guard var chunks else { return nil }
            while let next = try await chunks.next() {
                if next.isEmpty { continue }
                chunk = next
                offset = 1
                self.chunks = chunks
                return chunk[0]
            }
            self.chunks = nil
            return nil
        }
    }

    fileprivate let native: NativeOwner?
    private let bytes: AsyncThrowingStream<UInt8, Error>?
    private let chunks: AsyncThrowingStream<Data, Error>?

    public init(_ stream: AsyncThrowingStream<UInt8, Error>) { native = nil; bytes = stream; chunks = nil }
    public init(chunks stream: AsyncThrowingStream<Data, Error>) { native = nil; bytes = nil; chunks = stream }
    fileprivate init(native: URLSession.AsyncBytes) { self.native = NativeOwner(native); bytes = nil; chunks = nil }
    public func makeAsyncIterator() -> AsyncIterator {
        if let native { return AsyncIterator(native: native) }
        if let bytes { return AsyncIterator(bytes: bytes.makeAsyncIterator()) }
        return AsyncIterator(chunks: chunks!.makeAsyncIterator())
    }

    fileprivate func collectImage(total: Int64?, maximum: Int = ClientImageDataCollector.maximum, progress: @escaping @Sendable (ClientImageProgress) -> Void, chunkReceived: @Sendable (Data) throws -> Void = { _ in }) async throws -> Data {
        guard let chunks else { return try await ClientImageDataCollector.collect(self, total: total, progress: progress, maximum: maximum, chunk: chunkReceived) }
        guard total == nil || total! <= maximum else { throw URLError(.dataLengthExceedsMaximum) }
        var data = Data(), last = ContinuousClock.now
        if let total { data.reserveCapacity(Int(total)) }
        progress(.init(received: 0, total: total))
        for try await chunk in chunks {
            try Task.checkCancellation()
            guard chunk.count <= maximum - data.count else { throw URLError(.dataLengthExceedsMaximum) }
            data.append(chunk)
            try chunkReceived(chunk)
            if last.duration(to: .now) >= .milliseconds(100) {
                last = .now
                progress(.init(received: Int64(data.count), total: total))
            }
        }
        try Task.checkCancellation()
        guard !data.isEmpty else { throw URLError(.zeroByteResource) }
        guard total == nil || Int64(data.count) == total else { throw URLError(.networkConnectionLost) }
        progress(.init(received: Int64(data.count), total: total))
        return data
    }
}

/// Explicit endpoint ownership: no global URLSession overrides or automatic mutation retries.
public final class BackendTransport: Sendable {
    private struct ServiceFailureBody: Decodable {
        let code: String
        let error: String?
        let message: String?
        let busyContext: ClientWorktreeBusyContext?
        let candidate: ClientIntegrationCandidate?
        let diff: ClientWorktreeCandidateDiff?
        let diagnosis: ClientWorktreeDeliveryDiagnosis?

        private enum CodingKeys: String, CodingKey { case code, error, message, busyContext, candidate, diff, diagnosis }
        init(from decoder: Decoder) throws {
            let fields = try decoder.container(keyedBy: CodingKeys.self)
            code = try fields.decode(String.self, forKey: .code)
            error = try fields.decodeIfPresent(String.self, forKey: .error)
            message = try fields.decodeIfPresent(String.self, forKey: .message)
            busyContext = try fields.decodeIfPresent(ClientWorktreeBusyContext.self, forKey: .busyContext)
            // Optional Worktree detail must not hide the original service error.
            candidate = code == "PLAN_REFRESH_REQUIRED" ? (try? fields.decode(ClientIntegrationCandidate.self, forKey: .candidate)) : nil
            diff = candidate == nil ? nil : (try? fields.decodeIfPresent(ClientWorktreeCandidateDiff.self, forKey: .diff))
            diagnosis = try? fields.decodeIfPresent(ClientWorktreeDeliveryDiagnosis.self, forKey: .diagnosis)
        }
    }
    public typealias DataHandler = @Sendable (URLRequest) async throws -> (Data, HTTPURLResponse)
    public typealias ByteHandler = @Sendable (URLRequest) async throws -> (BackendByteStream, HTTPURLResponse)

    public let endpoint: BackendEndpoint
    /// The endpoint of a relayed workspace is still loopback. Use the grant,
    /// never the URL or an SSH alias, to isolate cached presentation state.
    public let workspaceScope: ClientWorkspaceScope?
    private let workspaceGateway: BackendTransport?

    /// The grant can outlive the gateway credentials. Keep the existing sync
    /// socket only when both wrappers use the same authenticated origin.
    public func sharesWorkspaceConnection(with other: BackendTransport) -> Bool {
        if self === other { return true }
        guard let workspaceScope, let workspaceGateway else { return false }
        return workspaceScope == other.workspaceScope && workspaceGateway === other.workspaceGateway
    }
    private let session: URLSession?
    private let bearerToken: String?
    private let deviceBound: Bool
    private let pairingOnly: Bool
    private let dataHandler: DataHandler?
    private let byteHandler: ByteHandler?
    private let hostSyncSocketFactory: (@Sendable (UUID, UUID?) async throws -> any SessionSyncSocket)?
    private let syncSocketFactory: SessionSyncClient.SocketFactory?
    private let sessionSyncCache: SessionSyncCache?
    let modelCatalogs = ClientComposerCatalogs()
    let usageReads = ClientSharedRead<UsageReadKey, ClientSessionUsage>()
    private let syncClient = OSAllocatedUnfairLock<SessionSyncClient?>(initialState: nil)

    /// A transport belongs to one authenticated origin. All its windows share
    /// the connection, including the certificate pin and redirect policy.
    public var sessionSync: SessionSyncClient {
        syncClient.withLock { stored in
            if let stored { return stored }
            let client = SessionSyncClient(connect: { [weak self] in
                guard let self else { throw CancellationError() }
                return try await self.openSessionSyncSocket()
            }, history: { [weak self] id, before in
                guard let self else { throw CancellationError() }
                return try await ClientSessionAPI(transport: self).messages(sessionId: id, before: before)
            }, cache: sessionSyncCache)
            stored = client
            return client
        }
    }

    public func openSessionSyncSocket() async throws -> any SessionSyncSocket {
        try await openSessionSyncSocket(relayPeerID: nil)
    }

    @_spi(AuthenticatedRelay) public func openSessionSyncSocket(relayPeerID: UUID?, targetHostID: UUID? = nil, targetPrincipalID: UUID? = nil) async throws -> any SessionSyncSocket {
        if let targetHostID, let hostSyncSocketFactory { return try await hostSyncSocketFactory(targetHostID, targetPrincipalID) }
        if targetHostID != nil && session == nil { throw ClientConnectionError.outsideEndpoint }
        let path = targetHostID.map { ["client", "v1", "hosts", $0.uuidString.lowercased(), "api", "session-sync"] } ?? ["api", "session-sync"]
        var request = try prepare(endpoint.request(path: path))
        if let targetPrincipalID {
            request.setValue(targetPrincipalID.uuidString.lowercased(), forHTTPHeaderField: "X-Corptie-Host-Principal")
        }
        if let relayPeerID {
            guard endpoint.isLoopback else { throw ClientConnectionError.outsideEndpoint }
            request.setValue(relayPeerID.uuidString.lowercased(), forHTTPHeaderField: "X-Corptie-Relay-Cloud-Device-Id")
        }
        if let syncSocketFactory { return try await syncSocketFactory() }
        guard let session, var url = request.url.flatMap({ URLComponents(url: $0, resolvingAgainstBaseURL: false) }) else {
            throw ClientConnectionError.invalidResponse
        }
        url.scheme = url.scheme == "https" ? "wss" : "ws"
        var upgrade = request
        upgrade.url = url.url
        upgrade.setValue("corptie.session.v1", forHTTPHeaderField: "Sec-WebSocket-Protocol")
        let task = session.webSocketTask(with: upgrade)
        task.maximumMessageSize = SessionSyncClient.maximumBytes
        task.resume()
        return NativeSessionSyncSocket(task: task)
    }

    public init(endpoint: BackendEndpoint, bearerToken: String? = nil, deviceBound: Bool = false, pairingOnly: Bool = false,
                configuration: URLSessionConfiguration = .ephemeral, certificate: String? = nil,
                sessionSyncCache: SessionSyncCache? = nil) throws {
        if let bearerToken {
            guard !bearerToken.isEmpty,
                  bearerToken.unicodeScalars.allSatisfy({ $0.value >= 33 && $0.value <= 126 }) else {
                throw ClientConnectionError.invalidCredential
            }
        } else if !endpoint.isLoopback && !pairingOnly {
            throw ClientConnectionError.invalidCredential
        }
        self.endpoint = endpoint
        self.workspaceScope = nil
        self.workspaceGateway = nil
        self.bearerToken = bearerToken
        self.deviceBound = deviceBound
        self.pairingOnly = pairingOnly
        let config = configuration.copy() as! URLSessionConfiguration
        config.httpCookieStorage = nil
        config.httpShouldSetCookies = false
        config.urlCredentialStorage = nil
        config.urlCache = nil
        let pin = try certificate.map { value -> Data in
            guard endpoint.baseURL.scheme == "https", let data = Data(base64Encoded: value),
                  SecCertificateCreateWithData(nil, data as CFData) != nil else { throw ClientConnectionError.invalidCredential }
            return data
        }
        self.session = URLSession(configuration: config,
            delegate: NoRedirects(host: endpoint.baseURL.host!, certificate: pin), delegateQueue: nil)
        dataHandler = nil
        byteHandler = nil
        hostSyncSocketFactory = nil
        syncSocketFactory = nil
        self.sessionSyncCache = sessionSyncCache
    }

    /// Provider-neutral request seam used by a secure relay. The caller still
    /// receives a normal BackendTransport and every URL remains origin-bound.
    public init(endpoint: BackendEndpoint, data: @escaping DataHandler, bytes: @escaping ByteHandler,
                sessionSyncSocket: SessionSyncClient.SocketFactory? = nil,
                hostSyncSocket: (@Sendable (UUID, UUID?) async throws -> any SessionSyncSocket)? = nil, sessionSyncCache: SessionSyncCache? = nil,
                workspaceScope: ClientWorkspaceScope? = nil, workspaceGateway: BackendTransport? = nil) {
        self.endpoint = endpoint
        self.workspaceScope = workspaceScope
        self.workspaceGateway = workspaceGateway
        self.session = nil
        self.bearerToken = nil
        self.deviceBound = false
        self.pairingOnly = false
        self.dataHandler = data
        self.byteHandler = bytes
        self.hostSyncSocketFactory = hostSyncSocket
        self.syncSocketFactory = sessionSyncSocket
        self.sessionSyncCache = sessionSyncCache
    }

    deinit {
        session?.invalidateAndCancel()
        if let client = syncClient.withLock({ $0 }) { Task { await client.shutdown() } }
    }

    public func prepare(_ request: URLRequest) throws -> URLRequest {
        guard let url = request.url, endpoint.contains(url) else { throw ClientConnectionError.outsideEndpoint }
        if pairingOnly {
            guard request.httpMethod == "POST", url.query == nil,
                  ["/client/v1/pairing/claim", "/client/v1/pairing/exchange", "/client/v1/auth/refresh"].contains(url.path) else {
                throw ClientConnectionError.outsideEndpoint
            }
        }
        var request = request
        // Never forward caller-supplied credentials or cookies to a different context.
        request.setValue(nil, forHTTPHeaderField: "Cookie")
        if deviceBound, let bearerToken {
            try CloudDPoP.authorize(&request, accessToken: bearerToken, provider: endpoint.proofProvider)
        } else {
            request.setValue(nil, forHTTPHeaderField: "DPoP")
            request.setValue(bearerToken.map { "Bearer \($0)" }, forHTTPHeaderField: "Authorization")
        }
        return request
    }

    func httpResponse(for request: URLRequest, logFailure: Bool = true) async throws -> (Data, HTTPURLResponse) {
        do {
            let prepared = try prepare(request)
            let result: (Data, HTTPURLResponse)
            if let dataHandler {
                result = try await dataHandler(prepared)
            } else {
                guard let session else { throw ClientConnectionError.invalidResponse }
                let (data, response) = try await session.data(for: prepared)
                guard let http = response as? HTTPURLResponse else { throw ClientConnectionError.invalidResponse }
                result = (data, http)
            }
            if logFailure, result.1.statusCode >= 400 {
                let failure = Self.serviceFailure(result.0, status: result.1.statusCode)
                ClientFailureDiagnostics.log(failure, operation: "BackendTransport.httpResponse")
            }
            return result
        } catch {
            ClientFailureDiagnostics.log(error, operation: "BackendTransport.request")
            throw error
        }
    }

    package static func serviceFailure(_ data: Data, status: Int) -> any Error {
        if let update = ClientUpdateRequired.decode(data, status: status) { return update }
        guard let body = try? JSONDecoder().decode(ServiceFailureBody.self, from: data) else {
            return ClientConnectionError.httpStatus(status)
        }
        return ClientServiceFailure(statusCode: status, code: body.code, message: body.message ?? body.error,
                                    busyContext: body.busyContext, candidate: body.candidate,
                                    candidateDiff: body.diff, diagnosis: body.diagnosis)
    }

    public func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let (data, response) = try await httpResponse(for: request, logFailure: false)
        guard (200..<300).contains(response.statusCode) else {
            let failure = Self.serviceFailure(data, status: response.statusCode)
            ClientFailureDiagnostics.log(failure, operation: "BackendTransport.data")
            if dataHandler == nil, pairingOnly, let service = failure as? ClientServiceFailure {
                throw DevicePairingFailure(code: service.code)
            }
            throw failure
        }
        return (data, response)
    }

    public func bytes(for request: URLRequest) async throws -> (BackendByteStream, HTTPURLResponse) {
        do {
            let prepared = try prepare(request)
            if let byteHandler {
                let (bytes, response) = try await byteHandler(prepared)
                try await Self.requireByteSuccess(bytes, response: response)
                return (bytes, response)
            }
            guard let session else { throw ClientConnectionError.invalidResponse }
            let (bytes, response) = try await session.bytes(for: prepared)
            guard let http = response as? HTTPURLResponse else { throw ClientConnectionError.invalidResponse }
            try await Self.requireByteSuccess(bytes, response: http)
            return (BackendByteStream(native: bytes), http)
        } catch {
            ClientFailureDiagnostics.log(error, operation: "BackendTransport.bytes")
            throw error
        }
    }

    /// Keep a local stream alive until cancellation. Cancel the URL task
    /// immediately, even when no heartbeat is arriving.
    public func holdConnection(for request: URLRequest) async throws {
        let (stream, _) = try await bytes(for: request)
        guard let native = stream.native else { throw ClientConnectionError.invalidResponse }
        defer { withExtendedLifetime(self) {} }
        try await withTaskCancellationHandler {
            for try await _ in stream { try Task.checkCancellation() }
        } onCancel: {
            native.bytes.task.cancel()
        }
    }

    /// Images retain relay chunks and native URLSession AsyncBytes directly.
    /// Do not pass a multi-megabyte body through the SSE per-byte stream adapter.
    public func imageData(for request: URLRequest, transfer: ClientImageTransfer? = nil, preview: Bool = false,
        progress: @escaping @Sendable (ClientImageProgress) -> Void = { _ in }) async throws -> Data {
        do {
            let prepared = try prepare(transfer?.prepare(request) ?? request)
            func length(_ response: HTTPURLResponse) -> Int64? {
                let encoding = response.value(forHTTPHeaderField: "Content-Encoding")?.lowercased()
                return response.expectedContentLength > 0 && (encoding == nil || encoding == "identity")
                    ? response.expectedContentLength : nil
            }
            let stream: BackendByteStream
            let response: HTTPURLResponse
            if let byteHandler {
                (stream, response) = try await byteHandler(prepared)
            } else {
                guard let session else { throw ClientConnectionError.invalidResponse }
                let (native, rawResponse) = try await session.bytes(for: prepared)
                guard let http = rawResponse as? HTTPURLResponse else { throw ClientConnectionError.invalidResponse }
                stream = BackendByteStream(native: native); response = http
            }
            try await Self.requireByteSuccess(stream, response: response)
            if preview {
                guard response.value(forHTTPHeaderField: "X-Corptie-Image-Variant") == "preview",
                      response.expectedContentLength > 0, response.expectedContentLength <= 300 * 1024 else {
                    throw URLError(.cannotDecodeContentData)
                }
            }
            let offset = try transfer?.begin(response) ?? 0
            let data = try await stream.collectImage(total: length(response), maximum: preview ? 300 * 1024 : ClientImageDataCollector.maximum, progress: { value in
                progress(.init(received: offset + value.received, total: value.total.map { offset + $0 }))
            }, chunkReceived: { try transfer?.append($0) })
            return transfer?.complete() ?? data
        } catch {
            ClientFailureDiagnostics.log(error, operation: "BackendTransport.image")
            throw error
        }
    }

    // Relay GETs use the streaming path too. Preserve their structured error
    // codes (notably COMMAND_NOT_FOUND) instead of turning a normal 404 into
    // LOCAL_BACKEND_UNAVAILABLE. Successful streams remain unbuffered.
    private static func requireByteSuccess<Bytes: AsyncSequence>(_ bytes: Bytes,
        response: HTTPURLResponse) async throws where Bytes.Element == UInt8 {
        guard !(200..<300).contains(response.statusCode) else { return }
        var body = Data()
        for try await byte in bytes {
            guard body.count < 64 * 1024 else { throw ClientConnectionError.httpStatus(response.statusCode) }
            body.append(byte)
        }
        throw serviceFailure(body, status: response.statusCode)
    }
}

final class NoRedirects: NSObject, URLSessionTaskDelegate, Sendable {
    let host: String
    let certificate: Data?
    init(host: String, certificate: Data?) { self.host = host; self.certificate = certificate }

    /// Server-trust challenges belong to the task delegate. In particular,
    /// `URLSession.bytes(for:)` does not route them through the session-level
    /// challenge callback on iOS, which previously made pinned SSE requests
    /// fail while ordinary `data(for:)` requests appeared healthy.
    func urlSession(_ session: URLSession, task: URLSessionTask, didReceive challenge: URLAuthenticationChallenge,
                    completionHandler: @escaping @Sendable (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        guard challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
              let certificate else { completionHandler(.performDefaultHandling, nil); return }
        guard challenge.protectionSpace.host.lowercased() == host.lowercased(),
              let trust = challenge.protectionSpace.serverTrust,
              let chain = SecTrustCopyCertificateChain(trust) as? [SecCertificate], let leaf = chain.first,
              (SecCertificateCopyData(leaf) as Data) == certificate,
              let anchor = SecCertificateCreateWithData(nil, certificate as CFData),
              SecTrustSetPolicies(trust, SecPolicyCreateSSL(true, host as CFString)) == errSecSuccess,
              SecTrustSetAnchorCertificates(trust, [anchor] as CFArray) == errSecSuccess,
              SecTrustSetAnchorCertificatesOnly(trust, true) == errSecSuccess,
              SecTrustSetNetworkFetchAllowed(trust, false) == errSecSuccess,
              SecTrustEvaluateWithError(trust, nil) else {
            completionHandler(.cancelAuthenticationChallenge, nil); return
        }
        completionHandler(.useCredential, URLCredential(trust: trust))
    }

    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest) async -> URLRequest? {
        // API redirects must be resolved explicitly, never replay bodies or tokens.
        nil
    }
}

public struct ClientWorkspaceScope: Hashable, Sendable {
    public let hostID: UUID
    public let principalID: UUID

    public init(hostID: UUID, principalID: UUID) {
        self.hostID = hostID
        self.principalID = principalID
    }

    public var key: String { "workspace:\(hostID.uuidString):\(principalID.uuidString)" }
    public func scopedID(_ rawID: String) -> String { key + ":" + rawID }
    public static func isScoped(_ id: String?) -> Bool { id?.hasPrefix("workspace:") == true }

    /// For display caches and equality checks only. Network access still
    /// requires a matching authenticated transport and resourceID(_:).
    public static func parse(_ id: String) -> (scope: Self, resource: String)? {
        guard isScoped(id) else { return nil }
        let parts = id.split(separator: ":", maxSplits: 3)
        guard parts.count == 4, let host = UUID(uuidString: String(parts[1])),
              let principal = UUID(uuidString: String(parts[2])) else { return nil }
        return (Self(hostID: host, principalID: principal), String(parts[3]))
    }

    public func resourceID(_ id: String) throws -> String {
        let prefix = key + ":"
        guard id.hasPrefix(prefix), id.count > prefix.count else { throw ClientConnectionError.outsideEndpoint }
        return String(id.dropFirst(prefix.count))
    }
}

public struct ClientSharedHost: Decodable, Identifiable, Equatable, Sendable {
    public let deviceIcon: DeviceIcon?
    public let hostId: UUID
    public let name: String
    public let scope: String?
    public let principalId: UUID?
    public let connectionId: String?
    /// Only the desktop that owns the SSH connection receives its pinned identity.
    public let hostIdentity: String?
    public var canOperate: Bool { scope == "workspace" && principalId != nil }
    // A first successful proxied request can supply the icon after the grant was read.
    public func sameRoute(as other: Self) -> Bool {
        hostId == other.hostId && name == other.name && scope == other.scope &&
            principalId == other.principalId && connectionId == other.connectionId && hostIdentity == other.hostIdentity
    }
    public init(hostId: UUID, name: String, scope: String? = nil, principalId: UUID? = nil, deviceIcon: DeviceIcon? = nil) {
        self.deviceIcon = deviceIcon
        self.hostId = hostId
        self.name = name
        self.scope = scope
        self.principalId = principalId
        self.connectionId = nil
        self.hostIdentity = nil
    }
    public var id: UUID { hostId }
}

extension BackendTransport {
    public func sharedHosts() async throws -> [ClientSharedHost] {
        try await hostDirectory().hosts
    }

    public func hostDirectory() async throws -> (deviceIcon: DeviceIcon?, hosts: [ClientSharedHost]) {
        struct Directory: Decodable {
            let schemaVersion: Int
            let deviceIcon: DeviceIcon?
            let hosts: [ClientSharedHost]
        }
        let request = try endpoint.request(path: ["client", "v1", "hosts"])
        let (data, _) = try await data(for: request)
        let directory = try JSONDecoder().decode(Directory.self, from: data)
        guard directory.schemaVersion == 1 else { throw ClientConnectionError.invalidResponse }
        return (directory.deviceIcon, directory.hosts)
    }

    public func workspaceTransport(to host: ClientSharedHost) throws -> BackendTransport {
        guard host.canOperate, let principal = host.principalId else { throw ClientConnectionError.invalidCredential }
        @Sendable func routed(_ request: URLRequest) throws -> URLRequest {
            guard let url = request.url, endpoint.contains(url),
                  var parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
                  parts.percentEncodedPath.hasPrefix("/client/") else { throw ClientConnectionError.outsideEndpoint }
            parts.percentEncodedPath = "/client/v1/hosts/" + host.id.uuidString.lowercased() + "/api" + parts.percentEncodedPath
            guard let destination = parts.url else { throw ClientConnectionError.invalidResponse }
            var result = URLRequest(url: destination)
            result.httpMethod = request.httpMethod
            result.httpBody = request.httpBody
            result.setValue(principal.uuidString.lowercased(), forHTTPHeaderField: "X-Corptie-Host-Principal")
            for header in ["Accept", "Content-Type", "Range", "If-Range", "If-None-Match", "Last-Event-ID", "X-Corptie-Request-Id", "X-Corptie-Detail-Capabilities"] {
                result.setValue(request.value(forHTTPHeaderField: header), forHTTPHeaderField: header)
            }
            return result
        }
        return BackendTransport(endpoint: endpoint, data: { [self] in try await httpResponse(for: routed($0)) },
            bytes: { [self] in try await bytes(for: routed($0)) }, sessionSyncSocket: { [self] in
                try await openSessionSyncSocket(relayPeerID: nil, targetHostID: host.id, targetPrincipalID: principal)
            }, workspaceScope: ClientWorkspaceScope(hostID: host.id, principalID: principal), workspaceGateway: self)
    }

    public func readOnlyTransport(to host: ClientSharedHost) -> BackendTransport {
        BackendTransport(endpoint: endpoint, data: { [self] request in
            guard let url = request.url, endpoint.contains(url),
                  let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
                  (request.httpMethod == "GET" && components.percentEncodedPath == "/client/v1/projects") ||
                  (request.httpMethod == "POST" && components.percentEncodedPath == "/client/v1/projects/browse-directory")
            else { throw ClientConnectionError.outsideEndpoint }
            let suffix = components.percentEncodedPath.split(separator: "/").map(String.init)
            var forwarded = try endpoint.request(path: ["client", "v1", "hosts", host.id.uuidString.lowercased(), "api"] + suffix,
                                                 query: components.queryItems ?? [])
            forwarded.httpMethod = request.httpMethod
            forwarded.httpBody = request.httpBody
            forwarded.setValue(request.value(forHTTPHeaderField: "Content-Type"), forHTTPHeaderField: "Content-Type")
            return try await httpResponse(for: forwarded)
        }, bytes: { _ in throw ClientConnectionError.outsideEndpoint })
    }
}
