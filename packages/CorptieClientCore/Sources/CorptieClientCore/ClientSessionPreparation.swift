import Foundation

public struct ClientSessionPreparation: Codable, Equatable, Sendable, Identifiable {
    public let id: String
    public let state: String
    public let reasonCode: String?
    public let remoteDisposition: String
    public let retryable: Bool
    public let createdAt: String
    public let deadlineAt: String

    public var isActive: Bool { state == "queued" || state == "verifying" }
    public var isAwaitingConfirmation: Bool {
        isActive || (state == "failed" && remoteDisposition == "unknown")
    }
    public var isReady: Bool { state == "ready" }
    public func failureDetail(locale: Locale) -> String? {
        guard !isActive, !isReady, state != "cancelled", let reasonCode else { return nil }
        let zh = locale.language.languageCode == "zh"
        let detail = Self.reasonDescription(reasonCode, zh: zh)
        return zh ? "\(detail)（\(reasonCode)）" : "\(detail) (\(reasonCode))"
    }

    public static func requestFailureDetail(_ error: Error, locale: Locale) -> String {
        let zh = locale.language.languageCode == "zh"
        if let failure = error as? ClientServiceFailure {
            let message = failure.message?.trimmingCharacters(in: .whitespacesAndNewlines)
            let detail = message.flatMap { $0.isEmpty || $0 == failure.code ? nil : $0 }
                ?? reasonDescription(failure.code, zh: zh)
            return zh ? "\(detail)（\(failure.code)，HTTP \(failure.statusCode)）"
                : "\(detail) (\(failure.code), HTTP \(failure.statusCode))"
        }
        if let failure = error as? URLError {
            let message: String
            switch failure.code {
            case .timedOut: message = zh ? "核验请求超过 15 秒未收到响应" : "No response to the session check after 15 seconds"
            case .cannotConnectToHost: message = zh ? "无法连接后端服务" : "Could not connect to the backend"
            case .networkConnectionLost: message = zh ? "核验期间与后端的连接中断" : "Connection lost during the session check"
            default: message = failure.localizedDescription
            }
            return zh ? "\(message)（NSURLErrorDomain \(failure.code.rawValue)）" : "\(message) (NSURLErrorDomain \(failure.code.rawValue))"
        }
        if error is DecodingError || (error as? ClientConnectionError) == .invalidResponse {
            return zh ? "后端返回的核验数据格式无效（INVALID_RESPONSE）" : "Invalid session check response (INVALID_RESPONSE)"
        }
        if case .httpStatus(let status) = error as? ClientConnectionError {
            return zh ? "后端核验请求失败（HTTP \(status)）" : "Session check failed (HTTP \(status))"
        }
        let failure = error as NSError
        return zh ? "\(failure.localizedDescription)（\(failure.domain) \(failure.code)）"
            : "\(failure.localizedDescription) (\(failure.domain) \(failure.code))"
    }

    private static func reasonDescription(_ code: String, zh: Bool) -> String {
        switch code {
        case "PROVIDER_RPC_TIMEOUT": zh ? "Provider 会话核验超时" : "Provider session check timed out"
        case "PROVIDER_RESUME_OUTCOME_UNKNOWN": zh ? "无法确认 Provider 会话恢复结果" : "Could not confirm provider session recovery"
        case "SESSION_BINDING_CHANGED", "BINDING_VERIFICATION_SUPERSEDED": zh ? "核验期间会话绑定已改变" : "The session binding changed during verification"
        case "SESSION_PREPARATION_DEADLINE": zh ? "后台会话核验超过 120 秒期限" : "Session verification exceeded 120 seconds"
        case "SESSION_PREPARATION_STORAGE_UNAVAILABLE": zh ? "无法保存会话核验状态" : "Could not save session verification status"
        case "SESSION_PREPARATION_BUSY": zh ? "会话核验队列或容量已满" : "The session verification queue is full"
        case "PROVIDER_SESSION_UNAVAILABLE": zh ? "Provider 会话不可用" : "Provider session unavailable"
        case "SESSION_PREPARATION_FAILED": zh ? "后台会话核验失败" : "Background session check failed"
        default: zh ? "会话核验失败" : "Session verification failed"
        }
    }
    public var statusText: String {
        switch state {
        case "queued": "正在等待核验，草稿已保留"
        case "verifying": "正在核验会话，草稿已保留"
        case "ready": "核验完成，草稿未自动发送"
        case "cancelled": "已停止等待，草稿已保留"
        default: remoteDisposition == "unknown"
            ? "恢复结果仍需核对，未重发消息" : "会话尚未就绪，草稿已保留"
        }
    }
}

/// One product DTO for desktop and authenticated paired clients. No mutation retry.
public struct ClientSessionPreparationAPI: Sendable {
    public enum Route: Sendable { case desktop, paired }
    private struct Envelope: Decodable { let schemaVersion: Int; let preparation: ClientSessionPreparation? }
    private let transport: BackendTransport
    private let route: Route

    public init(transport: BackendTransport, route: Route) {
        self.transport = transport; self.route = route
    }

    public func start(sessionID: String) async throws -> ClientSessionPreparation? {
        try await request(sessionID: sessionID, method: "POST")
    }
    public func current(sessionID: String) async throws -> ClientSessionPreparation? {
        try await request(sessionID: sessionID, method: "GET")
    }
    public func cancel(sessionID: String, attemptID: String) async throws -> ClientSessionPreparation? {
        try await request(sessionID: sessionID, method: "POST", suffix: [attemptID, "cancel"])
    }

    private func request(sessionID: String, method: String, suffix: [String] = []) async throws -> ClientSessionPreparation? {
        let prefix = route == .desktop ? ["sessions"] : ["client", "v1", "sessions"]
        var request = try transport.endpoint.request(path: prefix + [sessionID, "preparation"] + suffix)
        request.httpMethod = method
        request.timeoutInterval = 15
        if method == "POST" {
            request.httpBody = Data("{}".utf8)
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        let (data, _) = try await transport.data(for: request)
        let envelope = try JSONDecoder().decode(Envelope.self, from: data)
        guard envelope.schemaVersion == 1 else { throw ClientConnectionError.invalidResponse }
        return envelope.preparation
    }
}
