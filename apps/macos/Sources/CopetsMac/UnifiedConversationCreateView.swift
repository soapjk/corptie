import AppKit
import SwiftUI
import CorptieClientCore
import CorptieConversation

struct UnifiedCreationContext {
    var projectID: String?
    var roleID: String?
    var providerID: String?
    var modelID: String?
    var workspace: ClientWorkspaceScope?

    static func botChat(roleID: String) -> Self {
        let key = BotChatKey(scopedRoleID: roleID)
        return .init(roleID: key.roleID, workspace: key.workspace)
    }

    static func resolve(session: TaskSession?, projectID: String?, chatSpace: Bool = false) -> Self {
        let targetProject = chatSpace ? nil : (projectID ?? session?.projectId)
        if let targetProject {
            return .init(projectID: targetProject, workspace: ClientWorkspaceScope.parse(targetProject)?.scope)
        }
        guard let session, session.isPersonalChat else { return .init() }
        return .init(roleID: session.roleId, workspace: session.botChatKey.workspace)
    }
}

@MainActor
final class UnifiedCreationDraft: ObservableObject {
    var context = UnifiedCreationContext()
    var parentWorkerSessionID: String?
    @Published private(set) var destination = CreationTarget(hostID: DesktopProjectDirectory.localID, mode: .chat)
    var awaitingProject: Bool { destination.mode == .awaitingProject }
    var taskMode: Bool { projectID != nil || awaitingProject }
    var hostID: String { destination.hostID }
    @Published private(set) var localOptionsReady = false
    private var localDefaultRoleID: String?
    var creationScene: SessionCreationScene { !taskMode ? .chat : (parentWorkerSessionID == nil ? .task : .childTask) }
    private(set) var initializedScene: SessionCreationScene?
    @Published var projectID: String? = nil
    @Published var roleID: String? = nil
    @Published var providerID: String = ""
    @Published var modelID: String = ""
    @Published var permission = ComposerPermissionChoice(sandbox: "workspace-write", approval: "on-request")
    @Published var reasoningLevel: String?
    @Published var serviceTier = "default"
    var permissionInitialized = false
    @Published private(set) var draftModels: ClientProviderModels?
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
    var operationTask: Task<Void, Never>?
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
    @Published var createdSession: TaskSession? = nil
    @Published var submissionStarted = false
    @Published var requestID = UUID().uuidString.lowercased()
    @Published private(set) var projectCatalog: ProviderCatalogStore?
    @Published private(set) var optionsError: Error?
    @Published private(set) var optionsRevision = 0
    var usesWorkspace: Bool { hostID != DesktopProjectDirectory.localID }

    func catalog(local: ProviderCatalogStore, directory: DesktopProjectDirectory) -> ProviderCatalogStore? {
        guard !awaitingProject else { return nil }
        guard usesWorkspace else { return local }
        guard let route = directory.creationRoute(hostID), let projectCatalog,
              route === projectCatalog.creationTransport else { return nil }
        if let projectID {
            guard let target = directory.target(projectID), target.id == projectCatalog.workspace?.id,
                  target.transport === route else { return nil }
        }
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
        let preferred = destination.requestedRoleID ?? (usesWorkspace ? catalog.defaultRoleId : localDefaultRoleID)
        let chosen = preferred.flatMap { id in roles.contains { $0.roleId == id } ? id : nil }
        if roleID != chosen { roleID = chosen }
        let providers = catalog.creationProviders
        guard let provider = providers.first(where: { $0.id == providerID })
            ?? providers.first(where: { $0.id == catalog.defaultSessionProviderId }) ?? providers.first else { return }
        if provider.id != providerID {
            selectModel(provider: provider.id, model: catalog.creationDefaultModel(for: provider.id) ?? "")
        }
        if reasoningLevel != nil && !provider.supports("configuration.reasoning.switch") { reasoningLevel = nil }
        if serviceTier != "default" && !provider.supports("configuration.serviceTier.switch") { serviceTier = "default" }
    }

