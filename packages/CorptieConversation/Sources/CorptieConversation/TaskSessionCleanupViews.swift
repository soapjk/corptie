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
    case "LOCAL_DRAFT": "有草稿或待发送的内容"
    case "TASK_NOT_FINISHED", "CHECKLIST_PENDING": "任务或清单尚未完成"
    case "SESSION_BUSY", "WAITING_INPUT", "START_IN_PROGRESS": "会话正在执行或等待处理"
    case "AUTOMATION_PENDING": "仍有关联的定时工作"
    case "ARTIFACT_ATTACHED": "有关联文档，请查看删除影响"
    case "RELATED_SESSIONS", "SHARED_WITH_ACTIVE_TASK": "有关联会话或子任务"
    case "TASK_BACKGROUND_WORK_RUNNING", "TASK_BACKGROUND_STOP_INCOMPLETE": "后台进程仍在使用工作区"
    case "TASK_BACKGROUND_IDENTITY_UNPROVEN", "TASK_BACKGROUND_INSPECTION_FAILED": "无法核实工作区的后台进程"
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
        @ViewBuilder pending: @escaping (TaskSessionCleanupUndo) -> Pending
    ) -> some View {
        modifier(CleanupRow(cleanup: cleanup, workerSessionID: workerSessionID, sessionID: sessionID, title: title, pending: pending))
    }
}

private struct CleanupRow<Pending: View>: ViewModifier {
    let cleanup: TaskSessionCleanup
    let workerSessionID: String?
    let sessionID: String?
    let title: String
    let pending: (TaskSessionCleanupUndo) -> Pending

    func body(content: Content) -> some View {
        if let window = cleanup.undoWindow(workerSessionID: workerSessionID, sessionID: sessionID) {
            // Preserve the exact height of variable-size cards and nested rows.
            content
                .disabled(true)
                .allowsHitTesting(false)
                .accessibilityHidden(true)
                .hidden()
                .background(Color.primary.opacity(0.065), in: RoundedRectangle(cornerRadius: 9))
                .overlay(alignment: .leading) {
                    pending(TaskSessionCleanupUndo(cleanup: cleanup, window: window, title: title))
                        .id(window.requestID)
                }
        } else {
            content
        }
    }
}

