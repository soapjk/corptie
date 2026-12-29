import SwiftUI
import Observation
import CorptieClientCore
import UniformTypeIdentifiers
import ImageIO
import CryptoKit

@MainActor private var isPhoneCatalog: Bool {
    #if os(iOS)
    UIDevice.current.userInterfaceIdiom == .phone
    #else
    false
    #endif
}

/// Keep the host's order and version pins. Parse dates when a page arrives,
/// independently of the search field and the reader's streaming updates.
struct ResourceCatalogDay: Identifiable {
    struct Row: Identifiable {
        let item: ClientResourceSummary
        let time: Date?
        var id: String { item.id }
    }
    let id: Date?
    private(set) var rows: [Row] = []

    static func grouped(_ items: [ClientResourceSummary], sort: String,
                        calendar: Calendar = .autoupdatingCurrent) -> [Self] {
        var days: [Self] = []
        var indices: [Date?: Int] = [:]
        for item in items {
            let time = ConversationTimestampText.date(from: sort == "created" ? item.createdAt : item.updatedAt)
            let day = time.map { calendar.startOfDay(for: $0) }
            let index = indices[day] ?? days.count
            if index == days.count {
                indices[day] = index
                days.append(Self(id: day))
            }
            days[index].rows.append(Row(item: item, time: time))
        }
        return days
    }
}
@MainActor @Observable
final class ResourceBrowserStore {
    var items: [ClientResourceSummary] = []
    private(set) var days: [ResourceCatalogDay] = []
    private(set) var counts: [String: Int] = [:]
    #if os(macOS)
    private(set) var rows: [ResourceCatalogDay.Row] = []
    private(set) var thumbnails = ResourceThumbnailCache()
    #endif
    var cursor: String?
    var loading = false
    var error: String?
    var invalidItems = 0
    var canCreate = false
    var canFilterRetention = false
    private var generation = UUID()
    private var loadedFilter: [String]?
    var hasLoaded: Bool { loadedFilter != nil }
    private var cursors: [String: String] = [:]
    private(set) var creators = Set<String>()

    func load(api: ClientResourceAPI, query: String, project: String, status: String, sort: String, more: Bool = false) async {
        await load(devices: [.init(key: "", name: "", api: { api }, openSession: { _ in })],
                   query: query, project: project, status: status, sort: sort, more: more)
    }

    func load(devices: [ResourceDevice], query: String, project: String, status: String, sort: String, more: Bool = false) async {
        let filter = [query, project, status, sort] + devices.map(\.key)
        if more && (loading || cursors.isEmpty || items.count >= 1000 || loadedFilter != filter) { return }
        let token = UUID()
        generation = token
        loading = true
        defer { if generation == token { loading = false } }
        var failures: [String] = []
        var newQuery = !more
        let pending = cursors
        await withTaskGroup(of: (String, Result<ClientResourcePage, Error>).self) { group in
            for device in devices where project.isEmpty || device.raw(project) != nil {
                if let issue = device.issue { failures.append("\(device.name) · \(issue)"); continue }
                let cursor = more ? pending[device.key] : nil
                if more && cursor == nil { continue }
                let key = device.key, api = device.api, projectID = device.raw(project)
                group.addTask {
                    do {
                        let page = try await api().list(query: query, projectId: projectID,
                                                        status: status, sort: sort, cursor: cursor)
                        return (key, .success(page))
                    } catch { return (key, .failure(error)) }
                }
            }
            for await (key, result) in group {
                guard !Task.isCancelled, token == generation, let device = devices.first(where: { $0.key == key }) else { return }
                switch result {
                case .failure(let failure):
                    failures.append([device.name, Self.message(failure)].filter { !$0.isEmpty }.joined(separator: " · "))
                    let statusCode = (failure as? ClientServiceFailure)?.statusCode
                    let denied: Bool
                    if case let .httpStatus(code)? = failure as? ClientConnectionError { denied = [401, 403].contains(code) }
                    else { denied = statusCode == 401 || statusCode == 403 || (failure as? ClientConnectionError) == .invalidCredential }
                    if denied {
                        items.removeAll { device.raw($0.id) != nil }
                        creators.remove(key)
                        cursors[key] = nil
                        counts = [:]
                        if items.isEmpty {
                            canFilterRetention = false
                            loadedFilter = nil
                        }
                        #if os(macOS)
                        thumbnails = ResourceThumbnailCache()
                        #endif
                        rebuild(sort: sort)
                    }
                case .success(let page):
                    if newQuery {
                        items = []; counts = [:]; cursors = [:]; creators = []
                        invalidItems = 0; canFilterRetention = false
                        loadedFilter = filter
                        newQuery = false
                        #if os(macOS)
                        thumbnails = ResourceThumbnailCache()
                        #endif
                    }
                    var ids = Set(items.map(\.id))
                    items += page.items.map(device.display).filter { ids.insert($0.id).inserted }
                    invalidItems += page.invalidItemCount
                    if !more { counts.merge(page.counts ?? [:], uniquingKeysWith: +) }
                    cursors[key] = page.nextCursor
                    if page.capabilities.contains("create") { creators.insert(key) }
                    else { creators.remove(key) }
                    canFilterRetention = canFilterRetention || page.capabilities.contains("artifactRetention")
                    if devices.count > 1 {
                        items.sort {
                            let lhs = sort == "created" ? $0.createdAt : $0.updatedAt
                            let rhs = sort == "created" ? $1.createdAt : $1.updatedAt
                            return lhs == rhs ? $0.id < $1.id : lhs > rhs
                        }
                    }
                    rebuild(sort: sort)
                }
            }
        }
        guard !Task.isCancelled, token == generation else { return }
        error = failures.isEmpty ? nil : failures.joined(separator: "\n")
        cursor = cursors.values.first
        canCreate = !creators.isEmpty
    }
    private func rebuild(sort: String) {
        #if os(macOS)
        days = ResourceCatalogDay.grouped(items, sort: sort)
        rows = days.flatMap(\.rows)
        #else
        if isPhoneCatalog { days = ResourceCatalogDay.grouped(items, sort: sort) }
        #endif
    }
    func reset() {
        generation = UUID()
        cursors = [:]; creators = []
        items = []; days = []; counts = [:]; loadedFilter = nil
        cursor = nil; loading = false; error = nil; invalidItems = 0; canCreate = false; canFilterRetention = false
        #if os(macOS)
        rows = []; thumbnails = ResourceThumbnailCache()
        #endif
    }
    static func message(_ error: Error) -> String {
        if let failure = error as? ClientServiceFailure {
            if failure.statusCode == 409 { return "资源已变化，请刷新后重试" }
            if failure.statusCode == 413 { return "内容超过此操作的大小上限" }
            if failure.statusCode == 429 { return "请求或预览达到上限，请稍后重试或导出全文" }
            if [401, 403].contains(failure.statusCode) { return "连接或访问权限已失效，请重新连接" }
            if failure.statusCode == 404 { return "资源不存在、已撤销，或主机尚未支持资源管理" }
        }
        return "资源加载未完成，请检查连接后重试"
    }
}

public extension Notification.Name {
    static let corptieResourceCatalogChanged = Notification.Name("corptie.resource-catalog.changed")
    static let corptieOpenResource = Notification.Name("corptie.resource.open")
}

/// Optional column paint supplied by a platform shell. Other resource browsers
/// retain their existing presentation; no desktop tokens enter the shared reader.
public struct ResourceBrowserColumnLayout {
    let sidebarBackground: Color
    let readingBackground: Color
    let contentTopInset: CGFloat

    let titlebarHeight: CGFloat
    let titlebarLeadingInset: CGFloat
    let titlebarTrailingInset: CGFloat
    let titlebarStatus: AnyView?
    let preferences: UserDefaults?
    public init(sidebarBackground: Color, readingBackground: Color, contentTopInset: CGFloat = 0,
                titlebarHeight: CGFloat = 0, titlebarTrailingInset: CGFloat = 0, titlebarLeadingInset: CGFloat = 0,
                titlebarStatus: AnyView? = nil, preferences: UserDefaults? = nil) {
        self.preferences = preferences
        self.titlebarStatus = titlebarStatus
        self.titlebarLeadingInset = titlebarLeadingInset
        self.titlebarHeight = titlebarHeight
        self.titlebarTrailingInset = titlebarTrailingInset
        self.sidebarBackground = sidebarBackground
        self.readingBackground = readingBackground
        self.contentTopInset = contentTopInset
    }

    // Reserve useful reading width even after a wide divider is restored into
    // a narrower window. Pure geometry: resizing does not mutate selection or load.
    static func sidebarWidth(preferred: CGFloat, available: CGFloat) -> CGFloat {
        min(max(240, preferred), min(480, max(240, available - 401)))
    }
}

