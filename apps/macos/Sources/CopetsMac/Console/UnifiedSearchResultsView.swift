import SwiftUI
import CorptieConversation
import CorptieClientCore

struct UnifiedSearchRequest: Equatable, Hashable {
    let query: String
    let scope: String
    let projectID: String?
}

@MainActor
final class UnifiedSearchModel: ObservableObject {
    @Published private(set) var items: [UnifiedSearchHit] = []
    @Published private(set) var cursor: String?
    @Published private(set) var isLoading = false
    @Published private(set) var error: String?
    @Published private(set) var reachedLimit = false
    @Published private(set) var indexState = "ready"
    private var generation = 0
    private(set) var request: UnifiedSearchRequest?
    private let fetch: (UnifiedSearchRequest, String?) async throws -> UnifiedSearchPage

    init(fetch: @escaping (UnifiedSearchRequest, String?) async throws -> UnifiedSearchPage = UnifiedSearchModel.fetchPage) {
        self.fetch = fetch
    }

    func search(_ request: UnifiedSearchRequest) async {
        generation &+= 1
        let expected = generation
        self.request = request
        items = []; cursor = nil; error = nil; isLoading = true; reachedLimit = false
        do {
            try await Task.sleep(for: .milliseconds(300))
            let page = try await fetch(request, nil)
            guard !Task.isCancelled, generation == expected else { return }
            guard page.schemaVersion == 1, page.query == request.query else { throw SearchFailure.invalidResponse }
            items = page.items; cursor = page.nextCursor; indexState = page.indexState
        } catch {
            if !Task.isCancelled, generation == expected {
                self.error = ProjectAccessIssue(error)?.message ?? L10n("Search unavailable. Try again.")
            }
        }
        if generation == expected { isLoading = false }
    }

    func loadMore() async {
        guard let request, let cursor, !isLoading else { return }
        let expected = generation
        isLoading = true; error = nil
        defer { if expected == generation { isLoading = false } }
        do {
            let page = try await fetch(request, cursor)
            guard !Task.isCancelled, expected == generation else { return }
            guard page.schemaVersion == 1, page.query == request.query else { throw SearchFailure.invalidResponse }
            let seen = Set(items.map(\.id))
            items += page.items.filter { !seen.contains($0.id) }
            reachedLimit = items.count >= 300 && page.nextCursor != nil
            items = Array(items.prefix(300))
            self.cursor = reachedLimit ? nil : page.nextCursor; indexState = page.indexState
        } catch {
            if !Task.isCancelled, expected == generation {
                self.error = ProjectAccessIssue(error)?.message ?? L10n("Search unavailable. Try again.")
            }
        }
    }

    private enum SearchFailure: Error { case invalidResponse }
    static func fetchPage(_ request: UnifiedSearchRequest, _ cursor: String?) async throws -> UnifiedSearchPage {
        try await ClientUnifiedSearchAPI(transport: CorptieAppEnvironment.backendTransport, paired: false)
            .search(query: request.query, scope: request.scope, projectID: request.projectID, cursor: cursor)
    }
}

/// Resolve a project filter only through the same host and principal that
/// issued it. A local project must never be sent to a remote search endpoint.
struct DeviceSearchSource: Identifiable {
    let host: ProjectDevice
    let route: BackendTransport
    let request: UnifiedSearchRequest
    let scope: ClientWorkspaceScope
    var id: ObjectIdentifier { ObjectIdentifier(route) }

    init?(host: ProjectDevice, route: BackendTransport, request: UnifiedSearchRequest) {
        guard let scope = route.workspaceScope else { return nil }
        self.scope = scope
        self.host = host
        self.route = route
        if let project = request.projectID {
            guard let raw = try? scope.resourceID(project) else { return nil }
            self.request = .init(query: request.query, scope: request.scope, projectID: raw)
        } else {
            self.request = request
        }
    }

    func resultID(_ hit: UnifiedSearchHit) -> String { scope.scopedID(hit.id) }

    func fetch(_ input: UnifiedSearchRequest, _ cursor: String?) async throws -> UnifiedSearchPage {
        try await ClientUnifiedSearchAPI(transport: route)
            .search(query: input.query, scope: input.scope, projectID: input.projectID, cursor: cursor)
    }
}

