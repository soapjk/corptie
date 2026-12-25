import SwiftUI
import CorptieClientCore
import CorptieConversation

struct CorptieTaskDetailView: View {
    @ObservedObject private var client = EntityAPIClient.shared
    @ObservedObject private var backendClient = BackendClient.shared
    @EnvironmentObject private var router: AppTabRouter
    let task: CorptieWorkerSession
    let contributorRoleIds: [String]
    var isDeletionPending = false
    var onRequestDeletion: (() -> Void)?
    var onRequestReload: () -> Void = {}
    var showsHeader = true
    var embedsInParentScroll = false

    @State private var currentSession: CorptieTaskSessionSummary?
    @State private var memories: [MemoryItem] = []
    @State private var showAgentPicker = false
    @State private var showAgentSwitch = false
    @State private var executionAgentIds = Set<String>()
    @State private var executionError: EntityLaunchError?
    @State private var showEdit = false
    @State private var isUpdatingAutoTitle = false
    @State private var isUpdatingCoordination = false
    @State private var isLaunchingExecution = false
    @State private var sessionCreationAgent: Role?
    @State private var worktreeStatus: CorptieWorkerSessionWorktreeStatus?
    @State private var isLoadingWorktree = false
    @State private var isReclaimingWorktree = false
    @State private var showReclaimConfirmation = false
    @State private var deletionPresentation: CorptieWorkerSession?
    @State private var deletionReason: String?
    @State private var isDeletingCorptieTask = false
    @State private var deletionFeedback: String?
    @State private var showAcceptanceReview = false
    @State private var isRejectingAcceptance = false
    @State private var acceptanceRejectionError: String?

    var body: some View {
        VStack(spacing: 0) {
            if showsHeader {
                detailHeader

                Divider()
                    .opacity(0.5)
            }

            if embedsInParentScroll {
                detailContent
            } else {
                ScrollView {
                    detailContent
                }
            }
        }
        .task(id: task) {
            // 以 task 作为 task 标识：当父层重新拉取、currentSessionId 等字段变化时，
            // 本视图会拿到新的 task 值并重新刷新「当前执行」，避免依赖陈旧的 currentSessionId。
            await refreshExecution()
        }
        .task(id: task.archived == true ? task.id : nil) {
            worktreeStatus = nil
            if task.archived == true { await refreshWorktree() }
        }
        .sheet(isPresented: $showEdit) {
            CorptieTaskEditView(task: task) {
                onRequestReload()
            }
        }
        .sheet(isPresented: $showAgentPicker) {
            RolePickerView(
                selectedIds: $executionAgentIds,
                allowedAgentIds: Set(contributorRoleIds),
                onDone: { selection in
                if let roleId = selection.first {
                    Task {
                        await createExecutionSession(roleId: roleId)
                    }
                }
            })
        }
        .sheet(isPresented: $showAgentSwitch) {
            RolePickerView(
                selectedIds: $executionAgentIds,
                allowedAgentIds: Set(contributorRoleIds),
                onDone: { selection in
                if let roleId = selection.first {
                    Task {
                        _ = await client.updateWorkerSession(workerSessionId: task.id, mainRoleId: roleId)
                        await refreshExecution()
                        onRequestReload()
                    }
                }
            })
        }
        .sheet(item: $sessionCreationAgent) { agent in
            NewSessionCreationSheet(
                fixedAgent: agent,
                fixedCorptieTask: task,
                submitsInBackground: true
            ) { _ in
                Task {
                    await refreshExecution()
                    onRequestReload()
                }
            }
        }
        .alert(L10n("执行失败"), isPresented: Binding(
            get: { executionError != nil },
            set: { if !$0 { executionError = nil } }
        )) {
            Button(L10n("好"), role: .cancel) { executionError = nil }
        } message: {
            Text(executionError?.message ?? "")
        }
        .sheet(isPresented: $showAcceptanceReview) {
            CorptieTaskAcceptanceReviewView(
                task: task,
                isRejecting: isRejectingAcceptance,
                rejectionError: acceptanceRejectionError,
                onClose: { showAcceptanceReview = false },
                onReject: { rejectAutomaticAcceptance() }
            )
        }
        .sheet(item: $deletionPresentation) { task in
            TaskDeletionInspectionView(task: task, client: client, onCancel: { deletionPresentation = nil }) { task, deletionPlan in
                CorptieTaskDeletionConfirmationView(
                    task: task,
                    plan: deletionPlan,
                    cleanupReason: deletionReason,
                    onCancel: { deletionPresentation = nil },
                    onMergeFirst: {
                        deletionPresentation = nil
                        deletionFeedback = L10n(deletionPlan.parentWorkerSessionId == nil
                            ? "Merge the Task Worktree into the target branch before deleting it."
                            : "可先将子分支合并到父分支，或重新选择强制删除。")
                    },
                    onDelete: { force, deleteWorktree, artifactDisposition, options in
                        deleteTask(
                            task, force: force,
                            deleteWorktree: deleteWorktree,
                            artifactDisposition: artifactDisposition, options: options
                        )
                    }
                )
            }
        }
        .alert(L10n("删除会话"), isPresented: Binding(
            get: { deletionFeedback != nil },
            set: { if !$0 { deletionFeedback = nil } }
        )) {
            Button(L10n("OK"), role: .cancel) { deletionFeedback = nil }
        } message: {
            Text(deletionFeedback ?? "")
        }
        .confirmationDialog(
            L10n("Reclaim this Worktree?"),
            isPresented: $showReclaimConfirmation,
            titleVisibility: .visible
        ) {
            Button(L10n("Reclaim Worktree"), role: .destructive) {
                Task { await reclaimWorktree() }
            }
            Button(L10n("Cancel"), role: .cancel) {}
        } message: {
            Text(L10n("The merged Worktree and its local branch will be removed. Session history will be archived and preserved."))
        }
    }

