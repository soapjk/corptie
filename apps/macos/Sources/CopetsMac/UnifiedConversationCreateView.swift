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
    @Published var remote: RemoteConversation?
    @Published var remoteOptions: RemoteDiscussionOptions?
    @Published var remoteAgent = ""
    @Published var remoteProvider = ""
    @Published var remoteSessionID: String?

    func selectRemote(_ target: RemoteProjectTarget) {
        guard !submissionStarted, !busy else { return }
        selectProject(nil)
        parentTaskID = nil
        remote = RemoteConversation(target)
    }

    func selectProject(_ id: String?) {
        guard !submissionStarted, !busy else { return }
        if remote != nil {
            remote = nil
            remoteOptions = nil
            remoteSessionID = nil
            remoteAgent = ""
            remoteProvider = ""
            error = nil
        }
        if projectID != id { parentTaskID = nil }
        projectID = id
    }
    func prepare(_ context: UnifiedCreationContext, parentTaskID: String? = nil) {
        if remoteSessionID != nil && !busy && prompt.isEmpty && imageURLs.isEmpty && !editingProject {
            selectProject(nil)
        }
        guard remote == nil, prompt.isEmpty, imageURLs.isEmpty, !submissionStarted, !editingProject else { return }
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
    @ObservedObject private var catalog = BackendClient.shared.modelCatalog
    @ObservedObject private var draftState: UnifiedCreationDraft
    var onSent: (TaskSession, String) -> Void
    @State private var hasSendableText = false
    @State private var choosingProject = false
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

    private var project: Project? { client.projects.first { $0.id == projectID } }
    private var roles: [Role] {
        // Roles are global resources; Project selection must not narrow this menu.
        client.roles.filter { $0.status == "available" }
    }
    private var providers: [AgentProviderDescriptor] {
        catalog.agentProviders.filter { $0.supports("session.create") && $0.isExecutionEnabled }
    }
    private var selectedProvider: AgentProviderDescriptor? { providers.first { $0.id == providerID } }
    private var fastTier: String? {
        guard selectedProvider?.supports("configuration.serviceTier.switch") == true else { return nil }
        let id = modelID.isEmpty ? catalog.defaultModel(for: providerID) : modelID
        return ComposerServiceTier.fastID(catalog.models(for: providerID).first { $0.id == id }?.serviceTiers)
    }
    private var validation: String? {
        if draftState.remote != nil {
            guard draftState.remoteOptions != nil else { return L10n("正在读取远端配置…") }
            if draftState.remoteAgent.isEmpty || draftState.remoteProvider.isEmpty {
                return L10n("远端项目需要可用的 Agent 和 Provider")
            }
            return nil
        }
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
                }, onRemoteCreated: { target in
                    draftState.selectRemote(target)
                    editingProject = false
                })
            } else {
                draft
            }
        }
        .frame(maxWidth: submissionStarted ? .infinity : 760)
        .padding(submissionStarted ? 0 : 28)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .center)
        .task(id: draftState.remote.map { ObjectIdentifier($0) }) {
            if let remote = draftState.remote, draftState.remoteOptions == nil { await loadRemoteOptions(remote) }
        }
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
            if !submissionStarted, providerID.isEmpty, context.providerID == nil, let defaults = backend.settingsController.settings?.newSessionDefaults?.taskCreation {
                providerID = defaults.providerId ?? ""; modelID = defaults.model ?? ""
            }
            reconcile()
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
            if let remote = draftState.remote, let id = draftState.remoteSessionID {
                RemoteSessionTimeline(target: remote.target, sessionID: id).font(.body)
            } else {
                Text(L10n("今天想做什么？"))
                .background(ComposerTransitionAnchor(sessionID: nil, decoration: "title"))
            }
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
                if choosingProject {
                    DesktopProjectChoices(draft: draftState, close: { choosingProject = false })
                        .disabled(submissionStarted || busy)
                }
                creationDestination
                    .background(ComposerTransitionAnchor(sessionID: nil, decoration: "footer"))
        } notice: {
            if let error {
                Text(error).font(.callout).foregroundStyle(.red).textSelection(.enabled)
                if let remote = draftState.remote, draftState.remoteOptions == nil {
                    Button(L10n("重试")) { Task { await loadRemoteOptions(remote) } }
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
            if draftState.remote != nil {
                Spacer()
                if let options = draftState.remoteOptions {
                    CorptiePicker(L10n("执行引擎"), selection: $draftState.remoteProvider) {
                        ForEach(options.providers.filter(\.available)) { Text($0.name).tag($0.id) }
                    }.fixedSize().disabled(draftState.remoteSessionID != nil)
                }
            } else {
                DraftComposerUsageSurface(provider: providerID,
                    model: modelID.isEmpty ? catalog.defaultModel(for: providerID) : modelID,
                    supported: selectedProvider?.supports("usage.account.read"), baseURL: backend.baseURL)
                    .id("\(providerID):\(modelID.isEmpty ? catalog.defaultModel(for: providerID) ?? "" : modelID)")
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
                    ComposerProviderModelPicker(context: .draft(provider: providerID, reasoning: $draftState.reasoningLevel, select: { provider, model in
                        providerID = provider
                        modelID = model
                    }), activeModels: catalog.models(for: providerID), activeModelID: modelID,
                        catalog: catalog, backend: backend, canAct: { !submissionStarted }) {
                        if let fastTier {
                            Divider()
                            Toggle("Fast", isOn: Binding(get: { ComposerServiceTier.isFast(draftState.serviceTier) },
                                set: { draftState.serviceTier = $0 ? fastTier : "default" }))
                        }
                    }
                }
                .disabled(submissionStarted)
                .help(L10n("Choose provider and model"))
                .accessibilityLabel(L10nFormat("%@: %@", L10n("Choose provider and model"), modelLabel))
                .accessibilityIdentifier("creation-provider-model-menu")
            }
            ComposerSendControl(disabled: busy || draftState.importingLocalImages || validation != nil || (!hasSendableText && imageURLs.isEmpty),
                                busy: busy, action: submit)
                .keyboardShortcut(.return, modifiers: .command)
        }
        .font(WorkbenchTypography.font(for: .composerInput))
        .accessibilityIdentifier("creation-composer-toolbar")
    }

    private var creationDestination: some View {
        HStack(spacing: 18) {
            Button { choosingProject.toggle() } label: {
                Label(draftState.remote.map { $0.target.host.label + " / " + $0.target.name } ?? project?.name ?? L10n("选择项目"), systemImage: "folder")
                    .lineLimit(1)
            }
            .buttonStyle(.corptieAttribute)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: 220, alignment: .leading)
            .fixedSize(horizontal: true, vertical: true)
            .help(L10n("选择项目"))
            if draftState.remote != nil {
                if let options = draftState.remoteOptions {
                    CorptiePicker(L10n("角色"), selection: $draftState.remoteAgent) {
                        ForEach(options.agents) { Text($0.name).tag($0.id) }
                    }.fixedSize().disabled(draftState.remoteSessionID != nil)
                }
            } else {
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

    @MainActor private func loadRemoteOptions(_ remote: RemoteConversation) async {
        error = nil
        do {
            let options = try await remote.options()
            guard !Task.isCancelled, draftState.remote === remote else { return }
            draftState.remoteAgent = options.agents.first?.id ?? ""
            draftState.remoteProvider = options.preferredProvider ?? ""
            draftState.remoteOptions = options
        } catch {
            if !Task.isCancelled && draftState.remote === remote { self.error = error.localizedDescription }
        }
    }

    private func submitRemote(_ remote: RemoteConversation) {
        guard !busy, !draftState.importingLocalImages, validation == nil,
              let input = draftState.editor.submission(allowingImageOnly: !imageURLs.isEmpty) else { return }
        busy = true
        error = nil
        Task { @MainActor in
            defer { busy = false }
            do {
                draftState.remoteSessionID = try await remote.send(text: input.text, urls: imageURLs,
                    agent: draftState.remoteAgent, provider: draftState.remoteProvider)
                _ = draftState.editor.clear(ifUnchangedSince: input)
                let images = draftState.localDraftImages
                draftState.localDraftImages = []
                imageURLs = []
                draftState.editor.draft.images = []
                for image in images { try? await ComposerDraftImageStore.shared.remove(image) }
            } catch {
                draftState.remoteSessionID = remote.sessionID
                self.error = error.localizedDescription
            }
        }
    }

    private func submit() {
        if let remote = draftState.remote { submitRemote(remote); return }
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
