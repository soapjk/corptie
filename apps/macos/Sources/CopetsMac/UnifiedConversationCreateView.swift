import AppKit
import SwiftUI
import CorptieClientCore
import CorptieConversation

struct UnifiedCreationContext {
    var projectID: String?
    var roleID: String?
    var providerID: String?
    var modelID: String?
    var explicitChatRole = false

    static func botChat(roleID: String) -> Self {
        .init(roleID: roleID, explicitChatRole: true)
    }

    static func resolve(session: TaskSession?, projectID: String?, chatSpace: Bool = false) -> Self {
        let targetProject = chatSpace ? nil : (projectID ?? session?.projectId)
        let source = session.flatMap { ClientWorkspaceScope.parse($0.id)?.scope }
        let destination = targetProject.flatMap { ClientWorkspaceScope.parse($0)?.scope }
        guard source == destination else { return .init(projectID: targetProject) }
        return .init(projectID: targetProject, roleID: session?.roleId,
                     providerID: session?.external?.provider, modelID: session?.external?.currentModel)
    }
}

@MainActor
final class UnifiedCreationDraft: ObservableObject {
    var context = UnifiedCreationContext()
    var parentWorkerSessionID: String?
    var taskMode: Bool { projectID != nil }
    var creationScene: SessionCreationScene { !taskMode ? .chat : (parentWorkerSessionID == nil ? .task : .childTask) }
    private var initializedScene: SessionCreationScene?
    @Published var projectID: String? = nil
    @Published var roleID: String? = nil
    @Published var providerID: String = ""
    @Published var modelID: String = ""
    @Published var permission = ComposerPermissionChoice(sandbox: "workspace-write", approval: "on-request")
    @Published var reasoningLevel: String?
    @Published var serviceTier = "default"
    var permissionInitialized = false
    @Published private(set) var draftModels: ClientProviderModels?
    private var localPermission: ComposerPermissionChoice?
    var modelSelection: SessionModelSelection {
        .init(providerId: providerID, model: modelID.isEmpty ? nil : modelID,
              reasoningLevel: reasoningLevel, serviceTier: serviceTier)
    }

    func choose(_ value: SessionModelSelection, models: ClientProviderModels?) {
        guard !submissionStarted, let provider = value.providerId else { return }
        selectModel(provider: provider, model: value.model ?? "")
        draftModels = models
        reasoningLevel = value.reasoningLevel
        serviceTier = value.serviceTier ?? "default"
    }

    func loadDraftModels(from catalog: ProviderCatalogStore) async {
        let provider = providerID, revision = optionsRevision
        guard !submissionStarted, draftModels == nil,
              catalog.creationProviders.first(where: { $0.id == provider })?.supports("configuration.model.list") == true
        else { return }
        // This lookup is only for the draft. Never replace the current conversation's model cache.
        let result = try? await catalog.fetchModels(for: provider, forceRefresh: false)
        guard !Task.isCancelled, !submissionStarted, revision == optionsRevision,
              provider == providerID, draftModels == nil else { return }
        draftModels = result
    }
    var configurationApplied = false
    var permissionsApplied = false
    var reasoningApplied = false
    var serviceTierApplied = false
    var operationTask: Task<Void, Never>?
    var creationService: (any UnifiedCreationServing)?
    var submission: UnifiedCreationSubmission?
    var isPresented = false
    var completionClaimed = false
    var onDelivery: ((TaskSession) -> Void)?
    @Published var stage: UnifiedCreationStage = .idle
    let followupEditor = ComposerEditorController(draft: ComposerDraftBuffer())
    let editor = ComposerEditorController(draft: ComposerDraftBuffer())
    // Same buffer as the chat editor; keystrokes do not publish the whole page.
    var prompt: String {
        get { editor.draft.text }
        set { editor.draft.updateFromEditor(newValue) }
    }
    @Published var busy = false
    @Published var error: String? = nil
    @Published var failedCreation: ClientDesktopCreation?
    @Published var discardPending = false
    @Published var editingProject = false
    var localDraftImages: [ComposerDraftImage] {
        get { editor.draft.images }
        set { editor.draft.images = newValue }
    }
    var imageURLs: [URL] { localDraftImages.compactMap { $0.local?.fileURL } }
    @Published var importedImages: [ChatImageReference] = []
    @Published var createdSession: TaskSession? = nil
    @Published var submissionStarted = false
    @Published var requestID = UUID().uuidString.lowercased()
    @Published var messageID = "message:\(UUID().uuidString.lowercased())"
    @Published var deliveryID = "delivery:\(UUID().uuidString.lowercased())"
    @Published private(set) var projectCatalog: ProviderCatalogStore?
    @Published private(set) var optionsError: Error?
    @Published private(set) var optionsRevision = 0
    private var localSelection: (role: String?, provider: String, model: String, reasoning: String?, tier: String, scene: SessionCreationScene?)?

