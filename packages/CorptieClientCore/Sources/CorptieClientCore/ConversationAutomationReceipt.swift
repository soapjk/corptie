import Foundation

/// Snapshot of the schedule at creation or when this particular run began.
/// Literal fields come from the scheduler and must never be interpreted as Markdown.
public struct ConversationAutomationReceipt: Codable, Equatable, Sendable {
    public struct Plan: Codable, Equatable, Sendable {
        public struct Action: Codable, Equatable, Sendable {
            public let type: String
            public let title: String?
            public let text: String?
        }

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
        public let supplementalActions: [Action]?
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

    /// The timeline and clipboard share this projection. Diagnostic snapshots
    /// stay on the wire model and never enter the view or its layout cache.
    public struct Presentation: Equatable, Sendable {
        public let title: String
        public let status: String
        public let fields: [Field]
        public let error: String?
        public let messages: [Field]

        public var copyText: String {
            var lines = ["\(title) · \(status)"]
            lines += fields.map { "\($0.label)  \($0.value)" }
            if let error { lines.append(error) }
            for message in messages {
                lines.append(message.label)
                lines.append(message.value)
            }
            return lines.joined(separator: "\n")
        }
    }

    public func presentation(title: String, words: ConversationEventText,
                             conditionInterval: Double? = nil, processInterval: Double? = nil) -> Presentation {
        var messages = [Field]()
        let scheduled = nonBlank(plan.message)
        let triggered = nonBlank(execution?.triggerMessage)
        let scheduledLabel = words.text("计划消息", "Scheduled message")
        if let triggered {
            messages.append(Field(label: words.text("触发消息", "Trigger message"), value: triggered))
        }
        if let scheduled, scheduled != triggered {
            messages.append(Field(label: scheduledLabel, value: scheduled))
        }
        for action in plan.supplementalActions ?? [] {
            switch action.type {
            case "localNotification":
                let notification = words.text("通知", "Notification")
                if let body = nonBlank(action.text) {
                    let label = nonBlank(action.title).map { "\(notification) · \($0)" } ?? notification
                    messages.append(Field(label: label, value: body))
                } else if let title = nonBlank(action.title) {
                    messages.append(Field(label: notification, value: title))
                }
            case "queueSessionMessage":
                if let message = nonBlank(action.text) {
                    messages.append(Field(label: scheduledLabel, value: message))
                }
            default: break
            }
        }
        return Presentation(
            title: title == scheduled ? words.automationTitle : nonBlank(title) ?? words.automationTitle,
            status: statusLabel(words),
            fields: fields(words, conditionInterval: conditionInterval, processInterval: processInterval),
            error: nonBlank(execution?.errorMessage) ?? nonBlank(execution?.errorCode),
            messages: messages
        )
    }

    private func nonBlank(_ value: String?) -> String? {
        guard let value, value.contains(where: { !$0.isWhitespace }) else { return nil }
        return value
    }

    public func fields(_ words: ConversationEventText, conditionInterval: Double? = nil,
                       processInterval: Double? = nil) -> [Field] {
        var result = [Field]()
        func add(_ label: String, _ value: String?) {
            if let value = nonBlank(value) { result.append(Field(label: label, value: value)) }
        }
        let timeZone = plan.timezone.flatMap(TimeZone.init(identifier:))
        let format = Date.FormatStyle(date: .numeric, time: .standard,
                                     locale: Locale(identifier: words.languageCode),
                                     timeZone: timeZone ?? .gmt)
        func date(_ stamp: String?) -> String? {
            guard let stamp, timeZone != nil, let instant = ConversationTimestampText.date(from: stamp) else { return stamp }
            return instant.formatted(format)
        }
        let interval = plan.triggerType == "interval"
        let observed = ["condition", "process", "processExit"].contains(plan.triggerType ?? "")
        let schedule = words.executionPlan(
            trigger: plan.triggerType, runAt: interval ? nil : plan.runAt, nextRunAt: nil,
            interval: plan.intervalSeconds.map(Double.init), conditionInterval: conditionInterval,
            processInterval: processInterval, formatDate: date)
        add(words.text("执行计划", "Schedule"), schedule ?? (interval ? nil : date(plan.runAt)))
        if plan.supplementalActions?.contains(where: { $0.type == "activateSession" }) == true {
            add(words.text("操作", "Action"), words.text("激活会话", "Activate session"))
        }
        add(words.text("时区", "Time zone"), plan.timezone)
        add(words.text("创建时间", "Created at"), date(plan.createdAt))
        if interval { add(words.text("首次执行", "First run"), date(plan.runAt)) }
        if observed, plan.runAt != plan.createdAt {
            add(words.text("开始检查", "First check"), date(plan.runAt))
        }
        if let expiresAt = date(nonBlank(plan.expiresAt)) {
            add(words.text("过期时间", "Expires at"), expiresAt)
        } else {
            add(words.text("过期时间", "Expires at"), interval
                ? words.text("不过期，永久循环", "Never, repeats indefinitely") : words.text("不过期", "Never"))
        }
        let missed: String? = switch plan.misfire {
        case "skip": words.text("错过不补", "Skip missed runs")
        case "fireOnce", "coalesce_once": words.text("恢复后补一次", "Run once on recovery")
        case "catchUp": words.text("按计划补执行", "Catch up on missed runs")
        default: nil
        }
        let retries = plan.maxRetries.map { count in
            count == 0 ? words.text("不重试", "No retries")
                : words.text("最多重试 \(count) 次", count == 1 ? "1 retry" : "Up to \(count) retries")
        }
        let timeout = words.scheduleDuration(plan.timeoutSeconds.map(Double.init))
            .map { words.text("超时 \($0)", "\($0) timeout") }
        add(words.text("执行策略", "Policy"), [missed, retries, timeout].compactMap { $0 }.joined(separator: " · "))
        if let execution {
            if observed || execution.scheduledFor != plan.runAt {
                add(words.text("本次计划", "Scheduled for"), date(execution.scheduledFor))
            }
            add(words.text("排队时间", "Queued at"), date(execution.queuedAt))
            add(words.text("开始时间", "Started at"), date(execution.startedAt))
            add(words.text("结束时间", "Ended at"), date(execution.completedAt))
            add(words.text("尝试次数", "Attempts"), execution.attemptCount.map(String.init))
        }
        return result
    }
}
