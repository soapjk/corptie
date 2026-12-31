import SwiftUI
import CorptieClientCore
import CorptieConversation

private struct PadWorktreeLocalStateTarget: Identifiable {
    let repositoryID: String
    let worktree: ClientManagedWorktree
    var id: String { "\(repositoryID):\(worktree.worktreeId)" }
}

private struct PadPendingGitOperation: Identifiable {
    let worktree: ClientManagedWorktree
    let action: String
    var id: String { "\(worktree.worktreeId):\(action)" }
}

private struct PadWorktreeLocalStateSheet: View {
    let repositoryID: String
    let worktree: ClientManagedWorktree
    let connection: PadConnection
    @Environment(\.dismiss) private var dismiss
    @State private var state: ClientProjectLocalState?
    @State private var error: String?

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Text(worktree.path).font(.caption).textSelection(.enabled)
                    Text(state?.titleKey ?? (error == nil ? PadL10n("正在检查本地目录…") : PadL10n("本地目录需要检查")))
                    if let error { Text(error).font(.caption).foregroundStyle(.secondary) }
                }
                Section {
                    Button("修复本地目录") {
                        let expectedScope = connection.operationScope
                        dismiss()
                        Task {
                            do {
                                let api = ClientWorktreeAPI(transport: try await connection.transport())
                                _ = try await api.localState(repositoryId: repositoryID, worktreeId: worktree.worktreeId, repair: true)
                                connection.operationNotifications.complete(.init(category: .environment, outcome: .succeeded,
                                    name: "修复本地目录", repositoryID: repositoryID, worktreeID: worktree.worktreeId), expectedScope: expectedScope)
                            } catch {
                                connection.operationNotifications.complete(.init(category: .environment, outcome: .unconfirmed,
                                    name: "修复本地目录", summary: error.localizedDescription,
                                    repositoryID: repositoryID, worktreeID: worktree.worktreeId), expectedScope: expectedScope)
                            }
                        }
                    }
                    .corptieFormRow()
                    .disabled(!connection.canOperate || !connection.connected || !connection.networkAvailable || state?.isReady == true || (state == nil && error == nil))
                    .accessibilityIdentifier("worktree.local-state.repair")
                }
            }
            .worktreeTitleBar(PadL10n("检查本地目录"))
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("关闭") { dismiss() }.buttonStyle(.corptieInline) } }
            .task {
                do {
                    let api = ClientWorktreeAPI(transport: try await connection.transport())
                    state = try await api.localState(repositoryId: repositoryID, worktreeId: worktree.worktreeId)
                } catch is CancellationError { }
                catch { self.error = error.localizedDescription }
            }
        }
    }
}

struct PadWorktreeManagementView: View {
    let repository: ClientControlItem
    let connection: PadConnection
    @Bindable var manager: PadWorktreeStore
    let openSession: (String) -> Void
    let host: PadWorkspaceDevice
    let hostIcon: DeviceIcon
    let columnWidth: PadWorkspaceColumnWidth?
    let chooseRepository: () -> Void
    @State private var showingDetail = false
    @State private var operationDraft: PadWorktreeOperationDraft?
    @State private var pendingDelete: ClientManagedWorktree?
    @State private var localStateWorktree: PadWorktreeLocalStateTarget?
    @State private var markdownJob: ClientWorktreeJob?
    @State private var processingTarget: ConflictProcessingTarget?
    @State private var stopJobID: String?
    @State private var stopAfterRollbackDismissal: String?
    @State private var rollbackJob: ClientWorktreeJob?
    @State private var pendingGitOperation: PadPendingGitOperation?
    @State private var confirmingStop = false
    @State private var pendingCleanup: [ClientManagedWorktree] = []
    @State private var pendingBranchReview: WorktreeBranchReview?
    @State private var branchReviewOwner: String?
    @State private var loadingBranches = false
    @State private var branchOptions: PadBranchOptions?
    @State private var scannedMainRepository: ClientManagedGitRepository?
    @State private var scanningMainRepository = false
    @State private var planScope: PadWorktreePlanScope?
    @State private var showingJobReview = false
    @State private var preparedCandidate: ClientIntegrationCandidate?
    @State private var planSheetDismissed = true
    @State private var reviewAfterPlanDismissal = false
    @State private var searching = false
    @State private var switchingWorktree = false
    @State private var showService = false
    @State private var showInfo = false
    @State private var showJob = false
    @State private var cancelingJob: ClientWorktreeJob?
    @State private var showIssue = false
    @State private var pendingPush: ClientManagedWorktree?
    @State private var expandedFiles = false
    #if os(iOS)
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    #endif

    private var blocked: Bool {
        manager.planning || manager.jobBusy || manager.serviceBusy || !manager.busyWorktreeIDs.isEmpty
            || scanningMainRepository || loadingBranches
    }

    private var canWrite: Bool {
        connection.connected && connection.networkAvailable && connection.canOperate
            && manager.detail?.repository.id == repository.id
    }

    private var hasLiveJob: Bool {
        manager.visibleJob.map { $0.status != "completed" } ?? false
    }

    private var navigation: some View {
        GeometryReader { proxy in
            let layout = columns(width: proxy.size.width)
            NavigationStack {
                root(layout)
                    .navigationDestination(isPresented: Binding(
                        get: { layout == nil && showingDetail },
                        set: { if layout == nil { showingDetail = $0 } }
                    )) {
                        selectedDetail(wide: false)
                            .toolbar {
                                ToolbarItem(placement: .principal) { projectButton }
                                ToolbarItem(placement: .primaryAction) { treeMenu }
                            }
                            #if os(iOS)
                            .navigationBarTitleDisplayMode(.inline)
                            #endif
                    }
                    .navigationDestination(isPresented: $showJob) {
                        jobPage
                    }
            }
        }
        .onChange(of: manager.detail?.repository.id, initial: true) { _, id in
            #if os(iOS)
            if !connection.additionalHost { PadNotificationManager.shared.visibleOperationRepositoryID = id }
            #endif
        }
        .onChange(of: manager.visibleJob?.id, initial: true) { _, id in
            #if os(iOS)
            if !connection.additionalHost { PadNotificationManager.shared.visibleOperationJobID = id }
            #endif
        }
        .task(id: connection.connected && connection.networkAvailable ? repository : nil) {
            guard connection.connected && connection.networkAvailable else { return }
            let requested = manager.pendingNotificationWorktreeID
            let jobID = manager.pendingNotificationJobID
            await manager.load(repository.id, connection: connection)
            guard !Task.isCancelled, manager.detail?.repository.id == repository.id else { return }
            if let requested, manager.selectedWorktreeID == requested { showingDetail = true }
            if let jobID, manager.visibleJob?.id == jobID { showJob = true }
        }
        .onChange(of: manager.selectedWorktreeID) { _, _ in expandedFiles = false }
        .onChange(of: manager.pendingNotificationWorktreeID) { _, id in
            guard let id, manager.detail?.repository.id == repository.id,
                  manager.detail?.inventory.worktrees.contains(where: { $0.id == id && $0.availability != "missing" }) == true else { return }
            manager.pendingNotificationWorktreeID = nil
            chooseTree(id)
        }
        .onChange(of: manager.pendingNotificationJobID) { _, id in
            guard let id, manager.detail?.repository.id == repository.id else { return }
            Task {
                if manager.visibleJob?.id != id { await manager.load(repository.id, connection: connection) }
                if manager.visibleJob?.id == id {
                    manager.pendingNotificationJobID = nil
                    showJob = true
                }
            }
        }
    }

    private var browsing: some View {
        navigation
        .sheet(isPresented: $switchingWorktree) {
            NavigationStack {
                if let detail = manager.detail, detail.repository.id == repository.id {
                    PadWorktreeIndex(inventory: detail.inventory, selectedID: manager.selectedWorktreeID,
                        busyIDs: manager.busyWorktreeIDs, searching: .constant(true), switching: true, select: chooseTree)
                        .worktreeTitleBar(PadL10n("切换工作树"))
                        .toolbar { closeButton { switchingWorktree = false } }
                }
            }
        }
        .sheet(isPresented: $showService) {
            NavigationStack {
                ScrollView {
                    operationDetails
                    if let service = manager.service {
                        serviceCard(service).padding().disabled(!canWrite || manager.serviceBusy)
                        if manager.serviceBusy { ProgressView() }
                        if let error = manager.errorMessage { WorktreeErrorDetailsView(error).padding() }
                    } else { ContentUnavailableView("开发服务不可用", systemImage: "server.rack") }
                }
                .worktreeTitleBar(PadL10n("开发服务"))
                .toolbar { closeButton { showService = false } }
            }
        }
        .sheet(isPresented: $showInfo) {
            NavigationStack {
                ScrollView {
                    if let tree = manager.selectedWorktree { information(tree).padding() }
                }
                .worktreeTitleBar(PadL10n("工作树信息"))
                .toolbar { closeButton { showInfo = false } }
            }
        }
    }

    private var branchOperations: some View {
        browsing
        .confirmationDialog("推送到 GitHub", isPresented: Binding(get: { pendingPush != nil },
            set: { if !$0 { pendingPush = nil } }), titleVisibility: .visible, presenting: pendingPush) { tree in
            Button("确认推送") {
                Task { await manager.push(tree, connection: connection) }
            }.disabled(!canWrite || manager.selectedWorktreeID != tree.id || blocked)
            Button("取消", role: .cancel) {}
        } message: { tree in
            Text("\(tree.branchName ?? tree.path)\n→ \((manager.pushStatuses[tree.id] ?? tree.gitHubPush)?.destinationUrl ?? repository.name)")
        }
        .onChange(of: connection.automationNotificationScope) { _, _ in pendingBranchReview = nil }
        .onChange(of: repository.id) { _, _ in pendingBranchReview = nil }
        .sheet(item: $pendingBranchReview) { review in
            let owner = branchReviewOwner
            WorktreeBranchReviewView(review: review, canDelete: canWrite
                && manager.detail?.repository.id == review.repositoryID && connection.automationNotificationScope == owner
                && !manager.jobBusy && !manager.planning && (manager.visibleJob == nil || manager.visibleJob?.status == "completed")) { request in
                guard let owner else { return }
                Task { await manager.deleteMergedBranches(request, repositoryID: review.repositoryID, owner: owner, connection: connection) }
            }
        }
        .sheet(item: $processingTarget) { PadConflictProcessingPanel(target: $0, connection: connection) }
        .sheet(item: $operationDraft) { draft in
            PadWorktreeOperationSheet(draft: draft, mainBranch: manager.detail?.inventory.mainBranch ?? PadL10n("主分支"),
                canExecute: canWrite && !blocked && !hasLiveJob && manager.selectedWorktreeID == draft.worktree.id,
                generateMessage: {
                    let api = ClientWorktreeAPI(transport: try await connection.transport())
                    return try await api.commitMessage(repositoryId: repository.id, worktreeId: draft.worktree.worktreeId)
                }) { confirmed in
                guard canWrite, !blocked, !hasLiveJob, manager.selectedWorktreeID == confirmed.worktree.id else { return }
                Task { await manager.execute(confirmed, connection: connection) }
            }
        }
        .sheet(item: $localStateWorktree) { target in
            PadWorktreeLocalStateSheet(repositoryID: target.repositoryID, worktree: target.worktree, connection: connection)
        }
        .sheet(item: $markdownJob) { target in
            PadWorktreeMarkdownSheet(jobID: target.id, manager: manager, connection: connection)
        }
    }

