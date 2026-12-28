import Foundation
import OSLog
import os

/// Scope is the authenticated connection. This holds only identities, never
/// message bodies. A click closes the writer before awaiting a connection.
public final class SessionStopGate: Sendable {
    private let owners = OSAllocatedUnfairLock(initialState: [String: UUID]())

    public struct Request: Sendable {
        fileprivate let gate: SessionStopGate
        fileprivate let token: UUID
        fileprivate let aliases: Set<String>
        fileprivate let sessionID: String
        fileprivate let turnID: String
        fileprivate let bindingID: String?
        fileprivate let commandID: String
    }

    public init() {}

    public func begin(sessionID: String, logicalID: String? = nil, turnID: String,
                      bindingID: String? = nil, commandID: String = UUID().uuidString) -> Request? {
        let aliases = Set([sessionID, logicalID].compactMap { $0 }.filter { !$0.isEmpty })
        guard !sessionID.isEmpty, !turnID.isEmpty else { return nil }
        return owners.withLock { values in
            guard aliases.allSatisfy({ values[$0] == nil }) else { return nil }
            let token = UUID()
            for id in aliases { values[id] = token }
            return Request(gate: self, token: token, aliases: aliases, sessionID: sessionID, turnID: turnID,
                           bindingID: bindingID?.isEmpty == false ? bindingID : nil, commandID: commandID)
        }
    }

    public func holds(_ id: String) -> Bool { owners.withLock { $0[id] != nil } }

    fileprivate func owns(_ request: Request) -> Bool {
        owners.withLock { $0[request.sessionID] == request.token }
    }

    fileprivate func finish(_ request: Request) {
        owners.withLock { values in
            for id in request.aliases where values[id] == request.token { values.removeValue(forKey: id) }
        }
    }
}