/// Shared catalog/reader. Platform shells own routing and credentials, not data semantics.
public struct ResourceBrowser: View {
    @Environment(\.conversationStrings) private var strings
    @Binding private var focus: ClientResourceFocus?
    let active: Bool
    let connected: Bool
    let devices: [ResourceDevice]
    let currentProjectId: String?
    private var sourceKeys: [String] { devices.map { $0.key + ($0.issue ?? "") } }
    let revealFile: (@MainActor (ClientResourceFocus) async throws -> Void)?
    let openFile: (@MainActor (ClientResourceFocus) async throws -> Void)?
    let previewImageFile: (@MainActor (ClientResourceFocus) async throws -> URL)?
    let desktopColumns: (@MainActor (AnyView, AnyView, Binding<String>, AnyView?, AnyView) -> AnyView)?
    let columnLayout: ResourceBrowserColumnLayout?
    @State private var store = ResourceBrowserStore()
    @State private var query = ""
    @State private var project = ""
    @State private var status = "all"
    @State private var sort = "updated"
    @State private var refreshID = 0
    @State private var listWidth: CGFloat = 300
    @State private var dragStart: CGFloat?
    @State private var showCreate = false
    @State private var showsInspector = false
    #if os(macOS)
    @State private var library = ResourceLibraryState()
    #endif
    @State private var catalogProjects: [(id: String, name: String)] = []
    @State private var projectCursors: [String: String] = [:]
    @State private var projectGeneration = UUID()
    @State private var projectsLoading = false
    @State private var projectsError: String?
    private var availableProjects: [(id: String, name: String)] {
        var ids = Set<String>()
        let projects = devices.filter { $0.issue == nil }.flatMap { source in
            source.projects.map { source.project($0.id, $0.name) }
        }
        var available = (projects + catalogProjects).filter { ids.insert($0.id).inserted }
        if desktopColumns != nil, let currentProjectId, !ids.contains(currentProjectId) {
            available.insert((currentProjectId, String(localized: "当前项目", bundle: .module)), at: 0)
        }
        return available
    }
    public init(focus: Binding<ClientResourceFocus?>, active: Bool, connected: Bool = true,
                projects: [(id: String, name: String)], currentProjectId: String? = nil,
                api: @escaping @MainActor () async throws -> ClientResourceAPI, openSession: @escaping @MainActor (String) -> Void,
                revealFile: (@MainActor (ClientResourceFocus) async throws -> Void)? = nil,
                openFile: (@MainActor (ClientResourceFocus) async throws -> Void)? = nil,
                previewImageFile: (@MainActor (ClientResourceFocus) async throws -> URL)? = nil,
                columnLayout: ResourceBrowserColumnLayout? = nil,
                desktopColumns: (@MainActor (AnyView, AnyView, Binding<String>, AnyView?, AnyView) -> AnyView)? = nil) {
        let device = ResourceDevice(key: "", name: "", local: true, projects: projects, api: api, openSession: openSession)
        self.init(focus: focus, active: active, devices: connected ? [device] : [], currentProjectId: currentProjectId,
                  revealFile: revealFile, openFile: openFile, previewImageFile: previewImageFile,
                  columnLayout: columnLayout, desktopColumns: desktopColumns)
    }
    public init(focus: Binding<ClientResourceFocus?>, active: Bool, devices: [ResourceDevice], currentProjectId: String? = nil,
                revealFile: (@MainActor (ClientResourceFocus) async throws -> Void)? = nil,
                openFile: (@MainActor (ClientResourceFocus) async throws -> Void)? = nil,
                previewImageFile: (@MainActor (ClientResourceFocus) async throws -> URL)? = nil,
                columnLayout: ResourceBrowserColumnLayout? = nil,
                desktopColumns: (@MainActor (AnyView, AnyView, Binding<String>, AnyView?, AnyView) -> AnyView)? = nil) {
        self.desktopColumns = desktopColumns
        _focus = focus; self.active = active; self.devices = devices
        connected = devices.contains { $0.issue == nil }
        self.currentProjectId = currentProjectId
        self.revealFile = revealFile
        self.previewImageFile = previewImageFile
        self.openFile = openFile
        self.columnLayout = columnLayout
        _project = State(initialValue: focus.wrappedValue?.projectId ?? "")
    }
    private var requestKey: [String] { [String(active), query, project, status, sort, String(refreshID)] + sourceKeys }
    public var body: some View {
        GeometryReader { geometry in
            if let desktopColumns {
                #if os(macOS)
                desktopColumns(AnyView(desktopSidebar), AnyView(desktopContent),
                               desktopSearch, store.canCreate ? AnyView(createButton.buttonStyle(.corptieInline)) : nil,
                               AnyView(refreshButton.buttonStyle(.corptieInline).frame(width: 28, height: 28)))
                    .onAppear { library.restore(from: columnLayout?.preferences) }
                #else
                desktopColumns(AnyView(catalogColumn()), AnyView(readingColumn(desktopHeader: columnLayout)),
                               $query, store.canCreate ? AnyView(createButton.buttonStyle(.corptieInline)) : nil,
                               AnyView(refreshButton.buttonStyle(.corptieInline).frame(width: 28, height: 28)))
                #endif
            } else if geometry.size.width >= 700 && !isPhoneCatalog {
                let width = columnLayout == nil ? listWidth
                    : ResourceBrowserColumnLayout.sidebarWidth(preferred: listWidth, available: geometry.size.width)
                HStack(spacing: 0) {
                    catalogColumn().frame(width: width)
                    Rectangle().fill(columnLayout == nil ? Color.secondary.opacity(0.2) : .clear).frame(width: 1)
                        .overlay { Color.clear.frame(width: 10).contentShape(Rectangle()).gesture(DragGesture().onChanged { value in
                            if dragStart == nil { dragStart = width }
                            let proposed = (dragStart ?? width) + value.translation.width
                            listWidth = columnLayout == nil ? min(480, max(240, proposed))
                                : ResourceBrowserColumnLayout.sidebarWidth(preferred: proposed, available: geometry.size.width)
                        }.onEnded { _ in dragStart = nil }) }
                        .zIndex(1)
                    readingColumn(desktopHeader: columnLayout)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            } else {
                let showingDetail = !(focus?.id.isEmpty ?? true)
                NavigationStack {
                    catalogColumn(trailingInset: columnLayout?.titlebarTrailingInset ?? 0)
                        .navigationDestination(isPresented: Binding(get: { !(focus?.id.isEmpty ?? true) }, set: { if !$0 { focus = nil } })) {
                            readingColumn(desktopHeader: nil).navigationTitle(strings("资源详情")).navigationBarTitleDisplayModeCompat()
                        }
                }
                // Only the detail needs room for navigation. The catalog already
                // supplies the title row and must not move down when columns fold.
                .padding(.top, showingDetail ? (columnLayout?.titlebarHeight ?? 0) : 0)
            }
        }
        .task(id: requestKey) {
            guard active, connected else { return }
            do { try await Task.sleep(for: .milliseconds(250)); try Task.checkCancellation(); await load() }
            catch { }
        }
        .onChange(of: sourceKeys) { _, _ in
            store.reset()
            if devices.device(for: project) == nil { project = "" }
            projectGeneration = UUID()
            catalogProjects = []; projectCursors = [:]; projectsLoading = false; projectsError = nil
        }
        .task(id: [String(active)] + sourceKeys) {
            if active && connected && catalogProjects.isEmpty { await loadProjects() }
        }
        .onChange(of: focus) { _, value in
            #if os(macOS)
            library.readingVersion = nil
            #endif
            if let projectId = value?.projectId { project = projectId; query = ""; status = "all" }
        }
        .onReceive(NotificationCenter.default.publisher(for: .corptieResourceCatalogChanged)) { _ in if active { refreshID &+= 1 } }
        .sheet(isPresented: $showCreate) {
            let writable = devices.filter { store.creators.contains($0.key) }
            ResourceCreateForm(projects: availableProjects.filter { writable.device(for: $0.id) != nil },
                               initialProject: project, devices: writable) { resource in
                focus = .init(id: resource.id)
            }
        }
    }
    #if os(macOS)
    private var desktopSearch: Binding<String> {
        Binding(get: { query }, set: { text in
            guard text != query else { return }
            query = text
            library.returnID = nil
            focus = nil
        })
    }

    private var libraryTitle: String {
        if !query.isEmpty { return String(localized: "搜索结果", bundle: .module) }
        if status == "all", !project.isEmpty {
            return availableProjects.first { $0.id == project }?.name ?? String(localized: "当前项目", bundle: .module)
        }
        return (ResourceCategory(rawValue: status) ?? .all).title
    }

    private var previews: ResourcePreviewSource {
        ResourcePreviewSource(active: active && connected, cache: store.thumbnails, devices: devices, file: previewImageFile)
    }

    @ViewBuilder private var desktopSidebar: some View {
        Group {
            if let focus, !focus.id.isEmpty, connected {
                ResourceReadingList(store: store, title: libraryTitle, focus: focus, library: library, source: previews,
                                    sort: $sort, back: { self.focus = nil }, select: { item in
                                        if item.id != focus.id { self.focus = item.catalogFocus }
                                    }) {
                    catalogMessages
                    emptyResults
                    pagination
                }
            } else {
                ResourceLibraryNavigation(store: store, library: library, projects: availableProjects,
                                          project: $project, status: $status) { projectPagination }
            }
        }.accessibilityIdentifier("resources.catalog")
    }

    @ViewBuilder private var desktopContent: some View {
        if let focus, !focus.id.isEmpty, connected {
            readingColumn(desktopHeader: columnLayout)
        } else {
            ResourceLibrary(store: store, library: library, title: libraryTitle, project: project, status: status,
                            searching: !query.isEmpty, sort: $sort, source: previews, layout: columnLayout, reveal: revealFile,
                            select: { item, info in
                                showsInspector = info
                                self.focus = item.catalogFocus
                            }, messages: {
                                catalogMessages
                                if !store.hasLoaded && !store.loading && store.error == nil && connected {
                                    ProgressView().controlSize(.small)
                                }
                            }, footer: {
                                if store.hasLoaded && store.items.isEmpty && !store.loading && store.error == nil && connected {
                                    VStack(spacing: 10) {
                                        Image(systemName: "doc.text.magnifyingglass").font(.largeTitle).foregroundStyle(.secondary)
                                        emptyResults
                                        if query.isEmpty && project.isEmpty && status == "all" && store.canCreate {
                                            Button(strings("创建资源")) { showCreate = true }.buttonStyle(.corptiePrimary)
                                        }
                                    }.padding(.top, 70)
                                }
                                pagination
                            })
        }
    }
    #endif

    private func didOpen(_ item: ClientResourceFocus, version: Int) {
        #if os(macOS)
        guard desktopColumns != nil, focus == item, version > 0 else { return }
        library.readingVersion = version
        library.opened(item.id)
        #endif
    }

    private func didRemove(_ id: String) {
        #if os(macOS)
        library.forget(id)
        #endif
        if focus?.id == id { focus = nil }
        refreshID &+= 1
    }

    private var projectFilter: some View {
        CorptiePicker(strings("项目"), selection: $project) {
            Text("全部项目", bundle: .module).tag("")
            if let currentProjectId { Text("当前项目", bundle: .module).tag(currentProjectId) }
            ForEach(availableProjects.filter { $0.id != currentProjectId }, id: \.id) { value in Text(value.name).tag(value.id) }
        }
    }

    private var statusFilter: some View {
        CorptiePicker(strings("状态"), selection: $status) {
            Text("全部状态", bundle: .module).tag("all"); Text("草稿", bundle: .module).tag("draft"); Text("已批准", bundle: .module).tag("approved")
            if store.canFilterRetention {
                Text("交付物", bundle: .module).tag("delivered"); Text("已保留", bundle: .module).tag("kept")
            }
        }
    }

    @ViewBuilder private func catalogAction(_ title: LocalizedStringKey, action: @escaping () -> Void) -> some View {
        let button = Button(action: action) { Text(title, bundle: .module) }
        if isPhoneCatalog { button.corptieFormRow() }
        else { button.buttonStyle(.corptieAction) }
    }

    @ViewBuilder private var projectPagination: some View {
        if !projectCursors.isEmpty {
            if catalogProjects.count >= 1000 { Text("项目较多，可从工作台选中当前项目后筛选", bundle: .module).font(.caption).foregroundStyle(.secondary) }
            else { catalogAction("加载更多项目") { Task { await loadProjects(more: true) } }.font(.caption).disabled(projectsLoading) }
        }
        if let projectsError {
            Text(projectsError).font(.caption).foregroundStyle(.secondary)
            catalogAction("重试项目列表") { Task { await loadProjects() } }
        }
    }

    @ViewBuilder private var catalogMessages: some View {
        if !connected {
            Text("请连接主机以查看资源", bundle: .module).foregroundStyle(.secondary)
            ForEach(devices, id: \.key) { source in
                if let issue = source.issue { Text("\(source.name) · \(issue)").font(.caption).foregroundStyle(.secondary) }
            }
        }
        if let error = store.error {
            Text(error).font(.caption).foregroundStyle(.red)
            catalogAction("重试") { refreshID &+= 1 }
        }
        if store.invalidItems > 0 { Text("\(store.invalidItems) 条资源数据异常，其他资源仍可查看").font(.caption).foregroundStyle(.orange) }
        if store.loading { ProgressView().controlSize(.small) }
    }

    @ViewBuilder private var emptyResults: some View {
        if store.items.isEmpty && !store.loading && store.error == nil && connected {
            Text(query.isEmpty && project.isEmpty && status == "all" ? strings("尚无资源") : strings("没有匹配的资源")).foregroundStyle(.secondary).padding(.vertical)
            if !query.isEmpty || !project.isEmpty || status != "all" {
                catalogAction("清除筛选") { query = ""; project = ""; status = "all" }
            }
        }
    }

    @ViewBuilder private var pagination: some View {
        if store.cursor != nil {
            if store.items.count >= 1000 { Text("已加载 1000 项，请缩小筛选范围", bundle: .module).font(.caption) }
            else { catalogAction("加载更多") { Task { await load(more: true) } }.disabled(store.loading) }
        }
    }

    #if os(iOS)
    private var phoneCatalog: some View {
        List {
            Section {
                PhoneSearchField(prompt: strings("搜索标题、摘要、标签"), query: $query,
                                 identifier: "resources.catalog.search")
                    .background(Color(uiColor: .secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 15))
                    .listRowSeparator(.hidden)
                ViewThatFits(in: .horizontal) {
                    HStack { projectFilter; statusFilter }.fixedSize()
                    VStack(alignment: .leading) { projectFilter; statusFilter }
                }
                .labelsHidden()
                .padding(.vertical, 6)
                .listRowSeparator(.hidden)
            }
            .listRowBackground(Color.clear).listRowInsets(EdgeInsets())
            projectPagination
            catalogMessages
            emptyResults
            ForEach(store.days) { group in
                Section {
                    ForEach(group.rows) { row in phoneResource(row) }
                } header: {
                    HStack {
                        if let day = group.id {
                            if Calendar.current.isDateInToday(day) { Text("今天", bundle: .module) }
                            else if Calendar.current.isDateInYesterday(day) { Text("昨天", bundle: .module) }
                            else { Text(day, format: .dateTime.year().month().day()) }
                        } else { Text("时间不可用", bundle: .module) }
                        Spacer()
                        Text("\(group.rows.count) 项")
                    }
                }
            }
            pagination
        }
        .listStyle(.insetGrouped)
        .scrollDismissesKeyboard(.interactively)
        .navigationTitle(strings("资源管理"))
        .navigationBarTitleDisplayMode(.large)
        .toolbar {
            ToolbarItemGroup(placement: .topBarTrailing) {
                Menu {
                    Button(strings("最近更新"), systemImage: sort == "updated" ? "checkmark" : "clock") { sort = "updated" }
                    Button(strings("最近创建"), systemImage: sort == "created" ? "checkmark" : "calendar") { sort = "created" }
                    Divider()
                    Button(strings("刷新资源"), systemImage: "arrow.clockwise") { refreshID &+= 1 }
                        .accessibilityIdentifier("resources.catalog.refresh")
                } label: { Image(systemName: "slider.horizontal.3") }
                .corptieIconMenuStyle()
                .accessibilityLabel(Text("排序与刷新", bundle: .module))
                if store.canCreate { createButton.buttonStyle(.corptieInline) }
            }
        }
    }

    private func phoneResource(_ row: ResourceCatalogDay.Row) -> some View {
        let item = row.item
        let type = UTType(filenameExtension: (item.title as NSString).pathExtension)
        let symbol = type?.conforms(to: .image) == true ? "photo" :
            type?.conforms(to: .audio) == true ? "waveform" :
            type?.conforms(to: .movie) == true ? "film" : "doc.text"
        return Button {
            focus = .init(id: item.id, version: item.matchedVersion, hash: item.matchedHash)
        } label: {
            HStack(spacing: 12) {
                Image(systemName: symbol).font(.title2).foregroundStyle(.secondary)
                    .frame(width: 42, height: 50).background(.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 8))
                VStack(alignment: .leading, spacing: 5) {
                    Text(item.title).font(.body.weight(.semibold)).lineLimit(2).multilineTextAlignment(.leading)
                    HStack(spacing: 5) {
                        if let badge = devices.device(for: item.id)?.badge { ProjectTitleDeviceBadge(badge) }
                        Text(item.projectName.isEmpty ? strings("会话资源") : item.projectName).lineLimit(1)
                        Text("·")
                        if let version = item.matchedVersion { Text("v\(version)") }
                        else { Text(item.previewState == "draft" ? "草稿" : "v\(item.currentVersion)") }
                        if let time = row.time { Text("·"); Text(time, style: .time) }
                    }
                    .font(.caption).foregroundStyle(.secondary)
                    if !query.isEmpty && !item.summary.isEmpty {
                        Text(item.summary).font(.caption).foregroundStyle(.secondary).lineLimit(2)
                    }
                }
                Spacer(minLength: 0)
                Image(systemName: "chevron.right").font(.caption).foregroundStyle(.tertiary)
            }
            .padding(.vertical, 6).contentShape(Rectangle())
        }
        .buttonStyle(.corptieRow)
    }
    #endif

