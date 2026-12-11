import SwiftUI
import CorptieClientCore
import CorptieConversation

enum ProjectDevice: Identifiable {
    case shared(ClientSharedHost)
    case configured(SSHConnectionResource)

    var id: String {
        switch self {
        case .shared(let host): host.id.uuidString
        case .configured(let host): host.id
        }
    }

    var label: String {
        switch self {
        case .shared(let host): host.name
        case .configured(let host): host.label
        }
    }

    @MainActor static func available() async throws -> [Self] {
        if BackendClient.shared.settings == nil { await BackendClient.shared.loadSettings() }
        let base = try await DesktopSessionSync.authenticatedTransport()
        let shared = try await base.sharedHosts().filter(\.canOperate)
        let connections = try await SSHWorkspaceHTTPClient().listConnections().connections
        let registered = Set(connections.map(\.id))
        // Prefer the saved route for enrolled devices so an expired grant can be renewed.
        return (shared.filter { !registered.contains($0.connectionId ?? "") }.map(Self.shared)
            + connections.map(Self.configured)).sorted { $0.label.localizedStandardCompare($1.label) == .orderedAscending }
    }

    @MainActor func connect() async throws -> BackendTransport {
        let base = try await DesktopSessionSync.authenticatedTransport()
        switch self {
        case .shared(let host):
            return try base.workspaceTransport(to: host)
        case .configured(let host):
            guard let root = BackendClient.shared.settings?.dataRoot else { throw ClientConnectionError.invalidCredential }
            struct Grant: Decodable { let hostId: UUID }
            let data = try await LocalDeviceAdminClient.request(dataRoot: root, action: "open-desktop-host", body: ["connectionId": host.id])
            let grant = try JSONDecoder().decode(Grant.self, from: data)
            guard let target = try await base.sharedHosts().first(where: { $0.id == grant.hostId && $0.canOperate }) else {
                throw ClientConnectionError.invalidCredential
            }
            return try base.workspaceTransport(to: target)
        }
    }
}

