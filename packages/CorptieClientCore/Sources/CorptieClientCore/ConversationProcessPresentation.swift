import Foundation

public enum ConversationProcessState: Hashable, Sendable {
        case sending, waiting, confirmingDelivery
        case running
        case completed
        case failed
        case cancelled

    public var symbolName: String {
            switch self {
            case .sending, .waiting, .confirmingDelivery: "clock"
            case .running: "ellipsis.circle"
            case .completed: "clock"
            case .failed: "exclamationmark.circle.fill"
            case .cancelled: "stop.circle.fill"
            }
        }

}

public struct ConversationProcessPresentation: Sendable {
    public let state: ConversationProcessState
    public let subagentCount: Int
    public let count: Int
    public let duration: String?
    public let currentStepTitle: String?
    public init(state: ConversationProcessState, count: Int, duration: String? = nil, currentStepTitle: String? = nil, subagentCount: Int = 0) {
        self.subagentCount = subagentCount
        self.state = state; self.count = count; self.duration = duration; self.currentStepTitle = currentStepTitle
    }
    public var summary: String { summary(languageCode: "en") }

    private func stepLabel(chinese: Bool) -> String {
        let stepCount = max(0, count - subagentCount)
        let steps = chinese ? "\(stepCount) 步" : "\(stepCount) \(stepCount == 1 ? "step" : "steps")"
        guard subagentCount > 0 else { return steps }
        let childLabel = chinese ? "\(subagentCount) 个子 agent" : "\(subagentCount) \(subagentCount == 1 ? "subagent" : "subagents")"
        return stepCount > 0 ? steps + " · " + childLabel : childLabel
    }

    /// The elapsed label is the only running text updated by the clock.
    public static func elapsedLabel(_ duration: String, languageCode: String) -> String {
        guard languageCode.hasPrefix("zh") else { return duration }
        return duration.replacingOccurrences(of: "h", with: " 小时")
            .replacingOccurrences(of: "m", with: " 分")
            .replacingOccurrences(of: "s", with: " 秒")
    }

    private static func callCountLabel(_ phases: [ExecutionPhase], chinese: Bool) -> String? {
        let calls = phases.reduce(0) { $0 + $1.calls }
        guard calls > 0 else { return nil }
        return chinese ? "\(calls) 次调用" : "\(calls) \(calls == 1 ? "call" : "calls")"
    }

    /// A completed disclosure has a separate title. Omit zero trailing units
    /// here while leaving the live clock and its update cadence untouched.
    public func completionMetrics(phases: [ExecutionPhase], languageCode: String) -> String {
        let zh = languageCode.hasPrefix("zh")
        var time = duration ?? ""
        if time.hasSuffix(" 0s") { time.removeLast(3) }
        if time.hasSuffix(" 0m") { time.removeLast(3) }
        let elapsed = Self.elapsedLabel(time, languageCode: languageCode) + (zh && time.hasSuffix("m") ? "钟" : "")
        return [elapsed.isEmpty ? nil : elapsed, Self.callCountLabel(phases, chinese: zh)]
            .compactMap { $0 }.joined(separator: " · ")
    }

    public func historyLabel(phases: [ExecutionPhase], languageCode: String) -> String? {
        let zh = languageCode.hasPrefix("zh")
        switch state {
        case .running:
            guard count > 0 else { return nil }
            if phases.count == 1, let phase = phases.first, phase.category == .command {
                let n = phase.range.count
                let commands = zh ? "\(n) 条命令" : "\(n) \(n == 1 ? "command" : "commands")"
                return phase.current == nil && phase.failures == 0
                    ? (zh ? "已运行 " : "Ran ") + commands : commands
            }
            return (zh ? "执行过程 · " : "Activity · ") + stepLabel(chinese: zh)
        case .completed, .failed, .cancelled:
            let suffix = Self.callCountLabel(phases, chinese: zh).map { " · " + $0 } ?? ""
            if state != .completed {
                guard count > 0 else { return summary(languageCode: languageCode) }
                let status = state == .failed ? (zh ? "处理失败" : "Execution failed") : (zh ? "已停止处理" : "Execution stopped")
                let elapsed = duration.flatMap { $0.isEmpty ? nil : " · " + Self.elapsedLabel($0, languageCode: languageCode) }
                return status + (elapsed ?? "") + suffix
            }
            if let duration, !duration.isEmpty {
                let elapsed = Self.elapsedLabel(duration, languageCode: languageCode)
                return (zh ? "已完成 · " : "Worked for ") + elapsed + suffix
            }
            return (zh ? "已完成" : "Completed") + suffix
        default:
            return summary(languageCode: languageCode)
        }
    }