    @ViewBuilder private func catalogContent(trailingInset: CGFloat) -> some View {
        #if os(iOS)
        if isPhoneCatalog { phoneCatalog } else { catalog(trailingInset: trailingInset) }
        #else
        catalog(trailingInset: trailingInset)
        #endif
    }

    private func catalogColumn(trailingInset: CGFloat = 0) -> some View {
        catalogContent(trailingInset: trailingInset)
            .padding(.top, desktopColumns == nil ? (columnLayout?.contentTopInset ?? 0) : 0)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .background { if desktopColumns == nil, let columnLayout { columnLayout.sidebarBackground.ignoresSafeArea(.container, edges: .vertical) } }
            .accessibilityIdentifier("resources.catalog")
    }
    private func readingColumn(desktopHeader: ResourceBrowserColumnLayout?) -> some View {
        selected(desktopHeader: desktopHeader)
            .padding(.top, columnLayout?.contentTopInset ?? 0)
            .frame(minWidth: 0, maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .background { if let columnLayout { columnLayout.readingBackground.ignoresSafeArea(.container, edges: .vertical) } }
            .accessibilityIdentifier("resources.reader")
    }
    private var catalogTitle: some View {
        Label(strings("资源管理"), systemImage: "folder")
            .font(columnLayout == nil ? .headline : WorkbenchTypography.font(for: .conversationTitle))
            .accessibilityIdentifier("resources.catalog.title")
    }
    @ViewBuilder private var catalogActions: some View {
        if store.canCreate { createButton }
        refreshButton
    }
    private var createButton: some View {
        Button { showCreate = true } label: { Image(systemName: "plus") }
            .help(Text("创建 Artifact", bundle: .module)).accessibilityLabel(Text("创建 Artifact", bundle: .module))
            .accessibilityIdentifier("resources.catalog.create")
    }
    private var refreshButton: some View {
        Button { refreshID &+= 1 } label: { Image(systemName: "arrow.clockwise") }
            .help(Text("刷新资源", bundle: .module)).accessibilityLabel(Text("刷新资源", bundle: .module))
            .accessibilityIdentifier("resources.catalog.refresh")
    }
    @ViewBuilder private func catalogHeader(trailingInset: CGFloat) -> some View {
        let row = HStack {
            catalogTitle
            Spacer()
            catalogActions
        }
        .padding(.trailing, trailingInset)
        .frame(minHeight: columnLayout?.titlebarHeight)
        if trailingInset > 0 {
            ViewThatFits(in: .horizontal) {
                row
                VStack(alignment: .leading, spacing: 4) {
                    catalogTitle.padding(.trailing, trailingInset).frame(minHeight: columnLayout?.titlebarHeight)
                    HStack { catalogActions }
                }
            }
        } else {
            row
        }
    }
    private func catalog(trailingInset: CGFloat) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            if desktopColumns == nil {
                catalogHeader(trailingInset: trailingInset)
                    .buttonStyle(.corptieInline)
                    .controlSize(.small)
                TextField(strings("搜索标题、摘要、标签"), text: $query)
                    .corptieTextField()
                    .accessibilityIdentifier("resources.catalog.search")
            }
            projectFilter.frame(maxWidth: .infinity, alignment: .leading)
            projectPagination
            HStack {
                statusFilter
                CorptiePicker(strings("排序"), selection: $sort) { Text("最近更新", bundle: .module).tag("updated"); Text("最近创建", bundle: .module).tag("created") }
            }.labelsHidden().controlSize(.small)
            catalogMessages
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 4) {
                    emptyResults
                    ForEach(store.items) { item in
                        Button { focus = .init(id: item.id, version: item.matchedVersion, hash: item.matchedHash) } label: {
                            VStack(alignment: .leading, spacing: 5) {
                                Text(item.title).font(.system(size: 13, weight: .medium)).lineLimit(2)
                                if !item.summary.isEmpty { Text(item.summary).font(.caption).foregroundStyle(.secondary).lineLimit(2) }
                                HStack {
                                    if let badge = devices.device(for: item.id)?.badge { ProjectTitleDeviceBadge(badge) }
                        Text(item.projectName.isEmpty ? strings("会话资源") : item.projectName); Spacer()
                                    if let version = item.matchedVersion { Text("v\(version)") }
                                    else { Text(item.previewState == "draft" ? "草稿" : "v\(item.currentVersion)") }
                                }.font(.caption2).foregroundStyle(.secondary)
                            }.frame(maxWidth: .infinity, alignment: .leading).padding(10)
                                .background(focus?.id == item.id ? Color.accentColor.opacity(0.12) : Color.clear, in: RoundedRectangle(cornerRadius: 8))
                        }.buttonStyle(.corptieContainer).id(item.id)
                    }
                    pagination
                }
            }
        }.padding(.horizontal, columnLayout == nil ? 12 : 16).padding(.top, columnLayout == nil ? 7 : 0).padding(.bottom, 12)
    }
    @ViewBuilder private func selected(desktopHeader: ResourceBrowserColumnLayout?) -> some View {
        if let focus, let device = devices.device(for: focus.id), let raw = device.raw(focus) {
            ResourceDetail(focus: raw, active: active, desktopHeader: desktopHeader, api: device.api, openSession: device.openSession,
                           revealFile: device.local ? revealFile : nil, openFile: device.local ? openFile : nil,
                           previewImageFile: device.local ? previewImageFile : nil,
                           inspectorPresented: $showsInspector, back: { self.focus = nil },
                           opened: { didOpen(focus, version: $0) }, changed: { refreshID &+= 1 },
                           removed: { didRemove(focus.id) }).id(focus)
        } else {
            ContentUnavailableView {
                Label(connected ? strings("选择资源查看内容") : strings("资源服务未连接"), systemImage: "doc.text.magnifyingglass")
            } description: {
                Text(connected ? strings("从左侧选择文档，查看内容、版本和关联会话。") : strings("连接恢复后，资源列表将重新加载。"))
            } actions: {
                if connected && store.canCreate {
                    Button(strings("创建资源")) { showCreate = true }.buttonStyle(.corptiePrimary)
                }
            }
            .overlay(alignment: .topTrailing) { desktopHeader?.titlebarStatus?.padding(.trailing, 16) }
        }
    }
    private func load(more: Bool = false) async {
        await store.load(devices: devices, query: query, project: project, status: status, sort: sort, more: more)
    }
    private func loadProjects(more: Bool = false) async {
        guard !projectsLoading, !more || catalogProjects.count < 1000 else { return }
        let token = UUID()
        projectGeneration = token; projectsLoading = true
        defer { if token == projectGeneration { projectsLoading = false } }
        var ids = Set(more ? catalogProjects.map(\.id) : [])
        var errors: [String] = []
        let pending = projectCursors
        if !more { projectCursors = [:]; catalogProjects = [] }
        await withTaskGroup(of: (String, ClientInventoryPage<ClientResourceAPI.Project>?).self) { group in
            for device in devices where device.issue == nil {
                let cursor = more ? pending[device.key] : nil
                if more && cursor == nil { continue }
                let key = device.key, api = device.api
                group.addTask { (key, try? await api().projects(cursor: cursor)) }
            }
            for await (key, page) in group {
                guard !Task.isCancelled, token == projectGeneration, let device = devices.first(where: { $0.key == key }) else { return }
                guard let page else { errors.append(device.name); continue }
                catalogProjects += page.items.map { device.project($0.id, $0.displayName) }.filter { ids.insert($0.id).inserted }
                projectCursors[key] = page.nextCursor
            }
        }
        guard !Task.isCancelled, token == projectGeneration else { return }
        projectsError = errors.isEmpty ? nil : errors.joined(separator: "、") + " 项目列表未完整载入"
    }
}

