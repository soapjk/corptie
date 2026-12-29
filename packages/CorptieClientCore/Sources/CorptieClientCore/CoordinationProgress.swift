import Foundation

/// Request preparation can precede the first actual Provider turn.
public struct ClientCoordinationHistory: Decodable, Sendable, Equatable {
    public let shadowRole: String?
    public let requestStatus: String?
    public let turns: [ClientCoordinationTurn]
}

/// A read-only record of coordination, independent of chat items and their cursors.
public struct ClientCoordinationTurn: Decodable, Sendable, Equatable, Identifiable {
    public let turnId: String
    public let bindingId: String
    public let status: String
    public let startedAt: String?
    public let endedAt: String?
    public let failureCode: String?
    public let reason: String?

    public var id: [String] { [bindingId, turnId] }
    public var retired: Bool { status == "failed" && failureCode == "CHECKLIST_CONTINUATION_RETIRED" }
}

public struct MessageHandler: Codable, Hashable, Sendable, Identifiable {
    public let id: String
    public let title: String
    public let sessionId: String?
    public let state: String
    public let phase: String?
    public let reason: String?
    public let decisionMessageId: String?
    public let decisionJobId: String?

    public var statusTitle: String {
        if id == "shadow" {
            switch state {
            case "running": return "协调中"
            case "waiting": return "等待关联请求"
            case "failed": return "协调失败"
            default: return "准备协调"
            }
        }
        if state == "accepted" || state == "preparing" { return "准备中" }
        return ChildOutlineActivity(phase: phase ?? "execution", state: state, reason: reason ?? "").title
    }
}

/// Provider-neutral presentation facts. A completed model turn is never acceptance.
public struct ClientCoordinationProgress: Codable, Equatable, Sendable {
    public var reclamationRequested: Bool? = nil
    public let version: Int
    public let batchId: String
    public let parentSessionId: String
    public let revision: Int
    public let updatedAt: String
    public let counts: [String: Int]
    public let total: Int
    public let items: [ClientCoordinationProgressItem]
    public let hasMore: Bool
    public let focus: String
    public let decision: String
    public var replyItemId: String? = nil
    public var groupId: String? = nil
    public var planId: String? = nil
    public var overallState: String? = nil
    public var nextAction: String? = nil
    public var finalized: Bool? = nil
    public var pendingDecisionIds: [String]? = nil
    public var reportMessageId: String? = nil
    public var summary: String? = nil
}

public struct ClientCoordinationProgressItem: Codable, Equatable, Identifiable, Sendable {
    public var logicalSessionId: String? = nil
    public var id: String { assignmentId }
    public var reclamationRequested: Bool? = nil
    public let assignmentId: String
    public let workerSessionId: String?
    public let sessionId: String?
    public let title: String
    public let state: String
    public var phase: String? = nil
    public var previousExecutionStatus: String? = nil
    public let summary: String
    public let reason: String
    public let reportMessageId: String?
    public let updatedAt: String
    public var deliverables: [ClientChildDelivery.Artifact]? = nil
}

public struct ClientCoordinationProgressPage: Decodable, Sendable {
    public let items: [ClientCoordinationProgressItem]
    public let nextOffset: Int?
}

public struct ClientCoordinationProgressReport: Decodable, Sendable {
    public let text: String
    public let nextOffset: Int?
}

extension ClientCoordinationProgress {
    public var waitingForInputCount: Int {
        counts["waiting_input", default: 0]
    }

    public static let activeStates: Set<String> = [
        "preparing", "queued", "running", "reviewing", "continuation_queued", "waiting_dependency", "waiting_input"
    ]

    public var activeCount: Int {
        Self.activeStates.reduce(0) { $0 + counts[$1, default: 0] }
    }

    /// Use the resident conversation, including rows outside the visible window.
    /// A revision replaces its own batch, never an independent delegation.
    public static func activeBatches<S: Sequence>(_ values: S, owner: String?) -> [Self] where S.Element == Self {
        guard let owner else { return [] }
        var batches: [String: Self] = [:]
        for progress in values where progress.parentSessionId == owner {
            if let previous = batches[progress.batchId], previous.revision >= progress.revision { continue }
            batches[progress.batchId] = progress
        }
        return batches.values.filter {
            $0.finalized != true && $0.overallState != "cancelled" && $0.activeCount > 0
        }.sorted {
            if ($0.waitingForInputCount > 0) != ($1.waitingForInputCount > 0) { return $0.waitingForInputCount > 0 }
            if $0.updatedAt != $1.updatedAt { return $0.updatedAt > $1.updatedAt }
            return $0.batchId < $1.batchId
        }
    }
}

extension ClientCoordinationProgressItem {
    public var requiresAttention: Bool { state == "waiting_input" }
    public var hasBlockerDetails: Bool { ["blocked", "needs_attention", "waiting_input", "paused", "waiting_dependency"].contains(state) }