public actor SessionSyncClient {
    public typealias SocketFactory = @Sendable () async throws -> any SessionSyncSocket
    public typealias HistoryLoader = @Sendable (String, String) async throws -> ClientMessagePage
    public static let maximumBytes = 8 * 1024 * 1024

    private final class Subscription {
        var id = UUID().uuidString
        var projection: SessionSyncProjection
        var historyLoads = 0
        var observers: [UUID: AsyncStream<SessionViewUpdate>.Continuation] = [:]
        var retiredAt = ContinuousClock.now
        var hintTask: Task<Void, Never>?
        var targetRevision: SyncRevision?
        var subscribed = false
        let instanceID = UUID()
        var recovering = false
        var restoring = false
        var frozen = false
        init(_ key: SessionSubscriptionKey) { projection = .init(id: key.id) }
        // Live observations have no durable cursor and never enter a checkpoint.
        var liveOperations: [SyncValue] = []
        // A stop receipt can beat its journal delta. Do not advance the
        // durable cursor or mix this transient summary into a checkpoint.
        var confirmedPause: ClientMessageQueueSummary?

        func receiveLive(_ operation: SyncValue) {
            let field = operation["itemId"].text == nil ? "turnId" : "itemId"
            guard let id = operation[field].text else { return }
            let index = liveOperations.firstIndex { $0[field].text == id && ($0["itemId"].text == nil) == (field == "turnId") }
            if let index, liveOperations[index]["op"].text == "turn.finish", operation["op"].text == "turn.start" { return }
            if isSuperseded(operation) {
                // An echo of a committed item can retire an earlier live version.
                guard let index else { return }
                liveOperations.remove(at: index)
            } else if let index {
                liveOperations[index] = operation
            } else {
                if liveOperations.count >= 128 { liveOperations.removeFirst() }
                liveOperations.append(operation)
            }
            // Only the incoming operation changed. The others already passed this check.
            publish(reconcileLive: false)
        }

        // Consult only the committed projection. A live turn.finish can precede
        // the final body and must not discard the text still being displayed.
        private func isSuperseded(_ op: SyncValue) -> Bool {
            guard let id = op["itemId"].text else {
                guard let turnID = op["turnId"].text, let turn = projection.view.turns[turnID] else { return false }
                return ["succeeded", "stopped", "failed"].contains(turn.status)
                    || (turn.status == "running" && op["op"].text == "turn.start")
            }
            if projection.deleted.contains(id) { return true }
            let row = projection.message(id: id)
            let item = op["item"]
            let type = item["type"].text
            let isReply = type == "agentMessage"
            if isReply || ClientMessage.isToolType(type) {
                let turnID = item["turnId"].text ?? row?.turnId
                if let turnID, let turn = projection.view.turns[turnID],
                   ["succeeded", "stopped", "failed"].contains(turn.status) { return true }
                if let row {
                    let sameKind = isReply ? row.type == "agentMessage" : ClientMessage.isToolType(row.type)
                    if !sameKind || row.turnId != turnID || ["completed", "failed", "cancelled"].contains(row.status ?? "") { return true }
                    // As in the journal, final_answer can still be streaming.
                    if isReply, row.presentationRole == "final_answer",
                       !["inProgress", "streaming", "running"].contains(row.status ?? "") { return true }
                }
            }
            guard let row else { return false }
            return type == "userMessage" || (row.text == item["text"].text && row.status == item["status"].text)
        }

        func publish(reconcileLive: Bool = true) {
            var visible = projection
            liveOperations.removeAll { op in
                if reconcileLive && isSuperseded(op) { return true }
                do { try visible.perform(op); return false } catch { return true }
            }
            if let pause = confirmedPause {
                if pause.revision > (visible.view.messageQueue?.revision ?? -1) {
                    visible.view.messageQueue = pause
                } else { confirmedPause = nil }
            }
            if !liveOperations.isEmpty { visible.view.queueChangeBase = nil }
            for observer in observers.values { observer.yield(visible.view) }
        }
    }

    private struct Pending {
        let sessionID: String
        let frame: SyncValue
        var sentOn: UUID?
        let continuation: CheckedContinuation<SessionSyncReceipt, Error>
        let attemptID = UUID()
        let deadline: ContinuousClock.Instant
        let timeout: Task<Void, Never>
        var submitted = false
        let tracksSubmission: Bool
    }

    private static let logger = Logger(subsystem: "com.corptie.client", category: "SessionSync")
    private let commandTimeout: Duration
    private let connect: SocketFactory
    private let history: HistoryLoader
    private static let cacheQueue = DispatchQueue(label: "com.corptie.session-sync.checkpoint", qos: .utility)
    private let cache: SessionSyncCache?
    private let interactionReceipt: (@Sendable (String) async throws -> ClientCommandReceipt)?
    private struct InteractionRead {
        var session: String
        var subscription: String
        var continuation: CheckedContinuation<SyncValue, Error>
        var timeout: Task<Void,Never>
    }
    private var interactionReads: [String:InteractionRead] = [:]
    private var interactionObservers: [UUID:(String,String,AsyncStream<SyncValue>.Continuation)] = [:]
    private var dirty = Set<SessionSubscriptionKey>()
    private var checkpointTask: Task<Void, Never>?
    private var slots: [SessionSubscriptionKey: Subscription] = [:]
    private var routes: [String: SessionSubscriptionKey] = [:]
    private var pending: [String: Pending] = [:]
    private var commandOrder: [String] = []
    private var generation = UUID()
    private var socket: (any SessionSyncSocket)?
    private var receiver: Task<Void, Never>?
    private var writer: Task<Void, Never>?
    private var retry: Task<Void, Never>?
    private var watchdog: Task<Void, Never>?
    private var lastFrame = ContinuousClock.now
    private var backoff = 0
    private var ready = false
    private var pendingPreloads: [String] = []
    private var preloadWorker: Task<Void, Never>?
    private var preloading: String?
    private var stopped = false
    private var stoppedStatus: SessionSyncStatus = .authenticationRequired
    private var frameLimit = SessionSyncClient.maximumBytes
    private var connectionID: String?
    private var log: [SessionSyncDiagnostic] = []
    private var framesReceived = 0
    private struct Batch {
        let id: String
        let count: Int
        var next = 0
        var data = Data()
    }
    private var batches: [String: Batch] = [:]
    private var bufferedBytes = 0

    public nonisolated let stopGate: SessionStopGate

    public init(connect: @escaping SocketFactory, history: @escaping HistoryLoader, cache: SessionSyncCache? = nil,
                interactionReceipt: (@Sendable (String) async throws -> ClientCommandReceipt)? = nil,
                stopGate: SessionStopGate = SessionStopGate(), commandTimeout: Duration = .seconds(60)) {
        self.commandTimeout = commandTimeout
        self.interactionReceipt = interactionReceipt
        self.stopGate = stopGate
        self.connect = connect
        self.history = history
        self.cache = cache
    }

    public init(transport: @escaping @Sendable () async throws -> BackendTransport, cache: SessionSyncCache? = nil,
                stopGate: SessionStopGate = SessionStopGate()) {
        self.init(connect: { try await transport().openSessionSyncSocket() }, history: { id, cursor in
            try await ClientSessionAPI(transport: transport()).messages(sessionId: id, before: cursor)
        }, cache: cache, interactionReceipt: { id in
            try await ClientSessionAPI(transport: transport()).synchronizedReceipt(commandID: id)
        }, stopGate: stopGate)
    }

    public func openSession(_ id: String) -> SessionHandle {
        // The host may have been upgraded on the same route. Only a new page
        // request may initiate another handshake. Failed commands stay closed.
        if stopped && stoppedStatus == .protocolUnsupported { stopped = false }
        return observe(.init(scope: "session", id: id))
    }
    public func observeSessions(in project: String) -> SessionHandle { observe(.init(scope: "summaries", id: project)) }
    /// Use the page subscription itself so opening a warming page joins the same
    /// read. One speculative read at a time leaves capacity for visible pages.
    public func preloadChangedSession(_ id: String) {
        guard !stopped, !id.isEmpty else { return }
        let key = SessionSubscriptionKey(scope: "session", id: id)
        if preloading != id, slots[key]?.observers.isEmpty == false { return }
        guard !pendingPreloads.contains(id) else { return }
        pendingPreloads.append(id)
        guard preloadWorker == nil else { return }
        preloadWorker = Task(priority: .utility) { await drainPreloads() }
    }

    private func drainPreloads() async {
        defer { preloadWorker = nil; preloading = nil }
        while !stopped, !Task.isCancelled, !pendingPreloads.isEmpty {
            let id = pendingPreloads.removeFirst()
            let key = SessionSubscriptionKey(scope: "session", id: id)
            guard slots[key]?.observers.isEmpty != false else { continue }
            preloading = id
            let handle = openSession(id)
            for await update in handle.updates {
                switch update.status {
                case .synchronizing: continue
                default: break
                }
                break
            }
            await handle.close()
            preloading = nil
        }
    }

    public func diagnostics() -> [SessionSyncDiagnostic] { log }

    private func observe(_ key: SessionSubscriptionKey) -> SessionHandle {
        let slot = slots[key] ?? Subscription(key)
        let id = UUID()
        let pair = AsyncStream<SessionViewUpdate>.makeStream(bufferingPolicy: .bufferingNewest(1))
        if !stopped {
            if slots[key] == nil, key.scope == "session", let cache {
                slot.restoring = true
                let instanceID = slot.instanceID
                Task {
                    let cached = await Self.loadCheckpoint(cache, id: key.id)
                    installCached(cached, key: key, instanceID: instanceID)
                }
            }
            slots[key] = slot
            slot.observers[id] = pair.continuation
            pair.continuation.onTermination = { [weak self] _ in Task { await self?.close(key, id) } }
            pair.continuation.yield(slot.projection.view)
            start()
            subscribe(key, slot)
        } else {
            Self.logger.notice("openStopped session=\(key.id, privacy: .public) authRequired=\(self.stoppedStatus == .authenticationRequired) generation=\(self.generation.uuidString, privacy: .public)")
            slot.projection.view.status = stoppedStatus
            pair.continuation.yield(slot.projection.view)
            pair.continuation.finish()
        }
        return SessionHandle(updates: pair.stream, client: self, key: key, observerID: id)
    }

    private static func loadCheckpoint(_ cache: SessionSyncCache, id: String) async -> SessionSyncProjection? {
        await withCheckedContinuation { completion in
            cacheQueue.async {
                do { completion.resume(returning: try cache.load(id)) }
                catch {
                    logger.error("checkpoint load failed")
                    completion.resume(returning: nil)
                }
            }
        }
    }

    public static func cachedPage(_ cache: SessionSyncCache, id: String) async -> SessionViewUpdate? {
        await loadCheckpoint(cache, id: id)?.view
    }

    public static func discard(_ cache: SessionSyncCache, ids: Set<String>? = nil) async {
        await withCheckedContinuation { (completion: CheckedContinuation<Void, Never>) in
            cacheQueue.async {
                if let ids {
                    for id in ids {
                        do { try cache.remove(id) } catch { Self.logger.error("checkpoint removal failed") }
                    }
                } else {
                    do { try cache.removeScope() } catch { Self.logger.error("checkpoint removal failed") }
                }
                completion.resume(returning: ())
            }
        }
    }

    private func installCached(_ cached: SessionSyncProjection?, key: SessionSubscriptionKey, instanceID: UUID) {
        guard !stopped, let slot = slots[key], slot.instanceID == instanceID, !slot.frozen else { return }
        slot.restoring = false
        if let cached, slot.projection.view.revision == nil {
            slot.projection = cached
            slot.publish()
        }
        subscribe(key, slot)
    }

    func removeSessions(_ ids: Set<String>) {
        for id in ids {
            let key = SessionSubscriptionKey(scope: "session", id: id)
            if let slot = slots[key] { finish(key, slot, .removed) }
        }
    }

    func catchUp(_ key: SessionSubscriptionKey, _ observer: UUID, to revision: String? = nil) {
        guard ready, let slot = slots[key], slot.observers[observer] != nil,
              slot.subscribed, !slot.recovering, slot.projection.view.status == .live else { return }
        if let revision {
            guard let target = try? SyncRevision(.string(revision)),
                  let cursor = slot.projection.view.revision.flatMap({ try? SyncRevision(.string($0)) }),
                  cursor < target, slot.targetRevision.map({ $0 < target }) ?? true else { return }
            slot.targetRevision = target
            guard slot.hintTask == nil else { return }
            slot.hintTask = Task {
                try? await Task.sleep(for: .milliseconds(200))
                guard !Task.isCancelled else { return }
                slot.hintTask = nil
                if let target = slot.targetRevision, let raw = slot.projection.view.revision,
                   let current = try? SyncRevision(.string(raw)), current < target {
                    enqueue(.object(["type": .string("catchUp"), "subscriptionId": .string(slot.id)]))
                }
            }
        } else {
            enqueue(.object(["type": .string("catchUp"), "subscriptionId": .string(slot.id)]))
        }
    }

    func close(_ key: SessionSubscriptionKey, _ observer: UUID) {
        guard let slot = slots[key], let continuation = slot.observers.removeValue(forKey: observer) else { return }
        continuation.finish()
        guard slot.observers.isEmpty else { return }
        unsubscribe(slot)
        slot.retiredAt = .now
        slot.projection.view.status = .synchronizing
        let inactive = slots.filter { $0.value.observers.isEmpty }
        if inactive.count > 12, let oldest = inactive.min(by: { $0.value.retiredAt < $1.value.retiredAt }) {
            saveCheckpoint(oldest.key)
            slots[oldest.key] = nil
        }
        stopIfIdle()
    }

    func loadEarlier(_ key: SessionSubscriptionKey, _ observer: UUID, _ cursor: String) async throws -> ClientMessagePage {
        guard key.scope == "session", let slot = slots[key], slot.observers[observer] != nil,
              slot.projection.view.before == cursor else { throw CancellationError() }
        let subscription = slot.id
        if slot.historyLoads == 0 { slot.projection.hiddenWhilePaging = [] }
        slot.historyLoads += 1
        defer {
            slot.historyLoads -= 1
            if slot.historyLoads == 0 { slot.projection.hiddenWhilePaging = nil }
        }
        let page = try await history(key.id, cursor)
        guard page.sessionId == key.id, slots[key] === slot, slot.id == subscription,
              slot.observers[observer] != nil, slot.projection.view.before == cursor else { throw CancellationError() }
        slot.projection.prepend(page)
        scheduleCheckpoint(key)
        slot.publish()
        return page
    }

    public func send(_ draft: SessionSyncDraft, to id: String, commandID: String) async throws -> SessionSyncReceipt {
        try await submitMessage(draft, sessionID: id, commandID: commandID, tracksSubmission: false)
    }

    public func interrupt(_ turn: String, in id: String, commandID: String) async throws -> SessionSyncReceipt {
        guard let request = stopGate.begin(sessionID: id, turnID: turn, commandID: commandID)
        else { throw ClientServiceFailure(statusCode: 409, code: "STOP_IN_PROGRESS") }
        return try await interrupt(request)
    }

    private func interrupt(_ request: SessionStopGate.Request) async throws -> SessionSyncReceipt {
        guard request.gate === stopGate, stopGate.owns(request) else {
            request.gate.finish(request)
            throw CancellationError()
        }
        var confirmed = false
        defer {
            request.gate.finish(request)
            // Only unsubmitted frames may be handed to the paused host.
            // Unconfirmed attempts remain with the original encrypted outbox.
            for id in commandOrder {
                guard let p = pending[id], !p.submitted, p.frame["operation"].text == "send",
                      request.aliases.contains(p.sessionID) else { continue }
                if confirmed { sendPending(id) }
                else { fail(id, ClientServiceFailure(statusCode: 409, code: "QUEUE_PAUSE_UNCONFIRMED")) }
            }
        }
        var params: [String: SyncValue] = ["turnId": .string(request.turnID)]
        if let binding = request.bindingID { params["bindingId"] = .string(binding) }
        let receipt = try await command("interrupt", request.sessionID, request.commandID, params)
        confirmed = receipt.messageQueue?.paused == true
        return receipt
    }

    public func stop(turnID: String, in sessionID: String, commandID: String = UUID().uuidString) async throws {
        guard let request = stopGate.begin(sessionID: sessionID, turnID: turnID, commandID: commandID)
        else { throw ClientServiceFailure(statusCode: 409, code: "STOP_IN_PROGRESS") }
        try await stop(request)
    }

    @discardableResult
    public func stop(_ request: SessionStopGate.Request) async throws -> SessionSyncReceipt {
        let receipt: SessionSyncReceipt
        do { receipt = try await interrupt(request) }
        catch is CancellationError { throw CancellationError() }
        catch {
            throw SessionStopFailure(code: "STOP_OUTCOME_UNCONFIRMED", messageQueue: nil, reason: "未收到停止回执，当前执行状态待确认。")
        }
        guard receipt.status == "accepted", receipt.messageQueue?.paused == true else {
            throw SessionStopFailure(code: receipt.error?.code ?? "QUEUE_PAUSE_UNCONFIRMED",
                messageQueue: receipt.messageQueue,
                reason: receipt.error?.message ?? (receipt.alreadyEnded ? "目标轮次已结束。" : "停止请求未获完整确认。"))
        }
        return receipt
    }

    struct SubmittedWithoutReceipt: Error { let cause: URLError }

    func submitMessage(_ draft: SessionSyncDraft, sessionID: String, commandID: String, tracksSubmission: Bool = true) async throws -> SessionSyncReceipt {
        var params = draft.parameters
        params["text"] = .string(draft.text)
        params["clientMessageId"] = .string(draft.clientMessageID)
        return try await command("send", sessionID, commandID, params, tracksSubmission: tracksSubmission)
    }

    private func command(_ op: String, _ session: String, _ id: String, _ params: [String: SyncValue], tracksSubmission: Bool = false) async throws -> SessionSyncReceipt {
        try Task.checkCancellation()
        guard !stopped, !id.isEmpty, !session.isEmpty else { throw ClientConnectionError.invalidCredential }
        guard pending[id] == nil, pending.count < 64 else { throw ClientConnectionError.invalidResponse }
        let slot = slots[.init(scope: "session", id: session)]
        if op == "interrupt", let turn = params["turnId"]?.text {
            guard slot?.projection.view.stoppingTurnID != turn else { throw ClientConnectionError.invalidResponse }
            slot?.projection.view.stoppingTurnID = turn
            slot?.publish()
        }
        let frame: SyncValue = .object(["type": .string("command"), "operation": .string(op), "commandId": .string(id),
                                        "sessionId": .string(session), "params": .object(params)])
        return try await withTaskCancellationHandler {
            return try await withCheckedThrowingContinuation { continuation in
                // Connecting, waiting for the writer and awaiting the receipt share one deadline.
                let deadline = ContinuousClock.now.advanced(by: commandTimeout)
                let timeout = Task {
                    do { try await Task.sleep(until: deadline, clock: .continuous) } catch { return }
                    guard !Task.isCancelled else { return }
                    fail(id, URLError(.timedOut))
                }
                pending[id] = Pending(sessionID: session, frame: frame, continuation: continuation,
                    deadline: deadline, timeout: timeout, tracksSubmission: tracksSubmission)
                commandOrder.append(id)
                start()
                sendPending(id)
            }
        } onCancel: { Task { await self.fail(id, CancellationError()) } }
    }


    public func observeInteractions(sessionID: String, messageID: String) -> AsyncStream<ClientInspectorValue> {
        let id = UUID()
        let (stream, sink) = AsyncStream<ClientInspectorValue>.makeStream(bufferingPolicy: .bufferingNewest(4))
        interactionObservers[id] = (sessionID,messageID,sink)
        sink.onTermination = { [weak self] _ in Task { await self?.removeInteractionObserver(id) } }
        return stream
    }

    private func removeInteractionObserver(_ id: UUID) { interactionObservers.removeValue(forKey:id) }
    private func expireInteraction(_ id: String) {
        guard let read = interactionReads.removeValue(forKey:id) else { return }
        read.timeout.cancel()
        read.continuation.resume(throwing: URLError(.networkConnectionLost))
    }

    func interaction(_ session: String, _ message: String, _ definition: String, _ operation: String, _ event: SyncValue) async throws -> SyncValue {
        guard ready, let slot = slots[.init(scope:"session",id:session)], slot.subscribed,
              slot.projection.view.status == .live, !slot.recovering else { throw URLError(.notConnectedToInternet) }
        if operation == "receipt" {
            let commandID = try event.required("commandId")
            guard let receipt = try? await interactionReceipt?(commandID), receipt.sessionId == session else { return .object([:]) }
            if receipt.status == "accepted", let id = receipt.messageId { return .object(["messageId":.string(id)]) }
            return .object(["rejected":.bool(receipt.status == "rejected"),"message":.string(receipt.errorCode ?? "未受理")])
        }
        var card: [String:SyncValue] = ["messageId":.string(message),"definitionKey":.string(definition)]
        if operation == "submit" || operation == "save" {
            card["expectedRevision"] = event["expectedRevision"]
            card["values"] = event["values"]
        }
        if operation == "submit" {
            let id = try event.required("commandId")
            guard !stopGate.holds(session) else { throw SessionSyncFailure(code:"SESSION_BUSY",message:"会话正在停止，请稍后提交。",retryable:false) }
            let response = try await command("send",session,id,["clientMessageId":.string(id),
                "createdAt":.string(Date().ISO8601Format()), "interaction":.object(card)],tracksSubmission:true)
            if let error = response.error { throw error }
            guard let messageID = response.messageID else { throw ClientConnectionError.invalidResponse }
            return .object(["messageId":.string(messageID)])
        }
        guard operation == "read" || operation == "save" else { throw ClientConnectionError.invalidResponse }
        let id = UUID().uuidString
        var frame: [String:SyncValue] = ["type":.string("interaction."+operation),"sessionId":.string(session),
            "subscriptionId":.string(slot.id),"requestId":.string(id)]
        if operation == "read" { frame["cards"] = .array([.object(card)]) }
        else { frame["card"] = .object(card) }
        let response: SyncValue = try await withCheckedThrowingContinuation { continuation in
            let timeout = Task {
                do { try await Task.sleep(for:.seconds(15)) } catch { return }
                expireInteraction(id)
            }
            interactionReads[id] = .init(session:session,subscription:slot.id,continuation:continuation,timeout:timeout)
            enqueue(.object(frame))
        }
        guard let result = response["states"].items.first, result["messageId"].text == message,
              result["definitionKey"].text == definition else { throw ClientConnectionError.invalidResponse }
        if operation == "save", result["error"] == .null {
            for (owner, source, stream) in interactionObservers.values where owner == session && source == message {
                stream.yield(result)
            }
        }
        var fields = result.fields
        fields["canEdit"] = response["canEdit"]
        return .object(fields)
    }

    private func sendPending(_ id: String) {
        guard ready, let p = pending[id], p.sentOn != generation else { return }
        if p.frame["operation"].text == "send", p.submitted {
            fail(id, URLError(.networkConnectionLost))
            return
        }
        if p.frame["operation"].text == "send", stopGate.holds(p.sessionID) { return }
        pending[id]?.sentOn = generation
        enqueue(p.frame, attemptID: p.attemptID)
    }

    private func fail(_ id: String, _ error: Error) {
        guard let p = pending.removeValue(forKey: id) else { return }
        commandOrder.removeAll { $0 == id }
        p.timeout.cancel()
        clearStopping(p)
        if p.tracksSubmission, p.submitted, !(error is CancellationError),
           let cause = error as? URLError {
            p.continuation.resume(throwing: SubmittedWithoutReceipt(cause: cause))
        } else { p.continuation.resume(throwing: error) }
        stopIfIdle()
    }

    private func clearStopping(_ p: Pending) {
        let slot = slots[.init(scope: "session", id: p.sessionID)]
        if let turn = p.frame["params"]["turnId"].text, slot?.projection.view.stoppingTurnID == turn {
            slot?.projection.view.stoppingTurnID = nil
            slot?.publish()
        }
    }

    public func resume() {
        Self.logger.notice("resume stopped=\(self.stopped) demanded=\(self.demanded) ready=\(self.ready)")
        retry?.cancel()
        retry = nil
        start()
    }

    public func shutdown() {
        stopped = true
        stoppedStatus = .authenticationRequired
        preloadWorker?.cancel()
        pendingPreloads.removeAll()
        disconnect()
        flushCheckpoints()
        for id in Array(pending.keys) { fail(id, CancellationError()) }
        for slot in slots.values { for observer in slot.observers.values { observer.finish() } }
        slots.removeAll()
        log.removeAll()
    }

    private var demanded: Bool { !pending.isEmpty || slots.values.contains { !$0.observers.isEmpty && !$0.frozen } }
    private func stopIfIdle() { if !demanded { disconnect() } }

    private func disconnect(revoked: Bool = false) {
        for id in Array(interactionReads.keys) { expireInteraction(id) }
        for (_,_,stream) in interactionObservers.values {
            stream.yield(.string(revoked ? "revoked" : "offline"))
        }
        for id in Array(commandOrder) where pending[id]?.frame["params"]["interaction"] != .null {
            fail(id, URLError(.networkConnectionLost))
        }
        generation = UUID()
        receiver?.cancel()
        writer?.cancel()
        retry?.cancel()
        watchdog?.cancel()
        socket?.close()
        receiver = nil
        writer = nil
        retry = nil
        watchdog = nil
        socket = nil
        connectionID = nil
        ready = false
        frameLimit = Self.maximumBytes
        batches.removeAll()
        bufferedBytes = 0
        routes.removeAll()
        for slot in slots.values {
            slot.hintTask?.cancel()
            slot.hintTask = nil
            slot.targetRevision = nil
            slot.subscribed = false
            slot.recovering = false
        }
    }

    private func start() {
        guard demanded, !stopped, receiver == nil, retry == nil else { return }
        let token = generation
        lastFrame = .now
        watch(seconds: 20)
        receiver = Task {
            do {
                let channel = try await connect()
                guard generation == token else { channel.close(); return }
                socket = channel
                enqueue(.object(["type": .string("hello"), "version": .number(1), "interactionVersion": .number(1)]))
                while !Task.isCancelled {
                    let bytes = try await channel.receive()
                    guard generation == token else { return }
                    guard bytes.count <= frameLimit else { throw URLError(.dataLengthExceedsMaximum) }
                    lastFrame = .now
                    try consume(JSONDecoder().decode(SyncValue.self, from: bytes))
                }
            } catch ClientConnectionError.invalidCredential {
                if generation == token {
                    Self.logger.error("transportInvalidCredential generation=\(token.uuidString, privacy: .public) ready=\(self.ready)")
                    terminate(.authenticationRequired)
                }
            } catch SyncMergeError.unsupported {
                if generation == token { terminate(.protocolUnsupported) }
            } catch {
                if generation == token {
                    ClientFailureDiagnostics.log(error, operation: "sessionSync.receive")
                    lost()
                }
            }
        }
    }

    private func watch(seconds: Double) {
        watchdog?.cancel()
        let token = generation
        watchdog = Task {
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(seconds))
                guard !Task.isCancelled, generation == token else { return }
                if lastFrame.duration(to: .now) >= .seconds(seconds) { lost(); return }
            }
        }
    }

    private func lost() {
        record("disconnect")
        disconnect()
        guard demanded, !stopped else { return }
        for slot in slots.values where !slot.frozen && !slot.observers.isEmpty {
            slot.projection.view.status = .reconnecting
            slot.publish()
        }
        let cap = min(30.0, pow(2.0, Double(backoff)))
        backoff = min(backoff + 1, 5)
        retry = Task {
            try? await Task.sleep(for: .seconds(Double.random(in: cap / 2...cap)))
            guard !Task.isCancelled else { return }
            retry = nil
            start()
        }
    }

    private func enqueue(_ frame: SyncValue, attemptID: UUID? = nil) {
        guard let socket else { return }
        let token = generation
        let previous = writer
        writer = Task {
            await previous?.value
            guard token == generation, !Task.isCancelled else { return }
            // A manual retry can reuse a command ID while its expired write is still queued.
            if let id = frame["commandId"].text, pending[id]?.attemptID != attemptID { return }
            do {
                let bytes = try JSONEncoder().encode(frame)
                guard bytes.count <= frameLimit else {
                    if let id = frame["commandId"].text { fail(id, URLError(.dataLengthExceedsMaximum)); return }
                    throw URLError(.dataLengthExceedsMaximum)
                }
                if let id = frame["commandId"].text {
                    guard let command = pending[id], command.sentOn == token else { return }
                    guard ContinuousClock.now < command.deadline else {
                        fail(id, URLError(.timedOut))
                        return
                    }
                    // A send may have been enqueued before the click but still
                    // be waiting for the preceding WebSocket write.
                    if frame["operation"].text == "send", stopGate.holds(command.sessionID) {
                        pending[id]?.sentOn = nil
                        return
                    }
                    pending[id]?.submitted = true
                }
                try await socket.send(String(decoding: bytes, as: UTF8.self))
            } catch { if generation == token { lost() } }
        }
    }

    private func subscribe(_ key: SessionSubscriptionKey, _ slot: Subscription, snapshot: Bool = false) {
        guard ready, !slot.restoring, !slot.subscribed, !slot.frozen, !slot.observers.isEmpty else { return }
        slot.liveOperations.removeAll()
        slot.id = UUID().uuidString
        slot.subscribed = true
        routes[slot.id] = key
        let field = key.scope == "session" ? "sessionId" : "projectId"
        var frame: [String: SyncValue] = ["type": .string("subscribe"), "subscriptionId": .string(slot.id),
                                         "scope": .string(key.scope), field: .string(key.id)]
        if key.scope == "session" {
            frame["live"] = .bool(true)
            frame["messageQueue"] = .bool(true)
        }
        if !snapshot, let revision = slot.projection.view.revision { frame["afterRevision"] = .string(revision) }
        Self.logger.notice("subscribe session=\(key.id, privacy: .public) subscription=\(slot.id, privacy: .public) cursor=\(frame["afterRevision"]?.text ?? "none", privacy: .public)")
        enqueue(.object(frame))
    }

    private func unsubscribe(_ slot: Subscription) {
        bufferedBytes -= batches.removeValue(forKey: slot.id)?.data.count ?? 0
        slot.hintTask?.cancel()
        slot.hintTask = nil
        slot.targetRevision = nil
        routes.removeValue(forKey: slot.id)
        if ready && slot.subscribed {
            enqueue(.object(["type": .string("unsubscribe"), "subscriptionId": .string(slot.id)]))
        }
        slot.subscribed = false
    }

    private func recover(_ key: SessionSubscriptionKey, _ slot: Subscription, snapshot: Bool) {
        record("resync", slot)
        unsubscribe(slot)
        slot.recovering = true
        slot.projection.view.status = .synchronizing
        slot.publish()
        subscribe(key, slot, snapshot: snapshot)
    }

    private func finish(_ key: SessionSubscriptionKey, _ slot: Subscription, _ status: SessionSyncStatus) {
        unsubscribe(slot)
        slot.liveOperations.removeAll()
        slot.frozen = true
        if status == .removed || status == .authenticationRequired {
            dirty.remove(key)
            if key.scope == "session" {
                if let cache { Self.cacheQueue.async {
                    do { try cache.remove(key.id) } catch { Self.logger.error("checkpoint removal failed") }
                } }
            }
            slot.projection = .init(id: key.id)
        }
        slot.projection.view.status = status
        slot.publish()
        for observer in slot.observers.values { observer.finish() }
        slot.observers.removeAll()
        slots.removeValue(forKey: key)
        stopIfIdle()
    }

    private func consume(_ frame: SyncValue) throws {
        let type = try frame.required("type")
        if type == "ready" {
            guard frame["version"].number == 1, frame["interactionVersion"].number == 1 else {
                terminate(.protocolUnsupported)
                return
            }
            guard !ready, let maxBytes = frame["maxFrameBytes"].number, maxBytes >= 1,
                  let ms = frame["heartbeatMs"].number, ms >= 1 else { throw SyncMergeError.invalid }
            connectionID = try frame.required("connectionId")
            frameLimit = Int(min(Double(Self.maximumBytes), maxBytes))
            ready = true
            watch(seconds: min(3600, max(3, ms / 1000 * 3)))
            for (key, slot) in slots { subscribe(key, slot) }
            for id in commandOrder { sendPending(id) }
            return
        }
        if (type == "interaction.state" || type == "error"), let request = frame["requestId"].text {
            if let read = interactionReads[request], frame["subscriptionId"].text == read.subscription,
               type == "error" || frame["sessionId"].text == read.session {
                interactionReads.removeValue(forKey: request)
                read.timeout.cancel()
                if type == "error" {
                    read.continuation.resume(throwing: SessionSyncFailure(code:frame["error"]["code"].text ?? "INVALID_RESPONSE",
                        message:frame["error"]["message"].text ?? "记录保存失败",retryable:false))
                } else { read.continuation.resume(returning: frame) }
            }
            return
        }
        if type == "error" {
            let code = frame["error"]["code"].text ?? ""
            let safeCode = !code.isEmpty && code.utf8.count <= 80 && code.utf8.allSatisfy {
                (65...90).contains($0) || (48...57).contains($0) || $0 == 95
            } ? code : "unclassified"
            let slot = frame["subscriptionId"].text.flatMap { routes[$0] }.flatMap { slots[$0] }
            Self.logger.error("serverError code=\(safeCode, privacy: .public) scope=\(frame["subscriptionId"] == .null ? "connection" : "subscription", privacy: .public) session=\(slot?.projection.view.sessionID ?? "-", privacy: .public) retryable=\(frame["error"]["retryable"].flag)")
        }
        if type == "error", frame["subscriptionId"] == .null {
            let status = errorStatus(frame["error"])
            if case .failed = status { throw SyncMergeError.invalid }
            terminate(status)
            return
        }
        guard ready else { throw SyncMergeError.invalid }
        if type == "receipt" { try receiveReceipt(frame); return }
        if type == "heartbeat" {
            for head in try frame.list("subscriptions") {
                guard let id = head["subscriptionId"].text, let key = routes[id], let slot = slots[key],
                      !slot.recovering, let revision = slot.projection.view.revision else { continue }
                if try SyncRevision(head["revision"]) > SyncRevision(.string(revision)) { recover(key, slot, snapshot: false) }
            }
            return
        }
        guard let id = frame["subscriptionId"].text, let key = routes[id], let slot = slots[key] else { return }
        guard key.scope != "session" || frame["sessionId"].text.map({ $0 == key.id }) != false else { return }
        do {
            switch type {
            case "interaction.updated":
                let state = frame["state"]
                for (session, message, stream) in interactionObservers.values
                    where session == key.id && message == state["messageId"].text { stream.yield(state) }
                return
            case "live":
                if key.scope == "session", slot.projection.view.status == .live {
                    slot.receiveLive(frame["operation"])
                }
            case "batchPart":
                try part(frame, subscription: id)
            case "page", "snapshot", "delta":
                guard batches[id] == nil else { throw SyncMergeError.gap }
                framesReceived &+= 1
                if framesReceived % 32 == 1 { record("receive", slot) }
                if try slot.projection.apply(frame, scope: key.scope) {
                    scheduleCheckpoint(key)
                    slot.publish()
                    if let terminal = frame["changes"].items.lazy.flatMap({ $0["ops"].items }).first(where: { $0["op"].text == "turn.finish" }) {
                        record("terminalCommit", slot, turn: terminal["turnId"].text, message: terminal["finalMessageIds"].items.first?.text)
                    } else if framesReceived % 32 == 1 { record("commit", slot) }
                }
            case "caughtUp":
                guard try SyncRevision(frame["revision"]).raw == slot.projection.view.revision else { throw SyncMergeError.gap }
                backoff = 0
                slot.recovering = false
                slot.projection.view.status = .live
                slot.publish()
                for (session, _, stream) in interactionObservers.values where session == key.id { stream.yield(.string("refresh")) }
            case "resyncRequired":
                if frame["reason"].text == "CURSOR_AHEAD" { slot.projection = .init(id: key.id) }
                recover(key, slot, snapshot: true)
            case "error":
                let error = frame["error"]
                if error["retryable"].flag {
                    // Keep other subscriptions live. The server has retired
                    // this one, so use a fresh ID after bounded backoff.
                    unsubscribe(slot)
                    slot.projection.view.status = .reconnecting
                    slot.publish()
                    let previousID = slot.id
                    Task { [weak self] in
                        try? await Task.sleep(for: .seconds(Double.random(in: 1...3)))
                        await self?.retrySubscription(key, id: previousID)
                    }
                } else { finish(key, slot, errorStatus(error)) }
            default: throw SyncMergeError.unsupported
            }
        } catch SyncMergeError.unsupported {
            record("protocolUnsupported", slot)
            finish(key, slot, .protocolUnsupported)
        } catch {
            ClientFailureDiagnostics.log(error, operation: "sessionSync.apply", sessionID: key.id)
            if slot.recovering && (type == "snapshot" || type == "page") { finish(key, slot, .failed("INVALID_SNAPSHOT")) }
            else { recover(key, slot, snapshot: slot.recovering || type == "snapshot") }
        }
    }

    private func retrySubscription(_ key: SessionSubscriptionKey, id: String) {
        guard let slot = slots[key], slot.id == id else { return }
        subscribe(key, slot)
    }

    private func terminate(_ status: SessionSyncStatus) {
        stopped = true
        stoppedStatus = status
        for (key, slot) in slots { finish(key, slot, status) }
        if status == .authenticationRequired {
            if let cache { Self.cacheQueue.async {
                    do { try cache.removeScope() } catch { Self.logger.error("checkpoint removal failed") }
                } }
        }
        for id in Array(pending.keys) { fail(id, status == .authenticationRequired ? ClientConnectionError.invalidCredential : ClientConnectionError.invalidResponse) }
        disconnect(revoked: status == .authenticationRequired)
    }

    private func part(_ frame: SyncValue, subscription: String) throws {
        let id = try frame.required("batchId")
        guard let count = frame["partCount"].number, (1...1024).contains(count), count.rounded() == count,
              let index = frame["partIndex"].number, let encoded = frame["data"].text,
              let data = Data(base64Encoded: encoded), !data.isEmpty else { throw SyncMergeError.invalid }
        if batches[subscription] == nil {
            batches[subscription] = Batch(id: id, count: Int(count))
        }
        guard batches[subscription]?.id == id, batches[subscription]?.count == Int(count),
              Double(batches[subscription]!.next) == index,
              bufferedBytes <= Self.maximumBytes - data.count else { throw SyncMergeError.gap }
        batches[subscription]!.data.append(data)
        bufferedBytes += data.count
        batches[subscription]!.next += 1
        if batches[subscription]!.next == Int(count), let batch = batches.removeValue(forKey: subscription) {
            bufferedBytes -= batch.data.count
            let logical = try JSONDecoder().decode(SyncValue.self, from: batch.data)
            guard logical["subscriptionId"].text == subscription,
                  ["page", "snapshot", "delta"].contains(logical["type"].text ?? "") else { throw SyncMergeError.invalid }
            try consume(logical)
        }
    }

    private func errorStatus(_ error: SyncValue) -> SessionSyncStatus {
        switch error["code"].text?.lowercased() {
        case "protocolunsupported", "protocol_unsupported", "unsupported_version": return .protocolUnsupported
        case "session_deleted", "session_not_found", "session_not_available", "access_revoked", "forbidden": return .removed
        case "unauthorized", "invalid_credential", "device_revoked", "auth_expired": return .authenticationRequired
        default: return .failed(error["message"].text ?? error["code"].text ?? "同步失败")
        }
    }

    private func receiveReceipt(_ frame: SyncValue) throws {
        let id = try frame.required("commandId")
        guard let p = pending[id], frame["sessionId"].text.map({ $0 == p.sessionID }) != false else { return }
        let status = try frame.required("status")
        guard status == "accepted" || status == "rejected" else { throw SyncMergeError.invalid }
        let error = try status == "rejected" ? frame["error"].decode(SessionSyncFailure.self) : nil
        var queue: ClientMessageQueueSummary?
        let ended = frame["alreadyEnded"].flag || frame["turn"]["op"].text == "turn.finish"
        if p.frame["operation"].text == "interrupt" {
            guard frame["turnId"].text.map({ $0 == p.frame["params"]["turnId"].text }) != false else {
                throw SyncMergeError.invalid
            }
            if frame["messageQueue"] != .null {
                queue = try frame["messageQueue"].decode(ClientMessageQueueSummary.self).validated()
                if let queue, let slot = slots[.init(scope: "session", id: p.sessionID)],
                   queue.revision > max(slot.projection.view.messageQueue?.revision ?? -1, slot.confirmedPause?.revision ?? -1) {
                    slot.confirmedPause = queue
                    slot.publish()
                }
            }
            if ended || queue == nil { clearStopping(p) }
        }
        pending[id] = nil
        commandOrder.removeAll { $0 == id }
        p.timeout.cancel()
        if let error, p.frame["params"]["interaction"] == .null {
            clearStopping(p)
            let slot = slots[.init(scope: "session", id: p.sessionID)]
            slot?.projection.view.rejectedCommands[id] = error
            slot?.projection.view.rejectedMessageIDs[id] = p.frame["params"]["clientMessageId"].text
            slot?.publish()
        } else if let slot = slots[.init(scope: "session", id: p.sessionID)],
                  slot.projection.view.rejectedCommands.removeValue(forKey: id) != nil {
            slot.projection.view.rejectedMessageIDs.removeValue(forKey: id)
            slot.publish()
        }
        p.continuation.resume(returning: .init(commandID: id, sessionID: p.sessionID, status: status,
                                              messageID: frame["messageId"].text, turnID: frame["turnId"].text, error: error,
                                              confirmation: frame["confirmation"]["requestId"].text.flatMap { requestId in
                                                  frame["confirmation"]["status"].text.map { SessionChannelConfirmationReceipt(requestId: requestId, status: $0) }
                                              }, messageQueue: queue, alreadyEnded: ended))
        stopIfIdle()
    }

    private func scheduleCheckpoint(_ key: SessionSubscriptionKey) {
        guard cache != nil, key.scope == "session" else { return }
        dirty.insert(key)
        guard checkpointTask == nil else { return }
        checkpointTask = Task {
            try? await Task.sleep(for: .milliseconds(500))
            guard !Task.isCancelled else { return }
            flushCheckpoints()
        }
    }

    private func saveCheckpoint(_ key: SessionSubscriptionKey) {
        guard dirty.remove(key) != nil, let cache, let slot = slots[key], let record = slot.projection.checkpoint else { return }
        Self.cacheQueue.async {
            do { try cache.save(record) } catch { Self.logger.error("checkpoint save failed") }
        }
    }

    public func flushCheckpoints() {
        checkpointTask?.cancel()
        checkpointTask = nil
        for key in dirty { saveCheckpoint(key) }
    }

    private func record(_ event: String, _ slot: Subscription? = nil, turn: String? = nil, message: String? = nil) {
        if log.count >= 256 { log.removeFirst(32) }
        log.append(.init(instant: .now, event: event, connectionID: connectionID, subscriptionID: slot?.id,
                         sessionID: slot?.projection.view.sessionID, revision: slot?.projection.view.revision,
                         turnID: turn, messageID: message))
    }
}

