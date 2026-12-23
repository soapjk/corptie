import SwiftUI
import CorptieClientCore
import CorptieConversation

/// Dialogs and sheets for touch-based Project / Task management actions.
enum PadEntityRoute: Identifiable {
    case createChat(roleID: String?)
    case createProject
    case editProject(ClientProject)
    case renameTask(ClientWorkerSession, ClientSession?)
    case editTask(ClientWorkerSession)
    case deleteTask(ClientWorkerSession, reason: String? = nil)
    case deleteProject(ClientProject)

    var id: String {
        switch self {
        case .createChat(let id): return "create-chat-" + (id ?? "")
        case .createProject: return "create-project"
        case .editProject(let project): return "edit-project-\(project.id)"
        case .renameTask(let t, let session): return "rename-task-\(session?.id ?? t.id)"
        case .editTask(let t): return "edit-task-\(t.id)"
        case .deleteTask(let t, _): return "delete-task-\(t.id)"
        case .deleteProject(let project): return "delete-project-\(project.id)"
        }
    }
}

struct PadCreateChatSheet: View {
    let connection: PadConnection
    let commands: PadEntityCommandState
    var initialRoleID: String? = nil
    var onSubmitted: (() -> Void)? = nil
    @Environment(\.dismiss) private var dismiss
    @State private var title = ""
    @State private var roleID = ""
    @State private var providerID = ""
    @State private var options: ClientChatCreationOptions?
    @State private var loading = false
    @State private var error: String?

    private var canCreate: Bool {
        guard let options else { return false }
        let name = title.trimmingCharacters(in: .whitespacesAndNewlines)
        return connection.connected && !commands.isBusy && !loading && EntityTitlePolicy.isValid(title) && name.utf16.count <= 512
            && options.roles.contains(where: { $0.id == roleID })
            && options.providers.contains(where: { $0.id == providerID && $0.available })
    }

    var body: some View {
        NavigationStack {
            Form {
                Section("Chat") {
                    TextField("标题", text: $title)
                        .accessibilityIdentifier("create-chat-title")
                    Text(EntityTitlePolicy.guidance).font(.caption).foregroundStyle(.secondary)
                }
                if let options {
                    Section("执行配置") {
                        Picker("BOT", selection: $roleID) {
                            if roleID.isEmpty { Text("选择 BOT").tag("") }
                            ForEach(options.roles) { Text($0.name).tag($0.id) }
                        }
                        .corptiePickerStyle()
                        if roleID.isEmpty, initialRoleID != nil, !options.roles.isEmpty {
                            Text("此 BOT 已不可用，请重新选择。").foregroundStyle(.secondary)
                        }
                        Picker("Provider", selection: $providerID) {
                            ForEach(options.providers.filter(\.available)) { Text($0.name).tag($0.id) }
                        }
                        .corptiePickerStyle()
                        if options.roles.isEmpty || !options.providers.contains(where: \.available) {
                            Text("暂无可用的 BOT 或 Provider，请先在 Mac 上配置。")
                                .foregroundStyle(.secondary)
                        }
                    }
                } else if loading { ProgressView("加载创建选项…") }
                if let error {
                    Section {
                        Text(error).foregroundStyle(.red)
                        Button("重试") { Task { await loadOptions() } }.corptieFormRow().disabled(loading)
                    }
                }
                if !commands.notice.isEmpty {
                    Section {
                        Text(commands.notice).font(.footnote)
                        if commands.pending?.kind == "chat_create" {
                            Button("核对创建结果") { Task { await commands.reconcile(connection) } }
                                .corptieFormRow()
                                .disabled(commands.checking || commands.submitting)
                        }
                    }
                }
            }
            .disabled(commands.submitting)
            .navigationTitle("新建 Chat")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() }.buttonStyle(.corptieInline) }
                ToolbarItem(placement: .confirmationAction) {
                    Button(commands.submitting ? PadL10n("创建中…") : PadL10n("创建")) { Task { await create() } }
                        .buttonStyle(.corptieInline)
                        .disabled(!canCreate)
                        .accessibilityIdentifier("create-chat-submit")
                }
            }
            .task { await loadOptions() }
            .onChange(of: commands.outcome) { _, outcome in
                if outcome?.pending.kind == "chat_create", outcome?.status == "completed" { dismiss() }
            }
        }
        .interactiveDismissDisabled(commands.submitting)
    }

    private func loadOptions() async {
        guard !loading else { return }
        loading = true; error = nil
        defer { loading = false }
        do {
            let next = try await ClientSessionAPI(transport: connection.transport()).chatCreationOptions()
            guard !Task.isCancelled else { return }
            options = next
            roleID = next.initialRoleID(requested: roleID.isEmpty ? initialRoleID : roleID) ?? ""
            if !next.providers.contains(where: { $0.id == providerID && $0.available }) {
                providerID = next.preferredProvider ?? ""
            }
        } catch is CancellationError { return }
        catch let failure as ClientServiceFailure where ["CAPABILITY_UNSUPPORTED", "ROUTE_NOT_AVAILABLE"].contains(failure.code) {
            error = "此 Mac 服务端尚未支持新建 Chat，请更新服务端后重试。"
        } catch { if !Task.isCancelled { self.error = PadConnection.explain(error) } }
    }

    private func create() async {
        guard canCreate else { return }
        let name = title.trimmingCharacters(in: .whitespacesAndNewlines)
        let agent = roleID, provider = providerID
        if initialRoleID != nil { dismiss(); onSubmitted?() }
        let receipt = await commands.run(connection, target: .chats, kind: "chat_create", label: "新建 Chat") { api, requestID in
            try await api.createChat(ClientChatCreation(requestId: requestID, title: name, roleId: agent, providerId: provider))
        }
        if initialRoleID != nil {
            let success = receipt?.status == "completed"
            PadOperationNotifications.shared.complete(.init(category: .environment,
                outcome: success ? .succeeded : receipt?.status == "rejected" ? .failed : .unconfirmed, name: "新建会话",
                summary: success ? name : commands.notice))
        } else if receipt?.status == "completed" { dismiss() }
    }
}

