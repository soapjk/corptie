import SwiftUI
import UniformTypeIdentifiers
import CorptieClientCore
import CorptieConversation

struct PadTaskCreationRoute: Identifiable {
    let id = UUID()
    let projectName: String
    let state: PadTaskCreationState
}
private struct PadTaskStartupRecoveryRoute: Identifiable { let id: String }

struct PadTaskCreationSheet: View {
    let route: PadTaskCreationRoute
    let connection: PadConnection
    let workspace: PadWorkspace
    @Bindable var state: PadTaskCreationState
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase
    @State private var startupRecoveryTarget: PadTaskStartupRecoveryRoute?

    private var isPhone: Bool { UIDevice.current.userInterfaceIdiom == .phone }
    private var canCreate: Bool { state.canSubmit && state.matches(connection) }
    private var provider: Binding<String> {
        Binding(get: { state.draft.providerID }, set: { state.selectProvider($0) })
    }

    var body: some View {
        NavigationStack {
            Form {
                Section(isPhone ? "会话名称" : route.projectName) {
                    TextField("会话名称", text: $state.draft.title)
                        .accessibilityIdentifier("task-create-title")
                    Text(EntityTitlePolicy.guidance)
                        .font(.caption).foregroundStyle(.secondary)
                }
                .disabled(state.pending != nil || state.submitting || !state.matches(connection))

                if isPhone {
                    Section("归属") {
                        LabeledContent("主机", value: connection.connectedCloudMacName ?? connection.address)
                        LabeledContent("项目", value: route.projectName)
                    }
                }
                if let options = state.options {
                    if options.taskHierarchyCapabilities?.supportsChildCreation == true {
                        Section("父会话") {
                            Picker("父会话",selection:Binding(get:{state.draft.parentTaskId},set:{id in
                                if let id {
                                    guard let parent=workspace.tasks.first(where:{$0.id == id}),
                                          parent.hierarchy?.canCreateChild == true else { return }
                                    state.selectParent(parent)
                                } else { state.selectParent(nil) }
                            })) {
                                Text("独立会话").tag(String?.none)
                                ForEach(workspace.tasks.filter{$0.projectId == state.projectID && $0.hierarchy?.canCreateChild == true}) {
                                    Text($0.title).tag(Optional($0.id))
                                }
                            }.corptiePickerStyle().disabled(state.pending != nil || state.submitting)
                        }
                    }
                    Section("执行配置") {
                        Picker("角色", selection: $state.draft.roleID) {
                            ForEach(options.roles) { Text($0.name).tag($0.id) }
                        }
                        .corptiePickerStyle()
                        Picker(isPhone ? "执行引擎" : "Provider", selection: provider) {
                            ForEach(options.providers) { item in
                                Text(item.available ? item.name : "\(item.name)（不可用）")
                                    .tag(item.id).disabled(!item.available)
                            }
                            if !state.draft.providerID.isEmpty, !options.providers.contains(where: { $0.id == state.draft.providerID }) {
                                Text("\(state.draft.providerID)（不可用）").tag(state.draft.providerID)
                            }
                        }
                        .corptiePickerStyle()
                        Picker("优先级", selection: $state.draft.priority) {
                            ForEach(options.priorities, id: \.self) { Text($0).tag($0) }
                        }
                        .corptiePickerStyle()
                        Picker("模型", selection: $state.draft.model) {
                            Text("使用默认模型").tag("")
                            ForEach(options.models) { Text($0.name).tag($0.id) }
                        }
                        .corptiePickerStyle()
                        if let model = options.models.first(where: { $0.id == state.draft.model }), !model.reasoningLevels.isEmpty {
                            Picker("推理强度", selection: $state.draft.reasoning) {
                                Text("使用默认设置").tag("")
                                ForEach(model.reasoningLevels, id: \.self) { Text($0).tag($0) }
                            }
                            .corptiePickerStyle()
                        }
                    }
                    .disabled(state.pending != nil || state.submitting || !state.matches(connection))
                }
                Section {
                    if !state.matches(connection) {
                        Text("后端或设备身份已改变。此表单保留在原连接下，请关闭后重新打开。")
                    }
                    if state.loading || state.submitting || state.checking { ProgressView() }
                    if !state.notice.isEmpty { Text(state.notice).font(.callout) }
                    if let result = state.result {
                        Button("打开新会话") {
                            guard state.matches(connection) else { return }
                            workspace.selection = result.sessionId
                            dismiss()
                        }.corptieFormRow().fontWeight(.semibold).disabled(!state.matches(connection))
                        Button("再创建一个会话") { state.startAnother() }.corptieFormRow()
                            .disabled(!state.matches(connection))
                    } else if let taskId = state.failedTaskID {
                        Button("启动状态与恢复") { startupRecoveryTarget = .init(id: taskId) }
                            .corptieFormRow()
                            .disabled(!state.matches(connection))
                        Text("会话已保留，请在会话列表中查看，不要重复创建。")
                            .font(.caption).foregroundStyle(.secondary)
                        Text(taskId).font(.caption2.monospaced()).textSelection(.enabled)
                    } else if state.pending != nil {
                        Button("核对创建结果") { Task { await state.reconcile(connection) } }
                            .corptieFormRow()
                            .disabled(state.checking || !state.matches(connection))
                    } else {
                        Button("重新加载执行选项") { Task { await state.loadOptions(connection, refresh: true) } }
                            .corptieFormRow()
                            .disabled(state.loading || !state.matches(connection))
                        if !isPhone {
                            Button("创建 会话") { Task { await state.submit(connection) } }
                                .corptieFormRow().fontWeight(.semibold)
                                .disabled(!state.canSubmit || !state.matches(connection))
                                .accessibilityIdentifier("task-create-submit")
                        }
                    }
                }
            }
            .safeAreaInset(edge: .bottom, spacing: 0) {
                if isPhone, state.result == nil, state.failedTaskID == nil, state.pending == nil {
                    Button {
                        Task { await state.submit(connection) }
                    } label: {
                        Text("创建任务会话").font(.headline).frame(maxWidth: .infinity, minHeight: 50)
                            .foregroundStyle(Color(uiColor: .systemBackground))
                            .background(Color.primary, in: RoundedRectangle(cornerRadius: 15))
                    }
                    .buttonStyle(.corptieInline).disabled(!canCreate).opacity(canCreate ? 1 : 0.45)
                    .accessibilityIdentifier("task-create-submit")
                    .padding(.horizontal, 20).padding(.vertical, 10)
                    .background(Color(uiColor: .systemGroupedBackground))
                }
            }
            .navigationTitle(isPhone ? "新建任务会话" : "创建会话")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar(.visible, for: .navigationBar)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { state.flush(); dismiss() }.buttonStyle(.corptieInline)
                }
            }
            .scrollDismissesKeyboard(.interactively)
        }
        .task(id: [state.draft.providerID, state.draft.parentTaskId == nil ? "task" : "child"]) { await state.loadOptions(connection) }
        .task(id: "\(state.pending?.input.requestId ?? ""):active=\(scenePhase == .active)") {
            guard scenePhase == .active else { return }
            do { try await Task.sleep(for: .seconds(3)) } catch { return }
            guard !Task.isCancelled, state.matches(connection), state.pending != nil,
                  state.result == nil, !state.reconciliationDenied else { return }
            await state.reconcile(connection)
        }
        .onChange(of: workspace.pushedReceiptRevision) {
            if let receipt = workspace.pushedReceipt { state.acceptPushed(receipt) }
        }
        .onChange(of: state.draft.model) { _, model in
            let options = state.options
            let selected = options?.models.first { $0.id == model }
            let child = state.draft.parentTaskId == nil ? nil : options?.childTaskDefaults
            let saved = child?.providerId == state.draft.providerID ? child : nil
            if let reason = child == nil ? options?.currentReasoningLevel : saved?.reasoningLevel,
               (child == nil ? options?.currentModel : saved?.model) == model,
               selected?.reasoningLevels.contains(reason) == true {
                state.draft.reasoning = reason
            } else { state.draft.reasoning = selected?.defaultReasoningLevel ?? "" }
        }
        .onDisappear { state.flush() }
        .sheet(item: $startupRecoveryTarget) { target in
                ConversationTaskStartupRecovery(taskId: target.id, api: {
                    guard state.matches(connection) else { throw ClientConnectionError.invalidResponse }
                    return ClientTaskStartupAPI(transport: try await connection.transport(), route: .paired,
                        sourceSessionId: state.sourceSessionID, logicalSessionID: state.failedLogicalSessionID)
                }, openSession: { sessionId in
                    guard state.matches(connection) else { return }
                    state.acceptRecovered(taskId: target.id, sessionId: sessionId)
                    workspace.selection = sessionId
                }, openParent: { parentId in
                    if let sessionId = workspace.sessionIDByTaskID[parentId] { workspace.selection = sessionId }
                })
        }
    }
}

