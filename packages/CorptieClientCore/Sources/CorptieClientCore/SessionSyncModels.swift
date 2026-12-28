import Foundation

public struct SessionSyncDraft: Sendable {
    public let text: String
    public let clientMessageID: String
    public let parameters: [String: ClientInspectorValue]

    public init(text: String, clientMessageID: String, parameters: [String: ClientInspectorValue] = [:]) {
        self.text = text
        self.clientMessageID = clientMessageID
        self.parameters = parameters
    }
}

public struct SessionSyncFailure: Codable, Error, Sendable, Equatable {
    public let code: String
    public let message: String
    public let retryable: Bool
}

public struct SessionSyncReceipt: Sendable {
    public let commandID: String
    public let sessionID: String
    public let status: String
    public let messageID: String?
    public let turnID: String?
    public let error: SessionSyncFailure?
    public var confirmation: SessionChannelConfirmationReceipt? = nil
    public var messageQueue: ClientMessageQueueSummary? = nil
    public var alreadyEnded = false
}

public struct SessionStopFailure: LocalizedError, Sendable {
    public let code: String
    public let messageQueue: ClientMessageQueueSummary?
    public let reason: String
    public var errorDescription: String? {
        reason + (messageQueue?.paused == true ? " 消息队列已暂停。" : " 未确认消息队列已暂停。")
    }
}

public enum SessionSyncStatus: Sendable, Equatable {
    case synchronizing, live, reconnecting, protocolUnsupported, removed, authenticationRequired
    case failed(String)

    /// A rejected handshake has no page revision. Surface it even on a cold open.
    public var pageLoadError: String? {
        switch self {
        case .protocolUnsupported: return "消息同步版本不一致，请检查本机和目标主机的更新。"
        case .failed(let reason): return reason.isEmpty ? "消息同步失败" : reason
        default: return nil
        }
    }
}

public struct SessionSyncTurn: Codable, Sendable, Equatable {
    public let turnID: String
    public let status: String
    public let outcomeSummary: String?
    public let error: SessionSyncFailure?
    public let finalMessageIDs: [String]
}

public struct SessionViewUpdate: Sendable {
    public let sessionID: String
    public internal(set) var revision: String?
    public internal(set) var messages: [ClientMessage] = []
    public internal(set) var messageQueue: ClientMessageQueueSummary?
    var queueChangeBase: String?

    public func onlyQueueChanged(after appliedRevision: String?) -> Bool {
        status == .live && appliedRevision != nil && queueChangeBase == appliedRevision
    }

    public internal(set) var turns: [String: SessionSyncTurn] = [:]
    public internal(set) var activeTurnID: String?
    public internal(set) var latestFinishedTurnID: String?
    public internal(set) var before: String?
    public internal(set) var status: SessionSyncStatus = .synchronizing
    public internal(set) var stoppingTurnID: String?
    public internal(set) var rejectedCommands: [String: SessionSyncFailure] = [:]
    /// Original optimistic bubble for a rejection that predates turn assignment.
    public internal(set) var rejectedMessageIDs: [String: String] = [:]
    public internal(set) var textChangeBase: String?
    public internal(set) var textChangeIndex: Int?
    /// Only a contiguous update can patch an already presented row. An observer
    /// may have missed intermediate updates when its stream buffer coalesces.
    public func textChange(after appliedRevision: String?) -> (index: Int, message: ClientMessage, revision: String)? {
        guard status == .live, let appliedRevision, textChangeBase == appliedRevision,
              let index = textChangeIndex, messages.indices.contains(index),
              messages[index].type == "agentMessage", let revision else { return nil }
        return (index, messages[index], revision)
    }

    var summaryBaseRevision: String?
    var changedSummaryIDs: Set<String> = []
    public internal(set) var summaries: [String: ClientInspectorValue] = [:]
}

public struct SessionSyncDiagnostic: Sendable {
    public let instant: ContinuousClock.Instant
    public let event: String
    public let connectionID: String?
    public let subscriptionID: String?
    public let sessionID: String?
    public let revision: String?
    public let turnID: String?
    public let messageID: String?
}

public final class SessionHandle: Sendable {
    public let updates: AsyncStream<SessionViewUpdate>
    let client: SessionSyncClient
    let key: SessionSubscriptionKey
    let observerID: UUID

    init(updates: AsyncStream<SessionViewUpdate>, client: SessionSyncClient, key: SessionSubscriptionKey, observerID: UUID) {
        self.updates = updates
        self.client = client
        self.key = key
        self.observerID = observerID
    }

    public func catchUp(to revision: String? = nil) async { await client.catchUp(key, observerID, to: revision) }
    public func close() async { await client.close(key, observerID) }
    public func loadEarlier(before cursor: String) async throws -> ClientMessagePage {
        try await client.loadEarlier(key, observerID, cursor)
    }

    deinit {
        let (client, key, id) = (client, key, observerID)
        Task { await client.close(key, id) }
    }
}

struct SessionSubscriptionKey: Hashable, Sendable {
    let scope: String
    let id: String
}

public protocol SessionSyncSocket: Sendable {
    func send(_ text: String) async throws
    func receive() async throws -> Data
    func close()
}

struct NativeSessionSyncSocket: SessionSyncSocket {
    let task: URLSessionWebSocketTask
    // The initial hello write can observe the HTTP rejection before receive().
    private func failure(_ error: any Error) -> any Error {
        let http = (task.response as? HTTPURLResponse)?.statusCode
        if let http, http >= 400 {
            ClientFailureDiagnostics.log(ClientConnectionError.httpStatus(http), operation: "sessionSync.handshake.\(http)")
        }
        let reason = task.closeReason.flatMap { String(data: $0, encoding: .utf8) }
        if http == 401 || http == 403 || reason == "AUTH_REQUIRED" { return ClientConnectionError.invalidCredential }
        if http == 426 || reason == "PROTOCOL_UNSUPPORTED" { return SyncMergeError.unsupported }
        return error
    }
    func send(_ text: String) async throws {
        do { try await task.send(.string(text)) }
        catch { throw failure(error) }
    }
    func receive() async throws -> Data {
        let message: URLSessionWebSocketTask.Message
        do { message = try await task.receive() }
        catch { throw failure(error) }
        switch message {
        case .data(let data): return data
        case .string(let text): return Data(text.utf8)
        @unknown default: throw ClientConnectionError.invalidResponse
        }
    }
    func close() { task.cancel(with: .goingAway, reason: nil) }
}

package enum SyncMergeError: Error { case gap, unsupported, invalid }