    var usesWorkspace: Bool { ClientWorkspaceScope.isScoped(projectID) }

    func catalog(local: ProviderCatalogStore, directory: DesktopProjectDirectory) -> ProviderCatalogStore? {
        guard usesWorkspace else { return local }
        guard let target = directory.target(projectID), let workspace = projectCatalog?.workspace,
              workspace.id == target.id, workspace.transport === target.transport else { return nil }
        return projectCatalog
    }

    func selectModel(provider: String, model: String) {
        guard !submissionStarted, providerID != provider || modelID != model else { return }
        if providerID != provider { draftModels = nil }
        providerID = provider
        modelID = model
        reasoningLevel = nil
        serviceTier = "default"
    }

    func applyDefaults(_ selection: SessionModelSelection?) {
        guard !submissionStarted, initializedScene != creationScene else { return }
        initializedScene = creationScene
        guard let selection, let id = selection.providerId else { return }
        selectModel(provider: id, model: selection.model ?? "")
        reasoningLevel = selection.reasoningLevel
        serviceTier = selection.serviceTier ?? "default"
    }

    func reconcile(roles: [Role], catalog: ProviderCatalogStore) {
        guard !submissionStarted else { return }
        if !roles.isEmpty, !roles.contains(where: { $0.roleId == roleID }) {
            roleID = context.explicitChatRole && !taskMode ? nil : roles.first?.roleId
        }
        let providers = catalog.creationProviders
        guard let provider = providers.first(where: { $0.id == providerID })
            ?? providers.first(where: { $0.id == catalog.defaultSessionProviderId }) ?? providers.first else { return }
        if provider.id != providerID {
            selectModel(provider: provider.id, model: catalog.creationDefaultModel(for: provider.id) ?? "")
        }
        if reasoningLevel != nil && !provider.supports("configuration.reasoning.switch") { reasoningLevel = nil }
        if serviceTier != "default" && !provider.supports("configuration.serviceTier.switch") { serviceTier = "default" }
    }

    func selectProject(_ id: String?, route: BackendTransport? = nil) {
        guard !submissionStarted, !busy else { return }
        guard projectID != id else {
            if optionsError != nil || (route != nil && route !== projectCatalog?.workspace?.transport) { reloadOptions() }
            return
        }
        let remote = ClientWorkspaceScope.isScoped(id)
        let source = projectID.flatMap { ClientWorkspaceScope.parse($0)?.scope }
        let destination = id.flatMap { ClientWorkspaceScope.parse($0)?.scope }
        if !usesWorkspace && remote {
            localSelection = (roleID, providerID, modelID, reasoningLevel, serviceTier, initializedScene)
            if permissionInitialized { localPermission = permission }
        }
        if usesWorkspace && !remote {
            roleID = localSelection?.role
            providerID = localSelection?.provider ?? ""
            modelID = localSelection?.model ?? ""
            reasoningLevel = localSelection?.reasoning
            serviceTier = localSelection?.tier ?? "default"
            initializedScene = localSelection?.scene
            localSelection = nil
            permissionInitialized = localPermission != nil
            permission = localPermission ?? .init(sandbox: "workspace-write", approval: "on-request")
            localPermission = nil
        } else if remote && (destination == nil || source != destination) {
            roleID = nil
            selectModel(provider: "", model: "")
        }
        if remote && source != destination {
            initializedScene = nil
            permissionInitialized = false
            permission = .init(sandbox: "workspace-write", approval: "on-request")
        }
        parentWorkerSessionID = nil
        error = nil
        projectID = id
        reloadOptions()
    }

