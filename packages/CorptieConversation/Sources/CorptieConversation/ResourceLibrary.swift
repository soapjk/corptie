#if os(macOS)
import CorptieClientCore
import SwiftUI
import UniformTypeIdentifiers

@MainActor @Observable
final class ResourceLibraryState {
    private static let historyKey = "resources.recentIDs.v1"
    private static let gridKey = "resources.grid"
    @ObservationIgnored private var preferences: UserDefaults?
    private(set) var recentIDs: [String] = []
    var grid = false {
        didSet { preferences?.set(grid, forKey: Self.gridKey) }
    }
    var showRecent = true
    var showProjects = true
    var returnID: String?
    var readingVersion: Int?

    // The catalog describes the latest or matched version. A session link
    // and the reader's version picker can both point to a different one.
    func versionOverride(for item: ClientResourceSummary, focus: ClientResourceFocus) -> Int? {
        guard item.id == focus.id, let version = readingVersion ?? focus.version,
              version != (item.matchedVersion ?? item.currentVersion) else { return nil }
        return version
    }

    func restore(from defaults: UserDefaults?) {
        guard let defaults, preferences == nil else { return }
        preferences = defaults
        recentIDs = Array((defaults.stringArray(forKey: Self.historyKey) ?? []).prefix(3))
        grid = defaults.bool(forKey: Self.gridKey)
    }

    // Persist identifiers only. The authorized catalog supplies all display data.
    func opened(_ id: String) {
        guard !id.isEmpty, recentIDs.first != id else { return }
        recentIDs = [id] + recentIDs.filter { $0 != id }.prefix(2)
        preferences?.set(recentIDs, forKey: Self.historyKey)
    }

    func forget(_ id: String) {
        recentIDs.removeAll { $0 == id }
        preferences?.set(recentIDs, forKey: Self.historyKey)
    }
}

enum ResourceCategory: String, CaseIterable {
    case all, delivered, kept, draft, approved

    var title: String {
        switch self {
        case .all: String(localized: "全部资源", bundle: .module)
        case .delivered: String(localized: "交付物", bundle: .module)
        case .kept: String(localized: "已保留", bundle: .module)
        case .draft: String(localized: "草稿", bundle: .module)
        case .approved: String(localized: "已批准", bundle: .module)
        }
    }

    var symbol: String {
        switch self {
        case .all: "rectangle.on.rectangle"
        case .delivered: "shippingbox"
        case .kept: "bookmark"
        case .draft: "square.and.pencil"
        case .approved: "checkmark.circle"
        }
    }

    static func available(retention: Bool) -> [Self] {
        allCases.filter { retention || ($0 != .delivered && $0 != .kept) }
    }
}

struct ResourceLibraryLayout {
    let width: CGFloat
    var inset: CGFloat { min(40, max(16, width * 0.038)) }
    var showsProject: Bool { width >= 670 }
    var showsTime: Bool { width >= 480 }
    var columns: Int { width >= 1050 ? 4 : (width >= 670 ? 3 : 2) }
    var projectWidth: CGFloat { min(180, max(92, width * 0.15)) }
    var timeWidth: CGFloat { width >= 670 ? 114 : 94 }
    var versionWidth: CGFloat { width >= 670 ? 78 : 52 }
    static let inspectorWidth: CGFloat = 266
    static func inlineInspector(width: CGFloat) -> Bool { width >= 880 }
}

