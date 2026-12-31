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
                    .disabled(state?.isReady == true || (state == nil && error == nil))
                    .accessibilityIdentifier("worktree.local-state.repair")
                }
            }
            .navigationTitle("检查本地目录")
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

struct PhoneWorktreeGroups {
    private(set) var roots: [ClientManagedWorktree] = []
    private(set) var tasks: [ClientManagedWorktree] = []
    private(set) var merged: [ClientManagedWorktree] = []

    init(_ trees: [ClientManagedWorktree]) {
        for tree in trees where tree.availability != "missing" {
            if tree.isMaintenanceRoot {
                roots.append(tree)
            } else if tree.mergedIntoMain == true, !tree.pendingIntegration,
                      tree.conflictFiles.isEmpty, tree.dirty != true, tree.operationState == nil {
                merged.append(tree)
            } else {
                tasks.append(tree)
            }
        }
    }
}
struct PadPhoneRepositoryChoices: View {
    let sources: [PadPhoneControlSource]
    let selectedHost: String?
    let choose: (PadPhoneControlSource, String) -> Void

    var body: some View {
        ForEach(sources) { source in
            let store = source.store
            let items = store.visibleItems(.repositories)
            Section {
                if let error = store.errors[.repositories] { Text(error).foregroundStyle(.secondary) }
                ForEach(items) { item in
                    Button {
                        choose(source, item.id)
                    } label: {
                        if source.id == selectedHost && store.routes[.worktrees]?.id == item.id {
                            Label(item.name, systemImage: "checkmark")
                        } else { Text(item.name) }
                    }
                    .buttonStyle(.corptieRow)
                }
                if store.loading.contains(.repositories) {
                    ProgressView().accessibilityLabel("正在同步仓库")
                } else if items.isEmpty && store.errors[.repositories] == nil {
                    Text("暂无可用仓库").foregroundStyle(.secondary)
                }
                if store.cursors[.repositories] != nil {
                    Button("加载更多仓库") { Task { await source.refresh(.repositories, more: true) } }
                        .buttonStyle(.corptieRow).disabled(store.loading.contains(.repositories))
                }
                Button("刷新仓库列表", systemImage: "arrow.clockwise") {
                    Task { await source.refresh(.repositories) }
                }.buttonStyle(.corptieRow).disabled(store.loading.contains(.repositories))
            } header: {
                if sources.count > 1 || source.hostID != nil { Text(source.device.name) }
            }
        }
    }
}

struct PadWorktreeManagementView: View {
    let repository: ClientControlItem
    let connection: PadConnection
    @Bindable var manager: PadWorktreeStore
    let openSession: (String) -> Void
    var phoneStore: PadControlStore?
    var repositoryChoices: PadPhoneRepositoryChoices?
    @State private var phoneWorktreeID: String?
    @State private var operationDraft: PadWorktreeOperationDraft?
    @State private var pendingDelete: ClientManagedWorktree?
    @State private var localStateWorktree: PadWorktreeLocalStateTarget?
    @State private var markdownJob: ClientWorktreeJob?
    @State private var processingTarget: ConflictProcessingTarget?
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @State private var stopJobID: String?
    @State private var stopAfterRollbackDismissal: String?
    @State private var rollbackJob: ClientWorktreeJob?
    @State private var pendingGitOperation: PadPendingGitOperation?
    @State private var pendingSync: ClientManagedWorktree?
    @State private var pendingCleanup: [ClientManagedWorktree] = []
    @State private var pendingBranchReview: WorktreeBranchReview?
    @State private var branchReviewOwner: String?
    @State private var loadingBranches = false
    @State private var branchNames: [String] = []
    @State private var scannedMainRepository: ClientManagedGitRepository?
    @State private var scanningMainRepository = false
    @State private var planScope: PadWorktreePlanScope?
    @State private var showingJobReview = false
    @State private var preparedCandidate: ClientIntegrationCandidate?
    @State private var planSheetDismissed = true
    @State private var reviewAfterPlanDismissal = false
    @State private var expandedParentWorktrees = Set<String>()