private extension View {
    @ViewBuilder func navigationBarTitleDisplayModeCompat() -> some View {
        #if os(iOS)
        self.navigationBarTitleDisplayMode(.inline)
        #else
        self
        #endif
    }
}

private struct ResourceDetail: View {
    @Environment(\.conversationStrings) private var strings
    private enum Editor: String, Identifiable { case metadata, publish; var id: String { rawValue } }
    let focus: ClientResourceFocus
    let active: Bool
    let desktopHeader: ResourceBrowserColumnLayout?
    let api: @MainActor () async throws -> ClientResourceAPI
    let openSession: (String) -> Void
    let revealFile: (@MainActor (ClientResourceFocus) async throws -> Void)?
    let openFile: (@MainActor (ClientResourceFocus) async throws -> Void)?
    let previewImageFile: (@MainActor (ClientResourceFocus) async throws -> URL)?
    @Binding var inspectorPresented: Bool
    let back: () -> Void
    let opened: (Int) -> Void
    let changed: () -> Void
    let removed: () -> Void
    @State private var detail: ClientResourceDetail?
    @State private var version = 0
    @State private var loadedVersion = 0
    @State private var chunks: [ResourceDocumentChunk] = []
    private enum HTMLMode { case preview, source, failed }
    @State private var htmlMode: HTMLMode?
    @State private var loadedPages = 0
    @State private var readTask: Task<Void, Never>?
    @State private var offset: Int? = 0
    @State private var readID = UUID().uuidString
    @State private var readSelection: ClientResourceFocus?
    @State private var editingSelection: ClientResourceFocus?
    @State private var error: String?
    @State private var loading = false
    @State private var previewImage: CGImage?
    @State private var binary = false
    @State private var busy = false
    @State private var deleteConfirm = false
    @State private var editor: Editor?
    @State private var editedTitle = ""
    @State private var editedSummary = ""
    @State private var editedContent = ""
    @State private var targetSession = ""
    @State private var removingReference: String?
    @State private var exportFile: ClientResourceExport?
    @State private var previewDocument: ResourceExportDocument?
    @State private var openAfterSaving = false
    @State private var exportTask: Task<Void, Never>?
    #if os(iOS)
    @State private var sharing: ResourceExportDocument?
    #endif
    @State private var metadataRefresh = 0
    @State private var editingResource: ClientResourceSummary?
    @State private var approvePublication = false
    private var selectedVersion: ClientResourceDetail.Version? {
        guard let detail else { return nil }
        if version == (focus.version ?? detail.resource.currentVersion) {
            return try? detail.selection(for: focus)
        }
        return detail.versions.first { $0.version == version }
    }
    private func documentActions(_ detail: ClientResourceDetail) -> some View {
        let selectedVersion = self.selectedVersion
        let canOpen = selectedVersion != nil && detail.resource.capabilities.contains("read")
        let restricted = String(localized: "当前版本不可读取", bundle: .module)
        return HStack(spacing: 8) {
            if let mode = htmlMode, loadedVersion == version {
                ProviderSegments(title: strings("HTML 视图")) {
                    ProviderSegment(title: strings("预览"), icon: "eye", selected: mode == .preview) { htmlMode = .preview }
                    ProviderSegment(title: strings("源码"), icon: "chevron.left.forwardslash.chevron.right", selected: mode != .preview) { htmlMode = .source }
                }
            }
            #if os(macOS)
            if let selectedVersion, detail.resource.capabilities.contains("export"),
               DocumentFileType.canOpen(selectedVersion.mimeType) {
                if canOpen, canPreviewFile(selectedVersion) {
                    let image = DocumentFileType.normalized(selectedVersion.mimeType).hasPrefix("image/")
                    let title = image ? strings("加载原图") : strings("系统预览")
                    Button { startExport(.preview) } label: {
                        Image(systemName: image ? "photo" : "eye").frame(width: 24, height: 26)
                    }.buttonStyle(.corptieInline)
                        .help(title).accessibilityLabel(title).disabled(busy)
                }
                Button { startExport(.open) } label: {
                    Image(systemName: "arrow.up.forward.app").frame(width: 24, height: 26)
                }.buttonStyle(.corptieInline)
                    .help(strings("保存并打开…")).accessibilityLabel(strings("保存并打开…")).disabled(busy)
            }
            #endif
            if openFile != nil, selectedVersion?.mimeType == "application/vnd.corptie.repository-reference" {
                Button(strings("打开"), systemImage: "arrow.up.forward.app") { Task { await openSelectedFile() } }
                    .buttonStyle(.corptieAction)
                    .help(canOpen ? String(localized: "使用系统 App 打开", bundle: .module) : restricted)
                    .disabled(!canOpen)
            }
            if detail.resource.capabilities.contains("publish") {
                Button(strings("编辑…"), systemImage: "square.and.pencil") {
                    editingResource = detail.resource; approvePublication = false
                    editingSelection = readSelection
                    editedContent = chunks.map(\.text).joined(); editor = .publish
                }.buttonStyle(.corptieAction)
                .disabled(offset != nil || binary || chunks.isEmpty || version != detail.resource.currentVersion
                           || readSelection?.version != version)
            }
            #if os(macOS)
            if desktopHeader != nil, detail.resource.capabilities.contains("export") {
                Button { startExport() } label: {
                    Image(systemName: "square.and.arrow.down").frame(width: 24, height: 26)
                }
                .buttonStyle(.corptieInline)
                .disabled(selectedVersion == nil || busy)
                .help(Text("导出当前所选版本", bundle: .module))
                .accessibilityLabel(Text("导出此版本…", bundle: .module))
            }
            if desktopHeader != nil, detail.resource.capabilities.contains("keep"), let pin = selectedVersion {
                Button { toggleKept(pin) } label: {
                    Image(systemName: pin.isKept == true ? "bookmark.fill" : "bookmark")
                        .font(.system(size: 14)).frame(width: 24, height: 26)
                }
                .buttonStyle(.corptieInline)
                .help(Text(pin.isKept == true ? "取消保留此版本" : "保留此版本", bundle: .module))
                .accessibilityLabel(Text(pin.isKept == true ? "取消保留此版本" : "保留此版本", bundle: .module))
            }
            #endif
            Menu {
                Button(offset == nil ? strings("复制正文") : strings("复制已载入正文"), systemImage: "doc.on.doc") {
                    copyResourceText(chunks.map(\.text).joined())
                }.disabled(binary || chunks.isEmpty)
                if detail.resource.capabilities.contains("export") {
                    Button(strings("导出此版本…"), systemImage: "square.and.arrow.down") { startExport() }
                        .disabled(selectedVersion == nil || busy)
                        .help(Text("导出当前所选版本", bundle: .module))
                    #if os(iOS)
                    Button(strings("分享此版本…"), systemImage: "square.and.arrow.up") { startExport(.share) }
                        .disabled(selectedVersion == nil || busy)
                    #endif
                }
                Divider()
                if detail.resource.capabilities.contains("keep"), let pin = selectedVersion {
                    Button {
                        Task {
                            var fields: [String: ClientInspectorValue] = ["version": .number(Double(pin.version))]
                            if let hash = pin.contentHash { fields["hash"] = .string(hash) }
                            await command("keep", fields: fields) {
                                let suffix = pin.contentHash.map { "&hash=" + $0 } ?? ""
                                copyResourceText("\(detail.resource.id)?version=\(pin.version)\(suffix)")
                            }
                        }
                    } label: { Label { Text("保留并复制链接", bundle: .module) } icon: { Image(systemName: "link") } }
                    Button { toggleKept(pin) } label: {
                        if pin.isKept == true { Label { Text("取消保留此版本", bundle: .module) } icon: { Image(systemName: "bookmark.slash") } }
                        else { Label { Text("保留此版本", bundle: .module) } icon: { Image(systemName: "bookmark") } }
                    }
                }
                if revealFile != nil {
                    Button(strings("打开所在文件夹"), systemImage: "folder") { Task { await revealSelectedFile() } }
                        .disabled(!canOpen)
                        .help(canOpen ? String(localized: "打开所在文件夹", bundle: .module) : restricted)
                }
                if detail.resource.capabilities.contains("metadata") {
                    Button(strings("编辑信息")) {
                        editingResource = detail.resource; editedTitle = detail.resource.title
                        editedSummary = detail.resource.summary; editor = .metadata
                    }
                }
                if detail.resource.capabilities.contains("revoke") {
                    Divider()
                    Button(strings("删除资源…"), role: .destructive) { deleteConfirm = true }
                }
            } label: { Label(strings("更多"), systemImage: "ellipsis") }
            .corptieIconMenuStyle()
            .menuIndicator(.hidden)
        }
        .fixedSize()
        .disabled(busy)
        .accessibilityIdentifier("resource.document.actions")
    }