struct ResourceLibraryNavigation<More: View>: View {
    let store: ResourceBrowserStore
    @Bindable var library: ResourceLibraryState
    let projects: [(id: String, name: String)]
    @Binding var project: String
    @Binding var status: String
    @ViewBuilder let more: () -> More

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 2) {
                Text("资源库", bundle: .module).font(.system(size: 12, weight: .medium))
                    .foregroundStyle(.secondary).padding(.horizontal, 10).padding(.bottom, 5)
                ForEach(ResourceCategory.available(retention: store.canFilterRetention), id: \.self) { category in
                    let selected = status == category.rawValue
                    Button { status = category.rawValue } label: {
                        ManagementCategoryRow(title: category.title, systemImage: category.symbol,
                                              isSelected: selected, count: store.counts[category.rawValue])
                    }
                    .buttonStyle(.corptieInline)
                    .accessibilityAddTraits(selected ? .isSelected : [])
                    .accessibilityIdentifier("resources.category.\(category.rawValue)")
                }
                Divider().padding(.horizontal, 10).padding(.vertical, 15)
                Button { library.showProjects.toggle() } label: {
                    HStack {
                        Text("项目", bundle: .module)
                        Spacer()
                        Image(systemName: library.showProjects ? "chevron.down" : "chevron.right").font(.caption)
                    }.font(.system(size: 12, weight: .medium)).foregroundStyle(.secondary)
                        .padding(.horizontal, 10).frame(height: 24).contentShape(Rectangle())
                }.buttonStyle(.corptieInline)
                if library.showProjects {
                    projectRow("", name: String(localized: "全部项目", bundle: .module))
                    ForEach(projects, id: \.id) { value in projectRow(value.id, name: value.name) }
                    more().padding(.horizontal, 10)
                }
            }.padding(.horizontal, 12).padding(.top, 18)
        }
    }

    private func projectRow(_ id: String, name: String) -> some View {
        Button { project = id } label: {
            HStack(spacing: 10) {
                Image(systemName: id.isEmpty ? "folder.on.folder" : "folder").frame(width: 20)
                    .foregroundStyle(.secondary)
                Text(name).font(WorkbenchTypography.font(for: .body)).lineLimit(1)
                Spacer(minLength: 0)
                if project == id { Image(systemName: "checkmark").font(.caption.bold()) }
            }
            .padding(.horizontal, 10).frame(height: 36).contentShape(Rectangle())
        }
        .buttonStyle(.corptieInline).help(name)
        .accessibilityAddTraits(project == id ? .isSelected : [])
    }
}

private struct ResourceSortMenu: View {
    @Binding var sort: String
    var compact = false
    var body: some View {
        Menu {
            Picker("排序", selection: $sort) {
                Text("最近更新", bundle: .module).tag("updated")
                Text("最近创建", bundle: .module).tag("created")
            }.pickerStyle(.inline).labelsHidden()
        } label: {
            HStack(spacing: 5) {
                Image(systemName: "arrow.up.arrow.down")
                if !compact {
                    Text(sort == "created" ? "最近创建" : "最近更新", bundle: .module)
                    Image(systemName: "chevron.down").font(.caption2)
                }
            }
            .padding(.horizontal, 6).frame(minWidth: 28, minHeight: 28).contentShape(Rectangle())
        }
        .corptieIconMenuStyle().menuIndicator(.hidden).fixedSize()
        .accessibilityLabel(Text("排序", bundle: .module))
        .accessibilityIdentifier("resources.catalog.sort")
    }
}

private struct ResourceVersionLabel: View {
    let item: ClientResourceSummary
    var body: some View {
        if item.showsDraft {
            HStack(spacing: 5) {
                Circle().fill(.orange).frame(width: 6, height: 6)
                Text("草稿", bundle: .module)
            }
        } else {
            Text(verbatim: "v\(item.matchedVersion ?? item.currentVersion)").monospacedDigit()
        }
    }
}

private struct ResourceDayLabel: View {
    let date: Date?
    var includeTime = false

    @ViewBuilder var body: some View {
        if let date {
            if Calendar.current.isDateInToday(date) || Calendar.current.isDateInYesterday(date) {
                HStack(spacing: 4) {
                    Text(Calendar.current.isDateInToday(date) ? "今天" : "昨天", bundle: .module)
                    if includeTime { Text(date, style: .time) }
                }
            } else {
                Text(date, format: .dateTime.year(.twoDigits).month(.twoDigits).day(.twoDigits))
            }
        } else { Text(verbatim: "—") }
    }
}

