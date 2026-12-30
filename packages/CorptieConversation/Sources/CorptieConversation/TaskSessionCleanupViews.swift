import CorptieClientCore
import SwiftUI

/// Derive controls from the original plan so users can undo a toggle that resolved a blocker.
public struct TaskDeletionOptionVisibility {
    public private(set) var stopRunning = false
    public private(set) var cancelStartup = false
    public private(set) var cancelIntegration = false
    public let childCount: Int

    public init(blockerCodes: some Sequence<String>, childCount: Int) {
        self.childCount = childCount
        for code in blockerCodes {
            switch code {
            case "SESSION_BUSY": stopRunning = true
            case "START_IN_PROGRESS": cancelStartup = true
            case "ACTIVE_WORKTREE_INTEGRATION_JOB": cancelIntegration = true
            default: break
            }
        }
    }

    public var hasContent: Bool {
        stopRunning || cancelStartup || cancelIntegration || childCount > 0
    }
}

public func taskSessionCleanupReason(_ code: String?) -> String {
    switch code {
    case "SESSION_PINNED": "已固定，保留此会话"
    case "CLEANUP_NOT_COMPLETE": "当前摘要未确认需求已完成"
    case "CLEANUP_PENDING_REVIEW": "等待后台批量评估"
    case "CLEANUP_RETAIN": "模型建议保留"
    case "CLEANUP_MERGE_REQUIRED": "缺少合入项目维护分支的成功记录"
    case "CLEANUP_GRACE": "距上次任务活动不足 30 分钟"
    case "CLEANUP_PENDING_INSPECTION": String(localized: "等待主机下一次后台检查", bundle: .module)
    case "STORE_READ_TIMEOUT": String(localized: "主机读取会话数据超时，未完成清理检查。", bundle: .module)
    case "LOCAL_DRAFT": "有草稿或待发送的内容"
    case "TASK_NOT_FINISHED", "CHECKLIST_PENDING": "任务或清单尚未完成"
    case "MESSAGE_QUEUE_PENDING": String(localized: "有消息排队。请等待处理完成，或在「消息队列」中取消后重试。", bundle: .module)
    case "SESSION_BUSY", "WAITING_INPUT", "START_IN_PROGRESS": "会话正在执行或等待处理"
    case "AUTOMATION_PENDING": "仍有关联的定时工作"
    case "ARTIFACT_ATTACHED": "有关联文档，请查看删除影响"
    case "RELATED_SESSIONS", "SHARED_WITH_ACTIVE_TASK": "有关联会话或子任务"
    case "TASK_BACKGROUND_WORK_RUNNING", "TASK_BACKGROUND_STOP_INCOMPLETE": "后台进程仍在使用工作区"
    case "TASK_BACKGROUND_IDENTITY_UNPROVEN", "TASK_BACKGROUND_INSPECTION_FAILED": "无法核实工作区的后台进程"
    case "DELETE_FAILED": String(localized: "上次删除未完成，请在会话列表中重新检查", bundle: .module)
    case "RESOURCE_BUSY": "会话资源正在使用，请稍后再试"
    case "ACTIVE_WORKTREE_INTEGRATION_JOB": "工作区正在合入或同步，请等待作业结束"
    case "GIT_OPERATION_IN_PROGRESS", "UNRESOLVED_CONFLICTS": "请先完成工作区中的 Git 操作或解决冲突"
    case "INSPECTION_FAILED": "无法核实工作区状态"
    case "CLEANUP_SCOPE_CHANGED", "WORKSPACE_CHANGED": "会话或工作区已变化，请重新检查"
    case "MANAGED_SANDBOX": "包含托管沙箱，请查看删除影响"
    case "NOT_MERGED_INTO_MAIN": "提交尚未合入维护分支"
    case "NOT_DELIVERED_TO_PARENT": "提交尚未交付到父分支"
    case "UNTRACKED_FILES": "工作区有未跟踪文件"
    case "WORKTREE_UNAVAILABLE": "无法核实专属工作区"
    case "PROVIDER_UNAVAILABLE": "当前执行引擎无法安全清理"
    case "SESSION_FORK_DEPENDENCY": "其他分叉会话仍在引用这段 Codex 历史，暂时无法清理"
    case "PREVIEW_FAILED": "无法完成预览，请检查主机连接和版本"
    case "RECEIPT_UNAVAILABLE": "未取得最终回执，请刷新并核对结果"
    case "DEVICE_AUTH_CHANGED": "设备授权已变化"
    case let code? where code.contains("UNMERGED"): "有尚未合并的提交"
    case let code? where code.contains("DIRTY") || code.contains("UNCOMMITTED"): "有尚未提交的文件"
    case let code?: "需要核对删除影响（\(code)）"
    case nil: "请查看删除影响"
    }
}