struct PadCreateProjectSheet: View {
    let connection: PadConnection
    let commands: PadEntityCommandState
    var onCreated: ((PadConnection, String, ClientProjectTitle) -> Void)? = nil
    @Environment(\.dismiss) private var dismiss
    @State private var target: PadConnection?
    @State private var name = PadProjectNameDraft()
    @State private var gitState = ProjectGitCreationState()
    @State private var description = ""
    @State private var selectedRoles: Set<String> = []
    @State private var directory: String?
    @State private var browsing = false
    @State private var options: ClientProjectCreationOptions?
    @State private var error: String?
    @State private var loading = false
    @State private var retry = 0
    @State private var loadedHost: [String]?
    @State private var submitted = false

    private var host: PadConnection { target ?? connection }
    private var journal: PadEntityCommandState { target?.projectCommands() ?? commands }
    private var hostName: String { host.connectedCloudMacName ?? host.address }
    private var hostKey: [String] { [host.serverID, host.address, host.deviceID ?? "", String(retry)] }
    private var gitSource: ProjectGitCreationState.Source? {
        directory.map { .init(device: "\(host.serverID)|\(host.address)|\(host.deviceID ?? "")", location: .directory($0)) }
    }
    private var canCreate: Bool {
        options != nil && loadedHost == hostKey && name.canSubmit && host.connected && journal.matches(host)
            && connection.includesDevice(host.serverID)
            && !selectedRoles.isEmpty && !journal.isBusy && !submitted
            && (options?.directoryBrowsing != true || directory != nil) && gitState.isReady(for: gitSource)
    }