private struct PadCreationProjectLogo: View {
    let project: ClientProject
    let size: CGFloat
    let connection: PadConnection
    let avatars: PadProjectAvatarStore

    var body: some View {
        PadProjectAvatar(project: project, size: size, image: avatars.image(for: project))
            .onChange(of: project, initial: true) { _, project in
                avatars.ensure(project, connection: connection)
            }
    }
}

/// Portrait counterpart of the desktop welcome composer. The paired client owns
/// creation receipts and the same outbox used by an existing conversation.
struct PadConversationCreationPage: View {
    let primary: PadConnection
    let primaryWorkspace: PadWorkspace
    let primaryCommands: PadEntityCommandState
    let primaryAvatars: PadProjectAvatarStore
    @State private var remote: PadConnection?
    @State private var remoteWorkspace: PadWorkspace?
    @State private var remoteAvatars: PadProjectAvatarStore?
    @State private var choosingProject = false
    @State private var selectedName: String?
    @State private var selectedProject: ClientProject?
    @State private var showingRemote = false
    private var connection: PadConnection { remote ?? primary }
    private var workspace: PadWorkspace { remoteWorkspace ?? primaryWorkspace }
    private var commands: PadEntityCommandState { remote?.projectCommands() ?? primaryCommands }
    @Binding var projectID: String?
    let close: () -> Void
    let open: (String) -> Void