public extension View {
    func taskSessionCleanupRow<Pending: View>(
        _ cleanup: TaskSessionCleanup, workerSessionID: String?, sessionID: String?, title: String,
        @ViewBuilder pending: @escaping (TaskSessionCleanupStatus) -> Pending
    ) -> some View {
        modifier(CleanupRow(cleanup: cleanup, workerSessionID: workerSessionID, sessionID: sessionID, title: title, pending: pending))
    }
}

private struct CleanupRow<Pending: View>: ViewModifier {
    let cleanup: TaskSessionCleanup
    let workerSessionID: String?
    let sessionID: String?
    let title: String
    let pending: (TaskSessionCleanupStatus) -> Pending

    func body(content: Content) -> some View {
        if let state = cleanup.rowState(workerSessionID: workerSessionID, sessionID: sessionID) {
            // Preserve the exact height of variable-size cards and nested rows.
            content
                .disabled(true)
                .allowsHitTesting(false)
                .accessibilityHidden(true)
                .hidden()
                .background(Color.primary.opacity(0.065), in: RoundedRectangle(cornerRadius: 9))
                .overlay(alignment: .leading) {
                    pending(TaskSessionCleanupStatus(cleanup: cleanup, state: state, title: title))
                }
        } else {
            content
        }
    }
}

public struct TaskSessionCleanupStatus: View {
    let cleanup: TaskSessionCleanup
    let state: TaskSessionCleanup.RowState
    let title: String

    public var body: some View {
        switch state {
        case .undo(let window):
            TaskSessionCleanupUndo(cleanup: cleanup, window: window, title: title)
                .id(window.requestID)
        case .processing:
            status(Text("正在处理删除请求…", bundle: .module))
        case .reconciling:
            status(Text("正在核对删除结果…", bundle: .module))
        case .syncing:
            status(Text("已删除，正在同步…", bundle: .module))
        }
    }

    private func status(_ message: Text) -> some View {
        message
            .font(.caption)
            .foregroundStyle(.secondary)
            .lineLimit(1)
            .accessibilityLabel(Text(verbatim: title))
            .accessibilityValue(message)
    }
}

private struct TaskSessionCleanupUndo: View {
    let cleanup: TaskSessionCleanup
    let window: TaskSessionCleanup.UndoWindow
    let title: String
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.colorScheme) private var scheme
    @State private var expired = false

    var body: some View {
        let batch = cleanup.canUndoBatch(window)
        let ink: Color = scheme == .dark ? .black : .white
        let fill = Color(white: scheme == .dark ? 0.97 : 0.13)
        // Only this control ticks. Reused sidebar cells read the original deadline.
        TimelineView(.animation(minimumInterval: reduceMotion ? 1 : 1.0 / 30, paused: expired)) { _ in
            let remaining = window.remaining()
            if remaining.seconds > 0 {
                HStack(spacing: 7) {
                    Button { cleanup.undo(window) } label: {
                        HStack(spacing: 5) {
                            SessionUsageRing(progress: remaining.fraction, color: ink)
                                .accessibilityHidden(true)
                            Text("撤销").fontWeight(.semibold)
                        }
                        .foregroundStyle(ink)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 3)
                        .background(fill, in: RoundedRectangle(cornerRadius: 5, style: .continuous))
                        #if os(iOS)
                        .frame(maxHeight: 44)
                        #endif
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.corptieShaped)
                    .fixedSize(horizontal: true, vertical: false)
                    .accessibilityLabel("撤销删除\(title)")
                    .accessibilityIdentifier("session.cleanup.undo.\(window.workerSessionID)")
                    .help(batch ? "撤销删除，打开菜单可撤销本批" : "撤销删除")
                    .contextMenu {
                        if batch {
                            Button("撤销本批") { cleanup.undo(window, entireBatch: true) }
                                .buttonStyle(.corptieInline)
                        }
                    }
                    Text("\(remaining.seconds) 秒后删除")
                        .monospacedDigit()
                        .foregroundStyle(.secondary)
                        .minimumScaleFactor(0.85)
                        .allowsHitTesting(false)
                }
            } else {
                Text("正在检查…").foregroundStyle(.secondary)
                    .onAppear { expired = true }
            }
        }
        #if os(macOS)
        .font(.system(size: 11))
        #else
        .font(.caption)
        #endif
        .lineLimit(1)
    }
}