    var body: some View {
        NavigationStack {
            Form {
                Section("所在设备") {
                    Menu {
                        if connection.showsCurrentDevice {
                            Button(connection.connectedCloudMacName ?? connection.address) { switchHost(nil) }
                        }
                        if onCreated != nil {
                            ForEach(PadProjectHost.alternatives(to: connection, forCreation: true)) { item in
                                Button(item.name) { switchHost(item.resolve()) }
                            }
                        }
                    } label: {
                        Label { Text(hostName) } icon: {
                            DeviceBadge(id: PadWorkspaceDevice.key(host.serverID), icon: host.currentHostIcon, side: 20)
                        }.lineLimit(1)
                    }
                    .corptieIconMenuStyle().corptieFormRow()
                    .disabled(onCreated == nil || connection.additionalHost)
                    if loading { ProgressView("正在加载创建选项…") }
                    if let error {
                        Text(error).foregroundStyle(.red)
                        Button("重试") { retry += 1 }.corptieFormRow()
                    }
                    if options?.directoryBrowsing == true {
                        Button { browsing = true } label: {
                            if let directory { DirectoryPathLabel(directory).lineLimit(1) }
                            else { Label("选择项目目录", systemImage: "folder") }
                        }
                        .corptieFormRow()
                    }
                }
                .disabled(journal.isBusy || submitted)
                if let gitSource {
                    ProjectGitCreationFields(source: gitSource, state: $gitState) {
                        guard host.connected, journal.matches(host), self.gitSource == gitSource else {
                            throw ClientConnectionError.invalidCredential
                        }
                        return ClientProjectGitAPI(transport: try await host.transport())
                    }
                    .disabled(journal.isBusy || submitted)
                }
                Section("项目") {
                    TextField(PadL10n("名称（可选）"), text: $name.value, prompt: name.suggestion.isEmpty ? Text(PadL10n("名称（可选）")) : Text(verbatim: name.suggestion))
                    Text(EntityTitlePolicy.guidance).font(.caption).foregroundStyle(.secondary)
                    TextField("描述（可选）", text: $description, axis: .vertical)
                }
                .disabled(journal.isBusy || submitted)
                if let options {
                    Section("参与 BOT（至少选择一个）") {
                        if options.roles.isEmpty { Text("请先在目标设备配置 BOT。").foregroundStyle(.secondary) }
                        ForEach(options.roles) { agent in
                            Toggle(agent.name, isOn: Binding(get: { selectedRoles.contains(agent.id) }, set: {
                                if $0 { selectedRoles.insert(agent.id) } else { selectedRoles.remove(agent.id) }
                            }))
                        }
                    }
                    .disabled(journal.isBusy || submitted)
                }
                if !journal.notice.isEmpty { Text(journal.notice).font(.footnote) }
                if journal.pending?.kind == "project_create" {
                    Button("核对创建结果") { Task { await journal.reconcile(host) } }
                        .corptieFormRow()
                        .disabled(journal.checking || journal.submitting || !host.connected)
                }
            }
            .disabled(journal.submitting)
            .navigationTitle("新建项目")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() }.buttonStyle(.corptieInline).disabled(journal.submitting) }
                ToolbarItem(placement: .confirmationAction) {
                    Button("创建") { create() }.buttonStyle(.corptiePrimary)
                        .disabled(!canCreate)
                }
            }
            .sheet(isPresented: $browsing) {
                PadProjectDirectoryPicker(connection: host, roots: options?.directoryRoots ?? [], initial: directory) { path in
                    if directory != path { gitState = .init() }
                    directory = path
                    name.selectDirectory(path, defaultName: gitState.defaultName(for: gitSource))
                }
            }
            .onChange(of: gitState.defaultName(for: gitSource)) { _, suggestion in
                if let suggestion { name.selectDirectory(directory, defaultName: suggestion) }
            }
            .task(id: hostKey) {
                guard loadedHost != hostKey else { return }
                if target == nil, onCreated != nil, !connection.showsCurrentDevice {
                    guard let first = PadProjectHost.alternatives(to: connection, forCreation: true).first else {
                        error = "没有可用于新建项目的设备。"
                        return
                    }
                    switchHost(first.resolve())
                    return
                }
                await loadOptions(host)
            }
            .task(id: journal.pending?.requestID) {
                guard target != nil, journal.pending != nil else { return }
                do { try await Task.sleep(for: .seconds(3)) } catch { return }
                await journal.reconcile(host)
            }
            .onChange(of: journal.outcome) { _, outcome in
                guard submitted, outcome?.pending.kind == "project_create" else { return }
                submitted = false
                guard outcome?.status == "completed", let id = outcome?.result?.projectId else { return }
                let title = outcome?.result?.name ?? name.submittedName
                onCreated?(host, id, ClientProjectTitle(title, maintenanceBranch: outcome?.result?.maintenanceBranch,
                    maintenanceBranchIsMain: outcome?.result?.maintenanceBranchIsMain))
                dismiss()
            }
        }
        .interactiveDismissDisabled(journal.submitting)
    }

    private func switchHost(_ next: PadConnection?) {
        guard (next ?? connection).serverID != host.serverID, !submitted else { return }
        target = next
        resetOptions()
    }

    private func resetOptions() {
        options = nil
        loadedHost = nil
        directory = nil
        gitState = .init()
        name.selectDirectory(nil)
        selectedRoles.removeAll()
        error = nil
    }

    private func loadOptions(_ device: PadConnection) async {
        resetOptions()
        loading = true
        defer { if !Task.isCancelled { loading = false } }
        await device.connectIfNeeded()
        guard !Task.isCancelled else { return }
        guard device.connected else { error = "无法连接设备。" + device.lanConnectionNotice; return }
        do {
            let value = try await ClientSessionAPI(transport: device.transport()).projectCreationOptions()
            guard !Task.isCancelled, device === host, journal.matches(device) else { return }
            options = value
            loadedHost = hostKey
        } catch { if !Task.isCancelled { self.error = PadConnection.explain(error) } }
    }

    private func create() {
        guard canCreate else { return }
        let device = host, state = journal
        let title = name.creationName(legacy: gitState.usesLegacyCreation(for: gitSource))
        let maintenance = gitState.maintenance(for: gitSource)
        let path = directory, detail = description, roles = selectedRoles.sorted()
        let previous = state.outcome
        submitted = true
        Task {
            await state.run(device, target: .project("new"), kind: "project_create", label: "新增项目") { api, requestID in
                try await api.createProject(ClientProjectCreation(requestId: requestID, name: title,
                    description: detail, contributorRoleIds: roles, directoryPath: path, maintenance: maintenance))
            }
            if state.pending == nil && state.outcome == previous { submitted = false }
        }
    }
}

private struct PadProjectDirectoryPicker: View {
    let connection: PadConnection
    let roots: [String]
    let initial: String?
    let choose: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var listing: ClientProjectDirectory?
    @State private var input = ""
    @State private var loading = false
    @State private var error: String?

    var body: some View {
        NavigationStack {
            List {
                Section(connection.connectedCloudMacName ?? connection.address) {
                    if roots.count > 1 {
                        Menu("选择起始目录") {
                            ForEach(roots, id: \.self) { path in Button(path) { open(path) } }
                        }
                        .menuStyle(.button).corptieFormRow()
                    }
                    TextField("目标主机上的绝对路径", text: $input)
                        .textInputAutocapitalization(.never).autocorrectionDisabled()
                        .onSubmit { open(input) }
                    Button("打开目录") { open(input) }.corptieFormRow()
                    if let error { Text(error).foregroundStyle(.red) }
                    if loading { ProgressView("正在读取目录…") }
                }
                if let listing {
                    DirectoryPathLabel(listing.path).lineLimit(1)
                    if !loading, error == nil, input == listing.path, let restriction = listing.gitRestriction {
                        ProjectDirectoryRestrictionView(restriction, browse: open)
                    }
                    if let parent = listing.parent { Button("上一级") { open(parent) }.corptieFormRow() }
                    ForEach(listing.directories, id: \.self) { child in
                        Button { open((listing.path as NSString).appendingPathComponent(child)) } label: {
                            Label(child, systemImage: "folder").lineLimit(1)
                        }
                        .corptieFormRow()
                    }
                }
            }
            .disabled(loading)
            .navigationTitle("选择项目目录")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() }.buttonStyle(.corptieInline) }
                ToolbarItem(placement: .confirmationAction) {
                    Button("选择此目录") { if let listing { choose(listing.path); dismiss() } }
                        .buttonStyle(.corptieInline)
                        .disabled(loading || listing?.canSelect(input: input) != true || error != nil)
                }
            }
            .task { await browse(initial) }
        }
    }

    private func open(_ path: String) { Task { await browse(path.isEmpty ? nil : path) } }

    private func browse(_ path: String?) async {
        guard !loading else { return }
        loading = true
        defer { loading = false }
        do {
            let value = try await ClientSessionAPI(transport: connection.transport()).browseProjectDirectory(path, checkProjectRoot: true)
            listing = value
            input = value.path
            error = nil
        } catch { self.error = PadConnection.explain(error) }
    }
}