    func selectRole(_ id: String, on host: String) {
        guard !submissionStarted, !busy else { return }
        var next = destination
        next.selectRole(id, on: host)
        guard next.hostID == host else { return }
        if next.hostID != hostID {
            setDestination(next)
        } else {
            destination = next
            roleID = id
            error = nil
        }
    }

    func selectHost(_ id: String) {
        guard !submissionStarted, !busy, parentWorkerSessionID == nil else { return }
        var next = destination
        next.selectHost(id)
        if next != destination { setDestination(next) }
    }

    func selectProject(_ id: String?, route: BackendTransport? = nil) {
        guard !submissionStarted, !busy, parentWorkerSessionID == nil else { return }
        var next = destination
        let host = id.map { ClientWorkspaceScope.parse($0)?.scope.key ?? DesktopProjectDirectory.localID } ?? hostID
        next.selectProject(id, on: host)
        guard next != destination else {
            if optionsError != nil || (route != nil && route !== projectCatalog?.creationTransport) { reloadOptions() }
            return
        }
        setDestination(next)
    }

    private func setDestination(_ next: CreationTarget) {
        let reset = next.hostID != hostID || next.mode != destination.mode
        destination = next
        projectID = next.projectID
        roleID = next.requestedRoleID
        if reset {
            selectModel(provider: "", model: "")
            initializedScene = nil
            permissionInitialized = false
            permission = .init(sandbox: "workspace-write", approval: "on-request")
        }
        error = nil
        reloadOptions()
    }

    func reloadOptions() {
        guard !submissionStarted else { return }
        projectCatalog = nil
        localOptionsReady = false
        localDefaultRoleID = nil
        draftModels = nil
        optionsError = nil
        optionsRevision &+= 1
    }

    func loadLocalOptions() async {
        guard !usesWorkspace, !awaitingProject, !submissionStarted, !localOptionsReady else { return }
        let revision = optionsRevision
        do {
            let client = ClientSessionAPI(transport: try await DesktopSessionSync.authenticatedTransport())
            let role: String?
            if let projectID {
                role = try await client.projectWorkerSessionOptions(projectID: projectID)
                    .suggestedRoleID(forChild: destination.isChild)
            } else {
                role = try await client.chatCreationOptions().defaultRoleId
            }
            guard !Task.isCancelled, revision == optionsRevision, !submissionStarted else { return }
            localDefaultRoleID = role
            localOptionsReady = true
        } catch {
            guard !Task.isCancelled, revision == optionsRevision, !submissionStarted else { return }
            optionsError = error
        }
    }

    func loadWorkspaceOptions(directory: DesktopProjectDirectory, baseURL: URL) async {
        guard usesWorkspace, !awaitingProject, !submissionStarted, optionsError == nil,
              projectCatalog == nil, !Task.isCancelled else { return }
        let revision = optionsRevision
        do {
            guard let route = directory.creationRoute(hostID) else { throw ClientConnectionError.invalidCredential }
            let result = ProviderCatalogStore(baseURL: baseURL, publishError: { _ in })
            if let id = projectID {
                guard let target = directory.target(id), target.transport === route else {
                    throw ClientConnectionError.invalidCredential
                }
                try await result.loadWorkspace(target, forChild: destination.isChild)
            } else {
                try await result.loadChat(on: route)
            }
            guard !Task.isCancelled, revision == optionsRevision, !submissionStarted else { return }
            guard directory.creationRoute(hostID) === route else { throw ClientConnectionError.invalidCredential }
            if !permissionInitialized {
                let initial = parentWorkerSessionID == nil ? result.workspacePermissionDefaults : result.workspaceChildPermissionDefaults
                if let initial { permission = initial }
                permissionInitialized = true
            }
            optionsError = nil
            projectCatalog = result
        } catch {
            guard !Task.isCancelled, revision == optionsRevision, !submissionStarted else { return }
            optionsError = error
        }
    }

