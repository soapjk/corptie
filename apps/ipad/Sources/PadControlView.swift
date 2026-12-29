import SwiftUI
import CorptieClientCore
import CorptieConversation

struct PadControlView: View {
    let tab: PadTab
    let connection: PadConnection
    @Bindable var store: PadControlStore
    let openSession: (String) -> Void
    var active = true
    var workbench: PadWorkbench?
    var openOnDevice: ((String, PadOutlineDevice) -> Void)?
    @State private var preferredCompactColumn = NavigationSplitViewColumn.sidebar
    @State private var selectedDay: Date?
    @State private var otherSelection: PadControlSelection?
    @State private var repositoryHost: String?
    @State private var openedSession: HostSession?

    private struct HostSession: Identifiable {
        let id: String
        let source: PadPhoneControlSource
    }

    private var isPhone: Bool { UIDevice.current.userInterfaceIdiom == .phone }
    private func selection(in scope: PadPhoneControlScope?) -> Binding<PadControlSelection?> {
        Binding(get: {
            if let otherSelection {
                return scope?.sources.contains(where: { $0.hostID == otherSelection.hostID }) == true ? otherSelection : nil
            }
            guard scope == nil || scope?.sources.contains(where: { $0.hostID == nil }) == true else { return nil }
            return connection.showsCurrentDevice ? store.routes[tab] : nil
        }, set: { value in
            if value?.hostID != nil || (value == nil && otherSelection != nil) {
                if value != nil { store.routes[tab] = nil }
                otherSelection = value
                return
            }
            guard connection.showsCurrentDevice else { return }
            otherSelection = nil
            store.routes[tab] = value
            if let value { store.selections[value.kind] = value.id }
        })
    }
    var body: some View {
        if let workbench, let kind = tab.resources.first, tab == .automations || tab == .worktrees {
            let scope = PadPhoneControlScope(devices: workbench.devices, kind: kind)
            Group {
                if tab == .worktrees && isPhone { phoneRepositories(scope) }
                else { controlPages(scope) }
            }
            .task(id: active ? scope.sources.map { $0.id + String($0.connection.connected) } : []) {
                guard active else { return }
                await scope.refresh(kind, automatically: true)
            }
            .onChange(of: store.automationNavigationRevision) { _, _ in otherSelection = nil }
            .onChange(of: store.worktrees.pendingNotificationWorktreeID) { _, value in
                if value != nil {
                    otherSelection = nil
                    repositoryHost = scope.sources.first { $0.hostID == nil }?.id
                }
            }
            .sheet(item: $openedSession) { target in
                PadHostProjectWorkspace(connection: target.source.connection, project: nil,
                                        hostName: target.source.device.name, initialSession: target.id)
            }
        } else if !connection.supportsHostManagement {
            ContentUnavailableView("当前转接路径不支持\(tab.title)", systemImage: "desktopcomputer",
                                   description: Text("请直连该主机后查看。"))
        } else {
            controlPages(nil)
        }
    }

    @ViewBuilder private func limits(_ scope: PadPhoneControlScope) -> some View {
        if scope.sources.isEmpty && scope.restricted.isEmpty {
            PadPhoneDeviceEmptyState(connection: connection)
        }
        if let first = scope.restricted.first {
            let name = scope.restricted.count == 1 ? first.name : "\(scope.restricted.count) 台设备"
            Text("\(name) 的转接路径不提供\(tab.title)，请直连该主机后查看。")
                .font(.footnote).foregroundStyle(.secondary)
                .lineLimit(3)
        }
    }

