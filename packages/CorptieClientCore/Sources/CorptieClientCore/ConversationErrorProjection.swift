import CryptoKit
import Foundation

/// An error is a view of a source message. Dismissing it never edits the
/// message, its delivery state, or the command that can retry it.
public struct ConversationErrorRecord: Identifiable, Equatable, Sendable {
    public let id: String
    public let text: String
    public let createdAt: String?
    public let event: ConversationCoordinationEvent
    public let dismissalID: String
    public let outcomeUnknown: Bool

    public init(localMessage: String) {
        self.init(id: UUID().uuidString, text: localMessage,
                  createdAt: Date.now.formatted(Date.ISO8601FormatStyle(includingFractionalSeconds: true)))
    }

    init(id: String, text: String, createdAt: String?, event: ConversationCoordinationEvent? = nil,
         turnID: String? = nil, code: String? = nil, outcomeUnknown: Bool = false) {
        self.id = id
        let reason = text.trimmingCharacters(in: .whitespacesAndNewlines)
        self.text = reason.isEmpty ? Self.missingReason(id: id, turnID: turnID, code: code, event: event) : reason
        self.createdAt = createdAt
        self.event = event ?? ConversationCoordinationEvent()
        self.outcomeUnknown = outcomeUnknown
        // The same message can fail again. Persist only a fingerprint of this
        // occurrence, never the diagnostic or the original user message.
        dismissalID = Self.fingerprint([id, createdAt ?? "", reason, event?.errorCode ?? ""])
    }

    /// Older histories can contain only a terminal state. Report the last
    /// known boundary and identifiers without guessing a cause or quoting input.
    public static func missingReason(id: String? = nil, turnID: String? = nil, code: String? = nil,
                                     event: ConversationCoordinationEvent? = nil) -> String {
        let chinese = Locale.current.language.languageCode?.identifier == "zh"
        let reason: String
        if id?.hasPrefix("provider-response-timeout:") == true {
            reason = chinese ? "等待模型响应超时。" : "Timed out waiting for the model response."
        } else if turnID?.hasPrefix("delivery:") == true {
            reason = chinese ? "消息在发送阶段被标记为失败，发送记录缺少原始异常。" : "Delivery was marked as failed without a recorded exception."
        } else if event != nil || turnID?.hasPrefix("coordination:") == true {
            reason = chinese ? "后台任务报告失败，事件中缺少错误正文。" : "The background task reported failure without an error message."
        } else if turnID?.isEmpty == false {
            reason = chinese ? "本轮处理被标记为失败，执行记录缺少错误正文。" : "The turn was marked as failed without an error message."
        } else {
            reason = chinese ? "会话收到一条空的错误记录。" : "The conversation received an empty error record."
        }
        var fields = [reason]
        for value in [event?.phase, event?.errorCode, code, event?.requestId, turnID, id] {
            guard let value = value?.trimmingCharacters(in: .whitespacesAndNewlines), !value.isEmpty,
                  !fields.contains(value) else { continue }
            fields.append(value)
        }
        return fields.joined(separator: "\n")
    }

    private static func fingerprint(_ parts: [String]) -> String {
        let data = parts.map { "\($0.utf8.count):\($0)" }.joined()
        return Data(SHA256.hash(data: Data(data.utf8))).base64EncodedString()
    }

    public static func dismissalKey(host: String, device: String = "", sessionID: String) -> String {
        "conversation.clearedErrors.v1." + fingerprint([host, device, sessionID])
    }

    /// A checklist may recover via a live progress update before a refreshed
    /// history page stops returning the notice. Never infer recovery from an
    /// unrelated later reply, or from the notice's own 'completed' envelope.
    public func resolved(by plan: ConversationExecutionPlan?) -> Bool {
        guard let plan, event.batchId == plan.planId,
              id.hasPrefix("checklist-notice:\(plan.planId):failure:") else { return false }
        if plan.closed == true || plan.continuation?.state == "completed" { return true }
        guard let current = plan.continuation, let generation = Int(id.split(separator: ":").last ?? "") else { return false }
        return current.generation > generation || (current.generation == generation &&
            ["running", "queued", "cancelled"].contains(current.state))
    }
}

/// Collect from the loaded source, before the transcript's display limit.
/// Keep real tool steps, authored content, prompts and delivery controls inline.
public struct ConversationErrorProjection: Equatable, Sendable {
    public private(set) var records: [ConversationErrorRecord] = []
    private var diagnosticIDs: Set<String> = []

    public init() {}

