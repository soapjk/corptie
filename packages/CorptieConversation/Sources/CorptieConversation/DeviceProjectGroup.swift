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

    func updateBranch(projectID: String, branch: String) {
        guard let index = items.firstIndex(where: { $0.id == projectID }) else { return }
        items[index].maintenanceBranch = branch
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

public struct DeviceProjectGroup<Route>: View {
    let name: String
    let localize: (String) -> String
    let fetch: @MainActor (Route?, String?) async throws -> (Route, ClientInventoryPage<ClientProject>)
    let choose: (Route, ClientProject) -> Void
    let gitAPI: ((Route) -> ClientProjectGitAPI)?
    let onGitResult: (OperationNotificationEvent) -> Void
    @State private var pages: DeviceProjectPages<Route>
    @State private var expanded: Bool
    @State private var request = 0

    public init(name: String, route: Route? = nil, items: [ClientProject] = [], cursor: String? = nil,
                localize: @escaping (String) -> String = { $0 },
                gitAPI: ((Route) -> ClientProjectGitAPI)? = nil,
                onGitResult: @escaping (OperationNotificationEvent) -> Void = { _ in },
                fetch: @escaping @MainActor (Route?, String?) async throws -> (Route, ClientInventoryPage<ClientProject>),
                choose: @escaping (Route, ClientProject) -> Void) {
        self.name = name
        self.localize = localize
        self.fetch = fetch
        self.choose = choose
        self.gitAPI = gitAPI
        self.onGitResult = onGitResult
        _expanded = State(initialValue: route != nil)
        _pages = State(initialValue: DeviceProjectPages(route: route, items: items, cursor: cursor))
    }

    public var body: some View {
        DisclosureGroup(isExpanded: $expanded) {
            if let route = pages.route {
                ForEach(pages.items) { project in
                    HStack {
                        Button(project.displayName) { choose(route, project) }
                            .lineLimit(1).truncationMode(.middle)
                        if let gitAPI {
                            Spacer()
                            ProjectGitSettingsButton(projectID: project.id, name: name + " / " + project.name,
                                branch: project.maintenanceBranch, compact: true, api: { gitAPI(route) }) { event, next in
                                if let next { pages.updateBranch(projectID: project.id, branch: next) }
                                onGitResult(event)
                            }
                        }
                    }
                }
            }
            if pages.loading {
                ProgressView(localize("正在读取项目…"))
            } else if let failure = pages.failure {
                Text(failure).foregroundStyle(.secondary)
                Button(localize("重试")) { request += 1 }
            } else if pages.cursor != nil {
                Button(localize("加载更多")) { request += 1 }
            } else if pages.route != nil && pages.items.isEmpty {
                Text(localize("暂无项目")).foregroundStyle(.secondary)
            }
        } label: {
            Text(name).lineLimit(1).truncationMode(.middle)
        }
        .onChange(of: expanded) { _, open in
            if open {
                if pages.route == nil { request += 1 }
            } else {
                pages.cancel()
                request = 0
            }
        }
        .task(id: request) {
            guard expanded, request > 0 else { return }
            await pages.load(fetch)
            if !Task.isCancelled { request = 0 }
        }
    }
}
