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

struct RemoteProjectTarget {
    let host: ProjectDevice
    let transport: BackendTransport
    let id: String
    fileprivate(set) var name: String

    @MainActor static func create(host: ProjectDevice, route: BackendTransport, input: ClientProjectCreation) async throws -> Self {
        let receipt: ClientCommandReceipt
        do {
            receipt = try await ClientSessionAPI(transport: route).createProject(input)
        } catch let failure as ClientServiceFailure where failure.code == "PROJECT_REPOSITORY_ROOT_REQUIRED" {
            throw BackendError.coded(code: failure.code, message: L10n(ClientProjectDirectory.rootRequiredMessage))
        }
        guard receipt.requestId == input.requestId, receipt.kind == "project_create" else {
            throw ClientConnectionError.invalidResponse
        }
        guard receipt.status == "completed", let id = receipt.entityResult?.projectId, !id.isEmpty else {
            let code = receipt.errorCode ?? receipt.status
            throw BackendError.coded(code: code, message: code == "PROJECT_REPOSITORY_ROOT_REQUIRED"
                ? L10n(ClientProjectDirectory.rootRequiredMessage) : code)
        }
        let title = ClientProjectTitle.display(receipt.entityResult?.name ?? input.name,
                                               maintenanceBranch: input.maintenance?.branch)
        return .init(host: host, transport: route, id: id, name: title)
    }
}

struct ProjectDeviceMenu: View {
    let selection: ProjectDevice?
    var allowsLocal = true
    let choose: (ProjectDevice?) -> Void
    @State private var hosts: [ProjectDevice] = []
    @State private var attempt = 0
    @State private var loading = true
    @State private var failure: String?

    var body: some View {
        VStack(alignment: .leading) {
            HStack {
                Text(L10n("所在设备"))
                Menu {
                    if allowsLocal { Button(L10n("本机")) { choose(nil) } }
                    ForEach(hosts) { host in Button(host.label) { choose(host) } }
                    Divider()
                    Button(L10n("刷新")) { attempt += 1 }
                } label: {
                    Text(selection?.label ?? L10n(allowsLocal ? "本机" : "选择远端设备")).lineLimit(1)
                }
                .corptieMenuStyle()
                if loading { ProgressView().controlSize(.small) }
            }
            if let failure { Text(failure).foregroundStyle(.red).font(.caption) }
            else if !loading && hosts.isEmpty { Text(L10n("暂无可用的远端设备")).font(.caption) }
        }
        .task(id: attempt) {
            loading = true
            failure = nil
            do {
                let result = try await ProjectDevice.available()
                try Task.checkCancellation()
                hosts = result
            } catch {
                if !Task.isCancelled { failure = error.localizedDescription }
            }
            if !Task.isCancelled { loading = false }
        }
    }
}

struct RemoteDirectoryPicker: View {
    let api: ClientSessionAPI
    let roots: [String]
    let initial: String?
    let choose: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var listing: ClientProjectDirectory?
    @State private var path = ""
    @State private var attempt = 0
    @State private var loading = true
    @State private var failure: String?