/// Presented by the window's notification stack even when the project is collapsed.
public struct TaskSessionCleanupBatchNotices: View {
    private let cleanup: TaskSessionCleanup
    @Environment(\.colorScheme) private var scheme

    public init(_ cleanup: TaskSessionCleanup) { self.cleanup = cleanup }

    public var body: some View {
        ForEach(cleanup.notices) { notice in
            if let window = cleanup.batchUndoWindow(for: notice) {
                TimelineView(.periodic(from: .now, by: 1)) { _ in
                    let seconds = window.remaining().seconds
                    if seconds > 0 {
                        banner {
                            Image(systemName: "trash").accessibilityHidden(true)
                            VStack(alignment: .leading, spacing: 3) {
                                Text("即将删除 \(notice.items.count) 个会话", bundle: .module).fontWeight(.medium)
                                Text("\(seconds) 秒后删除", bundle: .module)
                                    .font(.caption).monospacedDigit().foregroundStyle(.secondary)
                            }
                            Spacer(minLength: 0)
                            Button { cleanup.undo(window, entireBatch: true) } label: {
                                Text("撤销本批", bundle: .module)
                                    .frame(minHeight: 38)
                            }
                            .buttonStyle(.corptiePrimary)
                            .accessibilityIdentifier("session.cleanup.undoBatch")
                        }
                    } else {
                        banner { Text("正在清理任务会话…", bundle: .module) }
                    }
                }
            } else if notice.completedOnly && (notice.phase == .processing || notice.phase == .reconciling) {
                #if os(iOS)
                banner {
                    ProgressView().controlSize(.small)
                    Text("正在清理任务会话…", bundle: .module)
                }
                #endif
            }
        }
    }

    private func banner(@ViewBuilder content: () -> some View) -> some View {
        HStack(spacing: 10, content: content)
            .font(.callout)
            .padding(.horizontal, 14).padding(.vertical, 10)
            .frame(maxWidth: 340, alignment: .leading)
            .background(Color(white: scheme == .dark ? 0.17 : 1), in: RoundedRectangle(cornerRadius: 16))
            .overlay { RoundedRectangle(cornerRadius: 16).strokeBorder(Color.primary.opacity(0.1)).allowsHitTesting(false) }
            #if os(iOS)
            .padding(.horizontal, 12).padding(.top, 12)
            #endif
    }
}

public struct TaskSessionCleanupSheet: View {
    private let scope: TaskSessionCleanupScope
    private let cleanup: TaskSessionCleanup
    private let open: TaskSessionCleanup.OpenClient
    private let protected: TaskSessionCleanup.Protected
    private let submit: @MainActor ([TaskSessionCleanupItem]) -> Void

    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme
    @State private var preview = TaskSessionCleanupPreview()
    private var items: [TaskSessionCleanupItem] { preview.items }
    @State private var query = ""
    @State private var onlySelected = false
    @State private var expanded = false
    @State private var loading = true
    @State private var failure: TaskSessionCleanup.PreviewFailure?
    private typealias Rows = TaskSessionCleanupSelection.ListRows
    private let limit = TaskSessionCleanupSelection.limit

    public init(scope: TaskSessionCleanupScope, cleanup: TaskSessionCleanup, open: @escaping TaskSessionCleanup.OpenClient,
                protected: @escaping TaskSessionCleanup.Protected, submit: @escaping @MainActor ([TaskSessionCleanupItem]) -> Void) {
        self.scope = scope
        self.cleanup = cleanup
        self.open = open
        self.protected = protected
        self.submit = submit
    }

