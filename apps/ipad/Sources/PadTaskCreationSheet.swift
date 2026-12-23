import SwiftUI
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
                Section(isPhone ? PadL10n("会话名称") : route.projectName) {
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
                            Picker("父会话",selection:Binding(get:{state.draft.parentWorkerSessionId},set:{id in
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
                        Picker("BOT", selection: $state.draft.roleID) {
                            ForEach(options.roles) { Text($0.name).tag($0.id) }
                        }
                        .corptiePickerStyle()
                        Picker(isPhone ? PadL10n("执行引擎") : "Provider", selection: provider) {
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
                    } else if let workerSessionId = state.failedWorkerSessionID {
                        Button("启动状态与恢复") { startupRecoveryTarget = .init(id: workerSessionId) }
                            .corptieFormRow()
                            .disabled(!state.matches(connection))
                        Text("会话已保留，请在会话列表中查看，不要重复创建。")
                            .font(.caption).foregroundStyle(.secondary)
                        Text(workerSessionId).font(.caption2.monospaced()).textSelection(.enabled)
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
                if isPhone, state.result == nil, state.failedWorkerSessionID == nil, state.pending == nil {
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
            .navigationTitle(isPhone ? PadL10n("新建任务会话") : PadL10n("创建会话"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar(.visible, for: .navigationBar)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { state.flush(); dismiss() }.buttonStyle(.corptieInline)
                }
            }
            .scrollDismissesKeyboard(.interactively)
        }
        .task(id: [state.draft.providerID, state.draft.parentWorkerSessionId == nil ? "task" : "child"]) { await state.loadOptions(connection) }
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
            let child = state.draft.parentWorkerSessionId == nil ? nil : options?.childTaskDefaults
            let saved = child?.providerId == state.draft.providerID ? child : nil
            if let reason = child == nil ? options?.currentReasoningLevel : saved?.reasoningLevel,
               (child == nil ? options?.currentModel : saved?.model) == model,
               selected?.reasoningLevels.contains(reason) == true {
                state.draft.reasoning = reason
            } else { state.draft.reasoning = selected?.defaultReasoningLevel ?? "" }
        }
        .onDisappear { state.flush() }
        .sheet(item: $startupRecoveryTarget) { target in
                ConversationTaskStartupRecovery(workerSessionId: target.id, api: {
                    guard state.matches(connection) else { throw ClientConnectionError.invalidResponse }
                    return ClientSessionStartupAPI(transport: try await connection.transport(), route: .paired,
                        sourceSessionId: state.recoverySourceSessionID, logicalSessionID: state.failedWorkerSessionID)
                }, openSession: { sessionId in
                    guard state.matches(connection) else { return }
                    state.acceptRecovered(workerSessionId: target.id, sessionId: sessionId)
                    workspace.selection = sessionId
                }, openParent: { parentId in
                    if let sessionId = workspace.sessionIDByWorkerSessionID[parentId] { workspace.selection = sessionId }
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
    @State private var choosingChatHost = false
    @State private var selectedName: String?
    @State private var selectedProject: ClientProject?
    private var connection: PadConnection { remote ?? primary }
    private var workspace: PadWorkspace { remoteWorkspace ?? primaryWorkspace }
    private var commands: PadEntityCommandState { remote?.projectCommands() ?? primaryCommands }
    @Binding var projectID: String?
    var preset: PadChatPreset? = nil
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
    @State private var loading = false
    @State private var loadedScope: String?
    @Environment(\.openProviderQuota) private var openQuota
    @State private var issue = ""
    @State private var submitted = false
    @State private var importer = PadComposerAttachmentImporter()
    @State private var attachmentIssue = ""
    @State private var addingProject = false
    @State private var recoveryTask: PadTaskStartupRecoveryRoute?
    @State private var loadRevision = 0

    private var project: ClientProject? {
        workspace.projects.first { $0.id == projectID } ?? (selectedProject?.id == projectID ? selectedProject : nil)
    }

    private var creationTitle: some View {
        let selected = project
        let title = projectID.map { _ in selected?.displayName ?? selectedName ?? taskState?.options?.project.name ?? PadL10n("项目") }
        return ConversationCreationTitle(projectTitle: title, chatTitle: PadL10n("这次想聊什么？")) { size in
            if let selected {
                PadCreationProjectLogo(project: selected, size: size, connection: connection,
                                       avatars: remoteAvatars ?? primaryAvatars)
                    .id(ObjectIdentifier(connection))
            } else if let projectID, let title {
                ObjectiveAvatarView(objectiveID: projectID, name: title, size: size)
            }
        }
    }
    private var roles: [ClientWorkerSessionCreationOptions.Resource] {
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
              !importer.importing, !submitted, connection.connected, commands.matches(connection),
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
                    .accessibilityLabel("返回")
                if UIDevice.current.userInterfaceIdiom == .phone {
                    Spacer()
                    Text(projectID == nil ? PadL10n("新建聊天") : PadL10n("新建任务会话")).font(.headline)
                    Spacer()
                    Color.clear.frame(width: 44, height: 44).accessibilityHidden(true)
                }
            }
            ScrollView {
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
                            CreationProjectButton([remote?.address, project?.displayName ?? selectedName ?? PadL10n("选择项目")]
                                .compactMap { $0 }.joined(separator: " / "), presented: $choosingProject)
                                .conversationCard(isPresented: $choosingProject, above: true, alignLeading: true) {
                                    projectChoices.disabled(submitted)
                                        .frame(idealWidth: 360, maxWidth: 360, idealHeight: 420, maxHeight: 420)
                                }
                        }
                        .id(loadRevision)
                        .disabled(submitted)
                } notice: { notices }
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
        .sheet(isPresented: $addingProject) {
            PadCreateProjectSheet(connection: primary, commands: primaryCommands) { device, id, name in
                select(device, id, name)
            }
        }
        .confirmationDialog("选择聊天设备", isPresented: $choosingChatHost, titleVisibility: .visible) {
            if primary.showsCurrentDevice {
                Button(primary.connectedCloudMacName ?? primary.address) { select(primary, nil, nil) }
            }
            if choosingChatHost {
                ForEach(PadProjectHost.alternatives(to: primary, forCreation: true)) { host in
                    Button(host.name) { select(host.resolve(), nil, nil) }
                }
            }
        }
        .sheet(item: $recoveryTask) { target in
            if let state = taskState {
                ConversationTaskStartupRecovery(workerSessionId: target.id, api: {
                    ClientSessionStartupAPI(transport: try await connection.transport(), route: .paired, sourceSessionId: state.recoverySourceSessionID, logicalSessionID: state.failedWorkerSessionID)
                }, openSession: { id in state.acceptRecovered(workerSessionId: target.id, sessionId: id); recoveryTask = nil
                    if !submitted { open(id) }
                }, openParent: { parent in if let id = workspace.sessionIDByWorkerSessionID[parent] { open(id) } })
            }
        }
        .modifier(attachmentPicker)
    }

    private var attachmentPicker: PadComposerAttachmentPicker {
        PadComposerAttachmentPicker(importer: importer, images: $images, target: {
            guard !submitted else { return nil }
            return .creation(scope: scope, project: projectID, revision: loadRevision)
        }, busy: { if $0 { attachmentIssue = "" } }, report: { attachmentIssue = $0 })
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
            attachments: attachmentPicker.menu, canSend: canSubmit, busy: submitted, submit: submit) {
                ConversationCreationEditor {
                    PadComposerTextView(text: $prompt, placeholder: PadL10n("输入一些文字"), editor: editor,
                        onHeightChange: { _ in }, onFocusChange: { _ in }, onSelectionChange: { _, _ in },
                        onKey: { _, _, _ in false }, onSubmit: submit,
                        allowsEmptyTextSubmission: !images.isEmpty, onPasteImages: attachmentPicker.paste)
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
        if !loading, !submitted, chatRole.isEmpty, chat?.roles.isEmpty == false {
            Text(PadL10n("此 BOT 已不可用，请重新选择。")).font(.footnote).foregroundStyle(.secondary)
        }
        if !attachmentIssue.isEmpty, !submitted {
            Text(attachmentIssue).font(.footnote).foregroundStyle(.secondary)
        }
        let message = !issue.isEmpty ? issue : ((taskState?.notice.isEmpty == false ? taskState?.notice : nil) ?? commands.notice)
        if !message.isEmpty { Text(message).font(.footnote).foregroundStyle(.secondary) }
        if loading {
            ProgressView()
        } else if !submitted, let id = taskState?.result?.sessionId {
            Button("打开已创建的会话") { open(id) }.buttonStyle(.corptieActionRow)
        } else if let id = taskState?.failedWorkerSessionID {
            Button("启动状态与恢复") { recoveryTask = .init(id: id) }.buttonStyle(.corptieActionRow)
        } else if let state = taskState, state.pending != nil, state.result == nil {
            Button("核对创建结果") { Task { await state.reconcile(connection) } }.buttonStyle(.corptieActionRow)
                .disabled(state.checking)
        } else if let request = commands.pending?.requestID,
                  primaryWorkspace.creations.contains(where: { $0.ownsChatRequest(request) }) {
            Text("聊天正在创建，可在会话列表中查看进度。").font(.footnote).foregroundStyle(.secondary)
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
        let hosts = PadProjectHost.alternatives(to: primary, forCreation: true)
        let others = hosts.map { host in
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
            chat: {
                if hosts.isEmpty {
                    select(primary, nil, nil)
                } else if !primary.showsCurrentDevice, hosts.count == 1, let host = hosts.first {
                    select(host.resolve(), nil, nil)
                } else {
                    choosingProject = false
                    choosingChatHost = true
                }
            })
            .id(primary.automationNotificationScope)
    }

    private func select(_ device: PadConnection, _ id: String?, _ name: String?, _ snapshot: ClientProject? = nil) {
        guard !submitted, primary.includesDevice(device.serverID) else { return }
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
            guard primary.includesDevice(device.serverID) else {
                choosingProject = true
                return
            }
            if device !== primary, !device.connected {
                await device.connectIfNeeded()
                guard !Task.isCancelled, device === connection, revision == loadRevision,
                      target == scope, primary.includesDevice(device.serverID) else { return }
                guard device.connected else { issue = "无法连接设备。" + device.lanConnectionNotice; return }
            }
            if let projectID {
                guard !primaryWorkspace.hasUnresolvedCreation(on: device, projectID: projectID) else {
                    issue = "此项目有会话正在创建，可在列表中查看进度。"
                    return
                }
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
                if options.roles.isEmpty { issue = PadL10n("此项目没有可用 BOT。") }
            } else {
                let api = ClientSessionAPI(transport: try await device.transport())
                let options = try await api.chatCreationOptions()
                guard !Task.isCancelled, device === connection, revision == loadRevision, target == scope else { return }
                chat = options
                if device === primary, let preset {
                    chatRole = preset.matches(device) ? options.initialRoleID(requested: preset.roleID) ?? "" : ""
                } else {
                    chatRole = options.initialRoleID(requested: nil) ?? ""
                }
                guard let id = options.preferredProvider, !options.roles.isEmpty else {
                    issue = PadL10n("没有可用的 BOT 或执行引擎。")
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
        let item = PadConversationCreation(primary: primary, connection: connection,
            remoteWorkspace: remoteWorkspace, commands: commands, task: taskState,
            projectName: project?.displayName ?? selectedName ?? taskState?.options?.project.name,
            chatRole: chatRole, model: selection.model,
            configuration: .init(provider: provider, permission: permission, selection: selection),
            prompt: prompt, images: images)
        guard primaryWorkspace.startCreation(item) else {
            issue = "暂时无法提交，请检查连接和列表中的创建进度。"
            return
        }
        submitted = true
        close()
    }
}