    func reloadOptions() {
        guard !submissionStarted else { return }
        projectCatalog = nil
        draftModels = nil
        optionsError = nil
        optionsRevision &+= 1
    }

    func loadWorkspaceOptions(directory: DesktopProjectDirectory, baseURL: URL) async {
        guard usesWorkspace, !submissionStarted, let id = projectID,
              optionsError == nil, projectCatalog == nil, !Task.isCancelled else { return }
        let revision = optionsRevision
        do {
            guard let target = directory.target(id) else { throw ClientConnectionError.invalidCredential }
            let result = ProviderCatalogStore(baseURL: baseURL, publishError: { _ in })
            try await result.loadWorkspace(target)
            guard !Task.isCancelled, revision == optionsRevision, projectID == id, !submissionStarted else { return }
            guard directory.target(id)?.transport === target.transport else { throw ClientConnectionError.invalidCredential }
            optionsError = nil
            if !permissionInitialized, let defaults = result.workspacePermissionDefaults {
                permission = defaults
                permissionInitialized = true
            }
            projectCatalog = result
        } catch {
            guard !Task.isCancelled, revision == optionsRevision, projectID == id, !submissionStarted else { return }
            optionsError = error
        }
    }
    func prepare(_ context: UnifiedCreationContext, parentWorkerSessionID: String? = nil) {
        guard !submissionStarted, !editingProject else { return }
        guard prompt.isEmpty, !editor.draft.hasAttachments else {
            if context.explicitChatRole && (taskMode || roleID != context.roleID) {
                error = L10n("已保留当前草稿。请先发送或清空草稿，再切换 BOT。")
            }
            return
        }
        selectProject(context.projectID)
        self.context = context; self.parentWorkerSessionID = parentWorkerSessionID
        projectID = context.projectID; roleID = context.roleID
        selectModel(provider: context.providerID ?? "", model: context.modelID ?? "")
        reasoningLevel = nil
        serviceTier = "default"
        initializedScene = nil
    }
}

struct CreationComposerContent: View {
    let controller: ComposerEditorController
    let images: [ComposerDraftImage]
    let onSendableTextChange: (Bool) -> Void
    let onPasteImages: (NSPasteboard) -> Bool
    var onDropAttachments: ((ComposerAttachmentInput) -> Void)? = nil
    let onRemove: (ComposerDraftImage) -> Void
    let onSubmit: () -> Void

    var body: some View {
        ConversationCreationEditor {
            ComposerInputTextView(controller: controller,
                placeholder: L10n("Send an instruction"),
                font: WorkbenchTypography.nativeFont(for: .composerInput),
                onSendableTextChange: onSendableTextChange,
                onPasteImages: onPasteImages,
                onDropAttachments: onDropAttachments,
                onSubmit: { _ in onSubmit() })
                .accessibilityLabel(L10n("Send an instruction"))
        } attachments: {
            if !images.isEmpty || !controller.draft.files.isEmpty {
                ComposerAttachmentsSurface(images: images, files: controller.draft.files,
                    onRemoveFile: controller.draft.removeFile, onRemove: onRemove)
            }
        }
    }
}

/// A local draft until submission. Creation and delivery retain separate retry identities.
struct UnifiedConversationCreateView: View {
    @ObservedObject private var client = EntityAPIClient.shared
    @ObservedObject private var backend = BackendClient.shared
    @ObservedObject private var localCatalog = BackendClient.shared.modelCatalog
    private var catalog: ProviderCatalogStore? { draftState.catalog(local: localCatalog, directory: directory) }
    @ObservedObject private var directory = AppStateStore.shared.deviceProjects
    @ObservedObject private var draftState: UnifiedCreationDraft
    @State private var screenshot = ComposerScreenshot()
    var onSent: (TaskSession, String) -> Void
    @State private var hasSendableText = false
    private var parentWorkerSessionID: String? { draftState.parentWorkerSessionID }
    private var taskMode: Bool { draftState.taskMode }
    @Binding private var projectID: String?
    @Binding private var roleID: String?
    @Binding private var providerID: String
    @Binding private var modelID: String
    @Binding private var prompt: String
    @Binding private var busy: Bool
    @Binding private var error: String?
    @Binding private var editingProject: Bool
    @State private var attachmentImport = ComposerImageImportState()
    private var composerDraft: ComposerDraftBuffer { draftState.editor.draft }
    @Binding private var importedImages: [ChatImageReference]
    @Binding private var createdSession: TaskSession?
    @Binding private var submissionStarted: Bool
    @Binding private var requestID: String
    @Binding private var messageID: String
    @Binding private var deliveryID: String

