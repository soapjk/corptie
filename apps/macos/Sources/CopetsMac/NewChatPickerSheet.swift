import SwiftUI
import CorptieConversation
import CorptieClientCore

enum NewSessionKind: String, CaseIterable, Identifiable {
    case assistantChat
    case projectChat
    case worker

    var id: String { rawValue }

    @MainActor var title: String {
        switch self {
        case .assistantChat: L10n("Assistant Chat")
        case .projectChat: L10n("Project Chat")
        case .worker: L10n("Worker Session")
        }
    }
}

enum SessionCreationTitlePolicy {
    static func defaultTitle(
        taskTitle: String?,
        suggestedAgentTitle: String?,
        agentName: String?
    ) -> String {
        let taskTitle = taskTitle?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !taskTitle.isEmpty { return EntityTitlePolicy.generatedDefault(taskTitle) }
        let suggestedAgentTitle = suggestedAgentTitle?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !suggestedAgentTitle.isEmpty { return EntityTitlePolicy.generatedDefault(suggestedAgentTitle) }
        let agentName = agentName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return EntityTitlePolicy.generatedDefault("\(agentName.isEmpty ? "BOT" : agentName)_Session")
    }
}

enum WorkerSessionBackgroundRetryDecision: Equatable {
    case create
    case alreadyCreated

    static func resolve(baselineSessionId: String?, currentSessionId: String?) -> Self {
        let baseline = normalized(baselineSessionId)
        let current = normalized(currentSessionId)
        guard let current, current != baseline else { return .create }
        return .alreadyCreated
    }

    private static func normalized(_ value: String?) -> String? {
        guard let value = value?.trimmingCharacters(in: .whitespacesAndNewlines),
              !value.isEmpty else { return nil }
        return value
    }
}

/// 统一 Session 创建入口。
/// 任意 Agent 均可创建聊天；Project Chat 绑定 Project；Worker Session 同时绑定 Task。
struct NewSessionCreationSheet: View {
    @ObservedObject private var modelCatalog = BackendClient.shared.modelCatalog
    @ObservedObject private var client = EntityAPIClient.shared
    @ObservedObject private var backendClient = BackendClient.shared
    @Environment(\.dismiss) private var dismiss

    let fixedAgent: Role?
    let fixedProject: Project?
    let fixedCorptieTask: CorptieWorkerSession?
    let fixedKind: NewSessionKind?
    let submitsInBackground: Bool
    var onCreated: (TaskSession) -> Void

    @State private var kind: NewSessionKind
    @State private var selectedRoleId: String?
    @State private var selectedWorkerSessionId: String?
    @State private var selectedProjectId: String?
    @State private var sessionTitle = ""
    @State private var selectedProviderId = ""
    @State private var titleWasEdited = false
    @State private var tasks: [CorptieWorkerSession] = []
    @State private var isLoadingCorptieTasks = false
    @State private var isCreating = false
    @State private var creationError: String?

