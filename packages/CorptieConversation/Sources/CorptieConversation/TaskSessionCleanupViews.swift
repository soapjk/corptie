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
    case "CLEANUP_PENDING_REVIEW": "正在批量评估是否需要保留"
    case "CLEANUP_REVIEW_UNAVAILABLE": "后台评估未完成，已保留会话"
    case "CLEANUP_RETAIN": "模型建议保留"
    case "CLEANUP_MERGE_REQUIRED": "缺少合入项目维护分支的成功记录"
    case "CLEANUP_GRACE": "距上次任务活动不足 30 分钟"
    case "CLEANUP_DEVICE_PROTECTION": "尚未收到所有设备的无草稿确认"
    case "STORE_READ_TIMEOUT": String(localized: "主机读取会话数据超时，未完成清理检查。", bundle: .module)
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
    @State private var failure: TaskSessionCleanup.PreviewFailure?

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
        let available = visible.filter { scope.canSelect($0, verified: verified, failure: failure) }
        let chosen = available.filter { selected.contains($0.id) }
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text(scope.completedOnly ? "清理已完成会话" : "批量删除任务会话").font(.headline)
                Spacer()
                if loading { ProgressView().controlSize(.small) }
            }
            TextField("按名称筛选", text: $query)
                .onChange(of: query) { _, _ in edited = true; selected.removeAll() }
            HStack {
                Group {
                    if !available.isEmpty {
                        Text("已选 \(chosen.count) / \(available.count)")
                    } else if loading {
                        Text("正在检查会话…", bundle: .module)
                    } else if failure == nil && scope.completedOnly && query.isEmpty {
                        Text("当前没有符合清理条件的会话", bundle: .module)
                    }
                }
                .font(.callout)
                Spacer()
                Button("全选当前结果") { edited = true; selected = Set(available.prefix(500).map(\.id)) }
                    .buttonStyle(.corptieAction).disabled(available.isEmpty || available.count > 500)
                Button("清空") { edited = true; selected.removeAll() }
                    .buttonStyle(.corptieAction).disabled(selected.isEmpty && !loading)
            }
            List(selection: Binding(get: { selected }, set: { edited = true; selected = $0 })) {
                ForEach(visible) { item in
                    let selectable = scope.canSelect(item, verified: verified, failure: failure)
                    let waiting = item.state == .eligible && !selectable
                    HStack {
                        VStack(alignment: .leading, spacing: 3) {
                            Text(item.title ?? item.id).lineLimit(2)
                            if failure != nil && (waiting || item.waitingForReview || item.waitingForDevices) {
                                Text("未完成检查，已保留会话", bundle: .module).font(.caption).foregroundStyle(.secondary)
                            } else if let reason = item.reviewReason, item.state == .eligible && !waiting || item.reason == "CLEANUP_RETAIN" {
                                Text(verbatim: reason).font(.caption).foregroundStyle(.secondary).lineLimit(3)
                            } else if item.state == .retained {
                                Text(taskSessionCleanupReason(item.reason)).font(.caption).foregroundStyle(.secondary)
                            } else if waiting {
                                Text("正在核对工作区…").font(.caption).foregroundStyle(.secondary)
                            }
                        }
                        Spacer()
                        if item.pinned == true { Image(systemName: "pin").accessibilityLabel("已固定") }
                    }
                    .tag(item.id)
                    .selectionDisabled(!selectable)
                }
            }
            #if os(iOS)
            .environment(\.editMode, .constant(.active))
            #endif
            .listStyle(.plain)
            .overlay {
                if !loading && visible.isEmpty && failure == nil && (!scope.completedOnly || !query.isEmpty) {
                    Text("没有匹配的任务会话").foregroundStyle(.secondary)
                }
            }
            if let failure { failureMessage(failure).font(.callout) }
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

    private func failureMessage(_ failure: TaskSessionCleanup.PreviewFailure) -> Text {
        switch failure {
        case .storeTimeout: Text(taskSessionCleanupReason("STORE_READ_TIMEOUT"))
        case .disconnected: Text("无法连接到项目所在主机。", bundle: .module)
        case .denied: Text("当前设备没有清理权限。", bundle: .module)
        case .update(let update): Text(update.message)
        case .incomplete: Text("未能完成检查，可从会话菜单查看删除影响。", bundle: .module)
        }
    }

    private func refresh(_ indices: [Int], client: TaskSessionCleanupClient) async throws {
        for start in stride(from: 0, to: indices.count, by: 6) {
            try Task.checkCancellation()
            let batch = indices[start..<min(start + 6, indices.count)]
            let results = try await cleanup.previewCompleted(scope.projectId, items: batch.map { items[$0] },
                                                             client: client, protected: protected)
            try Task.checkCancellation()
            for (index, item) in zip(batch, results) {
                items[index] = item
                if item.state == .eligible {
                    verified.insert(item.id)
                    if !edited && item.pinned == false && selected.count < 500 { selected.insert(item.id) }
                }
            }
        }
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
                guard scope.completedOnly else { continue }
                try await refresh((offset..<items.count).filter { items[$0].state == .eligible }, client: client)
            } while cursor != nil
            guard scope.completedOnly else { return }
            // Join the host's in-flight reviews and allow one background
            // draft-monitor cycle for the other devices. Never reopen a page.
            var pending = items.indices.filter { items[$0].waitingForReview || items[$0].waitingForDevices }
            var delay = 2
            var deviceDeadline = ContinuousClock.now.advanced(by: .seconds(40))
            while !pending.isEmpty {
                try await Task.sleep(for: .seconds(delay))
                try await refresh(pending, client: client)
                if pending.contains(where: { items[$0].waitingForReview }) {
                    deviceDeadline = ContinuousClock.now.advanced(by: .seconds(40))
                }
                pending = pending.filter {
                    items[$0].waitingForReview || (items[$0].waitingForDevices && ContinuousClock.now < deviceDeadline)
                }
                delay = min(delay * 2, 8)
            }
        } catch {
            guard !Task.isCancelled else { return }
            let issue = TaskSessionCleanup.PreviewFailure(error)
            failure = issue
            if issue.blocksSubmission {
                selected.removeAll()
                verified.removeAll()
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
