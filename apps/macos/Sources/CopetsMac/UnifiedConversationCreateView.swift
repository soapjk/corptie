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
    @Published var serviceTier = "default"
    var permissionInitialized = false
    var configurationApplied = false
    var permissionsApplied = false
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
    func selectProject(_ id: String?) {
        guard !submissionStarted else { return }
        if projectID != id { parentTaskID = nil }
        projectID = id
    }
    func prepare(_ context: UnifiedCreationContext, parentTaskID: String? = nil) {
        guard prompt.isEmpty, imageURLs.isEmpty, !submissionStarted, !editingProject else { return }
        self.context = context; self.parentTaskID = parentTaskID
        projectID = context.projectID; roleID = context.roleID
        providerID = context.providerID ?? ""; modelID = context.modelID ?? ""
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
                VStack(spacing: 0) {
                    HStack { Button { editingProject = false } label: { Label(L10n("返回"), systemImage: "chevron.left") }; Spacer() }.padding()
                    ProjectCreateView(isFirstRun: true, dismissOnCreated: false, onCancel: { editingProject = false }, onCreated: { created in
                        draftState.selectProject(created.id); editingProject = false; reconcile()
                    })
                }
            } else {
                draft
            }
        }
        .frame(maxWidth: submissionStarted ? .infinity : 760)
        .padding(submissionStarted ? 0 : 28)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .center)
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
        .onChange(of: providerID) { _, _ in if !submissionStarted { draftState.serviceTier = "default" } }
        .onChange(of: modelID) { _, _ in if !submissionStarted { draftState.serviceTier = "default" } }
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
        VStack(spacing: 28) {
            Text(L10n("今天想做什么？"))
                .font(.system(size: 26, weight: .semibold))
                .background(ComposerTransitionAnchor(sessionID: nil, decoration: "title"))
            VStack(spacing: 0) {
                ConversationComposerChrome(verticalPadding: 10, contentSpacing: 8, headerAtBottom: true) {
                    creationToolbar
                } content: {
                    VStack(alignment: .leading, spacing: 8) {
                        ComposerInputTextView(controller: draftState.editor,
                            placeholder: L10n("你想做什么？"),
                            font: WorkbenchTypography.nativeFont(for: .composerInput),
                            onSendableTextChange: { hasSendableText = $0 },
                            onPasteImages: { board in
                                guard !submissionStarted, let snapshot = ComposerImagePasteboard.capture(board) else { return false }
                                addLocalImages(snapshot)
                                return true
                            },
                            onSubmit: { _ in submit() })
                            .frame(height: 112)
                            .accessibilityLabel(L10n("你想做什么？"))
                        if !draftState.localDraftImages.isEmpty {
                            ComposerAttachmentsSurface(images: draftState.localDraftImages) { image in
                                draftState.localDraftImages.removeAll { $0.id == image.id }
                                imageURLs.removeAll { $0 == image.local?.fileURL }
                                draftState.editor.draft.images = draftState.localDraftImages
                                Task { try? await ComposerDraftImageStore.shared.remove(image) }
                            }.disabled(submissionStarted)
                        }
                    }.padding(.horizontal, 10)
                }
                .background(ComposerTransitionAnchor(sessionID: nil))

                creationDestination
                    .padding(.horizontal, 16).padding(.vertical, 10)
                    .background(ComposerTransitionAnchor(sessionID: nil, decoration: "footer"))
            }
            .background(Color.primary.opacity(0.035), in: RoundedRectangle(cornerRadius: 20))
            if let error {
                Text(error).font(.callout).foregroundStyle(.red).textSelection(.enabled)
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
            }.buttonStyle(.plain).help(L10n("添加图片")).disabled(submissionStarted)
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
            Menu {
                ForEach(providers) { provider in
                    Button(provider.displayName) { providerID = provider.id; modelID = "" }
                }
                Divider()
                Button(L10n("默认模型")) { modelID = "" }
                ForEach(catalog.models(for: providerID)) { model in
                    Button(model.name) { modelID = model.id }
                }
                if let fastTier {
                    Divider()
                    Toggle("Fast", isOn: Binding(get: { ComposerServiceTier.isFast(draftState.serviceTier) },
                        set: { draftState.serviceTier = $0 ? fastTier : "default" }))
                }
                Button(L10n("加载模型列表")) { Task { await backend.loadModels(for: providerID) } }
            } label: {
                HStack(spacing: 4) {
                    if let icon = ProviderBrandIcon.menuImage(for: providerID, providers: providers) {
                        Image(nsImage: icon).resizable().interpolation(.high).scaledToFit()
                            .frame(width: 14, height: 14).accessibilityHidden(true)
                    } else {
                        Image(systemName: "cpu").frame(width: 14, height: 14).accessibilityHidden(true)
                    }
                    if ComposerServiceTier.isFast(draftState.serviceTier) {
                        Image(systemName: "bolt.fill").accessibilityLabel("Fast")
                    }
                    Text(ComposerModelLabel.compact(modelID.isEmpty ? (selectedProvider?.displayName ?? L10n("执行引擎")) : modelID))
                        .lineLimit(1).truncationMode(.middle)
                        .frame(maxWidth: 176)
                        .fixedSize(horizontal: true, vertical: true)
                    Image(systemName: "chevron.down").font(.system(size: 9, weight: .semibold))
                }
            }.menuStyle(.borderlessButton).menuIndicator(.hidden)
                .fixedSize().disabled(submissionStarted)
                .help(modelID.isEmpty ? (selectedProvider?.displayName ?? L10n("执行引擎")) : modelID)
                .accessibilityIdentifier("creation-provider-model-menu")
            ComposerSendControl(disabled: busy || draftState.importingLocalImages || validation != nil || (!hasSendableText && imageURLs.isEmpty),
                                busy: busy, action: submit)
                .keyboardShortcut(.return, modifiers: .command)
        }
        .font(WorkbenchTypography.font(for: .composerInput))
        .accessibilityIdentifier("creation-composer-toolbar")
    }

    private var creationDestination: some View {
        HStack(spacing: 18) {
            Menu {
                Button(L10n("聊天")) { draftState.selectProject(nil) }
                Divider()
                ForEach(client.projects) { value in
                    Button(value.name) { draftState.selectProject(value.id) }
                }
                Divider()
                Button(L10n("新建项目")) { editingProject = true }
            } label: {
                Label(project?.name ?? L10n("选择项目"), systemImage: "folder")
                    .lineLimit(1)
            }
            .menuIndicator(.hidden)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: 220, alignment: .leading)
            .fixedSize(horizontal: true, vertical: true)
            .help(L10n("选择项目"))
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
            .buttonStyle(.plain)
            .frame(maxWidth: 180, alignment: .leading)
            .fixedSize(horizontal: true, vertical: true)
            .accessibilityLabel(L10n("角色"))
            .popover(isPresented: $choosingRole) {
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
                            }.buttonStyle(.plain)
                        }
                    }
                }
                .frame(width: 240, height: min(320, CGFloat(roles.count) * 44))
                .padding(8)
            }
            Spacer(minLength: 0)
        }
        .menuStyle(.borderlessButton)
        .font(.system(size: 12)).foregroundStyle(.secondary)
        .disabled(submissionStarted)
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
            supportsServiceTier: selectedProvider?.supports("configuration.serviceTier.switch") == true), service: service)
    }

    private func completeVisibleCreation() {
        guard let session = draftState.claimVisibleCompletion() else { return }
        onSent(session, draftState.followupEditor.draft.text)
    }
}