struct ResourceReadingList<Footer: View>: View {
    let store: ResourceBrowserStore
    let title: String
    let focus: ClientResourceFocus
    let library: ResourceLibraryState
    private var selected: String { focus.id }
    let source: ResourcePreviewSource
    @Binding var sort: String
    let back: () -> Void
    let select: (ClientResourceSummary) -> Void
    @ViewBuilder let footer: () -> Footer

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Button(action: back) {
                    Label(title, systemImage: "chevron.left").lineLimit(1)
                        .padding(.horizontal, 6).frame(minHeight: 28)
                }.buttonStyle(.corptieInline).accessibilityIdentifier("resources.back.sidebar")
                Spacer(minLength: 4)
                ResourceSortMenu(sort: $sort, compact: true)
            }.padding(.horizontal, 14).padding(.vertical, 7)
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 2) {
                        ForEach(store.days) { group in
                            ResourceDayLabel(date: group.id).font(.system(size: 12, weight: .medium))
                                .foregroundStyle(.secondary).padding(.horizontal, 11).padding(.top, 10).padding(.bottom, 4)
                            ForEach(group.rows) { row in
                                rowButton(row).id(row.id)
                            }
                        }
                        footer()
                    }.padding(.horizontal, 10)
                }
                .onChange(of: selected, initial: true) { _, id in proxy.scrollTo(id) }
                .onChange(of: store.rows.count) { _, _ in proxy.scrollTo(selected) }
                .onMoveCommand { direction in
                    guard direction == .up || direction == .down,
                          let index = store.rows.firstIndex(where: { $0.id == selected }) else { return }
                    let next = index + (direction == .up ? -1 : 1)
                    if store.rows.indices.contains(next) { select(store.rows[next].item) }
                }
                .onExitCommand(perform: back)
            }
        }
    }

    private func rowButton(_ row: ResourceCatalogDay.Row) -> some View {
        let item = row.item
        let reading = library.versionOverride(for: item, focus: focus)
        return Button { select(item) } label: {
            HStack(spacing: 11) {
                if reading == nil {
                    ResourceLibraryPreview(item: item, source: source)
                } else {
                    Image(systemName: "doc.text").font(.system(size: 26, weight: .light))
                        .foregroundStyle(.secondary).frame(width: 37, height: 34).accessibilityHidden(true)
                }
                VStack(alignment: .leading, spacing: 5) {
                    Text(item.title).font(.system(size: 13, weight: .medium)).lineLimit(1).truncationMode(.middle)
                    HStack(spacing: 5) {
                        if let badge = source.devices.device(for: item.id)?.badge { ProjectTitleDeviceBadge(badge) }
                        Text(item.catalogProjectName).lineLimit(1)
                        Text(verbatim: "·")
                        if let reading { Text(verbatim: "v\(reading)").monospacedDigit().fixedSize() }
                        else { ResourceVersionLabel(item: item).fixedSize() }
                        Spacer(minLength: 0)
                        if let time = row.time { Text(time, style: .time).fixedSize() }
                    }.font(.system(size: 12)).foregroundStyle(.secondary)
                }
            }
            .padding(.horizontal, 11).frame(height: 62).contentShape(Rectangle())
            .background(.primary.opacity(selected == item.id ? 0.09 : 0), in: RoundedRectangle(cornerRadius: 9))
        }
        .buttonStyle(.corptieInline).help(item.title)
        .accessibilityAddTraits(selected == item.id ? .isSelected : [])
    }
}

struct ResourceLibrary<Messages: View, Footer: View>: View {
    let store: ResourceBrowserStore
    @Bindable var library: ResourceLibraryState
    let title: String
    let project: String
    let status: String
    let searching: Bool
    @Binding var sort: String
    let source: ResourcePreviewSource
    let layout: ResourceBrowserColumnLayout?
    let reveal: (@MainActor (ClientResourceFocus) async throws -> Void)?
    let select: (ClientResourceSummary, Bool) -> Void
    @ViewBuilder let messages: () -> Messages
    @ViewBuilder let footer: () -> Footer
    @State private var recent: [ClientResourceSummary] = []
    @State private var request: ResourceLibraryCommand?
    @State private var export: ClientResourceExport?
    @State private var actionError: String?

