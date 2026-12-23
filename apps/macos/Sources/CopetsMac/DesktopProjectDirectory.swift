import Combine
import Foundation
import CorptieClientCore
import CorptieConversation

extension ClientProject {
    var avatarVersion: String? { hasAvatar ? updatedAt : nil }
}

/// The management APIs currently run on this Mac. Their views don't need
/// invalidations when an individual remote task or session changes.
struct DesktopDeviceCoverage: Equatable {
    let local: Bool
    let remote: Bool
}

/// Only the sidebar summaries the user has opened live here. Local State Sync
/// owns its own revision and must never replace or persist another host's rows.
@MainActor
final class DesktopProjectDirectory: ObservableObject {
    struct Page {
        var loadingRequest: UInt64?
        var loading: Bool { loadingRequest != nil }
        var loaded = false
        var cursor: String?
        var error: String?
        var accessIssue: ProjectAccessIssue?
        var retryable = false
    }

    @Published private(set) var revision: UInt64 = 0
    private(set) var hosts: [ProjectDevice] = []
    private(set) var expanded = Set<String>()
    private(set) var pages: [String: Page] = [:]
    private(set) var projects: [String: Project] = [:]
    private(set) var tasks: [String: CorptieWorkerSession] = [:]
    private(set) var sessions: [String: TaskSession] = [:]
    private(set) var archives: [String: [ClientSession]] = [:]
    private(set) var discoveryError: String?
    private var routes: [String: BackendTransport] = [:] {
        didSet {
            guard defaults != nil else { return }
            let scopes = Set(routes.values.compactMap(\.workspaceScope))
            for scope in publishedHosts.keys where !scopes.contains(scope) {
                publishedHosts.removeValue(forKey: scope)?.cancel()
            }
            for scope in scopes where publishedHosts[scope] == nil {
                publishedHosts[scope] = Task { await Self.publishConnection(scope) }
            }
        }
    }
    private var publishedHosts: [ClientWorkspaceScope: Task<Void, Never>] = [:]

    deinit { for task in publishedHosts.values { task.cancel() } }

    // The backend drops mobile routes when this stream closes, even on app exit.
    private static func publishConnection(_ scope: ClientWorkspaceScope) async {
        while !Task.isCancelled {
            do {
                guard let root = BackendClient.shared.settings?.dataRoot else { throw ClientConnectionError.invalidCredential }
                let (transport, request) = try await LocalDeviceAdminClient.preparedRequest(
                    dataRoot: root, action: "connected-host",
                    body: ["hostId": scope.hostID.uuidString.lowercased(),
                           "principalId": scope.principalID.uuidString.lowercased()])
                try Task.checkCancellation()
                try await transport.holdConnection(for: request)
            } catch is CancellationError { return }
            catch { if Task.isCancelled { return } }
            do { try await Task.sleep(for: .seconds(5)) } catch { return }
        }
    }
    private var projectIDs: [String: [String]] = [:]
    private var hostIDs: [String: String] = [:]
    private var avatarVersions: [String: String] = [:]
    static let localID = "sidebar:local"
    static let selectionKey = "console.deviceScope.v1"
    private let defaults: UserDefaults?
    private(set) var selection: DeviceScopeSelection
    private var chatHosts: [String: String] = [:]
    private var inventorySessionIDs: [String: String] = [:]
    private(set) var discovering = false
    private var hasDirectory = false
    private var loadAfterDiscovery = false
    private var hostRevision: UInt64 = 0
    private var reconnectTasks: [String: Task<Void, Never>] = [:]
    private var preferences: DeviceRoutePreferences? { defaults.map { DeviceRoutePreferences(defaults: $0) } }

    // The saved connection ID alone is not evidence of unchanged host identity.
    static func intentKey(_ host: SSHConnectionResource) -> String {
        "ssh." + host.id + "." + host.hostIdentity
    }

    func intent(_ host: SSHConnectionResource) -> DeviceRoutePreferences.Intent {
        preferences?.intent(for: Self.intentKey(host)) ?? .onDemand
    }

    func connect(_ host: SSHConnectionResource) async {
        let target = ProjectDevice.configured(host)
        guard hosts.contains(where: { $0.hasSameAccess(as: target) }) else { return }
        reconnectTasks.removeValue(forKey: host.id)?.cancel()
        await load(host.id, connect: true)
    }

