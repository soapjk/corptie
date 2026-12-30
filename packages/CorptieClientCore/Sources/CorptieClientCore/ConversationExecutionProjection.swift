import Foundation

/// Provider-neutral, versioned checklist delivered with a timeline item.
public struct ConversationExecutionPlan: Codable, Sendable, Hashable {
    public var checklistSummary: String {
        if let current = steps.first(where: { $0.status == "inProgress" }) { return current.text }
        if let next = steps.first(where: { $0.status != "completed" }) {
            return (next.status == "blocked" ? "待补充：" : "待执行：") + next.text
        }
        return steps.isEmpty ? "暂无事项" : "清单已完成"
    }

    public struct Assignment: Codable, Sendable, Hashable {
        public let workerSessionId: String?
        public var logicalSessionId: String? = nil
        public let dispatchId: String?
        public let title: String?
        public let status: String?
        public let sessionId: String?
        public let reason: String?
        public var destinationSessionID: String? {
            let value = logicalSessionId ?? workerSessionId ?? sessionId
            return value?.isEmpty == false ? value : nil
        }
    }
    public struct Step: Codable, Sendable, Hashable, Identifiable {
        public let stepId: String
        public let ordinal: Int
        public let text: String
        public let status: String
        public let condition: String?
        public let reason: String?
        public let assignment: Assignment?
        public var dependsOnStepIds: [String]? = nil
        public var id: String { stepId }

        public var marker: String {
            switch status {
            case "completed": "✓"
            case "inProgress": "●"
            case "failed": "!"
            case "cancelled": "■"
            default: "○"
            }
        }
    }

    public var closed: Bool? = nil
    public var workerSessionId: String? = nil
    public var logicalSessionId: String? = nil
    /// Provider plans have neither owner field. A shadow's explicit logical
    /// owner takes precedence over a delegated worker association.
    public var isExecutionChecklist: Bool {
        // Preserve the presentation of offline v1 cards without deriving
        // any current owner or command route from the historical plan ID.
        logicalSessionId?.isEmpty == false || workerSessionId?.isEmpty == false || planId.hasPrefix("checklist:task:")
    }
    public func matchesChecklistOwner(logicalSessionID: String?, workerSessionID: String?) -> Bool {
        if let owner = logicalSessionId { return !owner.isEmpty && owner == logicalSessionID }
        return workerSessionId?.isEmpty == false && workerSessionId == workerSessionID
    }
    public var stopReason: String? = nil
    public var completedCount: Int? = nil
    public var executionAvailable: Bool? = nil
    public var continuation: ClientChecklistContinuation? = nil
    public let schemaVersion: Int
    public let planId: String
    public let revision: Int
    public let lifecycle: String
    public let explanation: String?
    public let steps: [Step]
    public let updatedAt: String

    public var progressLabel: String {
        guard !steps.isEmpty else { return "No plan steps" }
        return "Plan \(steps.filter { $0.status == "completed" }.count)/\(steps.count)"
    }

    /// Unknown means the latest update could not be confirmed. Its retained
    /// steps may be stale, so they must not drive a current progress bar.
    public var completionFraction: Double? {
        guard lifecycle != "unknown", !steps.isEmpty else { return nil }
        return Double(steps.filter { $0.status == "completed" }.count) / Double(steps.count)
    }
}

/// Provider-neutral, bounded input/result summary for one stable tool item.
public struct ConversationToolExecution: Codable, Sendable, Hashable {
    public let schemaVersion: Int
    public let toolId: String
    public let name: String
    public let status: String
    public let input: String?
    public let result: String?
    public var durationMs: Int? = nil
    public var exitCode: Int? = nil
    public var commandOutcome: String? = nil
    public var checklist: Checklist? = nil
    public var gateway: Bool? = nil

    public struct Checklist: Codable, Sendable, Hashable {
        public let action: String
        public var completedCount: Int?
        public var totalSteps: Int?
        public var errorCode: String?
        public var previousErrorCode: String?
        public var unchanged: Bool?
    }
}

/// Read-only file-change summary; actions remain separate Provider capabilities.
public struct ConversationChangeSet: Codable, Sendable, Hashable {
    public struct Change: Codable, Sendable, Hashable, Identifiable {
        public let path: String
        public let kind: String
        public let diffPreview: String?
        public let diffTruncated: Bool
        public var id: String { path }