/// All project, directory and conversation requests use the selected host's scoped transport.
struct RemoteHostProjectsView: View {
    let host: ProjectDevice
    let onBack: () -> Void
    @State private var customName: String?
    @State private var createID = UUID().uuidString
    @State private var transport: BackendTransport?
    @State private var projects: [ClientProject] = []
    @State private var tasks: [ClientTask] = []
    @State private var project: ClientProject?
    @State private var directory: ClientProjectDirectory?
    @State private var roles: [ClientTaskCreationOptions.Resource] = []
    @State private var roleID = ""
    @State private var sessionID: String?
    @State private var sessionTitle = ""
    @State private var messages: [ClientMessage] = []
    @State private var draft = ""
    @State private var taskTitle = ""
    @State private var busy = false
    @State private var errorText: String?
    @State private var sendID = UUID().uuidString

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text([host.label, project?.name, sessionID == nil ? nil : sessionTitle].compactMap { $0 }.joined(separator: " / "))
                    .font(.headline)
                Spacer()
                Button(L10n("返回")) { onBack() }.disabled(busy)
            }
            Group {
                if let sessionID { conversation(sessionID) }
                else if let project { taskList(project) }
                else if let directory { directoryPicker(directory) }
                else {
                    if projects.isEmpty && !busy && transport != nil && errorText == nil { Text(L10n("暂无项目")).foregroundStyle(.secondary) }
                    List(projects) { item in
                        Button(item.name) { run { try await loadTasks(item) } }
                    }
                    Button("从远端目录创建项目") { run { try await beginCreation() } }
                        .disabled(transport == nil)
                }
            }.disabled(busy)
            if busy { ProgressView().controlSize(.small) }
            if let errorText { Text(errorText).foregroundStyle(.red).textSelection(.enabled) }
            if transport == nil && !busy { Button("重新连接") { run { try await connect() } } }
        }
        .padding().frame(minWidth: 460, minHeight: 450)
        .task { await perform { try await connect() } }
    }

    private func directoryPicker(_ listing: ClientProjectDirectory) -> some View {
        let directoryName = (listing.path as NSString).lastPathComponent
        let projectName = customName ?? EntityTitlePolicy.generatedDefault(directoryName, fallback: "Project")
        return VStack(alignment: .leading) {
            DirectoryPathLabel(listing.path)
            if let parent = listing.parent {
                Button("上一级") { run { directory = try await api().browseProjectDirectory(parent) } }
            }
            List(listing.directories, id: \.self) { name in
                Button(name) { run {
                    directory = try await api().browseProjectDirectory((listing.path as NSString).appendingPathComponent(name))
                } }
            }
            TextField(L10n("项目名称"), text: Binding(get: { projectName }, set: { customName = $0 }))
            EntityNameValidationMessage(value: projectName)
            Picker("项目角色", selection: $roleID) {
                ForEach(roles) { Text($0.name).tag($0.id) }
            }
            HStack {
                Button("返回项目列表") { directory = nil }
                Button("使用此目录创建项目") { run {
                    let result = try await api().createProject(.init(requestId: createID,
                        name: projectName, description: "",
                        contributorRoleIds: [roleID], directoryPath: listing.path))
                    guard let id = result.entityResult?.projectId else { throw failure(result.errorCode ?? result.status) }
                    try await loadProjects()
                    guard let item = projects.first(where: { $0.id == id }) else { throw failure("找不到新建项目") }
                    directory = nil
                    try await loadTasks(item)
                } }.disabled(roleID.isEmpty || !EntityNamePolicy.isValid(projectName))
            }
        }
    }

    private func taskList(_ item: ClientProject) -> some View {
        VStack(alignment: .leading) {
            Button("返回项目列表") { project = nil }
            List(tasks) { task in
                Button(task.title) {
                    if let id = task.logicalSessionId ?? task.currentSessionId { openSession(id, title: task.title) }
                }.disabled(task.logicalSessionId == nil && task.currentSessionId == nil)
            }
            HStack {
                TextField("任务名称", text: $taskTitle)
                Button("打开新任务") { run { try await createTask(item) } }
                    .disabled(taskTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }
    }

    private func conversation(_ id: String) -> some View {
        VStack(alignment: .leading) {
            Button("返回任务列表") { sessionID = nil }
            List(messages.filter { !$0.text.isEmpty }) { message in
                VStack(alignment: .leading) {
                    Text(message.type == "userMessage" ? "我" : (message.title ?? message.type)).font(.caption).foregroundStyle(.secondary)
                    Text(message.text).textSelection(.enabled)
                }
            }
            HStack {
                TextField("给远端 Agent 发消息", text: $draft, axis: .vertical)
                ComposerSendControl(disabled: busy || draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, busy: busy) {
                    run {
                        let receipt = try await api().send(sessionId: id, requestId: sendID, text: draft)
                        guard ["accepted", "completed", "queued", "dispatched", "running"].contains(receipt.status) else {
                            throw failure(receipt.errorCode ?? receipt.status)
                        }
                        draft = ""; sendID = UUID().uuidString
                        try await refreshMessages(id)
                    }
                }
            }
        }.task(id: id) {
            while !Task.isCancelled && sessionID == id {
                do { try await refreshMessages(id); try await Task.sleep(for: .seconds(3)) }
                catch { if !Task.isCancelled { errorText = error.localizedDescription }; break }
            }
        }
    }

    @MainActor private func connect() async throws {
        transport = try await host.connect()
        try await loadProjects()
    }

    private func api() throws -> ClientSessionAPI {
        guard let transport else { throw ClientConnectionError.invalidCredential }
        return ClientSessionAPI(transport: transport)
    }

    private func loadProjects() async throws {
        guard let transport else { throw ClientConnectionError.invalidCredential }
        let inventory = ClientInventory(transport: transport)
        var items: [ClientProject] = [], cursor: String?
        repeat {
            let page = try await inventory.projects(cursor: cursor)
            items += page.items; cursor = page.nextCursor
        } while cursor != nil
        projects = items
    }

    private func loadTasks(_ item: ClientProject) async throws {
        guard let transport else { throw ClientConnectionError.invalidCredential }
        var items: [ClientTask] = [], cursor: String?
        repeat {
            let page = try await ClientInventory(transport: transport).tasks(cursor: cursor)
            items += page.items.filter { $0.projectId == item.id && !$0.archived }; cursor = page.nextCursor
        } while cursor != nil
        tasks = items; project = item
    }

    private func beginCreation() async throws {
        let options = try await api().projectCreationOptions()
        roles = options.roles
        roleID = roles.first(where: { $0.id == "assistant" })?.id ?? roles.first?.id ?? ""
        customName = nil
        createID = UUID().uuidString
        directory = try await api().browseProjectDirectory(nil)
    }

    private func createTask(_ item: ClientProject) async throws {
        guard let transport else { throw ClientConnectionError.invalidCredential }
        let path = ["client", "v1", "projects", item.id, "discussion"]
        var request = try transport.endpoint.request(path: path)
        struct Options: Decodable {
            struct Agent: Decodable { let id: String }
            struct Provider: Decodable { let id: String; let available: Bool }
            let agents: [Agent]; let providers: [Provider]; let defaultProviderId: String?
        }
        let options = try JSONDecoder().decode(Options.self, from: await transport.data(for: request).0)
        guard let agent = options.agents.first?.id,
              let provider = options.defaultProviderId ?? options.providers.first(where: { $0.available })?.id
        else { throw failure("远端项目需要可用的 Agent 和 Provider") }
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(["requestId": UUID().uuidString, "agentId": agent, "providerId": provider])
        struct Discussion: Decodable {
            struct Result: Decodable { let sessionId: String }
            let discussionResult: Result?; let status: String; let errorCode: String?
        }
        let discussion = try JSONDecoder().decode(Discussion.self, from: await transport.data(for: request).0)
        guard let source = discussion.discussionResult?.sessionId else { throw failure(discussion.errorCode ?? discussion.status) }
        let title = taskTitle
        let receipt = try await api().createTask(sourceSessionId: source, input: .init(requestId: UUID().uuidString,
            projectId: item.id, title: title, mainRoleId: agent, providerId: provider))
        guard let task = receipt.taskResult else { throw failure(receipt.errorCode ?? receipt.status) }
        taskTitle = ""
        try await loadTasks(item)
        openSession(task.logicalSessionId ?? task.sessionId, title: title)
    }

    private func openSession(_ id: String, title: String) {
        sessionTitle = title; messages = []; draft = ""; sendID = UUID().uuidString; sessionID = id
    }

    private func refreshMessages(_ id: String) async throws {
        let page = try await api().messages(sessionId: id)
        if sessionID == id && !Task.isCancelled { messages = page.items }
    }

    private func failure(_ reason: String) -> NSError {
        NSError(domain: "CorptieRemoteProject", code: 1, userInfo: [NSLocalizedDescriptionKey: reason])
    }

    private func run(_ action: @escaping @MainActor () async throws -> Void) {
        Task { await perform(action) }
    }

    @MainActor private func perform(_ action: @MainActor () async throws -> Void) async {
        guard !busy else { return }
        busy = true; errorText = nil
        defer { busy = false }
        do { try await action() } catch { errorText = error.localizedDescription }
    }
}