    private func versionInfo(_ detail: ClientResourceDetail) -> some View {
        HStack(spacing: 8) {
            Text(detail.resource.projectName.isEmpty ? strings("会话资源") : detail.resource.projectName)
                .font(.caption).foregroundStyle(.secondary).lineLimit(1)
            versionPicker(detail)
        }
    }

    private func versionPicker(_ detail: ClientResourceDetail) -> some View {
        CorptiePicker(strings("版本"), selection: $version) {
            ForEach(detail.versions) { value in
                Text("v\(value.version)\(value.approvalStatus == "draft" ? " · 草稿" : "")").tag(value.version)
            }
        }.labelsHidden().fixedSize().disabled(busy)
    }

    private func toggleKept(_ pin: ClientResourceDetail.Version) {
        Task {
            var fields: [String: ClientInspectorValue] = ["version": .number(Double(pin.version))]
            if let hash = pin.contentHash { fields["hash"] = .string(hash) }
            await command(pin.isKept == true ? "unkeep" : "keep", fields: fields)
        }
    }

    #if os(macOS)
    private func desktopReader(_ layout: ResourceBrowserColumnLayout) -> some View {
        GeometryReader { geometry in
            let width = geometry.size.width
            let inline = ResourceLibraryLayout.inlineInspector(width: width)
            VStack(spacing: 0) {
                desktopToolbar(layout, width: width)
                Divider()
                HStack(spacing: 0) {
                    document(width: width - (inline && inspectorPresented ? ResourceLibraryLayout.inspectorWidth : 0))
                    if inline && inspectorPresented { inspector(layout) }
                }
                .overlay(alignment: .trailing) {
                    if !inline && inspectorPresented { inspector(layout) }
                }
            }
        }
    }

    @ViewBuilder private func inspector(_ layout: ResourceBrowserColumnLayout) -> some View {
        if let detail {
            ResourceInspector(detail: detail, version: $version, busy: busy,
                              close: { inspectorPresented = false }, openSession: openSession,
                              remove: { removingReference = $0 }) {
                associationControls(detail)
            }.background(layout.sidebarBackground)
        }
    }

    private func desktopToolbar(_ layout: ResourceBrowserColumnLayout, width: CGFloat) -> some View {
        let separateStatus = layout.titlebarLeadingInset > 0 || width < 600
        return VStack(spacing: 0) {
            if separateStatus {
                HStack {
                    Spacer(minLength: 0)
                    layout.titlebarStatus
                }
                .padding(.leading, layout.titlebarLeadingInset)
                .frame(minHeight: layout.titlebarLeadingInset > 0 ? layout.titlebarHeight : 0)
            }
            HStack(spacing: width < 550 ? 3 : 8) {
                if layout.titlebarLeadingInset > 0 || detail == nil {
                    Button(action: back) {
                        Image(systemName: "chevron.left").frame(width: 24, height: 26)
                    }.buttonStyle(.corptieInline).accessibilityLabel("返回资源库")
                }
                if let detail {
                    if width >= 600 {
                        Image(systemName: previewImage == nil ? "doc.text" : "photo")
                            .foregroundStyle(.secondary).accessibilityHidden(true)
                    }
                    Text(detail.resource.title).lineLimit(1).truncationMode(.middle)
                        .font(WorkbenchTypography.font(for: .conversationTitle))
                        .help(detail.resource.title).textSelection(.enabled)
                    if width >= 440 { versionPicker(detail) }
                    Spacer(minLength: 0)
                    if !separateStatus { layout.titlebarStatus }
                    if width >= 650 { documentActions(detail) }
                    else { documentActions(detail).labelStyle(.iconOnly) }
                    Button { inspectorPresented.toggle() } label: {
                        Image(systemName: "sidebar.right").font(.system(size: 15))
                            .frame(width: 28, height: 28).contentShape(Rectangle())
                    }
                    .buttonStyle(CorptieInlineButtonStyle(selected: inspectorPresented))
                    .accessibilityLabel(Text("资源信息", bundle: .module))
                    .accessibilityIdentifier("resources.inspector.toggle")
                    .help("资源信息")
                } else {
                    Spacer()
                    if !separateStatus { layout.titlebarStatus }
                }
            }
            .controlSize(.small)
            .frame(minHeight: 52)
        }
        .padding(.horizontal, width < 550 ? 10 : 18)
    }

