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

    private var provider: Binding<String> {
        Binding(get: { state.draft.providerID }, set: { state.selectProvider($0) })
    }

    var body: some View {
        NavigationStack {
            Form {
                Section(route.projectName) {
                    TextField("Task 名称", text: $state.draft.title)
                        .accessibilityIdentifier("task-create-title")
                    Text(EntityTitlePolicy.guidance)
                        .font(.caption).foregroundStyle(.secondary)
                }
                .disabled(state.pending != nil || state.submitting || !state.matches(connection))

                if let options = state.options {
                    if options.taskHierarchyCapabilities?.supportsChildCreation == true {
                        Section("父任务") {
                            Picker("父任务",selection:Binding(get:{state.draft.parentTaskId},set:{id in
                                if let id {
                                    guard let parent=workspace.tasks.first(where:{$0.id == id}),
                                          parent.hierarchy?.canCreateChild == true else { return }
                                    state.selectParent(parent)
                                } else { state.selectParent(nil) }
                            })) {
                                Text("独立 Task").tag(String?.none)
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
                        Picker("Provider", selection: provider) {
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
                        }.buttonStyle(.corptiePrimary).disabled(!state.matches(connection))
                        Button("再创建一个 Task") { state.startAnother() }.buttonStyle(.corptieRow)
                            .disabled(!state.matches(connection))
                    } else if let taskId = state.failedTaskID {
                        Button("启动状态与恢复") { startupRecoveryTarget = .init(id: taskId) }
                            .buttonStyle(.corptieRow)
                            .disabled(!state.matches(connection))
                        Text("Task 已保留，请在任务列表中查看，不要重复创建。")
                            .font(.caption).foregroundStyle(.secondary)
                        Text(taskId).font(.caption2.monospaced()).textSelection(.enabled)
                    } else if state.pending != nil {
                        Button("核对创建结果") { Task { await state.reconcile(connection) } }
                            .buttonStyle(.corptieRow)
                            .disabled(state.checking || !state.matches(connection))
                    } else {
                        Button("重新加载执行选项") { Task { await state.loadOptions(connection, refresh: true) } }
                            .buttonStyle(.corptieRow)
                            .disabled(state.loading || !state.matches(connection))
                        Button("创建 Task 与配套会话") { Task { await state.submit(connection) } }
                            .buttonStyle(.corptiePrimary)
                            .disabled(!state.canSubmit || !state.matches(connection))
                            .accessibilityIdentifier("task-create-submit")
                    }
                }
            }
            .navigationTitle("创建 Task")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar(.visible, for: .navigationBar)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { state.flush(); dismiss() }.buttonStyle(.corptieInline)
                }
            }
            .scrollDismissesKeyboard(.interactively)
        }
        .task(id: state.draft.providerID) { await state.loadOptions(connection) }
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
            if let reason = options?.currentReasoningLevel, options?.currentModel == model,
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

/// Portrait counterpart of the desktop welcome composer. The paired client owns
/// creation receipts and the same outbox used by an existing conversation.
struct PadConversationCreationPage: View {
    let primary: PadConnection
    let primaryWorkspace: PadWorkspace
    let primaryCommands: PadEntityCommandState
    @State private var remote: PadConnection?
    @State private var remoteWorkspace: PadWorkspace?
    @State private var choosingProject = false
    @State private var selectedName: String?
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
    @State private var discussionRequest: (key: [String], id: String)?
    @State private var chatRole = ""
    @State private var chatProvider = ""
    @State private var chatModel = ""
    @State private var chatModels: [TaskCreationSettings.Model] = []
    @State private var issue = ""
    @State private var busy = false
    @State private var creationAlert: String?
    @State private var submitted = false
    @State private var importing = false
    @State private var pickingImages = false
    @State private var addingProject = false
    @State private var recoveryTask: PadTaskStartupRecoveryRoute?
    @State private var sendingTo: String?
    @State private var loadRevision = 0

    private var project: ClientProject? { workspace.projects.first { $0.id == projectID } }
    private var roles: [ClientTaskCreationOptions.Resource] {
        taskState == nil ? chat?.roles ?? [] : taskState?.options?.roles ?? []
    }
    private var roleID: String { taskState == nil ? chatRole : taskState?.draft.roleID ?? "" }
    private var providerID: String { taskState == nil ? chatProvider : taskState?.draft.providerID ?? "" }
    private var canSubmit: Bool {
        guard !busy, !importing, !submitted, connection.connected, commands.matches(connection),
              !commands.isBusy, prompt.utf16.count <= 16000,
              !prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !images.isEmpty else { return false }
        if taskState != nil {
            return taskState?.projectID == projectID && taskState?.matches(connection) == true && taskState?.canSubmit == true
        }
        return chat?.roles.contains { $0.id == chatRole } == true
            && chat?.providers.contains { $0.id == chatProvider && $0.available } == true
    }

    var body: some View {
        VStack(alignment: .leading) {
            Button(action: close) { Image(systemName: "chevron.left").frame(width: 44, height: 44) }
                .buttonStyle(.corptieInline)
                .accessibilityLabel("返回").disabled(busy || sendingTo != nil)
            ScrollView {
                VStack {
                    if submitted {
                        Text(prompt).frame(maxWidth: .infinity, alignment: .trailing)
                        if busy { ProgressView(sendingTo == nil ? "正在创建会话…" : "正在发送首条消息…") }
                        notices
                    } else {
                        ConversationCreationSurface {
                            Text("今天想做什么？")
                        } composer: {
                            ConversationComposerChrome(verticalPadding: 10, contentSpacing: 8, headerAtBottom: true) {
                                toolbar
                            } content: {
                                PadComposerTextView(text: $prompt, placeholder: "你想做什么？", editor: editor,
                                    onHeightChange: { _ in }, onFocusChange: { _ in }, onSelectionChange: { _, _ in },
                                    onKey: { _, _, _ in false }, onSubmit: submit,
                                    allowsEmptyTextSubmission: !images.isEmpty, onPasteImages: pasteImage)
                                    .frame(height: 112).padding(.horizontal, 10)
                                ForEach(images) { image in
                                    Button { images.removeAll { $0.id == image.id } } label: {
                                        Label(image.fileName, systemImage: "xmark.circle").lineLimit(1)
                                    }
                                    .buttonStyle(.corptieInline)
                                }
                            }
                        } destination: {
                            HStack(spacing: 18) {
                                Button { choosingProject.toggle() } label: {
                                    Label([remote?.address, project?.displayName ?? selectedName ?? "选择项目"]
                                        .compactMap { $0 }.joined(separator: " · "), systemImage: "folder")
                                        .lineLimit(1).truncationMode(.middle)
                                        .padding(.horizontal, 8).frame(minHeight: 44).contentShape(Rectangle())
                                }
                                .buttonStyle(ProjectPickerButtonStyle(active: choosingProject))
                                .disabled(busy || submitted)
                                .accessibilityIdentifier("creation-project-button")
                                .popover(isPresented: $choosingProject, arrowEdge: .bottom) {
                                    projectChoices
                                        .disabled(busy || submitted)
                                        .presentationDetents([.medium, .large])
                                        .presentationDragIndicator(.visible)
                                }
                                Menu {
                                    ForEach(roles) { role in
                                        Button(role.name) {
                                            if taskState == nil { chatRole = role.id } else { taskState?.draft.roleID = role.id }
                                        }
                                    }
                                } label: { Label(roles.first { $0.id == roleID }?.name ?? "选择角色", systemImage: "person.crop.circle").lineLimit(1) }
                                .corptieMenuStyle()
                                Spacer(minLength: 0)
                            }
                        } notice: { notices }
                    }
                }
                .frame(maxWidth: 704).padding(.horizontal, 16)
                .frame(maxWidth: .infinity)
            }
            .defaultScrollAnchor(.center, for: .alignment)
            .scrollDismissesKeyboard(.interactively)
        }
        .task(id: "\(projectID ?? "")|\(loadRevision)|\(connection.serverID)|\(connection.deviceID ?? "")") { await load() }
        .task(id: "\(taskState?.projectID ?? "")|\(taskState?.draft.providerID ?? "")|\(loadRevision)") {
            guard !submitted, let state = taskState, !state.draft.providerID.isEmpty else { return }
            await state.loadOptions(connection)
        }
        .task(id: [chat == nil ? "" : chatProvider, String(loadRevision)]) {
            let provider = chatProvider
            chatModels = []; chatModel = ""
            guard chat != nil, !provider.isEmpty else { return }
            do {
                let settings = try await ClientSessionAPI(transport: connection.transport()).taskCreationSettings(providerId: provider)
                guard !Task.isCancelled, !submitted, chat != nil, provider == chatProvider else { return }
                chatModels = settings.models
            } catch {
                guard !Task.isCancelled, !submitted else { return }
                issue = PadConnection.explain(error)
            }
        }
        .onChange(of: workspace.pushedReceiptRevision) {
            if let receipt = workspace.pushedReceipt { taskState?.acceptPushed(receipt) }
        }
        .onChange(of: taskState?.pending?.input.requestId) { _, pending in
            if submitted, pending == nil, !busy, taskState?.result == nil { submitted = false }
        }
        .onChange(of: taskState?.result?.sessionId) { _, id in completed(id) }
        .alert("会话创建未完成", isPresented: Binding(get: { creationAlert != nil }, set: { if !$0 { creationAlert = nil } })) {
            Button("好") { creationAlert = nil }
        } message: {
            Text(creationAlert ?? "")
        }
        .onChange(of: commands.outcome) { _, outcome in
            if projectID == nil, outcome?.pending.kind == "chat_create" {
                if outcome?.status != "completed" {
                    submitted = false
                    creationAlert = commands.notice
                }
                else { completed(outcome?.result?.sessionId) }
            }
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

    private var toolbar: some View {
        HStack {
            Button { pickingImages = true } label: { Image(systemName: "plus").frame(width: 44, height: 44) }
                .buttonStyle(.corptieInline)
                .accessibilityLabel("添加图片").disabled(importing)
            Spacer()
            Menu {
                if let state = taskState, projectID != nil {
                    ForEach(state.options?.providers.filter(\.available) ?? []) { provider in
                        Button(provider.name) { state.selectProvider(provider.id) }
                    }
                    Divider()
                    Button("默认模型") { state.draft.model = ""; state.draft.reasoning = "" }
                    ForEach(state.options?.models ?? []) { model in
                        Button(model.name) { state.draft.model = model.id; state.draft.reasoning = model.defaultReasoningLevel ?? "" }
                    }
                } else {
                    ForEach(chat?.providers.filter(\.available) ?? []) { provider in Button(provider.name) { chatModel = ""; chatModels = []; chatProvider = provider.id } }
                }
                if taskState == nil, !chatModels.isEmpty {
                    Divider()
                    Button("默认模型") { chatModel = "" }
                    ForEach(chatModels) { model in Button(model.name) { chatModel = model.id } }
                }
            } label: {
                let label = taskState?.options?.models.first { $0.id == taskState?.draft.model }?.name
                    ?? taskState?.options?.providers.first { $0.id == providerID }?.name
                    ?? chatModels.first { $0.id == chatModel }?.name
                    ?? chat?.providers.first { $0.id == providerID }?.name
                Label(label ?? "默认模型", systemImage: "chevron.up.chevron.down").lineLimit(1)
            }
            .corptieMenuStyle()
            Button(action: submit) { Image(systemName: "arrow.up.circle.fill").font(.title).frame(width: 44, height: 44) }
                .buttonStyle(.corptieInline)
                .accessibilityLabel("发送").disabled(!canSubmit)
        }
    }

    @ViewBuilder private var notices: some View {
        let message = !issue.isEmpty ? issue : ((taskState?.notice.isEmpty == false ? taskState?.notice : nil) ?? commands.notice)
        if !message.isEmpty { Text(message).font(.footnote).foregroundStyle(.secondary) }
        if !submitted, let id = taskState?.result?.sessionId {
            Button("打开已创建的会话") { open(id) }.buttonStyle(.corptieAction)
        } else if let id = taskState?.failedTaskID {
            Button("启动状态与恢复") { recoveryTask = .init(id: id) }.buttonStyle(.corptieAction)
        } else if let state = taskState, state.pending != nil, state.result == nil {
            Button("核对创建结果") { Task { await state.reconcile(connection) } }.buttonStyle(.corptieAction)
                .disabled(state.checking)
        } else if commands.pending != nil {
            Button("核对创建结果") { Task { await commands.reconcile(connection) } }.buttonStyle(.corptieAction)
                .disabled(commands.checking)
        } else if !submitted && !message.isEmpty {
            Button("重新加载") { loadRevision += 1 }.buttonStyle(.corptieAction)
        }
    }

    private var projectChoices: some View {
        let current = DeviceProjectGroup(id: primary.serverID, name: primary.connectedCloudMacName ?? primary.address,
            route: primary, items: primaryWorkspace.projects, cursor: primaryWorkspace.projectCursor) { _, cursor in
            let api = ClientInventory(transport: try await primary.transport())
            return (primary, try await api.projects(cursor: cursor))
        } choose: { device, item in select(device, item.id, item.displayName) }
        let others = PadProjectHost.alternatives(to: primary).map { host in
            DeviceProjectGroup<PadConnection>(id: host.id, name: host.name) { previous, cursor in
                let target = previous ?? host.resolve()
                await target.connectIfNeeded()
                try Task.checkCancellation()
                guard target.connected else { throw ClientConnectionError.invalidResponse }
                let api = ClientInventory(transport: try await target.transport())
                return (target, try await api.projects(cursor: cursor))
            } choose: { device, item in select(device, item.id, item.displayName) }
        }
        return ConversationProjectPicker(devices: [current] + others, selectedDevice: connection.serverID,
            selectedProject: projectID, create: { choosingProject = false; addingProject = true },
            chat: { select(primary, nil, nil) })
            .id(primary.automationNotificationScope)
    }

    private func select(_ device: PadConnection, _ id: String?, _ name: String?) {
        guard !busy, !submitted else { return }
        choosingProject = false
        taskState = nil
        chat = nil
        chatModels = []
        chatModel = ""
        discussionRequest = nil
        remote = device === primary ? nil : device
        remoteWorkspace = remote == nil ? nil : PadWorkspace()
        selectedName = name
        projectID = id
        loadRevision += 1
    }

    private func load() async {
        guard !submitted else { return }
        issue = ""; taskState = nil; chat = nil
        do {
            // Never scan the device-wide session inventory to resolve a project.
            if let projectID, let source = workspace.discussionsByProject[projectID]?.first?.id
                ?? workspace.sessions.first(where: { $0.projectId == projectID })?.id {
                let state = PadTaskCreationState(projectID: projectID, sourceSessionID: source, connection: connection,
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
                if state.draft.providerID.isEmpty { await state.loadOptions(connection) }
            } else {
                let destination = projectID
                let api = ClientSessionAPI(transport: try await connection.transport())
                let options: ClientChatCreationOptions
                if let destination { options = try await api.projectDiscussionOptions(projectId: destination) }
                else { options = try await api.chatCreationOptions() }
                guard !Task.isCancelled else { return }
                chat = options; chatRole = options.roles.first?.id ?? ""
                chatProvider = options.preferredProvider ?? ""
                if chatRole.isEmpty || chatProvider.isEmpty { issue = "没有可用的角色或 Provider。" }
            }
        } catch { if !Task.isCancelled { issue = PadConnection.explain(error) } }
    }

    private func prepareProject(_ id: String) async throws {
        let device = connection
        let role = chatRole, provider = chatProvider, model = chatModel
        let key = [device.serverID, device.address, device.deviceID ?? "", id, role, provider]
        func stillSelected() -> Bool {
            connection === device && projectID == id && commands.matches(device) &&
                [device.serverID, device.address, device.deviceID ?? "", id, chatRole, chatProvider] == key
        }
        if discussionRequest?.key != key { discussionRequest = (key, UUID().uuidString) }
        guard let request = discussionRequest else { throw ClientConnectionError.invalidResponse }
        let api = ClientSessionAPI(transport: try await device.transport())
        guard stillSelected() else { throw ClientConnectionError.invalidResponse }
        let source = try await api.openProjectDiscussion(projectId: id, requestId: request.id,
            roleId: role, providerId: provider)
        guard stillSelected() else {
            throw ClientConnectionError.invalidResponse
        }
        let state = PadTaskCreationState(projectID: id, sourceSessionID: source, connection: device, forConversation: true)
        if state.result != nil { state.startAnother() }
        taskState = state
        guard state.pending == nil, !state.recoveryBlocked else { return }
        state.selectParent(nil)
        state.draft.title = "新任务_" + UUID().uuidString.prefix(6)
        state.draft.roleID = role
        state.selectProvider(provider)
        state.draft.model = model
        await state.loadOptions(device)
        guard stillSelected(), state.matches(device), state.draft.roleID == role, state.draft.providerID == provider,
              state.canSubmit, state.notice.isEmpty else {
            issue = state.notice.isEmpty ? "项目选项已变化，请核对后再发送。" : state.notice
            return
        }
    }

    private func submit() {
        guard canSubmit else { return }
        submitted = true; busy = true; issue = ""
        Task {
            if let projectID, taskState == nil {
                do { try await prepareProject(projectID) }
                catch { issue = PadConnection.explain(error) }
                guard issue.isEmpty, let state = taskState, state.canSubmit else {
                    busy = false
                    submitted = false
                    return
                }
            }
            if let state = taskState {
                await state.submit(connection)
                busy = false
                if let id = state.result?.sessionId { completed(id) }
                else if state.pending == nil { submitted = false }
            } else {
                let role = chatRole, provider = chatProvider, model = chatModel.isEmpty ? nil : chatModel
                let receipt = await commands.run(connection, target: .chats, kind: "chat_create", label: "新建 Chat") { api, request in
                    try await api.createChat(.init(requestId: request, title: "新对话", roleId: role, providerId: provider, model: model))
                }
                busy = false
                if let id = receipt?.entityResult?.sessionId { completed(id) }
                else if commands.pending == nil {
                    submitted = false
                    if !commands.notice.isEmpty { creationAlert = commands.notice }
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

    private func completed(_ id: String?) {
        guard submitted, sendingTo == nil, let id, commands.matches(connection) else { return }
        sendingTo = id
        let destination = taskState?.result?.deliverySessionID ?? id
        workspace.drafts[id] = prompt
        workspace.draftImages[id] = images
        Task {
            await workspace.enqueueReliableMessage(connection, sessionID: destination, displaySessionID: id, text: prompt,
                images: images, mentions: [], clearsDraft: true)
            if remote != nil { showingRemote = true } else { open(id) }
        }
    }
}