    @State private var prompt = ""
    @State private var images: [ClientDraftImage] = []
    @State private var editor = PadComposerEditor()
    @State private var taskState: PadTaskCreationState?
    @State private var chat: ClientChatCreationOptions?
    @State private var chatRole = ""
    @State private var chatSettings: TaskCreationSettings?
    @State private var selection = SessionModelSelection()
    @State private var models: ClientProviderModels?
    @State private var permission: ComposerPermissionChoice?
    @State private var configuration: ClientCreationConfiguration?
    @State private var configurationFailed = false
    @State private var loading = false
    @State private var loadedScope: String?
    @Environment(\.openProviderQuota) private var openQuota
    @State private var issue = ""
    @State private var busy = false
    @State private var creationAlert: String?
    @State private var submitted = false
    @State private var importing = false
    @State private var pickingImages = false
    @State private var addingProject = false
    @State private var recoveryTask: PadTaskStartupRecoveryRoute?
    @State private var chatRequestID: String?
    @State private var receipt: PadConversationCreationReceipt?
    private var sendingTo: String? { receipt?.sessionID }
    @State private var loadRevision = 0

    private var project: ClientProject? {
        workspace.projects.first { $0.id == projectID } ?? (selectedProject?.id == projectID ? selectedProject : nil)
    }

