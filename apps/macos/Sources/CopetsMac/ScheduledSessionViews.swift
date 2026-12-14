import AppKit
import CorptieConversation
import SwiftUI

enum ScheduledSessionAccessibilityID {
    static let composerSymbol = "calendar.badge.clock"
    static let composerEntry = "scheduled-session.composer.entry"
    static let detailSection = "scheduled-session.detail.section"
    static let editorTitle = "scheduled-session.editor.title"
    static let editorMessage = "scheduled-session.editor.message"
    static let editorScheduleType = "scheduled-session.editor.schedule-type"
    static let editorRunAt = "scheduled-session.editor.run-at"
    static let editorInterval = "scheduled-session.editor.interval"
    static let editorTimezone = "scheduled-session.editor.timezone"
    static let editorExpiresAt = "scheduled-session.editor.expires-at"
    static let editorMissedPolicy = "scheduled-session.editor.missed-policy"
    static let editorSummary = "scheduled-session.editor.summary"
    static let editorSave = "scheduled-session.editor.save"
}

struct ScheduledSessionStrip: View {
    @ObservedObject private var supplementaryData = BackendClient.shared.supplementaryDataController
    @ObservedObject private var commandState = BackendClient.shared.sessionCommandController
    let session: TaskSession
    @State private var isExpanded = false

    private var activeTasks: [ScheduledSessionTask] {
        supplementaryData.selectedScheduledTasks.filter { $0.status == .active }
    }

    private var visibleTasks: [ScheduledSessionTask] {
        let tasks = activeTasks
        return isExpanded ? tasks : Array(tasks.prefix(2))
    }

    var body: some View {
        if supplementaryData.isLoadingScheduledTasks && supplementaryData.selectedScheduledTasks.isEmpty {
            HStack(spacing: 7) {
                ProgressView().controlSize(.mini)
                Text(L10n("正在加载定时任务…"))
                    .font(.system(size: 10))
                    .foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .modifier(ConversationDetailModuleSurface())
        } else if !activeTasks.isEmpty || commandState.scheduledTaskError != nil {
            VStack(alignment: .leading, spacing: 6) {
                if activeTasks.count > 2 {
                    Button { isExpanded.toggle() } label: {
                        HStack {
                            Label(L10n("定时任务"), systemImage: "clock.badge")
                                .foregroundStyle(.secondary)
                            Spacer()
                            Label(
                                isExpanded
                                    ? L10n("Collapse")
                                    : L10nFormat(
                                        "Show %lld more",
                                        Int64(activeTasks.count - 2)
                                    ),
                                systemImage: isExpanded ? "chevron.up" : "chevron.down"
                            )
                            .foregroundStyle(Color.accentColor)
                        }
                        .font(.system(size: 10, weight: .semibold))
                        .frame(maxWidth: .infinity, minHeight: 28)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.corptieInline)
                    .accessibilityIdentifier("scheduled-session.detail.expand")
                    .accessibilityValue(isExpanded ? "已展开" : "已收起")
                } else {
                    Label(L10n("定时任务"), systemImage: "clock.badge")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(.secondary)
                }

                ForEach(visibleTasks) { task in
                    Button {
                        AppTabRouter.shared.openAutomation(task.id)
                    } label: {
                        ScheduledSessionCompactCard(task: task)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.corptieInline)
                    .help(L10n("Automations"))
                    .accessibilityIdentifier("scheduled-session.detail.open.\(task.id)")
                }

                if let error = commandState.scheduledTaskError {
                    Label(error, systemImage: "exclamationmark.triangle.fill")
                        .font(.system(size: 10, weight: .medium))
                        .foregroundStyle(.red)
                        .lineLimit(2)
                }

                Label(
                    ScheduledSessionManagementTimeFormatting.timeZoneLabel(),
                    systemImage: "globe"
                )
                .font(.system(size: 8))
                .foregroundStyle(.tertiary)
            }
            .padding(8)
            .background(Color.accentColor.opacity(0.035), in: RoundedRectangle(cornerRadius: 10))
            .onChange(of: session.id) { _, _ in isExpanded = false }
            .accessibilityIdentifier(ScheduledSessionAccessibilityID.detailSection)
            .modifier(ConversationDetailModuleSurface())
        }
    }
}

private struct ScheduledSessionCompactCard: View {
    let task: ScheduledSessionTask

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 7) {
                Text(task.name)
                    .font(.system(size: 10, weight: .semibold))
                    .lineLimit(1)
                Spacer(minLength: 4)
                Label(task.presentationStatus.label, systemImage: task.presentationStatus.symbolName)
                    .font(.system(size: 9, weight: .semibold))
                    .foregroundStyle(task.presentationStatus.color)
                    .lineLimit(1)
            }

