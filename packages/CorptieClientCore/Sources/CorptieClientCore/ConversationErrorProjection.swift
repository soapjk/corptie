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

    public init(localMessage: String) {
        self.init(id: UUID().uuidString, text: localMessage,
                  createdAt: Date.now.formatted(Date.ISO8601FormatStyle(includingFractionalSeconds: true)))
    }

    init(id: String, text: String, createdAt: String?, event: ConversationCoordinationEvent? = nil) {
        self.id = id
        self.text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        self.createdAt = createdAt
        self.event = event ?? ConversationCoordinationEvent()
        // The same message can fail again. Persist only a fingerprint of this
        // occurrence, never the diagnostic or the original user message.
        dismissalID = Self.fingerprint([id, createdAt ?? "", self.text, event?.errorCode ?? ""])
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
            records.append(ConversationErrorRecord(id: item.id, text: item.text, createdAt: item.createdAt, event: event))
        }
        // A failed input is a fallback, not a second copy of its request error.
        for (input, reason) in inputs where !explainedMessages.contains(input.id)
            && !explainedTurns.contains(input.timelineTurnID) {
            records.append(ConversationErrorRecord(id: input.id, text: reason, createdAt: input.createdAt))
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