    private func controlPages(_ scope: PadPhoneControlScope?) -> some View {
        let selection = self.selection(in: scope)
        return NavigationSplitView(preferredCompactColumn: $preferredCompactColumn) {
            ScrollViewReader { proxy in
            List(selection: selection) {
                if let scope, tab == .worktrees {
                    limits(scope)
                    ForEach(scope.sources) { source in
                        Section {
                            let items = source.store.visibleItems(.repositories)
                            if let error = source.store.errors[.repositories] { Text(error).font(.footnote).foregroundStyle(.secondary) }
                            ForEach(items) { item in
                                let route = PadControlSelection(kind: .repositories, id: item.id, hostID: source.hostID)
                                NavigationLink(value: route) {
                                    HStack {
                                        DeviceBadge(id: source.device.id, icon: connection.icon(for: source.device), side: 18)
                                        Text(item.name).lineLimit(1)
                                    }
                                }.id(route)
                            }
                            if source.store.loading.contains(.repositories) { ProgressView() }
                            else if items.isEmpty && source.store.errors[.repositories] == nil { Text("暂无可用仓库") }
                            if source.store.cursors[.repositories] != nil {
                                Button("加载更多仓库") { Task { await source.refresh(.repositories, more: true) } }
                                    .corptieFormRow().disabled(source.store.loading.contains(.repositories))
                            }
                        } header: { Text(source.device.name) }
                    }
                } else if let scope, tab == .automations {
                    limits(scope)
                    ForEach(scope.sources) { source in
                        if scope.sources.count > 1 || source.hostID != nil {
                            Label { Text(source.device.name) } icon: {
                                DeviceBadge(id: source.device.id, icon: connection.icon(for: source.device), side: 20)
                            }.font(.headline)
                        }
                        phoneAgenda(source)
                    }
                } else {
                    ForEach(tab.resources, id: \.self) { kind in
                        Section(kind == .skills ? "Skills" : tab.title) {
                            if let error = store.errors[kind] {
                                Text(error).font(.footnote).foregroundStyle(.secondary)
                            }
                            let visibleItems = store.visibleItems(kind)
                            ForEach(visibleItems) { item in
                                NavigationLink(value: PadControlSelection(kind: kind, id: item.id)) {
                                    VStack(alignment: .leading, spacing: 4) {
                                        Text(item.name)
                                        if let status = item.status ?? item.availability {
                                            Text(PadControlPresentation.status(status)).font(.caption).foregroundStyle(.secondary)
                                        }
                                    }
                                }
                                .id(PadControlSelection(kind: kind, id: item.id))
                            }
                            if store.loading.contains(kind) { ProgressView().accessibilityLabel("正在同步") }
                            else if visibleItems.isEmpty, store.items[kind] != nil, store.errors[kind] == nil {
                                Text("暂无内容").foregroundStyle(.secondary)
                            }
                            if store.cursors[kind] != nil {
                                Button("加载更多") { Task { await store.refresh(kind, connection: connection, more: true) } }
                                    .corptieFormRow()
                                    .disabled(store.loading.contains(kind))
                            }
                        }
                    }
                }
            }
            .onChange(of: selection.wrappedValue, initial: true) { _, route in
                if let route { proxy.scrollTo(route, anchor: .center) }
            }
            .onChange(of: store.automationNavigationRevision) { _, _ in
                if tab == .automations, let route = selection.wrappedValue {
                    selectedDay = nil
                    proxy.scrollTo(route, anchor: .center)
                }
            }
            .onChange(of: tab.resources.flatMap { store.items[$0] ?? [] }.map(\.id)) { _, _ in
                if let route = selection.wrappedValue { proxy.scrollTo(route, anchor: .center) }
            }
            .navigationTitle(tab.title)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("刷新", systemImage: "arrow.clockwise") {
                        Task {
                            if let scope, let kind = tab.resources.first { await scope.refresh(kind, automatically: false) }
                            else { for kind in tab.resources { await store.refresh(kind, connection: connection) } }
                        }
                    }
                    .buttonStyle(.corptieInline)
                }
            }
            }
        } detail: {
            if let route = selection.wrappedValue {
                let source = scope?.sources.first { $0.hostID == route.hostID }
                let owner = source?.store ?? store
                if let item = owner.visibleItems(route.kind).first(where: { $0.id == route.id }) {
                    detail(item, kind: route.kind, source: source).id([source?.id ?? connection.resourceDeviceScope, item.id])
                } else if owner.items[route.kind] == nil || owner.loading.contains(route.kind) {
                    ProgressView("正在同步…")
                } else {
                    ContentUnavailableView("此项目已不在当前列表中", systemImage: "doc.questionmark")
                }
            } else {
                ContentUnavailableView("选择一个项目", systemImage: tab.symbol)
            }
        }
        .onChange(of: selection.wrappedValue, initial: true) { _, route in
            preferredCompactColumn = route == nil ? .sidebar : .detail
        }
        .onChange(of: store.automationNavigationRevision) { _, _ in
            // Reopening the same task must also leave the compact sidebar.
            if tab == .automations { preferredCompactColumn = .detail }
        }
    }

    @ViewBuilder private func phoneRepositories(_ scope: PadPhoneControlScope) -> some View {
        let source = repositoryHost == nil ? (scope.sources.count == 1 ? scope.sources.first : nil) :
            scope.sources.first { $0.id == repositoryHost }
        let repositories = source?.store.visibleItems(.repositories) ?? []
        let requested = source?.store.routes[.worktrees]?.id
        let choices = PadPhoneRepositoryChoices(sources: scope.sources, selectedHost: source?.id) { host, id in
            repositoryHost = host.id
            host.store.selections[.repositories] = id
            host.store.routes[.worktrees] = .init(kind: .repositories, id: id)
        }
        NavigationStack {
            if let source, let item = requested == nil ? repositories.first : repositories.first(where: { $0.id == requested }) {
                PadWorktreeManagementView(repository: item, connection: source.connection, manager: source.store.worktrees,
                                          openSession: { open($0, on: source) }, phoneStore: source.store,
                                          repositoryChoices: choices)
                    .id([source.id, item.id])
                    .onAppear {
                        if source.store.routes[.worktrees] == nil {
                            source.store.selections[.repositories] = item.id
                            source.store.routes[.worktrees] = .init(kind: .repositories, id: item.id)
                        }
                    }
                    .safeAreaInset(edge: .top, spacing: 0) { limits(scope) }
            } else {
                List {
                    limits(scope)
                    if requested != nil { Text("所选仓库不在当前列表中").foregroundStyle(.secondary) }
                    choices
                }
                .navigationTitle("Worktree")
                .toolbar {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button("刷新", systemImage: "arrow.clockwise") {
                            Task { await scope.refresh(.repositories, automatically: false) }
                        }.buttonStyle(.corptieInline)
                    }
                }
            }
        }
    }

    @ViewBuilder private func phoneAgenda(_ source: PadPhoneControlSource) -> some View {
        let store = source.store
        let items = store.visibleItems(.automations)
        let agenda = PhoneAutomationAgenda(items)
        let filtered = selectedDay.flatMap { agenda.scheduled[$0] == nil ? nil : $0 }
        if let error = store.errors[.automations] { Text(error).font(.footnote).foregroundStyle(.red) }
        if !agenda.dates.isEmpty {
            weekStrip(agenda, filtered: filtered)
                .listRowInsets(EdgeInsets()).listRowBackground(Color.clear)
        }
        ForEach(agenda.dates, id: \.self) { day in
            if filtered == nil || filtered == day {
                let title = day.formatted(.dateTime.month().day().weekday())
                scheduleSection(Calendar.current.isDateInToday(day) ? "今天 · " + title : title,
                                entries: agenda.scheduled[day] ?? [], symbol: "clock", hostID: source.hostID, timed: true)
            }
        }
        if filtered == nil {
            scheduleSection(PadL10n("等待触发"), entries: agenda.waiting, symbol: "scope", hostID: source.hostID)
            scheduleSection(PadL10n("已暂停"), entries: agenda.paused, symbol: "pause.circle", hostID: source.hostID)
            scheduleSection(PadL10n("其他计划"), entries: agenda.other, symbol: "calendar", hostID: source.hostID)
        }
        if store.loading.contains(.automations) {
            ProgressView().accessibilityLabel("正在同步")
        } else if items.isEmpty, store.errors[.automations] == nil {
            ContentUnavailableView("暂无自动化任务", systemImage: "calendar")
        }
        if store.cursors[.automations] != nil {
            Button("加载更多") { Task { await source.refresh(.automations, more: true) } }
                .corptieFormRow().disabled(store.loading.contains(.automations))
        }
    }

    private func weekStrip(_ agenda: PhoneAutomationAgenda, filtered: Date?) -> some View {
        let calendar = Calendar.autoupdatingCurrent
        let today = calendar.startOfDay(for: .now)
        let days = (0..<7).compactMap { calendar.date(byAdding: .day, value: $0, to: today) }
        return HStack(spacing: 0) {
            ForEach(days, id: \.self) { day in
                let available = agenda.scheduled[day] != nil
                let selected = filtered == day
                Button { selectedDay = selected ? nil : day } label: {
                    VStack(spacing: 4) {
                        Text(day, format: .dateTime.weekday(.narrow)).font(.caption)
                        Text(day, format: .dateTime.day()).font(.headline.monospacedDigit())
                        Circle().frame(width: 4, height: 4).opacity(available ? 1 : 0)
                    }
                    .padding(.vertical, 8).frame(maxWidth: .infinity)
                    .foregroundStyle(selected ? Color(uiColor: .systemBackground) : Color.primary)
                    .background(selected ? Color.primary : day == today ? Color.primary.opacity(0.08) : .clear, in: Capsule())
                }
                .buttonStyle(.corptieInline).disabled(!available)
                .accessibilityLabel(day.formatted(date: .abbreviated, time: .omitted))
                .accessibilityHint(selected ? PadL10n("再次轻点显示全部计划") : PadL10n("筛选当天的计划"))
                .accessibilityAddTraits(selected ? .isSelected : [])
            }
        }
    }

    @ViewBuilder private func scheduleSection(_ title: String, entries: [PhoneAutomationAgenda.Entry],
                                              symbol: String, hostID: String?, timed: Bool = false) -> some View {
        if !entries.isEmpty {
            Section {
                ForEach(entries) { entry in
                    let route = PadControlSelection(kind: .automations, id: entry.id, hostID: hostID)
                    NavigationLink(value: route) {
                        HStack(spacing: 14) {
                            if timed, let time = entry.time {
                                Text(time, style: .time).font(.headline.monospacedDigit()).fixedSize()
                            } else {
                                Image(systemName: entry.item.scheduleType == "processExit" ? "terminal" : symbol)
                                    .frame(width: 34, height: 34)
                                    .background(.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 10))
                            }
                            VStack(alignment: .leading, spacing: 5) {
                                Text(entry.item.name).font(.body.weight(.semibold)).lineLimit(2)
                                HStack(spacing: 5) {
                                    if let status = entry.item.status, status != "active" {
                                        Text(PadControlPresentation.status(status))
                                    }
                                    if let type = entry.item.scheduleType {
                                        Text(PadControlPresentation.status(type))
                                    }
                                    if entry.lastRunFailed { Text("上次失败").foregroundStyle(.red) }
                                }.font(.caption).foregroundStyle(.secondary)
                            }
                        }
                        .padding(.vertical, 7)
                    }.id(route)
                }
            } header: {
                HStack { Text(title); Spacer(); Text("\(entries.count) 项") }
            }
        }
    }
    private func open(_ id: String, on source: PadPhoneControlSource?) {
        if let source, let workbench, let openOnDevice {
            guard let origin = workbench.devices.first(where: { $0.connection === source.connection && $0.controls === source.store }),
                  (origin.connection.inventoryScope ?? origin.id.uuidString) == source.id else { return }
            openOnDevice(id, origin)
        } else if let source, source.hostID != nil {
            openedSession = HostSession(id: id, source: source)
        } else { openSession(id) }
    }

    @ViewBuilder private func detail(_ item: ClientControlItem, kind: ClientControlKind,
                                     source: PadPhoneControlSource?) -> some View {
        if kind == .repositories {
            PadWorktreeManagementView(repository: item, connection: source?.connection ?? connection,
                                      manager: (source?.store ?? store).worktrees, openSession: { open($0, on: source) })
        } else {
            Form {
                if kind == .automations {
                    if isPhone {
                        Section {
                            if item.status == "active", let next = item.nextRunAt,
                               let date = ConversationTimestampText.date(from: next),
                               item.scheduleType != "condition", item.scheduleType != "processExit" {
                                Text(date, format: .dateTime.month().day().weekday()).foregroundStyle(.secondary)
                                Text(date, style: .time).font(.largeTitle.bold().monospacedDigit())
                            }
                            Text(item.name).font(.title3.bold())
                            if let description = item.description, !description.isEmpty {
                                Text(description).font(.subheadline).foregroundStyle(.secondary).textSelection(.enabled)
                            }
                        }
                    }
                    Section(isPhone ? PadL10n("执行安排") : PadL10n("计划任务")) {
                        if let status = item.status { LabeledContent("状态", value: PadControlPresentation.status(status)) }
                        if let type = item.scheduleType { LabeledContent("触发方式", value: PadControlPresentation.status(type)) }
                        if let time = item.nextRunAt { LabeledContent("下次触发", value: PadControlPresentation.date(time)) }
                        LabeledContent("到期", value: item.expiresAt.map { PadControlPresentation.date($0) }
                            ?? PadL10n(item.scheduleType == "interval" ? "永久循环" : "不过期"))
                        if let status = item.lastRunStatus {
                            LabeledContent("最近执行", value: PadControlPresentation.status(status))
                                .foregroundStyle(isPhone && ["failed", "error"].contains(status) ? Color.red : Color.primary)
                        }
                        if !isPhone, let id = item.sessionId { Button("进入目标会话") { open(id, on: source) }.corptieFormRow() }
                    }
                    if isPhone, let id = item.sessionId {
                        Section("目标任务会话") {
                            Button { open(id, on: source) } label: {
                                Label("进入目标任务会话", systemImage: "bubble.left")
                            }.corptieFormRow()
                        }
                    }
                }
                if !isPhone || kind != .automations, let description = item.description, !description.isEmpty {
                    Section("描述") { Text(description).textSelection(.enabled) }
                }
                Section("信息") {
                    if let type = item.sourceType { LabeledContent("类型", value: type) }
                    if kind == .skills {
                        LabeledContent("安装方式", value: PadL10n(item.installationMode == "managed" ? "Corptie 托管安装" : "旧版来源引用"))
                    }
                    LabeledContent("ID", value: item.id).textSelection(.enabled)
                    if let date = item.updatedAt { LabeledContent("更新时间", value: PadControlPresentation.date(date)) }
                }
                if kind == .automations {
                    let target = source?.connection ?? connection
                    let scope = target.resourceDeviceScope
                    Section("执行记录") {
                        DeviceAutomationActions(item: item, api: {
                            guard target.connected, target.supportsAutomationList, target.resourceDeviceScope == scope,
                                  workbench?.source(for: target) != nil || workbench == nil else {
                                throw ClientConnectionError.invalidCredential
                            }
                            let transport = try await target.transport()
                            guard target.resourceDeviceScope == scope else { throw ClientConnectionError.invalidCredential }
                            return ClientControlAPI(transport: transport)
                        }, changed: {
                            guard target.resourceDeviceScope == scope else { return }
                            await (source?.store ?? store).refresh(.automations, connection: target)
                        }).id(scope)
                    }
                } else {
                    Section { Text("此页当前支持浏览；编辑与管理操作暂需在 Mac 上完成。")
                        .font(.footnote).foregroundStyle(.secondary) }
                }
            }
            .navigationTitle(isPhone && kind == .automations ? PadL10n("计划详情") : item.name)
            .navigationBarTitleDisplayMode(.inline)
        }
    }
}