            HStack(spacing: 7) {
                Label(task.typeLabel, systemImage: "bolt.badge.clock")
                    .font(.system(size: 9, weight: .medium))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                Spacer(minLength: 4)
                if let nextRunText {
                    Text(L10n("预计下次执行时间"))
                        .foregroundStyle(.tertiary)
                    Text(nextRunText)
                        .fontWeight(.medium)
                }
            }
            .font(.system(size: 9))
            .lineLimit(1)
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 7)
        .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 8))
        .accessibilityElement(children: .combine)
        .accessibilityLabel(accessibilityText)
    }

    private var nextRunText: String? {
        guard task.scheduleType.hasPredictableNextRun else { return nil }
        return ScheduledSessionManagementTimeFormatting.string(
            from: task.nextRunAt,
            locale: AppLanguageController.shared.locale
        )
    }

    private var accessibilityText: String {
        let summary = "\(task.presentationStatus.label)，\(task.name)，\(task.typeLabel)"
        guard let nextRunText else { return summary }
        return "\(summary)，\(L10n("预计下次执行时间"))，\(nextRunText)"
    }
}

struct ScheduledTaskEditorSheet: View {
    @EnvironmentObject private var backendClient: BackendClient
    @ObservedObject private var commandState = BackendClient.shared.sessionCommandController
    @Environment(\.dismiss) private var dismiss
    let session: TaskSession
    let existingTask: ScheduledSessionTask?
    let initialMessage: String
    let onSaved: () -> Void
    @State private var draft: ScheduledSessionTaskDraft
    @State private var isSaving = false