    private var card: Color { Color(white: scheme == .dark ? 0.15 : 1) }
    private var field: Color { Color.primary.opacity(scheme == .dark ? 0.075 : 0.055) }

    public var body: some View {
        let rows = preview.selection.rows(items, scope: scope, query: query, onlySelected: onlySelected, failure: failure)
        VStack(spacing: 0) {
            header(rows).padding(.horizontal, 18)
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    if !loading && failure == nil && items.isEmpty {
                        Text("当前没有符合清理条件的会话", bundle: .module)
                            .foregroundStyle(.secondary).padding(.top, 24)
                    } else if rows.selectableCount == 0 && rows.protected.isEmpty && !query.isEmpty {
                        Text("没有匹配的任务会话", bundle: .module)
                            .foregroundStyle(.secondary).padding(.top, 24)
                    }
                    if scope.completedOnly && !loading && !preview.isChecking && preview.unavailable == 0 && failure == nil && query.isEmpty && !onlySelected
                        && rows.recommended.isEmpty && !rows.other.isEmpty {
                        Text("暂无推荐清理的会话，可手动勾选下方项目。", bundle: .module)
                            .font(.footnote).foregroundStyle(.secondary).padding(.vertical, 8)
                    }
                    choices(rows.recommended, recommended: true)
                    choices(rows.other, recommended: false)
                    if !rows.protected.isEmpty { protectedRows(rows) }
                }
                .padding(.horizontal, 18).padding(.bottom, 16)
            }
            #if os(iOS)
            .scrollDismissesKeyboard(.interactively)
            #endif
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            Divider()
            footer(rows)
        }
        .background(Color(white: scheme == .dark ? 0.09 : 0.96))
        .onChange(of: preview.selection.selected.isEmpty) { _, empty in if empty { onlySelected = false } }
        #if os(macOS)
        .frame(minWidth: 480, idealWidth: 540, minHeight: 480, idealHeight: 630)
        #else
        .presentationDragIndicator(.visible)
        #endif
        .task { await load() }
    }

    private func header(_ rows: Rows) -> some View {
        VStack(spacing: 5) {
            HStack {
                Group {
                    if scope.completedOnly { Text("清理已完成会话", bundle: .module) }
                    else { Text("批量删除任务会话", bundle: .module) }
                }.font(.title3.bold())
                Spacer()
                if loading { ProgressView().controlSize(.small) }
                Button { dismiss() } label: {
                    Image(systemName: "xmark").font(.callout.bold())
                        .frame(width: 31, height: 31).background(field, in: Circle())
                        .frame(width: 44, height: 44).contentShape(Rectangle())
                }
                .buttonStyle(.corptieShaped).keyboardShortcut(.cancelAction)
                .accessibilityLabel(Text("取消", bundle: .module)).padding(.trailing, -6)
            }
            HStack(spacing: 7) {
                Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
                TextField(text: $query) { Text("搜索会话", bundle: .module) }
                    .textFieldStyle(.plain).autocorrectionDisabled()
                if !query.isEmpty {
                    Button { query = "" } label: {
                        Image(systemName: "xmark.circle.fill").foregroundStyle(.secondary)
                            .frame(width: 40, height: 40).contentShape(Rectangle())
                    }
                    .buttonStyle(.corptieInline).padding(.trailing, -10)
                    .accessibilityLabel(Text("清除搜索", bundle: .module))
                }
            }
            .padding(.horizontal, 12).frame(minHeight: 40)
            .background(field, in: RoundedRectangle(cornerRadius: 11))
            HStack(spacing: 8) {
                if rows.totalSelectable == 0 {
                    if loading { Text("正在检查会话…", bundle: .module) }
                    else if failure == nil && !preview.isChecking && !items.isEmpty { Text("暂无可选会话", bundle: .module) }
                } else {
                    Button {
                        onlySelected.toggle()
                        if onlySelected { query = "" }
                    } label: {
                        HStack(spacing: 5) {
                            if onlySelected { Text("仅看已选 · \(rows.chosen.count)", bundle: .module) }
                            else { Text("已选 \(rows.chosen.count) 个", bundle: .module) }
                            if !rows.chosen.isEmpty {
                                Image(systemName: onlySelected ? "chevron.up" : "chevron.down").font(.caption)
                            }
                        }.frame(minHeight: 44).contentShape(Rectangle())
                    }
                    .buttonStyle(.corptieInline).disabled(rows.chosen.isEmpty)
                    .accessibilityIdentifier("session.cleanup.selected")
                    Spacer(minLength: 2)
                    if !onlySelected {
                        Button {
                            preview.selection.set(rows.recommended + rows.other, checked: true)
                        } label: {
                            if query.isEmpty { Text("全选 \(rows.selectableCount) 个", bundle: .module) }
                            else { Text("全选结果", bundle: .module) }
                        }
                        .buttonStyle(.corptieAttribute(minimumHitSize: 44))
                        .disabled(rows.visibleSelected == rows.selectableCount || rows.hiddenSelected + rows.selectableCount > limit)
                        .accessibilityIdentifier("session.cleanup.all")
                    }
                    Button {
                        preview.selection.set(rows.recommended + rows.other, checked: false)
                    } label: {
                        if query.isEmpty { Text("清空", bundle: .module) }
                        else { Text("取消勾选", bundle: .module) }
                    }
                    .buttonStyle(.corptieAttribute(minimumHitSize: 44))
                    .disabled(rows.visibleSelected == 0)
                    .accessibilityIdentifier("session.cleanup.clear")
                }
            }.font(.subheadline.weight(.medium)).frame(maxWidth: .infinity, minHeight: 36, alignment: .leading)
            if failure == nil && scope.completedOnly && !loading {
                checkProgress
            }
        }
        .padding(.top, 14)
    }

    @ViewBuilder private var checkProgress: some View {
        if preview.isChecking {
            VStack(alignment: .leading, spacing: 5) {
                HStack {
                    if preview.inspecting > 0 { Text("正在检查工作区…", bundle: .module) }
                    else { Text("正在评估清理建议…", bundle: .module) }
                    Spacer()
                    Text(verbatim: "\(preview.completed) / \(preview.total)").monospacedDigit()
                }
                ProgressView(value: Double(preview.completed), total: Double(preview.total))
                    .progressViewStyle(.linear).tint(.primary).accessibilityHidden(true)
            }
            .font(.footnote).foregroundStyle(.secondary).padding(.bottom, 8)
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("session.cleanup.progress")
        } else if preview.unavailable > 0 {
            Text("有 \(preview.unavailable) 个会话暂时无法评估，可手动勾选。", bundle: .module)
                .font(.footnote).foregroundStyle(.secondary)
                .frame(maxWidth: .infinity, alignment: .leading).padding(.bottom, 8)
        } else if preview.total > 0 {
            Text("本次已检查 \(preview.total) 个会话", bundle: .module)
                .font(.footnote).foregroundStyle(.secondary)
                .frame(maxWidth: .infinity, alignment: .leading).padding(.bottom, 8)
        }
    }

    private func badge(_ count: Int) -> some View {
        Text(verbatim: String(count)).font(.caption.weight(.medium)).monospacedDigit()
            .foregroundStyle(.secondary).padding(.horizontal, 6).padding(.vertical, 1)
            .background(field, in: RoundedRectangle(cornerRadius: 6))
    }

    @ViewBuilder private func choices(_ rows: [TaskSessionCleanupItem], recommended: Bool) -> some View {
        if !rows.isEmpty {
            HStack(spacing: 7) {
                if recommended { Text("推荐清理", bundle: .module) }
                else if scope.completedOnly { Text("其他可选", bundle: .module) }
                else { Text("可选会话", bundle: .module) }
                badge(rows.count)
                Spacer()
                if recommended && preview.selection.edited && !onlySelected && query.isEmpty {
                    Button { preview.selection.restoreRecommendations(items) } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "arrow.counterclockwise")
                            Text("恢复推荐", bundle: .module)
                        }.font(.footnote).foregroundStyle(.secondary).frame(minHeight: 40).contentShape(Rectangle())
                    }
                    .buttonStyle(.corptieInline).accessibilityIdentifier("session.cleanup.restore")
                }
            }
            .font(.subheadline.weight(.semibold)).frame(minHeight: 40)
            ForEach(rows) { item in
                let checked = preview.selection.selected.contains(item.id)
                let first = item.id == rows.first?.id
                let last = item.id == rows.last?.id
                Button { preview.selection.set([item], checked: !checked) } label: {
                    HStack(spacing: 12) {
                        Image(systemName: checked ? "checkmark.square.fill" : "square")
                            .font(.system(size: 23, weight: .medium))
                            .foregroundStyle(checked ? Color.primary : Color.secondary)
                            .frame(width: 23).accessibilityHidden(true)
                        VStack(alignment: .leading, spacing: 4) {
                            Text(verbatim: item.title ?? item.id).font(.callout.weight(.medium)).lineLimit(3)
                            if scope.completedOnly {
                                detail(item).font(.footnote).foregroundStyle(.secondary).lineLimit(2)
                            }
                        }
                        if item.pinned == true { Image(systemName: "pin").accessibilityLabel("已固定") }
                    }
                    .multilineTextAlignment(.leading)
                    .padding(.horizontal, 14).padding(.vertical, 12)
                    .frame(minHeight: scope.completedOnly ? 68 : 48)
                }
                .buttonStyle(.corptieRow(selected: checked))
                .disabled(!checked && preview.selection.selected.count >= limit)
                .background(card, in: UnevenRoundedRectangle(topLeadingRadius: first ? 15 : 0,
                    bottomLeadingRadius: last ? 15 : 0, bottomTrailingRadius: last ? 15 : 0, topTrailingRadius: first ? 15 : 0))
                .overlay(alignment: .top) {
                    if !first { Divider().padding(.leading, 49).padding(.trailing, 14) }
                }
                .accessibilityAddTraits(checked ? .isSelected : [])
                .accessibilityIdentifier("session.cleanup.choice.\(item.id)")
            }
            Color.clear.frame(height: 8).accessibilityHidden(true)
        }
    }

    private func detail(_ item: TaskSessionCleanupItem) -> Text {
        if item.checking == .reviewing && failure == nil {
            return Text("正在评估 · 可手动勾选", bundle: .module)
        }
        if item.checking == .unavailable || (item.checking == .reviewing && failure != nil) {
            return Text("暂时无法评估 · 可手动勾选", bundle: .module)
        }
        if let reason = item.reviewReason, !reason.isEmpty {
            if item.recommended { return Text(verbatim: reason) }
            return Text("建议保留 · \(reason)", bundle: .module)
        }
        return item.recommended ? Text("已完成并合入", bundle: .module) : Text("待后台评估 · 可手动勾选", bundle: .module)
    }

    @ViewBuilder private func protectedRows(_ rows: Rows) -> some View {
        let forced = !query.isEmpty || (rows.totalSelectable == 0 && !loading)
        let open = forced || expanded
        let heading =
            HStack(spacing: 8) {
                Image(systemName: "lock").foregroundStyle(.secondary)
                Text("暂不可选", bundle: .module).fontWeight(.medium)
                badge(rows.protected.count)
                Spacer()
                if !forced {
                    Group {
                        if open { Text("收起", bundle: .module) }
                        else { Text("查看原因", bundle: .module) }
                        Image(systemName: open ? "chevron.up" : "chevron.right")
                    }.font(.footnote).foregroundStyle(.secondary)
                }
            }
            .font(.subheadline).padding(.horizontal, 14).frame(minHeight: 52)
        Group {
            if forced { heading.accessibilityElement(children: .combine) }
            else { Button { expanded.toggle() } label: { heading }.buttonStyle(.corptieRow) }
        }
        .background(field, in: RoundedRectangle(cornerRadius: 14))
        .padding(.top, 8)
        .accessibilityIdentifier("session.cleanup.protected")
        if open {
            ForEach(rows.protected) { item in
                VStack(alignment: .leading, spacing: 4) {
                    Text(verbatim: item.title ?? item.id).font(.subheadline).lineLimit(2)
                    Group {
                        if item.checking == .inspecting && failure == nil {
                            Text("正在检查工作区…", bundle: .module)
                        } else if item.state == .eligible || item.checking == .inspecting {
                            Text("未完成检查，已保留会话", bundle: .module)
                        } else {
                            Text(verbatim: taskSessionCleanupReason(item.reason))
                        }
                    }.font(.footnote).foregroundStyle(.secondary)
                }
                .padding(.vertical, 12).padding(.horizontal, 14)
                .frame(maxWidth: .infinity, alignment: .leading)
                .overlay(alignment: .bottom) { Divider() }
                .accessibilityElement(children: .combine)
            }
        }
    }

    private func footer(_ rows: Rows) -> some View {
        let count = rows.chosen.count
        let disabled = count == 0 || count > limit
        let dark = scheme == .dark
        let destructive = dark ? Color(red: 1, green: 0.44, blue: 0.41) : Color(red: 0.77, green: 0.13, blue: 0.14)
        return VStack(alignment: .leading, spacing: 9) {
            if let failure { failureMessage(failure).font(.callout) }
            if rows.selectableCount + rows.hiddenSelected > limit {
                Text("每次最多选择 500 个，请缩小选择范围。", bundle: .module).font(.footnote)
            }
            if rows.hiddenSelected > 0 {
                Text("含 \(rows.hiddenSelected) 个当前搜索结果以外的已选会话。", bundle: .module).font(.footnote)
            }
            if rows.totalSelectable == 0 && !loading {
                Button { dismiss() } label: {
                    Text("关闭", bundle: .module).frame(maxWidth: .infinity, minHeight: 38)
                }.buttonStyle(.corptieAction)
            } else {
                Text("将永久删除会话历史、已合并的专属工作区及本地分支。提交后 5 秒内可撤销整批删除。", bundle: .module)
                    .font(.footnote).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                Button(role: .destructive) {
                    dismiss()
                    submit(rows.chosen)
                } label: {
                    HStack(spacing: 7) {
                        Image(systemName: "trash")
                        if count == 0 { Text("请先选择会话", bundle: .module) }
                        else { Text("删除 \(count) 个会话", bundle: .module) }
                    }
                    .font(.headline)
                    .foregroundStyle(disabled ? Color.secondary : (dark ? Color.black : Color.white))
                    .frame(maxWidth: .infinity, minHeight: 48)
                    .background(disabled ? field : destructive, in: RoundedRectangle(cornerRadius: 13))
                    .contentShape(Rectangle())
                }
                .buttonStyle(.corptieShaped).disabled(disabled)
                .accessibilityIdentifier("session.cleanup.delete")
            }
        }.padding(.horizontal, 18).padding(.vertical, 12)
    }

    private func failureMessage(_ failure: TaskSessionCleanup.PreviewFailure) -> Text {
        switch failure {
        case .storeTimeout: Text(taskSessionCleanupReason("STORE_READ_TIMEOUT"))
        case .disconnected: Text("无法连接到项目所在主机。", bundle: .module)
        case .denied: Text("当前设备没有清理权限。", bundle: .module)
        case .update(let update): Text(update.message)
        case .incomplete: Text("未能完成检查，可从会话菜单查看删除影响。", bundle: .module)
        }
    }

    private func load() async {
        do {
            let client = try await open()
            var cursor: String?
            repeat {
                try Task.checkCancellation()
                let page = try await cleanup.page(scope, cursor: cursor, client: client, protected: protected)
                preview.append(page.items, completedOnly: scope.completedOnly)
                cursor = page.next
            } while cursor != nil
            loading = false
            while preview.isChecking {
                try await Task.sleep(for: .seconds(1))
                let changes = try await cleanup.updates(scope, preview: preview, client: client, protected: protected)
                try Task.checkCancellation()
                if !changes.isEmpty { try preview.apply(changes) }
            }
        } catch {
            guard !Task.isCancelled else { return }
            loading = false
            let issue = TaskSessionCleanup.PreviewFailure(error)
            failure = issue
            if issue.blocksSubmission {
                preview.selection = TaskSessionCleanupSelection()
            }
        }
    }
}

public extension TaskSessionCleanup.Notice {
    var completionMessage: String {
        if keptOccupiedWorktree { return "已删除会话。无法安全停止占用进程，已保留工作区和分支。" }
        if items.count == 1, let item = items.first, let reason = item.reason {
            if item.state == .retained { return "已保留会话。\(taskSessionCleanupReason(reason))" }
            if item.state == .attention { return "请核对删除结果。\(taskSessionCleanupReason(reason))" }
        }
        return "已删除 \(deleted) 个，保留 \(retained) 个" + (attention == 0 ? "" : "，需核对 \(attention) 个")
    }
}
