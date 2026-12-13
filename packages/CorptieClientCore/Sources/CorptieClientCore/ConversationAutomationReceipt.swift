import Foundation

/// Snapshot of the schedule at creation or when this particular run began.
/// Literal fields come from the scheduler and must never be interpreted as Markdown.
public struct ConversationAutomationReceipt: Codable, Equatable, Sendable {
    public struct Plan: Codable, Equatable, Sendable {
        public let createdAt: String?
        public let timezone: String?
        public let triggerType: String?
        public let runAt: String?
        public let intervalSeconds: Int?
        public let expiresAt: String?
        public let misfire: String?
        public let maxRetries: Int?
        public let timeoutSeconds: Int?
        public let message: String?
        public let original: String
    }

    public struct Execution: Codable, Equatable, Sendable {
        public let status: String
        public let triggerMessage: String?
        public let scheduledFor: String?
        public let queuedAt: String?
        public let startedAt: String?
        public let completedAt: String?
        public let attemptCount: Int?
        public let errorCode: String?
        public let errorMessage: String?
        public let original: String
    }

    public let schemaVersion: Int
    public let revision: String
    public let plan: Plan
    public let execution: Execution?

    public func statusLabel(_ words: ConversationEventText) -> String {
        guard let execution else { return words.eventLabel("ScheduledSessionTaskCreated") }
        switch execution.status {
        case "completed": return words.text("调度已完成", "Scheduler completed")
        case "expired": return words.text("计划已过期", "Schedule expired")
        case "missed": return words.text("已错过执行时间", "Missed run")
        default: return words.runStatus(execution.status)
        }
    }

    public struct Field: Equatable, Sendable {
        public let label: String
        public let value: String
    }

    public func fields(_ words: ConversationEventText) -> [Field] {
        var result = [Field]()
        func add(_ label: String, _ value: String?) {
            if let value { result.append(Field(label: label, value: value)) }
        }
        let timeZone = plan.timezone.flatMap(TimeZone.init(identifier:))
        let format = Date.FormatStyle(date: .numeric, time: .standard,
                                     locale: Locale(identifier: words.languageCode),
                                     timeZone: timeZone ?? .gmt)
        func date(_ stamp: String?) -> String? {
            guard let stamp, timeZone != nil, let instant = ConversationTimestampText.date(from: stamp) else { return stamp }
            return instant.formatted(format)
        }
        add(words.text("时区", "Time zone"), plan.timezone)
        add(words.text("创建时间", "Created at"), date(plan.createdAt))
        let interval = plan.triggerType == "interval"
        add(words.text("执行计划", "Schedule"), words.executionPlan(
            trigger: plan.triggerType, runAt: interval ? nil : plan.runAt, nextRunAt: nil,
            interval: plan.intervalSeconds.map(Double.init), conditionInterval: nil,
            processInterval: nil, formatDate: date) ?? date(plan.runAt))
        if interval { add(words.text("首次执行时间", "First run"), date(plan.runAt)) }
        if let expiresAt = date(plan.expiresAt) {
            add(words.text("过期时间", "Expires at"), expiresAt)
        } else {
            add(words.text("过期时间", "Expires at"), plan.triggerType == "interval"
                ? words.text("不过期，永久循环", "Never, repeats indefinitely") : words.text("不过期", "Never"))
        }
        if let misfire = plan.misfire {
            let value = switch misfire {
            case "skip": words.text("跳过", "Skip")
            case "fireOnce", "coalesce_once": words.text("恢复后补执行一次", "Run once on recovery")
            case "catchUp": words.text("按计划补执行", "Catch up")
            default: misfire
            }
            add(words.text("错过执行时", "Missed runs"), value)
        }
        add(words.text("最多重试次数", "Maximum retries"), plan.maxRetries.map(String.init))
        add(words.text("超时时间", "Timeout"), plan.timeoutSeconds.map { words.text("\($0) 秒", "\($0) s") })
        if let execution {
            add(words.text("本次计划时间", "Scheduled for"), date(execution.scheduledFor))
            add(words.text("排队时间", "Queued at"), date(execution.queuedAt))
            add(words.text("开始时间", "Started at"), date(execution.startedAt))
            add(words.text("结束时间", "Ended at"), date(execution.completedAt))
            add(words.text("尝试次数", "Attempts"), execution.attemptCount.map(String.init))
        }
        return result
    }
}