    init(
        session: TaskSession,
        existingTask: ScheduledSessionTask? = nil,
        initialMessage: String = "",
        onSaved: @escaping () -> Void = {}
    ) {
        self.session = session
        self.existingTask = existingTask
        self.initialMessage = initialMessage
        self.onSaved = onSaved
        _draft = State(initialValue: existingTask.map(ScheduledSessionTaskDraft.init(task:))
            ?? .fresh(message: initialMessage))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack {
                Label(
                    existingTask == nil ? L10n("创建定时消息") : L10n("编辑定时消息"),
                    systemImage: "clock.badge"
                )
                .font(.system(size: 15, weight: .semibold))
                Spacer()
                HStack(spacing: 4) {
                    Text(session.title)
                        .font(.system(size: 10))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                    SessionTitleBadges(session: session, size: 12)
                }
            }

            VStack(alignment: .leading, spacing: 6) {
                Text(L10n("计划任务标题"))
                    .font(.system(size: 11, weight: .semibold))
                TextField(L10n("例如：检查构建结果"), text: $draft.title)
                    .textFieldStyle(.roundedBorder)
                    .accessibilityIdentifier(ScheduledSessionAccessibilityID.editorTitle)
            }

            VStack(alignment: .leading, spacing: 6) {
                Text(L10n("执行消息"))
                    .font(.system(size: 11, weight: .semibold))
                TextEditor(text: $draft.message)
                    .font(.system(size: 12))
                    .scrollContentBackground(.hidden)
                    .padding(7)
                    .frame(minHeight: 88)
                    .background(Color(nsColor: .textBackgroundColor), in: RoundedRectangle(cornerRadius: 8))
                    .overlay(RoundedRectangle(cornerRadius: 8).stroke(Color(nsColor: .separatorColor)))
                    .accessibilityIdentifier(ScheduledSessionAccessibilityID.editorMessage)
            }

            Picker(L10n("计划类型"), selection: $draft.scheduleType) {
                Text(L10n("一次性")).tag(ScheduledSessionScheduleType.once)
                Text(L10n("固定间隔")).tag(ScheduledSessionScheduleType.interval)
            }
            .pickerStyle(.segmented)
            .accessibilityIdentifier(ScheduledSessionAccessibilityID.editorScheduleType)

            if draft.scheduleType == .once {
                DatePicker(
                    L10n("执行时间"),
                    selection: $draft.runAt,
                    displayedComponents: [.date, .hourAndMinute]
                )
                .environment(\.timeZone, TimeZone(identifier: draft.timezone) ?? .current)
                .accessibilityIdentifier(ScheduledSessionAccessibilityID.editorRunAt)
            } else {
                HStack {
                    Text(L10n("间隔秒数"))
                    Spacer()
                    TextField("3600", value: $draft.intervalSeconds, format: .number)
                        .frame(width: 110)
                        .multilineTextAlignment(.trailing)
                        .accessibilityIdentifier(ScheduledSessionAccessibilityID.editorInterval)
                }
            }

            CorptiePicker(L10n("时区"), selection: $draft.timezone) {
                ForEach(TimeZone.knownTimeZoneIdentifiers, id: \.self) { identifier in
                    Text(identifier).tag(identifier)
                }
            }
            .accessibilityIdentifier(ScheduledSessionAccessibilityID.editorTimezone)

            HStack {
                ScheduleExpirationPicker(
                    L10n("设置过期时间"), expiresAt: $draft.expiresAt,
                    firstRunAt: draft.firstRunAt(), pickerID: ScheduledSessionAccessibilityID.editorExpiresAt
                )
            }
            .environment(\.timeZone, TimeZone(identifier: draft.timezone) ?? .current)

            CorptiePicker(L10n("错过时间策略"), selection: $draft.missedPolicy) {
                Text(L10n("恢复后补执行一次")).tag(ScheduledSessionMissedPolicy.coalesceOnce)
                Text(L10n("跳过错过的运行")).tag(ScheduledSessionMissedPolicy.skip)
            }
            .accessibilityIdentifier(ScheduledSessionAccessibilityID.editorMissedPolicy)

            VStack(alignment: .leading, spacing: 5) {
                Label(L10n("计划摘要"), systemImage: "calendar.badge.clock")
                    .font(.system(size: 11, weight: .semibold))
                Text(draft.summaryText)
                    .font(.system(size: 11))
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                Text(L10n("保存后由后端持久化并校验；关闭 App 不会丢失计划。"))
                    .font(.system(size: 9))
                    .foregroundStyle(.tertiary)
            }
            .padding(10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color.accentColor.opacity(0.06), in: RoundedRectangle(cornerRadius: 9))
            .accessibilityIdentifier(ScheduledSessionAccessibilityID.editorSummary)

            if let validationError = draft.validationError() {
                Label(validationError.localizedDescription, systemImage: "exclamationmark.circle.fill")
                    .font(.system(size: 10, weight: .medium))
                    .foregroundStyle(.red)
            } else if let error = backendClient.scheduledTaskError {
                Label(error, systemImage: "exclamationmark.triangle.fill")
                    .font(.system(size: 10, weight: .medium))
                    .foregroundStyle(.red)
            }

            HStack {
                Spacer()
                Button(L10n("取消"), role: .cancel) { dismiss() }.buttonStyle(.corptieInline)
                Button(existingTask == nil ? L10n("创建计划") : L10n("保存更改")) {
                    save()
                }
                .buttonStyle(.corptiePrimary)
                .disabled(draft.validationError() != nil || isSaving)
                .accessibilityIdentifier(ScheduledSessionAccessibilityID.editorSave)
            }
        }
        .padding(20)
        .frame(width: 520)
    }

    private func save() {
        guard draft.validationError() == nil, !isSaving else { return }
        isSaving = true
        Task {
            let succeeded: Bool
            if let existingTask {
                succeeded = await backendClient.updateScheduledTask(existingTask, draft: draft, for: session)
            } else {
                succeeded = await backendClient.createScheduledTask(draft, for: session)
            }
            isSaving = false
            if succeeded {
                onSaved()
                dismiss()
            }
        }
    }
}