    init(draft: UnifiedCreationDraft, onSent: @escaping (TaskSession, String) -> Void) {
        self.draftState = draft; self.onSent = onSent
        _projectID = Binding(get: { draft.projectID }, set: { draft.projectID = $0 })
        _roleID = Binding(get: { draft.roleID }, set: { draft.roleID = $0 })
        _providerID = Binding(get: { draft.providerID }, set: { draft.providerID = $0 })
        _modelID = Binding(get: { draft.modelID }, set: { draft.modelID = $0 })
        _prompt = Binding(get: { draft.prompt }, set: { draft.prompt = $0 })
        _busy = Binding(get: { draft.busy }, set: { draft.busy = $0 })
        _error = Binding(get: { draft.error }, set: { draft.error = $0 })
        _editingProject = Binding(get: { draft.editingProject }, set: { draft.editingProject = $0 })
        _importedImages = Binding(get: { draft.importedImages }, set: { draft.importedImages = $0 })
        _createdSession = Binding(get: { draft.createdSession }, set: { draft.createdSession = $0 })
        _submissionStarted = Binding(get: { draft.submissionStarted }, set: { draft.submissionStarted = $0 })
        _requestID = Binding(get: { draft.requestID }, set: { draft.requestID = $0 })
        _messageID = Binding(get: { draft.messageID }, set: { draft.messageID = $0 })
        _deliveryID = Binding(get: { draft.deliveryID }, set: { draft.deliveryID = $0 })
    }

    private var project: Project? { projectID.flatMap { backend.appState.project($0) } }
    private var roles: [Role] {
        // Local roles are global. A paired host owns its project membership.
        if draftState.usesWorkspace { return catalog?.roles ?? [] }
        return client.roles.filter { $0.status == "available" }
    }
    private var providers: [AgentProviderDescriptor] {
        catalog?.creationProviders ?? []
    }
    private var selectedProvider: AgentProviderDescriptor? { providers.first { $0.id == providerID } }
    private var validation: String? {
        if !directory.allowsCreation(in: projectID) {
            return L10n("请在所选设备中选择可用项目，或切换设备范围。")
        }
        if catalog == nil {
            return draftState.projectCatalog == nil ? L10n("正在读取远端配置…") : ProjectAccessIssue.denied.message
        }
        if taskMode && project == nil { return L10n("请选择项目。") }
        if roles.isEmpty && taskMode { return L10n("此项目没有可用 BOT。") }
        if providers.isEmpty { return L10n("此设备没有可用的执行引擎。") }
        if !roles.contains(where: { $0.roleId == roleID }) { return L10n("请选择可用的 BOT。") }
        if !providers.contains(where: { $0.id == providerID }) { return L10n("请选择可用执行引擎。") }
        return nil
    }

