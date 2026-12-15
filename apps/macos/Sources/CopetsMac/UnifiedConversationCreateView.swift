import AppKit
import SwiftUI
import CorptieClientCore
import CorptieConversation
import UniformTypeIdentifiers

struct UnifiedCreationContext {
    var projectID: String?
    var roleID: String?
    var providerID: String?
    var modelID: String?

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
    var parentTaskID: String?
    var taskMode: Bool { projectID != nil }
    @Published var projectID: String? = nil
    @Published var roleID: String? = nil
    @Published var providerID: String = ""
    @Published var modelID: String = ""
    @Published var permission = ComposerPermissionChoice(sandbox: "workspace-write", approval: "on-request")
    @Published var reasoningLevel: String?
    @Published var serviceTier = "default"
    var permissionInitialized = false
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
    @Published var editingProject = false
    @Published var choosingImages = false
    @Published var importingLocalImages = false
    @Published var imageURLs: [URL] = []
    @Published var localDraftImages: [ComposerDraftImage] = []
    @Published var importedImages: [ChatImageReference] = []
    @Published var createdSession: TaskSession? = nil
    @Published var submissionStarted = false
    @Published var requestID = UUID().uuidString.lowercased()
    @Published var messageID = "message:\(UUID().uuidString.lowercased())"
    @Published var deliveryID = "delivery:\(UUID().uuidString.lowercased())"
    @Published var projectCatalog: ProviderCatalogStore?
    @Published var catalogProjectID: String?

    func selectProject(_ id: String?) {
        guard !submissionStarted, !busy else { return }
        if projectID != id {
            projectCatalog = nil
            catalogProjectID = nil
            if ClientWorkspaceScope.isScoped(projectID) || ClientWorkspaceScope.isScoped(id) {
                roleID = nil
                providerID = ""
                modelID = ""
                reasoningLevel = nil
                serviceTier = "default"
                error = nil
            }
        }
        if projectID != id { parentTaskID = nil }
        projectID = id
    }
    func prepare(_ context: UnifiedCreationContext, parentTaskID: String? = nil) {
        guard prompt.isEmpty, imageURLs.isEmpty, !submissionStarted, !editingProject else { return }
        selectProject(context.projectID)
        self.context = context; self.parentTaskID = parentTaskID
        projectID = context.projectID; roleID = context.roleID
        providerID = context.providerID ?? ""; modelID = context.modelID ?? ""
        reasoningLevel = nil
    }
}

struct CreationComposerContent: View {
    let controller: ComposerEditorController
    let images: [ComposerDraftImage]
    let onSendableTextChange: (Bool) -> Void
    let onPasteImages: (NSPasteboard) -> Bool
    let onRemove: (ComposerDraftImage) -> Void
    let onSubmit: () -> Void

    var body: some View {
        // The preview strip includes its own insets and shares the draft's height.
        VStack(alignment: .leading, spacing: 0) {
            ComposerInputTextView(controller: controller,
                placeholder: L10n("你想做什么？"),
                font: WorkbenchTypography.nativeFont(for: .composerInput),
                onSendableTextChange: onSendableTextChange,
                onPasteImages: onPasteImages,
                onSubmit: { _ in onSubmit() })
                .frame(maxHeight: .infinity)
                .accessibilityLabel(L10n("你想做什么？"))
            if !images.isEmpty {
                ComposerAttachmentsSurface(images: images, onRemove: onRemove)
            }
        }
        .frame(height: 112)
        .padding(.horizontal, 10)
    }
}

