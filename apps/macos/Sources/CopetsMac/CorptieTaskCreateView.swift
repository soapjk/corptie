import SwiftUI
import CorptieConversation
import CorptieClientCore

enum CorptieTaskCreateFormPolicy {
    enum RoleChoice {
        case automatic
        case manual(String?)

        func resolve(suggested: String?, roles: [Role]) -> String? {
            let candidate = switch self {
            case .automatic: suggested
            case .manual(let id): id
            }
            guard let candidate, roles.contains(where: { $0.roleId == candidate && $0.status == "available" })
            else { return nil }
            return candidate
        }
    }

    static func availableAgents(from roles: [Role]) -> [Role] {
        roles.filter { $0.status == "available" }
    }

    @MainActor
    static func validationMessage(
        title: String,
        projectId: String?,
        roleId: String?
    ) -> String? {
        if title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return L10n("请输入会话标题。")
        }
        if !EntityNamePolicy.isValid(title) {
            return EntityNamePolicy.validationMessage
        }
        if projectId == nil {
            return L10n("请选择项目。")
        }
        if roleId == nil {
            return L10n("请选择负责该会话的 BOT。")
        }
        return nil
    }
}

enum CorptieTaskCreateProviderPolicy {
    static func selection(
        current: String,
        preferred: String?,
        providers: [AgentProviderDescriptor]
    ) -> String {
        let creatable = providers.filter { $0.supports("session.create") }
        if creatable.contains(where: { $0.id == current }) { return current }
        if let preferred, creatable.contains(where: { $0.id == preferred }) { return preferred }
        return creatable.first?.id ?? ""
    }
}

// 新建 Task 表单（sheet）。Task 与 Project Session 伴生，创建成功后立即启动其 Session。
struct CorptieTaskCreateView: View {
    @ObservedObject private var modelCatalog = BackendClient.shared.modelCatalog
    @ObservedObject private var client = EntityAPIClient.shared
    @ObservedObject private var backendClient = BackendClient.shared
    @Environment(\.dismiss) private var dismiss
    let initialProjectId: String?
    let onCreated: (CorptieWorkerSession) -> Void

    @State private var generatedTitle = ""
    private var title: String {
        generatedTitle.isEmpty ? "新任务_" + creationId.prefix(6) : generatedTitle
    }
    @State private var selectedProjectId: String?
    @State private var roleChoice = CorptieTaskCreateFormPolicy.RoleChoice.automatic
    @State private var selectedProviderId = ""
    @State private var selectedModelId = ""
    @State private var selectedReasoningLevel = ""
    @State private var models: [CodexModel] = []
    @State private var modelProviderId = ""
    @State private var modelLoading = false
    @State private var modelError: String?
    @State private var defaultReasoningLevel: String?
    @State private var creationId = UUID().uuidString.lowercased()
    @State private var submissionError: String?
    @State private var isSubmitting = false
    @State private var showsAdvanced = false
    @State private var creationOptions: ClientWorkerSessionCreationOptions?
    private var taskDefaults: SessionModelSelection {
        (parentWorkerSessionId == nil ? creationOptions?.taskDefaults : creationOptions?.childTaskDefaults) ?? .init()
    }
    private var selectedRoleId: String? {
        roleChoice.resolve(suggested: creationOptions?.suggestedRoleID(forChild: parentWorkerSessionId != nil),
                           roles: client.roles)
    }
    @State private var defaultsLoaded = false
    @State private var parentWorkerSessionId: String?
    private var parentChoices: [CorptieWorkerSession] {
        client.tasks.filter { $0.projectId == selectedProjectId && $0.hierarchy?.canCreateChild == true }
    }

