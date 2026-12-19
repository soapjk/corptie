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
    private var request: UnifiedSearchRequest?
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
            if !Task.isCancelled, generation == expected { self.error = L10n("Search unavailable. Try again.") }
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
            if expected == generation { self.error = L10n("Search unavailable. Try again.") }
        }
    }

    private enum SearchFailure: Error { case invalidResponse }
    static func fetchPage(_ request: UnifiedSearchRequest, _ cursor: String?) async throws -> UnifiedSearchPage {
        try await ClientUnifiedSearchAPI(transport: CorptieAppEnvironment.backendTransport, paired: false)
            .search(query: request.query, scope: request.scope, projectID: request.projectID, cursor: cursor)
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

    private struct DeviceResult: Identifiable {
        let id: String
        let title: String
        let device: String
    }

    private var deviceResults: [DeviceResult] {
        guard scope != "messages", !directory.visibleHosts.isEmpty else { return [] }
        func match(id: String, title: String, project: String?) -> DeviceResult? {
            guard directory.includes(id), request.projectID == nil || project == request.projectID,
                  title.localizedCaseInsensitiveContains(request.query),
                  let name = directory.deviceName(for: id) else { return nil }
            return DeviceResult(id: id, title: title, device: name)
        }
        let projects = directory.projects.values.compactMap { match(id: $0.id, title: $0.displayName, project: $0.id) }
        let sessions = directory.sessions.values.compactMap { match(id: $0.id, title: $0.title, project: $0.projectId) }
        return (projects + sessions).sorted { $0.title.localizedStandardCompare($1.title) == .orderedAscending }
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
        let remote = deviceResults
        return VStack(alignment: .leading, spacing: 8) {
            Picker(L10n("Search scope"), selection: $scope) {
                Text(L10n("All")).tag("all")
                Text(L10n("Titles")).tag("titles")
                Text(L10n("Chat history")).tag("messages")
            }.pickerStyle(.segmented)
            if currentProjectID != nil {
                Toggle(L10n("Current Project only"), isOn: $currentProjectOnly).toggleStyle(.checkbox)
            }
            if !directory.visibleHosts.isEmpty {
                Text("远程设备仅搜索已加载的标题").font(.caption).foregroundStyle(.secondary)
            }
            if searchesLocal && model.indexState == "building" {
                Text(L10n("Historical messages are being indexed. Results may be incomplete."))
                    .font(.caption).foregroundStyle(.secondary)
                Button(L10n("Refresh results")) { retryRevision &+= 1 }.buttonStyle(.corptieAction)
            }
            if let error = searchNavigation.error { Text(error).font(.caption).foregroundStyle(.red) }
            if let navigationError { Text(navigationError).font(.caption).foregroundStyle(.red) }
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 6) {
                    ForEach(remote) { item in
                        Button { selectedID = item.id; openDeviceResult(item.id) } label: {
                            HStack {
                                Text(item.title).lineLimit(1)
                                ProjectDeviceBadge(name: item.device)
                            }.padding(6)
                                .background(selectedID == item.id ? Color.primary.opacity(0.08) : .clear,
                                            in: RoundedRectangle(cornerRadius: 6))
                        }.buttonStyle(.corptieInline)
                    }
                    if remote.isEmpty && (!searchesLocal || (model.items.isEmpty && !model.isLoading && model.error == nil)) {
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
                            Button(L10n("Retry")) { retryRevision &+= 1 }.buttonStyle(.corptieAction)
                        }
                        if model.cursor != nil, !model.isLoading {
                            Button(L10n("Load more")) { Task { await model.loadMore() } }
                                .buttonStyle(.corptieAction)
                        }
                    }
                }.frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .padding(.horizontal, 10)
        .task(id: searchesLocal ? request : nil) {
            navigationTask?.cancel(); navigationTask = nil
            opening = false; selectedID = nil; navigationError = nil
            if searchesLocal { await model.search(request) }
        }
        .onDisappear { navigationTask?.cancel() }
        .task(id: retryRevision) { if searchesLocal && retryRevision > 0 { await model.search(request) } }
        .onChange(of: model.items) { _, items in
            if let sessionID = searchNavigation.target?.sessionID { searchNavigation.setMatches(items, sessionID: sessionID) }
        }
        .onChange(of: submitRevision) { _, _ in
            if let device = remote.first(where: { selectedID == nil || $0.id == selectedID }) {
                openDeviceResult(device.id)
            } else if searchesLocal, let hit = model.items.first(where: { $0.id == selectedID }) ?? model.items.first {
                navigate(hit)
            }
        }
        .onKeyPress(.downArrow) { moveSelection(1, remote: remote); return .handled }
        .onKeyPress(.upArrow) { moveSelection(-1, remote: remote); return .handled }
    }

    private func moveSelection(_ delta: Int, remote: [DeviceResult]) {
        let ids = remote.map(\.id) + (searchesLocal ? model.items.map(\.id) : [])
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
        guard !opening else { return }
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