    var body: some View {
        Group {
            if submissionStarted {
                AdaptiveConversationColumns(isVisible: .constant(false)) {
                    CreationConversationTimeline(draft: draftState, retry: submit) {
                        creationComposer {
                            ComposerInputTextView(controller: draftState.followupEditor,
                                placeholder: L10n("Send an instruction"),
                                font: WorkbenchTypography.nativeFont(for: .composerInput),
                                onSubmit: { _ in })
                                .frame(height: 60).padding(.horizontal, 10)
                        }
                    }
                    .modifier(ConversationColumnSurface(.transcript))
                } detail: { EmptyView() } header: {
                    SessionConversationHeaderSurface(session: createdSession, backendClient: backend,
                        repositoryStatus: nil, showsHistoricalThread: false, hasPendingScheduledWake: false,
                        initialTitle: draftState.submission?.initialTitle)
                        .disabled(true)
                }
                .padding(.horizontal, MainWindowPageLayoutMetrics.outerPadding)
                .padding(.bottom, MainWindowPageLayoutMetrics.outerPadding)
                .padding(.top, 2)
                .ignoresSafeArea(.container, edges: .top)
                .modifier(ConversationSkinHost())
            } else if editingProject {
                ProjectCreateView(isFirstRun: true, dismissOnCreated: false, onCancel: { editingProject = false }, onCreated: { created in
                    draftState.selectProject(created.id)
                    editingProject = false
                    reconcile()
                })
            } else {
                draft
            }
        }
        .frame(maxWidth: submissionStarted ? .infinity : 760, maxHeight: submissionStarted ? .infinity : nil)
        .padding(submissionStarted ? 0 : 28)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .center)
        .overlay(alignment: .topTrailing) {
            if !submissionStarted { MainWindowTaskSurfaceView().padding(.trailing, 12) }
        }
        .task(id: directory.allowsCreation(in: projectID) ? draftState.optionsRevision : nil) {
            if directory.allowsCreation(in: projectID) { await loadProjectOptions() }
        }
        .onAppear { draftState.isPresented = true; completeVisibleCreation() }
        .onDisappear {
            draftState.isPresented = false
            draftState.followupEditor.suspendPresentation()
        }
        .onChange(of: draftState.stage) { _, stage in
            if stage == .completed { completeVisibleCreation() }
        }
        .task(id: [String(draftState.optionsRevision), providerID,
                   selectedProvider?.supports("configuration.model.list") == true ? "ready" : "pending"]) {
            guard let catalog else { return }
            await draftState.loadDraftModels(from: catalog)
        }
        .onChange(of: client.roles) { _, _ in reconcile() }
        .onChange(of: client.projects) { _, _ in reconcile() }
        .onChange(of: catalog?.agentProviders) { _, _ in reconcile() }
        .onChange(of: attachmentImport.errorMessage) { _, reason in
            if let reason {
                error = reason
                attachmentImport.dismissError()
            }
        }
    }

    private func localIconSource(_ project: Project) -> ConsoleProjectIconSource? {
        guard !ClientWorkspaceScope.isScoped(project.id) else { return nil }
        let root: String?
        if let workspace = client.workspaces.last(where: { $0.workspaceId == project.workspaceId }) {
            root = workspace.location == nil ? workspace.rootPath : nil
        } else {
            root = client.repositories.last(where: { $0.workspaceId == project.workspaceId })?.path
        }
        return .init(avatar: project.avatarPath, root: root)
    }

    private var creationTitle: some View {
        let selected = project
        return ConversationCreationTitle(projectTitle: projectID.map { _ in selected?.projectTitle ?? ClientProjectTitle(L10n("Project")) },
                                         chatTitle: L10n("这次想聊什么？")) { size in
            if let selected {
                CreationProjectLogo(project: selected, size: size, local: localIconSource(selected),
                                    remote: directory.target(selected.id))
            }
        }
    }

    private var draft: some View {
        ConversationCreationSurface {
            creationTitle.background(ComposerTransitionAnchor(sessionID: nil, decoration: "title"))
        } composer: {
            creationComposer {
                CreationComposerContent(controller: draftState.editor, images: draftState.localDraftImages,
                    onSendableTextChange: { hasSendableText = $0 },
                    onPasteImages: { board in
                        guard !submissionStarted, let snapshot = ComposerImagePasteboard.capture(board) else { return false }
                        addAttachments(ComposerAttachmentInput { snapshot })
                        return true
                    },
                    onDropAttachments: addAttachments,
                    onRemove: { image in
                        guard !submissionStarted else { return }
                        draftState.localDraftImages.removeAll { $0.id == image.id }
                        Task { try? await ComposerDraftImageStore.shared.remove(image) }
                    },
                    onSubmit: submit)
            }
            .composerAttachmentDrop(addAttachments)
            .disabled(busy)
            .background(ComposerTransitionAnchor(sessionID: nil))
        } destination: {
            creationDestination
                .background(ComposerTransitionAnchor(sessionID: nil, decoration: "footer"))
        } notice: {
            CreationOptionsNotice(error: error, optionsError: optionsError,
                                  validation: validation, reload: draftState.reloadOptions)
        }
        .onAppear {
            attachmentImport.activate()
            hasSendableText = draftState.editor.draft.hasSendableText
            if !submissionStarted {
                draftState.editor.resumePresentation()
                draftState.editor.draft.focusRequested = true
                draftState.editor.focusIfRequested()
            }
        }
        .onChange(of: submissionStarted) { _, started in
            if started { draftState.editor.suspendPresentation() }
        }
        .onDisappear {
            screenshot.cancel()
            attachmentImport.invalidate()
            draftState.editor.suspendPresentation()
        }
    }

    private var optionsError: Error? {
        if draftState.projectCatalog != nil, catalog == nil { return ClientConnectionError.invalidCredential }
        return draftState.optionsError
    }

    private func creationComposer<Content: View>(@ViewBuilder content: () -> Content) -> some View {
        let source = catalog
        let revision = draftState.optionsRevision
        let selection = draftState.modelSelection
        let models = draftState.draftModels ?? source?.creationDefaultModel(for: providerID).map {
            ClientProviderModels(currentModel: $0, currentReasoningLevel: nil, catalog: [])
        }
        let model = selection.effectiveModel(in: models)
        let usage = DraftComposerUsageSource(catalog: source, baseURL: backend.baseURL)
        let available = providers
        return ConversationCreationComposer(destinationID: revision, locked: submissionStarted, providers: available,
            selection: selection, catalog: models, permission: draftState.permission,
            selectPermission: { choice in
                guard !submissionStarted, self.catalog === source, revision == draftState.optionsRevision else { return }
                draftState.permission = choice
            }, load: { id, refresh in
                guard let source, !submissionStarted, self.catalog === source, revision == draftState.optionsRevision
                else { throw CancellationError() }
                return try await source.fetchModels(for: id, forceRefresh: refresh)
            }, select: { choice, models in
                guard !submissionStarted, self.catalog === source, revision == draftState.optionsRevision else { return }
                draftState.choose(choice, models: models)
            }, logo: { id in ProviderBrandIcon.image(for: id, providers: available).map { Image(nsImage: $0) } },
            attachments: .init(chooseFiles: chooseAttachmentFiles, takeScreenshot: takeScreenshot,
                screenshotDisabledReason: screenshotDisabledReason, importing: attachmentImport.busy),
            canSend: !submissionStarted && !busy && !attachmentImport.busy && validation == nil
                && (hasSendableText || composerDraft.hasAttachments),
            busy: busy, submit: submit, content: content) {
                DraftComposerUsageSurface(provider: selectedProvider?.id ?? "", model: model,
                    supported: selectedProvider?.supports("usage.account.read"), source: usage)
                    .id(usage.identity(provider: providerID, model: model))
            }
            .environment(\.locale, AppLanguageController.shared.locale)
    }

    private var creationDestination: some View {
        ConversationCreationDestination(roles: roles, id: \.roleId, name: \.name, selected: roleID,
            select: { roleID = $0 }) { role, size in
                RoleCardAvatar(role: role, size: size)
            } project: {
                DesktopProjectPicker(draft: draftState, projectTitle: project?.projectTitle)
            }
            .id(draftState.optionsRevision)
            .disabled(submissionStarted || busy)
    }

    private func reconcile() {
        guard let catalog else { return }
        draftState.reconcile(roles: roles, catalog: catalog)
    }

    private var screenshotDisabledReason: String? {
        if composerDraft.attachmentCount >= ComposerShellMetrics.maximumAttachments { return L10n("最多添加 8 个附件。") }
        // A paired host reports image support on the created session, not in its creation catalog.
        guard let selectedProvider, draftState.usesWorkspace || selectedProvider.supports("conversation.send.image")
        else { return ComposerImagePasteboard.PasteError.unsupported.message }
        return nil
    }

    private func takeScreenshot() {
        guard !submissionStarted, !busy, !attachmentImport.busy, screenshotDisabledReason == nil else { return }
        let revision = draftState.optionsRevision
        screenshot.start { snapshot in
            guard draftState.isPresented, revision == draftState.optionsRevision, screenshotDisabledReason == nil else { return }
            addAttachments(ComposerAttachmentInput { snapshot })
        } onFailure: { message in
            draftState.error = message
        }
    }

    private func chooseAttachmentFiles() {
        guard !submissionStarted, !busy, !attachmentImport.busy,
              let input = ComposerAttachmentInput.chooseFiles() else { return }
        addAttachments(input)
    }

    private func addAttachments(_ input: ComposerAttachmentInput) {
        guard !submissionStarted, !busy, !attachmentImport.busy else { return }
        error = nil
        let revision = draftState.optionsRevision
        let imagesEnabled = draftState.usesWorkspace || selectedProvider?.supports("conversation.send.image") == true
        attachmentImport.add(input, to: composerDraft, supportsImages: imagesEnabled) {
            !submissionStarted && !busy && revision == draftState.optionsRevision && draftState.editor.isPresentationEnabled
        }
    }

    @MainActor private func loadProjectOptions() async {
        guard !submissionStarted else { return }
        if draftState.usesWorkspace {
            await draftState.loadWorkspaceOptions(directory: directory, baseURL: backend.baseURL)
            guard !Task.isCancelled, let catalog else { return }
            draftState.applyDefaults(parentWorkerSessionID == nil ? catalog.workspaceTaskDefaults : catalog.workspaceChildDefaults)
        } else {
            let defaults = backend.settingsController.settings?.newSessionDefaults
            if !draftState.permissionInitialized {
                draftState.permission = .init(sandbox: defaults?.sandbox ?? "workspace-write",
                                               approval: defaults?.approvalPolicy ?? "on-request")
                draftState.permissionInitialized = true
            }
            if localCatalog.agentProviders.isEmpty { await backend.loadProviders() }
            guard !Task.isCancelled else { return }
            var selection = defaults?.taskCreation?[draftState.creationScene]
            if selection?.providerId == nil, defaults?.taskCreation?.scenes != nil {
                selection = .init(providerId: localCatalog.registryDefaultProviderId)
            }
            draftState.applyDefaults(selection)
            reconcile()
            if client.roles.isEmpty { await client.refreshRoles() }
            guard !Task.isCancelled else { return }
            if client.projects.isEmpty { await client.refreshProjects() }
            guard !Task.isCancelled else { return }
        }
        if !Task.isCancelled { reconcile() }
    }

    private func submit() {
        let service = UnifiedCreationService(backend: backend)
        if let submission = draftState.submission {
            draftState.start(submission, service: service)
            return
        }
        guard !busy, !attachmentImport.busy, validation == nil, let roleID,
              !prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || composerDraft.hasAttachments else { return }
        if !composerDraft.files.isEmpty && prompt.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("/") {
            error = L10n("请单独发送斜杠命令。")
            return
        }
        draftState.start(UnifiedCreationSubmission(requestID: requestID, messageID: messageID, deliveryID: deliveryID,
            text: prompt, imageURLs: draftState.imageURLs, projectID: projectID, parentWorkerSessionID: parentWorkerSessionID,
            roleID: roleID, providerID: providerID, modelID: modelID,
            permission: draftState.permission, serviceTier: draftState.serviceTier,
            supportsPermissions: selectedProvider?.supports("configuration.permissions.update") == true,
            supportsServiceTier: selectedProvider?.supports("configuration.serviceTier.switch") == true,
            reasoningLevel: draftState.reasoningLevel, files: composerDraft.files), service: service)
    }

    private func completeVisibleCreation() {
        guard let session = draftState.claimVisibleCompletion() else { return }
        onSent(session, draftState.followupEditor.draft.text)
    }
}

/// Keep the same space while a selection loads or fails so the focused editor
/// and the project picker stay under the pointer.
struct CreationOptionsNotice: View {
    let error: String?
    let optionsError: Error?
    let validation: String?
    let reload: () -> Void

    var body: some View {
        HStack(spacing: 6) {
            if let error {
                Text(error).foregroundStyle(.red).textSelection(.enabled).help(error)
            } else if let optionsError {
                if let issue = ProjectAccessIssue(optionsError) {
                    ProjectAccessNotice(issue: issue, reload: reload)
                } else {
                    Text(L10n("未能读取远端项目配置。")).help(optionsError.localizedDescription)
                    Button(L10n("重试"), action: reload).buttonStyle(.corptieLink).fixedSize()
                }
            } else if let validation {
                Text(validation).help(validation)
            }
        }
        .font(.caption).foregroundStyle(.secondary)
        .lineLimit(1)
        .frame(height: 22)
    }
}
