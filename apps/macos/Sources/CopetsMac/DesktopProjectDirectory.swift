import Combine
import Foundation
import CorptieClientCore

extension ClientProject {
    var avatarVersion: String? { hasAvatar ? updatedAt : nil }
}

/// Only the sidebar summaries the user has opened live here. Local State Sync
/// owns its own revision and must never replace or persist another host's rows.
@MainActor
final class DesktopProjectDirectory: ObservableObject {
    struct Page {
        var loading = false
        var loaded = false
        var cursor: String?
        var error: String?
        var accessIssue: ProjectAccessIssue?
    }

    @Published private(set) var revision: UInt64 = 0
    private(set) var hosts: [ProjectDevice] = []
    private(set) var expanded = Set<String>()
    private(set) var pages: [String: Page] = [:]
    private(set) var projects: [String: Project] = [:]
    private(set) var tasks: [String: CorptieTask] = [:]
    private(set) var sessions: [String: TaskSession] = [:]
    private(set) var discoveryError: String?
    private var routes: [String: BackendTransport] = [:]
    private var projectIDs: [String: [String]] = [:]
    private var hostIDs: [String: String] = [:]
    private var avatarVersions: [String: String] = [:]
    private var discovering = false
    private let sessionsChanged: () -> Void

    init(sessionsChanged: @escaping () -> Void = {}) { self.sessionsChanged = sessionsChanged }

    func discover() async {
        guard !discovering else { return }
        discovering = true
        defer { discovering = false }
        let startedAt = revision
        do {
            let found = try await ProjectDevice.available()
            try Task.checkCancellation()
            let ids = Set(found.map(\.id))
            if revision == startedAt {
                for host in hosts where !ids.contains(host.id) { remove(host.id) }
                hosts = found
            } else {
                hosts = found + hosts.filter { !ids.contains($0.id) }
            }
            discoveryError = nil
        } catch is CancellationError { return }
        catch { discoveryError = error.localizedDescription }
        revision &+= 1
    }

    func projects(on host: ProjectDevice) -> [Project] {
        (projectIDs[host.id] ?? []).compactMap { projects[$0] }
    }

    func target(_ id: String?) -> RemoteProjectTarget? {
        guard let id, let project = projects[id], let hostID = hostIDs[id],
              let device = hosts.first(where: { $0.id == hostID }),
              let route = routes[hostID], let scope = route.workspaceScope,
              let raw = try? scope.resourceID(id) else { return nil }
        return .init(host: device, transport: route, id: raw, name: project.displayName, avatarVersion: avatarVersions[id])
    }