extension ScheduledSessionTaskDraft {
    init(task: ScheduledSessionTask) {
        self.init(
            title: task.name,
            message: task.message,
            scheduleType: task.scheduleType,
            runAt: ScheduledSessionDateFormatting.date(from: task.runAt ?? task.nextRunAt)
                ?? Date().addingTimeInterval(300),
            intervalSeconds: task.intervalSeconds ?? 3600,
            timezone: task.timezone,
            missedPolicy: task.missedPolicy,
            expiresAt: ScheduledSessionDateFormatting.date(from: task.expiresAt),
            intervalStart: task.scheduleType == .interval ? ScheduledSessionDateFormatting.date(from: task.runAt) : nil
        )
    }

    @MainActor
    var summaryText: String {
        let policy = missedPolicy == .coalesceOnce ? L10n("错过后补执行一次") : L10n("错过后跳过")
        let end = expiresAt.map { L10nFormat("过期：%@", Self.display($0, timezone: timezone)) }
            ?? (scheduleType == .interval ? L10n("永久循环") : L10n("不过期"))
        switch scheduleType {
        case .once:
            return L10nFormat("下一次：%@ · %@ · 一次性 · %@", Self.display(runAt, timezone: timezone), end, policy)
        case .interval:
            let estimatedNext = Date().addingTimeInterval(TimeInterval(max(0, intervalSeconds)))
            return L10nFormat("下一次（预计）：%@ · %@ · 每 %@ · %@", Self.display(estimatedNext, timezone: timezone), end, Self.intervalText(intervalSeconds), policy)
        case .condition:
            return L10n("条件轮询 · \(policy)")
        case .process:
            return L10n("进程退出 · \(policy)")
        }
    }

    @MainActor
    fileprivate static func intervalText(_ seconds: Int) -> String {
        if seconds % 86_400 == 0 { return L10nFormat("%lld 天", seconds / 86_400) }
        if seconds % 3_600 == 0 { return L10nFormat("%lld 小时", seconds / 3_600) }
        if seconds % 60 == 0 { return L10nFormat("%lld 分钟", seconds / 60) }
        return L10nFormat("%lld 秒", seconds)
    }

    @MainActor
    private static func display(_ date: Date, timezone: String) -> String {
        let formatter = DateFormatter()
        formatter.locale = AppLanguageController.shared.locale
        formatter.timeZone = TimeZone(identifier: timezone)
        formatter.dateStyle = .medium
        formatter.timeStyle = .short
        return "\(formatter.string(from: date)) (\(timezone))"
    }
}

private extension ScheduledSessionTask {
    @MainActor
    var typeLabel: String {
        switch scheduleType {
        case .once: L10n("一次性定时任务")
        case .interval: L10n("周期定时任务")
        case .condition: L10n("条件任务")
        case .process: L10n("进程退出任务")
        }
    }
}

private extension ScheduledSessionRunPresentation {
    @MainActor
    var label: String {
        switch self {
        case .scheduled: L10n("已计划")
        case .due: L10n("已到期")
        case .queued: L10n("排队等待")
        case .running: L10n("执行中")
        case .completed: L10n("已完成")
        case .failed: L10n("失败")
        case .paused: L10n("已暂停")
        case .cancelled: L10n("已取消")
        case .expired: L10n("已过期")
        case .missed: L10n("已错过")
        case .unknown(let raw): L10n("未知状态：\(raw)")
        }
    }

    var symbolName: String {
        switch self {
        case .scheduled: "clock"
        case .due: "clock.badge.exclamationmark"
        case .queued: "text.line.last.and.arrowtriangle.forward"
        case .running: "bolt.circle.fill"
        case .completed: "checkmark.circle.fill"
        case .failed: "exclamationmark.triangle.fill"
        case .paused: "pause.circle.fill"
        case .cancelled: "xmark.circle.fill"
        case .expired: "clock.badge.exclamationmark"
        case .missed: "calendar.badge.exclamationmark"
        case .unknown: "questionmark.circle.fill"
        }
    }

    var color: Color {
        switch self {
        case .scheduled: .blue
        case .due, .queued: .orange
        case .running: .indigo
        case .completed: .green
        case .failed: .red
        case .paused: .yellow
        case .expired: .orange
        case .cancelled, .missed, .unknown: .secondary
        }
    }
}