    private var jobRecovery: some View {
        branchOperations
        .confirmationDialog("取消任务？", isPresented: Binding(
            get: { cancelingJob != nil }, set: { if !$0 { cancelingJob = nil } }
        ), titleVisibility: .visible, presenting: cancelingJob) { job in
            Button("取消任务", role: .destructive) {
                Task {
                    guard manager.visibleJob?.id == job.id, manager.job?.id == job.id, canWrite else { return }
                    await manager.jobAction("cancel", reviewedJob: job.status == "awaiting_confirmation" ? job : nil,
                                            connection: connection)
                }
            }
            Button("返回", role: .cancel) {}
        } message: { job in
            Text(job.plan.targetBranchName ?? job.plan.mainPath)
        }
        .modifier(WorktreeIntegrationCancellationDialog(jobID: $stopJobID) { id in
            guard canWrite, manager.visibleJob?.id == id else { return }
            Task { await manager.jobAction("cancel", expectedStopID: id, connection: connection) }
        })
        .sheet(item: $rollbackJob, onDismiss: {
            if let id = stopAfterRollbackDismissal {
                stopAfterRollbackDismissal = nil
                stopJobID = id
            }
        }) { selected in
            WorktreeRollbackReviewView(phase: manager.visibleJob?.id == selected.id ? manager.visibleJob?.phase : nil, prepare: {
                try await manager.prepareRollback(jobID: selected.id, connection: connection)
            }, confirm: { reviewID, discardChanges, includeAdditional in
                try await manager.confirmRollback(jobID: selected.id, reviewID: reviewID,
                    discardChanges: discardChanges, includeAdditionalCommits: includeAdditional, connection: connection)
            }, resume: {
                guard manager.visibleJob?.id == selected.id,
                      await manager.jobAction("resume", connection: connection) else {
                    throw NSError(domain: "CorptieWorktree", code: 1,
                        userInfo: [NSLocalizedDescriptionKey: manager.errorMessage ?? "任务已变化，请返回当前任务。"])
                }
            }, requestStop: manager.visibleJob?.id == selected.id && manager.visibleJob?.canStopKeepingMerges == true ? {
                stopAfterRollbackDismissal = selected.id
            } : nil)
        }
        .confirmationDialog("处理当前 Git 操作", isPresented: Binding(
            get: { pendingGitOperation != nil }, set: { if !$0 { pendingGitOperation = nil } }
        ), titleVisibility: .visible, presenting: pendingGitOperation) { request in
            Button(request.action == "abort" ? PadL10n("中止 Git 操作") : PadL10n("继续 Git 操作"),
                   role: request.action == "abort" ? .destructive : nil) {
                pendingGitOperation = nil
                Task { await manager.recoverGitOperation(request.worktree, action: request.action, connection: connection) }
            }
            Button("返回", role: .cancel) {}
        } message: { request in
            Text("\(request.worktree.branchName ?? request.worktree.path)\n" + (request.action == "abort"
                ? "中止当前未完成的 Git 操作会撤销该操作中的冲突解决修改。此操作不会撤销此前已经完成的其他合并。"
                : "请先解决并暂存所有冲突。完成后可回到集成任务继续验证。"))
        }
    }

    private var planning: some View {
        jobRecovery
        .sheet(item: $planScope, onDismiss: {
            scannedMainRepository = nil
            branchOptions = nil
            planSheetDismissed = true
            if reviewAfterPlanDismissal {
                reviewAfterPlanDismissal = false
                showingJobReview = true
            }
        }) { scope in
            if scope == .main, let inventory = scannedMainRepository, let branchOptions {
                PadBranchIntegrationFlow(inventory: inventory, options: branchOptions, connection: connection, manager: manager)
            } else if let inventory = manager.detail?.inventory {
                PadWorktreePlanSheet(inventory: inventory, scope: scope) { operation, sources, target in
                    Task {
                        guard let candidate = await manager.prepareCandidate(connection: connection, request: {
                            try ClientWorktreePlanRequest(operation: operation, sources: sources, target: target)
                        }) else { return }
                        preparedCandidate = candidate
                        if planSheetDismissed { showingJobReview = true }
                        else { reviewAfterPlanDismissal = true }
                    }
                }
                .onAppear { planSheetDismissed = false }
            }
        }
        .sheet(isPresented: $showingJobReview, onDismiss: { preparedCandidate = nil }) {
            if let preparedCandidate {
                PadCandidateReview(candidate: preparedCandidate, connection: connection, manager: manager)
            } else if let job = manager.visibleJob {
                existingReview(job)
                    .id([job.id, job.planFingerprint])
            }
        }
    }

    private func existingReview(_ job: ClientWorktreeJob) -> some View {
        let awaiting = canWrite && job.status == "awaiting_confirmation"
        let cancel: (() async -> Bool)?
        if awaiting && job.canCancel {
            cancel = { await manager.jobAction("cancel", reviewedJob: job, connection: connection) }
        } else {
            cancel = nil
        }
        return PadWorktreeJobReview(plan: job.plan, canExecute: awaiting && job.supports("confirm"),
            failure: manager.errorMessage, confirm: { decisions in
                await manager.jobAction("confirm", decisions: decisions, reviewedJob: job, connection: connection)
            }, cancel: cancel)
    }

    private var showingCleanup: Binding<Bool> {
        Binding(get: { !pendingCleanup.isEmpty }, set: { if !$0 { pendingCleanup = [] } })
    }

    private var cleanup: some View {
        planning
        .confirmationDialog(pendingDelete?.isStaleRegistration == true ? PadL10n("清理失效登记？") : PadL10n("删除 Worktree？"), isPresented: Binding(
            get: { pendingDelete != nil }, set: { if !$0 { pendingDelete = nil } }
        ), titleVisibility: .visible) {
            if let worktree = pendingDelete {
                Button(worktree.isStaleRegistration ? PadL10n("清理失效登记") : PadL10n("删除 Worktree 与本地分支"), role: .destructive) {
                    guard canWrite, !hasLiveJob, !blocked, manager.selectedWorktreeID == worktree.id else { return }
                    pendingDelete = nil
                    Task { await manager.delete(worktree, connection: connection) }
                }
            }
            Button("取消", role: .cancel) { pendingDelete = nil }
        } message: {
            if let pendingDelete {
                if pendingDelete.isStaleRegistration {
                    Text(PadL10n("仅清理 Git 登记，保留本地分支。") + "\n" + pendingDelete.path)
                } else {
                    Text("\(pendingDelete.branchLabel)\n\(pendingDelete.path)\n" + PadL10n("不会执行远程 Git 推送，也不会删除 GitHub 上的分支。"))
                }
            }
        }
        .sheet(isPresented: showingCleanup) {
            PadWorktreeCleanupSheet(targets: pendingCleanup, canDelete: canWrite && !blocked && !hasLiveJob) { targets in
                Task { await manager.cleanup(targets, connection: connection) }
            }
        }
    }

