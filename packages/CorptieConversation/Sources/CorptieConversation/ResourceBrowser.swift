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
    private(set) var phoneDays: [ResourceCatalogDay] = []
    var cursor: String?
    var loading = false
    var error: String?
    var invalidItems = 0
    var canCreate = false
    var canFilterRetention = false
    private var generation = UUID()
    func load(api: ClientResourceAPI, query: String, project: String, status: String, sort: String, more: Bool = false) async {
        if more && (loading || cursor == nil || items.count >= 1000) { return }
        let token = more ? generation : UUID()
        if !more { generation = token }
        loading = true; error = nil
        defer { if generation == token { loading = false } }
        do {
            let page = try await api.list(query: query, projectId: project.isEmpty ? nil : project, status: status, sort: sort, cursor: more ? cursor : nil)
            try Task.checkCancellation()
            guard generation == token else { return }
            if more {
                var ids = Set(items.map(\.id))
                items += page.items.filter { ids.insert($0.id).inserted }
                invalidItems += page.invalidItemCount
            } else { items = page.items; invalidItems = page.invalidItemCount }
            if isPhoneCatalog { phoneDays = ResourceCatalogDay.grouped(items, sort: sort) }
            cursor = page.nextCursor
            canCreate = page.capabilities.contains("create")
            canFilterRetention = page.capabilities.contains("artifactRetention")
        } catch is CancellationError { }
        catch {
            if generation == token {
                if let failure = error as? ClientServiceFailure, [401, 403].contains(failure.statusCode) { items = []; phoneDays = []; cursor = nil; canCreate = false }
                self.error = Self.message(error)
            }
        }
    }
    func reset() { generation = UUID(); items = []; phoneDays = []; cursor = nil; loading = false; error = nil; invalidItems = 0; canCreate = false; canFilterRetention = false }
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
    public init(sidebarBackground: Color, readingBackground: Color, contentTopInset: CGFloat = 0,
                titlebarHeight: CGFloat = 0, titlebarTrailingInset: CGFloat = 0, titlebarLeadingInset: CGFloat = 0,
                titlebarStatus: AnyView? = nil) {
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
    let projects: [(id: String, name: String)]
    let currentProjectId: String?
    let api: @MainActor () async throws -> ClientResourceAPI
    let openSession: (String) -> Void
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
    @State private var catalogProjects: [ClientResourceAPI.Project] = []
    @State private var projectsCursor: String?
    @State private var projectsLoading = false
    @State private var projectsError: String?
    private var availableProjects: [(id: String, name: String)] {
        var ids = Set<String>()
        return (projects + catalogProjects.map { ($0.id, $0.displayName) }).filter { ids.insert($0.id).inserted }
    }
    public init(focus: Binding<ClientResourceFocus?>, active: Bool, connected: Bool = true,
                projects: [(id: String, name: String)], currentProjectId: String? = nil,
                api: @escaping @MainActor () async throws -> ClientResourceAPI, openSession: @escaping (String) -> Void,
                revealFile: (@MainActor (ClientResourceFocus) async throws -> Void)? = nil,
                openFile: (@MainActor (ClientResourceFocus) async throws -> Void)? = nil,
                previewImageFile: (@MainActor (ClientResourceFocus) async throws -> URL)? = nil,
                columnLayout: ResourceBrowserColumnLayout? = nil,
                desktopColumns: (@MainActor (AnyView, AnyView, Binding<String>, AnyView?, AnyView) -> AnyView)? = nil) {
        self.desktopColumns = desktopColumns
        _focus = focus; self.active = active; self.connected = connected; self.projects = projects
        self.currentProjectId = currentProjectId; self.api = api; self.openSession = openSession
        self.revealFile = revealFile
        self.previewImageFile = previewImageFile
        self.openFile = openFile
        self.columnLayout = columnLayout
        _project = State(initialValue: focus.wrappedValue?.projectId ?? "")
    }
    private var requestKey: String { "\(active):\(connected):\(query):\(project):\(status):\(sort):\(refreshID)" }
    public var body: some View {
        GeometryReader { geometry in
            if let desktopColumns {
                desktopColumns(AnyView(catalogColumn()), AnyView(readingColumn(desktopHeader: columnLayout)),
                               $query, store.canCreate ? AnyView(createButton.buttonStyle(.corptieInline)) : nil,
                               AnyView(refreshButton.buttonStyle(.corptieInline).frame(width: 28, height: 28)))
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
        .task(id: active && connected) { if active && connected && catalogProjects.isEmpty { await loadProjects() } }
        .onChange(of: connected) { _, value in if !value { store.reset(); focus = nil; catalogProjects = []; projectsCursor = nil } }
        .onChange(of: focus) { _, value in if let projectId = value?.projectId { project = projectId; query = ""; status = "all" } }
        .onReceive(NotificationCenter.default.publisher(for: .corptieResourceCatalogChanged)) { _ in if active { refreshID &+= 1 } }
        .sheet(isPresented: $showCreate) {
            ResourceCreateForm(projects: availableProjects, initialProject: project, api: api) { resource in
                focus = .init(id: resource.id); refreshID &+= 1
            }
        }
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
        if projectsCursor != nil {
            if catalogProjects.count >= 1000 { Text("项目较多，可从工作台选中当前项目后筛选", bundle: .module).font(.caption).foregroundStyle(.secondary) }
            else { catalogAction("加载更多项目") { Task { await loadProjects(more: true) } }.font(.caption).disabled(projectsLoading) }
        }
        if let projectsError {
            Text(projectsError).font(.caption).foregroundStyle(.secondary)
            catalogAction("重试项目列表") { Task { await loadProjects() } }
        }
    }

    @ViewBuilder private var catalogMessages: some View {
        if !connected { Text("请连接主机以查看资源", bundle: .module).foregroundStyle(.secondary) }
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
                HStack {
                    Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
                    TextField(strings("搜索标题、摘要、标签"), text: $query)
                        .submitLabel(.search)
                        .accessibilityIdentifier("resources.catalog.search")
                    if !query.isEmpty {
                        Button { query = "" } label: { Image(systemName: "xmark.circle.fill") }
                            .buttonStyle(.corptieInline).accessibilityLabel(Text("清除搜索", bundle: .module))
                    }
                }
                .padding(.horizontal, 12).frame(minHeight: 44)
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
            ForEach(store.phoneDays) { group in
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
        if let focus, !focus.id.isEmpty, connected {
            ResourceDetail(focus: focus, active: active, desktopHeader: desktopHeader, api: api, openSession: openSession,
                           revealFile: revealFile, openFile: openFile, previewImageFile: previewImageFile,
                           changed: { refreshID &+= 1 }, removed: { self.focus = nil; refreshID &+= 1 }).id(focus)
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
        do { await store.load(api: try await api(), query: query, project: project, status: status, sort: sort, more: more) }
        catch { store.error = ResourceBrowserStore.message(error) }
    }
    private func loadProjects(more: Bool = false) async {
        guard !projectsLoading, !more || catalogProjects.count < 1000 else { return }; projectsLoading = true; defer { projectsLoading = false }
        do {
            let page = try await api().projects(cursor: more ? projectsCursor : nil); try Task.checkCancellation()
            guard connected else { return }
            if more { var ids = Set(catalogProjects.map(\.id)); catalogProjects += page.items.filter { ids.insert($0.id).inserted } }
            else { catalogProjects = page.items }
            projectsCursor = page.nextCursor; projectsError = nil
        } catch is CancellationError { } catch { projectsError = "项目列表未完整载入，可重试" }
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
    let changed: () -> Void
    let removed: () -> Void
    @State private var detail: ClientResourceDetail?
    @State private var version = 0
    @State private var loadedVersion = 0
    @State private var chunks: [ResourceDocumentChunk] = []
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
    @State private var exportPresented = false
    @State private var exportBytes = Data()
    @State private var exportType = UTType.data
    @State private var exportName = "Artifact"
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
        HStack(spacing: 8) {
            if openFile != nil {
                Button(strings("打开"), systemImage: "arrow.up.forward.app") { Task { await openSelectedFile() } }
                    .buttonStyle(.corptieAction)
                    .help(Text("使用系统 App 打开", bundle: .module))
                    .disabled(selectedVersion == nil || !detail.resource.capabilities.contains("read"))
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
            Menu {
                Button(offset == nil ? strings("复制正文") : strings("复制已载入正文"), systemImage: "doc.on.doc") {
                    copyResourceText(chunks.map(\.text).joined())
                }.disabled(binary || chunks.isEmpty)
                if detail.resource.capabilities.contains("export") {
                    Button(strings("导出此版本…"), systemImage: "square.and.arrow.up") { Task { await exportVersion() } }
                        .disabled((selectedVersion?.byteLength ?? 0) > 16 * 1024 * 1024)
                        .help(Text("导出当前所选版本，直接导出上限 16 MiB", bundle: .module))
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
                    Button {
                        Task {
                            var fields: [String: ClientInspectorValue] = ["version": .number(Double(pin.version))]
                            if let hash = pin.contentHash { fields["hash"] = .string(hash) }
                            await command(pin.isKept == true ? "unkeep" : "keep", fields: fields)
                        }
                    } label: {
                        if pin.isKept == true { Label { Text("取消保留此版本", bundle: .module) } icon: { Image(systemName: "bookmark.slash") } }
                        else { Label { Text("保留此版本", bundle: .module) } icon: { Image(systemName: "bookmark") } }
                    }
                }
                if revealFile != nil {
                    Button(strings("打开所在文件夹"), systemImage: "folder") { Task { await revealSelectedFile() } }
                        .disabled(selectedVersion == nil || !detail.resource.capabilities.contains("read"))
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
            CorptiePicker(strings("版本"), selection: $version) {
                ForEach(detail.versions) { value in
                    Text("v\(value.version)\(value.approvalStatus == "draft" ? " · 草稿" : "")").tag(value.version)
                }
            }.labelsHidden().fixedSize()
        }
    }

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 14) {
                if let detail {
                    if isPhoneCatalog {
                        Text(detail.resource.title).font(.title2.bold()).textSelection(.enabled)
                    }
                    if focus.version == version { Text("正在查看会话引用的固定版本，不会自动跟随更新", bundle: .module).font(.caption).foregroundStyle(.secondary) }
                    else if focus.version != nil { Text("正在预览其他版本，原会话引用未改变", bundle: .module).font(.caption).foregroundStyle(.secondary) }
                    if version > 0 && detail.resource.currentVersion > version { Text("有更新版本，可从版本菜单选择；当前阅读内容保持不变", bundle: .module).font(.caption).foregroundStyle(.secondary) }
                    if let previewImage, loadedVersion == version {
                        Image(decorative: previewImage, scale: 1)
                            .resizable().scaledToFit().frame(maxWidth: .infinity)
                            .accessibilityLabel(detail.resource.title)
                    } else if binary && loading {
                        ProgressView(strings("正在加载图片…"))
                    } else if binary && error == nil { Text("此版本无法直接预览，请在“更多”中选择“导出此版本”获取原文件。", bundle: .module).foregroundStyle(.secondary) }
                    if selectedVersion?.mimeType == "application/vnd.corptie.repository-reference" { Text("此资源引用仓库中的文件，不存储独立正文。", bundle: .module).foregroundStyle(.secondary) }
                    ForEach(chunks) { chunk in ResourceDocumentView(chunk: chunk) }
                    if let error { Text(error).font(.caption).foregroundStyle(.red); Button(strings("重试")) { beginRead() }.buttonStyle(.corptieAction) }
                    if offset != nil && !binary && error == nil {
                        if loadedPages >= 32 { Text("已达到预览上限，请在“更多”中选择“导出此版本”导出全文", bundle: .module).font(.caption) }
                        else { Button(loading ? strings("读取中…") : strings("继续读取")) { beginRead() }.buttonStyle(.corptieAction).disabled(loading) }
                    }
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
                            if detail.resource.capabilities.contains("reference"), !detail.targets.isEmpty {
                                CorptiePicker(strings("关联到会话（最近 100 个）"), selection: $targetSession) {
                                    Text("选择会话", bundle: .module).tag("")
                                    ForEach(detail.targets) { Text($0.title).tag($0.id) }
                                }
                                Button(strings("关联当前版本")) {
                                    guard let target = detail.targets.first(where: { $0.id == targetSession }) else { return }
                                    Task {
                                        let targetKey = target.logicalSessionId == nil ? "sessionId" : "logicalSessionId"
                                        await command("reference", fields: [
                                            targetKey: .string(target.logicalSessionId ?? target.id),
                                            "version": .number(Double(version))
                                        ])
                                    }
                                }.buttonStyle(.corptieAction).disabled(busy || targetSession.isEmpty)
                            }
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
            loading = false; loadedVersion = version; readSelection = nil
            await loadNext()
        }
        .onDisappear { readTask?.cancel(); readTask = nil }
        .confirmationDialog(strings("删除资源将影响现有引用，移除会话引用不会删除资源。是否继续？"), isPresented: $deleteConfirm, titleVisibility: .visible) {
            Button(strings("删除资源"), role: .destructive) { Task { await command("revoke", fields: ["confirmed": .bool(true)]) } }
        }
        .confirmationDialog(strings("只移除此会话引用，不删除资源原文？"), isPresented: Binding(get: { removingReference != nil }, set: { if !$0 { removingReference = nil } }), titleVisibility: .visible) {
            Button(strings("移除引用"), role: .destructive) {
                if let id = removingReference { Task { await command("unreference", fields: ["referenceId": .string(id), "confirmed": .bool(true)]) } }
                removingReference = nil
            }
        }
        .fileExporter(isPresented: $exportPresented, document: ResourceExportDocument(data: exportBytes), contentType: exportType, defaultFilename: exportName) { result in
            exportBytes = Data()
            if case .failure = result { error = "文件导出未完成，请重试" }
        }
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
        guard active, !loading, let requested = offset, let selectedVersion, loadedPages < 32 else { return }
        let expectedVersion = version, expectedRead = readID
        loading = true
        defer { if readID == expectedRead { loading = false } }
        do {
            if let detail, detail.resource.capabilities.contains("read"),
               ResourceImagePreview.matches(mimeType: selectedVersion.mimeType, title: detail.resource.title) {
                let resource = detail.resource
                binary = true
                let target = detail.fileFocus(for: selectedVersion, original: focus)
                let image: CGImage?
                if let previewImageFile, target.referenceId != nil {
                    let url = try await previewImageFile(target)
                    try Task.checkCancellation()
                    image = await ResourceImagePreview.load(.file(url), hash: selectedVersion.contentHash)
                } else if selectedVersion.byteLength > 2 * 1024 * 1024 {
                    guard selectedVersion.byteLength <= 16 * 1024 * 1024, resource.capabilities.contains("export") else {
                        error = "此图片超过当前连接的预览大小上限。"
                        return
                    }
                    let original = try await api().export(resource, version: expectedVersion, hash: selectedVersion.contentHash, referenceId: target.referenceId)
                    try Task.checkCancellation()
                    guard original.bytes.count == selectedVersion.byteLength else { throw ClientConnectionError.invalidResponse }
                    image = await ResourceImagePreview.load(.bytes(original.bytes))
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
            guard let pin = readSelection ?? detail?.fileFocus(for: selectedVersion, original: focus),
                  pin.id == focus.id, pin.version == expectedVersion else { throw ClientConnectionError.invalidResponse }
            let page = try await api().read(focus.id, version: expectedVersion, hash: pin.hash,
                                            referenceId: pin.referenceId, offset: requested, readId: expectedRead)
            try Task.checkCancellation()
            guard active, version == expectedVersion, readID == expectedRead else { return }
            guard page.artifactId == focus.id, page.version == expectedVersion,
                  page.range.offset == requested, page.range.nextOffset == nil || page.range.nextOffset! > requested else { throw ClientConnectionError.invalidResponse }
            let isBinary = page.encoding == "base64"
            if !isBinary, let content = page.content {
                let source = (chunks.first?.text ?? "") + content
                guard source.utf8.count <= 2 * 1024 * 1024 else { throw ClientConnectionError.invalidResponse }
                let prepared = try await ResourceDocumentChunk.prepare(id: 0, text: source,
                    mimeType: page.mimeType, title: detail?.resource.title ?? "", previous: chunks.first)
                try Task.checkCancellation()
                guard active, version == expectedVersion, readID == expectedRead else { return }
                chunks = [prepared]
            }
            readSelection = .init(id: page.artifactId, version: page.version, hash: pin.hash ?? page.contentHash,
                                  projectId: pin.projectId, referenceId: pin.referenceId ?? page.referenceId)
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
    private func exportVersion() async {
        guard !busy, let resource = detail?.resource, let selectedVersion else { return }
        busy = true; defer { busy = false }
        do {
            let exported = try await api().export(resource, version: selectedVersion.version, hash: selectedVersion.contentHash,
                                                  referenceId: detail?.fileFocus(for: selectedVersion, original: focus).referenceId)
            try Task.checkCancellation()
            guard version == selectedVersion.version, detail?.resource.id == resource.id,
                  exported.bytes.count == selectedVersion.byteLength else { throw ClientConnectionError.invalidResponse }
            exportBytes = exported.bytes; exportType = UTType(mimeType: exported.mimeType) ?? .data; exportName = exported.fileName
            exportPresented = true
        } catch is CancellationError { } catch { fail(error) }
    }
    private func fail(_ error: Error) {
        var status = (error as? ClientServiceFailure)?.statusCode
        let connection = error as? ClientConnectionError
        if case let .httpStatus(code)? = connection { status = code }
        if [401, 403, 404, 410].contains(status ?? 0) || connection == .invalidResponse || connection == .invalidCredential ||
            (error as? URLError)?.code == .cannotDecodeContentData {
            readTask?.cancel(); readTask = nil; loading = false; exportPresented = false
            detail = nil; previewImage = nil; chunks = []; offset = nil; version = 0; loadedVersion = 0
            readID = UUID().uuidString; readSelection = nil; exportBytes = Data()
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

    static func load(_ input: Source, hash: String? = nil) async -> CGImage? {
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
                kCGImageSourceThumbnailMaxPixelSize: 4096
            ] as CFDictionary)
        }.value
    }
}

private struct ResourceExportDocument: FileDocument {
    static let readableContentTypes: [UTType] = [.data]
    let data: Data
    init(data: Data) { self.data = data }
    init(configuration: ReadConfiguration) throws { data = configuration.file.regularFileContents ?? Data() }
    func fileWrapper(configuration: WriteConfiguration) throws -> FileWrapper { FileWrapper(regularFileWithContents: data) }
}

private struct ResourceCreateForm: View {
    @Environment(\.conversationStrings) private var strings
    let projects: [(id: String, name: String)]
    let initialProject: String
    let api: @MainActor () async throws -> ClientResourceAPI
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
            CorptiePicker(strings("所属项目"), selection: $project) { ForEach(projects, id: \.id) { Text($0.name).tag($0.id) } }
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
                    .disabled(busy || project.isEmpty || title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || content.utf8.count > 128 * 1024) }
        }.padding(24).frame(minWidth: 280, idealWidth: 520)
        .fileImporter(isPresented: $fileImporter, allowedContentTypes: [.data]) { result in
            if case .success(let url) = result { Task { await importFile(url) } }
            else if case .failure = result { error = "文件选择未完成" }
        }
        .onAppear { project = projects.contains(where: { $0.id == initialProject }) ? initialProject : projects.first?.id ?? "" }
    }
    private func save() async {
        guard !busy else { return }; busy = true; error = nil; defer { busy = false }
        do {
            let value = try await api().create(projectId: project, title: title, summary: summary, content: content, requestId: requestID, importedBytes: importedBytes, mimeType: importedType)
            try Task.checkCancellation(); saved(value.resource); dismiss()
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