struct PadEditProjectSheet: View {
    let connection: PadConnection
    let commands: PadEntityCommandState
    let project: ClientProject
    let onBranchChanged: (ClientProjectBranch) -> Void
    let onFinished: () -> Void
    @State private var name: String
    @State private var projectDescription: String
    @State private var submitting = false
    @State private var commandNotice: String?
    @State private var localState: ClientProjectLocalState?
    @State private var supportsLocalState = false
    @Environment(\.dismiss) private var dismiss

    init(connection: PadConnection, commands: PadEntityCommandState, project: ClientProject,
         onBranchChanged: @escaping (ClientProjectBranch) -> Void = { _ in }, onFinished: @escaping () -> Void) {
        self.connection = connection
        self.commands = commands
        self.project = project
        self.onBranchChanged = onBranchChanged
        self.onFinished = onFinished
        _name = State(initialValue: project.name)
        _projectDescription = State(initialValue: project.description ?? "")
    }

    var body: some View {
        NavigationStack {
            Form {
                Section("项目名称") {
                    TextField("名称", text: $name)
                }
                Section("项目描述") {
                    TextField("描述", text: $projectDescription, axis: .vertical).lineLimit(2...6)
                }
                Section {
                    let scope = "\(connection.serverID)|\(connection.address)"
                    ProjectGitSettingsButton(projectID: project.id, name: project.name, branch: project.maintenanceBranch) {
                        guard commands.matches(connection) else { throw ClientConnectionError.invalidCredential }
                        guard connection.connected else { throw URLError(.notConnectedToInternet) }
                        let transport = try await connection.transport()
                        guard commands.matches(connection) else { throw ClientConnectionError.invalidCredential }
                        return ClientProjectGitAPI(transport: transport)
                    } completion: { event, branch in
                        guard commands.matches(connection) else { return }
                        PadOperationNotifications.shared.complete(event, expectedScope: scope)
                        if let branch { onBranchChanged(branch) }
                    }
                    .id([connection.serverID, connection.address, connection.deviceID ?? "", project.id])
                    .disabled(submitting || commands.isBusy || !commands.matches(connection))
                }
                if supportsLocalState {
                    Section("本地目录") {
                        Text(LocalizedStringKey(localState?.titleKey ?? "正在检查本地目录…"))
                            .font(.footnote).foregroundStyle(.secondary)
                        Button("修复本地目录") {
                            submitting = true
                            let expectedScope = "\(connection.serverID)|\(connection.address)"
                            dismiss()
                            Task { @MainActor in
                                let receipt = await commands.run(connection, target: .project(project.id),
                                    kind: ClientProjectCommand.repairLocalState.kind, label: "修复本地目录") { api, requestID in
                                    try await api.projectCommand(projectId: project.id, command: .repairLocalState,
                                        body: ClientEntityRequest(requestId: requestID))
                                }
                                let outcome: OperationNotificationOutcome = receipt?.status == "completed" ? .succeeded
                                    : receipt?.status == "rejected" ? .failed : .unconfirmed
                                PadOperationNotifications.shared.complete(.init(category: .environment,
                                    outcome: outcome, name: "修复本地目录"), expectedScope: expectedScope)
                                if receipt?.status == "completed" { onFinished() }
                            }
                        }
                        .corptieFormRow()
                        .disabled(localState?.isReady == true || submitting || commands.isBusy)
                        .accessibilityIdentifier("project.local-state.repair")
                    }
                }
                if let commandNotice {
                    Section {
                        Text(commandNotice).font(.footnote).foregroundStyle(.red)
                    }
                }
            }
            .navigationTitle("编辑项目")
            .task(id: project.id) {
                do {
                    let api = ClientSessionAPI(transport: try await connection.transport())
                    let management = try await api.projectManagement(projectId: project.id)
                    guard !Task.isCancelled else { return }
                    supportsLocalState = connection.supportsHostManagement && management.actions.repairLocalState?.available == true
                    if supportsLocalState { localState = try await api.projectLocalState(projectId: project.id) }
                } catch { /* Unsupported hosts keep the existing editing UI. */ }
            }
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }.buttonStyle(.corptieInline)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") {
                        submitting = true
                        commandNotice = nil
                        Task {
                            let title = name.trimmingCharacters(in: .whitespacesAndNewlines)
                            let detail = projectDescription == (project.description ?? "") ? nil : projectDescription
                            let receipt = await commands.run(connection, target: .project(project.id), kind: "project_update", label: "编辑项目") { api, requestID in
                                let update = ClientProjectUpdate(requestId: requestID,
                                    name: title == project.name ? nil : title, description: detail)
                                return try await api.projectCommand(projectId: project.id, command: .update, body: update)
                            }
                            submitting = false
                            if receipt?.status == "completed" {
                                onFinished()
                                dismiss()
                            } else if !commands.notice.isEmpty {
                                commandNotice = commands.notice
                            }
                        }
                    }
                    .buttonStyle(.corptiePrimary)
                    .disabled(submitting || commands.isBusy || !EntityTitlePolicy.isValid(name)
                        || (name.trimmingCharacters(in: .whitespacesAndNewlines) == project.name
                            && projectDescription == (project.description ?? "")))
                }
            }
        }
    }
}

