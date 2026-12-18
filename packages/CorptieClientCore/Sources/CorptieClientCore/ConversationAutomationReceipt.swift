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
        public let conditionKind: String?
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
        Self.statusLabel(execution?.status, words: words)
    }

    static func statusLabel(_ status: String?, words: ConversationEventText) -> String {
        guard let status else { return words.eventLabel("ScheduledSessionTaskCreated") }
        switch status {
        case "completed": return words.text("调度已完成", "Scheduler completed")
        case "expired": return words.text("计划已过期", "Schedule expired")
        case "missed": return words.text("已错过执行时间", "Missed run")
        default: return words.runStatus(status)
        }
    }

    public struct Field: Equatable, Sendable {
        public let label: String
        public let value: String

        /// Keep collapsed text layout independent of the size of the full message.
        public var preview: String { Self.preview(value) }

        static func preview(_ value: String) -> String {
            let prefix = value.drop(while: \.isWhitespace).prefix(160)
            let line = prefix.split(whereSeparator: \.isWhitespace).joined(separator: " ")
            return prefix.endIndex == value.endIndex ? line : line + "…"
        }
    }

    public struct Schedule: Equatable, Sendable {
        public enum Kind: Equatable, Sendable { case condition, time, interval }
        public let kind: Kind
        public let label: String
        public let value: String
        public let note: String?

        public var description: String {
            guard let note else { return value }
            return "\(value) · \(note)"
        }
    }

    /// Values with their own place in the compact card, independent of localized labels.
    public struct Summary: Equatable, Sendable {
        public fileprivate(set) var eventTime: Field?
        public fileprivate(set) var timeZone: Field?
        public fileprivate(set) var expiry: Field?
        public fileprivate(set) var action: Field?
    }

    /// The timeline and clipboard share this projection. Diagnostic snapshots
    /// stay on the wire model and never enter the view or its layout cache.
    public struct Presentation: Equatable, Sendable {
        public let title: String
        public let status: String
        public let executionStatus: String?
        public let schedule: Schedule?
        public let summary: Summary
        public let details: [Field]
        /// Complete wording (including the named time zone) for copying.
        public let fields: [Field]
        public let error: String?
        public let messages: [Field]

        public var hasDetails: Bool { !details.isEmpty || !messages.isEmpty || error != nil }
        public var errorPreview: String? { error.map(Field.preview) }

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
                             conditionInterval: Double? = nil, processInterval: Double? = nil,
                             now: Date = .now) -> Presentation {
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
        let projected = project(words, conditionInterval: conditionInterval, processInterval: processInterval, now: now)
        return Presentation(
            title: title == scheduled ? words.automationTitle : nonBlank(title) ?? words.automationTitle,
            status: statusLabel(words),
            executionStatus: execution?.status,
            schedule: projected.schedule,
            summary: projected.summary,
            details: projected.details,
            fields: projected.full,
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
        project(words, conditionInterval: conditionInterval, processInterval: processInterval, now: .now).full
    }

    private func primarySchedule(_ words: ConversationEventText, runAt: String?,
                                 conditionInterval: Double?, processInterval: Double?) -> Schedule? {
        switch plan.triggerType {
        case "condition", "process", "processExit":
            let process = plan.triggerType != "condition"
            let cadence = words.scheduleDuration(process ? processInterval : conditionInterval)
            let value: String
            if process {
                value = words.text("监控的进程退出", "Monitored process exits")
            } else {
                value = switch plan.conditionKind {
                case "verificationMarker": words.text("检测到验证完成标记", "Verification marker detected")
                case "completionMarker": words.text("检测到完成标记", "Completion marker detected")
                case "fileExists": words.text("指定文件存在", "Specified file exists")
                default: words.text("自定义检查通过", "Custom check passes")
                }
            }
            return Schedule(kind: .condition, label: words.text("触发条件", "Condition"), value: value,
                            note: cadence.map { words.text("每 \($0)检查", "Check every \($0)") })
        case "interval":
            return words.scheduleDuration(plan.intervalSeconds.map(Double.init)).map {
                Schedule(kind: .interval, label: words.text("执行间隔", "Interval"),
                         value: words.text("每 \($0)执行", "Every \($0)"), note: nil)
            }
        default:
            return runAt.map {
                Schedule(kind: .time, label: words.text("执行时间", "Run at"), value: $0,
                         note: plan.triggerType == "after" ? words.text("延时执行", "Delayed") : nil)
            }
        }
    }

    private func executionPolicy(_ words: ConversationEventText) -> String {
        var descriptions = [String]()
        switch plan.misfire {
        case "skip": descriptions.append(words.text("错过不补", "Skip missed runs"))
        case "fireOnce", "coalesce_once":
            descriptions.append(words.text("恢复后补一次", "Run once on recovery"))
        case "catchUp":
            descriptions.append(words.text("按计划补执行", "Catch up on missed runs"))
        default: break
        }
        if let count = plan.maxRetries {
            let description = count == 0 ? words.text("不重试", "No retries")
                : words.text("最多重试 \(count) 次", count == 1 ? "1 retry" : "Up to \(count) retries")
            descriptions.append(description)
        }
        if let duration = words.scheduleDuration(plan.timeoutSeconds.map(Double.init)) {
            descriptions.append(words.text("超时 \(duration)", "\(duration) timeout"))
        }
        return descriptions.joined(separator: " · ")
    }

    private func project(_ words: ConversationEventText, conditionInterval: Double?,
                         processInterval: Double?, now: Date) -> (schedule: Schedule?, summary: Summary, details: [Field], full: [Field]) {
        var full = [Field]()
        var summary = Summary()
        var details = [Field]()
        func add(_ label: String, _ value: String?, compact: String? = nil) {
            guard let value = nonBlank(value) else { return }
            full.append(Field(label: label, value: value))
            details.append(Field(label: label, value: compact ?? value))
        }
        let timeZone = plan.timezone.flatMap(TimeZone.init(identifier:))
        let format = Date.FormatStyle(date: .numeric, time: .standard,
                                     locale: Locale(identifier: words.languageCode),
                                     timeZone: timeZone ?? .gmt)
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = timeZone ?? .gmt
        let previousYear = calendar.date(byAdding: .year, value: -1, to: now) ?? now
        let nextYear = calendar.date(byAdding: .year, value: 1, to: now) ?? now
        var offsets = Set<Int>()
        func date(_ stamp: String?, scheduled: Bool = false) -> (full: String, compact: String)? {
            guard let stamp = nonBlank(stamp) else { return nil }
            guard let timeZone, let instant = ConversationTimestampText.date(from: stamp) else { return (stamp, stamp) }
            offsets.insert(timeZone.secondsFromGMT(for: instant))
            let parts = calendar.dateComponents([.year, .month, .day, .hour, .minute, .second], from: instant)
            let full = instant.formatted(format)
            guard let year = parts.year, let month = parts.month, let day = parts.day,
                  let hour = parts.hour, let minute = parts.minute, let second = parts.second else { return (full, full) }
            let prefix = instant <= previousYear || instant >= nextYear ? "\(year)/" : ""
            let seconds = scheduled && second == 0 ? "" : String(format: ":%02d", second)
            return (full, prefix + String(format: "%02d/%02d %02d:%02d", month, day, hour, minute) + seconds)
        }
        let interval = plan.triggerType == "interval"
        let observed = ["condition", "process", "processExit"].contains(plan.triggerType ?? "")
        // For observers runAt is the first check, never a promised execution time.
        let created = date(plan.createdAt)
        let run = observed && plan.runAt == plan.createdAt ? created : date(plan.runAt, scheduled: !observed && !interval)
        let schedule = primarySchedule(words, runAt: run?.compact, conditionInterval: conditionInterval,
                                       processInterval: processInterval)
        if plan.triggerType == "condition", plan.conditionKind != nil, let schedule {
            full.append(Field(label: schedule.label, value: schedule.description))
        } else if let text = words.executionPlan(trigger: plan.triggerType, runAt: interval ? nil : plan.runAt,
            nextRunAt: nil, interval: plan.intervalSeconds.map(Double.init), conditionInterval: conditionInterval,
            processInterval: processInterval, formatDate: { _ in run?.full }) ?? (interval ? nil : run?.full) {
            full.append(Field(label: words.text("执行计划", "Schedule"), value: text))
        }
        if plan.supplementalActions?.contains(where: { $0.type == "activateSession" }) == true {
            let action = Field(label: words.text("操作", "Action"), value: words.text("激活会话", "Activate session"))
            full.append(action)
            summary.action = action
        }
        let zoneLabel = words.text("时区", "Time zone")
        if let zone = nonBlank(plan.timezone) { full.append(Field(label: zoneLabel, value: zone)) }
        if let created {
            full.append(Field(label: words.text("创建时间", "Created at"), value: created.full))
            let field = Field(label: words.text("创建", "Created"), value: created.compact)
            details.append(field)
            if execution == nil { summary.eventTime = field }
        }
        if let run, interval || (observed && plan.runAt != plan.createdAt) {
            let label = interval ? words.text("首次执行", "First run") : words.text("开始检查", "First check")
            add(label, run.full, compact: run.compact)
        }
        let expiry = date(plan.expiresAt)
        let never = words.text("不过期", "Never")
        full.append(Field(label: words.text("过期时间", "Expires at"), value: expiry?.full ??
            (interval ? words.text("不过期，永久循环", "Never, repeats indefinitely") : never)))
        if let expiry {
            summary.expiry = Field(label: words.text("到期", "Expires"), value: expiry.compact)
        }
        add(words.text("执行策略", "Policy"), executionPolicy(words))
        if let execution {
            // Coalesce coincident run stages only in the UI. Copy keeps each named timestamp.
            var previousStamp: String?
            func addStage(_ label: String, _ stamp: String?, current: Bool = false) {
                guard let stamp, let value = date(stamp) else { return }
                full.append(Field(label: label, value: value.full))
                if current { summary.eventTime = Field(label: label, value: value.compact) }
                let combined = previousStamp == stamp ? details.removeLast().label + " · " + label : label
                details.append(Field(label: combined, value: value.compact))
                previousStamp = stamp
            }
            if observed || execution.scheduledFor != plan.runAt {
                addStage(words.text("本次计划", "Scheduled for"), execution.scheduledFor)
            }
            addStage(words.text("排队时间", "Queued at"), execution.queuedAt, current: execution.status == "queued")
            addStage(words.text("开始时间", "Started at"), execution.startedAt, current: execution.status == "running")
            addStage(words.text("结束时间", "Ended at"), execution.completedAt,
                     current: ["completed", "failed", "expired", "cancelled", "missed", "skipped"].contains(execution.status))
            add(words.text("尝试次数", "Attempts"), execution.attemptCount.map(String.init))
        }
        if var zone = nonBlank(plan.timezone) {
            // A single offset would misrepresent a window crossing daylight saving.
            if offsets.count == 1, let offset = offsets.first, offset.isMultiple(of: 60) {
                let minutes = abs(offset) / 60
                let suffix = minutes % 60 == 0 ? "" : String(format: ":%02d", minutes % 60)
                zone = offset == 0 ? "UTC" : "UTC\(offset < 0 ? "-" : "+")\(minutes / 60)\(suffix)"
            }
            summary.timeZone = Field(label: zoneLabel, value: zone)
        }
        return (schedule, summary, details, full)
    }
}