    @ViewBuilder private func document(width: CGFloat) -> some View {
        if let detail, loadedVersion == version, htmlMode == .preview, let chunk = chunks.first {
            VStack(alignment: .leading, spacing: 0) {
                documentNotices(detail).padding(.horizontal, 16)
                if let error { Text(error).font(.caption).foregroundStyle(.red).padding(.horizontal, 16) }
                if active {
                    ResourceHTMLPreview(html: chunk.text) { [readID] in
                        if self.readID == readID { htmlMode = .failed }
                    }.id(readID)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }.frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            scrollingDocument(width: width)
        }
    }

    private func scrollingDocument(width: CGFloat) -> some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 16) {
                if let detail {
                    if !binary && loadedVersion == version && !chunks.isEmpty {
                        documentHeading(detail)
                        if htmlMode == .failed {
                            Text("HTML 预览加载失败，已显示源码。可选择“预览”重新加载。", bundle: .module)
                                .font(.caption).foregroundStyle(.secondary)
                        } else if let selectedVersion, selectedVersion.isHTML,
                                  selectedVersion.byteLength > ClientResourceAPI.previewByteLimit {
                            Text("HTML 超过 2 MiB，按源码分段显示。", bundle: .module)
                                .font(.caption).foregroundStyle(.secondary)
                        }
                    }
                    documentContents(detail)
                } else if let error {
                    Text(error).foregroundStyle(.red)
                    Button(strings("重试")) { Task { await loadDetail() } }.buttonStyle(.corptieAction)
                } else {
                    ProgressView().frame(maxWidth: .infinity)
                }
            }
            .frame(maxWidth: previewImage != nil ? .infinity : 760, alignment: .leading)
            .padding(.horizontal, width < 560 ? 20 : min(64, width * 0.073))
            .padding(.vertical, width < 560 ? 22 : 40)
            .frame(maxWidth: .infinity, alignment: .top)
        }
        .id(version)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func documentHeading(_ detail: ClientResourceDetail) -> some View {
        VStack(alignment: .leading, spacing: 11) {
            if chunks.first?.text.prefix(128).trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("# ") != true {
                Text(detail.resource.title).font(.system(size: 27, weight: .semibold))
                    .textSelection(.enabled).accessibilityAddTraits(.isHeader)
            }
            HStack(spacing: 7) {
                Image(systemName: "folder")
                Text(detail.resource.catalogProjectName).lineLimit(1)
                Text(verbatim: "·")
                if let selectedVersion {
                    Text(ConversationTimestampText.shortLabel(createdAt: selectedVersion.createdAt))
                    if selectedVersion.approvalStatus == "draft" { Text("草稿", bundle: .module) }
                    if selectedVersion.approvalStatus == "approved" {
                        Circle().fill(.green).frame(width: 6, height: 6)
                        Text("已批准", bundle: .module)
                    }
                }
            }
            .font(.system(size: 12)).foregroundStyle(.secondary)
        }
        .padding(.bottom, 8)
    }
    #endif

    @ViewBuilder private func documentNotices(_ detail: ClientResourceDetail) -> some View {
        if exportTask != nil {
            HStack {
                ProgressView(strings("正在准备文件…")).controlSize(.small)
                Button(strings("取消")) { exportTask?.cancel() }.buttonStyle(.corptieInline)
            }
        }
        if focus.referenceId != nil, focus.version == version { Text("正在查看会话引用的固定版本，不会自动跟随更新", bundle: .module).font(.caption).foregroundStyle(.secondary) }
        else if focus.referenceId != nil, focus.version != nil { Text("正在预览其他版本，原会话引用未改变", bundle: .module).font(.caption).foregroundStyle(.secondary) }
        if version > 0 && detail.resource.currentVersion > version { Text("有更新版本，可从版本菜单选择；当前阅读内容保持不变", bundle: .module).font(.caption).foregroundStyle(.secondary) }
    }

    @ViewBuilder private func documentContents(_ detail: ClientResourceDetail) -> some View {
        documentNotices(detail)
        if let selectedVersion, detail.resource.capabilities.contains("export"),
           detail.resource.capabilities.contains("read"), canPreviewFile(selectedVersion) {
            HStack {
                #if os(macOS)
                Text(verbatim: detail.resource.title).lineLimit(1).truncationMode(.middle)
                #else
                let image = ResourceImagePreview.matches(mimeType: selectedVersion.mimeType, title: detail.resource.title)
                Button(image ? strings("加载原图") : strings("系统预览"), systemImage: image ? "photo" : "eye") {
                    startExport(.preview)
                }.buttonStyle(.corptieAction).disabled(busy)
                #endif
                Text(ByteCountFormatter.string(fromByteCount: Int64(selectedVersion.byteLength), countStyle: .file))
                    .font(.caption).foregroundStyle(.secondary)
            }
        }
        if let previewImage, loadedVersion == version {
            Image(decorative: previewImage, scale: 1)
                .resizable().scaledToFit().frame(maxWidth: .infinity)
                .accessibilityLabel(detail.resource.title)
            if selectedVersion?.mimeType == "application/pdf" {
                Text("仅预览首页，可用系统 App 打开全文。", bundle: .module).font(.caption).foregroundStyle(.secondary)
            }
        } else if binary && loading {
            ProgressView(strings("正在加载图片…"))
        } else if binary && error == nil && !(detail.resource.capabilities.contains("export") &&
                    selectedVersion.map(canPreviewFile) == true) {
            if detail.resource.capabilities.contains("export") {
                Text("此版本无法直接预览，请在“更多”中选择“导出此版本”获取原文件。", bundle: .module).foregroundStyle(.secondary)
            } else { Text("此版本无法直接预览。").foregroundStyle(.secondary) }
        }
        if selectedVersion?.mimeType == "application/vnd.corptie.repository-reference" { Text("此资源引用仓库中的文件，不存储独立正文。", bundle: .module).foregroundStyle(.secondary) }
        if loadedVersion == version {
            if htmlMode == .preview, let chunk = chunks.first {
                ResourceHTMLPreview(html: chunk.text) { [readID] in
                    if self.readID == readID { htmlMode = .failed }
                }.id(readID).frame(minHeight: 420)
            } else {
                ForEach(chunks) { chunk in ResourceDocumentView(chunk: chunk) }
            }
        }
        if let error { Text(error).font(.caption).foregroundStyle(.red); Button(strings("重试")) { beginRead() }.buttonStyle(.corptieAction) }
        if loading && !binary { ProgressView().controlSize(.small) }
        if offset != nil && !loading && !binary && error == nil {
            if loadedPages >= 32 { Text("已达到预览上限，请在“更多”中选择“导出此版本”导出全文", bundle: .module).font(.caption) }
            else { Button(loading ? strings("读取中…") : strings("继续读取")) { beginRead() }.buttonStyle(.corptieAction).disabled(loading) }
        }
    }

    @ViewBuilder private func associationControls(_ detail: ClientResourceDetail) -> some View {
        if detail.resource.capabilities.contains("reference"), !detail.targets.isEmpty {
            CorptiePicker(strings("关联到会话（最近 100 个）"), selection: $targetSession) {
                Text("选择会话", bundle: .module).tag("")
                ForEach(detail.targets) { Text($0.title).lineLimit(1).truncationMode(.middle).tag($0.id) }
            }
            Button(strings("关联当前版本")) {
                guard let target = detail.targets.first(where: { $0.id == targetSession }),
                      let pinnedVersion = selectedVersion?.version else { return }
                Task {
                    let targetKey = target.logicalSessionId == nil ? "sessionId" : "logicalSessionId"
                    await command("reference", fields: [
                        targetKey: .string(target.logicalSessionId ?? target.id),
                        "version": .number(Double(pinnedVersion))
                    ])
                }
            }.buttonStyle(.corptieAction).disabled(busy || targetSession.isEmpty)
        }
    }

    @ViewBuilder private var reader: some View {
        #if os(macOS)
        if let desktopHeader {
            desktopReader(desktopHeader)
                .onChange(of: version) { _, value in if active { opened(value) } }
                .onExitCommand {
                    if inspectorPresented { inspectorPresented = false }
                    else { back() }
                }
        }
        else { standardReader }
        #else
        standardReader
        #endif
    }

    private var standardReader: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 14) {
                if let detail {
                    if isPhoneCatalog {
                        Text(detail.resource.title).font(.title2.bold()).textSelection(.enabled)
                    }
                    documentContents(detail)
                    DisclosureGroup(strings("来源与关联")) {
                        VStack(alignment: .leading, spacing: 10) {
                            if let id = detail.resource.sourceSessionId {
                                Button { openSession(id) } label: {
                                    if isPhoneCatalog {
                                        Label(detail.resource.sourceTitle.isEmpty ? strings("打开来源会话") : detail.resource.sourceTitle,
                                              systemImage: "bubble.left")
                                            .frame(maxWidth: .infinity, alignment: .leading)
                                    } else {
                                        Text("打开来源会话：\(detail.resource.sourceTitle)")
                                    }
                                }.buttonStyle(.corptieAction)
                            }
                            if detail.references.isEmpty { Text("没有显式引用；来源记录不代表已加入模型上下文", bundle: .module).font(.caption).foregroundStyle(.secondary) }
                            associationControls(detail)
                            ForEach(detail.references.filter { $0.revokedAt == nil }) { ref in
                                HStack {
                                    Text("v\(ref.version) · \(ref.policy)").font(.caption)
                                    if let id = ref.logicalSessionId ?? ref.sessionId { Button(strings("打开会话")) { openSession(id) }.buttonStyle(.corptieAction) }
                                    if detail.resource.capabilities.contains("reference") {
                                        Button(strings("移除引用"), role: .destructive) { removingReference = ref.id }.buttonStyle(.corptieAction).disabled(busy)
                                    }
                                }
                            }
                            if detail.referencesTruncated { Text("仅展示最近 100 条引用", bundle: .module).font(.caption).foregroundStyle(.secondary) }
                            if detail.versionsTruncated { Text("版本选择展示最近 100 版；会话固定引用仍可打开对应历史版本", bundle: .module).font(.caption).foregroundStyle(.secondary) }
                        }.padding(.top, 8)
                    }
                } else if let error { Text(error).foregroundStyle(.red); Button(strings("重试")) { Task { await loadDetail() } }.buttonStyle(.corptieAction) }
                else { ProgressView() }
            }.padding(20).frame(maxWidth: .infinity, alignment: .leading)
        }
        .safeAreaInset(edge: .top, spacing: 0) {
            if let detail {
                Group {
                    if isPhoneCatalog {
                        HStack {
                            versionInfo(detail)
                            Spacer(minLength: 6)
                            documentActions(detail)
                        }
                    } else {
                        let title = Text(detail.resource.title)
                            .font(desktopHeader == nil ? .headline : WorkbenchTypography.font(for: .conversationTitle))
                            .lineLimit(1).truncationMode(.middle)
                            .textSelection(.enabled).help(detail.resource.title)
                        ViewThatFits(in: .horizontal) {
                            HStack(spacing: 12) {
                                title.layoutPriority(1)
                                versionInfo(detail)
                                Spacer(minLength: 8)
                                desktopHeader?.titlebarStatus
                                documentActions(detail)
                            }
                            .padding(.trailing, desktopHeader?.titlebarTrailingInset ?? 0)
                            .frame(minHeight: desktopHeader?.titlebarHeight ?? 0)
                            VStack(alignment: .leading, spacing: 4) {
                                HStack {
                                    title
                                    if let status = desktopHeader?.titlebarStatus {
                                        Spacer(minLength: 8)
                                        status
                                    }
                                }
                                    .padding(.trailing, desktopHeader?.titlebarTrailingInset ?? 0)
                                    .frame(minHeight: desktopHeader?.titlebarHeight ?? 0)
                                ViewThatFits(in: .horizontal) {
                                    HStack {
                                        versionInfo(detail)
                                        Spacer(minLength: 12)
                                        documentActions(detail)
                                    }
                                    VStack(alignment: .leading, spacing: 6) {
                                        versionInfo(detail)
                                        documentActions(detail)
                                    }
                                }
                            }
                        }
                    }
                }
                .controlSize(.small)
                .padding(.leading, desktopHeader?.titlebarLeadingInset ?? 0)
                .padding(.horizontal, 16)
                .padding(.top, desktopHeader == nil ? 8 : 0)
                .padding(.bottom, desktopHeader == nil ? 8 : 4)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(.background)
                .overlay(alignment: .bottom) { Divider() }
            } else if let status = desktopHeader?.titlebarStatus {
                status.frame(maxWidth: .infinity, alignment: .trailing).padding(.trailing, 16)
            }
        }
    }

    var body: some View {
        reader
        .task(id: "\(active):\(metadataRefresh)") {
            guard active else { return }
            do { try await Task.sleep(for: .milliseconds(80)); try Task.checkCancellation(); await loadDetail(preserveVersion: detail != nil) } catch { }
        }
        .onReceive(NotificationCenter.default.publisher(for: .corptieResourceCatalogChanged)) { _ in if active { metadataRefresh &+= 1 } }
        .task(id: "\(version):\(active)") {
            readTask?.cancel(); readTask = nil
            guard active, version > 0 else { return }
            if loadedVersion == version && (!chunks.isEmpty || previewImage != nil) { return }
            chunks = []; previewImage = nil; loadedPages = 0; offset = 0; error = nil; binary = false; readID = UUID().uuidString
            htmlMode = nil
            loading = false; loadedVersion = version; readSelection = nil
            await loadNext()
        }
        .onChange(of: active) { _, active in if !active { cancelExport() } }
        .onChange(of: version) { _, _ in cancelExport() }
        .onChange(of: detail?.resource.revision) { _, _ in cancelExport() }
        .onDisappear { readTask?.cancel(); readTask = nil; cancelExport() }
        .confirmationDialog(strings("删除资源将影响现有引用，移除会话引用不会删除资源。是否继续？"), isPresented: $deleteConfirm, titleVisibility: .visible) {
            Button(strings("删除资源"), role: .destructive) { Task { await command("revoke", fields: ["confirmed": .bool(true)]) } }
        }
        .confirmationDialog(strings("只移除此会话引用，不删除资源原文？"), isPresented: Binding(get: { removingReference != nil }, set: { if !$0 { removingReference = nil } }), titleVisibility: .visible) {
            Button(strings("移除引用"), role: .destructive) {
                if let id = removingReference { Task { await command("unreference", fields: ["referenceId": .string(id), "confirmed": .bool(true)]) } }
                removingReference = nil
            }
        }
        .resourceFileExporter($exportFile, openAfterSaving: openAfterSaving) { error = $0 }
        .sheet(item: $previewDocument) { DocumentPreview(file: $0.file) }
        #if os(iOS)
        .sheet(item: $sharing) { ResourceShareSheet(document: $0) }
        #endif
        .sheet(item: $editor, onDismiss: { editingResource = nil; editingSelection = nil }) { mode in
            VStack(alignment: .leading, spacing: 14) {
                Text(mode == .metadata ? strings("编辑资源信息") : strings("发布新版本")).font(.headline)
                if mode == .metadata {
                    TextField(strings("标题"), text: $editedTitle)
                    TextField(strings("摘要"), text: $editedSummary, axis: .vertical).lineLimit(3...6)
                } else {
                    Text("不会改变已有固定版本引用", bundle: .module).font(.caption).foregroundStyle(.secondary)
                    Toggle(strings("批准新版本（默认保存为草稿）"), isOn: $approvePublication)
                    TextEditor(text: $editedContent).font(.system(.body, design: .monospaced)).frame(minHeight: 260)
                }
                if let error { Text(error).font(.caption).foregroundStyle(.red) }
                HStack { Button(strings("取消")) { editor = nil }.buttonStyle(.corptieInline); Spacer(); Button(strings("保存")) {
                    Task {
                        if mode == .metadata {
                            await command("metadata", fields: ["title": .string(editedTitle), "summary": .string(editedSummary)])
                        } else {
                            guard let pin = editingSelection, let version = pin.version,
                                  pin.id == editingResource?.id, pin.projectId == editingResource?.projectId else {
                                error = "资源归属已变化，编辑内容已保留。"
                                return
                            }
                            var fields: [String: ClientInspectorValue] = [
                                "content": .string(editedContent), "approved": .bool(approvePublication),
                                "version": .number(Double(version))
                            ]
                            if let id = pin.referenceId { fields["referenceId"] = .string(id) }
                            if let hash = pin.hash { fields["hash"] = .string(hash) }
                            await command("publish", fields: fields)
                        }
                        if error == nil { editor = nil }
                    }
                }.buttonStyle(.corptiePrimary).disabled(busy || (mode == .metadata && editedTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty) || (mode == .publish && editedContent.utf8.count > 128 * 1024)) }
            }.padding(24).frame(minWidth: 280, idealWidth: 460)
        }
    }
    private func loadDetail(preserveVersion: Bool = false) async {
        do {
            let requested = preserveVersion && version > 0 ? version : focus.version
            let selection: ClientResourceFocus
            if let requested, preserveVersion, requested != focus.version {
                selection = .init(id: focus.id, version: requested, hash: selectedVersion?.contentHash,
                                  projectId: focus.projectId)
            } else {
                selection = focus
            }
            let value = try await api().detail(focus.id, version: requested, referenceId: selection.referenceId)
            try Task.checkCancellation()
            let selected = try value.selection(for: selection)
            guard selected.version != loadedVersion || selectedVersion?.contentHash == selected.contentHash
            else { throw ClientConnectionError.invalidResponse }
            detail = value; error = nil
            version = selected.version
        } catch is CancellationError { } catch { fail(error) }
    }
    private func beginRead() {
        guard active, !loading, readTask == nil else { return }
        readTask = Task { await loadNext(); if !Task.isCancelled { readTask = nil } }
    }
    private func loadNext() async {
        guard active, !loading, let requested = offset, let detail, let selectedVersion, loadedPages < 32 else { return }
        let target = readSelection ?? detail.fileFocus(for: selectedVersion, original: focus)
        let expectedVersion = version, expectedRead = readID
        loading = true
        defer { if readID == expectedRead { loading = false } }
        do {
            if selectedVersion.isHTML, detail.resource.capabilities.contains("read"),
               (1...ClientResourceAPI.previewByteLimit).contains(selectedVersion.byteLength) {
                let page = try await api().readHTML(target.id, version: selectedVersion,
                                                    referenceId: target.referenceId, readId: expectedRead)
                try Task.checkCancellation()
                let source = try await ResourceDocumentChunk.prepare(id: 0, text: page.text, mimeType: "text/plain", title: "")
                guard !Task.isCancelled, active, version == expectedVersion, readID == expectedRead else { return }
                readSelection = .init(id: target.id, version: expectedVersion, hash: page.hash,
                                      projectId: target.projectId, referenceId: page.referenceId)
                chunks = [source]
                htmlMode = .preview
                offset = nil
                error = nil
                return
            }
            #if os(macOS)
            if desktopHeader != nil, detail.resource.capabilities.contains("read"),
               selectedVersion.mimeType == "application/pdf", selectedVersion.byteLength <= 16 * 1024 * 1024,
               let previewImageFile {
                binary = true
                let url = try await previewImageFile(target)
                try Task.checkCancellation()
                let cover = await ResourceImagePreview.pdfCover(url, limit: 2048)
                try Task.checkCancellation()
                guard active, version == expectedVersion, readID == expectedRead else { return }
                previewImage = cover
                offset = nil
                error = nil
                return
            }
            #endif
            if DocumentFileType.usesSystemPreview(selectedVersion.mimeType) {
                binary = true
                offset = nil
                return
            }
            if detail.resource.capabilities.contains("read"),
               ResourceImagePreview.matches(mimeType: selectedVersion.mimeType, title: detail.resource.title) {
                let resource = detail.resource
                binary = true
                let image: CGImage?
                if let previewImageFile {
                    let url = try await previewImageFile(target)
                    try Task.checkCancellation()
                    image = await ResourceImagePreview.load(.file(url), hash: selectedVersion.contentHash)
                } else if selectedVersion.byteLength > 2 * 1024 * 1024 {
                    // Large images require a separate, explicit transfer.
                    offset = nil
                    return
                } else {
                    let data = try await api().readImage(resource.id, version: selectedVersion, referenceId: target.referenceId, readId: expectedRead)
                    image = await ResourceImagePreview.load(.bytes(data))
                }
                try Task.checkCancellation()
                guard active, version == expectedVersion, readID == expectedRead else { return }
                guard let image else {
                    error = "无法解码此图片，可使用系统 App 打开原文件。"
                    return
                }
                previewImage = image
                offset = nil
                error = nil
                return
            }
            guard target.id == focus.id, target.version == expectedVersion else { throw ClientConnectionError.invalidResponse }
            let page = try await api().read(focus.id, version: expectedVersion, hash: target.hash,
                                            referenceId: target.referenceId, offset: requested, readId: expectedRead)
            try Task.checkCancellation()
            guard active, version == expectedVersion, readID == expectedRead else { return }
            guard page.artifactId == focus.id, page.version == expectedVersion,
                  page.range.offset == requested, page.range.nextOffset == nil || page.range.nextOffset! > requested else { throw ClientConnectionError.invalidResponse }
            let isBinary = page.encoding == "base64"
            if !isBinary, let content = page.content {
                let source = (chunks.first?.text ?? "") + content
                guard source.utf8.count <= 2 * 1024 * 1024 else { throw ClientConnectionError.invalidResponse }
                let prepared = try await ResourceDocumentChunk.prepare(id: 0, text: source,
                    mimeType: page.mimeType, title: detail.resource.title, previous: chunks.first)
                try Task.checkCancellation()
                guard active, version == expectedVersion, readID == expectedRead else { return }
                chunks = [prepared]
            }
            readSelection = .init(id: page.artifactId, version: page.version, hash: target.hash ?? page.contentHash,
                                  projectId: target.projectId, referenceId: target.referenceId ?? page.referenceId)
            binary = isBinary; loadedPages += 1
            offset = page.range.nextOffset; error = nil
        } catch is CancellationError { }
        catch { if active, version == expectedVersion, readID == expectedRead { fail(error) } }
    }
    private func command(_ action: String, fields: [String: ClientInspectorValue], onSuccess: (() -> Void)? = nil) async {
        guard !busy else { return }
        guard let detail else { error = "资源已失效，编辑内容已保留。"; return }
        busy = true; error = nil; defer { busy = false }
        do {
            let resource = ["metadata", "publish"].contains(action) ? editingResource ?? detail.resource : detail.resource
            try await api().command(resource, action: action, fields: fields); try Task.checkCancellation()
            onSuccess?()
            changed(); NotificationCenter.default.post(name: .corptieResourceCatalogChanged, object: nil)
            if action == "revoke" { removed() }
            else { await loadDetail(preserveVersion: action == "keep" || action == "unkeep") }
        } catch is CancellationError { } catch { fail(error) }
    }
    private func openSelectedFile() async {
        guard !busy, active, let openFile, let selectedVersion,
              let detail, detail.resource.capabilities.contains("read") else { return }
        let requested = detail.fileFocus(for: selectedVersion, original: focus)
        busy = true
        defer { busy = false }
        do { try await openFile(requested) }
        catch { fail(error); self.error = "无法使用系统 App 打开：\(error.localizedDescription)" }
    }
    private func revealSelectedFile() async {
        guard !busy, active, let revealFile, let selectedVersion,
              let detail, detail.resource.capabilities.contains("read") else { return }
        let requested = detail.fileFocus(for: selectedVersion, original: focus)
        busy = true
        defer { busy = false }
        do { try await revealFile(requested) }
        catch { fail(error); self.error = "无法打开所在文件夹：\(error.localizedDescription)" }
    }
    private func canPreviewFile(_ pin: ClientResourceDetail.Version) -> Bool {
        if DocumentFileType.usesSystemPreview(pin.mimeType) { return true }
        return previewImageFile == nil && pin.byteLength > 2 * 1024 * 1024 &&
            pin.byteLength <= 16 * 1024 * 1024 && DocumentFileType.canOpen(pin.mimeType) &&
            DocumentFileType.normalized(pin.mimeType).hasPrefix("image/")
    }

    private func cancelExport() {
        exportTask?.cancel()
        exportFile = nil
        previewDocument = nil
        #if os(iOS)
        sharing = nil
        #endif
    }

    private enum ExportIntent { case save, open, preview, share }
    private func startExport(_ intent: ExportIntent = .save) {
        guard active, !busy, let resource = detail?.resource, resource.capabilities.contains("export"),
              let selectedVersion else { return }
        let reference = detail?.fileFocus(for: selectedVersion, original: focus).referenceId
        busy = true
        error = nil
        exportTask = Task {
            defer { busy = false; exportTask = nil }
            do {
                let exported = try await api().export(resource, selected: selectedVersion, referenceId: reference)
                try Task.checkCancellation()
                guard active, version == selectedVersion.version, detail?.resource.id == resource.id,
                      detail?.resource.revision == resource.revision else { return }
                #if os(iOS)
                if intent == .share { sharing = ResourceExportDocument(file: exported); return }
                #endif
                if intent == .preview {
                    previewDocument = ResourceExportDocument(file: exported)
                    return
                }
                openAfterSaving = intent == .open
                exportFile = exported
            } catch {
                if !Task.isCancelled { fail(error) }
            }
        }
    }
    private func fail(_ error: Error) {
        var status = (error as? ClientServiceFailure)?.statusCode
        let connection = error as? ClientConnectionError
        if case let .httpStatus(code)? = connection { status = code }
        if [401, 403, 404, 410].contains(status ?? 0) || connection == .invalidResponse || connection == .invalidCredential ||
            (error as? URLError)?.code == .cannotDecodeContentData {
            readTask?.cancel(); readTask = nil; loading = false
            cancelExport()
            detail = nil; previewImage = nil; chunks = []; offset = nil; version = 0; loadedVersion = 0
            readID = UUID().uuidString; readSelection = nil
        }
        self.error = ResourceBrowserStore.message(error)
    }
}

