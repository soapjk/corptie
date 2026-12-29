import Combine
import Foundation
import CorptieClientCore
import CorptieConversation

extension ClientProject {
    var avatarVersion: String? { hasAvatar ? updatedAt : nil }
}

/// Management pages observe connection changes independently of Session updates.
struct DesktopManagementRoute: Equatable {
    let local: Bool
    let transport: BackendTransport?
    var scope: ClientWorkspaceScope? { transport?.workspaceScope }
    var connected = true
    var ready: Bool { local || (scope != nil && connected) }
    var key: String { local ? "local" : scope?.key ?? "disconnected" }
    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.local == rhs.local && lhs.transport === rhs.transport && lhs.connected == rhs.connected
    }
    func rawID(_ id: String?) -> String? {
        guard let id else { return nil }
        if local { return ClientWorkspaceScope.isScoped(id) ? nil : id }
        return try? scope?.resourceID(id)
    }
}

struct DesktopManagementSource: Equatable, Identifiable {
    let id: String
    let name: String
    let badge: ProjectTitleDevice?
    let route: DesktopManagementRoute
    let issue: String?
    var key: String { route.local ? "local" : route.scope?.key ?? "offline:" + id }
}

struct DesktopDeviceCoverage: Equatable {
    let local: Bool
    let remote: Bool
}

/// Device access and the scoped part of AppStateStore. A local State Sync reset
/// must never replace a different host's inventory or advance its checkpoint.
@MainActor
final class DesktopProjectDirectory: ObservableObject {
    struct Page {
        var loadingRequest: UInt64?
        var loading: Bool { loadingRequest != nil }
        var loaded = false
        var error: String?
        var eventsUpdate: String?
        var accessIssue: ProjectAccessIssue?
        var retryable = false
    }

    @Published private(set) var revision: UInt64 = 0
    let hostListChanged = PassthroughSubject<Void, Never>()
    let automationUpdates = PassthroughSubject<(scope: ClientWorkspaceScope, page: ClientControlUpdate), Never>()
    let worktreeUpdates = PassthroughSubject<(scope: ClientWorkspaceScope, repository: String?), Never>()
    private(set) var hosts: [ProjectDevice] = [] {
        didSet { if hosts != oldValue { hostListChanged.send() } }
    }
    private(set) var pages: [String: Page] = [:]
    private(set) var projects: [String: Project] = [:]
    private(set) var tasks: [String: CorptieWorkerSession] = [:]
    private(set) var sessions: [String: TaskSession] = [:]
    private(set) var archives: [String: [TaskSession]] = [:]
    private(set) var archivedSessions: [String: TaskSession] = [:]
    private(set) var archiveRevision: UInt64 = 0
    private var archiveHosts: [String: String] = [:]
    var archiveSources: [String] { visibleHosts.compactMap { routes[$0.id] == nil ? nil : $0.id } }
    var visibleArchives: [TaskSession] { archiveSources.flatMap { archives[$0] ?? [] } }
    private(set) var discoveryError: String?
    private var rolePages: [ClientWorkspaceScope: [ClientControlItem]] = [:]
    private var roleReads: [String: Task<Void, Never>] = [:]
    private var roleIndex: [ClientWorkspaceScope: [String: ClientControlItem]] = [:]
    private var roleRevisions: [String: UInt64] = [:]
    func roleRevision(on hostID: String) -> UInt64 { roleRevisions[hostID] ?? 0 }

    func creationHost(_ key: String) -> ProjectDevice? {
        visibleHosts.first { routes[$0.id]?.workspaceScope?.key == key }
    }

    func creationRoute(_ key: String) -> BackendTransport? {
        guard let host = creationHost(key) else { return nil }
        return routes[host.id]
    }

    func roles(on scope: ClientWorkspaceScope) -> [ClientControlItem] {
        rolePages[scope] ?? []
    }

    func role(_ key: BotChatKey) -> ClientControlItem? {
        guard let scope = key.workspace, let id = key.roleID else { return nil }
        return roleIndex[scope]?[id]
    }

    var availableRemoteRoleIDs: [String] {
        visibleHosts.flatMap { host -> [String] in
            guard let scope = routes[host.id]?.workspaceScope else { return [] }
            return roles(on: scope).compactMap { $0.status == "available" ? scope.scopedID($0.id) : nil }
        }
    }

    var creationHosts: [CreationHostOption] {
        var result: [CreationHostOption] = []
        if includesLocal {
            result.append(.init(id: Self.localID, device: .init(id: Self.localID, icon: .local, name: L10n("本机")), showSingleBadge: false))
        }
        for host in visibleHosts {
            let key = routes[host.id]?.workspaceScope?.key
            result.append(.init(id: key ?? host.id, device: host.titleDevice,
                                issue: key == nil || pages[host.id]?.error != nil ? L10n("设备暂不可用") : nil))
        }
        return result
    }

    func allowsCreation(on host: String) -> Bool {
        host == Self.localID ? includesLocal : creationHost(host).map { pages[$0.id]?.error == nil } == true
    }