    public var statusTitle: String {
        if reclamationRequested == true {
            switch state {
            case "delivered": return "已回收"
            case "queued", "preparing": return "已受理，等待接手"
            case "running" where phase == "reclamation": return "回收中"
            case "running": return "正在核对交付"
            case "needs_review" where phase == "shadow": return "等待交付记录"
            default: break
            }
        }
        if phase == "verification" {
            switch state {
            case "idle": return "最近验证通过"
            case "blocked": return "验证受阻"
            case "running": return "验证中"
            case "queued": return "验证待启动"
            default: break
            }
        }
        if state == "blocked" {
            switch phase {
            case "preparation": return "准备受阻"
            case "dispatch": return "派发受阻"
            case "shadow": return "后续派发受阻"
            case "delivery": return "交付受阻"
            case "reclamation": return "回收受阻"
            default: break
            }
        }
        if phase == "shadow", state == "queued" { return "排队中" }
        if state == "needs_review", phase == "delivery" { return "交付中" }
        if state == "needs_review", phase == "reclamation" { return "回收中" }
        if state == "idle", reportMessageId != nil { return "已回报" }
        return switch state {
        case "preparing": "准备中"
        case "queued": "排队中"
        case "running": "执行中"
        case "waiting_input": "等待补充"
        case "waiting_dependency": "等待关联事项"
        case "continuation_queued": "续作已排队"
        case "paused": "已暂停"
        case "needs_attention": "待核验"
        case "blocked": "受阻"
        case "reviewing": "审核中"
        case "idle", "needs_review": "空闲"
        case "delivered": "已交付"
        case "accepted": "已验收"
        case "cancelled": "已取消"
        default: "状态待确认"
        }
    }
    public var statusSymbol: String {
        if state == "idle", reportMessageId != nil { return "doc.text" }
        return switch state {
        case "running": "play.circle"
        case "paused": "pause.circle"
        case "needs_attention": "clock"
        case "waiting_input": "questionmark.circle"
        case "blocked": "exclamationmark.circle"
        case "idle", "needs_review": "circle"
        case "delivered", "accepted": "checkmark.circle"
        case "cancelled": "xmark.circle"
        default: "clock"
        }
    }
    public var previousExecutionTitle: String? {
        guard phase == "shadow" else { return nil }
        switch previousExecutionStatus {
        case "completed": return "上一轮执行已结束，后续指令尚未送达。"
        case "failed": return "上一轮执行失败，正在处理后续指令。"
        case "cancelled": return "上一轮执行已取消，正在处理后续指令。"
        default: return nil
        }
    }
    public var previewSummary: String {
        let summary = summary.trimmingCharacters(in: .whitespacesAndNewlines)
        let reason = reason.trimmingCharacters(in: .whitespacesAndNewlines)
        return hasBlockerDetails && !reason.isEmpty ? reason : summary
    }
}

/// Presentation metadata, never inferred from model-authored prose.
public struct ConversationCoordinationEvent: Codable, Equatable, Sendable {
    public let kind: String
    public let batchId: String?
    public var requestId: String? = nil
    public var sessionId: String? = nil
    public var phase: String? = nil
    public var errorCode: String? = nil
    public var retryable: Bool? = nil
    public var instructionId: String? = nil
    public var reportId: String? = nil
    public var planId: String? = nil

    /// An unbound diagnostic has no request, owner or retry capability.
    init() { kind = "failure"; batchId = nil }

    public init?(rawMetadataJSON: String?) {
        var encoded = rawMetadataJSON
        var legacy: [String: Any]?
        // Historical product events wrapped the complete item around its raw
        // metadata. Follow only this explicit envelope, never message prose.
        while let data = encoded?.data(using: .utf8),
              let raw = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            if let event = raw["coordinationEvent"] as? [String: Any] {
                guard let value = event["kind"] as? String,
                      ["summary", "delivery", "receipt", "failure", "decision", "verification_budget", "child_result"].contains(value) else { return nil }
                kind = value; batchId = event["batchId"] as? String
                reportId = event["reportId"] as? String
                planId = event["planId"] as? String
                requestId = event["requestId"] as? String; sessionId = event["sessionId"] as? String
                phase = event["phase"] as? String; errorCode = event["errorCode"] as? String
                retryable = event["retryable"] as? Bool; instructionId = event["instructionId"] as? String; return
            }
            if raw["executionMode"] as? String == "shadow_report" { kind = "summary" }
            else if raw["progressBatchId"] is String {
                if legacy == nil { legacy = raw }
                encoded = raw["rawMetadataJSON"] as? String
                continue
            }
            else { encoded = raw["rawMetadataJSON"] as? String; continue }
            batchId = raw["progressBatchId"] as? String
            return
        }
        if let legacy {
            kind = "delivery"; batchId = legacy["progressBatchId"] as? String
            return
        }
        return nil
    }
}