    var body: some View {
        Group {
            if let detail = manager.detail, phoneStore == nil || detail.repository.id == repository.id {
                if let phoneStore {
                    phoneIndex(detail, store: phoneStore)
                } else {
                    GeometryReader { proxy in
                        if proxy.size.width >= 760 {
                            HStack(spacing: 0) {
                                worktreeList(detail).frame(width: min(330, proxy.size.width * 0.36))
                                Divider()
                                detailPane(detail)
                            }
                        } else {
                            detailPane(detail)
                        }
                    }
                }
            } else if manager.loading {
                ProgressView("正在读取 Worktree…")
            } else if phoneStore != nil {
                List {
                    phoneRepositoryPicker(path: nil)
                    if let error = manager.errorMessage { Text(error).foregroundStyle(.red) }
                }
            } else {
                ContentUnavailableView("无法读取仓库", systemImage: "externaldrive.badge.exclamationmark",
                    description: Text(manager.errorMessage ?? "请稍后重试。"))
            }
        }
        .navigationTitle(phoneStore == nil ? repository.name : "Worktree")
        .navigationDestination(item: $phoneWorktreeID) { id in phoneDetail(id) }
        .onChange(of: manager.detail?.repository.id, initial: true) { _, id in
            #if canImport(UIKit)
            if phoneStore == nil || !connection.additionalHost { PadNotificationManager.shared.visibleOperationRepositoryID = id }
            #endif
        }
        .onChange(of: manager.visibleJob?.id, initial: true) { _, id in
            #if canImport(UIKit)
            if phoneStore == nil || !connection.additionalHost { PadNotificationManager.shared.visibleOperationJobID = id }
            #endif
        }
        .toolbar { toolbar }
        .task(id: repository.id) {
            let requested = manager.pendingNotificationWorktreeID
            await manager.load(repository.id, connection: connection)
            if phoneStore != nil, !Task.isCancelled, let requested, manager.selectedWorktreeID == requested,
               manager.detail?.repository.id == repository.id {
                phoneWorktreeID = requested
            }
        }
        .onChange(of: manager.pendingNotificationWorktreeID) { _, id in
            guard phoneStore != nil, let id, manager.detail?.repository.id == repository.id,
                  manager.detail?.inventory.worktrees.contains(where: { $0.id == id }) == true else { return }
            phoneWorktreeID = id
            manager.pendingNotificationWorktreeID = nil
        }
        .onChange(of: connection.automationNotificationScope) { _, _ in pendingBranchReview = nil }
        .onChange(of: repository.id) { _, _ in pendingBranchReview = nil }
        .sheet(item: $pendingBranchReview) { review in
            let owner = branchReviewOwner
            WorktreeBranchReviewView(review: review, canDelete: connection.connected && connection.networkAvailable
                && manager.detail?.repository.id == review.repositoryID && connection.automationNotificationScope == owner
                && !manager.jobBusy && !manager.planning && (manager.visibleJob == nil || manager.visibleJob?.status == "completed")) { request in
                guard let owner else { return }
                Task { await manager.deleteMergedBranches(request, repositoryID: review.repositoryID, owner: owner, connection: connection) }
            }
        }
        .sheet(item: $processingTarget) { PadConflictProcessingPanel(target: $0, connection: connection) }
        .sheet(item: $operationDraft) { draft in
            PadWorktreeOperationSheet(draft: draft, generateMessage: {
                let api = ClientWorktreeAPI(transport: try await connection.transport())
                return try await api.commitMessage(repositoryId: repository.id, worktreeId: draft.worktree.worktreeId)
            }) { confirmed in
                Task { await manager.execute(confirmed, connection: connection) }
            }
        }
        .sheet(item: $localStateWorktree) { target in
            PadWorktreeLocalStateSheet(repositoryID: target.repositoryID, worktree: target.worktree, connection: connection)
        }
        .sheet(item: $markdownJob) { target in
            PadWorktreeMarkdownSheet(jobID: target.id, manager: manager, connection: connection)
        }
        .modifier(WorktreeIntegrationCancellationDialog(jobID: $stopJobID) { id in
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
        .sheet(item: $planScope, onDismiss: {
            scannedMainRepository = nil
            planSheetDismissed = true
            if reviewAfterPlanDismissal {
                reviewAfterPlanDismissal = false
                showingJobReview = true
            }
        }) { scope in
            if scope == .main, let inventory = scannedMainRepository {
                PadBranchIntegrationFlow(inventory: inventory, branches: branchNames, connection: connection, manager: manager)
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
                PadWorktreeJobReview(plan: job.plan, canExecute: job.status == "awaiting_confirmation", cancelTitle: "取消计划",
                    confirm: { decisions in await manager.jobAction("confirm", decisions: decisions, reviewedJob: job, connection: connection) },
                    cancel: { await manager.jobAction("cancel", reviewedJob: job, connection: connection) })
            }
        }
        .confirmationDialog(pendingDelete?.isStaleRegistration == true ? PadL10n("清理失效登记？") : PadL10n("删除 Worktree？"), isPresented: Binding(
            get: { pendingDelete != nil }, set: { if !$0 { pendingDelete = nil } }
        ), titleVisibility: .visible) {
            if let worktree = pendingDelete {
                Button(worktree.isStaleRegistration ? PadL10n("清理失效登记") : PadL10n("删除 Worktree 与本地分支"), role: .destructive) {
                    pendingDelete = nil
                    Task { await manager.delete(worktree, connection: connection) }
                }
            }
            Button("取消", role: .cancel) { pendingDelete = nil }
        } message: {
            Text(pendingDelete?.isStaleRegistration == true
                ? "目录已不存在，将仅清理 Git 登记，保留本地分支。\n" + (pendingDelete?.path ?? "")
                : "不会执行远程 Git 推送，也不会删除 GitHub 上的分支。")
        }
        .confirmationDialog(pendingCleanup.first?.isStaleRegistration == true ? PadL10n("清理失效登记？") : PadL10n("清理已合并 Worktree？"), isPresented: Binding(
            get: { !pendingCleanup.isEmpty }, set: { if !$0 { pendingCleanup = [] } }
        ), titleVisibility: .visible) {
            Button("清理 \(pendingCleanup.count) 个 Worktree", role: .destructive) {
                let targets = pendingCleanup; pendingCleanup = []
                Task { await manager.cleanup(targets, connection: connection) }
            }
            Button("取消", role: .cancel) { pendingCleanup = [] }
        } message: {
            Text(PadL10n("将删除：\n") + pendingCleanup.map { "\($0.branchName ?? $0.worktreeId) · \($0.path)" }.joined(separator: "\n")
                + (pendingCleanup.first?.isStaleRegistration == true ? "\n仅清理 Git 登记，保留本地分支。" : "\n不会删除远程分支。"))
        }
        .confirmationDialog("与主分支同步？", isPresented: Binding(
            get: { pendingSync != nil }, set: { if !$0 { pendingSync = nil } }
        ), titleVisibility: .visible) {
            if let worktree = pendingSync {
                Button("同步 \(worktree.branchName ?? worktree.worktreeId)") {
                    pendingSync = nil
                    Task { await manager.synchronize(worktree, connection: connection) }
                }
            }
            Button("取消", role: .cancel) { pendingSync = nil }
        } message: { Text("将更新本地分支，不会推送到远程。") }
        .safeAreaInset(edge: .bottom) {
            if let error = manager.errorMessage {
                VStack(alignment: .leading) {
                    HStack {
                        Text("Worktree 操作失败").font(.headline)
                        Spacer()
                        Button("关闭") { manager.errorMessage = nil }.buttonStyle(.corptieInline)
                    }
                    WorktreeErrorDetailsView(error)
                }.padding().background(.background)
            }
        }
        .alert("操作完成", isPresented: Binding(
            get: { manager.notice != nil }, set: { if !$0 { manager.notice = nil } }
        )) { Button("好", role: .cancel) {} } message: { Text(manager.notice ?? "") }
    }

    @ToolbarContentBuilder private var toolbar: some ToolbarContent {
        ToolbarItemGroup(placement: .primaryAction) {
            if manager.loading || manager.planning || loadingBranches { ProgressView().controlSize(.small) }
            Menu {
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
                Button("其他分支操作…") { planScope = .custom }
                    .disabled(manager.detail == nil || manager.planning || manager.jobBusy)
                if let targets = manager.detail?.inventory.worktrees.filter({ $0.isStaleRegistration && deletionBlocker($0) == nil }), !targets.isEmpty {
                    Button("清理 \(targets.count) 个失效登记", systemImage: "trash", role: .destructive) { pendingCleanup = targets }
                }
                if let targets = cleanupTargets, !targets.isEmpty {
                    Button("清理 \(targets.count) 个已合并 Worktree", systemImage: "trash", role: .destructive) {
                        pendingCleanup = targets
                    }
                }
            } label: { Label("管理", systemImage: "ellipsis.circle") }
            .corptieIconMenuStyle()
            .disabled(manager.detail == nil || manager.planning || manager.jobBusy)
            Button("刷新", systemImage: "arrow.clockwise") {
                Task { await manager.load(repository.id, connection: connection, force: true) }
            }.buttonStyle(.corptieInline).disabled(manager.loading)
        }
    }

    private func phoneRepositoryPicker(path: String?) -> some View {
        Menu {
            repositoryChoices
        } label: {
            HStack(spacing: 12) {
                ObjectiveAvatarView(objectiveID: repository.id, name: repository.name, size: 38, style: .appIcon)
                VStack(alignment: .leading, spacing: 4) {
                    Text(repository.name).font(.headline).lineLimit(1)
                    Text([connection.additionalHost ? connection.address : nil, path ?? PadL10n("选择其他仓库")]
                        .compactMap { $0 }.joined(separator: " · ")).font(.caption).foregroundStyle(.secondary)
                        .lineLimit(1).truncationMode(.middle)
                }
                Spacer()
                Image(systemName: "chevron.down").font(.caption)
            }
            .foregroundStyle(.primary).padding(.vertical, 5).contentShape(Rectangle())
        }
        .corptieIconMenuStyle()
        .disabled(manager.planning || manager.jobBusy || !manager.busyWorktreeIDs.isEmpty)
        .accessibilityLabel("选择仓库，当前为\(repository.name)")
    }

    private func phoneIndex(_ detail: ClientManagedRepositoryDetail, store: PadControlStore) -> some View {
        let groups = PhoneWorktreeGroups(detail.inventory.worktrees)
        return List {
            Section {
                phoneRepositoryPicker(path: detail.inventory.mainPath)
                if let error = store.errors[.repositories] { Text(error).font(.caption).foregroundStyle(.red) }
            }
            phoneGroup("主工作树", groups.roots)
            phoneGroup("任务工作树", groups.tasks)
            phoneGroup("已合并", groups.merged)
            Group {
                if let job = manager.visibleJob { Section { jobCard(job) } }
                Section { integrationActions(detail.inventory) }
                if let service = manager.service { Section { serviceCard(service) } }
            }
            .listRowInsets(EdgeInsets())
            .listRowBackground(Color.clear)
        }
        .refreshable { await manager.load(repository.id, connection: connection, force: true) }
    }

    @ViewBuilder private func phoneGroup(_ title: String, _ trees: [ClientManagedWorktree]) -> some View {
        if !trees.isEmpty {
            Section {
                ForEach(trees) { tree in
                    Button { phoneWorktreeID = tree.id } label: {
                        HStack(spacing: 10) {
                            Image(systemName: tree.isMaintenanceRoot ? "house" : "arrow.triangle.branch")
                                .frame(width: 32, height: 32)
                                .background(.primary.opacity(0.05), in: Circle())
                            VStack(alignment: .leading, spacing: 5) {
                                Text(tree.branchName ?? "游离 HEAD").font(.body.weight(.semibold))
                                    .lineLimit(1).truncationMode(.middle)
                                let link = tree.associations.first(where: \.active) ?? tree.associations.first
                                Text(link?.taskTitle ?? link?.title ?? tree.path)
                                    .font(.caption).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
                            }
                            Spacer(minLength: 0)
                            if manager.busyWorktreeIDs.contains(tree.id) { ProgressView().controlSize(.small) }
                            else if !tree.conflictFiles.isEmpty {
                                statusPill("\(tree.conflictFiles.count) 个冲突", color: .red)
                            } else if tree.dirty == true, !tree.changedFiles.isEmpty {
                                statusPill("\(tree.changedFiles.count) 项修改", color: .orange)
                            } else {
                                statusPill(worktreeLabel(tree), color: worktreeColor(tree))
                            }
                            Image(systemName: "chevron.right").font(.caption).foregroundStyle(.tertiary)
                        }
                        .padding(.vertical, 6).contentShape(Rectangle())
                    }
                    .buttonStyle(.corptieRow)
                    .accessibilityIdentifier("worktree.open.\(tree.id)")
                }
            } header: {
                HStack { Text(title); Spacer(); Text("\(trees.count) 个") }
            }
        }
    }

    @ViewBuilder private func phoneDetail(_ id: String) -> some View {
        if let detail = manager.detail, detail.repository.id == repository.id,
           let tree = detail.inventory.worktrees.first(where: { $0.id == id && $0.availability != "missing" }) {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 14) {
                    worktreeOverview(tree)
                    if !tree.conflictFiles.isEmpty {
                        Label("存在未解决的冲突", systemImage: "exclamationmark.triangle")
                            .foregroundStyle(.red).font(.subheadline)
                    }
                    worktreeChanges(tree)
                    worktreeAssociations(tree)
                    if manager.selectedWorktreeID == id { worktreeActions(tree) }
                }
                .padding(16)
            }
            .navigationTitle("工作树详情")
            .toolbar { toolbar }
            .task(id: id) {
                if manager.selectedWorktreeID != id { await manager.select(id, connection: connection) }
            }
        } else {
            ContentUnavailableView("工作树已不可用", systemImage: "externaldrive.badge.exclamationmark")
        }
    }
    private func worktreeList(_ detail: ClientManagedRepositoryDetail) -> some View {
        List(selection: Binding(get: { manager.selectedWorktreeID }, set: { id in
            guard let id else { return }
            Task { await manager.select(id, connection: connection) }
        })) {
            Section {
                ForEach(hierarchyWorktrees(detail.inventory)) { worktree in
                    worktreeRow(worktree).tag(worktree.worktreeId)
                }
            } header: {
                Text("\(detail.inventory.worktrees.count) 个 Worktree")
            }
        }
        .listStyle(.sidebar)
    }