    func disconnect(_ host: SSHConnectionResource) {
        guard hosts.contains(where: { $0.hasSameAccess(as: .configured(host)) }) else { return }
        preferences?.set(.disconnected, for: Self.intentKey(host))
        remove(host.id)
        revision &+= 1
    }

    private func restoreConfiguredHosts() {
        guard defaults != nil else { return }
        for case .configured(let host) in hosts where routes[host.id] == nil && intent(host) == .automatic {
            scheduleConnection(host, immediate: true)
        }
    }

    private func scheduleConnection(_ host: SSHConnectionResource, immediate: Bool) {
        guard reconnectTasks[host.id] == nil, intent(host) == .automatic else { return }
        reconnectTasks[host.id] = Task { [weak self] in
            defer { if !Task.isCancelled { self?.reconnectTasks[host.id] = nil } }
            var delay = immediate ? 0 : 2
            while !Task.isCancelled {
                if delay > 0 {
                    do { try await Task.sleep(for: .seconds(delay)) } catch { return }
                }
                guard let self, self.intent(host) == .automatic,
                      self.hosts.contains(where: { $0.hasSameAccess(as: .configured(host)) }),
                      self.routes[host.id] == nil, self.pages[host.id]?.accessIssue == nil else { return }
                await self.load(host.id)
                guard self.pages[host.id]?.retryable == true else { return }
                delay = min(60, max(2, delay * 2))
            }
        }
    }

    var availableIDs: Set<String> { Set(hosts.map(\.id)).union([Self.localID]) }
    var includesLocal: Bool { selection.includes(Self.localID) }
    var visibleHosts: [ProjectDevice] { hosts.filter { selection.includes($0.id) } }
    func includesDevice(_ device: ProjectDevice) -> Bool {
        selection.includes(device.id) && hosts.contains { $0.hasSameAccess(as: device) }
    }

    var coverage: DesktopDeviceCoverage {
        let local = includesLocal
        let remote = selection.ids.map { $0.count > (local ? 1 : 0) } ?? !hosts.isEmpty
        return .init(local: local, remote: remote)
    }

    var coverageUpdates: AnyPublisher<DesktopDeviceCoverage, Never> {
        $revision.map { [unowned self] _ in coverage }.removeDuplicates().eraseToAnyPublisher()
    }

    func connection(to host: ProjectDevice) -> BackendTransport? {
        guard let route = routes[host.id], hosts.contains(where: { $0.hasSameAccess(as: host) }) else { return nil }
        return route
    }

    func hostID(for id: String) -> String? {
        chatHosts[id] ?? hostIDs[sessions[id]?.projectId ?? tasks[id]?.projectId ?? id]
    }

    func includes(_ id: String) -> Bool {
        guard ClientWorkspaceScope.isScoped(id) else { return includesLocal }
        guard let host = hostID(for: id) else { return false }
        return selection.includes(host)
    }

    func allowsCreation(in projectID: String?) -> Bool {
        guard let projectID, ClientWorkspaceScope.isScoped(projectID) else { return includesLocal }
        guard let target = target(projectID) else { return false }
        return selection.includes(target.host.id)
    }

    func titleDevice(for id: String) -> ProjectTitleDevice? {
        guard ClientWorkspaceScope.isScoped(id), let host = hostID(for: id) else { return nil }
        return hosts.first { $0.id == host }?.titleDevice
    }

    /// Search returns a physical ID. Navigation accepts only an existing,
    /// scoped owner on this connection, never an unqualified session ID.
    func searchTarget(_ hit: UnifiedSearchHit, on host: ProjectDevice) -> String? {
        guard !hit.archived, includesDevice(host),
              let scope = routes[host.id]?.workspaceScope else { return nil }
        if hit.kind == "project" || hit.kind == "work" {
            let project = scope.scopedID(hit.resourceId)
            return hostIDs[project] == host.id ? project : nil
        }
        guard let raw = hit.sessionId else { return nil }
        let id = scope.scopedID(raw)
        if sessions[id] != nil, hostID(for: id) == host.id { return id }
        return sessions.values.first { session in
            (session.workspaceSessionID ?? inventorySessionIDs[session.id]) == raw
                && hostID(for: session.id) == host.id
        }?.id
    }