public struct TaskSessionCleanupUndo: View {
    let cleanup: TaskSessionCleanup
    let window: TaskSessionCleanup.UndoWindow
    let title: String
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.colorScheme) private var scheme
    @State private var expired = false

    public var body: some View {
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

public struct TaskSessionCleanupSheet: View {
    private let scope: TaskSessionCleanupScope
    private let cleanup: TaskSessionCleanup
    private let open: TaskSessionCleanup.OpenClient
    private let protected: TaskSessionCleanup.Protected
    private let submit: @MainActor ([TaskSessionCleanupItem]) -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var items: [TaskSessionCleanupItem] = []
    @State private var selected = Set<String>()
    @State private var verified = Set<String>()
    @State private var edited = false
    @State private var query = ""
    @State private var loading = true
    @State private var failed = false

    public init(scope: TaskSessionCleanupScope, cleanup: TaskSessionCleanup, open: @escaping TaskSessionCleanup.OpenClient,
                protected: @escaping TaskSessionCleanup.Protected, submit: @escaping @MainActor ([TaskSessionCleanupItem]) -> Void) {
        self.scope = scope
        self.cleanup = cleanup
        self.open = open
        self.protected = protected
        self.submit = submit
    }

    public var body: some View {
        let visible = items.filter { query.isEmpty || ($0.title ?? $0.id).localizedCaseInsensitiveContains(query) }
        let available = visible.filter { $0.state == .eligible && (!scope.automatic || verified.contains($0.id)) }
        let chosen = available.filter { selected.contains($0.id) }
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text(scope.automatic ? "清理已完成会话" : "批量删除任务会话").font(.headline)
                Spacer()
                if loading { ProgressView().controlSize(.small) }
            }
            TextField("按名称筛选", text: $query)
                .onChange(of: query) { _, _ in edited = true; selected.removeAll() }
            HStack {
                Text("已选 \(chosen.count) / \(available.count)").font(.callout)
                Spacer()
                Button("全选当前结果") { edited = true; selected = Set(available.prefix(500).map(\.id)) }
                    .buttonStyle(.corptieAction).disabled(available.isEmpty || available.count > 500)
                Button("清空") { edited = true; selected.removeAll() }
                    .buttonStyle(.corptieAction).disabled(selected.isEmpty && !loading)
            }
            List(selection: Binding(get: { selected }, set: { edited = true; selected = $0 })) {
                ForEach(visible) { item in
                    let waiting = scope.automatic && item.state == .eligible && !verified.contains(item.id)
                    HStack {
                        VStack(alignment: .leading, spacing: 3) {
                            Text(item.title ?? item.id).lineLimit(2)
                            if item.state == .retained {
                                Text(taskSessionCleanupReason(item.reason)).font(.caption).foregroundStyle(.secondary)
                            } else if waiting {
                                Text("正在核对工作区…").font(.caption).foregroundStyle(.secondary)
                            }
                        }
                        Spacer()
                        if item.pinned == true { Image(systemName: "pin").accessibilityLabel("已固定") }
                    }
                    .tag(item.id)
                    .selectionDisabled(waiting || item.state != .eligible)
                }
            }
            #if os(iOS)
            .environment(\.editMode, .constant(.active))
            #endif
            .listStyle(.plain)
            .overlay {
                if !loading && visible.isEmpty && !failed { Text("没有匹配的任务会话").foregroundStyle(.secondary) }
            }
            if failed { Text("未能完成检查，请确认主机版本、连接和权限。可从会话菜单查看删除影响。").font(.callout) }
            if available.count > 500 {
                Text("每次最多选择 500 个，请缩小选择范围。").font(.callout)
            }
            Text("将永久删除所选会话的历史及已合并的专属工作区和本地分支。有风险的会话会保留。5 秒内可在会话行撤销，打开撤销按钮的菜单可撤销本批。")
                .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            HStack {
                Button("取消") { dismiss() }.buttonStyle(.corptieAction).keyboardShortcut(.cancelAction)
                Spacer()
                Button("仅删除符合条件的会话", role: .destructive) {
                    dismiss()
                    submit(chosen)
                }
                .buttonStyle(.corptieAction)
                .disabled(chosen.isEmpty || chosen.count > 500)
            }
        }
        .padding(18)
        #if os(macOS)
        .frame(minWidth: 480, idealWidth: 540, minHeight: 410, idealHeight: 540)
        #endif
        .task { await load() }
    }

    private func load() async {
        defer { loading = false }
        do {
            let client = try await open()
            var cursor: String?
            repeat {
                try Task.checkCancellation()
                let page = try await cleanup.page(scope, cursor: cursor, client: client, protected: protected)
                let offset = items.count
                items += page.items
                cursor = page.next
                guard scope.automatic else { continue }
                let eligible = page.items.indices.filter { page.items[$0].state == .eligible }
                for start in stride(from: 0, to: eligible.count, by: 6) {
                    try Task.checkCancellation()
                    let indices = eligible[start..<min(start + 6, eligible.count)]
                    let results = try await cleanup.preview(scope.projectId, items: indices.map { page.items[$0] },
                                                            client: client, verify: true)
                    for (index, item) in zip(indices, results) {
                        items[offset + index] = item
                        verified.insert(item.id)
                        if !edited && item.state == .eligible && item.pinned == false && selected.count < 500 {
                            selected.insert(item.id)
                        }
                    }
                }
            } while cursor != nil
        } catch { failed = !Task.isCancelled }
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

public struct TaskSessionCleanupNotices: View {
    let cleanup: TaskSessionCleanup
    @State private var expandedID: String?
    public init(cleanup: TaskSessionCleanup) { self.cleanup = cleanup }

    public var body: some View {
        let notices = cleanup.notices.filter { $0.phase != .reversible }
        if !notices.isEmpty {
            ScrollView {
                LazyVStack(spacing: 6) {
                    ForEach(notices) { notice in
                        VStack(alignment: .leading, spacing: 6) {
                            HStack(spacing: 8) {
                                Text(message(notice)).font(.callout).lineLimit(3)
                                Spacer(minLength: 0)
                                if notice.phase == .finished {
                                    if notice.retained + notice.attention > 0 {
                                        Button(expandedID == notice.id ? "收起" : "查看原因") {
                                            expandedID = expandedID == notice.id ? nil : notice.id
                                        }.buttonStyle(.corptieAction)
                                    }
                                    Button { cleanup.dismiss(notice.id) } label: {
                                        Image(systemName: "xmark").accessibilityLabel("关闭")
                                    }.buttonStyle(.corptieAction)
                                }
                            }
                            if expandedID == notice.id {
                                ForEach(notice.items.filter { $0.state != .deleted }) { item in
                                    Text("\(item.title ?? item.id) · \(taskSessionCleanupReason(item.reason))")
                                        .font(.caption).fixedSize(horizontal: false, vertical: true)
                                }
                            }
                        }
                        .padding(10).background(.regularMaterial, in: RoundedRectangle(cornerRadius: 9))
                    }
                }
            }
            .scrollBounceBehavior(.basedOnSize)
            .frame(maxWidth: 380, maxHeight: expandedID != nil ? 310 : CGFloat(min(notices.count, 3)) * 88)
            .padding(8)
        }
    }

    private func message(_ notice: TaskSessionCleanup.Notice) -> String {
        let count = notice.items.count
        switch notice.phase {
        case .reversible, .processing: return "正在后台清理 · 已处理 \(notice.deleted + notice.retained + notice.attention) / \(count)"
        case .reconciling: return "提交结果待确认，正在查询回执"
        case .finished: return notice.completionMessage
        }
    }
}