    var body: some View {
        cleanup
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if let error = manager.errorMessage {
                HStack(spacing: 8) {
                    Button { showIssue = true } label: {
                        Label(error.components(separatedBy: "\n").first ?? error, systemImage: "exclamationmark.triangle")
                            .font(.footnote).foregroundStyle(.red).multilineTextAlignment(.leading)
                            .lineLimit(2).frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                    }.buttonStyle(.corptieRow).accessibilityHint("查看错误详情")
                    Button { manager.errorMessage = nil } label: {
                        Image(systemName: "xmark").frame(width: 44, height: 44)
                    }.buttonStyle(.corptieInline).accessibilityLabel("关闭")
                }.padding(.horizontal).background(.background)
            }
        }
        .sheet(isPresented: $showIssue) {
            NavigationStack {
                ScrollView {
                    if let error = manager.errorMessage { WorktreeErrorDetailsView(error).padding() }
                }
                .worktreeTitleBar(PadL10n("Worktree 操作失败"))
                .toolbar { closeButton { showIssue = false } }
            }
        }
    }

    @ViewBuilder private var operationDetails: some View {
        if let message = manager.notice {
            HStack(alignment: .top) {
                Text(message).font(.footnote).textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Button { manager.notice = nil } label: {
                    Image(systemName: "xmark").frame(width: 44, height: 44)
                }
                .buttonStyle(.corptieInline)
                .accessibilityLabel("关闭")
            }.padding(.horizontal)
        }
    }

    private func columns(width: CGFloat) -> PadWorkspaceLayoutPolicy.Columns? {
        #if os(iOS)
        guard UIDevice.current.userInterfaceIdiom == .pad else { return nil }
        return PadWorkspaceLayoutPolicy.columns(isRegularWidth: horizontalSizeClass == .regular, width: width)
        #else
        return PadWorkspaceLayoutPolicy.columns(isRegularWidth: true, width: width)
        #endif
    }

    @ViewBuilder private func root(_ layout: PadWorkspaceLayoutPolicy.Columns?) -> some View {
        if let layout {
            HStack(spacing: 0) {
                VStack(spacing: 0) {
                    HStack(spacing: 8) {
                        searchButton
                        Spacer(minLength: 0)
                        projectButton
                        Spacer(minLength: 0)
                        repositoryMenu
                    }.padding(.horizontal, 12).padding(.vertical, 8)
                    index(wide: true)
                }
                .worktreeColumn(layout: layout, width: columnWidth)
                .background(.primary.opacity(0.025))
                if let columnWidth { PadWorkspaceDivider(layout: layout, width: columnWidth) }
                else { Divider() }
                VStack(spacing: 0) {
                    HStack {
                        Text("工作树详情").font(.headline)
                        Spacer()
                        treeMenu
                    }.padding(.horizontal).padding(.vertical, 8)
                    selectedDetail(wide: true)
                }.frame(maxWidth: .infinity)
            }
            #if os(iOS)
            .toolbar(.hidden, for: .navigationBar)
            #endif
        } else {
            index(wide: false)
                .toolbar {
                    ToolbarItem(placement: .navigation) { searchButton }
                    ToolbarItem(placement: .principal) { projectButton }
                    ToolbarItem(placement: .primaryAction) { repositoryMenu }
                }
                #if os(iOS)
                .navigationBarTitleDisplayMode(.inline)
                #endif
        }
    }

    private func closeButton(_ action: @escaping () -> Void) -> some ToolbarContent {
        ToolbarItem(placement: .cancellationAction) {
            Button("关闭", systemImage: "xmark", action: action)
                .labelStyle(.iconOnly).buttonStyle(.corptieInline)
        }
    }

    private var projectButton: some View {
        Button(action: chooseRepository) {
            HStack(spacing: 8) {
                ObjectiveAvatarView(objectiveID: repository.id, name: repository.name, size: 32, style: .appIcon)
                VStack(alignment: .leading, spacing: 1) {
                    HStack(spacing: 4) {
                        Text(repository.name).font(.headline).lineLimit(1).truncationMode(.middle)
                        Image(systemName: "chevron.down").font(.caption2.weight(.semibold))
                    }
                    HStack(spacing: 4) {
                        if connection.additionalHost { DeviceBadge(id: host.id, icon: hostIcon, side: 13) }
                        Text(host.name).lineLimit(1).truncationMode(.middle)
                    }.font(.caption).foregroundStyle(.secondary)
                }
            }.frame(minHeight: 38)
        }
        .buttonStyle(.corptieAttribute)
        .accessibilityLabel("切换项目")
        .accessibilityValue("\(repository.name) · \(host.name)")
        .accessibilityIdentifier("worktree.project")
        .disabled(blocked)
    }

    private var searchButton: some View {
        Button { searching.toggle() } label: {
            Image(systemName: searching ? "xmark" : "magnifyingglass").frame(width: 44, height: 44)
        }
        .buttonStyle(.corptieInline)
        .accessibilityLabel(searching ? PadL10n("关闭搜索") : PadL10n("搜索工作树"))
        .accessibilityIdentifier("worktree.search.toggle")
    }

    @ViewBuilder private func index(wide: Bool) -> some View {
        if let detail = manager.detail, detail.repository.id == repository.id {
            PadWorktreeIndex(inventory: detail.inventory, selectedID: wide ? manager.selectedWorktreeID : nil,
                             busyIDs: manager.busyWorktreeIDs, searching: $searching, select: chooseTree)
                .refreshable { await manager.load(repository.id, connection: connection, force: true) }
                .safeAreaInset(edge: .top, spacing: 0) { operationDetails }
                .safeAreaInset(edge: .bottom, spacing: 0) { integrationActions(detail.inventory) }
        } else if manager.loading {
            ProgressView("正在读取 Worktree…").frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            ContentUnavailableView {
                Label("无法读取仓库", systemImage: "externaldrive.badge.exclamationmark")
            } actions: {
                Button("重新读取", systemImage: "arrow.clockwise", action: reload)
                    .buttonStyle(.corptieAction).disabled(!connection.connected || !connection.networkAvailable)
            }
        }
    }

    private func chooseTree(_ id: String) {
        switchingWorktree = false
        if manager.selectedWorktreeID != id {
            manager.selectedWorktreeID = id
            Task { await manager.refreshPushStatus(id, connection: connection) }
        }
        showingDetail = true
    }

    private func reload() {
        Task { await manager.load(repository.id, connection: connection, force: true) }
    }

    private var treeMenu: some View {
        Menu {
            Button("目录与版本", systemImage: "info.circle") { showInfo = true }
            if let tree = manager.selectedWorktree {
                Button("检查本地目录", systemImage: "folder.badge.gearshape") {
                    localStateWorktree = .init(repositoryID: repository.id, worktree: tree)
                }
                .disabled(!connection.connected || !connection.networkAvailable || tree.availability != "available")
                .accessibilityIdentifier("worktree.local-state.inspect")
                Button("刷新工作树", systemImage: "arrow.clockwise", action: reload)
                    .disabled(manager.loading || !connection.connected || !connection.networkAvailable)
                if !tree.isMaintenanceRoot {
                    Divider()
                    Button(tree.isStaleRegistration ? PadL10n("清理失效登记") : PadL10n("删除 Worktree 与本地分支"),
                           systemImage: "trash", role: .destructive) {
                        if let reason = deletionBlocker(tree) { manager.errorMessage = reason }
                        else { pendingDelete = tree }
                    }.disabled(!canWrite || hasLiveJob)
                }
            }
        } label: {
            Image(systemName: "ellipsis").frame(width: 44, height: 44)
        }
        .corptieIconMenuStyle()
        .accessibilityLabel("工作树操作")
        .accessibilityIdentifier("worktree.actions")
        .disabled(manager.selectedWorktree == nil || blocked)
    }

    private var repositoryMenu: some View {
        Menu {
            if manager.visibleJob != nil {
                Button("集成任务", systemImage: "clock") { showJob = true }
            }
            if manager.service != nil {
                Button("开发服务", systemImage: "server.rack") { showService = true }
            }
            Button("刷新工作树", systemImage: "arrow.clockwise", action: reload).disabled(manager.loading)
            Divider()
            Button("未检出的本地分支…", systemImage: "arrow.triangle.branch") {
                let owner = connection.automationNotificationScope
                loadingBranches = true
                Task {
                    defer { loadingBranches = false }
                    do {
                        let api = ClientWorktreeAPI(transport: try await connection.transport())
                        guard owner == connection.automationNotificationScope else { return }
                        let branches = try await api.branches(repository.id)
                        guard owner == connection.automationNotificationScope,
                              manager.detail?.repository.id == repository.id else { return }
                        branchReviewOwner = owner
                        pendingBranchReview = WorktreeBranchReview(repositoryID: repository.id,
                            repositoryName: repository.name, branches: branches)
                    } catch is CancellationError {}
                    catch {
                        if owner == connection.automationNotificationScope, manager.detail?.repository.id == repository.id {
                            manager.errorMessage = PadWorktreeFailure.describe(error, stage: "读取本地分支")
                        }
                    }
                }
            }.disabled(loadingBranches || !connection.connected || !connection.networkAvailable)
                .accessibilityIdentifier("worktree.branches.review")
            Button("其他分支操作…", systemImage: "arrow.triangle.branch") { planScope = .custom }
                .disabled(!canWrite || hasLiveJob || blocked)
            if canWrite, !hasLiveJob, let targets = manager.detail?.inventory.worktrees.filter({ $0.isStaleRegistration && deletionBlocker($0) == nil }), !targets.isEmpty {
                Button("清理 \(targets.count) 个失效登记", systemImage: "trash", role: .destructive) { pendingCleanup = targets }
            }
            if canWrite, !hasLiveJob, let targets = cleanupTargets, !targets.isEmpty {
                Button("清理 \(targets.count) 个已合并 Worktree", systemImage: "trash", role: .destructive) {
                    pendingCleanup = targets
                }
            }
        } label: {
            if manager.loading || manager.planning || loadingBranches {
                ProgressView().controlSize(.small).frame(width: 44, height: 44)
            } else {
                Image(systemName: "ellipsis").frame(width: 44, height: 44)
            }
        }
        .corptieIconMenuStyle()
        .accessibilityLabel("仓库管理")
        .accessibilityIdentifier("worktree.manage")
        .disabled(manager.detail?.repository.id != repository.id || blocked)
    }

    private func integrationActions(_ inventory: ClientManagedGitRepository) -> some View {
        let active = hasLiveJob ? manager.visibleJob : nil
        let target = active?.plan.targetBranchName ?? inventory.worktrees.first(where: \.isMain)?.branchName ?? inventory.mainBranch
        let title = active.map { jobStatus($0.status) }
            ?? String(format: PadL10n("%lld 个工作树待合并"), inventory.pendingWorktreeCount)
        return VStack(spacing: 0) {
            Divider()
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 10) {
                    dockSummary(title, target: target, job: active)
                    Spacer(minLength: 0)
                    dockButton(active).fixedSize(horizontal: true, vertical: false)
                }
                VStack(alignment: .leading, spacing: 8) {
                    dockSummary(title, target: target, job: active)
                    dockButton(active)
                }
            }.padding(.horizontal, 16).padding(.vertical, 10)
        }.background(.background)
    }

    private func dockSummary(_ title: String, target: String?, job: ClientWorktreeJob?) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(title).font(.subheadline.weight(.semibold))
            if let job, job.shouldPoll {
                ProgressView(value: job.progress.fraction).tint(.primary)
            } else if let target {
                Text("\(PadL10n(job == nil ? "默认目标" : "目标")) \(target)")
                    .font(.caption).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
            }
        }.frame(minWidth: 96, alignment: .leading)
    }

    @ViewBuilder private func dockButton(_ job: ClientWorktreeJob?) -> some View {
        if let job {
            Button { showJob = true } label: {
                Label(job.hasMergeConflict ? PadL10n("处理冲突") : PadL10n("查看进度"), systemImage: "list.bullet")
                    .font(.subheadline.weight(.semibold)).padding(.horizontal, 5).frame(minHeight: 38)
            }.buttonStyle(.corptiePrimary).accessibilityIdentifier("worktree.progress")
        } else {
            Button(action: scanForIntegration) {
                HStack(spacing: 7) {
                    if scanningMainRepository { ProgressView().controlSize(.small) }
                    else { Image(systemName: "arrow.triangle.merge") }
                    Text(scanningMainRepository ? PadL10n("扫描中…") : PadL10n("合并分支"))
                }.font(.body.weight(.semibold)).padding(.horizontal, 7).frame(minHeight: 38)
            }
            .buttonStyle(.corptiePrimary)
            .disabled(!canWrite || blocked || manager.loading)
            .accessibilityHint("选择来源和目标分支，审查后确认本地合并。")
            .accessibilityIdentifier("worktree.integrate.preflight")
        }
    }

    private func scanForIntegration() {
        let owner = connection.automationNotificationScope
        scanningMainRepository = true
        Task {
            defer { scanningMainRepository = false }
            do {
                let api = ClientWorktreeAPI(transport: try await connection.transport())
                let scanned = try await api.repository(repository.id, forceFresh: true)
                guard owner == connection.automationNotificationScope, canWrite,
                      scanned.repository.id == repository.id else { return }
                if let job = scanned.latestJob, job.status != "completed", job.status != "canceled" {
                    manager.restoreIntegration(job, connection: connection)
                    showJob = true
                    return
                }
                let branches = try await api.branches(repository.id)
                guard owner == connection.automationNotificationScope, canWrite, !hasLiveJob else { return }
                let registered = Set(scanned.inventory.worktrees.compactMap(\.branchName))
                let branchNames = scanned.inventory.worktrees.filter { $0.availability == "available" && !$0.isDetached }
                    .compactMap(\.branchName) + branches.filter {
                        $0.worktreeId == nil && $0.worktreePath == nil && !registered.contains($0.name)
                    }.map(\.name)
                branchOptions = PadBranchOptions(inventory: scanned.inventory, branches: branchNames)
                scannedMainRepository = scanned.inventory
                planScope = .main
            } catch is CancellationError {
            } catch {
                guard owner == connection.automationNotificationScope, manager.detail?.repository.id == repository.id else { return }
                manager.errorMessage = PadWorktreeFailure.describe(error, stage: "扫描工作树")
            }
        }
    }

    @ViewBuilder private var jobPage: some View {
        Group {
            if let job = manager.visibleJob {
                ScrollView {
                    jobCard(job).padding().frame(maxWidth: 720)
                }
                .refreshable { await manager.load(repository.id, connection: connection, force: true) }
            } else {
                ContentUnavailableView("当前没有集成任务", systemImage: "checkmark.circle")
            }
        }
        .navigationTitle("集成任务")
        #if os(iOS)
        .navigationBarTitleDisplayMode(.inline)
        #endif
    }

    @ViewBuilder private func selectedDetail(wide: Bool) -> some View {
        if let detail = manager.detail, detail.repository.id == repository.id,
           let tree = manager.selectedWorktree, tree.availability != "missing" {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 18) {
                    if !wide { operationDetails }
                    detailHeader(tree, wide: wide)
                    comparison(tree, inventory: detail.inventory)
                    if let summary = tree.statusSummary, !summary.isEmpty {
                        Text(summary).font(.footnote).foregroundStyle(.secondary).textSelection(.enabled)
                    }
                    if tree.isLocked {
                        Label(tree.lockReason ?? PadL10n("Worktree 已锁定"), systemImage: "lock.fill")
                            .foregroundStyle(.orange)
                    }
                    if let operation = tree.operationState {
                        Label("正在进行 Git 操作：\(operation)", systemImage: "exclamationmark.triangle")
                            .foregroundStyle(.orange)
                    }
                    if wide && tree.changedFiles.isEmpty && tree.conflictFiles.isEmpty {
                        information(tree)
                    } else if wide {
                        ViewThatFits(in: .horizontal) {
                            HStack(alignment: .top, spacing: 16) {
                                worktreeChanges(tree).frame(minWidth: 260)
                                information(tree).frame(minWidth: 280)
                            }
                            VStack(alignment: .leading, spacing: 16) {
                                worktreeChanges(tree)
                                information(tree)
                            }
                        }
                    } else {
                        worktreeChanges(tree)
                        worktreeAssociations(tree)
                    }
                    worktreeActions(tree)
                }
                .padding(wide ? 24 : 16)
                .frame(maxWidth: 740, alignment: .leading)
                .frame(maxWidth: .infinity)
            }
            .id(tree.id)
            .scrollDismissesKeyboard(.immediately)
            .refreshable { await manager.load(repository.id, connection: connection, force: true) }
            .safeAreaInset(edge: .bottom, spacing: 0) { primaryTreeAction(tree, inventory: detail.inventory, wide: wide) }
        } else if manager.loading {
            ProgressView("正在读取 Worktree…").frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            ContentUnavailableView("工作树已不可用", systemImage: "externaldrive.badge.exclamationmark")
        }
    }

    private func detailHeader(_ tree: ClientManagedWorktree, wide: Bool) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(tree.worktreeTitle).font(.title2.bold()).textSelection(.enabled)
            let name = tree.branchName ?? PadL10n("游离 HEAD")
            let switcher = Button { switchingWorktree = true } label: {
                HStack(spacing: 6) {
                    Image(systemName: "arrow.triangle.branch")
                    Text(name).monospaced().lineLimit(1).truncationMode(.middle)
                    Image(systemName: "chevron.down").font(.caption2)
                }.font(.subheadline).frame(minHeight: 38)
            }
            .buttonStyle(.corptieAttribute)
            .accessibilityLabel("切换工作树")
            .accessibilityValue(name)
            .accessibilityIdentifier("worktree.switch")
            .disabled(blocked)
            ViewThatFits(in: .horizontal) {
                HStack {
                    if wide { Label(name, systemImage: "arrow.triangle.branch").font(.subheadline.monospaced()).foregroundStyle(.secondary) }
                    else { switcher.frame(minWidth: 130, alignment: .leading) }
                    Spacer(minLength: 0)
                    PadWorktreeBadge(tree: tree)
                }
                VStack(alignment: .leading, spacing: 6) {
                    if wide { Text(name).font(.subheadline.monospaced()) }
                    else { switcher }
                    PadWorktreeBadge(tree: tree)
                }
            }
        }
    }

    @ViewBuilder private func comparison(_ tree: ClientManagedWorktree, inventory: ClientManagedGitRepository) -> some View {
        if !tree.isMaintenanceRoot {
            let target = tree.hierarchy == nil ? inventory.mainBranch : tree.hierarchy?.comparison.branchName
            let ahead = tree.hierarchy == nil ? tree.aheadOfMain : tree.hierarchy?.comparison.ahead
            let behind = tree.hierarchy == nil ? tree.behindMain : tree.hierarchy?.comparison.behind
            VStack(alignment: .leading, spacing: 12) {
                HStack(spacing: 8) {
                    Image(systemName: "arrow.triangle.branch")
                    Text("比较目标").foregroundStyle(.secondary)
                    Text(target ?? PadL10n("无法比较")).fontWeight(.medium).monospaced()
                        .lineLimit(1).truncationMode(.middle)
                }.font(.subheadline)
                if let ahead, let behind {
                    ViewThatFits(in: .horizontal) {
                        HStack {
                            Label("领先 \(ahead) 个提交", systemImage: "arrow.up")
                            Spacer(minLength: 16)
                            Label("落后 \(behind) 个提交", systemImage: "arrow.down")
                        }
                        VStack(alignment: .leading, spacing: 6) {
                            Label("领先 \(ahead) 个提交", systemImage: "arrow.up")
                            Label("落后 \(behind) 个提交", systemImage: "arrow.down")
                        }
                    }.font(.subheadline.weight(.medium)).monospacedDigit()
                }
            }.worktreePanel()
        }
    }

    private func information(_ tree: ClientManagedWorktree) -> some View {
        VStack(alignment: .leading, spacing: 14) {
            card("目录与版本", systemImage: "folder") {
                infoRow("分支", tree.branchName ?? PadL10n("游离 HEAD"), monospaced: true)
                infoRow("路径", tree.path, monospaced: true)
                if let oid = tree.headOid { infoRow("HEAD", oid, monospaced: true) }
            }
            worktreeAssociations(tree)
        }
    }

    @ViewBuilder private func worktreeChanges(_ tree: ClientManagedWorktree) -> some View {
        let conflicts = Set(tree.conflictFiles)
        if !conflicts.isEmpty || !tree.changedFiles.isEmpty {
            let files = conflicts.isEmpty ? tree.changedFiles : tree.changedFiles.filter { !conflicts.contains($0) }
            card("文件修改", systemImage: "doc.on.doc") {
                if let stat = tree.diffStat { Text(stat).font(.caption.monospaced()).foregroundStyle(.secondary) }
                ForEach(tree.conflictFiles, id: \.self) { file in
                    Label(file, systemImage: "exclamationmark.triangle.fill").foregroundStyle(.red)
                        .font(.footnote.monospaced()).textSelection(.enabled)
                }
                LazyVStack(alignment: .leading, spacing: 10) {
                    ForEach(files.prefix(expandedFiles ? files.count : 4), id: \.self) { file in
                        Label(file, systemImage: "doc").font(.footnote.monospaced())
                            .textSelection(.enabled).lineLimit(expandedFiles || files.count <= 4 ? nil : 1).truncationMode(.middle)
                    }
                }
                if files.count > 4 {
                    Button { expandedFiles.toggle() } label: {
                        Label(expandedFiles ? PadL10n("收起文件") : String(format: PadL10n("全部 %lld 个文件"), files.count),
                              systemImage: expandedFiles ? "chevron.up" : "chevron.down")
                    }.buttonStyle(.corptieActionRow)
                }
            }
        }
    }

    @ViewBuilder private func worktreeAssociations(_ tree: ClientManagedWorktree) -> some View {
        if !tree.associations.isEmpty {
            card("关联任务会话", systemImage: "link") {
                ForEach(tree.associations, id: \.logicalSessionId) { association in
                    Button {
                        if let id = association.sessionId {
                            showInfo = false
                            openSession(id)
                        }
                    } label: {
                        HStack {
                            Text(association.taskTitle ?? association.title ?? association.logicalSessionId)
                                .lineLimit(2).truncationMode(.middle)
                            Spacer()
                            if association.active { WorktreeStatusBadge(PadL10n("活跃"), color: .green).font(.caption) }
                            Image(systemName: "chevron.right").font(.caption).foregroundStyle(.secondary)
                        }.frame(minHeight: 44)
                    }.buttonStyle(.corptieRow).disabled(association.sessionId == nil)
                }
            }
        }
    }

    @ViewBuilder private func primaryTreeAction(_ tree: ClientManagedWorktree,
                                                inventory: ClientManagedGitRepository, wide: Bool) -> some View {
        let commit = tree.isMaintenanceRoot
        let merge = !commit && tree.hierarchy == nil && !tree.isDetached && tree.branchName != nil
            && (tree.pendingIntegration || tree.dirty == true || (tree.aheadOfMain ?? 0) > 0)
        if (hasLiveJob && !wide) || (!hasLiveJob && !tree.needsAttention && (merge || (commit && tree.dirty == true))) {
            VStack(spacing: 0) {
                Divider()
                HStack(spacing: 8) {
                    if wide {
                        Text(tree.branchName ?? tree.path).font(.footnote.monospaced())
                            .foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
                        Spacer(minLength: 8)
                    }
                    if hasLiveJob, let job = manager.visibleJob {
                        dockButton(job)
                    } else {
                        let target = inventory.mainBranch ?? PadL10n("主分支")
                        let title = commit ? PadL10n("提交修改") : PadL10n("合并到") + " " + target
                        Button { prepare(tree, operation: commit ? .commit : .merge) } label: {
                            Label(title, systemImage: commit ? "checkmark.circle" : "arrow.triangle.merge")
                                .font(.body.weight(.semibold)).lineLimit(2).truncationMode(.middle)
                                .frame(maxWidth: wide ? nil : .infinity, minHeight: 38)
                                .padding(.horizontal, 8)
                        }
                        .buttonStyle(.corptiePrimary)
                        .accessibilityIdentifier("worktree.operation.\(tree.id)")
                        .disabled(!canWrite || blocked)
                    }
                }.padding(.horizontal, 16).padding(.vertical, 10)
            }.background(.background)
        }
    }

    @ViewBuilder private func worktreeActions(_ tree: ClientManagedWorktree) -> some View {
        let busy = blocked || !canWrite
        if tree.operationState != nil {
            card("Git 操作", systemImage: "arrow.triangle.branch") {
                if !tree.conflictFiles.isEmpty {
                    Text("请先解决并暂存所有冲突。").font(.footnote).foregroundStyle(.secondary)
                }
                Button("继续 Git 操作", systemImage: "play.fill") {
                    pendingGitOperation = .init(worktree: tree, action: "continue")
                }.buttonStyle(.corptieActionRow).disabled(busy || !tree.conflictFiles.isEmpty)
                Divider()
                Button("中止 Git 操作", systemImage: "xmark.circle", role: .destructive) {
                    pendingGitOperation = .init(worktree: tree, action: "abort")
                }.buttonStyle(.corptieActionRow).disabled(busy)
            }
        } else if let hierarchy = tree.hierarchy {
            card("父子分支", systemImage: "arrow.triangle.branch") {
                ConversationHierarchyActions(hierarchy: hierarchy, api: {
                    ClientWorkerSessionHierarchyAPI(transport: try await connection.transport(), surface: .pairedDevice)
                }, prepare: { action, receipt in
                    guard let inventory = manager.detail?.inventory else { return }
                    if let candidate = await manager.prepareCandidate(connection: connection, request: {
                        try ClientWorktreePlanRequest.hierarchy(hierarchy, action: action, receiptID: receipt,
                            worktreeID: tree.id) { parent in
                            inventory.worktrees.compactMap { $0.hierarchy?.parentWorkerSessionId == parent ? $0.id : nil }
                        }
                    }) {
                        preparedCandidate = candidate
                        showingJobReview = true
                    }
                }, openParent: openSession)
                .disabled(busy || hasLiveJob)
            }
        }
        let branchActions = !tree.isMaintenanceRoot && tree.hierarchy == nil && !tree.needsAttention
        let push = manager.pushStatuses[tree.id] ?? tree.gitHubPush
        if branchActions || push != nil {
            card("分支操作", systemImage: "arrow.triangle.branch") {
                if branchActions {
                    if tree.dirty == true {
                        Button("提交修改", systemImage: "checkmark.circle") { prepare(tree, operation: .commit) }
                            .buttonStyle(.corptieActionRow)
                            .accessibilityIdentifier("worktree.commit.\(tree.id)")
                        Divider()
                    }
                    let target = manager.detail?.inventory.mainBranch ?? PadL10n("主分支")
                    Button {
                        var draft = PadWorktreeOperationDraft(worktree: tree, commitMessage: "", protection: nil)
                        draft.operation = .sync
                        operationDraft = draft
                    } label: {
                        Label("从 \(target) 同步", systemImage: "arrow.triangle.2.circlepath")
                            .lineLimit(2).truncationMode(.middle)
                    }
                    .buttonStyle(.corptieActionRow)
                    .disabled((tree.behindMain ?? 0) == 0 || tree.isDetached)
                    .accessibilityIdentifier("worktree.synchronize.\(tree.id)")
                }
                if let push {
                    if branchActions { Divider() }
                    Button("推送到 GitHub", systemImage: "arrow.up.circle") { pendingPush = tree }
                        .buttonStyle(.corptieActionRow)
                        .disabled(!push.available || !push.pending || tree.needsAttention)
                    if let destination = push.destinationUrl {
                        Text(destination).font(.caption).foregroundStyle(.secondary).textSelection(.enabled)
                    }
                    if let error = push.error { Text(error).font(.caption).foregroundStyle(.orange) }
                }
            }.disabled(busy || hasLiveJob)
        }
    }

    private func serviceCard(_ status: ClientDevelopmentServiceStatus) -> some View {
        VStack(alignment: .leading, spacing: 14) {
            VStack(alignment: .leading, spacing: 6) {
                statusPill(serviceLabel(status.service), color: status.service.healthy == true ? .green : status.service.running == true ? .orange : .secondary)
                if status.toolset.requiresUpdate { statusPill("Toolset 待更新", color: .orange) }
                else if status.toolset.installed { statusPill("Toolset 已安装", color: .green) }
            }
            CorptiePicker("服务配置", selection: Binding(get: { status.toolset.selectedProfile }, set: { profile in
                Task { await manager.serviceAction(status.toolset.installed ? "profile" : "initialize",
                                                   profileID: profile, connection: connection) }
            })) {
                ForEach(status.toolset.profiles) { profile in Text(profile.label).tag(profile.id) }
            }
            .disabled(status.toolset.profiles.isEmpty)
            Divider()
            VStack(alignment: .leading, spacing: 4) {
                if status.service.running == true {
                    Button("重新构建并启动", systemImage: "hammer") {
                        Task { await manager.serviceAction("restart", profileID: status.toolset.selectedProfile, connection: connection) }
                    }
                    .buttonStyle(.corptieActionRow)
                    Divider()
                    Button("停止", systemImage: "stop.fill", role: .destructive) { confirmingStop = true }
                        .buttonStyle(.corptieActionRow)
                        .confirmationDialog("停止开发服务？", isPresented: $confirmingStop, titleVisibility: .visible) {
                            Button("停止", role: .destructive) {
                                Task { await manager.serviceAction("stop", connection: connection) }
                            }
                            Button("取消", role: .cancel) {}
                        }
                } else {
                    Button("构建并启动", systemImage: "play.fill") {
                        Task { await manager.serviceAction("start", profileID: status.toolset.selectedProfile, connection: connection) }
                    }
                    .buttonStyle(.corptieActionRow)
                }
            }.disabled(manager.serviceBusy || !status.toolset.configured)
            Button(status.toolset.requiresUpdate ? PadL10n("更新 Corptie Scripts Toolset") : PadL10n("初始化 Toolset"),
                   systemImage: "shippingbox") {
                Task { await manager.serviceAction(status.toolset.requiresUpdate ? "update" : "initialize",
                                                   profileID: status.toolset.selectedProfile, connection: connection) }
            }.buttonStyle(.corptieActionRow)
            .disabled(manager.serviceBusy || (status.toolset.installed && !status.toolset.requiresUpdate))
            if let error = status.service.configurationError { Text(error).font(.footnote).foregroundStyle(.orange) }
            if let detail = status.service.verificationDetail { Text(detail).font(.footnote).foregroundStyle(.secondary) }
        }
    }

    private func jobCard(_ job: ClientWorktreeJob) -> some View {
        let sync = job.plan.operationType == "sync"
        return VStack(alignment: .leading, spacing: 16) {
            Label(job.plan.targetBranchName ?? job.plan.mainPath, systemImage: sync ? "arrow.triangle.2.circlepath" : "arrow.triangle.merge")
                .font(.title2.bold()).textSelection(.enabled)
            HStack {
                statusPill(jobStatus(job.status), color: job.status == "completed" ? .green : job.status == "failed" ? .red : .blue)
                Text("\(job.progress.completed) / \(job.progress.total)").foregroundStyle(.secondary)
            }
            ProgressView(value: job.progress.fraction).tint(.primary)
            if job.phase == "canceled_rolled_back" {
                Text("本轮合并已取消并回滚，来源 Worktree 提交已保留。")
                    .font(.footnote).foregroundStyle(.green)
            }
            if job.status == "completed" {
                if let evidence = job.completionEvidence {
                    Text("\(evidence.branchName ?? job.plan.targetBranchName ?? "—") @ \(evidence.mainHead)\n\(evidence.verifiedAt)")
                        .font(.caption.monospaced()).textSelection(.enabled)
                } else {
                    Text("后端报告完成，未提供核验证据。")
                        .font(.footnote).foregroundStyle(.secondary)
                }
            }
            if job.availableActions == nil, !["completed", "canceled", "cancelled"].contains(job.status) {
                Text("后端未声明当前可用操作，请刷新状态；若仍未提供，请更新 Mac 服务端。")
                    .font(.footnote).foregroundStyle(.secondary)
            }
            if job.phase == "awaiting_integration_acceptance",let workerSessionID=job.graphExecution?.acceptanceLogicalSessionID {
                ConversationIntegrationAcceptance(workerSessionID:workerSessionID,api:{
                    ClientWorkerSessionHierarchyAPI(transport:try await connection.transport(),surface:.pairedDevice)
                },openParent:openSession) { status in
                    Button("继续合并到 \(job.plan.targetBranchName ?? "—")") { Task { await manager.jobAction("retry",connection:connection) } }
                        .buttonStyle(.corptieActionRow)
                        .disabled(!canWrite || status?.mayPromote != true || manager.jobBusy || !job.supports("retry"))
                }
            }
            ForEach(Array(job.plan.blockingRisks.enumerated()), id: \.offset) { _, risk in
                Label(risk.message, systemImage: "exclamationmark.triangle.fill").font(.footnote).foregroundStyle(.orange)
            }
            if job.hasMergeConflict {
                Label(PadL10n("存在合并冲突"), systemImage: "exclamationmark.triangle.fill")
                    .font(.footnote).foregroundStyle(.orange)
            }
            if let recovery = job.recovery { Text(recovery.message).font(.footnote).textSelection(.enabled) }
            jobControls(job)
            if let diagnostic = job.diagnosticText ?? job.error {
                WorktreeErrorDetailsView(diagnostic, summary: job.errorSummary, showSummary: !job.hasMergeConflict)
            }
            if job.status == "completed", let automation = job.conflictAutomation, automation.workerSessionId != nil {
                Text(automation.cleanup?.statusTitle ?? "已合入，等待回收")
                    .font(.footnote).foregroundStyle(.secondary).textSelection(.enabled)
            }
            if job.conflictAutomation?.cleanup?.didDelete != true,
               let session = job.conflictResolution?.sessionId ?? job.conflictAutomation?.sessionId {
                Button("查看合并处理", systemImage: "arrow.triangle.merge") {
                    let notice = job.conflictResolution?.decisionNotice
                    processingTarget = .init(sessionID: session, messageID: notice?.messageId,
                                             title: PadL10n("Worktree 合并处理"), reason: notice?.body ?? job.error ?? job.phase, jobID: job.id)
                }
                .buttonStyle(.corptieActionRow)
            }
            LazyVStack(alignment: .leading, spacing: 14) {
                ForEach(job.plan.items) { item in
                    Divider()
                    VStack(alignment: .leading, spacing: 6) {
                        Text(item.branchName ?? item.path).font(.subheadline.weight(.semibold)).textSelection(.enabled)
                        let step = PadL10n(sync ? "同步" : "合并") + " " + PadWorktreeStep.label(item.mergeStatus)
                        Text(PadL10n("提交") + " " + PadWorktreeStep.label(item.commitStatus) + "  ·  " + step)
                            .font(.footnote).foregroundStyle(.secondary)
                        if let error = item.error, !error.isEmpty, job.diagnosticText == nil, job.error == nil {
                            WorktreeErrorDetailsView(error, showSummary: false)
                        }
                        ForEach(item.conflictFiles, id: \.self) { path in
                            Label(path, systemImage: "exclamationmark.triangle")
                                .font(.footnote.monospaced()).foregroundStyle(.orange).textSelection(.enabled)
                        }
                    }
                }
            }
            DisclosureGroup("执行记录") {
                Text(job.phase).font(.footnote.monospaced()).textSelection(.enabled)
                ForEach(job.plan.items) { item in
                    Text("\(item.branchName ?? item.path) · \(item.commitStatus) / \(item.mergeStatus)")
                        .font(.caption.monospaced()).textSelection(.enabled)
                }
            }
        }
    }

    private func jobControls(_ job: ClientWorktreeJob) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            if job.status == "awaiting_confirmation" {
                Button("查看并确认计划", systemImage: "checkmark.seal") { showingJobReview = true }
                    .buttonStyle(.corptieActionRow)
            }
            if job.supports("repreflight") {
                Button("重新校验并生成后续计划", systemImage: "arrow.triangle.merge") {
                    Task {
                        if await manager.jobAction("repreflight", connection: connection),
                           manager.visibleJob?.status == "awaiting_confirmation" { showingJobReview = true }
                    }
                }.buttonStyle(.corptieActionRow)
            } else if job.supports("resolve_commit_policy") || job.supports("resolve_commit_policy_residue") {
                Button("处理 Markdown 并继续", systemImage: "doc.badge.gearshape") { markdownJob = job }
                    .buttonStyle(.corptieActionRow).accessibilityIdentifier("worktree.commit-policy.open")
            } else if job.status == "paused", job.phase != "awaiting_integration_acceptance" {
                if job.supports("resolve_conflict_with_agent") {
                    Button { Task { await manager.jobAction("resolve-conflict", connection: connection) } } label: {
                        Label("交给 BOT 解决冲突", systemImage: "person.crop.circle.badge.gearshape")
                            .frame(maxWidth: .infinity, minHeight: 38)
                    }.buttonStyle(.corptiePrimary).accessibilityIdentifier("worktree.conflicts.resolve")
                }
                if job.supports("retry") {
                    Button("重新验证并继续", systemImage: "arrow.clockwise") {
                        Task { await manager.jobAction("retry", connection: connection) }
                    }.buttonStyle(.corptieActionRow)
                }
            }
            if job.supports("resume") {
                Button("继续合并", systemImage: "play") { Task { await manager.jobAction("resume", connection: connection) } }
                    .buttonStyle(.corptieActionRow)
            }
            if job.canStopKeepingMerges {
                Divider()
                Button(PadL10n("停止任务，保留已合并结果"), systemImage: "stop.circle") { stopJobID = job.id }
                    .buttonStyle(.corptieActionRow)
                    .accessibilityIdentifier("worktree.integrate.cancel")
                Button(PadL10n("查看回滚范围"), systemImage: "arrow.uturn.backward", role: .destructive) {
                    rollbackJob = job
                }.buttonStyle(.corptieActionRow)
                    .accessibilityIdentifier("worktree.integrate.review-rollback")
            } else if job.canCancel && (job.plan.operationType == "sync" || job.status == "awaiting_confirmation") {
                Divider()
                Button(PadL10n("取消任务"), systemImage: "arrow.uturn.backward", role: .destructive) {
                    cancelingJob = job
                }.buttonStyle(.corptieActionRow)
            }
        }.disabled(!canWrite || manager.jobBusy || manager.planning)
    }

    private func prepare(_ worktree: ClientManagedWorktree, operation: PadWorktreeOperationDraft.Operation) {
        guard worktree.hierarchy == nil else {
            manager.errorMessage = "请使用父子 Worktree 的专属集成操作。"
            return
        }
        Task {
            if var draft = await manager.prepareOperation(worktree, connection: connection),
               canWrite, manager.selectedWorktreeID == worktree.id {
                draft.operation = operation
                operationDraft = draft
            }
        }
    }

    private var cleanupTargets: [ClientManagedWorktree]? {
        manager.detail?.inventory.worktrees.filter { !$0.isMaintenanceRoot && !$0.isStaleRegistration && deletionBlocker($0) == nil }
    }

    private func deletionBlocker(_ worktree: ClientManagedWorktree) -> String? {
        if worktree.hierarchy != nil { return "父子 Worktree 仍有集成依赖，暂不能通过独立清理入口删除。" }
        if let blocker = worktree.deletionBlocker { return blocker.reason }
        if worktree.isMaintenanceRoot { return "主工作树和项目维护工作树不能删除。" }
        if worktree.isStaleRegistration, worktree.cleanupAction?.available == true { return nil }
        if worktree.availability != "available" { return "Worktree 当前不可用。" }
        if worktree.isLocked { return worktree.lockReason ?? "Worktree 已锁定。" }
        if worktree.operationState != nil { return "Worktree 正在进行 Git 操作。" }
        if !worktree.conflictFiles.isEmpty { return "请先解决冲突。" }
        if worktree.dirty != false { return "请先提交或放弃未提交修改。" }
        if worktree.mergedIntoMain != true { return "请先合并到主分支。" }
        if !worktree.associations.isEmpty { return "请先移动或结束关联的会话。" }
        return nil
    }

    private func serviceLabel(_ service: ClientRepositoryServiceStatus) -> String {
        if service.running == true, service.healthy == true { return "运行正常" }
        if service.running == true { return "运行异常" }
        return "已停止"
    }
    private func jobStatus(_ value: String) -> String {
        ["awaiting_confirmation": "等待确认", "queued": "已排队", "running": "执行中",
         "paused": "已暂停", "completed": "已完成", "failed": "失败",
         "cancellation_requested": "正在取消", "canceled": "已取消", "cancelled": "已取消", "replanning": "正在重建计划"][value].map { PadL10n($0) } ?? PadL10n("请核对执行记录")
    }

    private func card<Content: View>(_ title: LocalizedStringKey, systemImage: String, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            Label(title, systemImage: systemImage).font(.headline)
            content()
        }
        .worktreePanel()
    }

    private func infoRow(_ label: LocalizedStringKey, _ value: String, monospaced: Bool = false) -> some View {
        HStack(alignment: .firstTextBaseline) {
            Text(label).foregroundStyle(.secondary).frame(width: 76, alignment: .leading)
            Text(value).font(monospaced ? .footnote.monospaced() : .body).textSelection(.enabled)
        }
    }

    private func statusPill(_ text: String, color: Color) -> some View {
        WorktreeStatusBadge(PadL10n(text), color: color).font(.caption.weight(.medium))
    }
}