    private var creationTitle: some View {
        let selected = project
        let title = projectID.map { _ in selected?.displayName ?? selectedName ?? taskState?.options?.project.name ?? "项目" }
        return ConversationCreationTitle(projectTitle: title, chatTitle: "这次想聊什么？") { size in
            if let selected {
                PadCreationProjectLogo(project: selected, size: size, connection: connection,
                                       avatars: remoteAvatars ?? primaryAvatars)
                    .id(ObjectIdentifier(connection))
            } else if let projectID, let title {
                ObjectiveAvatarView(objectiveID: projectID, name: title, size: size)
            }
        }
    }
    private var roles: [ClientTaskCreationOptions.Resource] {
        taskState == nil ? chat?.roles ?? [] : taskState?.options?.roles ?? []
    }
    private var roleID: String { taskState == nil ? chatRole : taskState?.draft.roleID ?? "" }
    private var scope: String { connection.automationNotificationScope + "|" + connection.address }
    private var providers: [ClientCatalogProvider] {
        if let state = taskState {
            return state.options?.providers.filter(\.available).map { .init(task: $0) } ?? []
        }
        return chat?.providers.filter(\.available).map { item in
            .init(chat: item, settings: chatSettings?.providers.first { $0.id == item.id })
        } ?? []
    }
    private var provider: ClientCatalogProvider? { providers.first { $0.id == selection.providerId } }
    private var hostPermission: ComposerPermissionChoice? {
        taskState?.options?.permissionDefaults ?? chat?.permissionDefaults
    }
    private var canSubmit: Bool {
        guard !loading, loadedScope == scope, provider != nil, primary.includesDevice(connection.serverID),
              !busy, !importing, !submitted, connection.connected, commands.matches(connection),
              !commands.isBusy, prompt.utf16.count <= 16000,
              !prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !images.isEmpty else { return false }
        if taskState != nil {
            return taskState?.projectID == projectID && taskState?.matches(connection) == true && taskState?.canSubmit == true
        }
        return projectID == nil && chat?.roles.contains { $0.id == chatRole } == true
            && chat?.providers.contains { $0.id == selection.providerId && $0.available } == true
    }