enum ResourceImagePreview {
    static func matches(mimeType: String, title: String) -> Bool {
        let type = UTType(mimeType: mimeType)
        if type?.conforms(to: .image) == true { return true }
        guard mimeType.isEmpty || mimeType == "application/octet-stream" else { return false }
        return UTType(filenameExtension: (title as NSString).pathExtension)?.conforms(to: .image) == true
    }

    enum Source: Sendable { case file(URL), bytes(Data) }

    static func load(_ input: Source, hash: String? = nil, limit: Int = 4096) async -> CGImage? {
        await Task.detached(priority: .utility) { () -> CGImage? in
            let options = [kCGImageSourceShouldCache: false] as CFDictionary
            let source: CGImageSource?
            switch input {
            case .file(let url):
                if let hash {
                    do {
                        let data = try Data(contentsOf: url, options: .mappedIfSafe)
                        try ClientAttachmentIntegrity.verify(data, hash: hash)
                        source = CGImageSourceCreateWithData(data as CFData, options)
                    } catch { return nil }
                } else {
                    source = CGImageSourceCreateWithURL(url as CFURL, options)
                }
            case .bytes(let data): source = CGImageSourceCreateWithData(data as CFData, options)
            }
            guard let source else { return nil as CGImage? }
            return CGImageSourceCreateThumbnailAtIndex(source, 0, [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceThumbnailMaxPixelSize: limit
            ] as CFDictionary)
        }.value
    }
}