/// Each connection owns a binding. Windows on the same route share the socket,
/// subscriptions and cache preparation, including during concurrent cold opens.
@MainActor
public final class SessionSyncBinding {
    public private(set) var stopGate = SessionStopGate()
    private var scope: String?
    private var creation: Task<SessionSyncClient, Never>?
    private var generation = 0

    public init() {}

    public func client(scope: String, cache: @escaping @MainActor () async -> SessionSyncCache? = { nil },
                       transport: @escaping @Sendable () async throws -> BackendTransport) async -> SessionSyncClient {
        if self.scope == scope, let creation { return await creation.value }
        if self.scope != nil { retire() }
        self.scope = scope
        let stopGate = self.stopGate
        let current = generation
        let creation = Task {
            let client = await SessionSyncClient(transport: transport, cache: cache(), stopGate: stopGate)
            if current != generation { await client.shutdown() }
            return client
        }
        self.creation = creation
        return await creation.value
    }

    public func removeSessions(_ ids: Set<String>) async {
        if let creation { await creation.value.removeSessions(ids) }
    }

    @discardableResult
    public func retire() -> Task<Void, Never>? {
        stopGate = SessionStopGate()
        generation += 1
        let shutdown = creation.map { pending in Task { await pending.value.shutdown() } }
        creation = nil
        scope = nil
        return shutdown
    }
}