    public init<Item: ConversationExecutionItem>(items: [Item], localDeliveryStates: [String: String] = [:]) {
        var explainedMessages: Set<String> = []
        var explainedTurns: Set<String> = []
        var inputs: [(Item, String)] = []
        var diagnostics: [(Item, ConversationCoordinationEvent?)] = []
        var checklists: [String: ConversationExecutionPlan] = [:]
        var seen: Set<String> = []
        seen.reserveCapacity(items.count)
        // A history page can overlap a live snapshot. The newest version wins,
        // including a non-failure that has replaced an earlier diagnostic.
        for item in items.reversed() {
            if let plan = item.executionPlan, plan.isExecutionChecklist,
               plan.revision > (checklists[plan.planId]?.revision ?? -1) {
                checklists[plan.planId] = plan
            }
            guard seen.insert(item.id).inserted else { continue }
            if item.type == "userMessage" {
                let failedTurn = ["failed", "error"].contains(item.timelineTurnStatus.lowercased())
                guard !item.timelineIsWithdrawn,
                      ConversationPresentationKind.resolve(type: item.type, presentationRole: item.presentationRole) == .userMessage,
                      item.userMessageStatus?.lowercased() == "failed" || item.status?.lowercased() == "failed"
                        || localDeliveryStates[item.id] != nil || failedTurn else { continue }
                let status = UserMessageStatusPresentation(authoritativeStatus: item.userMessageStatus,
                    legacyStatus: item.status, localDeliveryState: localDeliveryStates[item.id],
                    processingError: item.timelineFailureDetail)
                // A consumed input can be the sole source of a failed process
                // row when the provider returned no output or steps.
                guard status?.kind == .processingFailed || status?.kind == .deliveryFailed
                    || (failedTurn && status?.kind != .cancelled && status?.kind != .processingPaused) else { continue }
                inputs.append((item, status?.failureReason ?? item.timelineFailureDetail ?? ""))
                continue
            }
            let event: ConversationCoordinationEvent?
            switch item.type {
            case "agentMessage", "system", "error", "taskComplete", "warning":
                event = item.coordinationEvent
            default: continue
            }
            if let event {
                guard event.kind == "failure" else { continue }
            } else {
                // Failed turns may still contain a useful partial reply.
                guard item.type != "agentMessage", !item.timelineHasImages else { continue }
                let failed = ["failed", "error"].contains(item.status?.lowercased() ?? "")
                let failedTurn = ["failed", "error"].contains(item.timelineTurnStatus.lowercased())
                let backgroundFailure = item.type == "system" && item.timelineTurnID.hasPrefix("coordination:")
                    && item.id == item.timelineTurnID + ":failure" && failedTurn
                let turnFailure = item.id.hasPrefix("turn-failure:") || item.id.hasPrefix("provider-response-timeout:")
                guard item.type == "error" || backgroundFailure || turnFailure || failed
                    || (item.type != "warning" && item.status == nil && failedTurn) else { continue }
            }
            diagnosticIDs.insert(item.id)
            if let owner = item.timelineReplyToMessageID { explainedMessages.insert(owner) }
            if !item.timelineTurnID.isEmpty { explainedTurns.insert(item.timelineTurnID) }
            if event == nil, ["complete", "completed"].contains(item.timelineTurnStatus.lowercased()) { continue }
            diagnostics.append((item, event))
        }
        for (item, event) in diagnostics {
            var reason = item.text.trimmingCharacters(in: .whitespacesAndNewlines)
            var code = item.timelineDispatchBlockCode
            if reason.isEmpty {
                // A blank linked error must not hide the failed input's actual
                // processing error. Never use the user's message body here.
                let linked = inputs.first { input, _ in
                    if let owner = item.timelineReplyToMessageID { return owner == input.id }
                    return !item.timelineTurnID.isEmpty && input.timelineTurnID == item.timelineTurnID
                }
                reason = item.timelineFailureDetail ?? linked?.1 ?? ""
                code = code ?? linked?.0.timelineDispatchBlockCode
            }
            records.append(ConversationErrorRecord(id: item.id, text: reason, createdAt: item.createdAt, event: event,
                turnID: item.timelineTurnID, code: code, outcomeUnknown: item.status == "unknown"))
        }
        // A failed input is a fallback, not a second copy of its request error.
        for (input, reason) in inputs where !explainedMessages.contains(input.id)
            && !explainedTurns.contains(input.timelineTurnID) {
            records.append(ConversationErrorRecord(id: input.id, text: reason, createdAt: input.createdAt,
                turnID: input.timelineTurnID, code: input.timelineDispatchBlockCode))
        }
        if !checklists.isEmpty {
            records.removeAll { record in record.resolved(by: record.event.batchId.flatMap { checklists[$0] }) }
        }
        if !inputs.isEmpty {
            records.sort { ($0.createdAt ?? "") > ($1.createdAt ?? "") }
        }
    }

    public func matches(_ other: Self, excluding ids: Set<String>) -> Bool {
        diagnosticIDs.subtracting(ids) == other.diagnosticIDs.subtracting(ids)
            && records.filter { !ids.contains($0.id) } == other.records.filter { !ids.contains($0.id) }
    }

    public func hidesMessage(id: String) -> Bool { diagnosticIDs.contains(id) }

    public func isErrorOnly<Item>(_ entry: ConversationEntry<Item>) -> Bool {
        switch entry.kind {
        case .message(let item): return hidesMessage(id: item.id)
        case .process(_, let steps):
            if steps.isEmpty { return entry.processReplyState == .failed }
            return steps.allSatisfy { diagnosticIDs.contains($0.id) }
        }
    }
}