    init(initialProjectId: String? = nil, parentWorkerSessionId: String? = nil, onCreated: @escaping (CorptieWorkerSession) -> Void) {
        self.initialProjectId = initialProjectId
        self.onCreated = onCreated
        _selectedProjectId = State(initialValue: initialProjectId)
        _parentWorkerSessionId = State(initialValue:parentWorkerSessionId)
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text(L10n("新建会话")).font(.title3.bold())
                Spacer()
            }.padding(20)
            Divider()
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    FormAssistPanel(
                        formType: .workerSession,
                        promptHint: L10n("例如：重构三个创建页，共享一键生成协议和错误处理，并补充测试。"),
                        currentValues: {
                            ["title": generatedTitle]
                        }, onApply: applyGeneratedFields)
                    projectSection
                    agentSection
                    if let parentWorkerSessionId, let parent = parentChoices.first(where: { $0.id == parentWorkerSessionId }) {
                        Label(parent.title, systemImage: "arrow.turn.down.right").font(.callout)
                    }
                    DisclosureGroup(L10n("执行配置与更多选项"), isExpanded: $showsAdvanced) {
                        VStack(alignment: .leading, spacing: 16) {
                            providerSection
                            if !parentChoices.isEmpty {
                                CorptiePicker(L10n("父会话"), selection: $parentWorkerSessionId) {
                                    Text(L10n("独立会话")).tag(String?.none)
                                    ForEach(parentChoices) { Text($0.title).tag(Optional($0.id)) }
                                }
                            }
                        }.padding(.top, 10)
                    }
                    if !showsAdvanced {
                        Text("\(L10n("执行配置"))：\(selectedProvider?.displayName ?? L10n(defaultsLoaded ? "无可用执行引擎，请检查设置" : "加载中…")) · \(selectedModelId.isEmpty ? L10n("默认模型") : selectedModelId)")
                            .font(.caption).foregroundStyle(.secondary)
                    }
                }.padding(20).disabled(isSubmitting)
            }
            Divider()
            VStack(alignment: .leading, spacing: 10) {
                if let submissionError {
                    Label(submissionError, systemImage: "exclamationmark.triangle.fill")
                        .font(.callout).foregroundStyle(.red).textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                }
                HStack {
                    if isSubmitting { ProgressView().controlSize(.small) }
                    Spacer()
                    Button(L10n("取消")) { dismiss() }.buttonStyle(.corptieInline)
                        .keyboardShortcut(.cancelAction).disabled(isSubmitting)
                    Button(L10n(isSubmitting ? "正在创建…" : "创建")) { submit() }
                        .buttonStyle(.corptiePrimary)
                        .keyboardShortcut(.defaultAction)
                        .disabled(isSubmitting || !defaultsLoaded || selectedProviderId.isEmpty || modelLoading)
                }
            }.padding(16)
        }
        .frame(width: 520)
        .frame(minHeight: 420, idealHeight: 660, maxHeight: 740)
        .interactiveDismissDisabled(isSubmitting)
        .task {
            async let roles: Void = client.refreshRoles()
            async let projects: Void = client.refreshProjects()
            _ = await (roles, projects)
            reconcileProjectSelection()
            if selectedProjectId == nil { defaultsLoaded = true }
        }
        .onChange(of: client.projects) { _, _ in reconcileProjectSelection() }
        .onChange(of: selectedProjectId) { _, _ in
            roleChoice = .automatic
            creationOptions = nil
            defaultsLoaded = selectedProjectId == nil
            submissionError = nil
            parentWorkerSessionId = nil
        }
        .onChange(of: modelCatalog.agentProviders) { _, _ in reconcileProviderSelection() }
        .onChange(of: parentWorkerSessionId == nil) { _, _ in
            selectedProviderId = ""
            reconcileProviderSelection()
        }
        .task(id: [selectedProviderId, parentWorkerSessionId == nil ? "task" : "child"]) { await loadModelChoices() }
        .task(id: selectedProjectId) {
            guard let projectID = selectedProjectId else { return }
            if modelCatalog.agentProviders.isEmpty { await backendClient.loadProviders() }
            guard !Task.isCancelled else { return }
            do {
                let api = ClientSessionAPI(transport: try await DesktopSessionSync.authenticatedTransport())
                let options = try await api.projectWorkerSessionOptions(projectID: projectID)
                guard !Task.isCancelled, selectedProjectId == projectID else { return }
                creationOptions = options
            } catch {
                guard !Task.isCancelled, selectedProjectId == projectID else { return }
                submissionError = error.localizedDescription
            }
            defaultsLoaded = true
            reconcileProviderSelection()
        }
        .task(id: selectedProjectId) {
            if let selectedProjectId { await client.loadTaskParentChoices(projectID:selectedProjectId) }
        }
        .onChange(of: selectedModelId) { _, _ in reconcileReasoning() }
    }

    private var availableProjects: [Project] {
        client.projects.sorted { lhs, rhs in
            lhs.name.localizedCaseInsensitiveCompare(rhs.name) == .orderedAscending
        }
    }

    private var availableAgents: [Role] {
        CorptieTaskCreateFormPolicy.availableAgents(from: client.roles)
    }

    private var validationMessage: String? {
        CorptieTaskCreateFormPolicy.validationMessage(
            title: title,
            projectId: selectedProjectId,
            roleId: selectedRoleId
        )
    }

    private var canSubmit: Bool {
        guard validationMessage == nil, defaultsLoaded, selectedProvider != nil else { return false }
        if let parentWorkerSessionId {
            guard let parent = parentChoices.first(where: { $0.id == parentWorkerSessionId }),
                  parent.resourceVersion > 0 else { return false }
        }
        if !selectedModelId.isEmpty && modelProviderId == selectedProviderId {
            guard let model = models.first(where: { $0.id == selectedModelId }) else { return false }
            if !selectedReasoningLevel.isEmpty,
               !(model.reasoningLevels ?? []).contains(selectedReasoningLevel) { return false }
        }
        return true
    }

    private var projectSection: some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(L10n("Project *"))
                .font(.caption)
                .foregroundStyle(.secondary)
            CorptiePicker(L10n("Project"), selection: $selectedProjectId) {
                Text(L10n("请选择项目")).tag(String?.none)
                ForEach(availableProjects) { project in
                    ProjectTitleLabel(project.projectTitle).tag(String?.some(project.id))
                }
            }
            .labelsHidden()
            .frame(maxWidth: .infinity, alignment: .leading)

            if defaultsLoaded && availableProjects.isEmpty {
                Text(L10n("当前没有可用的项目。"))
                    .font(.caption)
                    .foregroundStyle(.red)
            }
        }
    }

    @ViewBuilder
    private var agentSection: some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(L10n("负责 BOT *"))
                .font(.caption)
                .foregroundStyle(.secondary)
            CorptiePicker(L10n("负责 BOT"), selection: Binding(
                get: { selectedRoleId }, set: { roleChoice = .manual($0) }
            )) {
                Text(L10n("请选择 BOT")).tag(String?.none)
                ForEach(availableAgents) { agent in
                    Text(agent.name).tag(String?.some(agent.roleId))
                }
            }
            .labelsHidden()
            .frame(maxWidth: .infinity, alignment: .leading)

            if defaultsLoaded && selectedProjectId != nil && availableAgents.isEmpty {
                Text(L10n("此设备没有可用 BOT。"))
                    .font(.caption)
                    .foregroundStyle(.red)
            }
        }
    }

    private var creatableProviders: [AgentProviderDescriptor] {
        modelCatalog.agentProviders.filter { $0.supports("session.create") }
    }

    private var providerSection: some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(L10n("执行 Provider"))
                .font(.caption)
                .foregroundStyle(.secondary)
            CorptiePicker(L10n("Provider"), selection: $selectedProviderId) {
                ForEach(creatableProviders) { provider in
                    Text(provider.displayName).tag(provider.id)
                }
                if !selectedProviderId.isEmpty, selectedProvider == nil {
                    Text("\(selectedProviderId)（不可用）").tag(selectedProviderId)
                }
            }
            .labelsHidden()
            .frame(maxWidth: .infinity, alignment: .leading)

            if creatableProviders.isEmpty {
                Text(L10n("没有可创建项目 Session 的 Provider，暂时无法创建会话。"))
                    .font(.caption)
                    .foregroundStyle(.red)
            } else {
                Text(L10n("创建会话后，发送第一条消息开始执行。"))
                    .font(.caption2)
                    .foregroundStyle(.tertiary)
            }
            if modelLoading {
                ProgressView(L10n("加载模型…")).controlSize(.small)
            } else if modelProviderId == selectedProviderId, !models.isEmpty {
                CorptiePicker(L10n("模型"), selection: $selectedModelId) {
                    Text(L10n("Provider 默认")).tag("")
                    ForEach(models) { Text($0.name).tag($0.id) }
                    if !selectedModelId.isEmpty, !models.contains(where: { $0.id == selectedModelId }) {
                        Text("\(selectedModelId)（不可用）").tag(selectedModelId)
                    }
                }
                if selectedProvider?.supports("configuration.reasoning.switch") == true,
                   let levels = models.first(where: { $0.id == selectedModelId })?.reasoningLevels, !levels.isEmpty {
                    CorptiePicker(L10n("推理强度"), selection: $selectedReasoningLevel) {
                        Text(L10n("模型默认")).tag("")
                        ForEach(levels, id: \.self) { Text($0).tag($0) }
                        if !selectedReasoningLevel.isEmpty, !levels.contains(selectedReasoningLevel) {
                            Text("\(selectedReasoningLevel)（不可用）").tag(selectedReasoningLevel)
                        }
                    }
                }
            }
            if let modelError {
                Text(modelError).font(.caption).foregroundStyle(.secondary)
                Button(L10n("重试加载模型")) { Task { await loadModelChoices() } }.buttonStyle(.corptieAction)
            }
        }
    }

    private var selectedProvider: AgentProviderDescriptor? {
        creatableProviders.first { $0.id == selectedProviderId }
    }

    private func loadModelChoices() async {
        let provider = selectedProviderId
        models = []; selectedModelId = ""; selectedReasoningLevel = ""
        defaultReasoningLevel = nil; modelProviderId = ""; modelError = nil
        modelLoading = false
        guard selectedProvider?.supports("configuration.model.list") == true else { return }
        modelLoading = true
        do {
            let result = try await modelCatalog.api.models(for: provider, forceRefresh: false)
            guard !Task.isCancelled, selectedProviderId == provider else { return }
            models = result.models
            modelProviderId = provider
            defaultReasoningLevel = result.currentReasoningLevel
            selectedModelId = (taskDefaults.providerId == provider ? taskDefaults.model : nil)
                ?? NewSessionModelSelection.preferredModelId(savedModelId: nil,
                providerDefaultModelId: result.currentModel, models: models)
            reconcileReasoning()
            modelLoading = false
        } catch {
            guard !Task.isCancelled, selectedProviderId == provider else { return }
            modelLoading = false
            modelError = "模型列表暂不可用；可重试，或使用 Provider 默认配置创建。"
        }
    }

    private func reconcileReasoning() {
        let model = models.first { $0.id == selectedModelId }
        guard selectedProvider?.supports("configuration.reasoning.switch") == true,
              !(model?.reasoningLevels?.isEmpty ?? true) else { selectedReasoningLevel = ""; return }
        selectedReasoningLevel = (taskDefaults.providerId == selectedProviderId && taskDefaults.model == selectedModelId ? taskDefaults.reasoningLevel : nil)
            ?? NewSessionModelSelection.preferredReasoningLevel(savedReasoningLevel: nil,
            providerDefaultReasoningLevel: defaultReasoningLevel, model: model)
    }

    private func reconcileProviderSelection() {
        guard defaultsLoaded else { return }
        if selectedProviderId.isEmpty, let configured = taskDefaults.providerId {
            selectedProviderId = configured
            return
        }
        if selectedProviderId == taskDefaults.providerId { return }
        selectedProviderId = CorptieTaskCreateProviderPolicy.selection(
            current: selectedProviderId,
            preferred: taskDefaults.providerId ?? modelCatalog.registryDefaultProviderId ?? modelCatalog.defaultSessionProviderId,
            providers: modelCatalog.agentProviders
        )
    }

    private func reconcileProjectSelection() {
        guard !availableProjects.isEmpty else { return }
        if let selectedProjectId,
           availableProjects.contains(where: { $0.id == selectedProjectId }) {
            return
        }
        selectedProjectId = availableProjects.first(where: { $0.id == initialProjectId })?.id
            ?? availableProjects.first?.id
    }

    private func submit() {
        guard !isSubmitting else { return }
        guard canSubmit else {
            submissionError = validationMessage ?? L10n("执行配置尚未就绪，请检查后重试。")
            return
        }
        guard validationMessage == nil,
              let selectedProjectId,
              let selectedRoleId else {
            submissionError = validationMessage ?? L10n("请选择负责该会话的 BOT。")
            return
        }
        guard !selectedProviderId.isEmpty else {
            submissionError = L10n("没有可创建项目 Session 的 Provider，无法创建会话。")
            return
        }

        submissionError = nil
        let requestId = "session:\(creationId)"
        let requestProjectId = selectedProjectId
        let requestTitle = title
        let parent=parentChoices.first{$0.id == parentWorkerSessionId}
        guard parentWorkerSessionId == nil || (parent != nil && parent?.resourceVersion != nil) else {
            submissionError = L10n("父会话已变化，请重新选择父会话。")
            return
        }
        let providerId = selectedProviderId
        let model = modelProviderId == providerId ? selectedModelId : ""
        let reasoningLevel = modelProviderId == providerId ? selectedReasoningLevel : ""
        // Keep the existing app-wide operation ownership and stable request ID,
        // while retaining this sheet until success so a failure keeps its draft.
        BackgroundTaskCenter.shared.dismiss(id: requestId)
        isSubmitting = true
        let started = BackgroundTaskCenter.shared.start(id: requestId,
            title: L10nFormat("创建 CorptieTask：%@", requestTitle)) {
            isSubmitting = true
            defer { isSubmitting = false }
            let created = await PerfStopwatch.measure("CorptieTask.create.request") {
                await client.createWorkerSession(
                    id: requestId,
                    projectId: requestProjectId,
                    title: requestTitle,
                    mainRoleId: selectedRoleId,
                    providerId: providerId,
                    model: model.isEmpty ? nil : model,
                    reasoningLevel: reasoningLevel.isEmpty ? nil : reasoningLevel,
                    parentWorkerSessionId:parent?.id
                )
            }
            guard let task = created else {
                submissionError = client.errorMessage ?? L10n("会话创建失败，可重试。")
                return .failure(submissionError ?? L10n("会话创建失败，可重试。"))
            }

            onCreated(task)
            dismiss()
            return .success(L10nFormat("CorptieTask“%@”已创建。发送第一条消息后开始执行。", requestTitle))
        }
        if !started { isSubmitting = false }
    }

    private func applyGeneratedFields(_ fields: [String: String]) {
        generatedTitle = fields["title"] ?? ""
    }
}