struct PadRenameTaskSheet: View {
    let connection: PadConnection
    let commands: PadEntityCommandState
    let session: ClientSession?
    let task: ClientWorkerSession
    let onFinished: () -> Void
    @State private var title: String
    @State private var autoTitleEnabled: Bool
    @State private var submitting = false
    @State private var commandNotice: String?
    @Environment(\.dismiss) private var dismiss

    init(connection: PadConnection, commands: PadEntityCommandState, task: ClientWorkerSession, session: ClientSession?, onFinished: @escaping () -> Void) {
        self.connection = connection
        self.commands = commands
        self.task = task
        self.session = session
        self.onFinished = onFinished
        _title = State(initialValue: session?.title ?? task.title)
        _autoTitleEnabled = State(initialValue: task.autoTitleEnabled)
    }

    var body: some View {
        NavigationStack {
            Form {
                Section("会话标题") {
                    TextField("标题", text: $title)
                    Text(EntityTitlePolicy.guidance).font(.caption).foregroundStyle(.secondary)
                    Toggle("自动更新会话标题", isOn: $autoTitleEnabled)
                }
                if let commandNotice {
                    Section {
                        Text(commandNotice).font(.footnote).foregroundStyle(.red)
                    }
                }
            }
            .navigationTitle("重命名会话")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }.buttonStyle(.corptieInline)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") {
                        submitting = true
                        commandNotice = nil
                        Task {
                            let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
                            let receipt = await commands.run(connection, target: .task(task.logicalSessionId ?? task.id), kind: "task_update", label: "重命名会话") { api, requestID in
                                var req = ClientWorkerSessionUpdate(requestId: requestID)
                                if title != (session?.title ?? task.title) { req.title = trimmed; req.titleSessionId = task.logicalSessionId }
                                req.autoTitleEnabled = autoTitleEnabled
                                return try await api.workerSessionCommand(logicalSessionID: task.logicalSessionId, command: .update, body: req)
                            }
                            submitting = false
                            if receipt?.status == "completed" {
                                onFinished()
                                dismiss()
                            } else if !commands.notice.isEmpty {
                                commandNotice = commands.notice
                            }
                        }
                    }
                    .buttonStyle(.corptiePrimary)
                    .disabled(submitting || commands.isBusy || (title != (session?.title ?? task.title) && !EntityTitlePolicy.isValid(title)))
                }
            }
        }
    }
}

struct PadEditTaskSheet: View {
    private struct RoleChoice: Identifiable { let id: String; let name: String }
    let connection: PadConnection
    let commands: PadEntityCommandState
    let task: ClientWorkerSession
    let detailDefinition: ClientInspectorValue?
    let detailScope: ClientDetailActionScope?
    let detailSessionID: String?
    private let roleChoices: [RoleChoice]
    let onFinished: () -> Void
    @State private var title: String
    @State private var priority: String
    @State private var mainRoleID: String
    @State private var management: ClientWorkerSessionManagement?
    @State private var submitting = false
    @State private var commandNotice: String?
    @Environment(\.dismiss) private var dismiss

    init(connection: PadConnection, commands: PadEntityCommandState, task: ClientWorkerSession,
         detailDefinition: ClientInspectorValue? = nil, detailScope: ClientDetailActionScope? = nil,
         detailSessionID: String? = nil, onFinished: @escaping () -> Void) {
        self.connection = connection
        self.commands = commands
        self.task = task
        self.detailDefinition = detailDefinition; self.detailScope = detailScope; self.detailSessionID = detailSessionID
        self.onFinished = onFinished
        var seen = Set<String>()
        roleChoices = (detailDefinition?["agents"].items ?? []).compactMap { value in
            guard let id = value["id"].text, id != detailDefinition?["mainAgentId"].text, seen.insert(id).inserted else { return nil }
            return RoleChoice(id: id, name: value["name"].text ?? id)
        }
        _title = State(initialValue: detailDefinition?["title"].text ?? task.title)
        _priority = State(initialValue: detailDefinition?["priority"].text ?? "medium")
        _mainRoleID = State(initialValue: detailDefinition?["mainAgentId"].text ?? "")
    }
    private var detailHasChanges: Bool {
        guard let definition = detailDefinition else { return true }
        return title.trimmingCharacters(in: .whitespacesAndNewlines) != (definition["title"].text ?? task.title)
            || priority != (definition["priority"].text ?? "medium") || mainRoleID != (definition["mainAgentId"].text ?? "")
    }

