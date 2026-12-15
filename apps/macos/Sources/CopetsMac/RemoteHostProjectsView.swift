import SwiftUI
import CorptieClientCore
import CorptieConversation

/// A rejected workspace route can mean an expired grant or an older target.
/// Neither case authorizes a request through a different project or account.
enum ProjectAccessIssue: Equatable {
    case denied, unsupported

    init?(_ error: Error) {
        if let failure = error as? ClientServiceFailure {
            switch failure.code {
            case "HOST_ACCESS_DENIED", "INVALID_CREDENTIAL", "DEVICE_REVOKED": self = .denied
            case "HOST_OPERATION_UNAVAILABLE", "ROUTE_NOT_AVAILABLE", "CAPABILITY_UNSUPPORTED": self = .unsupported
            default: return nil
            }
        } else if let connection = error as? ClientConnectionError {
            switch connection {
            case .invalidCredential, .httpStatus(401), .httpStatus(403): self = .denied
            default: return nil
            }
        } else { return nil }
    }

    @MainActor var message: String {
        switch self {
        case .denied: L10n("远端拒绝访问，请检查设备授权和后端版本。")
        case .unsupported: L10n("远端不支持此操作，请检查后端更新。")
        }
    }
}

struct ProjectAccessNotice: View {
    let issue: ProjectAccessIssue
    let reload: () -> Void
    @ObservedObject private var selection = AppTabRouter.shared.selectionState
    @State private var openedSettings = false

    var body: some View {
        HStack(spacing: 6) {
            Text(issue.message).lineLimit(1).help(issue.message)
            Button(L10n("设备接入")) {
                openedSettings = true
                AppTabRouter.shared.pendingSettingsTab = .devices
                AppTabRouter.shared.selectTab(.settings)
            }
            .buttonStyle(.corptieLink)
            .fixedSize()
        }
        .font(.caption)
        .foregroundStyle(.secondary)
        .onChange(of: selection.selectedTab) { _, tab in
            guard openedSettings, tab == .console else { return }
            openedSettings = false
            reload()
        }
    }
}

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

    @MainActor static func available(enrolledOnly: Bool = false) async throws -> [Self] {
        if BackendClient.shared.settings == nil { await BackendClient.shared.loadSettings() }
        let base = try await DesktopSessionSync.authenticatedTransport()
        let shared = try await base.sharedHosts().filter(\.canOperate)
        if enrolledOnly {
            return shared.map(Self.shared).sorted { $0.label.localizedStandardCompare($1.label) == .orderedAscending }
        }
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
    var avatarVersion: String?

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
                }.buttonStyle(.corptieRow)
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

struct DesktopProjectPicker: View {
    @ObservedObject var draft: UnifiedCreationDraft
    let projectName: String?
    @ObservedObject private var client = EntityAPIClient.shared
    @State private var presented = false
    @State private var hosts: [ProjectDevice] = []
    @State private var failure: String?
    @State private var attempt = 0

    private let directory = AppStateStore.shared.deviceProjects
    private var selected: RemoteProjectTarget? { directory.target(draft.projectID) }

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
                    if let updated, let target = selected, target.host.id == host.id, target.id == updated.id {
                        _ = try? directory.insert(.init(host: host, transport: target.transport, id: updated.id,
                                                       name: updated.displayName, avatarVersion: target.avatarVersion))
                        draft.objectWillChange.send()
                    }
                    OperationNotificationManager.shared.complete(event)
                }) { previous, cursor in
                let route: BackendTransport
                if let previous { route = previous } else { route = try await host.connect() }
                try Task.checkCancellation()
                return (route, try await ClientInventory(transport: route).projects(cursor: cursor))
            } choose: { route, item in
                presented = false
                do {
                    let project = try directory.insert(.init(host: host, transport: route, id: item.id,
                        name: item.displayName, avatarVersion: item.inventoryProject?.avatarVersion))
                    draft.selectProject(project.id, route: directory.target(project.id)?.transport)
                } catch { draft.error = error.localizedDescription }
            }
        }
    }

    var body: some View {
        let label = selected.map { $0.host.label + " / " + $0.name } ?? projectName ?? L10n("选择项目")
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
                selectedDevice: selected?.host.id ?? "local",
                selectedProject: selected?.id ?? draft.projectID,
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