    private func receiveRoles(_ page: ClientControlUpdate, host: String, route: BackendTransport) {
        guard let scope = route.workspaceScope, page.kind == .roles else { return }
        roleReads[host]?.cancel()
        roleReads[host] = Task { [weak self] in
            do {
                let items = try await ClientControlAPI(transport: route).roleDirectory(page)
                guard !Task.isCancelled, let self, self.routes[host] === route else { return }
                self.roleReads[host] = nil
                guard self.rolePages[scope] != items else { return }
                self.rolePages[scope] = items
                self.roleIndex[scope] = items.reduce(into: [:]) { $0[$1.id] = $1 }
                self.roleRevisions[scope.key, default: 0] &+= 1
                self.revision &+= 1
            } catch {
                guard !Task.isCancelled, let self, self.routes[host] === route else { return }
                self.roleReads[host] = nil
                if ProjectAccessIssue(error) != nil { self.remove(host) }
            }
        }
    }

    private var routes: [String: BackendTransport] = [:] {
        didSet {
            guard defaults != nil else { return }
            for (id, old) in oldValue where routes[id] !== old {
                inventoryStreams.removeValue(forKey: id)?.cancel()
                roleReads.removeValue(forKey: id)?.cancel()
                if let scope = old.workspaceScope {
                    rolePages[scope] = nil
                    roleIndex[scope] = nil
                    roleRevisions[scope.key] = nil
                }
                if let scope = old.workspaceScope, routes[id]?.workspaceScope != scope {
                    Task { try? await ClientInventoryStore.shared.remove(scope: scope.key) }
                }
            }
            for (id, route) in routes where inventoryStreams[id] == nil {
                if let scope = route.workspaceScope, remoteInboxes[scope] == nil, let defaults {
                    remoteInboxes[scope] = OperationNotificationInbox(defaults: defaults, scope: scope.key)
                }
                inventoryStreams[id] = observeInventory(id, route: route)
            }
            let active = Set(routes.values.compactMap(\.workspaceScope))
            remoteInboxes = remoteInboxes.filter { active.contains($0.key) }
            // Only backend-managed routes can be published to a third device.
            let scopes = Set(routes.compactMap { id, route in
                id.hasPrefix("cloud.") ? nil : route.workspaceScope
            })
            for scope in publishedHosts.keys where !scopes.contains(scope) {
                publishedHosts.removeValue(forKey: scope)?.cancel()
            }
            for scope in scopes where publishedHosts[scope] == nil {
                publishedHosts[scope] = Task { await Self.publishConnection(scope) }
            }
        }
    }
    private var remoteInboxes: [ClientWorkspaceScope: OperationNotificationInbox] = [:]

    func inbox(for host: ProjectDevice) -> OperationNotificationInbox? {
        guard pages[host.id]?.loaded == true, let scope = connection(to: host)?.workspaceScope else { return nil }
        return remoteInboxes[scope]
    }

    func complete(_ event: OperationNotificationEvent, on host: ProjectDevice) {
        guard let scope = connection(to: host)?.workspaceScope else { return }
        remoteInboxes[scope]?.record(event, preferences: OperationNotificationManager.shared.preferences)
    }

    private var publishedHosts: [ClientWorkspaceScope: Task<Void, Never>] = [:]

    private var inventoryStreams: [String: Task<Void, Never>] = [:]
    private var inventoryRevisions: [String: Int] = [:]
    private var runtimeOwners: [String: String] = [:]
    private var discoveryRetry: Task<Void, Never>?

    deinit {
        discoveryRetry?.cancel()
        for task in inventoryStreams.values { task.cancel() }
        for task in roleReads.values { task.cancel() }
        for task in reconnectTasks.values { task.cancel() }
        for task in publishedHosts.values { task.cancel() }
    }

    // Keep one stream per authenticated route. Windows and sidebar expansion
    // never own subscriptions. Route replacement also cancels queued frames.
    func observeInventory(_ host: String, route: BackendTransport,
                          cache: ClientInventoryStore = .shared) -> Task<Void, Never> {
        Task { [weak self] in
            guard let scope = route.workspaceScope else { return }
            var checkpoint = self?.inventoryRevisions[host] ?? 0
            var restored: ClientInventoryDelta?
            if checkpoint == 0 {
                restored = try? await cache.load(scope: scope.key)
                checkpoint = restored?.revision ?? 0
            }
            var delay = 1
            while !Task.isCancelled, self?.routes[host] === route {
                do {
                    let stream = ClientEvents(transport: route).subscribeRealtime(
                        sessionId: nil, stateRevision: checkpoint, backgroundTimelineLimit: 0)
                    for try await event in stream {
                        guard !Task.isCancelled, let self, self.routes[host] === route else { return }
                        if case .ready(let ready) = event {
                            if let icon = ready.deviceIcon, case .configured(let saved) = self.hosts.first(where: { $0.id == host }) {
                                SSHDeviceIcons.shared.update(icon, for: saved)
                            }
                            continue
                        }
                        // The authenticated stream already multiplexes operation events.
                        if case .controlPage(let page) = event {
                            if page.kind == .repositories {
                                self.worktreeUpdates.send((scope, nil))
                            } else if page.kind == .automations {
                                self.automationUpdates.send((scope, page))
                            } else if page.kind == .roles {
                                self.receiveRoles(page, host: host, route: route)
                            }
                            continue
                        }
                        guard case .inventory(let delta) = event else {
                            if case .operation(let job) = event {
                                self.worktreeUpdates.send((scope, job.repositoryId))
                            }
                            self.observeNotification(event, scope: scope)
                            continue
                        }
                        // Only disclose the cached directory after the target accepts this principal.
                        try delta.validate(after: checkpoint)
                        if let restored, !delta.reset { try self.receive(restored, on: host, route: route) }
                        restored = nil
                        try self.receive(delta, on: host, route: route)
                        delay = 1
                        if delta.reset || delta.revision != checkpoint {
                            checkpoint = delta.revision
                            do { try await cache.apply(delta, scope: scope.key) }
                            catch {
                                // Losing a disk checkpoint must not stop a healthy live stream.
                                try? await cache.remove(scope: scope.key)
                            }
                        }
                    }
                    try Task.checkCancellation()
                    throw URLError(.networkConnectionLost)
                } catch {
                    guard !Task.isCancelled, let self, self.routes[host] === route else { return }
                    if let update = error as? ClientUpdateRequired {
                        // Keep the authenticated route and its last inventory available.
                        self.pages[host, default: Page()].eventsUpdate = update.message
                        self.revision &+= 1
                        return
                    }
                    let issue = ProjectAccessIssue(error)
                    if issue != nil { self.remove(host) }
                    self.pages[host] = Page(loaded: false, error: issue?.message ?? error.localizedDescription,
                                            accessIssue: issue, retryable: issue == nil)
                    self.revision &+= 1
                    if issue != nil { return }
                    if self.hosts.contains(where: { $0.id == host && $0.isCloud }) {
                        self.routes[host] = nil
                        self.scheduleDiscovery()
                        return
                    }
                    if error is DecodingError || (error as? ClientConnectionError) != nil {
                        checkpoint = 0
                        restored = nil
                    }
                }
                do { try await Task.sleep(for: .seconds(delay)) } catch { return }
                delay = min(60, delay * 2)
            }
        }
    }