    var body: some View {
        NavigationStack {
            Form {
                Section("会话信息") {
                    TextField("标题", text: $title)
                }
                if let definition = detailDefinition {
                    Section("执行设置") {
                        Picker("优先级", selection: $priority) {
                            ForEach(["low", "medium", "high", "urgent"], id: \.self) { Text($0).tag($0) }
                        }
                        .corptiePickerStyle()
                        Picker("BOT", selection: $mainRoleID) {
                            Text("保留当前设置").tag(definition["mainAgentId"].text ?? "")
                            ForEach(roleChoices) { agent in Text(agent.name).tag(agent.id) }
                        }
                        .corptiePickerStyle()
                    }
                    if management == nil { Section { Text("正在核验会话编辑能力").font(.footnote) } }
                }
                if let commandNotice {
                    Section {
                        Text(commandNotice).font(.footnote).foregroundStyle(.red)
                    }
                }
            }
            .navigationTitle("编辑会话")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }.buttonStyle(.corptieInline)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") {
                        submitting = true
                        commandNotice = nil
                        Task {
                            let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
                            let receipt = await commands.run(connection, target: .task(task.logicalSessionId ?? task.id), kind: "task_update", label: "编辑会话") { api, requestID in
                                if let detailScope, let detailSessionID {
                                    guard try connection.detailActionScope(sessionID: detailSessionID, negotiation: .legacy) == detailScope else {
                                        throw ClientServiceFailure(statusCode: 401, code: "INVALID_CREDENTIAL")
                                    }
                                    let current = try await api.workerSessionManagement(logicalSessionID: task.logicalSessionId)
                                    guard current.task.id == task.id, current.actions.edit.available else {
                                        throw ClientServiceFailure(statusCode: 403, code: "CAPABILITY_UNSUPPORTED")
                                    }
                                    guard try connection.detailActionScope(sessionID: detailSessionID, negotiation: .legacy) == detailScope else {
                                        throw ClientServiceFailure(statusCode: 401, code: "INVALID_CREDENTIAL")
                                    }
                                }
                                var req = ClientWorkerSessionUpdate(requestId: requestID)
                                if title != (detailDefinition?["title"].text ?? task.title) { req.title = trimmed }
                                if let definition = detailDefinition {
                                    if priority != (definition["priority"].text ?? "medium") { req.priority = priority }
                                    if mainRoleID != (definition["mainAgentId"].text ?? "") { req.mainRoleId = mainRoleID }
                                }
                                return try await api.workerSessionCommand(logicalSessionID: task.logicalSessionId, command: .update, body: req)
                            }
                            submitting = false
                            if receipt?.status == "completed" {
                                onFinished()
                                dismiss()
                            } else if !commands.notice.isEmpty {
                                commandNotice = commands.notice
                            }
                        }
                    }
                    .buttonStyle(.corptiePrimary)
                    .disabled(submitting || commands.isBusy || (title != (detailDefinition?["title"].text ?? task.title) && !EntityTitlePolicy.isValid(title))
                        || !detailHasChanges || detailDefinition != nil && management?.actions.edit.available != true)
                }
            }
        }
        .task(id: task.id) {
            guard detailDefinition != nil else { return }
            do {
                let transport = try await connection.transport()
                let current = try await ClientSessionAPI(transport: transport).workerSessionManagement(logicalSessionID: task.logicalSessionId)
                guard !Task.isCancelled, current.task.id == task.id else { return }
                if let detailScope, let detailSessionID {
                    guard try connection.detailActionScope(sessionID: detailSessionID, negotiation: .legacy) == detailScope else {
                        throw ClientServiceFailure(statusCode: 401, code: "INVALID_CREDENTIAL")
                    }
                }
                management = current
                if !current.actions.edit.available { commandNotice = current.actions.edit.reason ?? "当前凭据不具备会话编辑能力" }
            } catch { if !Task.isCancelled { commandNotice = PadConnection.explain(error) } }
        }
    }
}

struct PadDeleteTaskSheet: View {
    let connection: PadConnection
    let commands: PadEntityCommandState
    let task: ClientWorkerSession
    let cleanupReason: String?
    let onFinished: () -> Void