    func route(for id: String) throws -> BackendTransport {
        guard let project = sessions[id]?.projectId ?? tasks[id]?.projectId ?? projects[id]?.id,
              let host = hostIDs[project], let route = routes[host], let scope = route.workspaceScope,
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
        if let index = hosts.firstIndex(where: { $0.id == host.id }) { hosts[index] = host }
        else { hosts.append(host) }
        if routes[host.id]?.sharesWorkspaceConnection(with: target.transport) != true {
            routes[host.id] = target.transport
        }
        let project = upsert(host.id, scope: scope, id: target.id, name: target.name,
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

    private func upsert(_ host: String, scope: ClientWorkspaceScope, id: String, name: String,
                        avatarVersion: String?, first: Bool) -> Project {
        let key = scope.scopedID(id)
        let project = Project(id: key, workspaceId: scope.key, name: name, description: "",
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
        routes[host] = nil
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
        if previous != sessions.count { sessionsChanged() }
    }

    func toggle(_ id: String) {
        if !expanded.insert(id).inserted { expanded.remove(id) }
        else if pages[id]?.loaded != true { Task { await load(id) } }
        revision &+= 1
    }

    func load(_ key: String, next: Bool = false) async {
        guard pages[key]?.loading != true else { return }
        let cursor = next ? pages[key]?.cursor : nil
        if next && cursor == nil { return }
        pages[key, default: Page()].loading = true
        pages[key]?.error = nil
        pages[key]?.accessIssue = nil
        revision &+= 1
        defer { pages[key]?.loading = false; revision &+= 1 }
        do {
            if let host = hosts.first(where: { $0.id == key }) {
                let previous = routes[key]
                let known = Set(projectIDs[key] ?? [])
                let route: BackendTransport
                if let cached = routes[key], next { route = cached }
                else { route = try await host.connect() }
                guard let scope = route.workspaceScope else { throw ClientConnectionError.invalidCredential }
                let page = try await ClientInventory(transport: route).projects(cursor: cursor)
                guard hosts.contains(where: { $0.id == key }), !Task.isCancelled,
                      !page.hasMore || (page.nextCursor != nil && cursor != page.nextCursor) else {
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
                    _ = upsert(key, scope: scope, id: item.id, name: item.displayName,
                               avatarVersion: item.avatarVersion, first: false)
                }
                pages[key] = Page(loaded: true, cursor: page.hasMore ? page.nextCursor : nil)
            } else {
                let parent = tasks[key]
                guard let target = target(parent?.projectId ?? key), let scope = target.transport.workspaceScope else {
                    throw ClientConnectionError.invalidCredential
                }
                let owner = try parent.map { try scope.resourceID(parentOwner($0)) }
                let projectID = scope.scopedID(target.id)
                let known: [String] = next ? [] : sessions.values.compactMap { session in
                    session.projectId == projectID && session.parentLogicalSessionId == parent?.logicalSessionId
                        ? session.id : nil
                }
                let page = try await ClientTaskHierarchyAPI(transport: target.transport, surface: .pairedDevice)
                    .page(projectID: target.id, parentLogicalSessionID: owner, cursor: cursor)
                guard routes[target.host.id] === target.transport, projects[projectID] != nil,
                      !Task.isCancelled else { return }
                if !page.hasMore, !known.isEmpty {
                    let current = Set(page.tasks.filter { !$0.archived }.compactMap { $0.logicalSessionId.map(scope.scopedID) })
                    removeSessions(Set(known).subtracting(current))
                }
                for task in page.tasks where !task.archived {
                    guard let raw = try? ClientSessionOwnershipContract.requireLogicalID(task.logicalSessionId) else { continue }
                    var session = TaskSession.workspace(scope, owner: raw, task: task.id, project: task.projectId,
                        title: task.title, role: task.mainAgentId, updated: task.updatedAt, status: task.executionStatus,
                        parent: task.parentLogicalSessionId, existing: sessions[scope.scopedID(raw)])
                    session.sessionPurpose = task.sessionPurpose
                    session.hasPendingScheduledWake = task.hasPendingScheduledWake
                    session.lifecycleState = task.lifecycleState
                    store(session, hierarchy: task)
                }
                pages[key] = Page(loaded: true, cursor: page.hasMore ? page.nextCursor : nil)
                sessionsChanged()
            }
        } catch is CancellationError { return }
        catch {
            guard !Task.isCancelled, pages[key] != nil else { return }
            let issue = ProjectAccessIssue(error)
            pages[key]?.accessIssue = issue
            pages[key]?.error = issue?.message ?? error.localizedDescription
        }
    }

    // Only prune rows that were present before a complete, authoritative refresh.
    // A creation receipt arriving while the page is in flight must survive.
    private func removeSessions(_ roots: Set<String>) {
        guard !roots.isEmpty else { return }
        let children = Dictionary(grouping: sessions.values, by: \.parentLogicalSessionId)
        var pending = Array(roots)
        while let id = pending.popLast() {
            guard let session = sessions.removeValue(forKey: id), let task = session.taskId else { continue }
            pending.append(contentsOf: (children[id] ?? []).map(\.id))
            tasks[task] = nil
            pages[task] = nil
            expanded.remove(task)
        }
    }

    private func parentOwner(_ parent: CorptieTask) throws -> String {
        guard let owner = parent.logicalSessionId else { throw ClientConnectionError.invalidResponse }
        return owner
    }

    func accept(_ session: TaskSession) {
        guard let project = session.projectId, let task = session.taskId,
              let scope = target(project)?.transport.workspaceScope,
              (try? scope.resourceID(task)) != nil,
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

    private func store(_ session: TaskSession, hierarchy: ClientTask? = nil) {
        guard let task = session.taskId, let project = session.projectId else { return }
        sessions[session.id] = session
        var item = tasks[task] ?? CorptieTask(id: task, projectId: project, title: session.title, priority: "medium",
            lifecycleState: "active", createdAt: session.updatedAt, updatedAt: session.updatedAt)
        item.currentSessionId = session.id
        item.logicalSessionId = session.logicalSessionId
        item.parentLogicalSessionId = session.parentLogicalSessionId
        item.title = session.title
        item.updatedAt = session.updatedAt
        item.executionStatus = session.executionStatus
        if let hierarchy {
            item.hierarchy = hierarchy.hierarchy
            item.lifecycleState = hierarchy.lifecycleState
            item.resourceVersion = hierarchy.resourceVersion ?? item.resourceVersion
            item.parentTaskId = hierarchy.parentTaskId.flatMap { id in target(project)?.transport.workspaceScope?.scopedID(id) }
        }
        tasks[task] = item
    }
}

extension TaskSession {
    static func workspace(_ scope: ClientWorkspaceScope, owner: String, task: String, project: String, title: String,
                          role: String?, updated: String, status: String, parent: String? = nil,
                          existing: TaskSession? = nil) -> TaskSession {
        let id = scope.scopedID(owner)
        var value = TaskSession(logicalSessionId: id, parentLogicalSessionId: parent.map(scope.scopedID),
            id: id, title: title, agent: role ?? "", roleId: role, sessionKind: .worker,
            projectId: scope.scopedID(project), taskId: scope.scopedID(task),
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
                  reason: value == nil ? "CAPABILITY_UNSUPPORTED" : value?.reason, retryable: nil)
        }
        let configuration = result.workspace
        workspaceSessionID = result.sessionId
        workspaceConfiguration = configuration
        let mode = ClientSessionSuperMode(capabilities: result)
        if let previous = workspaceMode, let mode, previous.supersedes(mode) {
            superAgentEnabled = previous.enabled
        } else {
            workspaceMode = mode
            superAgentEnabled = mode?.enabled
        }
        readiness = result.send.available && result.readiness != "not_ready" ? .ready : .notReady
        notReadyReason = result.notReadyReason.map { .init(code: $0.code, message: $0.message, retryable: $0.retryable) }
            ?? result.send.reason.map { .init(code: "SESSION_NOT_READY", message: $0, retryable: true) }
        capabilities = .init(canSend: result.send.available, canSendImages: result.sendImages,
            canSwitchModel: result.switchModel?.available, canSwitchReasoning: result.switchReasoning?.available,
            canInterrupt: result.stop.available, canReconnect: false, canPrepareExecution: result.preparation)
        actions = .init(resume: nil, prepareExecution: nil, delete: nil, restart: nil, disconnect: nil,
            send: action(result.send), interrupt: action(result.stop), approve: action(configuration?.approve),
            switchModel: action(result.switchModel), switchReasoning: action(result.switchReasoning),
            switchServiceTier: result.switchServiceTier.map { action($0) },
            updatePermissions: configuration.map { action($0.updatePermissions) },
            switchWorkspace: action(nil), switchProvider: action(configuration?.switchProvider))
        external = ExternalSession(provider: result.providerId ?? provider ?? external?.provider ?? "",
            threadId: nil, sessionId: nil, agentSessionId: nil, connectionStatus: nil,
            currentModel: result.currentModel, currentReasoningLevel: result.currentReasoningLevel,
            currentServiceTier: result.currentServiceTier, cwd: nil, sandbox: configuration?.sandbox,
            approvalPolicy: configuration?.approvalPolicy, source: nil,
            logicalSessionId: id, workspace: nil, routingVersion: configuration?.routingVersion,
            providerSwitchInFlight: configuration?.switchProvider.reason == "PROVIDER_SWITCH_IN_FLIGHT", providerTransition: nil)
    }
}