private extension View {
    func worktreeTitleBar(_ title: String) -> some View {
        navigationTitle(title)
            #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
            #endif
    }
}

struct PadWorktreeSheetAction: View {
    let title: String
    let identifier: String
    let disabled: Bool
    var busy = false
    var destructive = false
    var note: String?
    let action: () -> Void

    var body: some View {
        VStack(spacing: 0) {
            Divider()
            VStack(spacing: 8) {
                if let note { Text(note).font(.footnote).foregroundStyle(.secondary) }
                Button(role: destructive ? .destructive : nil, action: action) {
                    HStack {
                        if busy { ProgressView().controlSize(.small) }
                        Text(title).font(.body.weight(.semibold)).lineLimit(2).truncationMode(.middle)
                    }.frame(maxWidth: .infinity, minHeight: 38)
                }
                .buttonStyle(destructive ? CorptieButtonStyle.corptieDestructive : .corptiePrimary)
                .disabled(disabled || busy)
                .accessibilityIdentifier(identifier)
            }.padding(.horizontal).padding(.vertical, 10)
        }.background(.background)
    }
}

struct PadBranchChoice: View {
    let name: String
    var subtitle: String?
    var comparison: ClientBranchComparison?
    let selected: Bool
    let toggle: () -> Void

    var body: some View {
        Button(action: toggle) {
            HStack(spacing: 12) {
                Image(systemName: selected ? "checkmark.circle.fill" : "circle")
                    .font(.title3).foregroundStyle(selected ? Color.primary : .secondary)
                VStack(alignment: .leading, spacing: 5) {
                    Text(name).font(.body.weight(.medium)).lineLimit(2).truncationMode(.middle)
                    if let subtitle, subtitle != name {
                        Text(subtitle).font(.caption).foregroundStyle(.secondary)
                            .lineLimit(2).truncationMode(.middle)
                    }
                    if let comparison {
                        Text("↑ \(comparison.ahead)   ↓ \(comparison.behind)")
                            .font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                            .accessibilityLabel("领先 \(comparison.ahead) 个提交，落后 \(comparison.behind) 个提交")
                    }
                }.frame(maxWidth: .infinity, alignment: .leading)
            }.frame(minHeight: 48)
        }
        .buttonStyle(.corptieRow)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

private struct PadWorktreeCleanupSheet: View {
    @Environment(\.dismiss) private var dismiss
    let targets: [ClientManagedWorktree]
    let canDelete: Bool
    let submit: ([ClientManagedWorktree]) -> Void
    @State private var selected: Set<String> = []
    @State private var confirming = false

    var body: some View {
        let stale = targets.first?.isStaleRegistration == true
        let title = PadL10n(stale ? "清理失效登记" : "删除 Worktree 与本地分支")
        NavigationStack {
            List {
                Text(PadL10n(stale ? "仅清理 Git 登记，保留本地分支。" : "将删除选中的本地目录和本地分支，远程分支不受影响。"))
                    .font(.subheadline).foregroundStyle(.secondary)
                Button(selected.count == targets.count ? PadL10n("清空") : PadL10n("全选")) {
                    selected = selected.count == targets.count ? [] : Set(targets.map(\.id))
                }.buttonStyle(.corptieActionRow)
                ForEach(targets) { tree in
                    PadBranchChoice(name: tree.branchLabel, subtitle: tree.path, selected: selected.contains(tree.id)) {
                        if !selected.insert(tree.id).inserted { selected.remove(tree.id) }
                    }
                }
            }
            .listStyle(.plain)
            .worktreeTitleBar(title)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭", systemImage: "xmark") { dismiss() }.labelStyle(.iconOnly).buttonStyle(.corptieInline)
                }
            }
            .safeAreaInset(edge: .bottom, spacing: 0) {
                PadWorktreeSheetAction(title: String(format: PadL10n("清理所选 %lld 项"), selected.count),
                    identifier: "worktree.cleanup.review", disabled: !canDelete || selected.isEmpty, destructive: true) {
                    confirming = true
                }
            }
            .confirmationDialog(title, isPresented: $confirming, titleVisibility: .visible) {
                Button("确认清理 \(selected.count) 项", role: .destructive) {
                    guard canDelete else { return }
                    submit(targets.filter { selected.contains($0.id) })
                    dismiss()
                }
                Button("取消", role: .cancel) {}
            }
        }
    }
}