/// A local draft until submission. Creation and delivery retain separate retry identities.
struct UnifiedConversationCreateView: View {
    @ObservedObject private var client = EntityAPIClient.shared
    @ObservedObject private var backend = BackendClient.shared
    @ObservedObject private var localCatalog = BackendClient.shared.modelCatalog
    private var catalog: ProviderCatalogStore { draftState.projectCatalog ?? localCatalog }
    private var usesWorkspace: Bool { ClientWorkspaceScope.isScoped(projectID) }
    private var directory: DesktopProjectDirectory { backend.appState.deviceProjects }
    @ObservedObject private var draftState: UnifiedCreationDraft
    var onSent: (TaskSession, String) -> Void
    @State private var hasSendableText = false
    @State private var choosingRole = false
    private var context: UnifiedCreationContext { draftState.context }
    private var parentTaskID: String? { draftState.parentTaskID }
    private var taskMode: Bool { draftState.taskMode }
    @Binding private var projectID: String?
    @Binding private var roleID: String?
    @Binding private var providerID: String
    @Binding private var modelID: String
    @Binding private var prompt: String
    @Binding private var busy: Bool
    @Binding private var error: String?
    @Binding private var editingProject: Bool
    @Binding private var choosingImages: Bool
    @Binding private var imageURLs: [URL]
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
        _choosingImages = Binding(get: { draft.choosingImages }, set: { draft.choosingImages = $0 })
        _imageURLs = Binding(get: { draft.imageURLs }, set: { draft.imageURLs = $0 })
        _importedImages = Binding(get: { draft.importedImages }, set: { draft.importedImages = $0 })
        _createdSession = Binding(get: { draft.createdSession }, set: { draft.createdSession = $0 })
        _submissionStarted = Binding(get: { draft.submissionStarted }, set: { draft.submissionStarted = $0 })
        _requestID = Binding(get: { draft.requestID }, set: { draft.requestID = $0 })
        _messageID = Binding(get: { draft.messageID }, set: { draft.messageID = $0 })
        _deliveryID = Binding(get: { draft.deliveryID }, set: { draft.deliveryID = $0 })
    }

    private var project: Project? { projectID.flatMap { backend.appState.project($0) } }
    private var roles: [Role] {
        // Roles are global resources; Project selection must not narrow this menu.
        if usesWorkspace { return draftState.projectCatalog?.roles ?? [] }
        return client.roles.filter { $0.status == "available" }
    }
    private var providers: [AgentProviderDescriptor] {
        if usesWorkspace && draftState.catalogProjectID != projectID { return [] }
        return catalog.agentProviders.filter { $0.supports("session.create") && $0.isExecutionEnabled }
    }
    private var selectedProvider: AgentProviderDescriptor? { providers.first { $0.id == providerID } }
    private var validation: String? {
        if usesWorkspace && draftState.catalogProjectID != projectID { return L10n("正在读取远端配置…") }
        if taskMode && project == nil { return L10n("请选择项目。") }
        if !roles.contains(where: { $0.roleId == roleID }) { return L10n("请选择可用 Agent。") }
        if !providers.contains(where: { $0.id == providerID }) { return L10n("请选择可用执行引擎。") }
        return nil
    }

    var body: some View {
        Group {
            if submissionStarted {
                AdaptiveConversationColumns(isVisible: .constant(false)) {
                    CreationConversationTimeline(draft: draftState, retry: submit) {
                        ConversationComposerChrome(verticalPadding: 10, contentSpacing: 8, headerAtBottom: true) {
                            creationToolbar.disabled(true)
                        } content: {
                            ComposerInputTextView(controller: draftState.followupEditor,
                                placeholder: L10n("输入一些文字"),
                                font: WorkbenchTypography.nativeFont(for: .composerInput),
                                onSubmit: { _ in })
                                .frame(height: 60).padding(.horizontal, 10)
                        }
                    }
                    .modifier(ConversationColumnSurface(.transcript))
                } detail: { EmptyView() } header: {
                    SessionConversationHeaderSurface(session: createdSession, backendClient: backend,
                        repositoryStatus: nil, showsHistoricalThread: false, hasPendingScheduledWake: false,
                        providers: catalog.agentProviders, creation: draftState.submission)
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
        .frame(maxWidth: submissionStarted ? .infinity : 760)
        .padding(submissionStarted ? 0 : 28)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .center)
        .task(id: projectID) { await loadProjectOptions() }
        .onAppear { draftState.isPresented = true; completeVisibleCreation() }
        .onDisappear {
            draftState.isPresented = false
            draftState.followupEditor.suspendPresentation()
        }
        .onChange(of: draftState.stage) { _, stage in
            if stage == .completed { completeVisibleCreation() }
        }
        .task {
            if !draftState.permissionInitialized {
                let defaults = backend.settingsController.settings?.newSessionDefaults
                draftState.permission = .init(sandbox: defaults?.sandbox ?? "workspace-write",
                                               approval: defaults?.approvalPolicy ?? "on-request")
                draftState.permissionInitialized = true
            }
            if !usesWorkspace, !submissionStarted, providerID.isEmpty, context.providerID == nil, let defaults = backend.settingsController.settings?.newSessionDefaults?.taskCreation {
                providerID = defaults.providerId ?? ""; modelID = defaults.model ?? ""
            }
            reconcile()
            guard !usesWorkspace else { return }
            if client.roles.isEmpty { await client.refreshRoles() }
            if client.projects.isEmpty { await client.refreshProjects() }
            if catalog.agentProviders.isEmpty { await backend.loadProviders() }
            reconcile()
        }
        .onChange(of: providerID) { _, _ in if !submissionStarted { draftState.serviceTier = "default"; draftState.reasoningLevel = nil } }
        .onChange(of: modelID) { _, _ in if !submissionStarted { draftState.serviceTier = "default"; draftState.reasoningLevel = nil } }
        .onChange(of: projectID) { _, _ in reconcile() }
        .onChange(of: client.roles) { _, _ in reconcile() }
        .onChange(of: client.projects) { _, _ in reconcile() }
        .onChange(of: catalog.agentProviders) { _, _ in reconcile() }
        .fileImporter(isPresented: $choosingImages, allowedContentTypes: [.image], allowsMultipleSelection: true) { result in
            if case .success(let urls) = result {
                addLocalImages(.init(items: urls.prefix(9).map { [.file($0)] }))
            }
        }
    }

    private var draft: some View {
        ConversationCreationSurface {
            Text(L10n("今天想做什么？"))
                .background(ComposerTransitionAnchor(sessionID: nil, decoration: "title"))
        } composer: {
                ConversationComposerChrome(verticalPadding: 10, contentSpacing: 8, headerAtBottom: true) {
                    creationToolbar
                } content: {
                    CreationComposerContent(controller: draftState.editor, images: draftState.localDraftImages,
                        onSendableTextChange: { hasSendableText = $0 },
                        onPasteImages: { board in
                            guard !submissionStarted, let snapshot = ComposerImagePasteboard.capture(board) else { return false }
                            addLocalImages(snapshot)
                            return true
                        },
                        onRemove: { image in
                            guard !submissionStarted else { return }
                            draftState.localDraftImages.removeAll { $0.id == image.id }
                            imageURLs.removeAll { $0 == image.local?.fileURL }
                            draftState.editor.draft.images = draftState.localDraftImages
                            Task { try? await ComposerDraftImageStore.shared.remove(image) }
                        },
                        onSubmit: submit)
                }
                .disabled(busy)
                .background(ComposerTransitionAnchor(sessionID: nil))

        } destination: {
                creationDestination
                    .background(ComposerTransitionAnchor(sessionID: nil, decoration: "footer"))
        } notice: {
            if let error {
                Text(error).font(.callout).foregroundStyle(.red).textSelection(.enabled)
                if usesWorkspace && draftState.catalogProjectID != projectID {
                    Button(L10n("重试")) { Task { await loadProjectOptions() } }
                        .buttonStyle(.corptieAction)
                }
            } else if let validation {
                Text(validation).font(.caption).foregroundStyle(.secondary)
            }
        }
        .onAppear {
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
        .onDisappear { draftState.editor.suspendPresentation() }
    }

    private var creationToolbar: some View {
        HStack(spacing: 8) {
            Button { choosingImages = true } label: {
                Image(systemName: "plus").font(.system(size: 16))
                    .frame(width: 28, height: 28).contentShape(Rectangle())
            }.buttonStyle(.corptieInline).help(L10n("添加图片")).disabled(submissionStarted)
            if !usesWorkspace {
                DraftComposerUsageSurface(provider: providerID,
                    model: modelID.isEmpty ? catalog.defaultModel(for: providerID) : modelID,
                    supported: selectedProvider?.supports("usage.account.read"), baseURL: backend.baseURL)
                    .id("\(providerID):\(modelID.isEmpty ? catalog.defaultModel(for: providerID) ?? "" : modelID)")
            }
            Spacer(minLength: 0)
            if selectedProvider?.supports("configuration.permissions.update") == true {
                ComposerPermissionMenu(selection: draftState.permission, disabled: submissionStarted) {
                    draftState.permission = $0
                }
            }
            let modelLabel = catalog.models(for: providerID).first { $0.id == modelID }?.name
                ?? (modelID.isEmpty ? L10n("默认模型") : modelID)
            ComposerModelPickerButton(currentProvider: providerID, providers: providers, currentModelLabel: modelLabel,
                reasoning: draftState.reasoningLevel.map(ComposerModelLabel.reasoningShort) ?? "",
                serviceTier: draftState.serviceTier, maxWidth: 194) {
                ComposerProviderModelPicker(context: .draft(provider: providerID, reasoning: $draftState.reasoningLevel,
                    serviceTier: $draftState.serviceTier, select: { provider, model in
                        providerID = provider
                        modelID = model
                    }), activeModels: catalog.models(for: providerID), activeModelID: modelID,
                    catalog: catalog, backend: backend, canAct: { !submissionStarted })
            }
            .disabled(submissionStarted || providers.isEmpty)
            .help(L10n("Choose provider and model"))
            .accessibilityLabel(L10nFormat("%@: %@", L10n("Choose provider and model"), modelLabel))
            .accessibilityIdentifier("creation-provider-model-menu")
            .accessibilityValue(ComposerServiceTier.isFast(draftState.serviceTier) ? "Fast" : "")
            ComposerSendControl(disabled: busy || draftState.importingLocalImages || validation != nil || (!hasSendableText && imageURLs.isEmpty),
                                busy: busy, action: submit)
                .keyboardShortcut(.return, modifiers: .command)
        }
        .font(WorkbenchTypography.font(for: .composerInput))
        .accessibilityIdentifier("creation-composer-toolbar")
    }

    private var creationDestination: some View {
        HStack(spacing: 18) {
            DesktopProjectPicker(draft: draftState, projectName: project?.displayName)
            Button { choosingRole = true } label: {
                HStack(spacing: 6) {
                    if let role = roles.first(where: { $0.roleId == roleID }) {
                        RoleCardAvatar(role: role, size: 20)
                        Text(role.name).lineLimit(1).truncationMode(.tail)
                    } else {
                        Image(systemName: "person.crop.circle")
                        Text(L10n("角色"))
                    }
                }.contentShape(Rectangle())
            }
            .buttonStyle(.corptieAttribute)
            .frame(maxWidth: 180, alignment: .leading)
            .fixedSize(horizontal: true, vertical: true)
            .accessibilityLabel(L10n("角色"))
            .conversationCard(isPresented: $choosingRole) {
                ScrollView {
                    VStack(alignment: .leading, spacing: 4) {
                        ForEach(roles) { role in
                            Button {
                                roleID = role.roleId
                                choosingRole = false
                            } label: {
                                HStack(spacing: 8) {
                                    RoleCardAvatar(role: role, size: 24)
                                    Text(role.name).lineLimit(1)
                                    Spacer(minLength: 12)
                                    if role.roleId == roleID { Image(systemName: "checkmark") }
                                }
                                .padding(8).contentShape(Rectangle())
                            }.buttonStyle(.corptieInline)
                        }
                    }
                }
                .frame(width: 240, height: min(320, CGFloat(roles.count) * 44))
                .padding(8)
            }
            Spacer(minLength: 0)
        }
        .font(.system(size: 12)).foregroundStyle(.secondary)
        .disabled(submissionStarted || busy)
        .accessibilityIdentifier("creation-destination")
    }

    private func reconcile() {
        guard !submissionStarted else { return }
        if !roles.isEmpty, !roles.contains(where: { $0.roleId == roleID }) { roleID = roles.first?.roleId }
        if !providers.isEmpty, !providers.contains(where: { $0.id == providerID }) {
            providerID = providers.first(where: { $0.id == catalog.defaultSessionProviderId })?.id ?? providers.first?.id ?? ""
            modelID = ""
        }
    }

    private func addLocalImages(_ snapshot: ComposerImagePasteboard.Snapshot) {
        guard !submissionStarted, !draftState.importingLocalImages else { return }
        draftState.importingLocalImages = true
        Task {
            defer { draftState.importingLocalImages = false }
            let batch = await ComposerImagePreparation.shared.prepare(snapshot, capacity: max(0, 8 - imageURLs.count))
            defer { batch.cleanup() }
            for prepared in batch.images {
                do {
                    let image = try await ComposerDraftImageStore.shared.importImage(at: prepared.url)
                    draftState.localDraftImages.append(image)
                    imageURLs.append(image.local!.fileURL)
                    draftState.editor.draft.images = draftState.localDraftImages
                } catch { draftState.error = error.localizedDescription }
            }
            if batch.failed > 0 { draftState.error = ComposerImagePasteboard.PasteError.partial(batch.failed).message }
        }
    }

    @MainActor private func loadProjectOptions() async {
        guard !submissionStarted, let id = projectID, usesWorkspace, draftState.catalogProjectID != id else { return }
        error = nil
        do {
            guard let target = directory.target(id) else { throw ClientConnectionError.invalidCredential }
            let result = ProviderCatalogStore(baseURL: backend.baseURL, publishError: { _ in })
            try await result.loadWorkspace(target)
            guard projectID == id, !Task.isCancelled else { return }
            draftState.projectCatalog = result
            draftState.catalogProjectID = id
            reconcile()
        } catch {
            if projectID == id && !Task.isCancelled { self.error = error.localizedDescription }
        }
    }

    private func submit() {
        let service = UnifiedCreationService(backend: backend)
        if let submission = draftState.submission {
            draftState.start(submission, service: service)
            return
        }
        guard !busy, !draftState.importingLocalImages, validation == nil, let roleID,
              !prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !imageURLs.isEmpty else { return }
        draftState.start(UnifiedCreationSubmission(requestID: requestID, messageID: messageID, deliveryID: deliveryID,
            text: prompt, imageURLs: imageURLs, projectID: projectID, parentTaskID: parentTaskID,
            roleID: roleID, providerID: providerID, modelID: modelID,
            permission: draftState.permission, serviceTier: draftState.serviceTier,
            supportsPermissions: selectedProvider?.supports("configuration.permissions.update") == true,
            supportsServiceTier: selectedProvider?.supports("configuration.serviceTier.switch") == true,
            reasoningLevel: draftState.reasoningLevel), service: service)
    }

    private func completeVisibleCreation() {
        guard let session = draftState.claimVisibleCompletion() else { return }
        onSent(session, draftState.followupEditor.draft.text)
    }
}