    private func observeNotification(_ update: ClientRealtimeUpdate, scope: ClientWorkspaceScope) {
        guard let inbox = remoteInboxes[scope] else { return }
        let event: OperationNotificationEvent?
        switch update {
        case .operation(let job): event = inbox.ledger.observe(job)
        case .operationNotice(let notice): event = notice.notification
        case .userDecisionNotice(let notice):
            if notice.resolved == true { inbox.resolve(notice.id); return }
            event = notice.notification
        default: return
        }
        if let event { inbox.record(event, preferences: OperationNotificationManager.shared.preferences) }
    }

    func receive(_ delta: ClientInventoryDelta, on host: String, route: BackendTransport) throws {
        guard routes[host] === route, let scope = route.workspaceScope else { throw ClientConnectionError.invalidCredential }
        try delta.validate(after: inventoryRevisions[host] ?? 0)
        let wasConnected = pages[host]?.loaded == true
        pages[host] = Page(loaded: true)
        inventoryRevisions[host] = delta.revision
        let rows = delta.upserts
        let removed = delta.deletes
        if !delta.reset, rows.projects.isEmpty, rows.workerSessions.isEmpty, rows.sessions.isEmpty,
           removed.projects.isEmpty, removed.sessions.isEmpty, removed.workerSessions.isEmpty {
            if !wasConnected { revision &+= 1 }
            return
        }
        let key = scope.scopedID
        var staleProjects = Set(removed.projects.map(key))
        var stale = Set(removed.workerSessions.map(key))
        if delta.reset {
            staleProjects = Set(projectIDs[host] ?? []).subtracting(rows.projects.map { key($0.id) })
            stale = Set(sessions.keys.filter { $0.hasPrefix(scope.key + ":") })
        }
        for id in removed.sessions {
            if let owner = runtimeOwners[key(id)] { stale.insert(owner) }
        }
        for project in rows.projects {
            var item = upsert(host, scope: scope, id: project.id, project: project,
                              avatarVersion: project.avatarVersion, first: false)
            item.sessionAutomation = project.sessionAutomation
            item.status = project.status
            item.updatedAt = project.updatedAt
            item.description = project.description ?? ""
            projects[item.id] = item
        }

        // Join the two projections by their actual runtime link. An owner ID
        // is never a substitute for a missing runtime row.
        var runtime: [String: ClientSession] = [:]
        for row in rows.sessions {
            let owner = row.logicalSessionId ?? row.id
            if row.archived {
                if inventorySessionIDs[key(owner)] == row.id { stale.insert(key(owner)) }
                continue
            }
            if let old = runtimeOwners[key(row.id)], old != key(owner) { stale.insert(old) }
            runtime[owner] = row
        }
        for worker in rows.workerSessions where worker.sessionPurpose != .coordinationShadow {
            guard let owner = worker.logicalSessionId else { continue }
            let id = key(owner)
            if worker.archived { stale.insert(id); continue }
            guard hostIDs[key(worker.projectId)] == host else { continue }
            let row = runtime.removeValue(forKey: owner)
            let bound = row?.sessionPurpose != .coordinationShadow && row?.id == worker.currentSessionId && row?.workerSessionId == owner
                && row?.projectId == worker.projectId ? row : nil
            let previous = sessions[id]
            let sameBinding = worker.currentSessionId != nil && worker.currentSessionId == (inventorySessionIDs[id] ?? previous?.workspaceSessionID)
            var value = TaskSession.workspace(scope, owner: owner, project: worker.projectId, title: worker.title,
                role: bound?.roleId ?? worker.mainAgentId, updated: bound?.updatedAt ?? worker.updatedAt,
                status: worker.executionStatus, parent: worker.parentLogicalSessionId, existing: sameBinding ? previous : nil,
                pinned: bound?.pinned ?? previous?.pinned ?? false, activity: bound?.activityStatus ?? previous?.activityStatus,
                provider: bound?.providerId ?? worker.providerId)
            value.replyPreview = bound?.replyPreview ?? worker.replyPreview
            value.sessionPurpose = worker.sessionPurpose
            value.processingSource = worker.processingSource
            value.lifecycleState = worker.lifecycleState
            value.sortAt = worker.sortAt
            value.hasPendingScheduledWake = worker.hasPendingScheduledWake
            value.awaitingStartupBinding = worker.currentSessionId?.isEmpty != false
            if let bound { value.applyDirectoryRow(bound, previous: sameBinding ? previous : nil) }
            else if sameBinding, let previous { value.keepRuntimeSummary(previous) }
            value.workspaceSessionID = worker.currentSessionId
            bindRuntime(worker.currentSessionId, to: id, scope: scope)
            chatHosts[id] = nil
            store(value, hierarchy: worker)
            stale.remove(id)
        }
        for (owner, row) in runtime {
            guard let kind = row.sessionKind.flatMap(SessionKind.init(rawValue:)) else { continue }
            let id = key(owner)
            let previous = (inventorySessionIDs[id] ?? sessions[id]?.workspaceSessionID) == row.id ? sessions[id] : nil
            if let project = row.projectId, let registered = hostIDs[key(project)], registered != host { continue }
            // A runtime may arrive before its worker metadata. It remains a
            // session row and must never replace another worker's binding.
            let shadow = row.sessionPurpose == .coordinationShadow
            if kind == .worker {
                guard shadow || row.workerSessionId == nil || row.workerSessionId == owner else { continue }
                if let task = tasks[id], !shadow {
                    guard row.projectId.map(key) == task.projectId, inventorySessionIDs[id] == row.id else { continue }
                }
            }
            var value = TaskSession.workspace(scope, owner: owner, project: row.projectId, title: row.title,
                role: row.roleId, updated: row.updatedAt, status: row.executionStatus,
                parent: row.parentLogicalSessionId, existing: previous, kind: kind,
                pinned: row.pinned, activity: row.activityStatus, provider: row.providerId)
            value.logicalSessionId = row.logicalSessionId.map(key)
            value.workerSessionId = kind == .worker ? row.workerSessionId.map(key) : nil
            value.shadowOwnerSessionId = row.shadowOwnerSessionId.map(key)
            value.replyPreview = row.replyPreview
            value.sessionPurpose = row.sessionPurpose
            value.processingSource = row.processingSource
            value.lifecycleState = row.lifecycleState
            value.awaitingStartupBinding = row.awaitingStartupBinding
            value.applyDirectoryRow(row, previous: previous)
            bindRuntime(row.id, to: id, scope: scope)
            if kind == .worker, !shadow, tasks[id] != nil {
                store(value)
            } else {
                tasks[id] = nil
                chatHosts[id] = host
                sessions[id] = value
            }
            stale.remove(id)
        }
        if !staleProjects.isEmpty {
            projectIDs[host]?.removeAll { staleProjects.contains($0) }
            stale.formUnion(sessions.values.compactMap { staleProjects.contains($0.projectId ?? "") ? $0.id : nil })
            for id in staleProjects { projects[id] = nil; hostIDs[id] = nil; avatarVersions[id] = nil }
        }
        for id in stale {
            bindRuntime(nil, to: id, scope: scope)
            chatHosts[id] = nil
            sessions[id] = nil
            tasks[id] = nil
        }
        let archiveKey = Self.archiveKey(host)
        if pages[archiveKey] != nil && (delta.reset || !removed.sessions.isEmpty ||
            rows.workerSessions.contains(where: \.archived) || rows.sessions.contains(where: { $0.logicalSessionId.map { archivedSessions[key($0)] != nil } == true })) {
            Task { [weak self] in await self?.load(archiveKey) }
        }
        revision &+= 1
        sessionsChanged(delta.reset || !rows.workerSessions.isEmpty || !stale.isEmpty,
                        delta.reset || !rows.projects.isEmpty || !staleProjects.isEmpty)
    }