    public func activityLabel(phases: [ExecutionPhase], languageCode: String) -> String {
        let zh = languageCode.hasPrefix("zh")
        if let phase = phases.last, phase.current != nil {
            switch phase.category {
            case .command: return zh ? "正在运行命令" : "Running a command"
            case .think: return zh ? "正在分析" : "Thinking"
            case .read: return zh ? "正在查找与读取" : "Searching and reading"
            case .edit: return zh ? "正在修改文件" : "Editing files"
            case .verify: return zh ? "正在验证" : "Running checks"
            default: break
            }
        }
        if let currentStepTitle, !currentStepTitle.isEmpty { return currentStepTitle }
        return zh ? "处理中" : "Working"
    }

    public func summary(languageCode: String) -> String {
        let chinese = languageCode.lowercased().hasPrefix("zh")
        let steps = stepLabel(chinese: chinese)
        let normalizedDuration = duration?
            .replacingOccurrences(of: "·", with: "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let displayedDuration = normalizedDuration.map { value in
            chinese ? value.replacingOccurrences(of: "h", with: "小时")
                .replacingOccurrences(of: "m", with: "分钟")
                .replacingOccurrences(of: "s", with: "秒") : value
        }
        switch state {
        case .sending: return chinese ? "正在发送" : "Sending"
        case .confirmingDelivery: return chinese ? "等待投递回执" : "Awaiting delivery receipt"
        case .waiting: return chinese ? "等待执行" : "Waiting to run"
        case .running:
            if count <= 0 { return chinese ? "处理中" : "Working" }
            let currentStep = currentStepTitle.map { " · \($0)" } ?? ""
            if let displayedDuration, !displayedDuration.isEmpty {
                return chinese ? "处理中 \(displayedDuration)\(currentStep) · \(steps)"
                    : "Working for \(displayedDuration)\(currentStep) · \(steps)"
            }
            return chinese ? "处理中\(currentStep)… · \(steps)" : "Working\(currentStep)… · \(steps)"
        case .completed:
            if let displayedDuration, !displayedDuration.isEmpty {
                return chinese ? "已完成 \(displayedDuration) · \(steps)" : "Completed in \(displayedDuration) · \(steps)"
            }
            return chinese ? "已完成 · \(steps)" : "Completed · \(steps)"
        case .failed:
            if count == 0 { return chinese ? "出现错误" : "An error occurred" }
            if let displayedDuration, !displayedDuration.isEmpty {
                return chinese ? "处理失败，耗时 \(displayedDuration) · \(steps)"
                    : "Execution failed after \(displayedDuration) · \(steps)"
            }
            return chinese ? "处理失败 · \(steps)" : "Execution failed · \(steps)"
        case .cancelled:
            if count == 0 { return chinese ? "已停止处理" : "Execution stopped" }
            if let displayedDuration, !displayedDuration.isEmpty {
                return chinese ? "已停止处理，耗时 \(displayedDuration) · \(steps)"
                    : "Execution stopped after \(displayedDuration) · \(steps)"
            }
            return chinese ? "已停止处理 · \(steps)" : "Execution stopped · \(steps)"
        }
    }
public static func state<Item: ConversationTimelineItem>(for items: [Item]) -> ConversationProcessState {
    if let first = items.first, first.processEndedAt != nil {
        guard let status = items.lazy
            .map({ $0.timelineTurnStatus.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() })
            .last(where: { !$0.isEmpty }) else {
            return .completed
        }
        if status == "failed" || status == "error" { return .failed }
        if status == "cancelled" || status == "canceled" || status == "interrupted" { return .cancelled }
        return .completed
    }

    guard let status = items.lazy
        .map({ $0.timelineTurnStatus.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() })
        .last(where: { !$0.isEmpty }) else {
        return .completed
    }

    switch status {
    case "failed", "error":
        return .failed
    case "cancelled", "canceled", "interrupted":
        return .cancelled
    case "completed", "complete":
        return .completed
    default:
        return .running
    }
}
}