    private func browse(_ value: String) {
        path = value
        attempt += 1
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Button { if let parent = listing?.parent { browse(parent) } } label: {
                    Label(L10n("上一级"), systemImage: "arrow.up")
                }.buttonStyle(.corptieAction).disabled(listing?.parent == nil)
                if roots.count > 1 {
                    Menu(L10n("根目录")) {
                        ForEach(roots, id: \.self) { root in Button(root) { browse(root) } }
                    }.corptieMenuStyle().fixedSize()
                }
                TextField(L10n("远端路径"), text: $path).onSubmit { browse(path) }
                Button(L10n("前往")) { browse(path) }.buttonStyle(.corptieAction)
            }.disabled(loading)
            if loading { ProgressView(L10n("正在读取目录…")).controlSize(.small) }
            if let failure { Text(failure).foregroundStyle(.red).textSelection(.enabled) }
            if let listing {
                DirectoryPathLabel(listing.path)
                if !loading, failure == nil, path == listing.path, let restriction = listing.gitRestriction {
                    ProjectDirectoryRestrictionView(restriction, localize: L10n, browse: browse)
                }
            }
            List(listing?.directories ?? [], id: \.self) { name in
                Button {
                    if let listing { browse((listing.path as NSString).appendingPathComponent(name)) }
                } label: {
                    Label(name, systemImage: "folder").lineLimit(1).frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
                }.buttonStyle(.corptieInline)
            }.disabled(loading)
            HStack {
                Button(L10n("取消")) { dismiss() }.buttonStyle(.corptieInline).keyboardShortcut(.cancelAction)
                Spacer()
                Button(L10n("选择此目录")) {
                    if let listing { choose(listing.path); dismiss() }
                }.buttonStyle(.corptieAction)
                .disabled(loading || listing?.canSelect(input: path) != true || failure != nil)
            }
        }
        .padding().frame(width: 500, height: 420)
        .task(id: attempt) {
            loading = true
            failure = nil
            if attempt == 0 { path = initial ?? "" }
            do {
                let result = try await api.browseProjectDirectory(path.isEmpty ? nil : path, checkProjectRoot: true)
                try Task.checkCancellation()
                listing = result
                path = result.path
            } catch {
                if !Task.isCancelled { failure = error.localizedDescription }
            }
            if !Task.isCancelled { loading = false }
        }
    }
}

extension UnifiedCreationDraft {
    func updateRemoteTitle(hostID: String, project: ProjectPickerItem) {
        guard let remote, remote.target.host.id == hostID, remote.target.id == project.id,
              remote.target.name != project.displayName else { return }
        // Keep the active conversation, its transport and any pending retry intact.
        objectWillChange.send()
        remote.target.name = project.displayName
    }
}

struct DesktopProjectPicker: View {
    @ObservedObject var draft: UnifiedCreationDraft
    let projectName: String?
    @ObservedObject private var client = EntityAPIClient.shared
    @State private var presented = false
    @State private var hosts: [ProjectDevice] = []
    @State private var failure: String?
    @State private var attempt = 0

    private var devices: [DeviceProjectGroup<BackendTransport>] {
        let local = DeviceProjectGroup<BackendTransport>(id: "local", name: L10n("本机"),
            local: client.projects.map {
                .init(id: $0.id, name: $0.name, maintenanceBranch: $0.maintenanceBranch)
            }) { id in
            presented = false
            draft.selectProject(id)
        }
        return [local] + hosts.map { host in
            DeviceProjectGroup<BackendTransport>(id: host.id, name: host.label,
                gitAPI: { ClientProjectGitAPI(transport: $0) },
                onGitResult: { event, updated in
                    if let updated { draft.updateRemoteTitle(hostID: host.id, project: updated) }
                    OperationNotificationManager.shared.complete(event)
                }) { previous, cursor in
                let route: BackendTransport
                if let previous { route = previous } else { route = try await host.connect() }
                try Task.checkCancellation()
                return (route, try await ClientInventory(transport: route).projects(cursor: cursor))
            } choose: { route, item in
                presented = false
                draft.selectRemote(.init(host: host, transport: route, id: item.id, name: item.displayName))
            }
        }
    }