    private func updateSelection(_ ids: Set<String>?) {
        let old = selection
        if hasDirectory {
            selection.select(ids, available: availableIDs)
        } else {
            // A user may add the local Mac while a restored remote ID is
            // still being discovered. The partial list cannot remove it.
            selection = DeviceScopeSelection(ids: ids)
        }
        if old != selection, let defaults { selection.save(to: defaults, key: Self.selectionKey) }
    }

    func selectDevices(_ ids: Set<String>?, loadProjects: Bool = true) {
        let old = selection
        updateSelection(ids)
        guard old != selection else { return }
        revision &+= 1
        if loadProjects { loadVisibleProjects() }
    }

    private func loadVisibleProjects(refresh: Bool = false) {
        for host in visibleHosts {
            // Choosing a scope never grants permission to open a saved SSH route.
            if host.requiresExplicitConnection, routes[host.id] == nil { continue }
            guard pages[host.id] == nil || (refresh && pages[host.id]?.loading != true) else { continue }
            Task { await load(host.id) }
        }
    }

    func refreshArchives() async {
        await discover(loadProjects: false)
        guard !Task.isCancelled else { return }
        for host in visibleHosts {
            if routes[host.id] != nil {
                Task { await load(Self.archiveKey(host.id)) }
            } else if !host.requiresExplicitConnection {
                // The new connected heading loads its first archive page.
                Task { await load(host.id) }
            }
        }
    }

    static func chatsKey(_ host: String) -> String { "sidebar:chats:" + host }
    static func archiveKey(_ host: String) -> String { "sidebar:archive:" + host }

    private let sessionsChanged: () -> Void

    init(defaults: UserDefaults? = nil, sessionsChanged: @escaping () -> Void = {}) {
        self.defaults = defaults
        selection = defaults.map { DeviceScopeSelection.load(from: $0, key: Self.selectionKey) } ?? .init()
        self.sessionsChanged = sessionsChanged
    }

