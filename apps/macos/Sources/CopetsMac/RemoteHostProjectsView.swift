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
            Button(L10n("设备管理")) {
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

/// The saved connection and the authorized workspace have different IDs.
/// A directory response can arrive after a newer report from the live stream.
@Observable @MainActor
final class SSHDeviceIcons {
    static let shared = SSHDeviceIcons()
    private struct Key: Hashable {
        let connectionID: String
        let hostIdentity: String
    }
    private var icons: [Key: DeviceIcon] = [:]

    func restore(_ grants: [ClientSharedHost]) {
        var restored: [Key: DeviceIcon] = [:]
        for grant in grants {
            guard let id = grant.connectionId, let identity = grant.hostIdentity else { continue }
            let key = Key(connectionID: id, hostIdentity: identity)
            restored[key] = DeviceIcon.preferred(icons[key], over: grant.deviceIcon)
        }
        if restored != icons { icons = restored }
    }

    func update(_ icon: DeviceIcon?, for host: SSHConnectionResource) {
        guard let icon, icon != .computer else { return }
        let key = Key(connectionID: host.id, hostIdentity: host.hostIdentity)
        if icons[key] != icon { icons[key] = icon }
    }

    func icon(for host: SSHConnectionResource) -> DeviceIcon {
        icons[Key(connectionID: host.id, hostIdentity: host.hostIdentity)] ?? .computer
    }
}

enum ProjectDevice: Identifiable, Equatable {
    case shared(ClientSharedHost)
    case configured(SSHConnectionResource)
    case cloud(CloudDevice)

    var isCloud: Bool { if case .cloud = self { return true }; return false }

    var requiresExplicitConnection: Bool {
        if case .configured = self { return true }
        return false
    }

    @MainActor var titleDevice: ProjectTitleDevice {
        ProjectTitleDevice(id: id, icon: deviceIcon, name: label)
    }

    @MainActor var deviceIcon: DeviceIcon {
        switch self {
        case .cloud(let device): device.displayIcon
        case .shared(let host): host.deviceIcon ?? .computer
        case .configured(let host): SSHDeviceIcons.shared.icon(for: host)
        }
    }

    /// A rename keeps the saved selection and connection. Re-enrolment can
    /// retain the device ID but grant access under a different principal.
    func hasSameAccess(as other: Self) -> Bool {
        switch (self, other) {
        case (.cloud(let lhs), .cloud(let rhs)):
            lhs.id == rhs.id && lhs.publicKey == rhs.publicKey && lhs.authEpoch == rhs.authEpoch
        case (.shared(let lhs), .shared(let rhs)):
            lhs.hostId == rhs.hostId && lhs.principalId == rhs.principalId && lhs.scope == rhs.scope
        case (.configured(let lhs), .configured(let rhs)):
            lhs.id == rhs.id && lhs.hostIdentity == rhs.hostIdentity
        default: false
        }
    }

    var id: String {
        switch self {
        case .cloud(let device): "cloud." + device.id.uuidString
        case .shared(let host): host.id.uuidString
        case .configured(let host): host.id
        }
    }

    var label: String {
        switch self {
        case .cloud(let device): device.displayName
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
        try Task.checkCancellation()
        SSHDeviceIcons.shared.restore(shared)
        let registered = Set(connections.map(\.id))
        // Prefer the saved route for enrolled devices so an expired grant can be renewed.
        return (shared.filter { !registered.contains($0.connectionId ?? "") }.map(Self.shared)
            + connections.map(Self.configured) + CloudRemoteAccessController.shared.windowsHosts.map(Self.cloud)).sorted { $0.label.localizedStandardCompare($1.label) == .orderedAscending }
    }

    @MainActor func connect() async throws -> BackendTransport {
        switch self {
        case .cloud(let device):
            return try await CloudRemoteAccessController.shared.workspace(device)
        case .shared(let host):
            return try await DesktopSessionSync.authenticatedTransport().workspaceTransport(to: host)
        case .configured(let host):
            let base = try await DesktopSessionSync.authenticatedTransport()
            guard let root = BackendClient.shared.settings?.dataRoot else { throw ClientConnectionError.invalidCredential }
            struct Grant: Decodable { let hostId: UUID }
            let data = try await LocalDeviceAdminClient.request(dataRoot: root, action: "open-desktop-host", body: ["connectionId": host.id])
            let grant = try JSONDecoder().decode(Grant.self, from: data)
            guard let target = try await base.sharedHosts().first(where: { $0.id == grant.hostId && $0.canOperate }) else {
                throw ClientConnectionError.invalidCredential
            }
            if target.connectionId == host.id, target.hostIdentity == host.hostIdentity {
                SSHDeviceIcons.shared.update(target.deviceIcon, for: host)
            }
            return try base.workspaceTransport(to: target)
        }
    }
}

struct RemoteProjectTarget: ClientProjectNaming {
    let host: ProjectDevice
    let transport: BackendTransport
    let id: String
    fileprivate(set) var name: String
    var avatarVersion: String?
    var maintenanceBranch: String?
    var maintenanceBranchIsMain: Bool?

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
        return .init(host: host, transport: route, id: id, name: receipt.entityResult?.name ?? input.name,
                     maintenanceBranch: receipt.entityResult?.maintenanceBranch,
                     maintenanceBranchIsMain: receipt.entityResult?.maintenanceBranchIsMain)
    }
}

struct ProjectDeviceMenu: View {
    let selection: ProjectDevice?
    @ObservedObject private var directory = AppStateStore.shared.deviceProjects
    let choose: (ProjectDevice?) -> Void
    var body: some View {
        VStack(alignment: .leading) {
            HStack {
                Menu {
                    if directory.includesLocal { Button(L10n("本机")) { choose(nil) } }
                    ForEach(directory.visibleHosts) { host in Button(host.label) { choose(host) } }
                    if !directory.discovering && directory.visibleHosts.isEmpty && directory.discoveryError == nil {
                        Text(L10n("暂无可用的远端设备"))
                    }
                    Divider()
                    Button(L10n("刷新")) { Task { await directory.discover(loadProjects: false) } }
                } label: {
                    Label {
                        Text(selection?.label ?? L10n(directory.includesLocal ? "本机" : "选择远端设备"))
                    } icon: {
                        if let selection {
                            DeviceBadge(id: selection.id, icon: selection.deviceIcon, side: 20)
                        } else if directory.includesLocal {
                            DeviceBadge(id: DesktopProjectDirectory.localID, icon: .local, side: 20)
                        } else { Image(systemName: "desktopcomputer") }
                    }.lineLimit(1).frame(height: 25)
                }
                .corptieMenuStyle()
                .help(L10n("所在设备"))
                if directory.discovering { ProgressView().controlSize(.small) }
            }
            if let failure = directory.discoveryError { Text(failure).foregroundStyle(.red).font(.caption) }
        }
        .task { await directory.discover(loadProjects: false, refresh: false) }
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
    let projectTitle: ClientProjectTitle?
    @ObservedObject private var client = EntityAPIClient.shared
    @State private var presented = false
    @ObservedObject private var directory = AppStateStore.shared.deviceProjects
    private var selected: RemoteProjectTarget? { directory.target(draft.projectID) }

    private var devices: [DeviceProjectGroup<BackendTransport>] {
        var groups: [DeviceProjectGroup<BackendTransport>] = []
        if directory.includesLocal {
            groups.append(.init(id: "local", name: L10n("本机"), local: client.projects.map {
                .init(id: $0.id, name: $0.name, maintenanceBranch: $0.maintenanceBranch,
                      maintenanceBranchIsMain: $0.maintenanceBranchIsMain)
            }) { id in
                guard directory.includesLocal else { return }
                presented = false
                draft.selectProject(id)
            })
        }
        return groups + directory.visibleHosts.map { host in
            DeviceProjectGroup<BackendTransport>(id: host.id, name: host.label,
                gitAPI: { ClientProjectGitAPI(transport: $0) },
                onGitResult: { event, updated in
                    if let updated {
                        directory.acceptMaintenanceBranch(updated, on: host)
                        if selected?.host.id == host.id, selected?.id == updated.id { draft.objectWillChange.send() }
                    }
                    directory.complete(event, on: host)
                }) { previous, cursor in
                let route: BackendTransport
                guard directory.includesDevice(host) else { throw CancellationError() }
                if let cached = previous ?? directory.connection(to: host) { route = cached }
                else { route = try await host.connect() }
                try Task.checkCancellation()
                return (route, try await ClientInventory(transport: route).projects(cursor: cursor))
            } choose: { route, item in
                guard directory.includesDevice(host) else { return }
                presented = false
                do {
                    let project = try directory.insert(.init(host: host, transport: route, id: item.id,
                        name: item.name, avatarVersion: item.inventoryProject?.avatarVersion,
                        maintenanceBranch: item.maintenanceBranch, maintenanceBranchIsMain: item.maintenanceBranchIsMain))
                    draft.selectProject(project.id, route: directory.target(project.id)?.transport)
                } catch { draft.error = error.localizedDescription }
            }
        }
    }

    var body: some View {
        CreationProjectButton(selected?.projectTitle ?? projectTitle ?? ClientProjectTitle(L10n("选择项目")),
                              presented: $presented)
        .conversationCard(isPresented: $presented, above: true, alignLeading: true) {
            ConversationProjectPicker(devices: devices,
                selectedDevice: directory.creationHost(draft.hostID)?.id ?? "local",
                selectedProject: selected?.id ?? draft.projectID,
                localize: L10n, localFailure: directory.includesLocal ? client.projectsLoadError : nil,
                retryLocal: { Task { await client.refreshProjects() } },
                discoveryFailure: directory.discoveryError,
                retryDiscovery: { Task { await directory.discover(loadProjects: false) } },
                create: { presented = false; draft.editingProject = true },
                chat: {
                    presented = false
                    draft.selectProject(nil)
                })
                .disabled(draft.submissionStarted || draft.busy)
        }
        .task(id: presented) {
            if presented { await directory.discover(loadProjects: false, refresh: false) }
        }
        .onChange(of: directory.hosts) { previous, current in
            if presented && previous.contains(where: { old in
                !current.contains { $0.hasSameAccess(as: old) }
            }) { presented = false }
        }
    }
}

extension ClientProjectCreation {
    static func retrying(_ previous: Self?, name: String, detail: String, path: String,
                         maintenance: ClientProjectMaintenance? = nil) -> Self {
        if let previous, previous.name == name, previous.description == detail,
           previous.directoryPath == path, previous.maintenance == maintenance { return previous }
        return .init(requestId: UUID().uuidString, name: name, description: detail,
                     directoryPath: path, maintenance: maintenance)
    }
}