    private var detailContent: some View {
        VStack(alignment: .leading, spacing: 12) {
            ConversationTaskInformationCard(summary: task.conversationDetailSummary,
                title: L10n("会话信息"),
                expandLabel: L10n("Expand"),
                collapseLabel: L10n("Collapse"), showsWhenEmpty: true,
                autoTitleEnabled: task.autoTitleEnabled ?? true,
                autoTitleLabel: L10n("自动更新会话标题"),
                autoTitleUpdating: isUpdatingAutoTitle,
                onAutoTitleChange: { enabled in
                    guard !isUpdatingAutoTitle else { return }
                    isUpdatingAutoTitle = true
                    Task {
                        if await client.updateWorkerSession(workerSessionId: task.id, autoTitleEnabled: enabled) != nil {
                            onRequestReload()
                        }
                        isUpdatingAutoTitle = false
                    }
                }, coordinationEnabled: task.coordinationEnabled ?? false,
                coordinationUpdating: isUpdatingCoordination,
                coordinationDispatches: task.coordinationDispatches ?? [],
                onCoordinationChange: { enabled in
                    guard !isUpdatingCoordination else { return }
                    isUpdatingCoordination = true
                    Task {
                        if await client.updateWorkerSession(workerSessionId: task.id, coordinationEnabled: enabled) != nil { onRequestReload() }
                        isUpdatingCoordination = false
                    }
                }, deliveryWorkerSessionID: ClientWorkspaceScope.parse(task.id)?.resource ?? task.id,
                deliveryLogicalSessionID: ClientWorkspaceScope.parse(task.id)?.resource ?? task.logicalSessionId,
                deliveryRefreshID: String(task.resourceVersion), deliveryAPI: {
                    try DesktopSessionSync.hierarchy(for: task.id)
                }, openDeliveryArtifact: ClientWorkspaceScope.isScoped(task.id) ? nil : { AppTabRouter.shared.openResource($0) }) {
                Button { showEdit = true } label: { ConversationDetailHeaderIcon(systemName: "pencil") }
                    .buttonStyle(.corptieInline)
                    .help(L10n("编辑会话"))
                    .accessibilityLabel(L10n("编辑会话"))
            }

            if task.archived == true {
                worktreeSection.modifier(ConversationDetailModuleSurface())
            }

            ArtifactSectionView(projectId: task.projectId, workerSessionId: task.id)
                .modifier(ConversationDetailModuleSurface())
            memorySection.modifier(ConversationDetailModuleSurface())
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var detailHeader: some View {
        HStack(spacing: 8) {
            Spacer()
            Menu {
                if let currentSession,
                   let liveSession = backendClient.sessions.first(where: { $0.id == currentSession.id }) {
                    Button(L10n("Restart"), systemImage: "arrow.clockwise") {
                        backendClient.restart(session: liveSession)
                    }
                    .disabled(!liveSession.canRequestRestart)
                }
                Button(task.archived == true ? L10n("恢复会话") : L10n("归档会话"), systemImage: "archivebox") {
                    Task {
                        if await client.setTaskArchived(task.archived != true, workerSessionId: task.id) == nil {
                            executionError = EntityLaunchError(message: client.errorMessage ?? L10n("归档失败"), code: nil)
                        }
                    }
                }
                .disabled(isDeletionPending || worktreeStatus?.status == "retired")
                Divider()
                Button(L10n("Delete Session"), systemImage: "trash", role: .destructive) {
                    if let onRequestDeletion {
                        onRequestDeletion()
                    } else {
                        let session = task.currentSessionId.flatMap { backendClient.appState.session($0) }
                        DesktopTaskSessionDeletion.request(task, session: session, deleted: { onRequestReload() }) { target, reason in
                            guard deletionPresentation == nil, !isDeletingCorptieTask else { return false }
                            deletionReason = reason
                            deletionPresentation = target
                            return true
                        }
                    }
                }
                .disabled(isDeletionPending || isDeletingCorptieTask || !DesktopTaskSessionDeletion.available
                          || DesktopTaskSessionDeletion.cleanup.isPending(task.id))
            } label: {
                if isDeletionPending || isDeletingCorptieTask {
                    ProgressView().controlSize(.small).frame(width: 24, height: 24)
                } else {
                    Image(systemName: "ellipsis.circle")
                        .font(.system(size: 12, weight: .medium))
                        .frame(width: 24, height: 24)
                }
            }
            .corptieIconMenuStyle()
            .menuIndicator(.hidden)
            .help(L10n("会话操作"))
        }
        .padding(.leading, 14)
        .padding(.trailing, 10)
        .padding(.vertical, 9)
        .taskSessionCleanupRow(DesktopTaskSessionDeletion.cleanup, workerSessionID: task.id,
                               sessionID: task.currentSessionId, title: task.title)
    }

    private var overviewSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 7) {
                statusBadgeLabel(currentSession?.status ?? task.executionStatus ?? "idle")
                if let origin = task.creationOrigin {
                    metadataPill(creationOriginLabel(origin), systemImage: "arrow.turn.down.right")
                        .help(creationOriginHelp(origin))
                }
            }

            switch acceptanceReviewState {
            case .passed:
                Button {
                    acceptanceRejectionError = nil
                    showAcceptanceReview = true
                } label: {
                    Label(L10n("自动验收已通过"), systemImage: "checkmark.seal.fill")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(.green)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 5)
                        .background(Color.green.opacity(0.12), in: Capsule())
                }
                .buttonStyle(.corptieShaped)
                .accessibilityLabel(L10n("自动验收已通过"))
                .accessibilityHint(L10n("查看自动验收情况"))
            case .manuallyRejected:
                Label(L10n("人工验收未通过"), systemImage: "xmark.seal.fill")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(.red)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 5)
                    .background(Color.red.opacity(0.1), in: Capsule())
                    .accessibilityLabel(L10n("人工验收未通过"))
            case .unavailable:
                EmptyView()
            }
        }
    }

    private var executionAndWorkspaceSection: some View {
        VStack(alignment: .leading, spacing: 14) {
            executionSection

            if task.archived == true {
                Divider()

                worktreeSection
            }
        }
    }

    private var taskResourcesSection: some View {
        VStack(alignment: .leading, spacing: 14) {
            ArtifactSectionView(projectId: task.projectId, workerSessionId: task.id)

            Divider()

            memorySection
        }
    }

    private func creationOriginLabel(_ origin: CorptieWorkerSessionCreationOrigin) -> String {
        switch origin.originType {
        case "direct_user": L10n("用户创建")
        case "session": L10n("Session 创建")
        case "system": L10n("系统创建")
        default: L10n("历史来源未知")
        }
    }

    private func creationOriginHelp(_ origin: CorptieWorkerSessionCreationOrigin) -> String {
        guard origin.originType == "session", let sessionID = origin.creatorSessionId else {
            return creationOriginLabel(origin)
        }
        return L10nFormat("创建 Session：%@；仅为来源记录，不构成父子或协作关系", sessionID)
    }

    private func detailTextSection(title: String, systemImage: String, text: String) -> some View {
        VStack(alignment: .leading, spacing: 7) {
            Label(title, systemImage: systemImage)
                .detailRailSectionLabelStyle()
            CollapsibleDetailText(
                text: text,
                color: .secondary
            )
        }
    }

    private var executionSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Label(L10n("执行状态"), systemImage: "waveform.path.ecg")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(.secondary)
                Spacer()
                executionControlButton
            }

            HStack(spacing: 10) {
                Button {
                    executionAgentIds = []
                    showAgentSwitch = true
                } label: {
                    HStack(spacing: 7) {
                        Image(systemName: "person.fill")
                            .font(.system(size: 9, weight: .semibold))
                            .foregroundStyle(.white)
                            .frame(width: 22, height: 22)
                            .background(Color.blue, in: Circle())
                        Text(currentAgent?.name ?? L10n("Select a BOT"))
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(currentAgent == nil ? .secondary : .primary)
                            .lineLimit(1)
                        Image(systemName: "chevron.down")
                            .font(.system(size: 8, weight: .semibold))
                            .foregroundStyle(.tertiary)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.corptieInline)

                Spacer(minLength: 4)

                Text(CorptieTaskExecutionPresentation.label(
                    executionStatus: task.executionStatus,
                    sessionStatus: currentSession?.status
                ))
                    .font(.system(size: 9, weight: .medium))
                    .foregroundStyle(.secondary)

                if let currentSession {
                    Button {
                        router.openSession(currentSession.id, source: .userSelection)
                    } label: {
                        Image(systemName: "bubble.left.and.bubble.right")
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(Color.accentColor)
                            .frame(width: 24, height: 24)
                    }
                    .buttonStyle(.corptieInline)
                    .help(currentSession.title.isEmpty ? L10n("Open Session") : L10nFormat("Open: %@", currentSession.title))
                }
            }
        }
    }

    private var memorySection: some View {
        ConversationInspectorSection(title: L10n("会话记忆"), systemImage: "brain", headerActions: {
                if !memories.isEmpty {
                    Text("\(memories.count)")
                        .font(.system(size: 9, weight: .semibold))
                        .foregroundStyle(.tertiary)
                }
                Button {
                    router.openMemory(ownerType: "workerSession", ownerId: task.id)
                } label: { ConversationDetailHeaderIcon(systemName: "arrow.up.right.square") }
                .buttonStyle(.corptieInline)
                .help(L10n("Open Memory Inspector"))
                .accessibilityLabel(L10n("Open Memory Inspector"))
        }) {
            if !memories.isEmpty {
                ForEach(memories) { memory in
                    ConversationMemoryRow(kind: kindLabel(memory.kind), content: memory.content,
                        sourceType: memory.sourceType, trustLevel: memory.trustLevel ?? "") { EmptyView() }
                }
            }
        }
    }

    // 当前 CorptieWorkerSession 绑定的 Agent（依据 mainAgentId 从 agents 列表解析）。
    private var currentAgent: Role? {
        guard let roleId = task.mainRoleId else { return nil }
        return client.roles.first { $0.roleId == roleId }
    }

    private var acceptanceReviewState: CorptieWorkerSessionAcceptanceReviewState {
        .resolve(task)
    }

    private func rejectAutomaticAcceptance() {
        guard !isRejectingAcceptance else { return }
        isRejectingAcceptance = true
        acceptanceRejectionError = nil
        Task {
            defer { isRejectingAcceptance = false }
            guard await client.rejectWorkerSessionAcceptance(workerSessionId: task.id) != nil else {
                acceptanceRejectionError = client.errorMessage ?? L10n("Unable to reject automated acceptance")
                return
            }
            showAcceptanceReview = false
            onRequestReload()
        }
    }

    private func deleteTask(
        _ task: CorptieWorkerSession,
        force: Bool,
        deleteWorktree: Bool,
        artifactDisposition: CorptieWorkerSessionArtifactDisposition,
        options: ClientWorkerSessionDeletionOptions
    ) {
        guard !isDeletingCorptieTask else { return }
        deletionPresentation = nil
        BackgroundTaskCenter.shared.start(
            id: "task.deletion.\(task.id)",
            title: L10nFormat("删除 CorptieTask：%@", task.title)
        ) {
            isDeletingCorptieTask = true
            let deleted = await client.deleteWorkerSession(
                task: task,
                force: force,
                deleteWorktree: deleteWorktree,
                artifactDisposition: artifactDisposition, options: options
            )
            isDeletingCorptieTask = false
            if deleted {
                await client.refreshProjects()
                onRequestReload()
                return .success(L10nFormat("CorptieTask“%@”已删除。", task.title))
            }
            return .failure(client.errorMessage ?? L10n("删除会话失败。"))
        }
    }

    // 是否正在运行（当前会话正在执行或等待输入）。
    private var isRunning: Bool {
        guard let s = currentSession?.status else { return false }
        return ["running", "blocked"].contains(s)
    }

    @ViewBuilder
    private var worktreeSection: some View {
        ConversationInspectorSection(title: L10n("Worktree 回收"), systemImage: "arrow.triangle.branch", headerActions: {
            if isLoadingWorktree || isReclaimingWorktree {
                ProgressView().controlSize(.small)
                    .frame(width: 28, height: 28)
                    .accessibilityLabel(L10n("Checking Worktree"))
            } else {
                Button { Task { await refreshWorktree() } } label: {
                    ConversationDetailHeaderIcon(systemName: "arrow.clockwise")
                }
                .buttonStyle(.corptieInline)
                .help(L10n("Check Worktree status"))
                .accessibilityLabel(L10n("Check Worktree status"))
            }
        }) {
            if let status = worktreeStatus {
                switch status.status {
                case "retired":
                    Label(L10n("Worktree reclaimed"), systemImage: "checkmark.circle.fill")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(.green)
                case "available":
                    if let worktree = status.worktree {
                        VStack(alignment: .leading, spacing: 5) {
                            Text(worktree.branchName ?? worktree.path)
                                .font(.system(size: 10.5, design: .monospaced))
                                .lineLimit(1)
                                .truncationMode(.middle)
                            HStack(spacing: 6) {
                                worktreeBadge(
                                    worktree.mergedIntoMain == true ? L10n("Merged") : L10n("Not merged"),
                                    color: worktree.mergedIntoMain == true ? .green : .orange
                                )
                                if worktree.dirty == true {
                                    worktreeBadge(L10n("Uncommitted changes"), color: .orange)
                                }
                            }
                        }
                        if status.canReclaim {
                            Button {
                                showReclaimConfirmation = true
                            } label: {
                                Label(L10n("Reclaim Worktree"), systemImage: "trash")
                            }
                            .buttonStyle(.corptieAction)
                            .disabled(isReclaimingWorktree)
                        } else if let blocker = status.blocker {
                            Text(worktreeBlockerMessage(blocker))
                                .font(.system(size: 10.5))
                                .foregroundStyle(.orange)
                        }
                    }
                case "none":
                    Text(L10n("No dedicated Worktree"))
                        .font(.system(size: 10.5))
                        .foregroundStyle(.tertiary)
                default:
                    Text(status.detail ?? L10n("Worktree unavailable"))
                        .font(.system(size: 10.5))
                        .foregroundStyle(.orange)
                }
            } else if !isLoadingWorktree {
                Text(L10n("Unable to inspect the Worktree."))
                    .font(.system(size: 10.5))
                    .foregroundStyle(.orange)
            }
        }
    }

    private func worktreeBadge(_ text: String, color: Color) -> some View {
        Text(text)
            .font(.system(size: 9.5, weight: .medium))
            .foregroundStyle(color)
            .padding(.horizontal, 6)
            .padding(.vertical, 3)
            .background(color.opacity(0.09), in: Capsule())
    }

    private func worktreeBlockerMessage(_ blocker: String) -> String {
        switch blocker {
        case "UNCOMMITTED_CHANGES": L10n("Commit the Worktree changes before reclaiming it.")
        case "NOT_MERGED_INTO_MAIN", "INTEGRATION_PENDING": L10n("Merge this Worktree into main before reclaiming it.")
        case "SESSION_BUSY": L10n("Wait for the Session to finish before reclaiming its Worktree.")
        case "SHARED_WITH_ACTIVE_TASK": L10n("此工作树仍由其他会话使用。")
        default: L10n("This Worktree is not safe to reclaim yet.")
        }
    }

    private func refreshWorktree() async {
        guard !isLoadingWorktree else { return }
        isLoadingWorktree = true
        defer { isLoadingWorktree = false }
        worktreeStatus = await client.worktreeStatus(workerSessionId: task.id)
    }

    private func reclaimWorktree() async {
        guard !isReclaimingWorktree else { return }
        isReclaimingWorktree = true
        defer { isReclaimingWorktree = false }
        if let status = await client.reclaimWorktree(workerSessionId: task.id) {
            worktreeStatus = status
            await refreshExecution()
            onRequestReload()
        } else {
            executionError = EntityLaunchError(
                message: client.errorMessage ?? L10n("Unable to reclaim the Worktree."),
                code: nil
            )
        }
    }

    // Task 创建时已经自动启动伴生 Project Session，因此这里不再提供手动开始按钮。
    // 重建工作树需要明确操作，普通取消归档不启动执行。
    @ViewBuilder
    private var executionControlButton: some View {
        if worktreeStatus?.status == "retired" {
            Button {
                Task { await startOrResumeExecution() }
            } label: {
                Image(systemName: "arrow.counterclockwise")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(.white)
                    .frame(width: 24, height: 24)
                    .background(Color.accentColor, in: Circle())
            }
            .buttonStyle(.corptieShaped)
            .disabled(isLaunchingExecution)
            .help(L10n("恢复工作树并继续会话"))
        } else if isRunning {
            Button {
                interruptExecution()
            } label: {
                Image(systemName: "stop.fill")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(.white)
                    .frame(width: 24, height: 24)
                    .background(Color.red, in: Circle())
            }
            .buttonStyle(.corptieShaped)
            .help(L10n("Stop run and pause message queue"))
        }
    }

    // 开始执行：已有会话则恢复；否则优先使用 CorptieWorkerSession 已绑定的 Agent，未绑定时才让用户选择。
    private func startOrResumeExecution() async {
        switch CorptieTaskExecutionStartDecision.resolve(
            workspaceRetired: worktreeStatus?.status == "retired",
            currentSessionId: currentSession?.id,
            mainRoleId: task.mainRoleId
        ) {
        case .restoreWorkspace:
            guard !isLaunchingExecution else { return }
            isLaunchingExecution = true
            defer { isLaunchingExecution = false }
            let result = await client.restoreWorkerSessionExecution(workerSessionId: task.id)
            if result.task != nil {
                await refreshExecution()
                onRequestReload()
            } else {
                executionError = result.error ?? EntityLaunchError(
                    message: client.errorMessage ?? L10n("恢复会话工作树失败。"),
                    code: nil
                )
            }
        case .resume(let sessionId):
            guard !isLaunchingExecution else { return }
            isLaunchingExecution = true
            defer { isLaunchingExecution = false }
            if await client.resumeSession(sessionId: sessionId) {
                await refreshExecution()
                onRequestReload()
            } else {
                executionError = EntityLaunchError(message: client.errorMessage ?? "恢复会话失败", code: nil)
            }
        case .createSession(let roleId):
            await createExecutionSession(roleId: roleId)
        case .chooseAgent:
            executionAgentIds = []
            showAgentPicker = true
        }
    }

    private func createExecutionSession(roleId: String) async {
        if client.roles.isEmpty { await client.refreshRoles() }
        guard let agent = client.roles.first(where: { $0.roleId == roleId }) else {
            executionError = EntityLaunchError(message: L10n("BOT 不存在"), code: "AGENT_NOT_FOUND")
            return
        }
        sessionCreationAgent = agent
    }

    // 终止当前运行中的会话。
    private func interruptExecution() {
        guard let id = currentSession?.id, let session = backendClient.sessions.first(where: {
            $0.id == id || $0.logicalSessionId == id
        }), session.executionTurn != nil else {
            executionError = EntityLaunchError(message: L10n("No active turn"), code: nil)
            return
        }
        guard let request = DesktopSessionSync.beginStop(session, surface: .taskDetailExecutionControl) else { return }
        Task {
            do {
                try await DesktopSessionSync.client(for: session.id).stop(request)
                guard currentSession?.id == id else { return }
                await refreshExecution()
                onRequestReload()
            } catch {
                guard currentSession?.id == id else { return }
                executionError = EntityLaunchError(message: error.localizedDescription, code: nil)
            }
        }
    }

    private func refreshExecution() async {
        if client.roles.isEmpty { await client.refreshRoles() }
        let sessions = await client.sessions(for: task)
        // Execution rows are already scoped by logical ownership in EntityAPIClient.
        currentSession = sessions.max(by: { $0.updatedAt < $1.updatedAt })
        if CorptieTaskMemoryPresentationPolicy.shouldLoad(currentSessionId: task.logicalSessionId) {
            if let loaded = await client.memories(ownerType: "workerSession", ownerId: task.id) {
                memories = loaded.filter {
                    $0.ownerType == "workerSession" && $0.ownerId == task.id && $0.workerSessionId == task.id
                }
            }
        } else {
            memories = []
        }
    }

    private func kindLabel(_ kind: String) -> String {
        switch kind {
        case "fact": L10n("Fact")
        case "lesson": L10n("Lesson")
        case "feedback": L10n("Feedback")
        case "preference": L10n("Preference")
        case "procedure": L10n("Procedure")
        case "skill": L10n("Skill")
        case "dev_experience": L10n("Development Experience")
        case "episodic": L10n("Experience")
        default: kind
        }
    }

    private func statusBadgeLabel(_ status: String) -> some View {
        let (label, color): (String, Color) = {
            switch status {
            case "in_progress", "doing", "running": (L10n("In Progress"), .orange)
            case "blocked": (L10n("Waiting for Input"), .orange)
            case "idle", "complete", "completed": (L10n("Idle"), .secondary)
            case "failed": (L10n("Failed"), .red)
            default: (L10n("Preparing"), .secondary)
            }
        }()
        return Label(label, systemImage: "circle.fill")
            .font(.system(size: 10, weight: .semibold))
            .foregroundStyle(color)
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(color.opacity(0.11), in: Capsule())
    }

    private func metadataPill(_ text: String, systemImage: String) -> some View {
        Label(text, systemImage: systemImage)
            .font(.system(size: 10, weight: .medium))
            .foregroundStyle(.secondary)
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(Color.primary.opacity(0.045), in: Capsule())
    }
}