private struct PadPrivateFilesChoice: View {
    let paths: [String]
    @Binding var decision: String?
    @Binding var neverRemind: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Label("私密文件", systemImage: "lock").font(.headline)
            ForEach(paths, id: \.self) { Text($0).font(.caption.monospaced()).textSelection(.enabled) }
            CorptieSegmentedControl(PadL10n("私密文件"), options: ["ignore", "include"],
                selection: Binding(get: { decision ?? "" }, set: { decision = $0 })) {
                PadL10n($0 == "ignore" ? "忽略" : "包含")
            }
            Toggle("以后不再提醒", isOn: $neverRemind).disabled(decision == nil)
        }.padding(.vertical, 6)
    }
}

private struct PadWorktreeOperationSheet: View {
    @Environment(\.dismiss) private var dismiss
    @State var draft: PadWorktreeOperationDraft
    let mainBranch: String
    let canExecute: Bool
    let generateMessage: () async throws -> String
    @State private var generating = false
    @State private var messageError: String?
    let confirm: (PadWorktreeOperationDraft) -> Void

    private var title: String {
        switch draft.operation {
        case .commit: PadL10n("提交修改")
        case .sync: PadL10n("同步分支")
        case .merge, .mergeAndSync: PadL10n("合并分支")
        case .none: PadL10n("重启开发服务")
        }
    }