private struct DeviceSearchSection: View {
    let source: DeviceSearchSource
    @ObservedObject var model: UnifiedSearchModel
    let selectedID: String?
    let open: (UnifiedSearchHit) -> Void

    var body: some View {
        LazyVStack(alignment: .leading, spacing: 6) {
            ProjectDeviceBadge(name: source.host.label)
            if model.request == source.request {
                ForEach(model.items) { hit in
                    Button { open(hit) } label: {
                        VStack(alignment: .leading, spacing: 3) {
                            Text(hit.title).lineLimit(1)
                            if !hit.snippet.isEmpty {
                                Text(hit.snippet).font(.caption).foregroundStyle(.secondary).lineLimit(4)
                            }
                            if hit.archived { Text(L10n("Archived")).font(.caption) }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading).padding(6)
                        .background(selectedID == source.resultID(hit) ? Color.primary.opacity(0.08) : .clear,
                                    in: RoundedRectangle(cornerRadius: 6))
                        .contentShape(Rectangle())
                    }.buttonStyle(.corptieContainer)
                }
                if model.isLoading { ProgressView().controlSize(.small) }
                else if let error = model.error {
                    Text(error).font(.caption).foregroundStyle(.secondary)
                    Button(L10n("重试")) { Task { await model.search(source.request) } }
                        .buttonStyle(.corptieLink)
                } else if model.cursor != nil {
                    Button(L10n("加载更多")) { Task { await model.loadMore() } }.buttonStyle(.corptieLink)
                } else if model.items.isEmpty {
                    Text(L10n("No search results")).font(.caption).foregroundStyle(.secondary)
                } else if model.reachedLimit {
                    Text(L10n("Showing the first 300 results. Refine your search to find more."))
                        .font(.caption).foregroundStyle(.secondary)
                }
            }
        }
        .task(id: source.request) { await model.search(source.request) }
    }
}

struct UnifiedSearchResultsView: View {
    let query: String
    let currentProjectID: String?
    let submitRevision: Int
    let open: (UnifiedSearchHit) async throws -> Void
    var openDeviceResult: (String) -> Void = { _ in }
    @ObservedObject private var directory = AppStateStore.shared.deviceProjects
    @ObservedObject private var searchNavigation = UnifiedSearchNavigation.shared
    @StateObject private var model = UnifiedSearchModel()
    @State private var scope = "all"
    @State private var currentProjectOnly = false
    @State private var selectedID: String?
    @State private var retryRevision = 0
    @State private var navigationError: String?
    @State private var opening = false
    @State private var navigationTask: Task<Void, Never>?
    @State private var collapsedGroups = Set<String>()

    private var request: UnifiedSearchRequest {
        UnifiedSearchRequest(query: query.trimmingCharacters(in: .whitespacesAndNewlines), scope: scope,
                             projectID: currentProjectOnly ? currentProjectID : nil)
    }
    private var searchesLocal: Bool {
        directory.includesLocal && !ClientWorkspaceScope.isScoped(request.projectID)
    }

    @State private var deviceModels: [ObjectIdentifier: UnifiedSearchModel] = [:]

    private var sources: [DeviceSearchSource] {
        directory.visibleHosts.compactMap { host in
            guard let route = directory.connection(to: host) else { return nil }
            return DeviceSearchSource(host: host, route: route, request: request)
        }
    }

    private func deviceResults() -> [(id: String, source: DeviceSearchSource, hit: UnifiedSearchHit)] {
        sources.flatMap { source -> [(String, DeviceSearchSource, UnifiedSearchHit)] in
            guard let model = deviceModels[source.id], model.request == source.request else { return [] }
            return model.items.map { (source.resultID($0), source, $0) }
        }
    }

    private func openDeviceHit(_ hit: UnifiedSearchHit, on source: DeviceSearchSource) {
        guard directory.selection.includes(source.host.id),
              directory.connection(to: source.host) === source.route else { return }
        navigationTask?.cancel()
        navigationTask = nil
        opening = false
        selectedID = source.resultID(hit)
        guard !hit.archived else {
            navigationError = L10n("远端归档仅提供摘要，请在对应设备打开。")
            return
        }
        guard let target = directory.searchTarget(hit, on: source.host) else {
            navigationError = L10n("请在工作台加载对应设备的项目或会话后再打开。")
            return
        }
        navigationError = nil
        if let message = hit.messageId, let session = hit.sessionId {
            searchNavigation.setMatches(deviceModels[source.id]?.items ?? [], sessionID: session)
            UnifiedSearchNavigation.shared.request(sessionID: target, messageID: message)
        }
        openDeviceResult(target)
    }

