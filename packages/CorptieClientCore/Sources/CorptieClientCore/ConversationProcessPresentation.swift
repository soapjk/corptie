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
            case .completed: "checkmark.circle.fill"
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

    public func summary(languageCode: String) -> String {
        let chinese = languageCode.lowercased().hasPrefix("zh")
        let childLabel = subagentCount > 0 ? (chinese ? " · \(subagentCount) 个子 agent" : " · \(subagentCount) subagents") : ""
        let stepCount = max(0, count - subagentCount)
        let steps = (chinese ? "\(stepCount) 步" : "\(stepCount) \(stepCount == 1 ? "step" : "steps")") + childLabel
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
        case .confirmingDelivery: return chinese ? "正在确认投递结果" : "Confirming delivery"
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