    init(
        fixedAgent: Role? = nil,
        fixedProject: Project? = nil,
        fixedCorptieTask: CorptieWorkerSession? = nil,
        fixedKind: NewSessionKind? = nil,
        submitsInBackground: Bool = false,
        onCreated: @escaping (TaskSession) -> Void = { _ in }
    ) {
        self.fixedAgent = fixedAgent
        self.fixedProject = fixedProject
        self.fixedCorptieTask = fixedCorptieTask
        self.fixedKind = fixedKind
        self.submitsInBackground = submitsInBackground
        self.onCreated = onCreated
        let initialKind: NewSessionKind
        if fixedCorptieTask != nil {
            initialKind = .worker
        } else if fixedProject != nil {
            initialKind = .projectChat
        } else {
            initialKind = fixedKind ?? .assistantChat
        }
        _kind = State(initialValue: initialKind)
        _selectedRoleId = State(initialValue: fixedAgent?.roleId)
        _selectedProjectId = State(initialValue: fixedProject?.id)
        _selectedWorkerSessionId = State(initialValue: fixedCorptieTask?.id)
        _sessionTitle = State(initialValue: SessionCreationTitlePolicy.defaultTitle(
            taskTitle: fixedCorptieTask?.title,
            suggestedAgentTitle: fixedAgent?.suggestedSessionTitle,
            agentName: fixedAgent?.name
        ))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text(L10n("新建会话"))
                .font(.title3.bold())

            if fixedKind == nil, fixedAgent == nil, fixedProject == nil {
                Picker(L10n("会话类型"), selection: $kind) {
                    ForEach(NewSessionKind.allCases) { option in
                        Text(option.title).tag(option)
                    }
                }
                .pickerStyle(.segmented)
            }
            if let fixedAgent {
                selectedRow(
                    title: fixedAgent.name,
                    subtitle: L10n("Available for chat and tasks"),
                    systemImage: "person.fill"
                )
            }

            sessionIdentitySection
            providerSection

            switch kind {
            case .assistantChat:
                assistantSection
            case .projectChat:
                projectSection
            case .worker:
                workerSection
            }

            Spacer(minLength: 0)
            Divider()

            HStack(spacing: 12) {
                if let creationError {
                    Text(creationError)
                        .font(.caption)
                        .foregroundStyle(.red)
                        .lineLimit(3)
                }
                Spacer()
                Button(L10n("取消")) { dismiss() }.buttonStyle(.corptieInline)
                    .disabled(isCreating)
                Button {
                    createSession()
                } label: {
                    if isCreating {
                        ProgressView().controlSize(.small)
                    } else {
                        Text(L10n("创建"))
                    }
                }
                .buttonStyle(.corptiePrimary)
                .keyboardShortcut(.defaultAction)
                .disabled(!canCreate || isCreating)
            }
        }
        .padding(20)
        .frame(width: 500, height: 620)
        .task {
            async let roles: Void = client.refreshRoles()
            async let projects: Void = client.refreshProjects()
            if modelCatalog.agentProviders.isEmpty { await backendClient.loadProviders() }
            _ = await (roles, projects)
            reconcileProviderSelection()
            normalizeAgentSelection()
            applySuggestedTitle()
        }
        .task(id: kind) {
            creationError = nil
            normalizeAgentSelection()
            if kind == .worker, fixedCorptieTask == nil, tasks.isEmpty {
                await loadWorkerSessions()
            }
            if kind == .projectChat, client.projects.isEmpty {
                await client.refreshProjects()
                if selectedProjectId == nil { selectedProjectId = client.projects.first?.id }
            }
        }
        .onChange(of: selectedRoleId) { _, _ in applySuggestedTitle() }
        .onChange(of: selectedWorkerSessionId) { _, _ in
            normalizeAgentSelection()
            applySuggestedTitle()
        }
        .onChange(of: selectedProjectId) { _, _ in
            if kind == .projectChat { normalizeAgentSelection() }
        }
        .onChange(of: modelCatalog.agentProviders) { _, _ in reconcileProviderSelection() }
        .onChange(of: creationScene) { _, _ in
            selectedProviderId = ""
            reconcileProviderSelection()
        }
    }

    private var sessionIdentitySection: some View {
        VStack(alignment: .leading, spacing: 4) {
            TextField(L10n("会话名称"), text: Binding(
                get: { sessionTitle },
                set: {
                    sessionTitle = $0
                    titleWasEdited = true
                }
            ))
                .corptieTextField()
            if titleWasEdited { EntityNameValidationMessage(value: sessionTitle) }
        }
    }

    private var providerSection: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(L10n("Provider"))
                .font(.caption.weight(.semibold))
                .foregroundStyle(.secondary)
            CorptiePicker(L10n("Provider"), selection: $selectedProviderId) {
                ForEach(creatableProviders) { provider in
                    Text(provider.isExecutionEnabled ? provider.displayName : "\(provider.displayName) · \(L10n("已关闭"))").tag(provider.id)
                }
            }
            .labelsHidden()
            .frame(maxWidth: .infinity, alignment: .leading)
            if modelCatalog.agentProviders.descriptor(matching: selectedProviderId)?.isExecutionEnabled == false {
                Text(L10n("所选执行引擎已关闭，请先在设置中启用或手动选择其他引擎。"))
                    .font(.caption).foregroundStyle(.red)
            }
            if creatableProviders.isEmpty {
                Text(L10n("没有可创建 Session 的 Provider。"))
                    .font(.caption)
                    .foregroundStyle(.red)
            }
        }
    }

    @ViewBuilder
    private var assistantSection: some View {
        if fixedAgent == nil {
            choiceSection(
                title: L10n("选择 BOT"),
                emptyTitle: L10n("暂无可用 BOT"),
                emptyDescription: L10n("请先在 BOT 管理页创建 BOT。"),
                rows: workerRoles
            ) { agent in
                agentChoiceRow(agent)
            }
        } else {
            Text(L10n("聊天 Session 不绑定 Task，权限由当前 Session 单独管理。"))
                .font(.caption)
                .foregroundStyle(.secondary)
        }
    }

    @ViewBuilder
    private var workerSection: some View {
        if fixedAgent == nil {
            choiceSection(
                title: L10n("选择 BOT"),
                emptyTitle: L10n("暂无可用 BOT"),
                emptyDescription: L10n("请先在 BOT 管理页创建 BOT。"),
                rows: client.roles
            ) { agent in
                agentChoiceRow(agent)
            }
        }

        VStack(alignment: .leading, spacing: 8) {
            Text(L10n("选择 CorptieTask"))
                .font(.caption.weight(.semibold))
                .foregroundStyle(.secondary)

            if let fixedCorptieTask {
                selectedRow(
                    title: fixedCorptieTask.title,
                    subtitle: fixedCorptieTask.userSummary?.content?.focus ?? "",
                    systemImage: "checklist"
                )
            } else if isLoadingCorptieTasks {
                ProgressView()
                    .frame(maxWidth: .infinity, minHeight: 100)
            } else if let error = client.tasksLoadError {
                ContentUnavailableView {
                    Label(L10n("CorptieTask 加载失败"), systemImage: "exclamationmark.triangle")
                } description: {
                    Text(error)
                } actions: {
                    Button(L10n("重试")) {
                        Task { await loadWorkerSessions() }
                    }
                    .buttonStyle(.corptieAction)
                }
                .frame(maxWidth: .infinity, minHeight: 120)
            } else if tasks.isEmpty {
                ContentUnavailableView(
                    L10n("暂无 CorptieTask"),
                    systemImage: "checklist",
                    description: Text(L10n("Worker Session 必须绑定一个 CorptieTask。"))
                )
                .frame(maxWidth: .infinity, minHeight: 120)
            } else {
                List(tasks, selection: $selectedWorkerSessionId) { task in
                    VStack(alignment: .leading, spacing: 3) {
                        Text(task.title)
                            .font(.body.weight(.medium))
                        HStack(spacing: 6) {
                            Text(task.lifecycleState)
                        }
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    }
                    .tag(task.id)
                }
                .listStyle(.inset)
                .frame(minHeight: 150)
            }
        }
    }

    private func loadWorkerSessions() async {
        isLoadingCorptieTasks = true
        defer { isLoadingCorptieTasks = false }
        guard let loaded = await client.allWorkerSessions() else { return }
        tasks = loaded
        if selectedWorkerSessionId == nil {
            selectedWorkerSessionId = loaded.first?.id
        }
    }

    @ViewBuilder
    private var projectSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(L10n("选择项目"))
                .font(.caption.weight(.semibold))
                .foregroundStyle(.secondary)
            if let fixedProject {
                selectedRow(
                    title: fixedProject.name, project: fixedProject.projectTitle,
                    subtitle: fixedProject.description.isEmpty ? fixedProject.status : fixedProject.description,
                    systemImage: "target"
                )
            } else if client.projects.isEmpty {
                ContentUnavailableView(
                    L10n("暂无项目"),
                    systemImage: "scope",
                    description: Text(L10n("项目讨论必须绑定一个项目。"))
                )
                .frame(maxWidth: .infinity, minHeight: 120)
            } else {
                List(client.projects, selection: $selectedProjectId) { project in
                    VStack(alignment: .leading, spacing: 3) {
                        ProjectTitleLabel(project.projectTitle).font(.body.weight(.medium))
                        Text(project.description.isEmpty ? project.status : project.description)
                            .font(.caption).foregroundStyle(.secondary).lineLimit(2)
                    }
                    .tag(project.id)
                }
                .listStyle(.inset)
                .frame(minHeight: 150)
            }
        }
        if fixedAgent == nil {
            choiceSection(
                title: L10n("选择项目 BOT"),
                emptyTitle: L10n("项目暂无可用 BOT"),
                emptyDescription: L10n("请先在项目详情中分配 BOT。"),
                rows: projectAgents
            ) { agent in agentChoiceRow(agent) }
        }
    }

    private var projectAgents: [Role] {
        let project = fixedProject ?? client.projects.first(where: { $0.id == selectedProjectId })
        guard let project else { return [] }
        let contributorIds = Set(project.contributorRoleIds)
        return client.roles.filter { contributorIds.contains($0.roleId) }
    }

    private var workerRoles: [Role] {
        guard let task = selectedCorptieTask,
              let project = client.projects.first(where: { $0.id == task.projectId }) else {
            return client.roles
        }
        let assignedIds = Set(project.contributorRoleIds)
        return client.roles.filter { assignedIds.contains($0.roleId) }
    }

    private var canCreate: Bool {
        guard !titleWasEdited || sessionTitle.isEmpty || EntityNamePolicy.isValid(sessionTitle) else { return false }
        guard selectedRoleId != nil, !selectedProviderId.isEmpty,
              modelCatalog.agentProviders.descriptor(matching: selectedProviderId)?.isExecutionEnabled != false else { return false }
        switch kind {
        case .assistantChat: return true
        case .projectChat: return selectedProjectId != nil
        case .worker: return selectedWorkerSessionId != nil
        }
    }

    private var creatableProviders: [AgentProviderDescriptor] {
        modelCatalog.agentProviders.filter { $0.supports("session.create") }
    }

    private var creationScene: SessionCreationScene {
        switch kind {
        case .assistantChat: .chat
        case .projectChat: .projectChat
        case .worker: selectedCorptieTask?.creationScene ?? .task
        }
    }

    private func reconcileProviderSelection() {
        guard !creatableProviders.contains(where: { $0.id == selectedProviderId }) else { return }
        if let preferred = backendClient.settings?.newSessionDefaults?.taskCreation?[creationScene].providerId
            ?? modelCatalog.registryDefaultProviderId ?? modelCatalog.defaultSessionProviderId,
           creatableProviders.contains(where: { $0.id == preferred }) {
            selectedProviderId = preferred
        } else {
            selectedProviderId = creatableProviders.first?.id ?? ""
        }
    }

    @ViewBuilder
    private func choiceSection<Row: View>(
        title: String,
        emptyTitle: String,
        emptyDescription: String,
        rows: [Role],
        @ViewBuilder row: @escaping (Role) -> Row
    ) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(title)
                .font(.caption.weight(.semibold))
                .foregroundStyle(.secondary)
            if rows.isEmpty {
                ContentUnavailableView(
                    emptyTitle,
                    systemImage: "person.crop.circle.badge.exclamationmark",
                    description: Text(emptyDescription)
                )
                .frame(maxWidth: .infinity, minHeight: 120)
            } else {
                List(rows, selection: $selectedRoleId) { agent in
                    row(agent).tag(agent.roleId)
                }
                .listStyle(.inset)
                .frame(minHeight: 150)
            }
        }
    }

    private func agentChoiceRow(_ agent: Role) -> some View {
        HStack(spacing: 10) {
            Image(systemName: "person.fill")
                .foregroundStyle(Color.blue)
                .frame(width: 24)
            VStack(alignment: .leading, spacing: 2) {
                Text(agent.name).font(.body.weight(.medium))
                if !agent.description.isEmpty {
                    Text(agent.description)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
            }
        }
    }

    private func selectedRow(title: String, project: ClientProjectTitle? = nil, subtitle: String, systemImage: String) -> some View {
        HStack(spacing: 10) {
            Image(systemName: systemImage).foregroundStyle(Color.accentColor)
            VStack(alignment: .leading, spacing: 2) {
                Group {
                    if let project { ProjectTitleLabel(project) } else { Text(title) }
                }.font(.body.weight(.semibold))
                Text(subtitle).font(.caption).foregroundStyle(.secondary)
            }
            Spacer()
        }
        .padding(10)
        .background(.quaternary.opacity(0.45), in: RoundedRectangle(cornerRadius: 10))
    }

    private func normalizeAgentSelection() {
        if let fixedAgent {
            if let fixedProject {
                kind = .projectChat
                selectedProjectId = fixedProject.id
                selectedRoleId = fixedProject.contributorRoleIds.contains(fixedAgent.roleId) ? fixedAgent.roleId : nil
            } else if fixedCorptieTask != nil {
                kind = .worker
                selectedRoleId = fixedAgent.roleId
            } else {
                selectedRoleId = fixedAgent.roleId
            }
            return
        }
        let candidates: [Role]
        switch kind {
        case .assistantChat: candidates = client.roles
        case .projectChat: candidates = projectAgents
        case .worker: candidates = workerRoles
        }
        if !candidates.contains(where: { $0.roleId == selectedRoleId }) {
            selectedRoleId = candidates.first?.roleId
        }
    }

    private func applySuggestedTitle() {
        guard !titleWasEdited, let agent = selectedAgent else { return }
        sessionTitle = SessionCreationTitlePolicy.defaultTitle(
            taskTitle: selectedCorptieTask?.title,
            suggestedAgentTitle: agent.suggestedSessionTitle,
            agentName: agent.name
        )
    }

    private var selectedAgent: Role? {
        if let fixedAgent { return client.roles.first(where: { $0.roleId == fixedAgent.roleId }) ?? fixedAgent }
        return client.roles.first(where: { $0.roleId == selectedRoleId })
    }

    private var selectedCorptieTask: CorptieWorkerSession? {
        let id = fixedCorptieTask?.id ?? selectedWorkerSessionId
        return id.flatMap { selectedID in
            client.tasks.first(where: { $0.id == selectedID })
        }
            ?? fixedCorptieTask
            ?? tasks.first(where: { $0.id == selectedWorkerSessionId })
    }

    private func createSession() {
        guard canCreate, let roleId = selectedRoleId, !isCreating else { return }
        let trimmedTitle = sessionTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        let requestedTitle = titleWasEdited && !trimmedTitle.isEmpty ? trimmedTitle : nil
        if submitsInBackground, kind == .worker, let task = selectedCorptieTask {
            enqueueWorkerSession(
                task: task,
                roleId: roleId,
                providerId: selectedProviderId,
                title: requestedTitle
            )
            return
        }
        isCreating = true
        creationError = nil
        Task {
            let result: EntitySessionLaunchResult
            switch kind {
            case .assistantChat:
                result = await client.startRoleSession(
                    roleId: roleId,
                    providerId: selectedProviderId,
                    title: requestedTitle
                )
            case .projectChat:
                guard let projectId = selectedProjectId else {
                    isCreating = false
                    return
                }
                result = await client.startProjectChat(
                    projectId: projectId,
                    roleId: roleId,
                    providerId: selectedProviderId,
                    title: requestedTitle
                )
            case .worker:
                guard let workerSessionId = selectedWorkerSessionId else {
                    isCreating = false
                    return
                }
                result = await client.createSession(
                    workerSessionId: workerSessionId,
                    roleId: roleId,
                    providerId: selectedProviderId,
                    title: requestedTitle
                )
            }
            isCreating = false
            if let session = result.session {
                backendClient.acceptCreatedSession(session)
                onCreated(session)
                dismiss()
            } else {
                creationError = result.error?.message ?? L10n("创建会话失败")
            }
        }
    }

    private func enqueueWorkerSession(
        task: CorptieWorkerSession,
        roleId: String,
        providerId: String,
        title: String?
    ) {
        let baselineSessionId = ConsoleTaskSelectionPolicy.session(for: task, in: BackendClient.shared.sessions)?.bindingId
        let taskId = "task-session:\(task.id):\(baselineSessionId ?? "none")"
        let started = BackgroundTaskCenter.shared.start(
            id: taskId,
            title: L10nFormat("启动 CorptieTask：%@", task.title)
        ) {
            if let latest = client.task(task.id),
               WorkerSessionBackgroundRetryDecision.resolve(
                   baselineSessionId: baselineSessionId,
                   currentSessionId: ConsoleTaskSelectionPolicy.session(for: latest, in: BackendClient.shared.sessions)?.bindingId
               ) == .alreadyCreated {
                await AppStateSyncController.shared.refreshSnapshot()
                return .success(L10nFormat("CorptieTask“%@”已开始执行。", task.title))
            }

            let result = await client.createSession(
                workerSessionId: task.id,
                roleId: roleId,
                providerId: providerId,
                title: title
            )
            guard let session = result.session else {
                return .failure(L10nFormat(
                    "CorptieTask 会话启动失败：%@",
                    result.error?.message ?? L10n("未知错误")
                ))
            }
            backendClient.acceptCreatedSession(session, selectImmediately: false)
            onCreated(session)
            return .success(L10nFormat("CorptieTask“%@”已开始执行。", task.title))
        }
        if started || BackgroundTaskCenter.shared.records.contains(where: { $0.id == taskId }) {
            dismiss()
        }
    }

}