    var body: some View {
        let label = draft.remote.map { $0.target.host.label + " / " + $0.target.name } ?? projectName ?? L10n("选择项目")
        Button { presented.toggle() } label: {
            Label(label, systemImage: "folder")
                .lineLimit(1).truncationMode(.middle)
                .padding(.horizontal, 9).frame(height: 27).contentShape(Rectangle())
        }
        .buttonStyle(ProjectPickerButtonStyle(active: presented))
        .frame(maxWidth: 220, alignment: .leading)
        .fixedSize(horizontal: true, vertical: true)
        .help(L10n("选择项目"))
        .accessibilityIdentifier("creation-project-button")
        .conversationCard(isPresented: $presented, above: true, alignLeading: true) {
            ConversationProjectPicker(devices: devices,
                selectedDevice: draft.remote?.target.host.id ?? "local",
                selectedProject: draft.remote?.target.id ?? draft.projectID,
                localize: L10n, localFailure: client.projectsLoadError,
                retryLocal: { Task { await client.refreshProjects() } },
                discoveryFailure: failure, retryDiscovery: { attempt += 1 },
                create: { presented = false; draft.editingProject = true },
                chat: { presented = false; draft.selectProject(nil) })
                .disabled(draft.submissionStarted || draft.busy)
        }
        .task(id: presented ? attempt : nil) {
            failure = nil
            guard presented else { hosts = []; return }
            do {
                let result = try await ProjectDevice.available()
                if !Task.isCancelled { hosts = result }
            } catch {
                if !Task.isCancelled { failure = error.localizedDescription }
            }
        }
    }
}

extension ClientProjectCreation {
    static func retrying(_ previous: Self?, name: String, detail: String, roles: Set<String>, path: String,
                         maintenance: ClientProjectMaintenance? = nil) -> Self {
        let ids = roles.sorted()
        if let previous, previous.name == name, previous.description == detail,
           previous.contributorRoleIds == ids, previous.directoryPath == path, previous.maintenance == maintenance { return previous }
        return .init(requestId: UUID().uuidString, name: name, description: detail,
                     contributorRoleIds: ids, directoryPath: path, maintenance: maintenance)
    }
}

struct RemoteDiscussionOptions: Decodable, Sendable {
    struct Provider: Decodable, Identifiable, Sendable {
        let id: String
        let name: String
        let available: Bool
    }
    let agents: [ClientTaskCreationOptions.Resource]
    let providers: [Provider]
    let defaultProviderId: String?
    var preferredProvider: String? {
        providers.first { $0.available && $0.id == defaultProviderId }?.id ?? providers.first(where: \.available)?.id
    }
}

@MainActor
final class RemoteConversation {
    fileprivate(set) var target: RemoteProjectTarget
    private var discussionID = UUID().uuidString
    private var taskID = UUID().uuidString
    private var requestedRole: String?
    private var requestedProvider: String?
    private var source: String?
    private var creation: ClientTaskCreation?
    private(set) var sessionID: String?
    private var messageID = UUID().uuidString
    private var previousText: String?
    private var previousURLs: [URL] = []

    init(_ target: RemoteProjectTarget) { self.target = target }

    private func discussionRequest() throws -> URLRequest {
        try target.transport.endpoint.request(path: ["client", "v1", "projects", target.id, "discussion"])
    }

    func options() async throws -> RemoteDiscussionOptions {
        let data = try await target.transport.data(for: discussionRequest()).0
        return try JSONDecoder().decode(RemoteDiscussionOptions.self, from: data)
    }

    private func openDiscussion(agent: String, provider: String) async throws -> String {
        if let source { return source }
        var request = try discussionRequest()
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(["requestId": discussionID, "agentId": agent, "providerId": provider])
        struct Discussion: Decodable {
            struct Result: Decodable { let sessionId: String; let projectId: String }
            let discussionResult: Result?
            let requestId: String
            let status: String
            let errorCode: String?
        }
        let result = try JSONDecoder().decode(Discussion.self, from: await target.transport.data(for: request).0)
        guard result.requestId == discussionID, result.status == "completed",
              let value = result.discussionResult, value.projectId == target.id, !value.sessionId.isEmpty
        else { throw failure(result.errorCode ?? result.status) }
        source = value.sessionId
        return value.sessionId
    }