#if os(iOS)
private struct ResourceShareSheet: UIViewControllerRepresentable {
    let document: ResourceExportDocument
    func makeUIViewController(context: Context) -> UIActivityViewController {
        UIActivityViewController(activityItems: [document.file.url], applicationActivities: nil)
    }
    func updateUIViewController(_ controller: UIActivityViewController, context: Context) {}
}
#endif

private struct ResourceExportDocument: Transferable, Identifiable {
    let file: ClientResourceExport
    var id: URL { file.url }
    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(exportedContentType: .data) { item in SentTransferredFile(item.file.url) }
    }
}

extension View {
    public func resourceFileExporter(_ file: Binding<ClientResourceExport?>, openAfterSaving: Bool = false,
                                     failed: @escaping (String) -> Void) -> some View {
        // SwiftUI dismisses the dialog before reporting the destination. Retain
        // the verified source until the completion or cancellation callback.
        let current = file.wrappedValue
        return fileExporter(isPresented: Binding(get: { file.wrappedValue != nil }, set: { _ in }),
                     item: current.map(ResourceExportDocument.init), defaultFilename: current?.fileName,
                     onCompletion: { result in
            guard let current, file.wrappedValue === current else { return }
            file.wrappedValue = nil
            guard case let .success(url) = result else {
                failed(String(localized: "文件导出未完成，请重试", bundle: .module))
                return
            }
            #if os(macOS)
            guard openAfterSaving else { return }
            guard DocumentFileType.canOpen(current.mimeType, fileName: current.fileName), url.isFileURL,
                  DocumentFileType.canOpen(current.mimeType, fileName: url.lastPathComponent),
                  let attrs = try? url.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey]),
                  attrs.isRegularFile == true, attrs.isSymbolicLink != true,
                  NSWorkspace.shared.open(url) else {
                failed(String(localized: "副本已保存，未能使用系统 App 打开。", bundle: .module))
                return
            }
            #endif
        }, onCancellation: {
            if file.wrappedValue === current { file.wrappedValue = nil }
        })
    }
}

private struct ResourceCreateForm: View {
    @Environment(\.conversationStrings) private var strings
    let projects: [(id: String, name: String)]
    let initialProject: String
    let devices: [ResourceDevice]
    let saved: (ClientResourceSummary) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var project = ""
    @State private var title = ""
    @State private var summary = ""
    @State private var content = ""
    @State private var requestID = UUID().uuidString
    @State private var busy = false
    @State private var error: String?
    @State private var fileImporter = false
    @State private var importedBytes: Data?
    @State private var importedName = ""
    @State private var importedType = "text/markdown"
    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("创建 Artifact", bundle: .module).font(.headline)
            CorptiePicker(strings("所属项目"), selection: $project) {
                Text("所属项目", bundle: .module).tag("")
                ForEach(projects, id: \.id) { Text($0.name).tag($0.id) }
            }.disabled(busy)
            TextField(strings("标题"), text: $title)
            TextField(strings("摘要"), text: $summary)
            if let importedBytes {
                Text("\(importedName) · \(importedBytes.count) bytes").textSelection(.enabled)
                Button(strings("改为手动输入")) { self.importedBytes = nil; importedType = "text/markdown" }
                    .buttonStyle(.corptieAction)
            } else { TextEditor(text: $content).font(.system(.body, design: .monospaced)).frame(minHeight: 240) }
            Button(strings("从文件导入…")) { fileImporter = true }.buttonStyle(.corptieAction).disabled(busy)
            Text("保存为草稿，上限 128 KiB。导入会复制内容，原文件不变；普通文件引用不需要导入。", bundle: .module).font(.caption).foregroundStyle(.secondary)
            if let error { Text(error).font(.caption).foregroundStyle(.red) }
            HStack { Button(strings("取消")) { dismiss() }.buttonStyle(.corptieInline); Spacer(); Button(busy ? strings("保存中…") : strings("保存")) { Task { await save() } }.buttonStyle(.corptieAction)
                    .disabled(busy || devices.device(for: project) == nil || title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || content.utf8.count > 128 * 1024) }
        }.padding(24).frame(minWidth: 280, idealWidth: 520)
        .fileImporter(isPresented: $fileImporter, allowedContentTypes: [.data]) { result in
            if case .success(let url) = result { Task { await importFile(url) } }
            else if case .failure = result { error = "文件选择未完成" }
        }
        .onAppear { project = projects.contains(where: { $0.id == initialProject }) ? initialProject : (devices.count == 1 ? projects.first?.id ?? "" : "") }
    }
    private func save() async {
        guard !busy else { return }; busy = true; error = nil; defer { busy = false }
        do {
            guard let device = devices.device(for: project), let raw = device.raw(project) else { throw ClientConnectionError.invalidCredential }
            let value = try await device.api().create(projectId: raw, title: title, summary: summary, content: content, requestId: requestID, importedBytes: importedBytes, mimeType: importedType)
            try Task.checkCancellation(); saved(device.display(value.resource)); dismiss()
            NotificationCenter.default.post(name: .corptieResourceCatalogChanged, object: nil)
        } catch is CancellationError { } catch { self.error = ResourceBrowserStore.message(error) }
    }
    private func importFile(_ url: URL) async {
        guard !busy else { return }; busy = true; error = nil; defer { busy = false }
        do {
            let bytes = try await Task.detached(priority: .userInitiated) {
                let access = url.startAccessingSecurityScopedResource()
                defer { if access { url.stopAccessingSecurityScopedResource() } }
                guard try url.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile == true else { throw ClientConnectionError.invalidResponse }
                let handle = try FileHandle(forReadingFrom: url); defer { try? handle.close() }
                var data = Data()
                while let chunk = try handle.read(upToCount: 16384), !chunk.isEmpty {
                    data.append(chunk)
                    if data.count > 131072 { throw ClientServiceFailure(statusCode: 413, code: "RESOURCE_IMPORT_LIMIT") }
                }
                return data
            }.value
            try Task.checkCancellation()
            importedBytes = bytes; importedName = url.lastPathComponent
            importedType = UTType(filenameExtension: url.pathExtension)?.preferredMIMEType ?? "application/octet-stream"
            if title.isEmpty { title = importedName }
        } catch is CancellationError { } catch { self.error = ResourceBrowserStore.message(error) }
    }
}