    func prepare(_ context: UnifiedCreationContext, parentWorkerSessionID: String? = nil,
                 keepingContent: Bool = false) {
        guard !submissionStarted, !editingProject else { return }
        guard keepingContent || (prompt.isEmpty && !editor.draft.hasAttachments) else {
            error = L10n("已保留当前草稿。请先发送或清空草稿，再切换 BOT。")
            return
        }
        let mode: CreationTarget.Mode
        if let project = context.projectID {
            mode = parentWorkerSessionID.map { .child(project: project, parent: $0) } ?? .task(project)
        } else {
            mode = .chat
        }
        let host = context.projectID.flatMap { ClientWorkspaceScope.parse($0)?.scope } ?? context.workspace
        self.context = context
        self.parentWorkerSessionID = parentWorkerSessionID
        setDestination(.init(hostID: host?.key ?? DesktopProjectDirectory.localID, mode: mode,
                             requestedRoleID: context.roleID))
        selectModel(provider: context.providerID ?? "", model: context.modelID ?? "")
        reasoningLevel = nil
        serviceTier = "default"
        initializedScene = nil
        permissionInitialized = false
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

/// A single create request owns the initial message and composer settings.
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
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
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
    @Binding private var createdSession: TaskSession?
    @Binding private var submissionStarted: Bool
    @Binding private var requestID: String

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
        _createdSession = Binding(get: { draft.createdSession }, set: { draft.createdSession = $0 })
        _submissionStarted = Binding(get: { draft.submissionStarted }, set: { draft.submissionStarted = $0 })
        _requestID = Binding(get: { draft.requestID }, set: { draft.requestID = $0 })
    }

    private var project: Project? { projectID.flatMap { backend.appState.project($0) } }
    private var roles: [Role] {
        if draftState.usesWorkspace { return catalog?.roles ?? [] }
        return client.roles.filter { $0.status == "available" }
    }
    private var providers: [AgentProviderDescriptor] {
        catalog?.creationProviders ?? []
    }
    private var selectedProvider: AgentProviderDescriptor? { providers.first { $0.id == providerID } }
    private var validation: String? {
        if !directory.allowsCreation(on: draftState.hostID) {
            return L10n("请在所选设备中选择可用项目，或切换设备范围。")
        }
        if draftState.awaitingProject { return L10n("请在当前设备选择项目。") }
        if !draftState.usesWorkspace && !draftState.localOptionsReady { return L10n("正在读取配置…") }
        if catalog == nil {
            return draftState.projectCatalog == nil ? L10n("正在读取远端配置…") : ProjectAccessIssue.denied.message
        }
        if taskMode && project == nil { return L10n("请选择项目。") }
        if roles.isEmpty { return L10n("此设备没有可用 BOT。") }
        if draftState.destination.requestedRoleID != nil && roleID == nil {
            return L10n("请选择可用的 BOT。")
        }
        if providers.isEmpty { return L10n("此设备没有可用的执行引擎。") }
        if !roles.contains(where: { $0.roleId == roleID }) { return L10n("请选择可用的 BOT。") }
        if !providers.contains(where: { $0.id == providerID }) { return L10n("请选择可用执行引擎。") }
        return nil
    }

