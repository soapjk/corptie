import SwiftUI
import CorptieClientCore

/// IDs include the device. Two devices may return the same project ID.
enum ProjectPickerAction: Hashable {
    case project(String, String)
    case device(String)
    case more(String)
    case retry(String)
    case retryDevices
    case create
    case chat
}

@MainActor
struct ProjectPickerRow: Identifiable {
    enum ID: Hashable {
        case action(ProjectPickerAction)
        case heading(String)
        case notice(String)
        case discoveryFailure
        case empty
    }

    let id: ID
    let title: String
    var projectTitle: ClientProjectTitle?
    var icon: String?
    var selected = false
    var perform: (() -> Void)?
    var gitSettings: (@MainActor () -> ProjectGitSettingsButton)?

    var action: ProjectPickerAction? {
        if case .action(let value) = id { return value }
        return nil
    }
}

@MainActor @Observable
final class ProjectPickerInventory<Route> {
    private(set) var pages: [String: DeviceProjectPages<Route>] = [:]
    private(set) var expanded: Set<String> = []
    private(set) var requests: Set<String> = []
    var localLimit = 50

    func retainDevices(_ ids: [String]) {
        // A removed grant must not leave a route available for a later device.
        for id in pages.keys where !ids.contains(id) {
            pages.removeValue(forKey: id)?.cancel()
            expanded.remove(id)
            requests.remove(id)
        }
    }

    func load(_ device: DeviceProjectGroup<Route>) async {
        guard let page = pages[device.id], let fetch = device.fetch else { return }
        await page.load(fetch)
        if !Task.isCancelled && page === pages[device.id] { requests.remove(device.id) }
    }

    @discardableResult
    private func ensurePage(for device: DeviceProjectGroup<Route>) -> DeviceProjectPages<Route> {
        if let page = pages[device.id] { return page }
        let page = DeviceProjectPages(route: device.route, items: device.items, cursor: device.cursor)
        pages[device.id] = page
        return page
    }

    func request(_ device: DeviceProjectGroup<Route>) {
        ensurePage(for: device)
        requests.insert(device.id)
    }

    func gitSettings(for project: ProjectPickerItem, on device: DeviceProjectGroup<Route>,
                     route: Route?) -> (@MainActor () -> ProjectGitSettingsButton)? {
        guard let gitAPI = device.gitAPI, let route else { return nil }
        let page = pages[device.id]
        return {
            ProjectGitSettingsButton(projectID: project.id, name: device.name + " / " + project.name,
                branch: project.maintenanceBranch, compact: true, api: {
                    guard self.pages[device.id] === page else { throw CancellationError() }
                    return gitAPI(route)
                }) { event, next in
                    // A late result must not repopulate a removed or reconnected host.
                    var updated: ProjectPickerItem?
                    if let next, self.pages[device.id] === page {
                        updated = self.ensurePage(for: device).updateBranch(projectID: project.id, branch: next)
                    }
                    device.onGitResult(event, updated)
                }
        }
    }

    func toggle(_ device: DeviceProjectGroup<Route>) {
        if expanded.remove(device.id) != nil {
            requests.remove(device.id)
            pages[device.id]?.cancel()
        } else {
            expanded.insert(device.id)
            if pages[device.id]?.route == nil { request(device) }
        }
    }
}

@MainActor
public struct ConversationProjectPicker<Route>: View {
    private let devices: [DeviceProjectGroup<Route>]
    private let selected: ProjectPickerAction
    private let localize: (String) -> String
    private let localFailure: String?
    private let retryLocal: () -> Void
    private let discoveryFailure: String?
    private let retryDiscovery: () -> Void
    private let create: () -> Void
    private let chat: () -> Void

    @State private var search = ""
    @State private var inventory = ProjectPickerInventory<Route>()

    public init(devices: [DeviceProjectGroup<Route>], selectedDevice: String, selectedProject: String?,
                localize: @escaping (String) -> String = { NSLocalizedString($0, comment: "") },
                localFailure: String? = nil, retryLocal: @escaping () -> Void = {},
                discoveryFailure: String? = nil, retryDiscovery: @escaping () -> Void = {},
                create: @escaping () -> Void, chat: @escaping () -> Void) {
        self.devices = devices
        self.selected = selectedProject.map { .project(selectedDevice, $0) } ?? .chat
        self.localize = localize
        self.localFailure = localFailure
        self.retryLocal = retryLocal
        self.discoveryFailure = discoveryFailure
        self.retryDiscovery = retryDiscovery
        self.create = create
        self.chat = chat
    }