    func discover(loadProjects: Bool = true, refresh: Bool = true,
                  fetch: @MainActor () async throws -> [ProjectDevice] = { try await ProjectDevice.available() }) async {
        if discovering {
            loadAfterDiscovery = loadAfterDiscovery || loadProjects
            return
        }
        if !refresh && hasDirectory {
            if loadProjects { loadVisibleProjects() }
            return
        }
        loadAfterDiscovery = loadProjects
        discovering = true
        revision &+= 1
        defer { discovering = false; revision &+= 1 }
        let startedAt = hostRevision
        do {
            let found = try await fetch()
            try Task.checkCancellation()
            if hostRevision == startedAt {
                let byID = Dictionary(found.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
                for host in hosts where byID[host.id]?.hasSameAccess(as: host) != true { remove(host.id) }
                hosts = found
                hasDirectory = true
                updateSelection(selection.ids)
            } else {
                // A project creation receipt can add a host during discovery.
                // This response cannot authoritatively remove that host.
                let current = Set(hosts.map(\.id))
                hosts.append(contentsOf: found.filter { !current.contains($0.id) })
                hasDirectory = false
            }
            discoveryError = nil
            restoreConfiguredHosts()
            if loadAfterDiscovery { loadVisibleProjects(refresh: refresh) }
        } catch is CancellationError { return }
        catch { discoveryError = error.localizedDescription }
    }

    func projects(on host: ProjectDevice) -> [Project] {
        (projectIDs[host.id] ?? []).compactMap { projects[$0] }
    }

    func target(_ id: String?) -> RemoteProjectTarget? {
        guard let id, let project = projects[id], let hostID = hostIDs[id],
              let device = hosts.first(where: { $0.id == hostID }),
              let route = routes[hostID], let scope = route.workspaceScope,
              let raw = try? scope.resourceID(id) else { return nil }
        return .init(host: device, transport: route, id: raw, name: project.name, avatarVersion: avatarVersions[id],
                     maintenanceBranch: project.maintenanceBranch, maintenanceBranchIsMain: project.maintenanceBranchIsMain)
    }

    /// A picker may switch a different project from the current draft. Keep the
    /// loaded row in sync without recreating a removed route or resetting its page.
    func acceptMaintenanceBranch(_ update: ProjectPickerItem, on host: ProjectDevice) {
        guard let scope = connection(to: host)?.workspaceScope else { return }
        let key = scope.scopedID(update.id)
        guard hostIDs[key] == host.id, var project = projects[key],
              project.maintenanceBranch != update.maintenanceBranch ||
              project.maintenanceBranchIsMain != update.maintenanceBranchIsMain else { return }
        project.maintenanceBranch = update.maintenanceBranch
        project.maintenanceBranchIsMain = update.maintenanceBranchIsMain
        projects[key] = project
        revision &+= 1
    }

    func route(for id: String) throws -> BackendTransport {
        guard let host = hostID(for: id), let route = routes[host], let scope = route.workspaceScope,
              (try? scope.resourceID(id)) != nil else { throw ClientConnectionError.invalidCredential }
        return route
    }

    @discardableResult
    func insert(_ target: RemoteProjectTarget, created: Bool = false) throws -> Project {
        let host = target.host
        guard let scope = target.transport.workspaceScope else { throw ClientConnectionError.invalidCredential }
        if case .shared(let device) = host {
            guard device.canOperate, device.hostId == scope.hostID, device.principalId == scope.principalID else {
                throw ClientConnectionError.invalidCredential
            }
        }
        if let prior = routes[host.id], prior.workspaceScope != scope { remove(host.id) }
        hostRevision &+= 1
        if let index = hosts.firstIndex(where: { $0.id == host.id }) { hosts[index] = host }
        else { hosts.append(host) }
        if routes[host.id]?.sharesWorkspaceConnection(with: target.transport) != true {
            routes[host.id] = target.transport
        }
        let project = upsert(host.id, scope: scope, id: target.id, project: target,
                             avatarVersion: target.avatarVersion, first: true)
        expanded.insert(host.id)
        if created {
            // Let the receipt make an empty project immediately visible.
            expanded.insert(project.id)
            pages[project.id] = Page(loaded: true)
        }
        revision &+= 1
        return project
    }

    private func upsert(_ host: String, scope: ClientWorkspaceScope, id: String, project source: some ClientProjectNaming,
                        avatarVersion: String?, first: Bool) -> Project {
        let key = scope.scopedID(id)
        let project = Project(maintenanceBranch: source.maintenanceBranch, maintenanceBranchIsMain: source.maintenanceBranchIsMain,
            id: key, workspaceId: scope.key, name: source.name, description: "",
            status: "active", profile: "general", tags: [], contributorRoleIds: [], createdAt: "", updatedAt: "")
        if hostIDs[key] != host {
            if let old = hostIDs[key] { projectIDs[old]?.removeAll { $0 == key } }
            if first { projectIDs[host, default: []].insert(key, at: 0) }
            else { projectIDs[host, default: []].append(key) }
        }
        hostIDs[key] = host
        avatarVersions[key] = avatarVersion
        projects[key] = project
        return project
    }

    private func remove(_ host: String) {
        reconnectTasks.removeValue(forKey: host)?.cancel()
        routes[host] = nil
        pages[Self.chatsKey(host)] = nil
        pages[Self.archiveKey(host)] = nil
        archives[host] = nil
        let removed = chatHosts.filter { $0.value == host }.keys
        for id in removed {
            chatHosts[id] = nil
            inventorySessionIDs[id] = nil
            sessions[id] = nil
        }
        if !removed.isEmpty { sessionsChanged() }
        pages[host] = nil
        expanded.remove(host)
        removeProjects(Set(projectIDs.removeValue(forKey: host) ?? []))
    }

    private func removeProjects(_ ids: Set<String>) {
        guard !ids.isEmpty else { return }
        for id in ids {
            projects[id] = nil
            hostIDs[id] = nil
            avatarVersions[id] = nil
            pages[id] = nil
            expanded.remove(id)
        }
        for task in tasks.values where ids.contains(task.projectId) {
            pages[task.id] = nil
            tasks[task.id] = nil
            expanded.remove(task.id)
        }
        let previous = sessions.count
        sessions = sessions.filter { !ids.contains($0.value.projectId ?? "") }
        chatHosts = chatHosts.filter { sessions[$0.key] != nil }
        inventorySessionIDs = inventorySessionIDs.filter { sessions[$0.key] != nil }
        if previous != sessions.count { sessionsChanged() }
    }

    func toggle(_ id: String) {
        if !expanded.insert(id).inserted { expanded.remove(id) }
        else if pages[id]?.loaded != true { Task { await load(id) } }
        revision &+= 1
    }

    func load(_ key: String, next: Bool = false, connect: Bool = false) async {
        guard pages[key]?.loading != true else { return }
        let root = hosts.first { $0.id == key }
        if case .configured(let saved) = root {
            if connect {
                preferences?.set(.automatic, for: Self.intentKey(saved))
            } else if routes[key] == nil && intent(saved) != .automatic { return }
        }
        let cursor = next ? pages[key]?.cursor : nil
        if next && cursor == nil { return }
        // A revoked route can be replaced under the same stable device ID.
        // Its old request must never clear the new page's loading/error state.
        let request = revision
        pages[key, default: Page()].loadingRequest = request
        pages[key]?.error = nil
        pages[key]?.accessIssue = nil
        pages[key]?.retryable = false
        revision &+= 1
        defer {
            if pages[key]?.loadingRequest == request { pages[key]?.loadingRequest = nil }
            revision &+= 1
        }
        do {
            if let host = hosts.first(where: { Self.archiveKey($0.id) == key }) {
                try await loadArchive(on: host.id, cursor: cursor)
            } else if let host = hosts.first(where: { Self.chatsKey($0.id) == key }) {
                try await loadChats(on: host.id, cursor: cursor)
            } else if let host = root {
                let previous = routes[key]
                let known = Set(projectIDs[key] ?? [])
                let route: BackendTransport
                if let cached = routes[key], next || (host.requiresExplicitConnection && !connect) { route = cached }
                else { route = try await host.connect() }
                guard pages[key]?.loadingRequest == request, !Task.isCancelled else { return }
                guard let scope = route.workspaceScope else { throw ClientConnectionError.invalidCredential }
                let page = try await ClientInventory(transport: route).projects(cursor: cursor)
                guard pages[key]?.loadingRequest == request, !Task.isCancelled else { return }
                guard !page.hasMore || (page.nextCursor != nil && cursor != page.nextCursor) else {
                    throw ClientConnectionError.invalidResponse
                }
                guard previous === routes[key] || routes[key]?.sharesWorkspaceConnection(with: route) == true else { return }
                if let prior = routes[key], prior.workspaceScope != scope {
                    let open = expanded.contains(key)
                    remove(key)
                    if open { expanded.insert(key) }
                }
                if !next, !page.hasMore, previous === routes[key], previous?.workspaceScope == scope {
                    let stale = known.subtracting(page.items.map { scope.scopedID($0.id) })
                    projectIDs[key]?.removeAll { stale.contains($0) }
                    removeProjects(stale)
                }
                if routes[key]?.sharesWorkspaceConnection(with: route) != true { routes[key] = route }
                for item in page.items {
                    _ = upsert(key, scope: scope, id: item.id, project: item,
                               avatarVersion: item.avatarVersion, first: false)
                }
                pages[key] = Page(loaded: true, cursor: page.hasMore ? page.nextCursor : nil)
                if !next { await load(Self.chatsKey(key)) }
            } else {
                let parent = tasks[key]
                guard let target = target(parent?.projectId ?? key), let scope = target.transport.workspaceScope else {
                    throw ClientConnectionError.invalidCredential
                }
                let owner = try parent.map { try scope.resourceID(parentOwner($0)) }
                let projectID = scope.scopedID(target.id)
                let known: [String] = next ? [] : sessions.values.compactMap { session in
                    session.resolvedSessionKind == .worker && session.projectId == projectID && session.parentLogicalSessionId == parent?.logicalSessionId
                        ? session.id : nil
                }
                let page = try await ClientWorkerSessionHierarchyAPI(transport: target.transport, surface: .pairedDevice)
                    .page(projectID: target.id, parentLogicalSessionID: owner, cursor: cursor)
                guard routes[target.host.id] === target.transport, projects[projectID] != nil,
                      !Task.isCancelled else { return }
                if !page.hasMore, !known.isEmpty {
                    let current = Set(page.tasks.filter { !$0.archived && $0.sessionPurpose != .coordinationShadow }.compactMap { $0.logicalSessionId.map(scope.scopedID) })
                    removeSessions(Set(known).subtracting(current))
                }
                for task in page.tasks where !task.archived && task.sessionPurpose != .coordinationShadow {
                    guard let raw = try? ClientSessionOwnershipContract.requireLogicalID(task.logicalSessionId) else { continue }
                    let key = scope.scopedID(raw)
                    let previous = sessions[key]
                    let rowID = task.currentSessionId
                    let sameRow = rowID != nil && rowID == (previous?.workspaceSessionID ?? inventorySessionIDs[key])
                    var session = TaskSession.workspace(scope, owner: raw, project: task.projectId,
                        title: task.title, role: task.mainAgentId, updated: task.updatedAt, status: task.executionStatus,
                        parent: task.parentLogicalSessionId, existing: sameRow ? previous : nil, provider: task.providerId)
                    session.replyPreview = task.replyPreview
                    session.awaitingStartupBinding = rowID?.isEmpty != false
                    session.sortAt = task.sortAt
                    session.sessionPurpose = task.sessionPurpose
                    session.processingSource = task.processingSource
                    session.hasPendingScheduledWake = task.hasPendingScheduledWake
                    session.lifecycleState = task.lifecycleState
                    store(session, hierarchy: task)
                }
                pages[key] = Page(loaded: true, cursor: page.hasMore ? page.nextCursor : nil)
                sessionsChanged()
            }
        } catch is CancellationError { return }
        catch {
            guard !Task.isCancelled, pages[key]?.loadingRequest == request else { return }
            let issue = ProjectAccessIssue(error)
            if issue == .denied {
                if let host = hosts.first(where: { Self.archiveKey($0.id) == key }) { archives[host.id] = nil }
                if routes[key] != nil {
                    remove(key)
                    pages[key] = Page()
                }
            }
            pages[key]?.accessIssue = issue
            pages[key]?.error = issue?.message ?? error.localizedDescription
            if case .configured(let saved) = root, !next {
                routes[key] = nil
                let network = (error as? URLError).map {
                    [.timedOut, .networkConnectionLost, .cannotFindHost, .cannotConnectToHost,
                     .dnsLookupFailed, .notConnectedToInternet].contains($0.code)
                } ?? false
                if issue == nil, network || (error as? ClientServiceFailure)?.statusCode == 503 {
                    pages[key]?.retryable = true
                    scheduleConnection(saved, immediate: false)
                }
            }
        }
    }

    /// Archived inventory is read-only on a workspace route. Never publish it to
    /// the active index or give its raw IDs to local restore/delete operations.
    private func loadArchive(on host: String, cursor: String?) async throws {
        guard let route = routes[host], route.workspaceScope != nil else {
            throw ClientConnectionError.invalidCredential
        }
        let page = try await ClientInventory(transport: route).sessions(cursor: cursor, archived: true)
        try Task.checkCancellation()
        guard routes[host] === route else { return }
        guard !page.hasMore || (page.nextCursor != nil && page.nextCursor != cursor) else {
            throw ClientConnectionError.invalidResponse
        }
        var rows = cursor == nil ? [] : archives[host] ?? []
        var seen = Set(rows.map(\.id))
        for item in page.items where item.archived
            && (item.sessionPurpose ?? .ordinary).isVisibleInSessionList(workerSessionID: item.workerSessionId, processingSource: item.processingSource)
            && seen.insert(item.id).inserted {
            rows.append(item)
        }
        archives[host] = rows
        pages[Self.archiveKey(host)] = Page(loaded: true, cursor: page.hasMore ? page.nextCursor : nil)
    }

    private func loadChats(on host: String, cursor: String?) async throws {
        guard let route = routes[host], let scope = route.workspaceScope else {
            throw ClientConnectionError.invalidCredential
        }
        let key = Self.chatsKey(host)
        let page = try await ClientInventory(transport: route).sessions(cursor: cursor)
        try Task.checkCancellation()
        guard routes[host] === route else { return }
        guard !page.hasMore || (page.nextCursor != nil && page.nextCursor != cursor) else {
            throw ClientConnectionError.invalidResponse
        }
        var current = Set<String>()
        for item in page.items where !item.archived && item.workerSessionId == nil {
            guard let owner = try? ClientSessionOwnershipContract.requireLogicalID(item.logicalSessionId),
                  let kind = item.sessionKind.flatMap(SessionKind.init(rawValue:)),
                  (kind == .assistantChat && item.projectId == nil)
                    || (kind == .projectChat && item.projectId?.isEmpty == false),
                  item.sessionPurpose == nil || item.sessionPurpose == .ordinary else { continue }
            let id = scope.scopedID(owner)
            let previous = sessions[id]
            guard previous == nil || chatHosts[id] == host else { continue }
            current.insert(id)
            if let previous, previous.updatedAt > item.updatedAt { continue }
            var chat = TaskSession.workspace(scope, owner: owner, project: item.projectId,
                title: item.title, role: item.roleId, updated: item.updatedAt, status: item.executionStatus,
                existing: previous, kind: kind, provider: item.providerId)
            chat.replyPreview = item.replyPreview
            chat.lastMessageAt = item.lastMessageAt
            chat.sortAt = item.sortAt
            chat.lastAgentMessageSequence = item.lastAgentMessageSequence
            chat.lastReadMessageSequence = max(previous?.lastReadMessageSequence ?? 0, item.lastReadMessageSequence)
            chat.executionTurn = item.executionTurn
            chat.lifecycleState = item.lifecycleState
            chat.verificationPause = item.verificationPause
            chat.activeScheduledTaskCount = item.activeScheduledTaskCount
            chat.summary = item.summary ?? ""
            chatHosts[id] = host
            inventorySessionIDs[id] = item.id
            sessions[id] = chat
        }
        if cursor == nil && !page.hasMore {
            for (id, owner) in chatHosts where owner == host && !current.contains(id) {
                sessions[id] = nil
                inventorySessionIDs[id] = nil
                chatHosts[id] = nil
            }
        }
        pages[key] = Page(loaded: true, cursor: page.hasMore ? page.nextCursor : nil)
        sessionsChanged()
    }

    // Only prune rows that were present before a complete, authoritative refresh.
    // A creation receipt arriving while the page is in flight must survive.
    private func removeSessions(_ roots: Set<String>) {
        guard !roots.isEmpty else { return }
        let children = Dictionary(grouping: sessions.values, by: \.parentLogicalSessionId)
        var pending = Array(roots)
        while let id = pending.popLast() {
            guard let session = sessions.removeValue(forKey: id), let task = session.workerSessionId else { continue }
            inventorySessionIDs[id] = nil
            pending.append(contentsOf: (children[id] ?? []).map(\.id))
            tasks[task] = nil
            pages[task] = nil
            expanded.remove(task)
        }
    }

    private func parentOwner(_ parent: CorptieWorkerSession) throws -> String {
        guard let owner = parent.logicalSessionId else { throw ClientConnectionError.invalidResponse }
        return owner
    }

    func accept(_ session: TaskSession) {
        if chatHosts[session.id] != nil {
            guard let previous = sessions[session.id], previous != session,
                  session.sessionKind == previous.sessionKind, session.projectId == previous.projectId,
                  session.workerSessionId == nil, (try? route(for: session.id)) != nil else { return }
            sessions[session.id] = session
            revision &+= 1
            sessionsChanged()
            return
        }
        guard let project = session.projectId, !session.isCoordinationShadow,
              session.workerSessionId == session.id, session.logicalSessionId == session.id,
              let scope = target(project)?.transport.workspaceScope,
              (try? scope.resourceID(session.id)) != nil, sessions[session.id] != session else { return }
        let isNew = sessions[session.id] == nil
        store(session)
        if isNew {
            expanded.insert(project)
            if pages[project]?.loaded != true { Task { await load(project) } }
        }
        revision &+= 1
        sessionsChanged()
    }

    private func store(_ session: TaskSession, hierarchy: ClientWorkerSession? = nil) {
        guard let task = session.workerSessionId, let project = session.projectId else { return }
        sessions[session.id] = session
        var item = tasks[task] ?? CorptieWorkerSession(id: task, projectId: project, title: session.title,
            lifecycleState: "active", createdAt: session.updatedAt, updatedAt: session.updatedAt)
        item.sessionPurpose = session.sessionPurpose
        item.processingSource = session.processingSource
        item.currentSessionId = session.awaitingStartupBinding ? nil : session.id
        item.logicalSessionId = session.logicalSessionId
        item.parentLogicalSessionId = session.parentLogicalSessionId
        item.title = session.title
        item.updatedAt = session.updatedAt
        item.executionStatus = session.executionStatus
        if let hierarchy {
            inventorySessionIDs[session.id] = hierarchy.currentSessionId
            item.hierarchy = hierarchy.hierarchy
            item.lifecycleState = hierarchy.lifecycleState
            item.resourceVersion = hierarchy.resourceVersion ?? item.resourceVersion
            item.parentWorkerSessionId = hierarchy.parentWorkerSessionId.flatMap { id in target(project)?.transport.workspaceScope?.scopedID(id) }
        }
        tasks[task] = item
    }
}

extension TaskSession {
    static func workspace(_ scope: ClientWorkspaceScope, owner: String, project: String?, title: String,
                          role: String?, updated: String, status: String, parent: String? = nil,
                          existing: TaskSession? = nil, kind: SessionKind = .worker, provider: String? = nil) -> TaskSession {
        let id = scope.scopedID(owner)
        var value = TaskSession(logicalSessionId: id, parentLogicalSessionId: parent.map(scope.scopedID),
            id: id, title: title, agent: provider ?? "", roleId: role, sessionKind: kind,
            projectId: project.map(scope.scopedID), workerSessionId: kind == .worker ? id : nil,
            status: TaskStatus(rawValue: status) ?? .complete, executionStatus: status,
            readiness: existing?.readiness, notReadyReason: existing?.notReadyReason,
            progress: 0, summary: "", suggestedOptions: nil, suggestedPrompt: nil, activityStatus: nil,
            updatedAt: updated, accent: .cyan, archived: false, pinned: false, sortOrder: nil,
            capabilities: existing?.capabilities, external: existing?.external, actions: existing?.actions,
            workspaceSessionID: existing?.workspaceSessionID, workspaceConfiguration: existing?.workspaceConfiguration,
            workspaceMode: existing?.workspaceMode)
        value.superAgentEnabled = existing?.superAgentEnabled
        return value
    }

