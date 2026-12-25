import SwiftUI
import CorptieClientCore
import CorptieConversation

// 控制台主视图：三栏布局。
//
// 左栏使用原生 Project Sidebar；中栏平铺 CorptieWorkerSession 看板；右栏是独立的详情卡片。

enum WarRoomProjectScope {
    static let allSelectionId = "war-room:all-projects"

    static func restoredSelection(savedId: String?, projects: [Project]) -> String {
        if savedId == allSelectionId { return allSelectionId }
        if let savedId, projects.contains(where: { $0.id == savedId }) { return savedId }
        return allSelectionId
    }
}

struct WarRoomView: View {
    @StateObject private var client = EntityAPIClient.shared
    @StateObject private var backendClient = BackendClient.shared
    @EnvironmentObject private var router: AppTabRouter
    @EnvironmentObject private var sidebarState: TabSidebarState
    @State private var selectedProjectId: String?
    @State private var selectedWorkerSessionId: String?
    @State private var tasks: [CorptieWorkerSession] = []
    @State private var tasksReloadToken = 0
    @State private var isCreatingProject = false
    @State private var projectPendingEdit: Project?
    @State private var projectPendingDeletion: Project?
    @State private var projectDeletionError: String?
    @State private var taskPendingEdit: CorptieWorkerSession?
    @State private var deletionPresentation: CorptieWorkerSession?
    @State private var deletionReason: String?
    @State private var deletionNotice: String?
    @State private var deletingWorkerSessionIds = Set<String>()
    /// 记录用户最后选中的 Project，跨窗口/重启恢复，避免有 Project 时看板空白。
    private static let lastSelectedProjectKey = "warRoom.lastSelectedWorkId"
    /// 记录用户最后选中的 CorptieWorkerSession；与 Project 一起恢复，重启后直接展示其详情。
    private static let lastSelectedCorptieTaskKey = "warRoom.lastSelectedTaskId"

    var body: some View {
        NavigationSplitView(columnVisibility: $sidebarState.visibility) {
            projectSidebar
                .toolbar(removing: .sidebarToggle)
                .navigationSplitViewColumnWidth(
                    min: TwoPaneLayoutMetrics.sidebarWidth,
                    ideal: TwoPaneLayoutMetrics.sidebarWidth,
                    max: TwoPaneLayoutMetrics.sidebarMaximumWidth
                )
        } detail: {
            consoleWorkspace
        }
        .toolbar(removing: .sidebarToggle)
        .task {
            await client.refreshProjects()
            // CorptieWorkerSession 只持久化绑定的 repository id；详情页需要仓库目录将其解析为名称。
            // App 重启后 repositories 缓存为空，若不主动刷新会把有效绑定误显示为“未绑定”。
            if client.repositories.isEmpty {
                await client.refreshRepositories()
            }
        }
        .onAppear {
            // 切 Tab 会重建视图、@State 重置为 nil，这里恢复上次选中的 Project。
            restoreSelectionIfNeeded(client.projects)
        }
        .task(id: selectedProjectId) {
            // 选中目标变化时拉取其工作项（三栏共享同一份 tasks）
            if selectedProjectId == WarRoomProjectScope.allSelectionId {
                if let loaded = await client.allWorkerSessions() {
                    tasks = loaded
                }
            } else if let projectId = selectedProjectId,
               let project = client.projects.first(where: { $0.id == projectId }) {
                if let loaded = await client.tasks(for: project) {
                    tasks = loaded
                }
            } else {
                tasks = []
                client.clearCorptieTasksLoadError()
            }
        }
        .task(id: tasksReloadToken) {
            // 执行/换 Agent/保存后强制重新拉取，看板列与「当前执行」才能反映真实状态。
            guard tasksReloadToken != 0 else { return }
            if selectedProjectId == WarRoomProjectScope.allSelectionId {
                if let loaded = await client.allWorkerSessions() {
                    tasks = loaded
                }
            } else if let projectId = selectedProjectId,
               let project = client.projects.first(where: { $0.id == projectId }) {
                if let loaded = await client.tasks(for: project) {
                    tasks = loaded
                }
            }
        }
        .onChange(of: client.projects) { _, projects in
            // 优先恢复仍存在的 Project；已删除或无记录时回到“全部”。
            restoreSelectionIfNeeded(projects)
        }
        .onChange(of: selectedProjectId) { _, newValue in
            selectedWorkerSessionId = nil
            if let newValue {
                Self.recordProjectId(newValue)
            }
        }
        .onChange(of: tasks) { _, items in
            restoreWorkerSessionSelectionIfNeeded(items)
        }
        .onChange(of: client.tasksRevision) { _, _ in
            tasksReloadToken &+= 1
        }
        .onChange(of: selectedWorkerSessionId) { _, newValue in
            if let newValue {
                Self.recordWorkerSessionId(newValue)
            }
        }
        .sheet(item: $projectPendingEdit) { project in
            ProjectDetailView(project: project)
        }
        .sheet(item: $taskPendingEdit) { task in
            CorptieTaskEditView(task: task) {
                tasksReloadToken &+= 1
            }
        }
        .alert(L10n("删除项目"), isPresented: Binding(
            get: { projectPendingDeletion != nil },
            set: { if !$0 { projectPendingDeletion = nil } }
        )) {
            Button(L10n("删除"), role: .destructive) {
                guard let project = projectPendingDeletion else { return }
                projectPendingDeletion = nil
                Task { await deleteProject(project) }
            }
            Button(L10n("取消"), role: .cancel) { projectPendingDeletion = nil }
        } message: {
            Text(L10nFormat(
                "Delete “%@”? All of its CorptieTasks will be deleted. This action cannot be undone.",
                projectPendingDeletion?.displayName ?? ""
            ))
        }
        .alert(L10n("Project deletion failed"), isPresented: Binding(
            get: { projectDeletionError != nil },
            set: { if !$0 { projectDeletionError = nil } }
        )) {
            Button(L10n("OK"), role: .cancel) { projectDeletionError = nil }
        } message: {
            Text(projectDeletionError ?? "")
        }
        .sheet(item: $deletionPresentation) { task in
            TaskDeletionInspectionView(task: task, client: client, onCancel: { deletionPresentation = nil }) { task, plan in
                CorptieTaskDeletionConfirmationView(
                    task: task,
                    plan: plan,
                    cleanupReason: deletionReason,
                    onCancel: { deletionPresentation = nil },
                    onMergeFirst: {
                        deletionPresentation = nil
                        deletionNotice = L10nFormat(
                            plan.parentWorkerSessionId == nil
                                ? "CorptieTask 未删除。请先在项目 Worktree 管理中将分支 %@ 合并到目标主分支，确认无待提交文件后再重试删除。"
                                : "子任务未删除。可在 Worktree 管理中将分支 %@ 合并到父分支，或重新选择强制删除。",
                            plan.worktree?.branchName ?? ""
                        )
                    },
                    onDelete: { force, deleteWorktree, artifactDisposition, options in
                        enqueueDeletion(
                            task,
                            force: force,
                            deleteWorktree: deleteWorktree,
                            artifactDisposition: artifactDisposition, options: options
                        )
                    }
                )
            }
        }
    }