    private func bindRuntime(_ row: String?, to owner: String, scope: ClientWorkspaceScope) {
        if let old = inventorySessionIDs[owner], old != row, runtimeOwners[scope.scopedID(old)] == owner {
            runtimeOwners[scope.scopedID(old)] = nil
        }
        inventorySessionIDs[owner] = row
        if let row { runtimeOwners[scope.scopedID(row)] = owner }
    }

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

    // Skip the current reconnect delay without changing the user's connection intent.
    func backendReady(_ host: SSHConnectionResource) {
        guard intent(host) == .automatic, pages[host.id]?.accessIssue == nil,
              pages[host.id]?.loading != true, pages[host.id]?.loaded != true,
              hosts.contains(where: { $0.hasSameAccess(as: .configured(host)) }) else { return }
        if let route = routes[host.id] {
            guard pages[host.id]?.error != nil else { return }
            inventoryStreams[host.id]?.cancel()
            inventoryStreams[host.id] = observeInventory(host.id, route: route)
        } else {
            reconnectTasks.removeValue(forKey: host.id)?.cancel()
            scheduleConnection(host, immediate: true)
        }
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
    var visibleHosts: [ProjectDevice] {
        let selected = hosts.filter { selection.includes($0.id) }
        // A registration is not a server ID. Only deduplicate after /me
        // authenticates both routes. Keep each principal's caches separate.
        let direct = Set(selected.compactMap { $0.isCloud ? routes[$0.id]?.workspaceScope?.hostID : nil })
        guard !direct.isEmpty else { return selected }
        return selected.filter { host in
            guard !host.isCloud, let id = routes[host.id]?.workspaceScope?.hostID else { return true }
            return !direct.contains(id)
        }
    }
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

    func registration(for scope: ClientWorkspaceScope?) -> String? {
        guard let scope else { return Self.localID }
        return hosts.first { routes[$0.id]?.workspaceScope == scope }?.id
    }

    func include(_ scope: ClientWorkspaceScope?) {
        guard let id = registration(for: scope), let selected = selection.ids else { return }
        selectDevices(selected.union([id]))
    }

    var managementSources: [DesktopManagementSource] {
        var result: [DesktopManagementSource] = []
        if includesLocal {
            result.append(.init(id: Self.localID, name: L10n("本机"), badge: nil,
                                route: .init(local: true, transport: nil), issue: nil))
        }
        var keys = Set<ClientWorkspaceScope>()
        for host in visibleHosts {
            let route = DesktopManagementRoute(local: false, transport: routes[host.id], connected: pages[host.id]?.error == nil)
            if let scope = route.scope, !keys.insert(scope).inserted { continue }
            result.append(.init(id: host.id, name: host.label, badge: host.titleDevice, route: route,
                                issue: route.ready ? nil : pages[host.id]?.error ?? L10n("设备未连接")))
        }
        return result
    }

    var managementSourceUpdates: AnyPublisher<[DesktopManagementSource], Never> {
        $revision.map { [unowned self] _ in managementSources }.removeDuplicates().eraseToAnyPublisher()
    }

    func canUse(_ source: DesktopManagementSource) -> Bool {
        guard source.route.ready else { return false }
        if source.route.local { return includesLocal }
        return selection.includes(source.id) && routes[source.id] === source.route.transport
            && pages[source.id]?.error == nil
    }

    func connection(to host: ProjectDevice) -> BackendTransport? {
        guard let route = routes[host.id], hosts.contains(where: { $0.hasSameAccess(as: host) }) else { return nil }
        return route
    }

    // Linked rows can refer to a runtime ID. Never resolve it against another device.
    func presentationID(_ raw: String, from source: String?) -> String? {
        guard let source, ClientWorkspaceScope.isScoped(source) else { return raw }
        guard let scope = try? route(for: source).workspaceScope else { return nil }
        return presentationID(raw, in: scope)
    }

    func presentationID(_ raw: String, in scope: ClientWorkspaceScope) -> String? {
        guard !ClientWorkspaceScope.isScoped(raw), routes.values.contains(where: { $0.workspaceScope == scope }) else { return nil }
        let id = scope.scopedID(raw)
        return runtimeOwners[id] ?? id
    }

    func hostID(for id: String) -> String? {
        chatHosts[id] ?? hostIDs[sessions[id]?.projectId ?? tasks[id]?.projectId ?? id] ?? archiveHosts[id]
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
        return sessionTarget(raw, on: host)
    }

    func sessionTarget(_ raw: String, on host: ProjectDevice) -> String? {
        guard includesDevice(host), let scope = connection(to: host)?.workspaceScope else { return nil }
        let id = scope.scopedID(raw)
        if sessions[id] != nil, hostID(for: id) == host.id { return id }
        guard let owner = runtimeOwners[id], hostID(for: owner) == host.id else { return nil }
        return owner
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
            guard routes[host.id] == nil, pages[host.id]?.loading != true,
                  pages[host.id]?.accessIssue == nil || refresh else { continue }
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
                // The archive view observes newly connected routes.
                Task { await load(host.id) }
            }
        }
    }

    static func archiveKey(_ host: String) -> String { "sidebar:archive:" + host }

    private let sessionsChanged: (_ tasks: Bool, _ projects: Bool) -> Void

    init(defaults: UserDefaults? = nil, sessionsChanged: @escaping (Bool, Bool) -> Void = { _, _ in }) {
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
                // Only an explicit user choice can broaden a remote-only selection
                // to include this Mac when its last selected grant disappears.
                if selection.ids?.isDisjoint(with: availableIDs) != true { updateSelection(selection.ids) }
            } else {
                // A project creation receipt can add a host during discovery.
                // This response cannot authoritatively remove that host.
                let current = Set(hosts.map(\.id))
                hosts.append(contentsOf: found.filter { !current.contains($0.id) })
                hasDirectory = false
            }
            discoveryError = nil
            restoreConfiguredHosts()
            if refresh {
                for (id, route) in routes where pages[id]?.eventsUpdate != nil {
                    pages[id]?.eventsUpdate = nil
                    inventoryStreams[id]?.cancel()
                    inventoryStreams[id] = observeInventory(id, route: route)
                }
            }
            if loadAfterDiscovery { loadVisibleProjects(refresh: refresh) }
            discoveryRetry?.cancel()
            discoveryRetry = nil
        } catch is CancellationError { return }
        catch {
            discoveryError = error.localizedDescription
            scheduleDiscovery()
        }
    }

    private func scheduleDiscovery() {
        guard defaults != nil, discoveryRetry == nil else { return }
        discoveryRetry = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(10)) } catch { return }
            self?.discoveryRetry = nil
            await self?.discover()
        }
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
              let resource = try? scope.resourceID(id) else { throw ClientConnectionError.invalidCredential }
        // A runtime identifier can keep a row visible while its owner is
        // unavailable. It cannot serve as a logical session route.
        if let session = sessions[id] ?? archivedSessions[id] {
            guard session.logicalSessionId == id else { throw ClientConnectionError.invalidResponse }
            _ = try ClientSessionOwnershipContract.requireLogicalID(resource)
        }
        return route
    }

    @discardableResult
    func insert(_ target: RemoteProjectTarget) throws -> Project {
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
        revision &+= 1
        sessionsChanged(false, true)
        return project
    }

    private func upsert(_ host: String, scope: ClientWorkspaceScope, id: String, project source: some ClientProjectNaming,
                        avatarVersion: String?, first: Bool) -> Project {
        let key = scope.scopedID(id)
        let project = Project(maintenanceBranch: source.maintenanceBranch, maintenanceBranchIsMain: source.maintenanceBranchIsMain,
            id: key, workspaceId: scope.key, name: source.name, description: "",
            status: "active", profile: "general", tags: [], createdAt: "", updatedAt: "")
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
        if let scope = routes[host]?.workspaceScope {
            runtimeOwners = runtimeOwners.filter { !$0.key.hasPrefix(scope.key + ":") }
        }
        inventoryRevisions[host] = nil
        routes[host] = nil
        pages[Self.archiveKey(host)] = nil
        replaceArchive(nil, on: host)
        let removed = chatHosts.filter { $0.value == host }.keys
        for id in removed {
            chatHosts[id] = nil
            inventorySessionIDs[id] = nil
            sessions[id] = nil
        }
        pages[host] = nil
        let ids = Set(projectIDs.removeValue(forKey: host) ?? [])
        removeProjects(ids)
        if !removed.isEmpty || !ids.isEmpty { sessionsChanged(!ids.isEmpty, !ids.isEmpty) }
    }

    private func removeProjects(_ ids: Set<String>) {
        guard !ids.isEmpty else { return }
        for id in ids {
            projects[id] = nil
            hostIDs[id] = nil
            avatarVersions[id] = nil
            pages[id] = nil
        }
        for task in tasks.values where ids.contains(task.projectId) {
            pages[task.id] = nil
            tasks[task.id] = nil
        }
        sessions = sessions.filter { !ids.contains($0.value.projectId ?? "") }
        chatHosts = chatHosts.filter { sessions[$0.key] != nil }
        inventorySessionIDs = inventorySessionIDs.filter { sessions[$0.key] != nil }
    }

    func load(_ key: String, connect: Bool = false) async {
        guard pages[key]?.loading != true else { return }
        let root = hosts.first { $0.id == key }
        if case .configured(let saved) = root {
            if connect {
                preferences?.set(.automatic, for: Self.intentKey(saved))
            } else if routes[key] == nil && intent(saved) != .automatic { return }
        }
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
                try await loadArchive(on: host.id)
            } else if let host = root {
                let route = try await host.connect()
                guard pages[key]?.loadingRequest == request, !Task.isCancelled else { return }
                guard let scope = route.workspaceScope else { throw ClientConnectionError.invalidCredential }
                if let prior = routes[key], prior.workspaceScope != scope { remove(key) }
                if routes[key]?.sharesWorkspaceConnection(with: route) != true { routes[key] = route }
                pages[key] = Page(loaded: inventoryRevisions[key] != nil)
            }
        } catch is CancellationError { return }
        catch {
            guard !Task.isCancelled, pages[key]?.loadingRequest == request else { return }
            let issue = ProjectAccessIssue(error)
            if issue == .denied {
                if let host = hosts.first(where: { Self.archiveKey($0.id) == key }) { remove(host.id) }
                if routes[key] != nil {
                    remove(key)
                    pages[key] = Page()
                }
            }
            pages[key]?.accessIssue = issue
            pages[key]?.error = issue?.message ?? error.localizedDescription
            if case .shared = root, issue == nil { scheduleDiscovery() }
            if root?.isCloud == true, issue == nil { scheduleDiscovery() }
            if case .configured(let saved) = root {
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

    // Archived rows have their own index. They never participate in the active list.
    private func replaceArchive(_ rows: [TaskSession]?, on host: String) {
        guard archives[host] != rows else { return }
        for row in archives[host] ?? [] {
            archivedSessions[row.id] = nil
            archiveHosts[row.id] = nil
        }
        archives[host] = rows
        for row in rows ?? [] {
            archivedSessions[row.id] = row
            archiveHosts[row.id] = host
        }
        archiveRevision &+= 1
    }

    func archivedTask(_ id: String) -> CorptieWorkerSession? {
        guard let row = archivedSessions[id], !row.isCoordinationShadow, row.workerSessionId == id, let project = row.projectId else { return nil }
        return CorptieWorkerSession(logicalSessionId: id, parentLogicalSessionId: row.parentLogicalSessionId,
            id: id, projectId: project, parentWorkerSessionId: row.parentLogicalSessionId, title: row.title,
            lifecycleState: row.lifecycleState ?? "done", archived: true, mainRoleId: row.roleId, currentSessionId: id,
            executionStatus: row.executionStatus, createdAt: row.updatedAt, updatedAt: row.updatedAt)
    }

    func removeArchivedSession(_ id: String) {
        guard let host = archiveHosts[id] else { return }
        replaceArchive(archives[host]?.filter { $0.id != id }, on: host)
        revision &+= 1
    }

    static func archive(_ archived: Bool, owner: String, route: BackendTransport) async throws {
        let request = UUID().uuidString
        let receipt = try await ClientSessionAPI(transport: route).workerSessionCommand(
            logicalSessionID: owner, command: .archive, body: ClientWorkerSessionArchive(requestId: request, archived: archived))
        try receipt.requireCompletion(request, kind: ClientWorkerSessionCommand.archive.kind)
    }

    private func loadArchive(on host: String) async throws {
        guard let route = routes[host], let scope = route.workspaceScope else {
            throw ClientConnectionError.invalidCredential
        }
        let inventory = ClientInventory(transport: route)
        var rows: [TaskSession] = []
        var seen = Set<String>()
        var cursor: String?
        var cursors = Set<String>()
        while true {
            let page = try await inventory.sessions(cursor: cursor, archived: true)
            try Task.checkCancellation()
            guard routes[host] === route else { return }
            for item in page.items where item.archived {
                let owner = item.logicalSessionId ?? item.id
                guard let kind = item.sessionKind.flatMap(SessionKind.init(rawValue:)),
                      seen.insert(scope.scopedID(owner)).inserted else { continue }
                var row = TaskSession.workspace(scope, owner: owner, project: item.projectId, title: item.title,
                    role: item.roleId, updated: item.updatedAt, status: item.executionStatus,
                    parent: item.parentLogicalSessionId, kind: kind, pinned: item.pinned, archived: true, provider: item.providerId)
                row.logicalSessionId = item.logicalSessionId.map(scope.scopedID)
                row.workerSessionId = kind == .worker ? item.workerSessionId.map(scope.scopedID) : nil
                row.shadowOwnerSessionId = item.shadowOwnerSessionId.map(scope.scopedID)
                row.sessionPurpose = item.sessionPurpose
                row.processingSource = item.processingSource
                row.replyPreview = item.replyPreview
                row.lifecycleState = item.lifecycleState
                row.applyDirectoryRow(item, previous: nil)
                rows.append(row)
            }
            guard page.hasMore else { break }
            guard let next = page.nextCursor, !next.isEmpty, cursors.insert(next).inserted else {
                throw ClientConnectionError.invalidResponse
            }
            cursor = next
        }
        replaceArchive(rows, on: host)
        pages[Self.archiveKey(host)] = Page(loaded: true)
    }

    func accept(_ session: TaskSession) {
        if session.isPersonalChat, sessions[session.id] == nil,
           let scoped = ClientWorkspaceScope.parse(session.id),
           let host = creationHost(scoped.scope.key) {
            chatHosts[session.id] = host.id
            bindRuntime(session.workspaceSessionID, to: session.id, scope: scoped.scope)
            sessions[session.id] = session
            revision &+= 1
            sessionsChanged(true, false)
            return
        }
        if chatHosts[session.id] != nil {
            guard let previous = sessions[session.id], previous != session,
                  session.sessionKind == previous.sessionKind, session.projectId == previous.projectId,
                  session.logicalSessionId == previous.logicalSessionId, session.workerSessionId == previous.workerSessionId,
                  session.isCoordinationShadow == previous.isCoordinationShadow,
                  session.shadowOwnerSessionId == previous.shadowOwnerSessionId,
                  (try? route(for: session.id)) != nil else { return }
            sessions[session.id] = session
            revision &+= 1
            sessionsChanged(false, false)
            return
        }
        guard let project = session.projectId, !session.isCoordinationShadow,
              session.workerSessionId == session.id, session.logicalSessionId == session.id,
              let scope = target(project)?.transport.workspaceScope,
              (try? scope.resourceID(session.id)) != nil, sessions[session.id] != session else { return }
        bindRuntime(session.workspaceSessionID, to: session.id, scope: scope)
        store(session)
        revision &+= 1
        sessionsChanged(true, false)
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
        item.projectId = project
        item.parentWorkerSessionId = session.parentLogicalSessionId
        item.lifecycleState = session.lifecycleState ?? item.lifecycleState
        item.hasPendingScheduledWake = session.hasPendingScheduledWake
        item.mainRoleId = session.roleId
        item.updatedAt = session.updatedAt
        item.executionStatus = session.executionStatus
        if let hierarchy {
            item.hierarchy = hierarchy.hierarchy
            item.deletionStatus = hierarchy.deletionStatus
            item.autoTitleEnabled = hierarchy.autoTitleEnabled
            item.coordinationEnabled = hierarchy.coordinationEnabled
            item.createdAt = hierarchy.createdAt ?? item.createdAt
            item.revision = hierarchy.revision ?? item.revision
            item.lifecycleState = hierarchy.lifecycleState
            item.resourceVersion = hierarchy.resourceVersion ?? item.resourceVersion
            item.parentWorkerSessionId = hierarchy.parentWorkerSessionId.flatMap { id in target(project)?.transport.workspaceScope?.scopedID(id) }
        }
        tasks[task] = item
    }
}

extension ClientCommandReceipt {
    @MainActor func requireCompletion(_ request: String, kind expected: String) throws {
        guard schemaVersion == 1, requestId == request, journalKind == expected else {
            throw ClientConnectionError.invalidResponse
        }
        guard status == "completed" else {
            throw BackendError.message(errorCode ?? L10n("操作尚未确认，请检查会话状态。"))
        }
    }
}

extension TaskSession {
    var canRequestRestart: Bool {
        actions?.restart?.available ?? (ClientWorkspaceScope.isScoped(id) && workerSessionId == id
            && !awaitingStartupBinding && archived != true && workspaceSessionID != nil)
    }

    static func workspace(_ scope: ClientWorkspaceScope, owner: String, project: String?, title: String,
                          role: String?, updated: String, status: String, parent: String? = nil,
                          existing: TaskSession? = nil, kind: SessionKind = .worker, pinned: Bool = false,
                          activity: String? = nil, archived: Bool = false, provider: String? = nil) -> TaskSession {
        let id = scope.scopedID(owner)
        var value = TaskSession(logicalSessionId: id, parentLogicalSessionId: parent.map(scope.scopedID),
            id: id, title: title, agent: provider ?? "", roleId: role, sessionKind: kind,
            projectId: project.map(scope.scopedID), workerSessionId: kind == .worker ? id : nil,
            status: TaskStatus(rawValue: status) ?? .complete, executionStatus: status,
            readiness: existing?.readiness, notReadyReason: existing?.notReadyReason,
            progress: 0, summary: "", suggestedOptions: nil, suggestedPrompt: nil, activityStatus: activity,
            updatedAt: updated, accent: .cyan, archived: archived, pinned: pinned, sortOrder: nil,
            capabilities: existing?.capabilities, external: existing?.external, actions: existing?.actions,
            workspaceSessionID: existing?.workspaceSessionID, workspaceConfiguration: existing?.workspaceConfiguration,
            workspaceMode: existing?.workspaceMode)
        value.superAgentEnabled = existing?.superAgentEnabled
        return value
    }

    mutating func applyDirectoryRow(_ row: ClientSession, previous: TaskSession?) {
        workspaceSessionID = row.id
        lastMessageAt = row.lastMessageAt
        sortAt = row.sortAt ?? sortAt
        lastAgentMessageSequence = row.lastAgentMessageSequence
        lastReadMessageSequence = max(previous?.lastReadMessageSequence ?? 0, row.lastReadMessageSequence)
        executionTurn = row.executionTurn
        verificationPause = row.verificationPause
        activeScheduledTaskCount = row.activeScheduledTaskCount
        summary = row.summary ?? ""
        routingVersion = row.routingVersion
        if external?.routingVersion == row.routingVersion, let sandbox = row.sandbox, let policy = row.approvalPolicy {
            external?.sandbox = sandbox
            external?.approvalPolicy = policy
        }
        hasRunningRequestShadow = row.hasRunningRequestShadow
        runningRequestShadowCount = row.runningRequestShadowCount
        if let mode = ClientSessionSuperMode(session: row) {
            if workspaceMode?.supersedes(mode) != true { workspaceMode = mode }
            superAgentEnabled = workspaceMode?.enabled
        } else if workspaceMode?.sessionID != row.id {
            workspaceMode = nil
            superAgentEnabled = row.superAgentEnabled
        }
    }

    mutating func keepRuntimeSummary(_ previous: TaskSession) {
        lastMessageAt = previous.lastMessageAt
        lastAgentMessageSequence = previous.lastAgentMessageSequence
        lastReadMessageSequence = previous.lastReadMessageSequence
        executionTurn = previous.executionTurn
        verificationPause = previous.verificationPause
        activeScheduledTaskCount = previous.activeScheduledTaskCount
        summary = previous.summary
        routingVersion = previous.routingVersion
        hasRunningRequestShadow = previous.hasRunningRequestShadow
        runningRequestShadowCount = previous.runningRequestShadowCount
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
            switchWorkspace: actions?.switchWorkspace ?? action(nil), switchProvider: action(configuration?.switchProvider))
        let providerID = result.providerId ?? provider ?? external?.provider ?? ""
        let binding = external.flatMap {
            $0.provider == providerID && $0.routingVersion == result.routingVersion ? $0 : nil
        }
        external = ExternalSession(provider: providerID,
            threadId: binding?.threadId, sessionId: binding?.sessionId, agentSessionId: binding?.agentSessionId,
            connectionStatus: binding?.connectionStatus,
            currentModel: result.currentModel, currentReasoningLevel: result.currentReasoningLevel,
            currentServiceTier: result.currentServiceTier, cwd: external?.cwd, sandbox: result.sandbox,
            approvalPolicy: result.approvalPolicy, source: external?.source,
            logicalSessionId: scoped ? id : result.logicalSessionId, workspace: external?.workspace, routingVersion: result.routingVersion,
            providerSwitchInFlight: configuration?.providerSwitchInFlight ?? (configuration?.switchProvider.reason == "PROVIDER_SWITCH_IN_FLIGHT"), providerTransition: nil)
    }
}
