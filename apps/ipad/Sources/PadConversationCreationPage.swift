import SwiftUI
import CorptieClientCore
import CorptieConversation

private struct PadTaskStartupRecoveryRoute: Identifiable { let id: String }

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
    let primaryAvatars: PadProjectAvatarStore
    let workbench: PadWorkbench?
    @Binding var target: PadOutlineDevice?
    let parent: ClientWorkerSession?
    private var remote: PadConnection? { target?.isPrimary == false ? target?.connection : nil }
    private var remoteWorkspace: PadWorkspace? { remote == nil ? nil : target?.workspace }
    @State private var choosingProject = false
    @State private var editedTarget: CreationTarget?
    @State private var selectedTitle: ClientProjectTitle?
    @State private var selectedProject: ClientProject?
    private var connection: PadConnection { remote ?? primary }
    private var workspace: PadWorkspace { remoteWorkspace ?? primaryWorkspace }
    private var commands: PadDeviceCommands { connection.deviceCommands() }
    @Binding var projectID: String?
    var preset: PadChatPreset? = nil
    let close: () -> Void
    let open: (PadConnection, String) -> Void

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
    @State private var roleRevision = 0
    @State private var refreshingRoles = false

    private var project: ClientProject? {
        workspace.projects.first { $0.id == projectID } ?? (selectedProject?.id == projectID ? selectedProject : nil)
    }

    private var creationTitle: some View {
        let selected = project
        let title = projectID.map { _ in
            selected?.projectTitle ?? selectedTitle ?? ClientProjectTitle(taskState?.options?.project.name ?? PadL10n("项目"))
        }
        return ConversationCreationTitle(projectTitle: awaitingProject ? ClientProjectTitle(PadL10n("选择项目")) : title, chatTitle: PadL10n("这次想聊什么？")) { size in
            if let selected {
                PadCreationProjectLogo(project: selected, size: size, connection: connection,
                                       avatars: target?.avatars ?? primaryAvatars)
                    .id(ObjectIdentifier(connection))
            } else if let projectID, let title {
                ObjectiveAvatarView(objectiveID: projectID, name: title.name, size: size)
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
        if let options = taskState?.options { return parent == nil ? options.permissionDefaults : options.childPermissionDefaults }
        return chat?.permissionDefaults
    }
    private var hostID: String { target?.id.uuidString ?? connection.serverID }
    private var destination: CreationTarget {
        if let editedTarget { return editedTarget }
        let mode: CreationTarget.Mode
        if let projectID, let parent { mode = .child(project: projectID, parent: parent.id) }
        else if let projectID { mode = .task(projectID) }
        else { mode = .chat }
        let requested = preset.flatMap { $0.matches(connection) ? $0.roleID : nil }
        return CreationTarget(hostID: hostID, mode: mode, requestedRoleID: requested)
    }
    private var awaitingProject: Bool { destination.mode == .awaitingProject }
    private var destinationIssue: String? {
        if awaitingProject { return PadL10n("请在当前设备选择项目。") }
        if let editedTarget, editedTarget.hostID != hostID { return PadL10n("所选设备暂不可用，请重新选择。") }
        if let requested = destination.requestedRoleID, loadedScope == scope,
           !roles.contains(where: { $0.id == requested }) {
            return PadL10n("所选 BOT 在当前目标不可用，请重新选择 BOT 或项目。")
        }
        if let parent, parent.projectId != projectID || parent.logicalSessionId != parent.id {
            return PadL10n("父会话已变化或无法再创建子会话，请返回项目重新选择。")
        }
        return commands.creationBlock(projectID: projectID, parentID: parent?.logicalSessionId, workspace: workspace)
    }
    private var deviceReady: Bool {
        if let workbench, let target, !workbench.contains(target) { return false }
        return primary.includesDevice(connection.serverID) && target?.ready != false && connection.canWriteWorkspace
    }
    private var canSubmit: Bool {
        guard !loading, loadedScope == scope, provider != nil, deviceReady, destinationIssue == nil,
              !refreshingRoles,
              taskState?.draft.parentWorkerSessionId == parent?.logicalSessionId,
              !importer.importing, !submitted, prompt.utf16.count <= 16000,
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
                    Text(destination.mode == .chat ? PadL10n("新建聊天") : PadL10n("新建任务会话")).font(.headline)
                    Spacer()
                    Color.clear.frame(width: 44, height: 44).accessibilityHidden(true)
                }
            }
            ScrollView {
                ConversationCreationSurface {
                    creationTitle
                    if let parent {
                        Label(parent.title, systemImage: "arrow.turn.up.left")
                            .font(.subheadline).foregroundStyle(.secondary).lineLimit(1)
                            .accessibilityLabel("父会话，\(parent.title)")
                    }
                } composer: {
                    creationComposer
                } destination: {
                    destinationControls
                } notice: {
                    notices
                }
                .frame(maxWidth: 704).padding(.horizontal, 16)
                .frame(maxWidth: .infinity)
            }
            .defaultScrollAnchor(.center, for: .alignment)
            .scrollDismissesKeyboard(.interactively)
        }
        .accessibilityIdentifier("conversation-creation-page")
        .task(id: [projectID ?? "", String(loadRevision), scope, hostID]) { await load() }
        .onChange(of: deviceReady) { old, ready in
            if !old && ready && !loading && !submitted { loadRevision += 1 }
        }
        .onChange(of: target?.controls.roleIDs) { _, _ in
            if !submitted && !awaitingProject { roleRevision += 1 }
        }
        .task(id: roleRevision) {
            guard roleRevision > 0, loadedScope == scope, deviceReady, !submitted, !loading else { return }
            await refreshRoles()
        }
        .onChange(of: workspace.pushedReceiptRevision) {
            if let receipt = workspace.pushedReceipt { taskState?.acceptPushed(receipt) }
        }
        .sheet(isPresented: $addingProject) {
            PadCreateProjectSheet(connection: primary, commands: primary.projectCommands(),
                                  initialHost: connection, devices: sources) { device, id, name in
                select(device, id, name)
            }
        }
        .sheet(item: $recoveryTask) { target in
            if let state = taskState {
                ConversationTaskStartupRecovery(workerSessionId: target.id, api: {
                    ClientSessionStartupAPI(transport: try await connection.transport(), route: .paired, sourceSessionId: state.recoverySourceSessionID, logicalSessionID: state.failedWorkerSessionID)
                }, openSession: { id in state.acceptRecovered(workerSessionId: target.id, sessionId: id); recoveryTask = nil
                    if !submitted { open(connection, id) }
                }, openParent: { parent in if let id = workspace.sessionIDByWorkerSessionID[parent] { open(connection, id) } })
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
        if !loading && !submitted && !deviceReady {
            HStack {
                Text("设备连接已中断，草稿已保留。").font(.footnote)
                Button("重新连接") {
                    let device = connection
                    Task {
                        if device.connected { device.retryRealtimeRecovery() }
                        else { await device.connectIfNeeded() }
                        if device === connection { loadRevision += 1 }
                    }
                }.buttonStyle(.corptieAction).disabled(connection.busy)
            }
        } else if !loading, !submitted, let reason = destinationIssue {
            HStack {
                Text(reason).font(.footnote)
                if parent == nil, projectID != nil {
                    Button("切换项目") { choosingProject = true }.buttonStyle(.corptieAction)
                }
            }
        } else if prompt.utf16.count > 16000 {
            Text("首条消息过长，请缩短后再发送。").font(.footnote)
        }

        if !loading, !submitted, !awaitingProject, destinationIssue == nil, roleID.isEmpty, !roles.isEmpty {
            Text(PadL10n("请选择可用的 BOT。")).font(.footnote).foregroundStyle(.secondary)
        }
        if !attachmentIssue.isEmpty, !submitted {
            Text(attachmentIssue).font(.footnote).foregroundStyle(.secondary)
        }
        let message = deviceReady && destinationIssue == nil ? (!issue.isEmpty ? issue : (taskState?.notice ?? "")) : ""
        if !message.isEmpty { Text(message).font(.footnote).foregroundStyle(.secondary) }
        if loading {
            ProgressView()
        } else if !submitted, let id = taskState?.result?.sessionId {
            Button("打开已创建的会话") { open(connection, id) }.buttonStyle(.corptieActionRow)
        } else if let id = taskState?.failedWorkerSessionID {
            Button("启动状态与恢复") { recoveryTask = .init(id: id) }.buttonStyle(.corptieActionRow)
        } else if deviceReady, let state = taskState, state.pending != nil, state.result == nil {
            Button("核对创建结果") { Task { await state.reconcile(connection) } }.buttonStyle(.corptieActionRow)
                .disabled(state.checking)
        } else if deviceReady, projectID == nil, let request = commands.chats.pending?.requestID,
                  !primaryWorkspace.creations.contains(where: { $0.ownsChatRequest(request) }) {
            Button("核对创建结果") { Task { await commands.chats.reconcile(connection) } }.buttonStyle(.corptieActionRow)
                .disabled(commands.chats.checking || commands.chats.submitting)
        } else if !submitted && !message.isEmpty {
            Button("重新加载") { loadRevision += 1 }.buttonStyle(.corptieActionRow)
        }
    }

    private var sources: [PadOutlineDevice] {
        let devices = workbench?.devices ?? target.map { [$0] } ?? []
        return devices.filter { primary.includesDevice($0.device.id) && (parent == nil || $0 === target) }
    }

    private func botChoices(_ source: PadOutlineDevice, host: CreationHostOption) -> [CreationBotOption] {
        let store = source.controls
        if host.id != hostID || awaitingProject {
            return store.roleIDs.compactMap { id in
                guard let name = store.roleNames[id] else { return nil }
                return CreationBotOption(host: host, roleID: id, name: name, avatar: store.roleAvatars[id])
            }
        }
        let available = roles
        var items = available.map { item in
            CreationBotOption(host: host, roleID: item.id,
                name: store.roleNames[item.id] ?? item.name, avatar: store.roleAvatars[item.id])
        }
        if projectID != nil, loadedScope == scope {
            let allowed = Set(available.map(\.id))
            for id in store.roleIDs where !allowed.contains(id) {
                guard let name = store.roleNames[id] else { continue }
                items.append(.init(host: host, roleID: id, name: name,
                                   avatar: store.roleAvatars[id], issue: PadL10n("此项目不可用")))
            }
        }
        return items
    }

    private var destinationControls: some View {
        var hosts: [CreationHostOption] = []
        var choices: [CreationBotOption] = []
        for source in sources {
            let host = CreationHostOption(id: source.id.uuidString, device: source.titleDevice,
                issue: source.ready ? nil : PadL10n("设备暂不可用"))
            hosts.append(host)
            choices.append(contentsOf: botChoices(source, host: host))
        }
        let requested: String? = awaitingProject ? destination.requestedRoleID : roleID
        let selected = choices.first { $0.host.id == hostID && $0.roleID == requested }?.id
        let changeHost: ((String) -> Void)?
        if parent == nil { changeHost = { id in switchHost(id) } } else { changeHost = nil }
        let controls = ConversationCreationDestination(roles: choices, id: \CreationBotOption.id,
            name: \CreationBotOption.name, selected: selected, hosts: hosts, hostID: hostID,
            selectHost: changeHost, hostForRole: { $0.host }, roleIssue: { $0.issue },
            select: { option in chooseBot(option) }, avatar: { option, size in
                PadRoleAvatar(roleID: option.roleID, reference: option.avatar, size: size)
            }, project: { projectButton })
        return controls.id(loadRevision).disabled(submitted || importer.importing)
    }

    private var projectButton: some View {
        let title = project?.projectTitle ?? selectedTitle ?? ClientProjectTitle(PadL10n("选择项目"))
        return CreationProjectButton(title, presented: $choosingProject)
            .disabled(parent != nil)
            .conversationCard(isPresented: $choosingProject, above: true, alignLeading: true) {
                projectChoices.disabled(submitted)
                    .frame(idealWidth: 360, maxWidth: 360, idealHeight: 420, maxHeight: 420)
            }
    }

    private var projectChoices: some View {
        let choices = sources.filter(\.ready).map { source in
            DeviceProjectGroup(id: source.device.id, name: source.device.name, route: source.connection,
                items: source.workspace.projects, cursor: nil) { _, cursor in
                let api = ClientInventory(transport: try await source.connection.transport())
                return (source.connection, try await api.projects(cursor: cursor))
            } choose: { device, item in select(device, item.id, item.projectTitle, item.inventoryProject) }
        }
        return ConversationProjectPicker(devices: choices, selectedDevice: connection.serverID,
            selectedProject: projectID, create: { choosingProject = false; addingProject = true },
            chat: { select(connection, nil, nil) })
            .id(primary.automationNotificationScope)
    }

    private func switchHost(_ host: String) {
        var next = destination
        next.selectHost(host)
        guard next != destination else { return }
        apply(next)
    }

    private func chooseBot(_ option: CreationBotOption) {
        guard !submitted else { return }
        var next = destination
        next.selectRole(option.roleID, on: option.host.id)
        if next.hostID != hostID {
            apply(next)
        } else if next.hostID == option.host.id {
            editedTarget = next
            if taskState == nil { chatRole = option.roleID }
            else {
                taskState?.draft.roleID = option.roleID
            }
        }
    }

    private func select(_ device: PadConnection, _ id: String?, _ title: ClientProjectTitle?, _ snapshot: ClientProject? = nil) {
        guard let source = sources.first(where: { $0.connection === device }) else {
            issue = PadL10n("所选设备暂不可用，请重新选择。")
            return
        }
        var next = destination
        next.selectProject(id, on: source.id.uuidString)
        choosingProject = false
        guard next != destination else { return }
        apply(next, title: title, snapshot: snapshot)
    }

    private func apply(_ next: CreationTarget, title: ClientProjectTitle? = nil, snapshot: ClientProject? = nil) {
        guard !submitted, parent == nil,
              let source = sources.first(where: { $0.id.uuidString == next.hostID }), source.ready else {
            issue = PadL10n("所选设备暂不可用，请重新选择。")
            return
        }
        choosingProject = false
        taskState = nil
        chat = nil
        chatRole = ""
        chatSettings = nil
        loadedScope = nil
        selection = .init()
        models = nil
        permission = nil
        target = source
        editedTarget = next
        selectedTitle = title
        selectedProject = snapshot
        projectID = next.projectID
        loadRevision += 1
    }

    // Directory pushes can change membership while the composer is open.
    // Retain the edited model, permission and draft for this exact destination.
    private func refreshRoles() async {
        let device = connection, revision = loadRevision
        refreshingRoles = true
        defer { if revision == loadRevision, !Task.isCancelled { refreshingRoles = false } }
        if let state = taskState {
            guard state.pending == nil else { return }
            state.draft.roleID = destination.requestedRoleID ?? ""
            await state.loadOptions(device, refresh: true)
        } else if chat != nil {
            do {
                let catalog = try await ClientSessionAPI(transport: device.transport()).chatCreationOptions()
                guard !Task.isCancelled, device === connection, revision == loadRevision, !submitted else { return }
                chat = catalog
                chatRole = destination.resolvedRole(in: catalog.roles, defaultRoleID: catalog.defaultRoleId) ?? ""
            } catch {
                guard !Task.isCancelled, device === connection, revision == loadRevision else { return }
                loadedScope = nil
                issue = PadConnection.explain(error)
            }
        }
    }

    private func load() async {
        guard !submitted else { return }
        refreshingRoles = false
        if awaitingProject {
            loading = false
            loadedScope = nil
            issue = ""
            return
        }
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
            if let workbench, let source = self.target, !workbench.contains(source) { return }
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
                let state = PadTaskCreationState(projectID: projectID, connection: device, forConversation: true)
                taskState = state
                if state.pending != nil, state.result == nil {
                    await state.reconcile(device)
                    guard !Task.isCancelled, device === connection, state === taskState else { return }
                }
                if state.result != nil { state.startAnother() }
                guard state.pending == nil else { return }
                state.selectParent(parent)
                if !state.restoreDetailsIfAvailable() {
                    state.draft.title = "新任务_" + UUID().uuidString.prefix(6)
                }
                state.draft.roleID = destination.requestedRoleID ?? ""
                await state.loadOptions(device)
                guard !Task.isCancelled, state === taskState, state.matches(device) else { return }
                let id = state.draft.providerID
                guard !id.isEmpty else {
                    if state.notice.isEmpty { issue = PadL10n("没有可用的 BOT 或执行引擎。") }
                    return
                }
                if state.options?.providerId != id,
                   state.options?.providers.first(where: { $0.id == id })?.supportsModels == true {
                    await state.loadOptions(device)
                }
                guard !Task.isCancelled, state === taskState, state.matches(device), let options = state.options else { return }
                let saved = parent == nil ? options.taskDefaults : options.childTaskDefaults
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
                else if provider == nil { issue = PadL10n("没有可用的 BOT 或执行引擎。") }
                else if parent != nil, options.taskHierarchyCapabilities?.supportsChildCreation != true {
                    issue = PadL10n("父会话已变化或无法再创建子会话，请返回项目重新选择。")
                }
            } else {
                let api = ClientSessionAPI(transport: try await device.transport())
                let options = try await api.chatCreationOptions()
                guard !Task.isCancelled, device === connection, revision == loadRevision, target == scope else { return }
                chat = options
                chatRole = destination.resolvedRole(in: options.roles, defaultRoleID: options.defaultRoleId) ?? ""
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
            projectName: project?.displayName ?? selectedTitle?.plainText ?? taskState?.options?.project.name,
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