    var body: some View {
        VStack(alignment: .leading) {
            HStack {
                Button(action: close) { Image(systemName: "chevron.left").frame(width: 44, height: 44) }
                    .buttonStyle(.corptieInline)
                    .accessibilityLabel("返回").disabled(busy || (sendingTo != nil && !configurationFailed))
                if UIDevice.current.userInterfaceIdiom == .phone {
                    Spacer()
                    Text(projectID == nil ? "新建聊天" : "新建任务会话").font(.headline)
                    Spacer()
                    Color.clear.frame(width: 44, height: 44).accessibilityHidden(true)
                }
            }
            ScrollView {
                VStack {
                    if submitted {
                        Text(prompt).frame(maxWidth: .infinity, alignment: .trailing)
                        if busy { ProgressView(sendingTo == nil ? "正在创建会话…" : "正在应用设置并发送首条消息…") }
                        notices
                    } else {
                        ConversationCreationSurface {
                            creationTitle
                        } composer: {
                            creationComposer
                        } destination: {
                            ConversationCreationDestination(roles: roles, id: \.id, name: \.name, selected: roleID,
                                select: { id in
                                    if taskState == nil { chatRole = id } else { taskState?.draft.roleID = id }
                                }) { role, size in
                                    ObjectiveAvatarView(objectiveID: role.id, name: role.name, size: size, style: .appIcon)
                                } project: {
                                    CreationProjectButton([remote?.address, project?.displayName ?? selectedName ?? "选择项目"]
                                        .compactMap { $0 }.joined(separator: " / "), presented: $choosingProject)
                                        .conversationCard(isPresented: $choosingProject, above: true, alignLeading: true) {
                                            projectChoices.disabled(busy || submitted)
                                                .frame(idealWidth: 360, maxWidth: 360, idealHeight: 420, maxHeight: 420)
                                        }
                                }
                                .id(loadRevision)
                                .disabled(busy || submitted)
                        } notice: { notices }
                    }
                }
                .frame(maxWidth: 704).padding(.horizontal, 16)
                .frame(maxWidth: .infinity)
            }
            .defaultScrollAnchor(.center, for: .alignment)
            .scrollDismissesKeyboard(.interactively)
        }
        .task(id: [projectID ?? "", String(loadRevision), scope]) { await load() }
        .onChange(of: workspace.pushedReceiptRevision) {
            if let receipt = workspace.pushedReceipt { taskState?.acceptPushed(receipt) }
        }
        .onChange(of: taskState?.pending?.input.requestId) { _, pending in
            if submitted, pending == nil, !busy, taskState?.result == nil { submitted = false }
        }
        .onChange(of: taskState?.result?.sessionId) {
            if let taskState, let target = PadConversationCreationReceipt(task: taskState) { completed(target) }
        }
        .alert("会话创建未完成", isPresented: Binding(get: { creationAlert != nil }, set: { if !$0 { creationAlert = nil } })) {
            Button("好") { creationAlert = nil }
        } message: {
            Text(creationAlert ?? "")
        }
        .onChange(of: commands.outcome) { _, outcome in
            if let outcome { acceptChat(outcome) }
        }
        .sheet(isPresented: $addingProject) {
            PadCreateProjectSheet(connection: primary, commands: primaryCommands) { device, id, name in
                select(device, id, name)
            }
        }
        .fullScreenCover(isPresented: $showingRemote, onDismiss: close) {
            if let remote, let remoteWorkspace {
                PadHostProjectWorkspace(connection: remote, project: nil, hostName: remote.address,
                    initialSession: sendingTo, workspace: remoteWorkspace)
            }
        }
        .sheet(item: $recoveryTask) { target in
            if let state = taskState {
                ConversationTaskStartupRecovery(taskId: target.id, api: {
                    ClientTaskStartupAPI(transport: try await connection.transport(), route: .paired, sourceSessionId: state.sourceSessionID, logicalSessionID: state.failedLogicalSessionID)
                }, openSession: { id in state.acceptRecovered(taskId: target.id, sessionId: id); recoveryTask = nil
                    if !submitted { open(id) }
                }, openParent: { parent in if let id = workspace.sessionIDByTaskID[parent] { open(id) } })
            }
        }
        .fileImporter(isPresented: $pickingImages, allowedContentTypes: [.image], allowsMultipleSelection: true) { result in
            guard case .success(let urls) = result else { return }
            importing = true
            Task {
                defer { importing = false }
                do {
                    for url in urls {
                        guard images.count < ComposerShellMetrics.maximumAttachments else { throw PadImagePreparation.Failure.tooLarge }
                        let image = try await Task.detached {
                            let scoped = url.startAccessingSecurityScopedResource()
                            defer { if scoped { url.stopAccessingSecurityScopedResource() } }
                            guard let size = try url.resourceValues(forKeys: [.fileSizeKey]).fileSize,
                                  size <= 20 * 1024 * 1024 else { throw PadImagePreparation.Failure.tooLarge }
                            return try PadImagePreparation.prepare(Data(contentsOf: url), fileName: url.lastPathComponent)
                        }.value
                        try appendImage(image)
                    }
                } catch { issue = "无法添加图片，请检查格式、数量和大小。" }
            }
        }
    }