    private func worktreeRow(_ worktree: ClientManagedWorktree) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                if worktree.hierarchy?.role == "parent" {
                    Button {
                        if !expandedParentWorktrees.insert(worktree.worktreeId).inserted {
                            expandedParentWorktrees.remove(worktree.worktreeId)
                        }
                    } label: {
                        Image(systemName: expandedParentWorktrees.contains(worktree.worktreeId) ? "chevron.down" : "chevron.right")
                    }.buttonStyle(.corptieInline).accessibilityLabel("展开子 Worktree")
                }
                if worktree.hierarchy?.role == "child" { Image(systemName:"arrow.turn.down.right").font(.caption) }
                Image(systemName: worktree.isMaintenanceRoot ? "house.fill" : "arrow.triangle.branch")
                    .foregroundStyle(worktree.isMaintenanceRoot ? Color.accentColor : Color.secondary)
                Text(worktree.branchName ?? "游离 HEAD").lineLimit(1)
                Spacer()
                if manager.busyWorktreeIDs.contains(worktree.worktreeId) { ProgressView().controlSize(.mini) }
            }
            worktreeStatusControls(worktree)
            Text(worktree.path).font(.caption2.monospaced()).foregroundStyle(.secondary).lineLimit(1)
        }
        .padding(.vertical, 3)
        .padding(.leading, worktree.hierarchy?.role == "child" ? 16 : 0)
    }

    private func hierarchyWorktrees(_ inventory: ClientManagedGitRepository) -> [ClientManagedWorktree] {
        // The inventory already scopes these edges to one repository.
        let rows = inventory.worktrees.filter { $0.availability != "missing" }
        let ids = Set(rows.map(\.worktreeId))
        let groups = Dictionary(grouping: rows) { tree in
            tree.hierarchy?.parentWorktreeId.flatMap { ids.contains($0) ? $0 : nil }
        }
        var stack = Array((groups[nil] ?? []).reversed())
        var visible: [ClientManagedWorktree] = []
        var seen = Set<String>()
        while let tree = stack.popLast() {
            guard seen.insert(tree.worktreeId).inserted else { continue }
            visible.append(tree)
            if expandedParentWorktrees.contains(tree.worktreeId), let children = groups[tree.worktreeId] {
                stack.append(contentsOf: children.reversed())
            }
        }
        return visible
    }

    private func detailPane(_ detail: ClientManagedRepositoryDetail) -> some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 16) {
                let available = detail.inventory.worktrees.filter { $0.availability != "missing" }
                if available.count > 1 {
                    CorptiePicker("Worktree", selection: Binding(get: { manager.selectedWorktreeID ?? "" }, set: { id in
                        Task { await manager.select(id, connection: connection) }
                    })) {
                        ForEach(available) { worktree in
                            Text((worktree.hierarchy?.role == "child" ? "↳ " : "") + (worktree.branchName ?? worktree.path)).tag(worktree.worktreeId)
                        }
                    }
                    .labelsHidden()
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                integrationActions(detail.inventory)
                if let worktree = manager.selectedWorktree {
                    worktreeOverview(worktree)
                    worktreeChanges(worktree)
                    worktreeAssociations(worktree)
                    worktreeActions(worktree)
                }
                if let service = manager.service { serviceCard(service) }
                if let job = manager.visibleJob { jobCard(job) }
            }
            .padding(20)
            .frame(maxWidth: 820, alignment: .leading)
        }
        .refreshable { await manager.load(repository.id, connection: connection, force: true) }
    }

    private func integrationActions(_ inventory: ClientManagedGitRepository) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Button {
                scanningMainRepository = true
                Task {
                    defer { scanningMainRepository = false }
                    do {
                        let api = ClientWorktreeAPI(transport: try await connection.transport())
                        let scanned = try await api.repository(repository.id, forceFresh: true)
                        let branches = try await api.branches(repository.id)
                        guard manager.detail?.repository.id == scanned.repository.id else { return }
                        let registered = Set(scanned.inventory.worktrees.compactMap(\.branchName))
                        branchNames = scanned.inventory.worktrees.filter { $0.availability == "available" && !$0.isDetached }
                            .compactMap(\.branchName) + branches.filter {
                                $0.worktreeId == nil && $0.worktreePath == nil && !registered.contains($0.name)
                            }.map(\.name)
                        scannedMainRepository = scanned.inventory
                        planScope = .main
                    } catch { manager.errorMessage = error.localizedDescription }
                }
            } label: {
                Label(scanningMainRepository ? PadL10n("正在扫描工作树…") : PadL10n("合并至目标分支"), systemImage: "arrow.triangle.merge")
                    .frame(maxWidth: .infinity)
            }
            .buttonStyle(.corptieActionRow)
            .disabled(scanningMainRepository || manager.planning || manager.jobBusy
                || (manager.visibleJob.map { $0.status != "completed" } ?? false))
            .accessibilityIdentifier("worktree.integrate.preflight")

            Text("\(inventory.pendingWorktreeCount) 个待合并 Worktree")
                .font(.footnote).foregroundStyle(.secondary)
            Text("选择来源和目标分支，审查后确认本地合并。")
                .font(.caption).foregroundStyle(.secondary)
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(.thinMaterial, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
    }

    private func worktreeOverview(_ worktree: ClientManagedWorktree) -> some View {
        card("状态", systemImage: "info.circle") {
            worktreeStatusControls(worktree)
            infoRow("分支", worktree.branchName ?? "游离 HEAD", monospaced: true)
            infoRow("路径", worktree.path, monospaced: true)
            if let oid = worktree.headOid { infoRow("HEAD", String(oid.prefix(12)), monospaced: true) }
            let target = worktree.hierarchy.map { $0.comparison.branchName ?? "—" } ?? manager.detail?.inventory.mainBranch ?? "—"
            infoRow("比较目标", target, monospaced: true)
            infoRow("分支关系",
                    "领先 \(worktree.hierarchy?.comparison.ahead ?? worktree.aheadOfMain ?? 0) · 落后 \(worktree.hierarchy?.comparison.behind ?? worktree.behindMain ?? 0)")
            if let summary = worktree.statusSummary, !summary.isEmpty { Text(summary).font(.footnote).foregroundStyle(.secondary) }
            if let operation = worktree.operationState { Label("正在进行 Git 操作：\(operation)", systemImage: "exclamationmark.triangle.fill").foregroundStyle(.orange) }
            if worktree.isLocked { Label(worktree.lockReason ?? PadL10n("Worktree 已锁定"), systemImage: "lock.fill").foregroundStyle(.orange) }
        }
    }

    @ViewBuilder private func worktreeChanges(_ worktree: ClientManagedWorktree) -> some View {
        if !worktree.changedFiles.isEmpty || !worktree.conflictFiles.isEmpty {
            card("文件", systemImage: "doc.on.doc") {
                if let stat = worktree.diffStat { Text(stat).font(.caption.monospaced()).foregroundStyle(.secondary) }
                ForEach(worktree.conflictFiles, id: \.self) { file in
                    Label(file, systemImage: "exclamationmark.triangle.fill").foregroundStyle(.red).font(.footnote.monospaced())
                }
                ForEach(worktree.changedFiles.prefix(80), id: \.self) { file in
                    Text(file).font(.footnote.monospaced()).textSelection(.enabled)
                }
                if worktree.changedFiles.count > 80 { Text("另有 \(worktree.changedFiles.count - 80) 个文件").foregroundStyle(.secondary) }
            }
        }
    }

    @ViewBuilder private func worktreeAssociations(_ worktree: ClientManagedWorktree) -> some View {
        if !worktree.associations.isEmpty {
            card(phoneStore == nil ? "关联会话" : "关联任务会话", systemImage: "link") {
                ForEach(Array(worktree.associations.enumerated()), id: \.offset) { _, association in
                    Button {
                        if let session = association.sessionId { openSession(session) }
                    } label: {
                        HStack {
                            VStack(alignment: .leading) {
                                Text(association.taskTitle ?? association.title ?? association.logicalSessionId)
                                if let task = association.workerSessionId { Text(task).font(.caption).foregroundStyle(.secondary) }
                            }
                            Spacer()
                            if association.active { statusPill("活跃", color: .green) }
                            Image(systemName: "chevron.right").foregroundStyle(.tertiary)
                        }
                    }
                    .buttonStyle(.corptieRow)
                    .disabled(association.sessionId == nil)
                }
            }
        }
    }

    private func worktreeActions(_ worktree: ClientManagedWorktree) -> some View {
        card("操作", systemImage: "wrench.and.screwdriver") {
            Button("检查本地目录", systemImage: "folder.badge.gearshape") {
                if let repositoryID = manager.detail?.repository.id {
                    localStateWorktree = PadWorktreeLocalStateTarget(repositoryID: repositoryID, worktree: worktree)
                }
            }
            .buttonStyle(.corptieActionRow)
            .disabled(worktree.availability != "available")
            .accessibilityIdentifier("worktree.local-state.inspect")
            let busy = manager.busyWorktreeIDs.contains(worktree.worktreeId)
            if worktree.operationState != nil {
                Button("继续 Git 操作", systemImage: "play.fill") {
                    pendingGitOperation = .init(worktree: worktree, action: "continue")
                }.buttonStyle(.corptieActionRow).disabled(busy || !worktree.conflictFiles.isEmpty)
                Button("中止 Git 操作", systemImage: "xmark.circle", role: .destructive) {
                    pendingGitOperation = .init(worktree: worktree, action: "abort")
                }.buttonStyle(.corptieActionRow).disabled(busy)
            }
            if let hierarchy=worktree.hierarchy {
                ConversationHierarchyActions(hierarchy:hierarchy,api:{
                    ClientWorkerSessionHierarchyAPI(transport:try await connection.transport(),surface:.pairedDevice)
                },prepare:{action,receipt in
                    guard let inventory = manager.detail?.inventory else { return }
                    if let candidate = await manager.prepareCandidate(connection: connection, request: {
                        try ClientWorktreePlanRequest.hierarchy(hierarchy, action: action, receiptID: receipt,
                            worktreeID: worktree.worktreeId) { parent in
                            inventory.worktrees.compactMap { $0.hierarchy?.parentWorkerSessionId == parent ? $0.worktreeId : nil }
                        }
                    }) {
                        preparedCandidate = candidate
                        showingJobReview = true
                    }
                },openParent:openSession)
            }
            if worktree.isMaintenanceRoot {
                Button("提交主 Worktree 修改", systemImage: "checkmark.circle") { prepare(worktree) }
                    .buttonStyle(.corptieActionRow)
                    .disabled(busy || worktree.dirty != true)
            } else if worktree.hierarchy == nil {
                Button("分支操作…", systemImage: "arrow.triangle.merge") { prepare(worktree) }.buttonStyle(.corptieActionRow)
                    .disabled(busy)
                Button("从本地主分支同步", systemImage: "arrow.triangle.2.circlepath") {
                    pendingSync = worktree
                }.buttonStyle(.corptieActionRow)
                .disabled(busy || worktree.availability != "available" || (worktree.behindMain ?? 0) == 0)
            }
            if let push = manager.pushStatuses[worktree.worktreeId] {
                Button("推送到 GitHub", systemImage: "arrow.up.circle") {
                    Task { await manager.push(worktree, connection: connection) }
                }
                .buttonStyle(.corptieActionRow)
                .disabled(busy || !push.available || !push.pending)
                if let destination = push.destinationUrl { Text(destination).font(.caption).foregroundStyle(.secondary).textSelection(.enabled) }
                if let error = push.error { Text(error).font(.caption).foregroundStyle(.orange) }
            }
            Divider()
            Button(worktree.isStaleRegistration ? PadL10n("清理失效登记") : PadL10n("删除 Worktree 与本地分支"), systemImage: "trash", role: .destructive) {
                if deletionBlocker(worktree) == nil { pendingDelete = worktree }
                else { manager.errorMessage = deletionBlocker(worktree) }
            }.buttonStyle(.corptieActionRow).disabled(busy || worktree.isMaintenanceRoot)
        }
    }

    private func serviceCard(_ status: ClientDevelopmentServiceStatus) -> some View {
        card("开发服务", systemImage: "server.rack") {
            HStack {
                statusPill(serviceLabel(status.service), color: status.service.healthy == true ? .green : status.service.running == true ? .orange : .secondary)
                if status.toolset.requiresUpdate { statusPill("Toolset 待更新", color: .orange) }
                else if status.toolset.installed { statusPill("Toolset 已安装", color: .green) }
            }
            Picker("服务配置", selection: Binding(get: { status.toolset.selectedProfile }, set: { profile in
                Task { await manager.serviceAction(status.toolset.installed ? "profile" : "initialize",
                                                   profileID: profile, connection: connection) }
            })) {
                ForEach(status.toolset.profiles) { profile in Text(profile.label).tag(profile.id) }
            }
            .corptiePickerStyle()
            .disabled(manager.serviceBusy || status.toolset.profiles.isEmpty)
            HStack {
                if status.service.running == true {
                    Button("重新构建并启动", systemImage: "hammer") {
                        Task { await manager.serviceAction("restart", profileID: status.toolset.selectedProfile, connection: connection) }
                    }
                    .buttonStyle(.corptieAction)
                    Button("停止", systemImage: "stop.fill", role: .destructive) {
                        Task { await manager.serviceAction("stop", connection: connection) }
                    }
                    .buttonStyle(.corptieAction)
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
        card("集成任务", systemImage: "arrow.triangle.merge") {
            HStack {
                statusPill(jobStatus(job.status), color: job.status == "completed" ? .green : job.status == "failed" ? .red : .blue)
                Text("\(job.progress.completed) / \(job.progress.total)").foregroundStyle(.secondary)
            }
            ProgressView(value: job.progress.fraction)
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
            if job.phase != "awaiting_integration_acceptance" {
                Text("阶段：\(job.phase)").font(.footnote).foregroundStyle(.secondary)
            }
            if job.phase == "awaiting_integration_acceptance",let workerSessionID=job.graphExecution?.acceptanceLogicalSessionID {
                ConversationIntegrationAcceptance(workerSessionID:workerSessionID,api:{
                    ClientWorkerSessionHierarchyAPI(transport:try await connection.transport(),surface:.pairedDevice)
                },openParent:openSession) { status in
                    Button("继续合并到 \(job.plan.targetBranchName ?? "—")") { Task { await manager.jobAction("retry",connection:connection) } }
                        .buttonStyle(.corptieActionRow)
                        .disabled(status?.mayPromote != true || manager.jobBusy)
                }
            }
            ForEach(job.plan.blockingRisks, id: \.code) { risk in
                Label(risk.message, systemImage: "exclamationmark.triangle.fill").font(.footnote).foregroundStyle(.orange)
            }
            ForEach(job.plan.items) { item in
                HStack(alignment: .top) {
                    Text(item.branchName ?? item.worktreeId).lineLimit(1)
                    Spacer()
                    Text("提交 \(item.commitStatus) · 合并 \(item.mergeStatus)")
                        .font(.caption).foregroundStyle(.secondary)
                }
                if let error = item.error, !error.isEmpty, job.diagnosticText == nil, job.error == nil {
                    WorktreeErrorDetailsView(error, showSummary: false)
                }
            }
            if job.hasMergeConflict {
                Label(PadL10n("存在合并冲突"), systemImage: "exclamationmark.triangle.fill")
                    .font(.footnote).foregroundStyle(.orange)
            }
            if let diagnostic = job.diagnosticText ?? job.error {
                WorktreeErrorDetailsView(diagnostic, summary: job.errorSummary, showSummary: !job.hasMergeConflict)
            }
            let actions = horizontalSizeClass == .compact
                ? AnyLayout(VStackLayout(alignment: .leading)) : AnyLayout(HStackLayout())
            actions {
                if job.status == "awaiting_confirmation" {
                    Button("查看并确认计划", systemImage: "checkmark.seal") { showingJobReview = true }
                        .buttonStyle(.corptieAction)
                }
                if job.supports("repreflight") {
                    Button("重新校验并生成后续计划", systemImage: "arrow.triangle.merge") {
                        Task {
                            if await manager.jobAction("repreflight", connection: connection),
                               manager.visibleJob?.status == "awaiting_confirmation" { showingJobReview = true }
                        }
                    }
                    .buttonStyle(.corptieAction)
                } else if job.supports("resolve_commit_policy") || job.supports("resolve_commit_policy_residue") {
                    Button("处理 Markdown 并继续", systemImage: "doc.badge.gearshape") {
                        markdownJob = job
                    }
                    .buttonStyle(.corptieAction)
                    .accessibilityIdentifier("worktree.commit-policy.open")
                } else if job.status == "paused",job.phase != "awaiting_integration_acceptance" {
                    if job.supports("retry") {
                    Button("重新验证并继续", systemImage: "arrow.clockwise") {
                        Task { await manager.jobAction("retry", connection: connection) }
                    }
                    .buttonStyle(.corptieAction)
                    }
                    if job.supports("resolve_conflict_with_agent") {
                        Button("交给 BOT 解决冲突", systemImage: "person.crop.circle.badge.gearshape") {
                            Task { await manager.jobAction("resolve-conflict", connection: connection) }
                        }
                        .buttonStyle(.corptieAction)
                    }
                }
                if job.supports("resume") {
                    Button("继续合并") { Task { await manager.jobAction("resume", connection: connection) } }
                        .buttonStyle(.corptieAction)
                }
                if job.canStopKeepingMerges {
                    Button(PadL10n("停止任务，保留已合并结果"), systemImage: "stop.circle") { stopJobID = job.id }
                        .buttonStyle(.corptieAction)
                        .accessibilityIdentifier("worktree.integrate.cancel")
                    Button(PadL10n("查看回滚范围"), role: .destructive) { rollbackJob = job }
                        .buttonStyle(.corptieAction)
                        .accessibilityIdentifier("worktree.integrate.review-rollback")
                } else if job.canCancel && (job.plan.operationType == "sync" || job.status == "awaiting_confirmation") {
                    Button(PadL10n("取消任务"), role: .destructive) {
                        Task {
                            guard manager.job?.id == job.id else { return }
                            await manager.jobAction("cancel", reviewedJob: job.status == "awaiting_confirmation" ? job : nil,
                                                    connection: connection)
                        }
                    }.buttonStyle(.corptieAction)
                }
            }.disabled(manager.jobBusy || manager.planning)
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
            if let recovery = job.recovery { Text(recovery.message).font(.footnote).textSelection(.enabled) }
        }
    }

    private func prepare(_ worktree: ClientManagedWorktree) {
        guard worktree.hierarchy == nil else {
            manager.errorMessage = "请使用父子 Worktree 的专属集成操作。"
            return
        }
        Task {
            if let draft = await manager.prepareOperation(worktree, connection: connection) { operationDraft = draft }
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

    private func worktreeLabel(_ worktree: ClientManagedWorktree) -> String {
        if worktree.isStaleRegistration { return "登记失效" }
        if worktree.availability != "available" { return "不可用" }
        if worktree.operationState != nil { return "操作中" }
        if worktree.dirty == true { return "未提交" }
        if worktree.isMaintenanceRoot { return "干净" }
        if worktree.pendingIntegration { return "待合并" }
        if worktree.mergedIntoMain == true { return "已合并" }
        return "待合并"
    }
    private func worktreeColor(_ worktree: ClientManagedWorktree) -> Color {
        if worktree.availability != "available" { return .red }
        if worktree.operationState != nil || worktree.dirty == true { return .orange }
        if worktree.isMaintenanceRoot { return .green }
        if worktree.pendingIntegration { return .blue }
        if worktree.mergedIntoMain == true { return .purple }
        return .secondary
    }

    private func worktreeStatusControls(_ worktree: ClientManagedWorktree) -> some View {
        HStack(spacing: 6) {
            if let hierarchy=worktree.hierarchy {
                statusPill(hierarchy.role == "child" ? "子分支" : "集成分支", color:.blue)
                if let ahead=hierarchy.comparison.ahead, let behind=hierarchy.comparison.behind {
                    Text("↑ \(ahead) · ↓ \(behind)").font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                }
            } else {
            if worktree.isMaintenanceRoot { statusPill(worktree.branchName ?? "主工作树", color: .blue) }
            if worktree.isMaintenanceRoot && worktree.dirty != true {
                statusPill(worktreeLabel(worktree), color: worktreeColor(worktree))
            } else {
                operationStatus(worktreeLabel(worktree), color: worktreeColor(worktree), worktree: worktree)
                    .accessibilityIdentifier("worktree.operation.\(worktree.worktreeId)")
            }
            if !worktree.isMaintenanceRoot {
                if worktree.synchronizedWithMain == true {
                    statusPill("已同步", color: .green)
                } else {
                    operationStatus("未同步", color: .orange, worktree: worktree)
                        .accessibilityIdentifier("worktree.synchronize.\(worktree.worktreeId)")
                }
            }
            }
        }
    }

    private func operationStatus(_ title: String, color: Color, worktree: ClientManagedWorktree) -> some View {
        Button { prepare(worktree) } label: {
            statusPill(title, color: color)
                .frame(minHeight: 32)
                .contentShape(Rectangle())
        }
        .buttonStyle(.corptieShaped)
        .accessibilityHint("打开 Worktree 操作")
        .disabled(!manager.busyWorktreeIDs.isEmpty || manager.planning
                  || worktree.availability != "available" || worktree.operationState != nil)
    }
    private func serviceLabel(_ service: ClientRepositoryServiceStatus) -> String {
        if service.running == true, service.healthy == true { return "运行正常" }
        if service.running == true { return "运行异常" }
        return "已停止"
    }
    private func jobStatus(_ value: String) -> String {
        ["awaiting_confirmation": "等待确认", "queued": "已排队", "running": "执行中",
         "paused": "已暂停", "completed": "已完成", "failed": "失败",
         "cancellation_requested": "正在取消", "canceled": "已取消", "cancelled": "已取消", "replanning": "正在重建计划"][value] ?? value
    }

    private func card<Content: View>(_ title: String, systemImage: String, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            Label(title, systemImage: systemImage).font(.headline)
            content()
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(.thinMaterial, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
    }

    private func infoRow(_ label: String, _ value: String, monospaced: Bool = false) -> some View {
        HStack(alignment: .firstTextBaseline) {
            Text(label).foregroundStyle(.secondary).frame(width: 76, alignment: .leading)
            Text(value).font(monospaced ? .footnote.monospaced() : .body).textSelection(.enabled)
        }
    }

    private func statusPill(_ text: String, color: Color) -> some View {
        Text(text).font(.caption.weight(.semibold)).foregroundStyle(color)
            .padding(.horizontal, 8).padding(.vertical, 4)
            .background(color.opacity(0.12), in: Capsule())
    }
}

private struct PadWorktreeOperationSheet: View {
    @Environment(\.dismiss) private var dismiss
    @State var draft: PadWorktreeOperationDraft
    let generateMessage: () async throws -> String
    @State private var generating = false
    @State private var messageError: String?
    let confirm: (PadWorktreeOperationDraft) -> Void
    var body: some View {
        NavigationStack {
            Form {
                Section("Worktree") {
                    LabeledContent("分支", value: draft.worktree.branchName ?? "游离 HEAD")
                    Text(draft.worktree.path).font(.caption.monospaced()).textSelection(.enabled)
                }
                if !draft.worktree.isMaintenanceRoot {
                    Picker("分支操作", selection: $draft.operation) {
                        Text("请选择").tag(PadWorktreeOperationDraft.Operation.none)
                        if draft.worktree.dirty == true {
                            Text("只提交当前分支").tag(PadWorktreeOperationDraft.Operation.commit)
                        }
                        Text("从本地主分支同步").tag(PadWorktreeOperationDraft.Operation.sync)
                        if draft.worktree.hierarchy == nil {
                            Text("合并到主分支").tag(PadWorktreeOperationDraft.Operation.merge)
                            Text("合并到主分支后同步回来").tag(PadWorktreeOperationDraft.Operation.mergeAndSync)
                        }
                    }
                    .corptiePickerStyle()
                }
                if draft.worktree.dirty == true && [.commit, .merge, .mergeAndSync].contains(draft.operation) {
                    Section("提交修改") {
                        TextField("提交信息", text: $draft.commitMessage, axis: .vertical).lineLimit(3...6)
                        Button(generating ? PadL10n("生成中…") : PadL10n("自动填写")) {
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
                        }.corptieFormRow().disabled(generating)
                        if let messageError { Text(messageError).font(.caption).foregroundStyle(.red) }
                        if draft.protection?.requiresDecision == true {
                            Picker("私密文件", selection: Binding(get: { draft.privateFilesDecision ?? "" },
                                                                  set: { draft.privateFilesDecision = $0 })) {
                                Text("请选择处理方式").tag("")
                                Text("忽略并继续").tag("ignore")
                                Text("包含并继续").tag("include")
                            }
                            .corptiePickerStyle()
                            Toggle("以后不再提醒", isOn: $draft.neverRemindPrivateFiles)
                            ForEach(draft.protection?.protectedPaths ?? [], id: \.self) { Text($0).font(.caption.monospaced()) }
                        }
                    }
                }
                if !draft.worktree.isMaintenanceRoot {
                    Section("执行") {
                        Toggle("完成后重启开发服务", isOn: $draft.restartService)
                    }
                }
            }
            .navigationTitle(draft.worktree.isMaintenanceRoot ? PadL10n("提交修改") : PadL10n("Worktree 操作"))
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() }.buttonStyle(.corptieInline) }
                ToolbarItem(placement: .confirmationAction) {
                    Button("执行") { confirm(draft); dismiss() }.buttonStyle(.corptieInline)
                        .disabled(!draft.canExecute)
                }
            }
        }.presentationDetents([.medium, .large])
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
        NavigationStack {
            Form {
                if scope == .custom {
                    Picker("操作", selection: $operation) {
                        Text("按顺序合并").tag(ClientWorktreePlanOperation.merge)
                        Text("仅同步分支").tag(ClientWorktreePlanOperation.synchronize)
                        Text("收敛到目标分支").tag(ClientWorktreePlanOperation.converge)
                    }
                    .corptiePickerStyle()
                }
                Section("来源 Worktree") {
                    HStack {
                        Button(scope == .main ? PadL10n("全选") : PadL10n("全选待合并")) {
                            sources = candidates.filter { scope == .main || $0.pendingIntegration }.map(\.worktreeId)
                        }
                        .buttonStyle(.corptieAction)
                        Spacer()
                        Button("清空") { sources = [] }.buttonStyle(.corptieAction)
                    }
                    .font(.footnote)
                    ForEach(candidates) { tree in
                        Toggle(isOn: Binding(
                            get: { sources.contains(tree.worktreeId) },
                            set: { enabled in
                                if enabled, !sources.contains(tree.worktreeId) { sources.append(tree.worktreeId) }
                                else if !enabled { sources.removeAll { $0 == tree.worktreeId } }
                            }
                        )) {
                            Text(tree.branchName ?? tree.path)
                            if let hierarchy = tree.hierarchy {
                                Text(hierarchy.role == "child" ? "包含父分支及同级子会话的依赖" : "集成分支 · \(hierarchy.childCount) 个子会话")
                                    .font(.caption).foregroundStyle(.secondary)
                            }
                        }
                    }
                }
                if scope == .custom && sources.count > 1 {
                    Section("执行顺序") {
                        ForEach(sources, id: \.self) { id in
                            Text(inventory.worktrees.first { $0.worktreeId == id }?.branchName ?? id)
                        }
                        .onMove { offsets, destination in sources.move(fromOffsets: offsets, toOffset: destination) }
                    }
                }
                if scope == .custom {
                    Picker("目标分支", selection: $target) {
                        ForEach(targets) { tree in
                            Text(tree.branchName ?? tree.path).tag(tree.worktreeId)
                        }
                    }
                    .corptiePickerStyle()
                }
            }
            .navigationTitle(scope == .main ? PadL10n("选择合并至 main 的 Worktree") : PadL10n("分支操作"))
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() }.buttonStyle(.corptieInline) }
                ToolbarItem(placement: .confirmationAction) {
                    Button("审查分支操作") { submit(operation, scope == .main ? sources.sorted() : sources, target); dismiss() }
                        .buttonStyle(.corptieInline)
                        .disabled((try? ClientWorktreePlanRequest(operation: operation, sources: sources, target: target)) == nil
                            || !targets.contains { $0.worktreeId == target }
                            || !Set(sources).isSubset(of: Set(candidates.map(\.worktreeId))))
                }
            }
        }
        .onChange(of: targets.map(\.worktreeId), initial: true) { _, ids in
            if !ids.contains(target) {
                target = ids.contains(inventory.mainWorktreeId) ? inventory.mainWorktreeId : (ids.first ?? "")
            }
        }
        .onChange(of: candidates.map(\.worktreeId)) { _, ids in
            let allowed = Set(ids)
            sources.removeAll { !allowed.contains($0) }
        }
        .presentationDetents([.large])
    }
}