    var body: some View {
        let branch = draft.worktree.branchLabel
        NavigationStack {
            List {
                Section {
                    if draft.operation == .commit {
                        Label(branch, systemImage: "arrow.triangle.branch").font(.headline)
                    } else {
                        Text(draft.operation == .sync ? "\(mainBranch) → \(branch)" : "\(branch) → \(mainBranch)")
                            .font(.headline).textSelection(.enabled)
                    }
                    Text(draft.worktree.path).font(.caption.monospaced()).foregroundStyle(.secondary).textSelection(.enabled)
                }
                if draft.worktree.dirty == true && draft.operation != .sync {
                    Section("提交修改") {
                        TextField("提交信息", text: $draft.commitMessage, axis: .vertical)
                            .lineLimit(3...6).corptieTextField()
                        Button(generating ? PadL10n("生成中…") : PadL10n("自动填写"), systemImage: "wand.and.stars") {
                            generating = true
                            messageError = nil
                            let original = draft.commitMessage
                            Task {
                                defer { generating = false }
                                do {
                                    let result = try await generateMessage()
                                    if draft.commitMessage == original { draft.commitMessage = result }
                                } catch { messageError = error.localizedDescription }
                            }
                        }.buttonStyle(.corptieActionRow).disabled(generating)
                        if let messageError { Text(messageError).font(.caption).foregroundStyle(.red) }
                        if let protection = draft.protection, protection.requiresDecision {
                            PadPrivateFilesChoice(paths: protection.protectedPaths, decision: $draft.privateFilesDecision,
                                                  neverRemind: $draft.neverRemindPrivateFiles)
                        }
                    }
                }
                if !draft.worktree.isMaintenanceRoot {
                    Section {
                        if draft.operation == .merge || draft.operation == .mergeAndSync {
                            Toggle("合并后同步回来", isOn: Binding(get: { draft.operation == .mergeAndSync },
                                set: { draft.operation = $0 ? .mergeAndSync : .merge }))
                        }
                        Toggle("完成后重启开发服务", isOn: $draft.restartService)
                    }
                }
            }
            .worktreeTitleBar(title)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭", systemImage: "xmark") { dismiss() }.labelStyle(.iconOnly).buttonStyle(.corptieInline)
                }
            }
            .safeAreaInset(edge: .bottom, spacing: 0) {
                PadWorktreeSheetAction(title: title, identifier: "worktree.operation.confirm",
                    disabled: !canExecute || !draft.canExecute || generating,
                    note: PadL10n("仅在本地执行，不会推送到远程。")) {
                    confirm(draft)
                    dismiss()
                }
            }
        }
    }
}

enum PadWorktreePlanDefaults {
    static func eligible(_ tree: ClientManagedWorktree) -> Bool {
        tree.hierarchy == nil && !tree.isMaintenanceRoot && tree.availability == "available" && tree.branchName != nil
            && !tree.isDetached && tree.operationState == nil && tree.conflictFiles.isEmpty
    }
    static func sources(in inventory: ClientManagedGitRepository) -> [String] {
        PadWorktreePlanScope.custom.candidates(in: inventory).filter(\.pendingIntegration).map(\.worktreeId)
    }

    static func targets(in inventory: ClientManagedGitRepository, operation: ClientWorktreePlanOperation) -> [ClientManagedWorktree] {
        inventory.worktrees.filter { tree in
            if operation == .converge { return eligible(tree) && tree.projectGitBinding?.isReady != false }
            guard tree.hierarchy == nil, tree.availability == "available", tree.branchName != nil, !tree.isDetached,
                  tree.operationState == nil, tree.conflictFiles.isEmpty else { return false }
            guard let binding = tree.projectGitBinding else { return true }
            return binding.isReady && binding.worktreeId == tree.worktreeId && binding.branchName == tree.branchName
        }
    }
}

enum PadWorktreePlanScope: String, Identifiable {
    case main, custom
    var id: Self { self }

    func candidates(in inventory: ClientManagedGitRepository, targetID: String? = nil, converging: Bool = false) -> [ClientManagedWorktree] {
        guard let target = inventory.worktrees.first(where: { $0.worktreeId == (targetID ?? inventory.mainWorktreeId) }) else { return [] }
        return inventory.worktrees.filter { tree in
            guard tree.worktreeId != target.worktreeId,
                  ClientWorktreeProjectBinding.allows(source: tree.projectGitBinding, sourceProjectID: tree.projectId,
                    target: target.projectGitBinding, targetID: target.worktreeId,
                    operation: self == .main ? .integrate : (converging ? .converge : .merge)) else { return false }
            return self == .main ? !tree.isMaintenanceRoot && tree.availability == "available" && !tree.isDetached && tree.branchName != nil
                : PadWorktreePlanDefaults.eligible(tree)
        }
    }
}

private struct PadWorktreePlanSheet: View {
    @Environment(\.dismiss) private var dismiss
    let inventory: ClientManagedGitRepository
    let scope: PadWorktreePlanScope
    let submit: (ClientWorktreePlanOperation, [String], String) -> Void
    @State private var operation = ClientWorktreePlanOperation.merge
    @State private var sources: [String]
    @State private var target: String

    private var targets: [ClientManagedWorktree] {
        PadWorktreePlanDefaults.targets(in: inventory, operation: operation)
    }

    private var candidates: [ClientManagedWorktree] {
        scope.candidates(in: inventory, targetID: target, converging: operation == .converge)
    }

    init(inventory: ClientManagedGitRepository, scope: PadWorktreePlanScope, submit: @escaping (ClientWorktreePlanOperation, [String], String) -> Void) {
        self.inventory = inventory
        self.submit = submit
        self.scope = scope
        _operation = State(initialValue: scope == .main ? .integrate : .merge)
        _sources = State(initialValue: scope.candidates(in: inventory).filter(\.pendingIntegration).map(\.worktreeId))
        _target = State(initialValue: inventory.mainWorktreeId)
    }