    @State private var plan: ClientWorkerSessionDeletionPlan?
    @State private var loading = true
    @State private var inspectError: String?
    @State private var deletionOptions = ClientWorkerSessionDeletionOptions()
    @State private var deleteWorktree = true
    @State private var artifactDisposition = "delete"
    @State private var submitting = false
    @State private var deleteNotice: String?
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Form {
                if loading {
                    HStack(spacing: 8) {
                        ProgressView().controlSize(.small)
                        Text("正在检查关联资源与风险…").font(.footnote).foregroundStyle(.secondary)
                    }
                } else if let error = inspectError {
                    Section {
                        Label(error, systemImage: "exclamationmark.triangle")
                            .font(.callout).foregroundStyle(.red)
                        Button("重试检查") {
                            Task { await loadPlan() }
                        }
                        .corptieFormRow()
                    }
                } else if let plan {
                    deletionForm(plan)
                }
            }
            .navigationTitle("删除会话")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }.buttonStyle(.corptieInline)
                        .disabled(submitting)
                }
            }
            .task { await loadPlan() }
        }
        .interactiveDismissDisabled(submitting)
    }

    @ViewBuilder
    private func deletionForm(_ plan: ClientWorkerSessionDeletionPlan) -> some View {
        let blockers = effectiveBlockers(for: plan)
        let risks = effectiveRisks(for: plan)

        Section("Task") {
            Text(task.title).font(.headline)
            if let cleanupReason = plan.conflictCleanup?.statusTitle ?? cleanupReason {
                Text(cleanupReason).font(.callout.weight(.medium)).foregroundStyle(.orange)
            }
            if plan.parentWorkerSessionId != nil {
                Text("删除此会话及其子会话；已合入父分支的代码不受影响。")
                    .font(.footnote).foregroundStyle(.secondary)
            }
            Text("删除会永久清除所有关联会话及完整会话历史，无法撤销。Worktree 和 Artifact 仅按下方选项处理。")
                .font(.footnote.weight(.semibold))
                .foregroundStyle(.red)
            if plan.associatedSessionCount > 0 {
                LabeledContent("关联会话数", value: "\(plan.associatedSessionCount)")
            }
            if !plan.artifacts.isEmpty {
                LabeledContent("关联合成物", value: "\(plan.artifacts.count) 个")
            }
        }

        if let worktree = plan.worktree {
            Section("Worktree 分支") {
                if let branch = worktree.branchName {
                    LabeledContent("分支名称", value: branch)
                }
                LabeledContent("未合并提交", value: "\(worktree.aheadOfMain) 个")
                LabeledContent("工作区未提交修改", value: worktree.dirty ? "有待保存修改" : "干净")
                Toggle("删除工作区与分支", isOn: $deleteWorktree)
            }
        }

        if !plan.artifacts.isEmpty {
            Section("Artifact 处理") {
                Picker("处理方式", selection: $artifactDisposition) {
                    Text("删除").tag("delete")
                    Text("移入项目层级").tag("project")
                    Text("留在原地").tag("retain")
                }
                .corptiePickerStyle()
                ForEach(plan.artifacts.prefix(5)) { artifact in
                    Text(artifact.title).font(.footnote).foregroundStyle(.secondary)
                }
            }
        }

        let processes = plan.blockers.flatMap { $0.processes ?? [] }
        if !processes.isEmpty {
            Section("使用工作区的进程") {
                TaskDeletionProcessDetails(processes: processes)
            }
        }
        if !blockers.isEmpty {
            Section("阻止删除的原因") {
                ForEach(blockers, id: \.code) { blocker in
                    riskLabel(blocker, color: .red, symbol: "xmark.octagon.fill")
                }
            }
        }

        if !risks.isEmpty {
            Section("可能丢失的内容") {
                if plan.parentWorkerSessionId != nil {
                    Text("可先将子分支合并到父分支，或继续强制删除。无需先将父分支发布到主分支。")
                        .font(.footnote).foregroundStyle(.secondary)
                }
                ForEach(risks, id: \.code) { risk in
                    riskLabel(risk, color: .orange, symbol: "exclamationmark.triangle.fill")
                }
            }
        }

        let visible = TaskDeletionOptionVisibility(blockerCodes: plan.blockers.lazy.map(\.code),
                                                   childCount: plan.childWorkerSessionIds?.count ?? 0)
        if visible.hasContent {
            Section("删除选项") {
                if visible.stopRunning {
                    Toggle("停止关联会话和后台工作后删除", isOn: $deletionOptions.stopRunning)
                }
                if visible.cancelStartup {
                    Toggle("中断启动后删除", isOn: $deletionOptions.cancelStartup)
                }
                if visible.deleteAssociatedWorkerSessions {
                    Toggle("一并删除共用 Worktree 的关联任务", isOn: $deletionOptions.deleteAssociatedWorkerSessions)
                    ForEach(plan.associatedWorkerSessionIds ?? [], id: \.self) { Text($0).font(.caption) }
                }
                if visible.cancelIntegration {
                    Toggle("取消占用的集成作业后删除", isOn: $deletionOptions.cancelIntegration)
                }
                if visible.childCount > 0 {
                    Text("将级联删除 \(visible.childCount) 个子会话。")
                }
            }
        }

        if deleteNotice != nil || blockers.contains(where: { $0.code == "CONFLICT_PROCESSING_ACTIVE" }) {
            Section {
                if let notice = deleteNotice {
                    Text(notice).font(.footnote).foregroundStyle(.red)
                }
                Button("重新检查删除条件") {
                    Task { await loadPlan() }
                }
                .corptieFormRow()
                .disabled(submitting || commands.isBusy)
            }
        }

        Section {
            if visible.stopBackground {
                Button(role: .destructive) {
                    executeDeletion(plan: plan, force: true, stopBackground: true)
                } label: {
                    Text("停止后台进程并删除").fontWeight(.semibold).frame(maxWidth: .infinity)
                }
                .corptieFormRow()
                .disabled(submitting || commands.isBusy || blockers.contains { !["SESSION_BUSY", "TASK_BACKGROUND_WORK_RUNNING"].contains($0.code) })
            }
            Button(role: .destructive) {
                executeDeletion(plan: plan, force: true)
            } label: {
                (plan.recoveryAvailable == true ? Text(PadL10n("继续清理")) : Text(PadL10n("删除会话")))
                    .fontWeight(.semibold).frame(maxWidth: .infinity)
            }
            .corptieFormRow()
            .disabled(submitting || commands.isBusy || !blockers.isEmpty)
        }
    }

    private func effectiveBlockers(for plan: ClientWorkerSessionDeletionPlan) -> [ClientWorkerSessionDeletionPlan.Risk] {
        plan.blockers.filter { (deleteWorktree || TaskDeletionConfirmationPolicy.isTaskLevelBlocker($0.code)) && !deletionOptions.resolves($0.code) }
    }

    private func effectiveRisks(for plan: ClientWorkerSessionDeletionPlan) -> [ClientWorkerSessionDeletionPlan.Risk] {
        deleteWorktree ? plan.risks : []
    }

    private func requiresForce(for plan: ClientWorkerSessionDeletionPlan) -> Bool {
        !effectiveRisks(for: plan).isEmpty
    }

    private func canForceDelete(_ plan: ClientWorkerSessionDeletionPlan) -> Bool {
        guard requiresForce(for: plan) else { return true }
        return TaskDeletionConfirmationPolicy.canForceDelete(riskCodes: plan.risks.map(\.code), branchName: plan.worktree?.branchName)
    }

    private func riskLabel(_ risk: ClientWorkerSessionDeletionPlan.Risk, color: Color, symbol: String) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Label(risk.message.isEmpty ? risk.code : risk.message, systemImage: symbol)
                .font(.footnote)
                .foregroundStyle(color)
            ForEach((risk.files ?? []).prefix(8), id: \.self) { file in
                Text(file)
                    .font(.system(.caption2, design: .monospaced))
                    .foregroundStyle(.secondary)
            }
        }
    }

    @MainActor
    private func loadPlan() async {
        loading = true
        inspectError = nil
        deleteNotice = nil
        do {
            let api = ClientSessionAPI(transport: try await connection.transport())
            let response = try await api.workerSessionDeletionPlan(logicalSessionID: task.logicalSessionId)
            guard !Task.isCancelled else { return }
            guard response.workerSessionId == task.id else { throw ClientConnectionError.invalidResponse }
            plan = response
            loading = false
        } catch is CancellationError {
            return
        } catch {
            guard !Task.isCancelled else { return }
            if let failure = error as? ClientServiceFailure {
                inspectError = PadEntityCommandState.explain(failure, label: "删除会话")
            } else {
                inspectError = PadConnection.explain(error)
            }
            loading = false
        }
    }

    private func executeDeletion(plan: ClientWorkerSessionDeletionPlan, force: Bool, stopBackground: Bool = false) {
        submitting = true
        deleteNotice = nil
        Task {
            let receipt = await commands.run(connection, target: .task(task.logicalSessionId ?? task.id), kind: "task_delete", label: "删除会话") { api, requestID in
                var request = ClientWorkerSessionDeletion(requestId: requestID)
                request.mode = force ? "force" : "safe"
                request.deleteWorktree = deleteWorktree
                request.artifactDisposition = artifactDisposition
                request.stopRunning = stopBackground || deletionOptions.stopRunning
                request.cancelStartup = deletionOptions.cancelStartup
                request.deleteAssociatedWorkerSessions = deletionOptions.deleteAssociatedWorkerSessions
                request.cancelIntegration = deletionOptions.cancelIntegration
                if force {
                    request.acknowledgeDataLoss = true
                }
                return try await api.workerSessionCommand(logicalSessionID: task.logicalSessionId, command: .delete, body: request)
            }
            submitting = false
            if receipt?.status == "completed" {
                onFinished()
                dismiss()
            } else if !commands.notice.isEmpty {
                deleteNotice = commands.notice
            }
        }
    }
}