    // MARK: - 右侧 CorptieWorkerSession 详情卡片

    private var consoleWorkspace: some View {
        HStack(spacing: TwoPaneLayoutMetrics.contentPadding) {
            warRoomContent
                .frame(maxWidth: .infinity, maxHeight: .infinity)

            taskDetailCard
        }
        .padding(.trailing, TwoPaneLayoutMetrics.contentPadding)
        .overlay(alignment: .bottomTrailing) {
            if let deletionNotice {
                deletionNoticeView(deletionNotice)
                    .padding(.trailing, TwoPaneLayoutMetrics.contentPadding)
                    .padding(.bottom, TwoPaneLayoutMetrics.contentPadding + 4)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
        .animation(.easeOut(duration: 0.18), value: deletionNotice)
    }

    private var taskDetailCard: some View {
        taskDetail
            .frame(width: TwoPaneLayoutMetrics.detailCardWidth)
            .frame(maxHeight: .infinity)
        .modifier(ConversationDetailCardSurface())
        .padding(.vertical, TwoPaneLayoutMetrics.contentPadding)
    }

    // MARK: - Sidebar

    private var projectSidebar: some View {
        List(selection: $selectedProjectId) {
            Label(L10n("All"), systemImage: "square.grid.2x2")
                .tag(WarRoomProjectScope.allSelectionId)

            if client.isLoading && client.projects.isEmpty {
                ProgressView()
                    .frame(maxWidth: .infinity, alignment: .center)
            } else if client.projects.isEmpty {
                sidebarEmptyState(L10n("No Projects"))
            } else {
                ForEach(client.projects) { project in
                    projectSidebarLabel(project)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .contentShape(Rectangle())
                        .tag(project.id)
                        .contextMenu {
                            Button(L10n("View Tasks"), systemImage: "rectangle.grid.1x2") {
                                selectedProjectId = project.id
                            }
                            Button(L10n("编辑"), systemImage: "square.and.pencil") {
                                projectPendingEdit = project
                            }
                            Divider()
                            Button(L10n("删除"), systemImage: "trash", role: .destructive) {
                                projectPendingDeletion = project
                            }
                        }
                }
            }
        }
        .listStyle(.sidebar)
        .safeAreaInset(edge: .bottom) {
            Button {
                isCreatingProject = true
            } label: {
                Label(L10n("New Project"), systemImage: "plus")
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .buttonStyle(.corptieInline)
            .padding(.horizontal, 12)
            .padding(.vertical, 9)
            .background(.regularMaterial)
        }
        .overlay(alignment: .top) {
            if let error = client.projectsLoadError, backendClient.isOnline {
                Text(error)
                    .font(.caption)
                    .foregroundStyle(.red)
                    .padding(8)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .sheet(isPresented: $isCreatingProject) {
            ProjectCreateView()
        }
    }

    private func projectSidebarLabel(_ project: Project) -> some View {
        HStack(spacing: 8) {
            ObjectiveAvatarView(
                objectiveID: project.id,
                name: project.name,
                avatarPath: project.avatarPath,
                size: 20
            )
            ProjectTitleLabel(project.projectTitle)
                .lineLimit(1).truncationMode(.middle)
        }
    }

    // 空状态：新建入口常驻在 Sidebar 底部。
    private func sidebarEmptyState(_ text: String) -> some View {
        Text(text)
            .font(.callout)
            .foregroundStyle(.secondary)
            .padding(.vertical, 2)
    }

    // MARK: - Content（控制台看板）

    @ViewBuilder
    private var warRoomContent: some View {
        if let error = client.tasksLoadError,
           (selectedProjectId == WarRoomProjectScope.allSelectionId
            || client.projects.contains(where: { $0.id == selectedProjectId })) {
            ContentUnavailableView {
                Label(L10n("CorptieTask 加载失败"), systemImage: "exclamationmark.triangle")
            } description: {
                Text(error)
            } actions: {
                Button(L10n("重试")) {
                    tasksReloadToken &+= 1
                }
                .buttonStyle(.corptieAction)
            }
        } else if client.projects.isEmpty {
            ContentUnavailableView(
                L10n("No Projects"),
                systemImage: "target",
                description: Text(L10n("通过聊天或快捷输入创建第一个项目"))
            )
        } else if selectedProjectId == WarRoomProjectScope.allSelectionId {
            CorptieTaskBoardView(
                project: nil,
                items: tasks,
                selectedWorkerSessionId: $selectedWorkerSessionId,
                pendingDeletionIds: pendingDeletionIds,
                onRequestEdit: { taskPendingEdit = $0 },
                onRequestDeletion: { item in prepareDeletion(item) },
                onRequestReload: { tasksReloadToken &+= 1 },
                onRequestLoadMore: loadMoreTasks
            )
        } else if let project = client.projects.first(where: { $0.id == selectedProjectId }) {
            CorptieTaskBoardView(
                project: project,
                items: tasks,
                selectedWorkerSessionId: $selectedWorkerSessionId,
                pendingDeletionIds: pendingDeletionIds,
                onRequestEdit: { taskPendingEdit = $0 },
                onRequestDeletion: { item in prepareDeletion(item) },
                onRequestReload: { tasksReloadToken &+= 1 },
                onRequestLoadMore: loadMoreTasks
            )
        } else {
            ContentUnavailableView(L10n("选择项目"), systemImage: "sidebar.left")
        }
    }

    private func loadMoreTasks() async {
        if let loaded = await client.loadMoreBrowsedTasks() {
            tasks = loaded
        }
    }

    // MARK: - Detail

    @ViewBuilder
    private var taskDetail: some View {
        if let task = tasks.first(where: { $0.id == selectedWorkerSessionId }) {
            let owningProject = client.projects.first(where: { $0.id == task.projectId })
            CorptieTaskDetailView(
                task: task,
                contributorRoleIds: owningProject?.contributorRoleIds ?? [],
                isDeletionPending: pendingDeletionIds.contains(task.id),
                onRequestDeletion: { prepareDeletion(task) },
                onRequestReload: { tasksReloadToken &+= 1 }
            )
        } else {
            ContentUnavailableView(L10n("选择工作项"), systemImage: "square.grid.2x2")
        }
    }

    // MARK: - 上次选中 Project 的持久化

    private func restoreSelectionIfNeeded(_ projects: [Project]) {
        if selectedProjectId == WarRoomProjectScope.allSelectionId { return }
        if let selectedProjectId,
           projects.contains(where: { $0.id == selectedProjectId }) {
            return
        }
        let savedId = Self.restoredProjectId()
        // 初次进入时快照可能尚未返回；先保留 Project 选择，避免把它过早覆盖为“全部”。
        if projects.isEmpty,
           let savedId,
           savedId != WarRoomProjectScope.allSelectionId {
            return
        }
        selectedProjectId = WarRoomProjectScope.restoredSelection(
            savedId: savedId,
            projects: projects
        )
    }

    private static func recordProjectId(_ id: String) {
        CorptieAppEnvironment.userDefaults.set(id, forKey: lastSelectedProjectKey)
    }

    private static func restoredProjectId() -> String? {
        CorptieAppEnvironment.userDefaults.string(forKey: lastSelectedProjectKey)
    }

    // MARK: - 上次选中 CorptieWorkerSession 的持久化

    private func restoreWorkerSessionSelectionIfNeeded(_ items: [CorptieWorkerSession]) {
        guard !items.isEmpty else {
            selectedWorkerSessionId = nil
            return
        }

        // 刷新列表时保留仍然有效的当前选择；首次进入或切换 Project 时，
        // 优先恢复上次选择。若它已删除，则选择当前 Project 的第一个工作项，
        // 保证详情栏不会停留在无效的空状态。
        if let selectedWorkerSessionId,
           items.contains(where: { $0.id == selectedWorkerSessionId }) {
            return
        }
        if let lastId = Self.restoredWorkerSessionId(),
           let last = items.first(where: { $0.id == lastId }) {
            selectedWorkerSessionId = last.id
        } else {
            selectedWorkerSessionId = items.first?.id
        }
    }

    private static func recordWorkerSessionId(_ id: String) {
        CorptieAppEnvironment.userDefaults.set(id, forKey: lastSelectedCorptieTaskKey)
    }

    private static func restoredWorkerSessionId() -> String? {
        CorptieAppEnvironment.userDefaults.string(forKey: lastSelectedCorptieTaskKey)
    }

    private var pendingDeletionIds: Set<String> {
        deletingWorkerSessionIds
    }

    private func deleteProject(_ project: Project) async {
        guard await client.deleteProject(projectId: project.id) else {
            projectDeletionError = client.errorMessage ?? L10n("Unable to delete Project.")
            return
        }
        if selectedProjectId == project.id {
            selectedProjectId = WarRoomProjectScope.allSelectionId
        }
    }

    private func prepareDeletion(_ task: CorptieWorkerSession) {
        guard !pendingDeletionIds.contains(task.id) else { return }
        deletionNotice = nil
        let session = task.currentSessionId.flatMap { backendClient.appState.session($0) }
        DesktopTaskSessionDeletion.request(task, session: session, deleted: {
            tasks.removeAll { $0.id == task.id }
            if selectedWorkerSessionId == task.id { selectedWorkerSessionId = nil }
            tasksReloadToken &+= 1
        }) { target, reason in
            guard deletionPresentation == nil, !pendingDeletionIds.contains(task.id),
                  tasks.contains(where: { $0.id == target.id && $0.currentSessionId == target.currentSessionId }) else { return false }
            deletionReason = reason
            deletionPresentation = target
            return true
        }
    }

    private func enqueueDeletion(
        _ task: CorptieWorkerSession,
        force: Bool,
        deleteWorktree: Bool,
        artifactDisposition: CorptieWorkerSessionArtifactDisposition,
        options: ClientWorkerSessionDeletionOptions
    ) {
        guard !deletingWorkerSessionIds.contains(task.id) else { return }

        // 用户确认后立即收起模态窗口。清理在后台 Task 中继续，控制台仅展示非阻塞状态。
        deletionPresentation = nil
        BackgroundTaskCenter.shared.start(
            id: "task.deletion.\(task.id)",
            title: L10nFormat("删除 CorptieTask：%@", task.title)
        ) {
            deletingWorkerSessionIds.insert(task.id)
            let deleted = await client.deleteWorkerSession(
                task: task,
                force: force,
                deleteWorktree: deleteWorktree,
                artifactDisposition: artifactDisposition, options: options
            )
            deletingWorkerSessionIds.remove(task.id)

            if deleted {
                tasks.removeAll { $0.id == task.id }
                if selectedWorkerSessionId == task.id { selectedWorkerSessionId = nil }
                tasksReloadToken &+= 1
                return .success(L10nFormat("CorptieTask“%@”已删除。", task.title))
            }
            return .failure(client.errorMessage ?? L10n("删除失败；资源状态已保留，可修复后安全重试。"))
        }
    }

    private func deletionNoticeView(_ notice: String) -> some View {
        HStack(spacing: 10) {
            Image(systemName: "arrow.triangle.merge").foregroundStyle(.orange)
            Text(notice)
                .font(.callout)
                .lineLimit(3)
                .frame(maxWidth: 360, alignment: .leading)
            Button {
                deletionNotice = nil
            } label: {
                Image(systemName: "xmark")
            }
            .buttonStyle(.corptieInline)
            .help(L10n("关闭"))
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .shadow(color: .black.opacity(0.12), radius: 10, y: 4)
    }
}