    var body: some View {
        let choices = candidates
        let destinations = targets
        let byID = Dictionary(uniqueKeysWithValues: choices.map { ($0.id, $0) })
        let selected = Set(sources)
        let targetName = destinations.first(where: { $0.id == target })?.branchLabel
        let valid = targetName != nil && selected.isSubset(of: byID.keys)
            && (try? ClientWorktreePlanRequest(operation: operation, sources: sources, target: target)) != nil
        NavigationStack {
            List {
                Section {
                    CorptieSegmentedControl(PadL10n("操作"), options: [.merge, .synchronize, .converge],
                                             selection: $operation) { option in
                        switch option {
                        case .merge, .integrate: PadL10n("合并")
                        case .synchronize: PadL10n("同步")
                        case .converge: PadL10n("收敛")
                        }
                    }
                    WorktreeTargetPicker(title: PadL10n(operation == .synchronize ? "基线分支" : "目标分支"),
                        choices: destinations, id: \.worktreeId, name: \.branchLabel,
                        selectedName: targetName ?? "—", selection: $target,
                        searchPrompt: PadL10n("搜索分支")) { _, _ in EmptyView() }
                    if operation == .synchronize {
                        Text("仅更新所选分支，基线分支保持不变。").font(.footnote).foregroundStyle(.secondary)
                    } else if operation == .converge {
                        Text("将所选分支合并到目标，再将结果同步回所选分支。").font(.footnote).foregroundStyle(.secondary)
                    }
                }
                Section {
                    Button(sources.isEmpty ? PadL10n("全选待合并") : PadL10n("清空")) {
                        sources = sources.isEmpty ? choices.filter(\.pendingIntegration).map(\.id) : []
                    }.buttonStyle(.corptieActionRow)
                    ForEach(choices) { tree in
                        PadBranchChoice(name: tree.branchLabel, subtitle: tree.worktreeTitle, selected: selected.contains(tree.id)) {
                            if selected.contains(tree.id) { sources.removeAll { $0 == tree.id } }
                            else { sources.append(tree.id) }
                        }
                    }
                    if choices.isEmpty { Text("没有可选分支").foregroundStyle(.secondary) }
                } header: { Text(PadL10n(operation == .synchronize ? "要更新的分支" : "来源分支")) }
                if sources.count > 1 {
                    Section("执行顺序") {
                        ForEach(sources, id: \.self) { id in
                            Text(byID[id]?.branchLabel ?? id).font(.body.monospaced())
                        }
                        .onMove { offsets, destination in sources.move(fromOffsets: offsets, toOffset: destination) }
                    }
                }
            }
            .worktreeTitleBar(PadL10n("分支操作"))
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭", systemImage: "xmark") { dismiss() }.labelStyle(.iconOnly).buttonStyle(.corptieInline)
                }
            }
            .safeAreaInset(edge: .bottom, spacing: 0) {
                PadWorktreeSheetAction(title: PadL10n("审查分支操作"), identifier: "worktree.custom.review", disabled: !valid) {
                    submit(operation, sources, target)
                    dismiss()
                }
            }
        }
        .onChange(of: destinations.map(\.id), initial: true) { _, ids in
            if !ids.contains(target) {
                target = ids.contains(inventory.mainWorktreeId) ? inventory.mainWorktreeId : (ids.first ?? "")
            }
        }
        .onChange(of: choices.map(\.id)) { _, ids in
            let allowed = Set(ids)
            sources.removeAll { !allowed.contains($0) }
        }
    }
}

enum PadWorktreeStep {
    static func label(_ status: String) -> String {
        switch status {
        case "not_needed": PadL10n("无需执行")
        case "pending": PadL10n("等待中")
        case "running": PadL10n("执行中")
        case "completed": PadL10n("已完成")
        case "blocked": PadL10n("需处理")
        case "failed": PadL10n("失败")
        case "conflict": PadL10n("冲突")
        case "already_integrated": PadL10n("已集成")
        case "recovered": PadL10n("已恢复")
        case "canceled": PadL10n("已取消")
        default: PadL10n("请核对执行记录")
        }
    }
}

private struct PadWorktreeJobReview: View {
    @Environment(\.dismiss) private var dismiss
    let plan: ClientWorktreePlan
    let canExecute: Bool
    var failure: String? = nil
    let confirm: ([ClientWorktreeCommitDecision]) async -> Bool
    var cancel: (() async -> Bool)? = nil
    @State private var decisions: [String: String] = [:]
    @State private var neverRemind: Set<String> = []
    @State private var submitting = false
    private var target: String {
        plan.targetBranchName ?? plan.items.first { $0.worktreeId == (plan.targetWorktreeId ?? plan.mainWorktreeId) }?.branchName
            ?? plan.mainPath
    }

    private var confirmation: String {
        switch plan.operationType {
        case "sync": PadL10n("确认同步")
        case "converge": PadL10n("确认收敛到") + " " + target
        default: PadL10n("确认合并到") + " " + target
        }
    }

    var body: some View {
        let sync = plan.operationType == "sync"
        let sourceIDs = plan.sourceWorktreeIds ?? plan.mergeOrder
        let names = Dictionary(uniqueKeysWithValues: plan.items.map { ($0.id, $0.branchName ?? $0.path) })
        let sources = sourceIDs.filter { $0 != (plan.targetWorktreeId ?? plan.mainWorktreeId) }
        let source = sources.count == 1 ? (names[sources[0]] ?? sources[0])
            : String(format: PadL10n("%lld 个分支"), sources.count)
        let protection = plan.items.filter { $0.commitProtection?.requiresDecision == true }
        let undecided = protection.contains { !["ignore", "include"].contains(decisions[$0.id] ?? "") }
        NavigationStack {
            List {
                if let failure { Text(failure).foregroundStyle(.red).textSelection(.enabled) }
                Section {
                    if sources.isEmpty { Text(target).font(.headline) }
                    else { Text(sync ? "\(target) → \(source)" : "\(source) → \(target)").font(.headline) }
                    if sync {
                        Text("仅更新所选分支，基线分支保持不变。").font(.footnote).foregroundStyle(.secondary)
                        if let strategy = plan.syncStrategy { LabeledContent("同步方式", value: strategy) }
                    } else if plan.operationType == "converge" {
                        Text("将所选分支合并到目标，再将结果同步回所选分支。").font(.footnote).foregroundStyle(.secondary)
                    }
                }
                if !plan.blockingRisks.isEmpty {
                    Section("阻塞风险") {
                        ForEach(Array(plan.blockingRisks.enumerated()), id: \.offset) { _, risk in
                            Label(risk.message, systemImage: "exclamationmark.triangle.fill").foregroundStyle(.orange)
                        }
                    }
                }
                ForEach(protection) { item in
                    Section(item.branchName ?? item.path) {
                        PadPrivateFilesChoice(paths: item.commitProtection?.protectedPaths ?? [],
                            decision: Binding(get: { decisions[item.id] }, set: { decisions[item.id] = $0 }),
                            neverRemind: Binding(get: { neverRemind.contains(item.id) }, set: { enabled in
                                if enabled { neverRemind.insert(item.id) } else { neverRemind.remove(item.id) }
                            }))
                    }
                }
                if let steps = plan.orchestration?.steps, !steps.isEmpty {
                    Section("集成步骤") {
                        ForEach(Array(steps.enumerated()), id: \.offset) { index, step in
                            Text("\(index + 1). \(step.label)")
                        }
                    }
                } else if !plan.mergeOrder.isEmpty || !sources.isEmpty {
                    Section("执行顺序") {
                        let order = plan.mergeOrder.isEmpty ? sources : plan.mergeOrder
                        ForEach(Array(order.enumerated()), id: \.offset) { index, id in
                            Text("\(index + 1). \(names[id] ?? id)")
                        }
                    }
                }
                Section("工作树详情") {
                    ForEach(plan.items) { item in
                        VStack(alignment: .leading, spacing: 8) {
                            ForEach(Array(item.risks.enumerated()), id: \.offset) { _, risk in
                                Label(risk.message, systemImage: "exclamationmark.triangle")
                                    .font(.footnote).foregroundStyle(.orange)
                            }
                            if !item.conflictFiles.isEmpty {
                                Label("有 \(item.conflictFiles.count) 个冲突文件", systemImage: "exclamationmark.triangle.fill")
                                    .foregroundStyle(.red)
                            }
                            DisclosureGroup(item.branchName ?? item.path) {
                                Text(item.path).font(.caption.monospaced()).foregroundStyle(.secondary).textSelection(.enabled)
                                Text(item.statusSummary).font(.footnote)
                                if let ahead = item.aheadOfMain, let behind = item.behindMain {
                                    LabeledContent("领先 / 落后", value: "\(ahead) / \(behind)")
                                }
                                LabeledContent("提交", value: PadWorktreeStep.label(item.commitStatus))
                                LabeledContent(PadL10n(sync ? "同步" : "合并"), value: PadWorktreeStep.label(item.mergeStatus))
                                if !item.changedFiles.isEmpty {
                                    DisclosureGroup("修改文件（\(item.changedFiles.count)）") {
                                        ForEach(item.changedFiles, id: \.self) { Text($0).font(.caption.monospaced()) }
                                    }
                                }
                                if !item.associations.isEmpty {
                                    DisclosureGroup("关联任务会话（\(item.associations.count)）") {
                                        ForEach(item.associations, id: \.logicalSessionId) { association in
                                            Text(association.taskTitle ?? association.title ?? association.logicalSessionId).font(.footnote)
                                        }
                                    }
                                }
                            }
                            if let message = item.commitMessage, !message.isEmpty { Text(message).font(.footnote) }
                        }
                    }
                }
            }
            .disabled(submitting)
            .worktreeTitleBar(PadL10n("审查集成计划"))
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(PadL10n("关闭"), systemImage: "xmark") { dismiss() }
                        .labelStyle(.iconOnly).buttonStyle(.corptieInline).disabled(submitting)
                }
                if let cancel {
                    ToolbarItem(placement: .destructiveAction) {
                        Button("取消计划", role: .destructive) {
                            submitting = true
                            Task {
                                if await cancel() { dismiss() }
                                submitting = false
                            }
                        }.buttonStyle(.corptieInline).disabled(submitting)
                    }
                }
            }
            .safeAreaInset(edge: .bottom, spacing: 0) {
                PadWorktreeSheetAction(title: confirmation, identifier: "worktree.plan.confirm",
                    disabled: !plan.blockingRisks.isEmpty || !canExecute || undecided, busy: submitting,
                    note: PadL10n(undecided ? "请先选择私密文件的处理方式。" : "仅在本地执行，不会推送到远程。")) {
                    let selected = protection.compactMap { item -> ClientWorktreeCommitDecision? in
                        guard let decision = decisions[item.id] else { return nil }
                        return ClientWorktreeCommitDecision(worktreeId: item.id, decision: decision,
                                                            neverRemind: neverRemind.contains(item.id))
                    }
                    submitting = true
                    Task {
                        if await confirm(selected) { dismiss() }
                        submitting = false
                    }
                }
            }
        }
        .interactiveDismissDisabled(submitting)
    }
}

struct PadConflictProcessingPanel: View {
    let target: ConflictProcessingTarget
    let connection: PadConnection
    var body: some View {
        ConflictProcessingPanel(target: target, transport: { try await connection.transport() })
    }
}

struct PadBranchOptions {
    let targets: [String]
    private let byName: [String: ClientManagedWorktree]
    private let available: Set<String>

    init(inventory: ClientManagedGitRepository, branches: [String]) {
        let trees = inventory.worktrees.filter { $0.availability == "available" && !$0.isDetached }
        let indexed = Dictionary(trees.compactMap { tree in tree.branchName.map { ($0, tree) } },
                                 uniquingKeysWith: { first, _ in first })
        byName = indexed
        available = Set(branches).union(indexed.keys)
        var seen = Set<String>()
        targets = branches.filter { name in
            guard seen.insert(name).inserted else { return false }
            guard let tree = indexed[name], let binding = tree.projectGitBinding else { return true }
            return binding.isReady && binding.worktreeId == tree.id && binding.branchName == name
        }
    }