private struct PadWorktreeJobReview: View {
    @Environment(\.dismiss) private var dismiss
    let plan: ClientWorktreePlan
    let canExecute: Bool
    let cancelTitle: String
    var failure: String? = nil
    let confirm: ([ClientWorktreeCommitDecision]) async -> Bool
    let cancel: () async -> Bool
    @State private var decisions: [String: String] = [:]
    @State private var neverRemind: Set<String> = []
    @State private var submitting = false
    var body: some View {
        NavigationStack {
            List {
                if let failure { Text(failure).foregroundStyle(.red) }
                Section("计划") {
                    LabeledContent("操作", value: plan.operationType ?? "merge")
                    LabeledContent("目标", value: plan.targetBranchName ?? "—")
                    if plan.taskScope != nil {
                        let sources=plan.items.filter { plan.sourceWorktreeIds?.contains($0.worktreeId) == true }
                            .compactMap(\.branchName).joined(separator:", ")
                        let target=plan.targetBranchName ?? "—"
                        Text(plan.operationType == "sync" ? "\(target) → \(sources)" : "\(sources) → \(target)")
                        if plan.operationType == "sync" {
                            Text("仅更新来源分支，基线分支保持不变。同步方式：\(plan.syncStrategy ?? "auto")")
                                .font(.caption).foregroundStyle(.secondary)
                        }
                    }
                    LabeledContent("Worktree", value: "\(plan.items.count)")
                    Text("仅执行本地操作，不会推送到远程。请检查来源、顺序及受保护文件，再确认。")
                        .font(.footnote).foregroundStyle(.secondary)
                }
                if let steps = plan.orchestration?.steps, !steps.isEmpty {
                    Section("集成步骤") {
                        ForEach(Array(steps.enumerated()), id: \.offset) { index, step in
                            Text("\(index + 1). \(step.label)")
                        }
                    }
                } else if !plan.mergeOrder.isEmpty {
                    Section("执行顺序") {
                        ForEach(Array(plan.mergeOrder.enumerated()), id: \.offset) { index, id in
                            Text("\(index + 1). \(plan.items.first { $0.worktreeId == id }?.branchName ?? id)")
                        }
                    }
                }
                if !plan.blockingRisks.isEmpty {
                    Section("阻塞风险") {
                        ForEach(plan.blockingRisks, id: \.code) { risk in
                            Label(risk.message, systemImage: "exclamationmark.triangle.fill").foregroundStyle(.orange)
                        }
                    }
                }
                ForEach(plan.items) { item in
                    Section(item.branchName ?? item.path) {
                        Text(item.path).font(.caption.monospaced()).foregroundStyle(.secondary).textSelection(.enabled)
                        Text(item.statusSummary).font(.footnote)
                        LabeledContent("领先 / 落后", value: "\(item.aheadOfMain ?? 0) / \(item.behindMain ?? 0)")
                        LabeledContent("提交", value: item.commitStatus)
                        LabeledContent("合并", value: item.mergeStatus)
                        if let commitMessage = item.commitMessage, !commitMessage.isEmpty {
                            LabeledContent("提交信息", value: commitMessage)
                        }
                        if !item.changedFiles.isEmpty {
                            DisclosureGroup("修改文件（\(item.changedFiles.count)）") {
                                ForEach(item.changedFiles, id: \.self) { Text($0).font(.caption.monospaced()) }
                            }
                        }
                        if !item.associations.isEmpty {
                            DisclosureGroup("关联会话（\(item.associations.count)）") {
                                ForEach(item.associations, id: \.logicalSessionId) { association in
                                    Text(association.taskTitle ?? association.title ?? association.logicalSessionId)
                                        .font(.footnote)
                                }
                            }
                        }
                        ForEach(item.risks, id: \.code) { risk in
                            Label(risk.message, systemImage: "exclamationmark.triangle")
                                .font(.footnote).foregroundStyle(.orange)
                        }
                        if !item.conflictFiles.isEmpty {
                            Label("有 \(item.conflictFiles.count) 个冲突文件", systemImage: "exclamationmark.triangle.fill")
                                .foregroundStyle(.red)
                        }
                        if item.commitProtection?.requiresDecision == true {
                            Picker("私密文件", selection: Binding(get: { decisions[item.worktreeId] ?? "" },
                                                                  set: { decisions[item.worktreeId] = $0 })) {
                                Text("请选择处理方式").tag("")
                                Text("忽略").tag("ignore"); Text("包含").tag("include")
                            }
                            .corptiePickerStyle()
                            ForEach(item.commitProtection?.protectedPaths ?? [], id: \.self) { Text($0).font(.caption.monospaced()) }
                            Toggle("以后不再提醒", isOn: Binding(
                                get: { neverRemind.contains(item.worktreeId) },
                                set: { enabled in
                                    if enabled { neverRemind.insert(item.worktreeId) } else { neverRemind.remove(item.worktreeId) }
                                }
                            ))
                        }
                    }
                }
            }
            .navigationTitle("审查集成计划")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(cancelTitle) {
                        submitting = true
                        Task { if await cancel() { dismiss() }; submitting = false }
                    }.buttonStyle(.corptieInline).disabled(submitting || !canExecute)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("确认并执行") {
                        let selected = plan.items.compactMap { item -> ClientWorktreeCommitDecision? in
                            guard item.commitProtection?.requiresDecision == true else { return nil }
                            return ClientWorktreeCommitDecision(worktreeId: item.worktreeId,
                                decision: decisions[item.worktreeId] ?? "",
                                neverRemind: neverRemind.contains(item.worktreeId))
                        }
                        submitting = true
                        Task { if await confirm(selected) { dismiss() }; submitting = false }
                    }.buttonStyle(.corptieInline)
                    .disabled(!plan.blockingRisks.isEmpty || !canExecute
                               || submitting || plan.items.contains { item in
                                   item.commitProtection?.requiresDecision == true
                                       && !["ignore", "include"].contains(decisions[item.worktreeId] ?? "")
                               })
                }
            }
        }
        .interactiveDismissDisabled(submitting || cancelTitle == "取消计划")
    }
}