    var body: some View {
        GeometryReader { geometry in
            let metrics = ResourceLibraryLayout(width: geometry.size.width)
            VStack(spacing: 0) {
                header(metrics)
                messages().padding(.horizontal, metrics.inset)
                ScrollViewReader { proxy in
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 0, pinnedViews: [.sectionHeaders]) {
                            if library.grid {
                                cards(store.items, columns: metrics.columns)
                            } else {
                                if !searching && status == "all" && !recent.isEmpty {
                                    recentSection(columns: min(metrics.columns, 3))
                                }
                                if !store.rows.isEmpty {
                                    Section {
                                        ForEach(store.rows) { row in
                                            listRow(row, metrics: metrics).id(row.id)
                                        }
                                    } header: { tableHeader(metrics) }
                                }
                            }
                            footer().frame(maxWidth: .infinity).padding(.vertical, 12)
                        }
                        .padding(.horizontal, metrics.inset)
                    }
                    .onAppear {
                        if let id = library.returnID { proxy.scrollTo(id); library.returnID = nil }
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(layout?.readingBackground ?? Color(nsColor: .textBackgroundColor))
        .accessibilityIdentifier("resources.library")
        .task(id: ObjectIdentifier(store.thumbnails)) { await resolveRecents() }
        .task(id: request) {
            guard let request else { return }
            defer { self.request = nil }
            guard source.active else { return }
            do {
                guard let device = source.devices.device(for: request.item.id) else { throw ClientConnectionError.invalidCredential }
                let command = ResourceLibraryCommand(item: try device.original(request.item), kind: request.kind)
                export = try await command.perform(api: device.api(), reveal: device.local ? reveal : nil)
            } catch is CancellationError { }
            catch let failure as ResourceLibraryCommand.Failure { actionError = failure.message }
            catch { actionError = ResourceBrowserStore.message(error) }
        }
        .resourceFileExporter($export) { actionError = $0 }
        .alert("资源操作未完成", isPresented: Binding(get: { actionError != nil }, set: { if !$0 { actionError = nil } })) {
            Button("好") { actionError = nil }
        } message: { Text(actionError ?? "") }
    }

    private func resolveRecents() async {
        recent = []
        guard source.active, !searching, status == "all", store.error == nil, store.hasLoaded else { return }
        var result: [ClientResourceSummary] = []
        for id in library.recentIDs {
            if let item = store.items.first(where: { $0.id == id }) {
                if item.capabilities.contains("read") { result.append(item) }
            } else if store.cursor != nil {
                // A recent document can fall outside the first page. Never
                // resurrect its title or preview from a previous access grant.
                guard !Task.isCancelled, let device = source.devices.device(for: id), let raw = device.raw(id),
                      let detail = try? await device.api().detail(raw), !Task.isCancelled,
                      (try? detail.selection(for: .init(id: raw))) != nil,
                      project.isEmpty || detail.resource.projectId.map(device.scoped) == project else { continue }
                result.append(device.display(detail.resource))
            }
        }
        if !Task.isCancelled { recent = result }
    }

    private func header(_ metrics: ResourceLibraryLayout) -> some View {
        let leading = layout?.titlebarLeadingInset ?? 0
        return VStack(spacing: 0) {
            if leading > 0 {
                HStack { Spacer(minLength: 0); layout?.titlebarStatus }
                    .padding(.leading, leading).frame(minHeight: layout?.titlebarHeight)
            }
            HStack(spacing: 10) {
                Text(title).font(.system(size: metrics.showsProject ? 22 : 18, weight: .semibold))
                    .lineLimit(1).truncationMode(.middle).help(title)
                if metrics.showsTime && !store.items.isEmpty {
                    if let count = store.counts[status], !searching {
                        Text("\(count) 项", bundle: .module).foregroundStyle(.secondary).fixedSize()
                    } else if store.cursor != nil {
                        Text("已加载 \(store.items.count) 项", bundle: .module).foregroundStyle(.secondary).fixedSize()
                    } else {
                        Text("\(store.items.count) 项", bundle: .module).foregroundStyle(.secondary).fixedSize()
                    }
                }
                Spacer(minLength: 0)
                if leading == 0 { layout?.titlebarStatus }
                ResourceSortMenu(sort: $sort, compact: !metrics.showsProject)
                Picker(selection: $library.grid) {
                    Label { Text("列表", bundle: .module) } icon: { Image(systemName: "list.bullet") }.tag(false)
                    Label { Text("网格", bundle: .module) } icon: { Image(systemName: "square.grid.2x2") }.tag(true)
                } label: { Text("视图", bundle: .module) }
                .labelsHidden().labelStyle(.iconOnly).pickerStyle(.segmented).frame(width: 76)
                .accessibilityIdentifier("resources.catalog.layout")
            }
            .frame(height: metrics.showsTime && leading == 0 ? 72 : 52)
        }.padding(.horizontal, metrics.inset)
    }

    private func recentSection(columns: Int) -> some View {
        VStack(alignment: .leading, spacing: 13) {
            Button { library.showRecent.toggle() } label: {
                HStack(spacing: 7) {
                    Text("最近打开", bundle: .module).font(.system(size: 14, weight: .semibold))
                    Image(systemName: library.showRecent ? "chevron.down" : "chevron.right")
                        .font(.caption).foregroundStyle(.secondary)
                }.frame(minHeight: 24)
            }.buttonStyle(.corptieInline)
            if library.showRecent {
                cards(Array(recent.prefix(columns)), columns: columns, recent: true)
            }
        }.padding(.top, 6).padding(.bottom, 24)
    }

    private func cards(_ items: [ClientResourceSummary], columns: Int, recent: Bool = false) -> some View {
        let column = GridItem(.flexible(minimum: 1), spacing: 14, alignment: .top)
        return LazyVGrid(columns: Array(repeating: column, count: columns), spacing: 21) {
            ForEach(items) { item in
                Button {
                    if !recent { library.returnID = item.id }
                    select(item, false)
                } label: {
                    VStack(alignment: .leading, spacing: 0) {
                        ResourceLibraryPreview(item: item, source: source, large: true)
                        Text(item.title).font(.system(size: 13, weight: .semibold)).lineLimit(1)
                            .truncationMode(.middle).padding(.top, 10)
                        HStack(spacing: 5) {
                            if let badge = source.devices.device(for: item.id)?.badge { ProjectTitleDeviceBadge(badge) }
                        Text(item.catalogProjectName).lineLimit(1)
                            if !item.catalogTypeName.isEmpty {
                                Text(verbatim: "· " + item.catalogTypeName).lineLimit(1)
                            }
                            Text(verbatim: "·")
                            ResourceVersionLabel(item: item).fixedSize()
                        }.font(.system(size: 12)).foregroundStyle(.secondary).padding(.top, 3)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
                }
                .buttonStyle(.corptieContainer).help(item.title)
                .id(recent ? "recent:\(item.id)" : item.id)
            }
        }
    }

    private func tableHeader(_ metrics: ResourceLibraryLayout) -> some View {
        HStack(spacing: 8) {
            Text("名称", bundle: .module).frame(maxWidth: .infinity, alignment: .leading)
            if metrics.showsProject { Text("项目", bundle: .module).frame(width: metrics.projectWidth, alignment: .leading) }
            Text("版本", bundle: .module).frame(width: metrics.versionWidth, alignment: .leading)
            if metrics.showsTime {
                HStack(spacing: 4) {
                    Text(sort == "created" ? "创建时间" : "更新时间", bundle: .module)
                    Image(systemName: "arrow.down").font(.caption)
                }.frame(width: metrics.timeWidth, alignment: .leading)
            }
            Color.clear.frame(width: 24, height: 1)
        }
        .font(.system(size: 12)).foregroundStyle(.secondary).frame(height: 34)
        .background(layout?.readingBackground ?? Color(nsColor: .textBackgroundColor))
        .overlay(alignment: .bottom) { Divider() }
    }

    private func listRow(_ row: ResourceCatalogDay.Row, metrics: ResourceLibraryLayout) -> some View {
        let item = row.item
        return HStack(spacing: 8) {
            Button { open(item) } label: {
                HStack(spacing: 8) {
                    HStack(spacing: 11) {
                        ResourceLibraryPreview(item: item, source: source)
                        if let badge = source.devices.device(for: item.id)?.badge { ProjectTitleDeviceBadge(badge) }
                        Text(item.title).font(.system(size: 13, weight: .medium))
                            .lineLimit(1).truncationMode(.middle)
                    }.frame(maxWidth: .infinity, alignment: .leading)
                    if metrics.showsProject {
                        Text(item.catalogProjectName).lineLimit(1).foregroundStyle(.secondary)
                            .frame(width: metrics.projectWidth, alignment: .leading)
                    }
                    ResourceVersionLabel(item: item).lineLimit(1).frame(width: metrics.versionWidth, alignment: .leading)
                    if metrics.showsTime {
                        ResourceDayLabel(date: row.time, includeTime: true).lineLimit(1)
                            .foregroundStyle(.secondary).frame(width: metrics.timeWidth, alignment: .leading)
                    }
                }
                .font(.system(size: 12)).frame(height: 55).contentShape(Rectangle())
            }
            .buttonStyle(.corptieInline)
            .help(item.summary.isEmpty ? item.title : "\(item.title)\n\(item.summary)")
            Menu {
                Button("预览", systemImage: "doc.text.magnifyingglass") { open(item) }
                Button("资源信息", systemImage: "sidebar.right") { open(item, info: true) }
                if item.capabilities.contains("keep") {
                    let kept = item.previewKept ?? (status == "kept")
                    Button {
                        request = .init(item: item, kind: kept ? .unkeep : .keep)
                    } label: {
                        Text(kept ? "取消保留此版本" : "保留此版本", bundle: .module)
                    }
                }
                Divider()
                if reveal != nil, source.devices.device(for: item.id)?.local == true, item.capabilities.contains("read") {
                    Button("打开所在文件夹", systemImage: "folder") { request = .init(item: item, kind: .reveal) }
                }
                if item.capabilities.contains("export") {
                    Button("导出此版本…", systemImage: "square.and.arrow.up") { request = .init(item: item, kind: .export) }
                }
            } label: {
                Image(systemName: "ellipsis").frame(width: 24, height: 28).contentShape(Rectangle())
            }
            .corptieIconMenuStyle().menuIndicator(.hidden).accessibilityLabel("更多")
            .disabled(request != nil)
        }
        .overlay(alignment: .bottom) { Divider().opacity(0.65) }
    }

    private func open(_ item: ClientResourceSummary, info: Bool = false) {
        library.returnID = item.id
        select(item, info)
    }
}

struct ResourceLibraryCommand: Equatable {
    struct Failure: Error { let message: String }
    enum Kind { case keep, unkeep, reveal, export }
    let item: ClientResourceSummary
    let kind: Kind

    /// Bind the action to the displayed version, including old delivered/kept pins.
    @MainActor func perform(api: ClientResourceAPI, reveal: (@MainActor (ClientResourceFocus) async throws -> Void)?) async throws -> ClientResourceExport? {
        let version = item.matchedVersion ?? item.currentVersion
        let focus = ClientResourceFocus(id: item.id, version: version, hash: item.matchedHash ?? item.previewHash,
                                        projectId: item.projectId)
        let detail = try await api.detail(item.id, version: version)
        try Task.checkCancellation()
        let pin = try detail.selection(for: focus)
        guard item.revision == detail.resource.revision, item.projectId == detail.resource.projectId else {
            throw Failure(message: "资源已变化，请刷新后重试")
        }
        let target = detail.fileFocus(for: pin, original: focus)
        switch kind {
        case .keep, .unkeep:
            guard detail.resource.capabilities.contains("keep") else { throw ClientConnectionError.invalidResponse }
            var fields: [String: ClientInspectorValue] = ["version": .number(Double(version))]
            if let hash = pin.contentHash { fields["hash"] = .string(hash) }
            try await api.command(detail.resource, action: kind == .keep ? "keep" : "unkeep", fields: fields)
            NotificationCenter.default.post(name: .corptieResourceCatalogChanged, object: nil)
        case .reveal:
            guard let reveal else { throw ClientConnectionError.invalidResponse }
            try await reveal(target)
        case .export:
            guard detail.resource.capabilities.contains("export") else {
                throw ClientConnectionError.invalidResponse
            }
            let value = try await api.export(detail.resource, selected: pin, referenceId: target.referenceId)
            try Task.checkCancellation()
            return value
        }
        return nil
    }
}
#endif