    subscript(_ branch: String) -> ClientManagedWorktree? { byName[branch] }

    func sources(_ comparisons: [ClientBranchComparison], for target: String) -> [ClientBranchComparison] {
        guard targets.contains(target) else { return [] }
        let destination = byName[target]
        return comparisons.filter { row in
            let tree = byName[row.name]
            return available.contains(row.name)
                && ClientWorktreeProjectBinding.allows(source: tree?.projectGitBinding, sourceProjectID: tree?.projectId,
                    target: destination?.projectGitBinding, targetID: destination?.id, operation: .integrate)
                && row.isMergeSource(for: target, dirty: tree?.dirty == true, isProjectMaintenance: tree?.isProjectMaintenance == true)
        }
    }
}

private struct PadBranchIntegrationFlow: View {
    let inventory: ClientManagedGitRepository
    let options: PadBranchOptions
    let connection: PadConnection
    let manager: PadWorktreeStore
    @Environment(\.dismiss) private var dismiss
    @State private var target: String
    @State private var comparedTarget: String?
    @State private var rows: [ClientBranchComparison] = []
    @State private var selected: Set<String> = []
    @State private var checkedOut: [String: String] = [:]
    @State private var candidate: ClientIntegrationCandidate?
    @State private var error: String?
    @State private var busy = false
    @State private var retry = 0
    @State private var query = ""
    @State private var checkoutFailed = false

    init(inventory: ClientManagedGitRepository, options: PadBranchOptions, connection: PadConnection, manager: PadWorktreeStore) {
        self.inventory = inventory
        self.options = options
        self.connection = connection
        self.manager = manager
        let preferred = inventory.worktrees.first(where: \.isMain)?.branchName ?? inventory.mainBranch ?? ""
        _target = State(initialValue: options.targets.contains(preferred) ? preferred : "")
    }

    private var canReview: Bool {
        !busy && !checkoutFailed && comparedTarget == target && !selected.isEmpty
            && manager.detail?.repository.id == inventory.repositoryId
            && connection.connected && connection.networkAvailable && connection.canOperate
    }

    private func requiresCheckout(_ branch: String) -> Bool {
        options[branch] == nil && checkedOut[branch] == nil
    }

    var body: some View {
        Group {
            if let candidate {
                PadCandidateReview(candidate: candidate, connection: connection, manager: manager)
            } else {
                NavigationStack {
                    List {
                        if let error { Text(error).foregroundStyle(.red).textSelection(.enabled) }
                        WorktreeTargetPicker(title: PadL10n("目标分支"), choices: options.targets, id: \.self, name: \.self,
                                             selection: $target, searchPrompt: PadL10n("搜索分支")) { _, _ in EmptyView() }
                        Section("来源分支") {
                            if comparedTarget != target {
                                if error == nil { ProgressView("正在比较分支…") }
                                else if !target.isEmpty {
                                    Button("重新比较", systemImage: "arrow.clockwise") { retry += 1 }.buttonStyle(.corptieActionRow)
                                }
                            } else if rows.isEmpty {
                                Text("没有需要合并到此目标的分支。").foregroundStyle(.secondary)
                            } else {
                                branchRows
                            }
                        }
                    }
                    .listStyle(.plain)
                    .disabled(busy || checkoutFailed)
                    .worktreeTitleBar(PadL10n("合并分支"))
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) {
                            Button("关闭", systemImage: "xmark") { dismiss() }
                                .labelStyle(.iconOnly).buttonStyle(.corptieInline).disabled(busy)
                        }
                    }
                    .safeAreaInset(edge: .bottom, spacing: 0) {
                        let checkout = !selected.isEmpty && (requiresCheckout(target) || selected.contains(where: requiresCheckout))
                        let label = PadL10n(checkout ? "检出并审查" : "审查合并")
                        PadWorktreeSheetAction(
                            title: label + " · " + String(format: PadL10n("%lld 个分支"), selected.count),
                            identifier: "worktree.branches.review-selection", disabled: !canReview, busy: busy,
                            note: checkout ? PadL10n("审查时会为尚未检出的所选分支创建 Worktree，关闭审查后会保留。") : nil
                        ) { Task { await review() } }
                    }
                }
                .task(id: [target, String(retry)]) { await compare() }
            }
        }
        .interactiveDismissDisabled(busy)
    }

    @ViewBuilder private var branchRows: some View {
        let term = query.trimmingCharacters(in: .whitespacesAndNewlines)
        let matches = term.isEmpty ? rows : rows.filter { row in
            row.name.localizedStandardContains(term) || options[row.name]?.worktreeTitle.localizedStandardContains(term) == true
        }
        if rows.count > 6 {
            PhoneSearchField(prompt: PadL10n("搜索任务或分支"), query: $query, identifier: "worktree.sources.search")
                .worktreeSearchStyle()
        }
        if matches.isEmpty { Text("没有匹配的工作树").foregroundStyle(.secondary) }
        else {
            let all = matches.allSatisfy { selected.contains($0.name) }
            Button(PadL10n(term.isEmpty ? (all ? "清空" : "全选") : (all ? "取消选择匹配项" : "选择所有匹配项")),
                   systemImage: all ? "minus.circle" : "checkmark.circle") {
                if all { selected.subtract(matches.map(\.name)) }
                else { selected.formUnion(matches.map(\.name)) }
            }
            .buttonStyle(.corptieActionRow).accessibilityIdentifier("worktree.sources.toggle")
            ForEach(matches, id: \.name) { row in
                let subtitle = options[row.name]?.worktreeTitle ?? PadL10n("尚未检出")
                PadBranchChoice(name: row.name, subtitle: subtitle, comparison: row, selected: selected.contains(row.name)) {
                    if !selected.insert(row.name).inserted { selected.remove(row.name) }
                }.accessibilityIdentifier("worktree.source.\(row.name)")
            }
        }
    }

    private func compare() async {
        let branch = target
        comparedTarget = nil
        selected = []
        query = ""
        error = nil
        guard options.targets.contains(branch) else { error = PadL10n("请选择目标分支。"); return }
        do {
            let api = ClientWorktreeAPI(transport: try await connection.transport())
            let comparisons = try await api.compareBranches(inventory.repositoryId, target: branch)
            guard !Task.isCancelled, target == branch else { return }
            rows = options.sources(comparisons, for: branch)
            selected = Set(rows.map(\.name))
            comparedTarget = branch
        } catch {
            if !Task.isCancelled, target == branch { self.error = PadWorktreeFailure.describe(error, stage: "比较分支") }
        }
    }

    private func review() async {
        guard canReview else { return }
        let owner = connection.automationNotificationScope
        busy = true
        error = nil
        defer { busy = false }
        do {
            let api = ClientWorktreeAPI(transport: try await connection.transport())
            func worktree(_ branch: String) async throws -> String {
                guard manager.detail?.repository.id == inventory.repositoryId, connection.automationNotificationScope == owner,
                      connection.canOperate else { throw CancellationError() }
                if let id = options[branch]?.id ?? checkedOut[branch] { return id }
                do {
                    let id = try await api.checkout(branch, repository: inventory.repositoryId)
                    checkedOut[branch] = id
                    return id
                } catch {
                    checkoutFailed = true
                    throw error
                }
            }
            let request = try await ClientWorktreePlanRequest.branchIntegration(target: target,
                sources: Array(selected), resolveWorktree: worktree)
            let review = try await api.candidate(repository: inventory.repositoryId, request: request)
            guard manager.detail?.repository.id == inventory.repositoryId, connection.automationNotificationScope == owner,
                  review.repositoryId == inventory.repositoryId, review.plan.repositoryId == inventory.repositoryId else {
                throw CancellationError()
            }
            candidate = review
        } catch {
            self.error = PadWorktreeFailure.describe(error, stage: checkoutFailed ? "检出分支" : "审查合并", mutation: checkoutFailed)
        }
    }
}

private struct PadCandidateReview: View {
    @Environment(\.dismiss) private var dismiss
    @State var candidate: ClientIntegrationCandidate
    let connection: PadConnection
    let manager: PadWorktreeStore
    @State private var submission: ClientWorktreeStartRequest?
    @State private var needsVerification = false
    @State private var failure: String?
    @State private var invalidated = false
    @State private var submitting = false

    var body: some View {
        if invalidated || candidate.noWorkRequired {
            NavigationStack {
                Text(invalidated ? PadL10n("审查内容已失效，请关闭后重新选择。") : PadL10n("所选分支已无待处理的改动。"))
                    .toolbar { Button("关闭") { dismiss() }.buttonStyle(.corptieInline) }
            }
        } else {
            PadWorktreeJobReview(plan: candidate.plan, canExecute: !needsVerification && connection.connected
                && connection.networkAvailable && connection.canOperate && manager.detail?.repository.id == candidate.repositoryId,
                failure: failure, confirm: { await start($0) })
                .id(candidate.id + ":" + candidate.planFingerprint)
                .interactiveDismissDisabled(submitting)
        }
    }

    private func start(_ decisions: [ClientWorktreeCommitDecision]) async -> Bool {
        let reviewed = candidate
        guard !submitting, !needsVerification, connection.connected, connection.networkAvailable,
              connection.canOperate else { return false }
        guard manager.detail?.repository.id == reviewed.repositoryId, reviewed.plan.repositoryId == reviewed.repositoryId else {
            invalidated = true
            return false
        }
        submitting = true
        defer { submitting = false }
        let owner = connection.automationNotificationScope
        let request = reviewed.startRequest(decisions: decisions, retrying: submission)
        submission = request
        do {
            let api = ClientWorktreeAPI(transport: try await connection.transport())
            guard owner == connection.automationNotificationScope, manager.detail?.repository.id == reviewed.repositoryId,
                  connection.canOperate else { invalidated = true; return false }
            let job = try await api.start(repository: reviewed.repositoryId, request: request)
            guard owner == connection.automationNotificationScope else { invalidated = true; return false }
            manager.acceptStartedIntegration(job, connection: connection)
            return true
        } catch let service as ClientServiceFailure where service.code == "PLAN_REFRESH_REQUIRED" {
            submission = nil
            guard let next = service.candidate, next.repositoryId == reviewed.repositoryId,
                  next.plan.repositoryId == reviewed.repositoryId else {
                invalidated = true
                return false
            }
            candidate = next
            var changes = ["分支状态已变化，请重新审查后确认。"]
            if let diff = service.candidateDiff, !diff.isEmpty {
                func labels(_ ids: [String]) -> String {
                    ids.map { id in
                        next.plan.items.first { $0.worktreeId == id }?.branchName
                            ?? reviewed.plan.items.first { $0.worktreeId == id }?.branchName ?? id
                    }.joined(separator: "、")
                }
                if !diff.addedWorktreeIds.isEmpty { changes.append("新增 \(labels(diff.addedWorktreeIds))") }
                if !diff.removedWorktreeIds.isEmpty { changes.append("移除 \(labels(diff.removedWorktreeIds))") }
                if !diff.changedWorktrees.isEmpty { changes.append("变更 \(labels(diff.changedWorktrees.map(\.worktreeId)))") }
                if diff.risks.changed { changes.append("风险项 \(diff.risks.before.count) → \(diff.risks.after.count)") }
                if diff.mergeOrder.changed { changes.append("合并顺序已变化") }
                if let fields = diff.contextChanges, !fields.isEmpty {
                    changes.append("变更字段 " + fields.map(\.field).joined(separator: "、"))
                }
            }
            failure = changes.joined(separator: "\n")
            return false
        } catch {
            failure = PadWorktreeFailure.describe(error, stage: "启动合并", mutation: true)
            if ((error as? ClientServiceFailure)?.statusCode ?? 500) >= 500,
               owner == connection.automationNotificationScope, manager.detail?.repository.id == reviewed.repositoryId {
                needsVerification = true
                await manager.load(reviewed.repositoryId, connection: connection, force: true)
            }
            return false
        }
    }
}