struct PadConflictProcessingPanel: View {
    let target: ConflictProcessingTarget
    let connection: PadConnection
    var body: some View {
        ConflictProcessingPanel(target: target, transport: { try await connection.transport() })
    }
}

private struct PadBranchIntegrationFlow: View {
    let inventory: ClientManagedGitRepository
    let branches: [String]
    let connection: PadConnection
    let manager: PadWorktreeStore
    @Environment(\.dismiss) private var dismiss
    @State private var target: String
    @State private var comparedTarget: String?
    @State private var rows: [ClientBranchComparison] = []
    @State private var selected: Set<String> = []
    @State private var candidate: ClientIntegrationCandidate?
    @State private var error: String?
    @State private var busy = false
    @State private var retry = 0

    init(inventory: ClientManagedGitRepository, branches: [String], connection: PadConnection, manager: PadWorktreeStore) {
        self.inventory = inventory
        let targets = Set(inventory.worktrees.compactMap { tree -> String? in
            guard let binding = tree.projectGitBinding else { return tree.branchName }
            return binding.isReady && binding.worktreeId == tree.worktreeId && binding.branchName == tree.branchName
                ? tree.branchName : nil
        })
        let checkedOut = Set(inventory.worktrees.compactMap(\.branchName))
        self.branches = branches.filter { !checkedOut.contains($0) || targets.contains($0) }
        self.connection = connection
        self.manager = manager
        _target = State(initialValue: inventory.worktrees.first(where: \.isMain)?.branchName ?? inventory.mainBranch ?? "")
    }