    private var creationComposer: some View {
        let revision = loadRevision
        let device = connection
        let state = taskState
        let model = selection.effectiveModel(in: models)
        let current = provider
        return ConversationCreationComposer(destinationID: revision, locked: submitted,
            providers: loading ? [] : providers, selection: selection, catalog: models, permission: permission ?? hostPermission,
            selectPermission: { choice in
                guard revision == loadRevision, device === connection, !submitted else { return }
                permission = choice
            }, load: { id, _ in
                guard revision == loadRevision, device === connection, !submitted else { throw CancellationError() }
                if let state { return try await state.previewModels(device, provider: id) }
                let settings = try await ClientSessionAPI(transport: device.transport()).taskCreationSettings(providerId: id)
                guard settings.selectedProviderId == id, settings.modelError == nil else { throw ClientConnectionError.invalidResponse }
                return .init(settings: settings, scene: .chat)
            }, select: { value, catalog in
                guard revision == loadRevision, device === connection, !submitted, state === taskState,
                      loadedScope == scope, state?.chooseConversationModel(value) != false else { return }
                selection = value
                models = catalog
            }, logo: { id in ConversationProviderIcon(provider: id).map { Image($0.mobileAsset) } },
            addImages: { pickingImages = true }, importing: importing, canSend: canSubmit, busy: busy, submit: submit) {
                ConversationCreationEditor {
                    PadComposerTextView(text: $prompt, placeholder: "输入一些文字", editor: editor,
                        onHeightChange: { _ in }, onFocusChange: { _ in }, onSelectionChange: { _, _ in },
                        onKey: { _, _, _ in false }, onSubmit: submit,
                        allowsEmptyTextSubmission: !images.isEmpty, onPasteImages: pasteImage)
                        .frame(minWidth: 0, maxWidth: .infinity)
                } attachments: {
                    if !images.isEmpty {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: ComposerShellMetrics.attachmentSpacing) {
                                ForEach(images) { image in
                                    PadDraftImageChip(image: image) { images.removeAll { $0.id == image.id } }
                                }
                            }
                            .padding(.horizontal, 9).padding(.top, 8).padding(.bottom, 4)
                        }
                        .frame(height: ComposerShellMetrics.attachmentStripHeight)
                    }
                }
            } usage: {
                if let current {
                    CreationComposerUsage(supported: current.supports("usage.account.read"), read: {
                        let transport = try await device.transport()
                        return try await ClientProviderSettingsAPI(transport: transport,
                            expectedHost: transport.workspaceScope?.hostID.uuidString ?? device.serverID)
                            .draftUsage(provider: current.id, model: model)
                    }, open: { openQuota(.init(hostID: device.serverID, providerID: current.id)) })
                    .id([scope, current.id, model ?? ""])
                }
            }
    }

    @ViewBuilder private var notices: some View {
        let message = !issue.isEmpty ? issue : ((taskState?.notice.isEmpty == false ? taskState?.notice : nil) ?? commands.notice)
        if !message.isEmpty { Text(message).font(.footnote).foregroundStyle(.secondary) }
        if configurationFailed {
            Button(configuration == nil ? "重试发送" : "重试应用设置并发送") { sendFirstMessage() }.buttonStyle(.corptieActionRow)
                .disabled(busy || loadedScope != scope || !connection.connected)
        } else if loading {
            ProgressView()
        } else if !submitted, let id = taskState?.result?.sessionId {
            Button("打开已创建的会话") { open(id) }.buttonStyle(.corptieActionRow)
        } else if let id = taskState?.failedTaskID {
            Button("启动状态与恢复") { recoveryTask = .init(id: id) }.buttonStyle(.corptieActionRow)
        } else if let state = taskState, state.pending != nil, state.result == nil {
            Button("核对创建结果") { Task { await state.reconcile(connection) } }.buttonStyle(.corptieActionRow)
                .disabled(state.checking)
        } else if commands.pending != nil {
            Button("核对创建结果") { Task { await commands.reconcile(connection) } }.buttonStyle(.corptieActionRow)
                .disabled(commands.checking)
        } else if !submitted && !message.isEmpty {
            Button("重新加载") { loadRevision += 1 }.buttonStyle(.corptieActionRow)
        }
    }

    private var projectChoices: some View {
        let current = DeviceProjectGroup(id: primary.serverID, name: primary.connectedCloudMacName ?? primary.address,
            route: primary, items: primaryWorkspace.projects, cursor: primaryWorkspace.projectCursor) { _, cursor in
            let api = ClientInventory(transport: try await primary.transport())
            return (primary, try await api.projects(cursor: cursor))
        } choose: { device, item in select(device, item.id, item.displayName, item.inventoryProject) }
        let others = PadProjectHost.alternatives(to: primary, forCreation: true).map { host in
            DeviceProjectGroup<PadConnection>(id: host.id, name: host.name) { previous, cursor in
                let target = previous ?? host.resolve()
                await target.connectIfNeeded()
                try Task.checkCancellation()
                guard target.connected else { throw ClientConnectionError.invalidResponse }
                let api = ClientInventory(transport: try await target.transport())
                return (target, try await api.projects(cursor: cursor))
            } choose: { device, item in select(device, item.id, item.displayName, item.inventoryProject) }
        }
        return ConversationProjectPicker(devices: (primary.showsCurrentDevice ? [current] : []) + others,
            selectedDevice: connection.serverID,
            selectedProject: projectID, create: { choosingProject = false; addingProject = true },
            chat: { select(primary, nil, nil) })
            .id(primary.automationNotificationScope)
    }

    private func select(_ device: PadConnection, _ id: String?, _ name: String?, _ snapshot: ClientProject? = nil) {
        guard !busy, !submitted, primary.includesDevice(device.serverID) else { return }
        choosingProject = false
        taskState = nil
        chat = nil
        loadedScope = nil
        selection = .init()
        models = nil
        permission = nil
        remote = device === primary ? nil : device
        remoteWorkspace = remote == nil ? nil : PadWorkspace()
        remoteAvatars = remote == nil ? nil : PadProjectAvatarStore()
        selectedName = name
        selectedProject = snapshot
        projectID = id
        loadRevision += 1
    }

    private func load() async {
        guard !submitted else { return }
        let device = connection, revision = loadRevision, target = scope
        loading = true
        loadedScope = nil
        issue = ""
        taskState = nil
        chat = nil
        chatSettings = nil
        selection = .init()
        models = nil
        permission = nil
        defer {
            if !Task.isCancelled, device === connection, revision == loadRevision, target == scope {
                loadedScope = target
                loading = false
            }
        }
        do {
            if let projectID {
                let state = PadTaskCreationState(projectID: projectID, sourceSessionID: "", connection: connection,
                                                 forConversation: true)
                if state.result != nil { state.startAnother() }
                if state.pending == nil {
                    state.selectParent(nil)
                    state.draft.title = "新任务_" + UUID().uuidString.prefix(6)
                } else {
                    await state.reconcile(connection)
                    guard !Task.isCancelled else { return }
                    if state.result != nil { state.startAnother(); state.draft.title = "新任务_" + UUID().uuidString.prefix(6) }
                }
                taskState = state
                await state.loadOptions(device)
                guard !Task.isCancelled, state === taskState, state.matches(device) else { return }
                let id = state.draft.providerID
                guard !id.isEmpty else { return }
                if state.options?.providerId != id,
                   state.options?.providers.first(where: { $0.id == id })?.supportsModels == true {
                    await state.loadOptions(device)
                }
                guard !Task.isCancelled, state === taskState, state.matches(device), let options = state.options else { return }
                let saved = options.taskDefaults
                if options.providerId == id {
                    models = .init(task: options)
                } else if options.defaultProviderId == id {
                    models = .init(currentModel: (saved?.providerId == id ? saved?.model : nil) ?? options.currentModel,
                                   currentReasoningLevel: options.currentReasoningLevel, catalog: [])
                }
                let selected = options.providers.first { $0.id == id }
                let tier = saved?.providerId == id && selected?.supportsServiceTier == true ? saved?.serviceTier : nil
                selection = .init(providerId: id, model: state.draft.model.isEmpty ? nil : state.draft.model,
                    reasoningLevel: state.draft.reasoning.isEmpty ? nil : state.draft.reasoning, serviceTier: tier)
                if options.roles.isEmpty { issue = "此项目没有可用角色。" }
            } else {
                let api = ClientSessionAPI(transport: try await device.transport())
                let options = try await api.chatCreationOptions()
                guard !Task.isCancelled, target == scope else { return }
                chat = options
                chatRole = options.roles.first?.id ?? ""
                guard let id = options.preferredProvider, !chatRole.isEmpty else {
                    issue = "没有可用的角色或执行引擎。"
                    return
                }
                selection = .init(providerId: id)
                let settings = try await api.taskCreationSettings(providerId: id)
                guard !Task.isCancelled, target == scope, !submitted else { return }
                guard settings.selectedProviderId == id else { throw ClientConnectionError.invalidResponse }
                chatSettings = settings
                let saved = settings.value[.chat]
                if saved.providerId == id { selection = saved }
                models = .init(settings: settings, scene: .chat)
                if settings.modelError != nil { issue = "模型列表暂不可用，请刷新重试。" }
            }
        } catch { if !Task.isCancelled { issue = PadConnection.explain(error) } }
    }

    private func submit() {
        guard canSubmit, let provider else { return }
        chatRequestID = nil
        configuration = .init(provider: provider, permission: permission, selection: selection)
        submitted = true
        busy = true
        issue = ""
        let device = connection, command = commands
        let role = chatRole, model = selection.model
        Task {
            if let state = taskState {
                await state.submit(device)
                guard sendingTo == nil else { return }
                busy = false
                if let target = PadConversationCreationReceipt(task: state) { completed(target) }
                else if state.pending == nil { submitted = false }
            } else {
                await command.run(device, target: .chats, kind: "chat_create", label: "新建 Chat") { api, request in
                    chatRequestID = request
                    return try await api.createChat(.init(requestId: request, title: "新对话", roleId: role,
                                                  providerId: provider.id, model: model))
                }
                guard sendingTo == nil else { return }
                busy = false
                if let outcome = command.outcome, outcome.pending.requestID == chatRequestID { acceptChat(outcome) }
                else if command.pending == nil {
                    submitted = false
                    if !command.notice.isEmpty { creationAlert = command.notice }
                }
            }
        }
    }

    private func pasteImage() -> Bool {
        guard !submitted, !importing, let paste = PadComposerEditor.pastedImage() else { return false }
        importing = true
        Task {
            defer { importing = false }
            do {
                let image = try await Task.detached { try PadImagePreparation.prepare(paste.data, fileName: paste.name) }.value
                try appendImage(image)
            } catch { issue = "无法添加图片，请检查格式、数量和大小。" }
        }
        return true
    }

    private func appendImage(_ image: ClientDraftImage) throws {
        guard images.count < ComposerShellMetrics.maximumAttachments,
              images.reduce(image.data.count, { $0 + $1.data.count }) <= 20 * 1024 * 1024 else {
            throw PadImagePreparation.Failure.tooLarge
        }
        images.append(image)
    }

    private func acceptChat(_ outcome: PadEntityCommandState.Outcome) {
        guard submitted, taskState == nil, receipt == nil, outcome.pending.requestID == chatRequestID,
              outcome.pending.kind == "chat_create", commands.matches(connection), loadedScope == scope else { return }
        if let target = PadConversationCreationReceipt(chat: outcome, matching: chatRequestID) {
            completed(target)
        } else if outcome.status == "completed" {
            issue = "创建回执缺少会话信息，请核对会话列表。首条消息未发送。"
        } else {
            submitted = false
            creationAlert = commands.notice
        }
    }

    private func completed(_ target: PadConversationCreationReceipt) {
        guard submitted, receipt == nil, commands.matches(connection), loadedScope == scope else { return }
        receipt = target
        sendFirstMessage()
    }

    private func sendFirstMessage() {
        guard let receipt, commands.matches(connection), loadedScope == scope else { return }
        let device = connection, output = workspace
        let id = receipt.sessionID, owner = receipt.owner
        busy = true
        issue = ""
        configurationFailed = false
        if output.drafts[id]?.isEmpty != false, output.draftImages[id]?.isEmpty != false {
            output.drafts[id] = prompt
            output.draftImages[id] = images
        }
        Task {
            defer { busy = false }
            do {
                if let settings = configuration {
                    let api = ClientSessionAPI(transport: try await device.transport())
                    guard loadedScope == scope, commands.matches(device) else { throw ClientConnectionError.invalidCredential }
                    try await settings.apply(api: api, requestID: receipt.requestID, sessionID: id, owner: owner)
                    configuration = nil
                }
                guard loadedScope == scope, commands.matches(device) else { throw ClientConnectionError.invalidCredential }
                guard await output.enqueueReliableMessage(device, sessionID: owner ?? id, displaySessionID: id, text: prompt,
                    images: images, mentions: [], clearsDraft: true) else {
                    configurationFailed = true
                    issue = output.status
                    return
                }
                if remote != nil { showingRemote = true } else { open(id) }
            } catch {
                configurationFailed = true
                issue = "会话已创建，设置尚未确认，首条消息未发送。\(PadConnection.explain(error))"
            }
        }
    }
}