struct PadDeleteProjectSheet: View {
    let connection: PadConnection
    let commands: PadEntityCommandState
    let project: ClientProject
    let onFinished: () -> Void

    @State private var submitting = false
    @State private var deleteNotice: String?
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Text("确定要删除项目「\(project.displayName)」吗？")
                        .font(.headline)
                    Text("删除后会永久清除该项目、头像，以及其中的所有会话和关联数据，无法撤销。如果已有会话正在删除，请稍后重试。")
                        .font(.footnote).foregroundStyle(.secondary)
                }

                if let notice = deleteNotice {
                    Section {
                        Text(notice).font(.footnote).foregroundStyle(.red)
                    }
                }

                Section {
                    Button(role: .destructive) {
                        submitting = true
                        deleteNotice = nil
                        Task {
                            let receipt = await commands.run(connection, target: .project(project.id), kind: "project_delete", label: "删除项目") { api, requestID in
                                try await api.projectCommand(projectId: project.id, command: .delete, body: ClientEntityRequest(requestId: requestID))
                            }
                            submitting = false
                            if receipt?.status == "completed" {
                                onFinished()
                                dismiss()
                            } else if !commands.notice.isEmpty {
                                deleteNotice = commands.notice
                            }
                        }
                    } label: {
                        HStack {
                            Spacer()
                            if submitting {
                                ProgressView().controlSize(.small)
                                    .padding(.trailing, 4)
                            }
                            Text("删除项目")
                                .fontWeight(.semibold)
                            Spacer()
                        }
                    }
                    .corptieFormRow()
                    .disabled(submitting || commands.isBusy)
                }
            }
            .navigationTitle("删除项目")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }.buttonStyle(.corptieInline)
                        .disabled(submitting)
                }
            }
        }
        .interactiveDismissDisabled(submitting)
    }
}