    func send(text: String, urls: [URL], agent: String, provider: String) async throws -> String {
        let images = try await Task.detached(priority: .userInitiated) {
            try urls.map { ClientDraftImage(fileName: $0.lastPathComponent, data: try Data(contentsOf: $0)) }
        }.value
        let api = ClientSessionAPI(transport: target.transport)
        if sessionID == nil {
            if requestedRole != agent || requestedProvider != provider {
                requestedRole = agent
                requestedProvider = provider
                discussionID = UUID().uuidString
                taskID = UUID().uuidString
                source = nil
                creation = nil
            }
            let source = try await openDiscussion(agent: agent, provider: provider)
            let input = creation ?? ClientTaskCreation(requestId: taskID, projectId: target.id,
                title: EntityTitlePolicy.generatedDefault(String(text.prefix(48))), mainRoleId: agent, providerId: provider)
            creation = input
            var receipt = try await api.createTask(sourceSessionId: source, input: input)
            for _ in 0..<12 where receipt.status == "dispatching" && receipt.requestId == taskID {
                try await Task.sleep(for: .seconds(1))
                receipt = try await api.receipt(requestId: taskID)
            }
            guard receipt.requestId == taskID, receipt.sessionId == source, receipt.kind == "create_task",
                  receipt.status == "completed", let task = receipt.taskResult, task.projectId == target.id,
                  !task.sessionId.isEmpty else { throw failure(receipt.errorCode ?? receipt.status) }
            sessionID = task.logicalSessionId ?? task.sessionId
        }
        guard let sessionID else { throw ClientConnectionError.invalidResponse }
        if previousText != text || previousURLs != urls { messageID = UUID().uuidString }
        previousText = text
        previousURLs = urls
        let sent = try await api.send(sessionId: sessionID, requestId: messageID, text: text, images: images)
        guard sent.requestId == messageID, ["accepted", "completed", "queued", "dispatched", "running"].contains(sent.status)
        else { throw failure(sent.errorCode ?? sent.status) }
        previousText = nil
        previousURLs = []
        return sessionID
    }

    private func failure(_ reason: String) -> NSError {
        NSError(domain: "CorptieRemoteProject", code: 1, userInfo: [NSLocalizedDescriptionKey: reason])
    }
}

struct RemoteSessionTimeline: View {
    let target: RemoteProjectTarget
    let sessionID: String
    @State private var messages: [ClientMessage] = []
    @State private var failure: String?
    @State private var before: String?
    @State private var earlier: [ClientMessage] = []
    @State private var fetching = false

    var body: some View {
        VStack(alignment: .leading) {
            Text(target.host.label + " / " + target.name).font(.headline).lineLimit(1)
            if let failure { Text(failure).foregroundStyle(.red) }
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 12) {
                    if let before {
                        Button(L10n("加载更多")) {
                            fetching = true
                            Task {
                                defer { fetching = false }
                                do {
                                    let page = try await ClientSessionAPI(transport: target.transport)
                                        .messages(sessionId: sessionID, before: before)
                                    guard self.before == before else { return }
                                    earlier.insert(contentsOf: page.items, at: 0)
                                    self.before = page.nextBefore
                                } catch { failure = error.localizedDescription }
                            }
                        }.buttonStyle(.corptieAction).disabled(fetching)
                    }
                    ForEach(earlier + messages) { message in
                        if !message.text.isEmpty {
                            Text(message.type == "userMessage" ? L10n("我") : (message.title ?? message.type))
                                .font(.caption).foregroundStyle(.secondary)
                            Text(message.text).textSelection(.enabled)
                        }
                    }
                }
            }.defaultScrollAnchor(.bottom)
        }
        .task(id: sessionID) {
            let handle = await target.transport.sessionSync.openSession(sessionID)
            for await update in handle.updates {
                if Task.isCancelled { break }
                if update.status == .removed || update.status == .authenticationRequired {
                    messages = []
                    earlier = []
                    before = nil
                    failure = L10n("无法访问该会话")
                    break
                }
                if earlier.isEmpty { before = update.before }
                messages = update.messages
            }
            await handle.close()
        }
    }
}