    var body: some View {
        ZStack {
            if submissionStarted {
                AdaptiveConversationColumns(isVisible: .constant(false)) {
                    CreationConversationTimeline(draft: draftState) {
                        creationComposer {
                            GrowingComposerInput { updateHeight in
                                ComposerInputTextView(controller: draftState.followupEditor,
                                    placeholder: L10n("Send an instruction"),
                                    font: WorkbenchTypography.nativeFont(for: .composerInput),
                                    onSendableTextChange: { [id = requestID] hasText in
                                        if hasText { ComposerCreationTransition.shared.cancel(sessionID: id) }
                                    },
                                    onContentHeightChange: updateHeight,
                                    onSubmit: { _ in })
                            }
                            .padding(.horizontal, 10)
                        }
                    }
                    .frame(minWidth: 0, maxWidth: .infinity, minHeight: 0, maxHeight: .infinity, alignment: .top)
                    .modifier(ConversationColumnSurface(.transcript))
                } detail: { EmptyView() } header: {
                    SessionConversationHeaderSurface(session: createdSession, backendClient: backend,
                        repositoryStatus: nil, showsHistoricalThread: false, hasPendingScheduledWake: false,
                        initialTitle: draftState.submission?.initialTitle)
                        .disabled(true)
                }
                .padding(.horizontal, MainWindowPageLayoutMetrics.outerPadding)
                .padding(.top, 2)
                .modifier(ConversationSkinHost())
            } else {
                Group {
                    if editingProject {
                        ProjectCreateView(isFirstRun: true, dismissOnCreated: false,
                            initialHost: directory.creationHost(draftState.hostID),
                            onCancel: { editingProject = false }, onCreated: { created in
                                draftState.selectProject(created.id)
                                editingProject = false
                                reconcile()
                            })
                    } else {
                        draft
                    }
                }
                .frame(maxWidth: 760)
                .padding(28)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .overlay(alignment: .topTrailing) {
            if !submissionStarted { MainWindowTaskSurfaceView().padding(.trailing, 12) }
        }
        .task(id: directory.allowsCreation(on: draftState.hostID) ? draftState.optionsRevision : nil) {
            if directory.allowsCreation(on: draftState.hostID), !draftState.awaitingProject {
                await loadProjectOptions()
            }
        }
        .onChange(of: directory.creationRoute(draftState.hostID).map(ObjectIdentifier.init)) { _, _ in
            if draftState.usesWorkspace && (draftState.projectCatalog != nil || draftState.optionsError != nil) {
                draftState.reloadOptions()
            }
        }
        .onChange(of: directory.roleRevision(on: draftState.hostID)) { _, _ in
            if draftState.usesWorkspace && draftState.projectCatalog != nil { draftState.reloadOptions() }
        }
        .onAppear { draftState.isPresented = true; completeVisibleCreation() }
        .onDisappear {
            ComposerCreationTransition.shared.cancel(sessionID: requestID)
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
        .onChange(of: client.roles) { _, _ in
            if !draftState.usesWorkspace && draftState.localOptionsReady { draftState.reloadOptions() }
        }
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
        return ConversationCreationTitle(projectTitle: taskMode ? (selected?.projectTitle ?? ClientProjectTitle(L10n("选择项目"))) : nil,
                                         chatTitle: L10n("这次想聊什么？")) { size in
            if let selected {
                CreationProjectLogo(project: selected, size: size, local: localIconSource(selected),
                                    remote: directory.target(selected.id))
            }
        }
    }

    private var draft: some View {
        ConversationCreationSurface {
            creationTitle.background(ComposerTransitionAnchor(sessionID: nil, decoration: .title))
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
                    .background(ComposerTransitionAnchor(sessionID: nil, decoration: .editor))
            }
            .composerAttachmentDrop(addAttachments)
            .disabled(busy)
            .background(ComposerTransitionAnchor(sessionID: nil, requestID: requestID))
        } destination: {
            creationDestination
                .background(ComposerTransitionAnchor(sessionID: nil, decoration: .footer))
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

    private func botChoices(_ hosts: [CreationHostOption]) -> [CreationBotOption] {
        var result: [CreationBotOption] = []
        let active = draftState.hostID
        for host in hosts where parentWorkerSessionID == nil || active == host.id {
            if active == host.id && !draftState.awaitingProject {
                let scope = directory.creationRoute(active)?.workspaceScope
                for role in roles {
                    let remote = scope.flatMap { directory.role(BotChatKey(roleID: role.roleId, workspace: $0)) }
                    result.append(.init(host: host, roleID: role.roleId, name: role.name,
                                        avatar: remote?.avatarReference ?? role.avatarPath))
                }
            } else if host.id == DesktopProjectDirectory.localID {
                for role in client.roles where role.status == "available" {
                    result.append(.init(host: host, roleID: role.roleId, name: role.name, avatar: role.avatarPath))
                }
            } else if let scope = directory.creationRoute(host.id)?.workspaceScope {
                for role in directory.roles(on: scope) where role.status == "available" {
                    result.append(.init(host: host, roleID: role.id, name: role.name, avatar: role.avatarReference))
                }
            }
        }
        return result
    }

    private var creationDestination: some View {
        let hosts = directory.creationHosts
        let choices = botChoices(hosts)
        let selected = choices.first { $0.host.id == draftState.hostID && $0.roleID == roleID }
        let changeHost: ((String) -> Void)?
        if parentWorkerSessionID == nil { changeHost = { draftState.selectHost($0) } } else { changeHost = nil }
        return ConversationCreationDestination(roles: choices, id: \CreationBotOption.id, name: \CreationBotOption.name, selected: selected?.id,
            hosts: hosts, hostID: draftState.hostID, selectHost: changeHost,
            hostForRole: { $0.host }, roleIssue: { $0.issue }, select: { option in
                guard directory.allowsCreation(on: option.host.id) else { return }
                draftState.selectRole(option.roleID, on: option.host.id)
            }) { option, size in
                RoleAvatarPicture(roleID: option.roleID, path: option.avatar, animates: false)
                    .frame(width: size, height: size).clipShape(Circle())
            } project: {
                DesktopProjectPicker(draft: draftState, projectTitle: project?.projectTitle)
                    .disabled(parentWorkerSessionID != nil)
            }
            .id(draftState.optionsRevision)
            .disabled(submissionStarted || busy || attachmentImport.busy)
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
            if draftState.initializedScene != draftState.creationScene {
                await backend.loadSettings()
                guard !Task.isCancelled, !draftState.usesWorkspace else { return }
            }
            let defaults = backend.settingsController.settings?.newSessionDefaults
            if !draftState.permissionInitialized || draftState.initializedScene != draftState.creationScene {
                draftState.permission = defaults?.permissionOverrides?[draftState.creationScene.rawValue] ?? .init(sandbox: defaults?.sandbox ?? "workspace-write",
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
            await draftState.loadLocalOptions()
            guard !Task.isCancelled else { return }
        }
        if !Task.isCancelled { reconcile() }
    }

    private func submit() {
        let service = UnifiedCreationService(backend: backend)
        guard !busy, !attachmentImport.busy, validation == nil, let roleID,
              (catalog?.creationTransport?.workspaceScope?.key ?? DesktopProjectDirectory.localID) == draftState.hostID,
              !prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || composerDraft.hasAttachments else { return }
        if !composerDraft.files.isEmpty && prompt.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("/") {
            error = L10n("请单独发送斜杠命令。")
            return
        }
        guard !draftState.discardPending, draftState.submission == nil, draftState.stage != .completed else { return }
        if !reduceMotion { ComposerCreationTransition.shared.begin(sessionID: requestID) }
        draftState.start(UnifiedCreationSubmission(requestID: requestID,
            text: prompt, images: draftState.localDraftImages, projectID: projectID, parentWorkerSessionID: parentWorkerSessionID,
            roleID: roleID, providerID: providerID, modelID: modelID,
            permission: selectedProvider?.supports("configuration.permissions.update") == true ? draftState.permission : nil,
            serviceTier: draftState.serviceTier,
            supportsServiceTier: selectedProvider?.supports("configuration.serviceTier.switch") == true,
            reasoningLevel: draftState.reasoningLevel, files: composerDraft.files,
            targetScope: catalog?.creationTransport?.workspaceScope), service: service)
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
