import SwiftUI
import CorptieClientCore

/// One instance per device. The route that supplied a page travels with its rows.
@MainActor @Observable
final class DeviceProjectPages<Route> {
    private(set) var route: Route?
    private(set) var items: [ClientProject]
    private(set) var cursor: String?
    private(set) var loading = false
    private(set) var failure: String?
    @ObservationIgnored private lazy var ids = Set(items.map(\.id))
    private var seen: Set<String> = []
    private var generation = 0

    init(route: Route? = nil, items: [ClientProject] = [], cursor: String? = nil) {
        self.route = route
        self.items = items
        self.cursor = cursor
        if let cursor { seen.insert(cursor) }
    }

    func cancel() {
        generation += 1
        loading = false
    }

    @discardableResult
    func updateBranch(projectID: String, branch: ClientProjectBranch) -> ProjectPickerItem? {
        guard let index = items.firstIndex(where: { $0.id == projectID }) else { return nil }
        items[index].applyMaintenanceBranch(branch)
        return ProjectPickerItem(items[index])
    }

    func load(_ fetch: @MainActor (Route?, String?) async throws -> (Route, ClientInventoryPage<ClientProject>)) async {
        guard !loading, route == nil || cursor != nil else { return }
        let token = generation
        loading = true
        failure = nil
        defer { if generation == token { loading = false } }
        do {
            let (target, page) = try await fetch(route, cursor)
            guard !Task.isCancelled, generation == token else { return }
            if let next = page.nextCursor, !seen.insert(next).inserted {
                throw ClientConnectionError.invalidResponse
            }
            route = target
            let additions = page.items.filter { ids.insert($0.id).inserted }
            items.append(contentsOf: additions)
            cursor = page.nextCursor
        } catch {
            guard !Task.isCancelled, generation == token else { return }
            failure = error.localizedDescription
        }
    }
}

public struct ProjectPickerItem: Identifiable, Equatable, Sendable, ClientProjectNaming {
    public let id: String
    public let name: String
    public let maintenanceBranchIsMain: Bool?
    /// A selection can outlive the picker's device page and its avatar metadata.
    public private(set) var inventoryProject: ClientProject?
    public let maintenanceBranch: String?

    public init(id: String, name: String, maintenanceBranch: String? = nil, maintenanceBranchIsMain: Bool? = nil) {
        self.id = id
        self.name = name
        self.maintenanceBranch = maintenanceBranch
        self.maintenanceBranchIsMain = maintenanceBranchIsMain
    }

    init(_ project: ClientProject) {
        self.init(id: project.id, name: project.name, maintenanceBranch: project.maintenanceBranch,
                  maintenanceBranchIsMain: project.maintenanceBranchIsMain)
        inventoryProject = project
    }
}

/// A local snapshot or one device's paged inventory. Resolving a remote route
/// can open a connection, so only an explicit expansion should start a fetch.
@MainActor
public struct DeviceProjectGroup<Route>: Identifiable {
    public let id: String
    let name: String
    let local: [ProjectPickerItem]?
    let route: Route?
    let items: [ClientProject]
    let cursor: String?
    let fetch: (@MainActor (Route?, String?) async throws -> (Route, ClientInventoryPage<ClientProject>))?
    let choose: (Route?, ProjectPickerItem) -> Void
    let gitAPI: ((Route) -> ClientProjectGitAPI)?
    let onGitResult: (OperationNotificationEvent, ProjectPickerItem?) -> Void

    public init(id: String, name: String, local: [ProjectPickerItem], choose: @escaping (String) -> Void) {
        self.id = id
        self.name = name
        self.local = local
        route = nil
        items = []
        cursor = nil
        fetch = nil
        gitAPI = nil
        onGitResult = { _, _ in }
        self.choose = { _, project in choose(project.id) }
    }

    public init(id: String, name: String, route: Route? = nil, items: [ClientProject] = [], cursor: String? = nil,
                gitAPI: ((Route) -> ClientProjectGitAPI)? = nil,
                onGitResult: @escaping (OperationNotificationEvent, ProjectPickerItem?) -> Void = { _, _ in },
                fetch: @escaping @MainActor (Route?, String?) async throws -> (Route, ClientInventoryPage<ClientProject>),
                choose: @escaping (Route, ProjectPickerItem) -> Void) {
        self.id = id
        self.name = name
        self.local = nil
        self.route = route
        self.items = items
        self.cursor = cursor
        self.fetch = fetch
        self.gitAPI = gitAPI
        self.onGitResult = onGitResult
        self.choose = { route, project in
            if let route { choose(route, project) }
        }
    }

    var isRemote: Bool { local == nil && route == nil }

    func matches(_ query: String, pages: DeviceProjectPages<Route>?) -> [ProjectPickerItem] {
        if let local {
            return query.isEmpty ? local : local.filter { $0.displayName.localizedStandardContains(query) }
        }
        return (pages?.items ?? items).compactMap {
            let item = ProjectPickerItem($0)
            return query.isEmpty || item.displayName.localizedStandardContains(query) ? item : nil
        }
    }
}