    private var titles: [UnifiedSearchHit] { model.items.filter { $0.kind != "message" } }
    private var groups: [(id: String, hits: [UnifiedSearchHit])] {
        var order: [String] = [], values: [String: [UnifiedSearchHit]] = [:]
        for hit in model.items where hit.kind == "message" {
            let id = hit.sessionId ?? hit.id
            if values[id] == nil { order.append(id) }
            values[id, default: []].append(hit)
        }
        return order.map { ($0, values[$0] ?? []) }
    }

    var body: some View {
        let remote = sources
        return VStack(alignment: .leading, spacing: 8) {
            Picker(L10n("Search scope"), selection: $scope) {
                Text(L10n("All")).tag("all")
                Text(L10n("Titles")).tag("titles")
                Text(L10n("Chat history")).tag("messages")
            }.pickerStyle(.segmented)
            if currentProjectID != nil {
                Toggle(L10n("Current Project only"), isOn: $currentProjectOnly).toggleStyle(.checkbox)
            }
            if let error = directory.discoveryError {
                Text(error).font(.caption).foregroundStyle(.secondary)
            }
            if request.projectID != nil && !searchesLocal && remote.isEmpty {
                Text(L10n("当前项目不在可搜索的设备范围内。请调整筛选或在工作台连接设备。"))
                    .font(.caption).foregroundStyle(.secondary)
            }
            if searchesLocal && model.indexState == "building" {
                Text(L10n("Historical messages are being indexed. Results may be incomplete."))
                    .font(.caption).foregroundStyle(.secondary)
                Button(L10n("Refresh results")) { retryRevision &+= 1 }.buttonStyle(.corptieAction)
            }
            if let error = searchNavigation.error { Text(error).font(.caption).foregroundStyle(.red) }
            if let navigationError { Text(navigationError).font(.caption).foregroundStyle(.red) }
            ScrollView {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(directory.visibleHosts) { host in
                        if directory.connection(to: host) == nil && request.projectID == nil {
                            DesktopDeviceConnection(host: host, directory: directory)
                        }
                    }
                    ForEach(remote) { source in
                        if let search = deviceModels[source.id] {
                            DeviceSearchSection(source: source, model: search, selectedID: selectedID,
                                open: { openDeviceHit($0, on: source) })
                        }
                    }
                }
                LazyVStack(alignment: .leading, spacing: 6) {
                    if searchesLocal && !directory.visibleHosts.isEmpty && request.projectID == nil {
                        ProjectDeviceBadge(name: L10n("本机"))
                    }
                    if searchesLocal && model.items.isEmpty && !model.isLoading && model.error == nil {
                        Text(L10n("No search results")).foregroundStyle(.secondary).padding(.vertical, 12)
                    }
                    if searchesLocal {
                        ForEach(titles) { hit in result(hit) }
                        ForEach(groups, id: \.id) { group in
                            DisclosureGroup(isExpanded: Binding(
                                get: { !collapsedGroups.contains(group.id) },
                                set: { if $0 { collapsedGroups.remove(group.id) } else { collapsedGroups.insert(group.id) } }
                            )) {
                                ForEach(group.hits) { hit in result(hit) }
                            } label: {
                                Text(group.hits.first?.title ?? L10n("Chat"))
                                    .font(.subheadline.weight(.semibold)).lineLimit(1)
                            }
                        }
                        if model.reachedLimit {
                            Text(L10n("Showing the first 300 results. Refine your search to find more."))
                                .font(.caption).foregroundStyle(.secondary)
                        }
                        if model.isLoading { ProgressView().controlSize(.small) }
                        if let error = model.error {
                            Text(error).font(.caption).foregroundStyle(.red)
                            Button(L10n("Retry")) { retryRevision &+= 1 }.buttonStyle(.corptieActionRow)
                        }
                        if model.cursor != nil, !model.isLoading {
                            Button(L10n("Load more")) { Task { await model.loadMore() } }
                                .buttonStyle(.corptieActionRow)
                        }
                    }
                }.frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .padding(.horizontal, 10)
        .onChange(of: remote.map(\.id), initial: true) { _, _ in
            var next = [ObjectIdentifier: UnifiedSearchModel]()
            for source in remote {
                next[source.id] = deviceModels[source.id] ?? UnifiedSearchModel(fetch: source.fetch)
            }
            deviceModels = next
        }
        .onChange(of: directory.selection.ids) { _, _ in
            selectedID = nil
            navigationError = nil
        }
        .onChange(of: request) { _, _ in
            selectedID = nil
            navigationError = nil
        }
        .task(id: searchesLocal ? request : nil) {
            navigationTask?.cancel(); navigationTask = nil
            opening = false
            if searchesLocal { await model.search(request) }
        }
        .onDisappear { navigationTask?.cancel() }
        .task(id: retryRevision) { if searchesLocal && retryRevision > 0 { await model.search(request) } }
        .onChange(of: model.items) { _, items in
            if let sessionID = searchNavigation.target?.sessionID, !ClientWorkspaceScope.isScoped(sessionID) {
                searchNavigation.setMatches(items, sessionID: sessionID)
            }
        }
        .onChange(of: submitRevision) { _, _ in
            if let device = deviceResults().first(where: { selectedID == nil || $0.id == selectedID }) {
                openDeviceHit(device.hit, on: device.source)
            } else if searchesLocal, let hit = model.items.first(where: { $0.id == selectedID }) ?? model.items.first {
                navigate(hit)
            }
        }
        .onKeyPress(.downArrow) { moveSelection(1); return .handled }
        .onKeyPress(.upArrow) { moveSelection(-1); return .handled }
    }

    private func moveSelection(_ delta: Int) {
        let ids = deviceResults().map(\.id) + (searchesLocal ? model.items.map(\.id) : [])
        guard !ids.isEmpty else { return }
        let index = selectedID.flatMap { ids.firstIndex(of: $0) } ?? -1
        selectedID = ids[min(ids.count - 1, max(0, index + delta))]
    }
    private func result(_ hit: UnifiedSearchHit) -> some View {
        Button { selectedID = hit.id; navigate(hit) } label: {
            VStack(alignment: .leading, spacing: 4) {
                HStack {
                    Text(hit.kind == "message" ? L10n("Chat history") : hit.kind.capitalized).font(.caption).foregroundStyle(.secondary)
                    Text(highlight(hit.title)).font(.subheadline.weight(.medium)).lineLimit(1)
                    if hit.archived { Text(L10n("Archived")).font(.caption).foregroundStyle(.secondary) }
                }
                if !hit.snippet.isEmpty { Text(highlight(hit.snippet)).font(.caption).lineLimit(4) }
                Text([hit.projectTitle, hit.taskTitle, hit.createdAt].compactMap { $0 }.joined(separator: " · "))
                    .font(.caption2).foregroundStyle(.secondary).lineLimit(1)
            }
            .frame(maxWidth: .infinity, alignment: .leading).padding(8)
            .background(selectedID == hit.id ? Color.accentColor.opacity(0.12) : Color.clear, in: RoundedRectangle(cornerRadius: 6))
            .contentShape(Rectangle())
        }.buttonStyle(.corptieContainer).disabled(opening)
    }
    private func highlight(_ text: String) -> AttributedString {
        var result = AttributedString(text)
        var range = text.startIndex..<text.endIndex
        while let found = text.range(of: request.query, options: [.caseInsensitive], range: range), !request.query.isEmpty {
            if let start = AttributedString.Index(found.lowerBound, within: result), let end = AttributedString.Index(found.upperBound, within: result) {
                result[start..<end].inlinePresentationIntent = .stronglyEmphasized
            }
            range = found.upperBound..<text.endIndex
        }
        return result
    }
    private func navigate(_ hit: UnifiedSearchHit) {
        guard !opening, searchesLocal, model.request == request else { return }
        if let sessionID = hit.sessionId, hit.messageId != nil {
            searchNavigation.setMatches(model.items, sessionID: sessionID)
        }
        opening = true; navigationError = nil
        navigationTask = Task {
            defer { if !Task.isCancelled { opening = false } }
            do { try await open(hit) }
            catch { if !Task.isCancelled { navigationError = error.localizedDescription } }
        }
    }
}