    mutating func applyWorkspaceCapabilities(_ result: ClientSessionCapabilities, provider: String? = nil) {
        func action(_ value: ClientSessionCapabilities.Action?) -> SessionActionAvailability {
            .init(available: value?.available == true,
                  reason: value == nil ? "CAPABILITY_UNSUPPORTED" : value?.reason, retryable: value?.retryable)
        }
        let configuration = result.workspace
        let scoped = ClientWorkspaceScope.isScoped(id)
        if scoped {
            workspaceSessionID = result.sessionId
            workspaceConfiguration = configuration
            let mode = ClientSessionSuperMode(capabilities: result)
            if let previous = workspaceMode, let mode, previous.supersedes(mode) {
                superAgentEnabled = previous.enabled
            } else {
                workspaceMode = mode
                superAgentEnabled = mode?.enabled
            }
        }
        readiness = result.send.available && result.readiness != "not_ready" ? .ready : .notReady
        notReadyReason = result.notReadyReason.map { .init(code: $0.code, message: $0.message, retryable: $0.retryable) }
            ?? result.send.reason.map { .init(code: "SESSION_NOT_READY", message: $0, retryable: true) }
        capabilities = .init(canSend: result.send.available, canSendImages: result.sendImages,
            canSwitchModel: result.switchModel?.available, canSwitchReasoning: result.switchReasoning?.available,
            canInterrupt: result.stop.available, canReconnect: false, canPrepareExecution: result.preparation)
        actions = .init(fork: result.fork.map { action($0) }, resume: actions?.resume,
            prepareExecution: configuration?.prepareExecution.map { action($0) },
            delete: actions?.delete, restart: actions?.restart, disconnect: actions?.disconnect,
            send: action(result.send), interrupt: action(result.stop), approve: action(configuration?.approve),
            switchModel: action(result.switchModel), switchReasoning: action(result.switchReasoning),
            switchServiceTier: result.switchServiceTier.map { action($0) },
            updatePermissions: configuration.map { action($0.updatePermissions) },
            switchWorkspace: actions?.switchWorkspace ?? action(nil), switchProvider: action(configuration?.switchProvider))
        let providerID = result.providerId ?? provider ?? external?.provider ?? ""
        let binding = external.flatMap {
            $0.provider == providerID && $0.routingVersion == configuration?.routingVersion ? $0 : nil
        }
        external = ExternalSession(provider: providerID,
            threadId: binding?.threadId, sessionId: binding?.sessionId, agentSessionId: binding?.agentSessionId,
            connectionStatus: binding?.connectionStatus,
            currentModel: result.currentModel, currentReasoningLevel: result.currentReasoningLevel,
            currentServiceTier: result.currentServiceTier, cwd: external?.cwd, sandbox: configuration?.sandbox,
            approvalPolicy: configuration?.approvalPolicy, source: external?.source,
            logicalSessionId: scoped ? id : result.logicalSessionId, workspace: external?.workspace, routingVersion: configuration?.routingVersion,
            providerSwitchInFlight: configuration?.providerSwitchInFlight ?? (configuration?.switchProvider.reason == "PROVIDER_SWITCH_IN_FLIGHT"), providerTransition: nil)
    }
}