        public var marker: String {
            switch kind {
            case "add": "+"
            case "delete": "−"
            default: "•"
            }
        }
    }

    public let schemaVersion: Int
    public let truncated: Bool
    public let changes: [Change]
}

/// Provider-neutral questions and their accepted answers, shown in the
/// original conversation card just like other user-visible conversation data.
public struct ConversationUserInput: Codable, Sendable, Hashable {
    public struct Option: Codable, Sendable, Hashable {
        public let label: String
        public let description: String
    }

    public struct Question: Codable, Sendable, Hashable, Identifiable {
        public let id: String
        public let header: String
        public let question: String
        public let isOther: Bool
        public let isSecret: Bool
        public let options: [Option]?
        public let selectionMode: String?
        public let required: Bool?
    }

    public let schemaVersion: Int
    public let isBlocking: Bool
    public let questions: [Question]
    public let kind: String?
    public let responseMode: String?
    public let canCancel: Bool?
    public let url: String?
    public let selectedOptions: [String: [String]]?
    public let submittedAnswers: [String: [String]]?

    public func answers(selected: [String: Set<String>], typed: [String: String]) -> [String: [String]]? {
        var result: [String: [String]] = [:]
        for question in questions {
            let entered = (typed[question.id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            var values = question.options?.compactMap { selected[question.id, default: []].contains($0.label) ? $0.label : nil } ?? []
            if !entered.isEmpty && (question.options == nil || question.isOther) {
                if question.selectionMode == "single" { values = [] }
                values.append(entered)
            }
            guard (question.required == false || !values.isEmpty), values.count <= 12,
                  question.selectionMode != "single" || values.count <= 1,
                  values.allSatisfy({ $0.count <= 4_000 }) else { return nil }
            result[question.id] = values
        }
        return result
    }
}

public protocol ConversationExecutionItem: ConversationTimelineItem {
    var coordinationEvent: ConversationCoordinationEvent? { get }
    var timelineReplyToMessageID: String? { get }
    var subagentActivity: ConversationSubagentActivity? { get }
    var executionTitle: String { get }
    var status: String? { get }
    var executionPlan: ConversationExecutionPlan? { get }
    var toolExecution: ConversationToolExecution? { get }
    var durationMs: Int? { get }
    var changeSet: ConversationChangeSet? { get }
}

public extension ConversationExecutionItem {
    var coordinationEvent: ConversationCoordinationEvent? { nil }
    var timelineReplyToMessageID: String? { nil }
    var subagentActivity: ConversationSubagentActivity? { nil }
    var executionPlan: ConversationExecutionPlan? { nil }
    var toolExecution: ConversationToolExecution? { nil }
    var durationMs: Int? { nil }
    var changeSet: ConversationChangeSet? { nil }
}

public struct ConversationExecutionStep: Identifiable, Hashable, Sendable {
    public enum Kind: Hashable, Sendable {
        case context
        case action
        case result

        public var label: String {
            switch self {
            case .context: "Execution Context"
            case .action: "Execution Action"
            case .result: "Execution Result"
            }
        }
    }

    public enum State: Hashable, Sendable {
        case running
        case completed
        case failed
        case cancelled
        case unknown

        public var marker: String {
            switch self {
            case .running: "●"
            case .completed: "✓"
            case .failed: "!"
            case .cancelled: "■"
            case .unknown: "?"
            }
        }
    }

    public let id: String
    public let sourceType: String
    public let isCommentary: Bool
    public let kind: Kind
    public let state: State
    public let title: String
    public let detail: String?
    public let plan: ConversationExecutionPlan?
    public let tool: ConversationToolExecution?
    public let durationMs: Int?
    public var subagent: ConversationSubagentSummary? = nil
    public let changeSet: ConversationChangeSet?
    public init(id: String, kind: Kind, state: State, title: String, detail: String?,
                plan: ConversationExecutionPlan? = nil, tool: ConversationToolExecution? = nil,
                changeSet: ConversationChangeSet? = nil, sourceType: String = "", isCommentary: Bool = false,
                durationMs: Int? = nil) {
        self.isCommentary = isCommentary
        self.durationMs = tool?.durationMs ?? durationMs
        self.sourceType = sourceType
        self.id = id; self.kind = kind; self.state = state; self.title = title
        self.detail = detail; self.plan = plan; self.tool = tool; self.changeSet = changeSet
    }
}

public enum ConversationExecutionProjection {
    public static func subagentCount<Item: ConversationExecutionItem>(for items: [Item]) -> Int {
        Set(items.compactMap { $0.subagentActivity?.schemaVersion == 1 ? $0.subagentActivity?.childId : nil }.filter { !$0.isEmpty }).count
    }
    public static func displayedCount<Item: ConversationExecutionItem>(for items: [Item]) -> Int {
        var children: Set<String> = []; var count = 0
        for item in items {
            if let child = item.subagentActivity, child.schemaVersion == 1, !child.childId.isEmpty {
                if children.insert(child.childId).inserted { count += 1 }
            } else { count += 1 }
        }
        return count
    }
    public static let detailCharacterLimit = 180
    public static let detailLineLimit = 2

    public static func steps<Item: ConversationExecutionItem>(for items: [Item], isReplyTail: Bool = true) -> [ConversationExecutionStep] {
        let runningTurn = items.last.map { isRunningTurnStatus($0.timelineTurnStatus) } ?? false
        var result: [ConversationExecutionStep] = []
        var grouped: [String: [ConversationSubagentActivity]] = [:]
        var seen: Set<String> = []
        for item in items {
            if let activity = item.subagentActivity, activity.schemaVersion == 1,
               !activity.childId.isEmpty, seen.insert(activity.activityId).inserted {
                grouped[activity.childId, default: []].append(activity)
            }
        }
        var emitted: Set<String> = []
        for (index, item) in items.enumerated() {
            if let activity = item.subagentActivity, let activities = grouped[activity.childId],
               let latest = activities.last {
                guard emitted.insert(activity.childId).inserted else { continue }
                let summary = ConversationSubagentSummary(childId: activity.childId, name: latest.name, activities: activities)
                let childState: ConversationExecutionStep.State = latest.status == "completed" ? .completed
                    : latest.status == "failed" ? .failed : latest.status == "cancelled" ? .cancelled
                    : latest.status == "running" && runningTurn ? .running : .unknown
                var step = ConversationExecutionStep(id: "subagent:" + activity.childId, kind: .action, state: childState, title: summary.name, detail: nil)
                step.subagent = summary
                result.append(step)
                continue
            }
            let commentary = ConversationPresentationKind.isCommentary(type: item.type, presentationRole: item.presentationRole)
            let sourceTitle = item.executionTitle.trimmingCharacters(in: .whitespacesAndNewlines)
            result.append(ConversationExecutionStep(
                id: item.id,
                kind: kind(item.type),
                state: state(item, isLatest: isReplyTail && index == items.indices.last, runningTurn: runningTurn),
                title: title(for: item),
                detail: item.executionPlan?.schemaVersion == 1 || item.toolExecution?.schemaVersion == 1
                    ? nil : (commentary
                        ? item.text : detailPreview(item.text, excludingTitle: sourceTitle)),
                plan: item.executionPlan?.schemaVersion == 1 ? item.executionPlan : nil,
                tool: item.toolExecution?.schemaVersion == 1 ? item.toolExecution : nil,
                changeSet: item.changeSet?.schemaVersion == 1 ? item.changeSet : nil, sourceType: item.type, isCommentary: commentary,
                durationMs: item.durationMs
            ))
        }
        return result
    }

    public static func title<Item: ConversationExecutionItem>(for item: Item) -> String {
        if item.type == "executionPlan", let plan = item.executionPlan, plan.schemaVersion == 1 {
            if plan.lifecycle == "unknown" { return "Plan update unavailable" }
            return plan.progressLabel
        }
        if item.type == "contextCompaction" {
            return "Context compacted"
        }
        if item.type == "sleep" {
            return "Waited"
        }
        if item.type == "imageView" {
            return "Viewed image"
        }
        let title = item.executionTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        return title.isEmpty ? typeTitle(item.type) : title
    }

    public static func plainText(for steps: [ConversationExecutionStep]) -> String {
        steps.map { step in
            ["\(step.state.marker) [\(step.kind.label)] \(step.title)", step.detail, step.subagent?.text(languageCode: "en"),
             step.tool.map { tool in
                 [tool.input.map { "Input: \($0)" }, tool.result.map { "Result: \($0)" }]
                     .compactMap { $0 }.joined(separator: "\n")
             },
             step.changeSet.map { changeSet in
                 changeSet.changes.map { "\($0.marker) \($0.path)" }.joined(separator: "\n")
             },
             step.plan.map { plan in
                 ([plan.explanation].compactMap { $0 }
                     + plan.steps.map { "\($0.marker) \($0.text)" }).joined(separator: "\n")
             }]
                .compactMap { $0 }
                .joined(separator: "\n")
        }
        .joined(separator: "\n\n")
    }

    private static func kind(_ type: String) -> ConversationExecutionStep.Kind {
        switch type {
        case "reasoning", "plan", "executionPlan", "agentMessage", "contextCompaction": .context
        case "warning": .result
        default: .action
        }
    }

    private static func state<Item: ConversationExecutionItem>(
        _ item: Item,
        isLatest: Bool,
        runningTurn: Bool
    ) -> ConversationExecutionStep.State {
        let toolStatus = item.toolExecution.flatMap { $0.schemaVersion == 1 ? $0.status : nil }
        // A gateway can finish transport successfully while reporting a business error.
        if item.toolExecution?.schemaVersion == 1, item.toolExecution?.checklist?.errorCode != nil { return .failed }
        let status = normalized(item.status ?? toolStatus ?? "")
        switch status {
        case "completed", "complete", "success", "succeeded": return .completed
        case "failed", "error": return .failed
        case "cancelled", "canceled", "interrupted": return .cancelled
        case "unknown", "uncertain": return .unknown
        case "running", "inprogress", "in_progress", "started":
            switch normalized(item.timelineTurnStatus) {
            case "failed", "error": return .failed
            case "cancelled", "canceled", "interrupted": return .cancelled
            // Providers can keep reasoning open until the reply ends. A later step
            // supersedes that analysis, but can overlap an earlier tool.
            case _ where item.type == "reasoning": return isLatest && runningTurn ? .running : .completed
            // Completion of the turn alone does not prove an unfinished tool succeeded.
            case "completed", "complete": return .unknown
            default: return .running
            }
        default: break
        }
        if item.type == "warning" { return .failed }
        return isLatest && runningTurn ? .running : .completed
    }

    private static func detailPreview(_ text: String, excludingTitle title: String) -> String? {
        let boundedText = text.prefix(detailCharacterLimit * 2)
        let candidates = boundedText.split(
            separator: "\n",
            maxSplits: detailLineLimit + 1,
            omittingEmptySubsequences: true
        )
        var lines: [String] = []
        lines.reserveCapacity(detailLineLimit + 1)
        for candidate in candidates {
            let line = candidate.trimmingCharacters(in: .whitespacesAndNewlines)
            if !line.isEmpty { lines.append(line) }
        }
        if let first = lines.first,
           !title.isEmpty,
           first == title || first.hasPrefix(title + ":") {
            lines.removeFirst()
        }
        guard !lines.isEmpty else { return nil }
        var preview = lines.prefix(detailLineLimit).joined(separator: " · ")
        if preview.count > detailCharacterLimit {
            preview = String(preview.prefix(detailCharacterLimit - 1)) + "…"
        } else if lines.count > detailLineLimit || boundedText.endIndex != text.endIndex {
            preview += "…"
        }
        return preview
    }

    private static func typeTitle(_ type: String) -> String {
        switch type {
        case "commandExecution": "Ran command"
        case "fileChange": "Changed files"
        case "webSearch": "Searched the web"
        case "mcpToolCall", "dynamicToolCall": "Used tool"
        case "collabAgentToolCall", "collabToolCall": "Collaborated with agent"
        case "functionCallOutput": "Received tool result"
        case "enteredReviewMode": "Entered review mode"
        case "exitedReviewMode": "Exited review mode"
        case "reasoning": "Reasoned"
        case "plan", "executionPlan": "Updated plan"
        case "warning": "Warning"
        case "agentMessage": "Progress update"
        case "contextCompaction": "Context compacted"
        default: "Execution step"
        }
    }

    private static func normalized(_ value: String) -> String {
        value.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    private static func isRunningTurnStatus(_ value: String) -> Bool {
        switch normalized(value) {
        case "completed", "complete", "failed", "error", "cancelled", "canceled", "interrupted": false
        default: true
        }
    }
}