    var body: some View {
        Group {
            if let candidate {
                PadCandidateReview(candidate: candidate, connection: connection, manager: manager)
            } else {
                NavigationStack {
                    Form {
                        if let error { Text(error).foregroundStyle(.red) }
                        Group {
                            WorktreeTargetPicker(title: PadL10n("目标分支"), choices: branches, id: \.self, name: \.self,
                                                 selection: $target) { _, _ in EmptyView() }
                            Section("来源分支") {
                                if comparedTarget != target {
                                    if error == nil { ProgressView() }
                                    else { Button("重试") { retry += 1 }.corptieFormRow() }
                                } else if rows.isEmpty { Text("没有需要合并到此目标的分支。") }
                                else {
                                    HStack {
                                        Button("全选") { selected = Set(rows.map(\.name)) }
                                        Spacer()
                                        Button("清空") { selected = [] }
                                    }.buttonStyle(.corptieAction)
                                    ForEach(rows, id: \.name) { row in
                                        Toggle(isOn: Binding(get: { selected.contains(row.name) }, set: {
                                            if $0 { selected.insert(row.name) } else { selected.remove(row.name) }
                                        })) { Text(row.name); Text("↑ \(row.ahead)  ↓ \(row.behind)") }
                                    }
                                }
                            }
                            if ([target] + selected.sorted()).contains(where: { name in
                                !inventory.worktrees.contains { $0.branchName == name }
                            }) { Text("审查时会为尚未检出的所选分支创建 Worktree，关闭审查后会保留。") }
                        }
                    }
                    .disabled(busy)
                    .navigationTitle("合并至目标分支")
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) {
                            Button("关闭") { dismiss() }.buttonStyle(.corptieInline).disabled(busy)
                        }
                        ToolbarItem(placement: .confirmationAction) {
                            if busy { ProgressView() }
                            else {
                                Button("审查合并") { Task { await review() } }
                                    .buttonStyle(.corptieInline)
                                    .disabled(comparedTarget != target || selected.isEmpty)
                            }
                        }
                    }
                }
                .task(id: [target, String(retry)]) { await compare() }
            }
        }
        .interactiveDismissDisabled(busy)
    }

    private func compare() async {
        let branch = target
        comparedTarget = nil
        selected = []
        error = nil
        guard !branch.isEmpty else { error = "请选择目标分支。"; return }
        do {
            let api = ClientWorktreeAPI(transport: try await connection.transport())
            let comparisons = try await api.compareBranches(inventory.repositoryId, target: branch)
            guard !Task.isCancelled, target == branch else { return }
            let destination = inventory.worktrees.first { $0.branchName == branch }
            let byName = Dictionary(grouping: inventory.worktrees, by: \.branchName)
            let available = Set(branches + inventory.worktrees.filter {
                $0.availability == "available" && !$0.isDetached
            }.compactMap(\.branchName))
            let dirty = Set(inventory.worktrees.filter { $0.dirty == true }.compactMap(\.branchName))
            let maintenance = Set(inventory.worktrees.compactMap { $0.isProjectMaintenance == true ? $0.branchName : nil })
            rows = comparisons.filter {
                available.contains($0.name)
                    && ClientWorktreeProjectBinding.allows(source: byName[$0.name]?.first?.projectGitBinding,
                        sourceProjectID: byName[$0.name]?.first?.projectId, target: destination?.projectGitBinding,
                        targetID: destination?.worktreeId, operation: .integrate)
                    && $0.isMergeSource(for: branch, dirty: dirty.contains($0.name),
                                                                isProjectMaintenance: maintenance.contains($0.name))
            }
            selected = Set(rows.map(\.name))
            comparedTarget = branch
        } catch {
            if !Task.isCancelled { self.error = PadWorktreeFailure.describe(error, stage: "比较分支") }
        }
    }

    private func review() async {
        guard !busy, comparedTarget == target, !selected.isEmpty else { return }
        busy = true
        error = nil
        defer { busy = false }
        do {
            let api = ClientWorktreeAPI(transport: try await connection.transport())
            func worktree(_ branch: String) async throws -> String {
                if let tree = inventory.worktrees.first(where: { $0.branchName == branch && $0.availability == "available" }) {
                    return tree.worktreeId
                }
                return try await api.checkout(branch, repository: inventory.repositoryId)
            }
            let request = try await ClientWorktreePlanRequest.branchIntegration(target: target,
                sources: Array(selected), resolveWorktree: worktree)
            candidate = try await api.candidate(repository: inventory.repositoryId, request: request)
        } catch { self.error = PadWorktreeFailure.describe(error, stage: "审查合并") }
    }
}

private struct PadCandidateReview: View {
    @Environment(\.dismiss) private var dismiss
    @State var candidate: ClientIntegrationCandidate
    let connection: PadConnection
    let manager: PadWorktreeStore
    @State private var submission: ClientWorktreeStartRequest?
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
            PadWorktreeJobReview(plan: candidate.plan, canExecute: true, cancelTitle: "关闭", failure: failure,
                confirm: { await start($0) }, cancel: { true })
                .id(candidate.id + ":" + candidate.planFingerprint)
                .interactiveDismissDisabled(submitting)
        }
    }

    private func start(_ decisions: [ClientWorktreeCommitDecision]) async -> Bool {
        let reviewed = candidate
        guard !submitting else { return false }
        guard manager.detail?.repository.id == reviewed.repositoryId else {
            invalidated = true
            return false
        }
        submitting = true
        defer { submitting = false }
        let request = reviewed.startRequest(decisions: decisions, retrying: submission)
        submission = request
        do {
            let api = ClientWorktreeAPI(transport: try await connection.transport())
            let job = try await api.start(repository: reviewed.repositoryId, request: request)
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
            return false
        }
    }
}