    var chatRow: ProjectPickerRow {
        .init(id: .action(.chat), title: localize("不在项目中工作"), icon: "xmark",
              selected: selected == .chat, perform: chat)
    }

    public var body: some View {
        let query = search.trimmingCharacters(in: .whitespacesAndNewlines)
        ProjectPickerMenu(search: $search, searchTitle: localize("搜索项目"),
                          rows: rows(matching: query, in: inventory),
                          create: .init(id: .action(.create), title: localize("新建项目"), icon: "plus", perform: create),
                          chat: chatRow)
            .background {
                // The lifetime of a page request belongs to the picker, not a
                // recycled row. Dismissal or collapsing the device cancels it.
                ForEach(devices.filter { inventory.requests.contains($0.id) }) { device in
                    Color.clear.task { await inventory.load(device) }
                }
            }
            .onChange(of: query) { inventory.localLimit = 50 }
            .onChange(of: devices.map(\.id)) { _, ids in inventory.retainDevices(ids) }
            .accessibilityIdentifier("creation-project-picker")
    }

    func rows(matching query: String, in inventory: ProjectPickerInventory<Route>) -> [ProjectPickerRow] {
        var rows: [ProjectPickerRow] = []
        let searching = !query.isEmpty
        for device in devices {
            let id = device.id
            let page = inventory.pages[id]
            let open = !device.isRemote || inventory.expanded.contains(id)
            let projects = open || searching ? device.matches(query, pages: page) : []
            let loading = inventory.requests.contains(id)
            let failure = device.local == nil ? page?.failure : localFailure
            let more = device.local != nil ? projects.count > inventory.localLimit :
                (page == nil ? device.cursor : page?.cursor) != nil
            if searching && projects.isEmpty && !loading && failure == nil && !more { continue }

            if device.isRemote && !searching {
                let current = if case let .project(host, _) = selected { host == id } else { false }
                rows.append(.init(id: .action(.device(id)), title: device.name,
                                  icon: open ? "chevron.down" : "chevron.right",
                                  selected: !open && current, perform: { inventory.toggle(device) }))
                if !open { continue }
            } else if devices.count > 1 {
                rows.append(.init(id: .heading(id), title: device.name))
            }
            let route = page?.route ?? device.route
            for project in projects.prefix(device.local == nil ? projects.count : inventory.localLimit) {
                let action = ProjectPickerAction.project(id, project.id)
                rows.append(.init(id: .action(action), title: project.displayName,
                                  projectTitle: project.projectTitle, icon: "folder",
                                  selected: selected == action, perform: { device.choose(route, project) },
                                  gitSettings: inventory.gitSettings(for: project, on: device, route: route)))
            }
            if loading {
                rows.append(.init(id: .notice(id), title: localize("正在读取项目…")))
            } else if let failure {
                rows.append(.init(id: .notice(id), title: failure))
                rows.append(.init(id: .action(.retry(id)), title: localize("重试"), icon: "arrow.clockwise", perform: {
                    if device.local != nil { retryLocal() } else { inventory.request(device) }
                }))
            } else if more {
                rows.append(.init(id: .action(.more(id)), title: localize("加载更多"), icon: "ellipsis", perform: {
                    if device.local != nil { inventory.localLimit += 50 } else { inventory.request(device) }
                }))
            } else if projects.isEmpty {
                rows.append(.init(id: .notice(id), title: localize("暂无项目")))
            }
        }
        if let discoveryFailure {
            rows.append(.init(id: .discoveryFailure, title: discoveryFailure))
            rows.append(.init(id: .action(.retryDevices), title: localize("重试"), icon: "arrow.clockwise",
                              perform: retryDiscovery))
        }
        if rows.isEmpty {
            rows.append(.init(id: .empty, title: localize(query.isEmpty ? "暂无项目" : "没有匹配的项目")))
        }
        return rows
    }
}
