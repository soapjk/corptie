import CorptieClientCore
import SwiftUI
import Combine
import CorptieConversation

enum AutomationCategory: String, CaseIterable, Identifiable {
    case all
    case running
    case failed
    case history

    var id: String { rawValue }
    @MainActor var title: String {
        switch self {
        case .all: L10n("当前任务")
        case .running: L10n("Running")
        case .failed: L10n("Failed")
        case .history: L10n("History")
        }
    }
    var symbol: String {
        switch self {
        case .all: "bolt.badge.clock"
        case .running: "bolt.circle"
        case .failed: "exclamationmark.triangle"
        case .history: "clock.arrow.circlepath"
        }
    }
}

enum AutomationOverviewPolicy {
    static func items(in category: AutomationCategory, from automations: [ScheduledSessionTask]) -> [ScheduledSessionTask] {
        switch category {
        case .all: automations.filter {
            $0.status == .active || $0.status == .error
                || [.claimed, .queued, .running].contains($0.lastRunStatus ?? .missed)
        }
        case .running: automations.filter {
            [.claimed, .queued, .running].contains($0.lastRunStatus ?? .missed)
        }
        case .failed: automations.filter { $0.status == .error || $0.lastRunStatus == .failed }
        case .history: automations.filter {
            $0.status != .active && $0.status != .error || ($0.historyCount ?? $0.runs.count) > 0
        }
        }
    }
    static func sortedItems(in category: AutomationCategory, from automations: [ScheduledSessionTask]) -> [ScheduledSessionTask] {
        let items = items(in: category, from: automations)
        let dates = category == .history ? [] : items.map { ScheduledSessionDateFormatting.date(from: $0.nextRunAt) ?? .distantFuture }
        return items.indices.sorted { lhs, rhs in
            let left = items[lhs], right = items[rhs]
            let leftRank = left.status == .error ? 0 : (left.lastRunStatus == .running ? 1 : 2)
            let rightRank = right.status == .error ? 0 : (right.lastRunStatus == .running ? 1 : 2)
            if leftRank != rightRank { return leftRank < rightRank }
            if category != .history {
                let leftNext = dates[lhs]
                let rightNext = dates[rhs]
                if leftNext != rightNext { return leftNext < rightNext }
            }
            if left.updatedAt != right.updatedAt { return left.updatedAt > right.updatedAt }
            return left.id < right.id
        }.map { items[$0] }
    }

}

private struct AutomationTarget: Equatable {
    let sessionID: String
    let title: String?
}

private struct DevicePlans {
    var items: [ClientControlItem] = []
    var cursor: String?
    var error: String?
    var request: UUID?
}

private enum AutomationRow: Identifiable {
    case local(ScheduledSessionTask)
    case device(DesktopManagementSource, ClientControlItem)

    var id: String {
        switch self {
        case .local(let task): task.id
        case .device(let source, let item): source.key + ":" + item.id
        }
    }
    var order: (Int, String, String) {
        switch self {
        case .local(let task): (task.status == .error ? 0 : task.lastRunStatus == .running ? 1 : 2, task.nextRunAt ?? "~", id)
        case .device(_, let item): (item.status == "error" ? 0 : item.lastRunStatus == "running" ? 1 : 2, item.nextRunAt ?? "~", id)
        }
    }
}

private struct DeviceAutomationCard: View {
    let source: DesktopManagementSource
    let item: ClientControlItem
    let changed: () async -> Void
    @State private var expanded = false
    private let directory = AppStateStore.shared.deviceProjects

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                if let device = source.badge { ProjectTitleDeviceBadge(device) }
                Text(item.name).font(.headline).lineLimit(2)
                Spacer()
                if let id = item.sessionId ?? item.logicalSessionId {
                    Button {
                        guard directory.canUse(source), let scope = source.route.scope,
                              let target = directory.presentationID(id, in: scope) else { return }
                        AppTabRouter.shared.openSession(target, source: .userSelection)
                    } label: { Image(systemName: "bubble.left") }
                    .buttonStyle(.corptieInline).accessibilityLabel(L10n("进入目标会话"))
                }
                Button { expanded.toggle() } label: {
                    Image(systemName: expanded ? "chevron.up" : "chevron.down")
                }.buttonStyle(.corptieInline).accessibilityLabel(L10n("执行记录"))
            }
            HStack {
                if let status = item.status { Text(status) }
                if let next = item.nextRunAt, let date = ConversationTimestampText.date(from: next) {
                    Text(date, format: .dateTime.month().day().hour().minute())
                }
                if let last = item.lastRunStatus { Text(last) }
            }.font(.caption).foregroundStyle(.secondary)
            if expanded {
                DeviceAutomationActions(item: item, api: {
                    guard directory.canUse(source), let transport = source.route.transport else {
                        throw ClientConnectionError.invalidCredential
                    }
                    return ClientControlAPI(transport: transport)
                }, changed: changed)
            }
        }
        .padding(14).frame(maxWidth: .infinity, alignment: .leading)
        .background(.primary.opacity(0.04), in: RoundedRectangle(cornerRadius: 10))
    }
}

struct AutomationsView: View {
    private let router = AppTabRouter.shared
    private let directory = AppStateStore.shared.deviceProjects
    @State private var devices = AppStateStore.shared.deviceProjects.managementSources
    @State private var pages: [String: DevicePlans] = [:]
    private var local: Bool { devices.contains { $0.route.local } }
    private var remotes: [DesktopManagementSource] { devices.filter { !$0.route.local } }
    @ObservedObject private var sharedSidebar = MainSidebar.shared
    @EnvironmentObject private var sidebarState: TabSidebarState
    private let backendClient = BackendClient.shared
    @ObservedObject private var scheduling = BackendClient.shared.scheduledTaskController
    @State private var category: AutomationCategory? = .all
    @State private var editingAutomation: ScheduledSessionTask?
    @State private var pendingTarget: String?
    @State private var focusedAutomationID: String?
    @State private var searchText = ""
    @State private var showsCreationHelp = false
    @State private var focusRevision = 0
    @State private var visibleAutomations: [AutomationRow] = []
    @State private var targets: [String: AutomationTarget] = [:]
    @AppStorage("ui.automations.cards", store: CorptieAppEnvironment.userDefaults) private var showsCards = false

    private func tasks(in category: AutomationCategory) -> [ScheduledSessionTask] {
        local ? (scheduling.categoryItems[category] ?? []) : []
    }

    private func matches(_ item: ClientControlItem, category: AutomationCategory) -> Bool {
        let running = ["claimed", "queued", "running"].contains(item.lastRunStatus ?? "")
        let current = item.status == "active" || item.status == "error"
        switch category {
        case .all: return current || running
        case .failed: return item.status == "error" || item.lastRunStatus == "failed"
        case .running: return running
        case .history: return !current || item.lastRunStatus != nil
        }
    }

    private func remoteCount(_ category: AutomationCategory) -> Int {
        pages.values.reduce(0) { count, page in count + page.items.filter { matches($0, category: category) }.count }
    }

    private func updateVisibleAutomations() {
        let selected = category ?? .all
        let items = tasks(in: selected)
        let filtered = searchText.isEmpty ? items : items.filter {
            "\($0.name) \($0.message) \(targetName(for: $0))".localizedCaseInsensitiveContains(searchText)
        }
        var rows = filtered.map(AutomationRow.local)
        for source in remotes where source.route.ready {
            for item in pages[source.key]?.items ?? [] where matches(item, category: selected) {
                if searchText.isEmpty || "\(source.name) \(item.name) \(item.description ?? "")".localizedCaseInsensitiveContains(searchText) {
                    rows.append(.device(source, item))
                }
            }
        }
        if rows.count > filtered.count && selected != .history { rows.sort { $0.order < $1.order } }
        visibleAutomations = rows
    }

    private func load(_ source: DesktopManagementSource, more: Bool = false) async {
        guard directory.canUse(source), let transport = source.route.transport else { return }
        let key = source.key
        var state = pages[key] ?? DevicePlans()
        guard !more || (state.cursor != nil && state.request == nil) else { return }
        let request = UUID()
        state.request = request
        pages[key] = state
        do {
            let cursor = more ? state.cursor : nil
            let page = try await ClientControlAPI(transport: transport).list(.automations, cursor: cursor)
            guard pages[key]?.request == request, directory.canUse(source) else { return }
            var ids = Set(more ? state.items.map(\.id) : [])
            state.items = (more ? state.items : []) + page.items.filter { ids.insert($0.id).inserted }
            state.cursor = page.nextCursor == cursor ? nil : page.nextCursor
            state.error = nil
        } catch {
            guard pages[key]?.request == request, directory.canUse(source) else { return }
            if !more { state = DevicePlans() }
            state.error = ProjectAccessIssue(error)?.message ?? error.localizedDescription
        }
        state.request = nil
        pages[key] = state
        updateVisibleAutomations()
        focusPendingAutomation()
    }

    private func refresh() async {
        let controller = scheduling
        let reload: @MainActor (DesktopManagementSource) async -> Void = { source in await load(source) }
        await withTaskGroup(of: Void.self) { group in
            if local { group.addTask { await controller.loadAutomations() } }
            for source in remotes where source.route.ready {
                group.addTask { await reload(source) }
            }
        }
    }

    @ViewBuilder private var deviceStatus: some View {
        ForEach(remotes) { source in
            let state = pages[source.key]
            if let message = source.issue ?? state?.error {
                Text("\(source.name) · \(message)").font(.caption).foregroundStyle(.secondary).padding(6)
            } else if state?.cursor != nil {
                Button(L10n("加载更多") + " · " + source.name) { Task { await load(source, more: true) } }
                    .buttonStyle(.corptieInline).disabled(state?.request != nil)
            }
        }
    }

    private func updateTargets() {
        guard local else { return }
        var next: [String: AutomationTarget] = [:]
        // AppStateStore already caches its stable Session order. Preserve the
        // existing first matching active Session when aliases overlap.
        for session in backendClient.sessions where !ClientWorkspaceScope.isScoped(session.id) {
            let key = session.external?.logicalSessionId ?? session.id
            if next[key] == nil { next[key] = AutomationTarget(sessionID: session.id, title: session.title) }
        }
        guard next != targets else { return }
        targets = next
        if !searchText.isEmpty { updateVisibleAutomations() }
    }

    var body: some View {
        Group {
                VStack(spacing: 0) {
                    HStack(spacing: 12) {
                if sharedSidebar.collapsed {
                            CorptiePicker(L10n("Automations"), selection: $category) {
                                ForEach(AutomationCategory.allCases) { item in
                                    Text(item.title).tag(Optional(item))
                                }
                            }
                            .labelsHidden()
                            .frame(maxWidth: 160)
                            .accessibilityLabel(L10n("Automations"))
                        }
                    Spacer(minLength: 0)
                        Picker(L10n("视图"), selection: $showsCards) {
                            Text(L10n("列表")).tag(false)
                            Text(L10n("卡片")).tag(true)
                        }.pickerStyle(.segmented).labelsHidden().frame(width: 120)
                    }.padding(.horizontal, 16).padding(.bottom, 12)
                    Divider()
                    deviceStatus
                    if let id = pendingTarget, let registration = directory.registration(for: ClientWorkspaceScope.parse(id)?.scope),
                       !directory.selection.includes(registration) {
                        Button(L10n("显示该设备")) { directory.include(ClientWorkspaceScope.parse(id)?.scope) }
                            .buttonStyle(.corptieAction)
                    }
                    content
                }
                .frame(minWidth: 0, maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
                .background(WorkbenchStyle.canvas)
        }
        .background(WorkbenchStyle.canvas.ignoresSafeArea(.container, edges: .vertical))
        .mainWindowPageHeader { pageHeader }
        .mainSidebar(.automations, configuration: MainSidebarConfiguration(
            placeholder: L10n("搜索自动化名称、消息或会话"), identifier: "automations.search", text: $searchText,
            primary: AnyView(createButton), tools: AnyView(refreshButton), loadsDeviceProjects: true
        )) { categoryList }
        .safeAreaInset(edge: .bottom) {
            if local, let error = scheduling.automationsError {
                HStack {
                    Label(error, systemImage: "exclamationmark.triangle").textSelection(.enabled)
                    Spacer()
                    Button(L10n("Retry")) { Task { await scheduling.loadAutomations() } }
                        .buttonStyle(.corptieAction)
                }.font(WorkbenchTypography.font(for: .help)).padding(12).background(WorkbenchStyle.canvas)
            }
        }
        .onReceive(directory.managementSourceUpdates) { next in
            guard devices != next else { return }
            let previous = devices
            devices = next
            pages = pages.filter { key, _ in next.contains { $0.key == key && $0.route.ready && previous.contains($0) } }
            if !local { editingAutomation = nil }
            updateTargets()
            updateVisibleAutomations()
            focusPendingAutomation()
            if sidebarState.isSelected {
                for source in remotes where source.route.ready && !previous.contains(source) {
                    Task { await load(source) }
                }
                if local && !previous.contains(where: { $0.route.local }) { Task { await scheduling.loadAutomations() } }
            }
        }
        .onReceive(directory.automationUpdates) { update in
            guard let source = remotes.first(where: { $0.route.scope == update.scope }), directory.canUse(source) else { return }
            let page = update.page
            pages[source.key] = DevicePlans(items: page.items, cursor: page.nextCursor)
            updateVisibleAutomations()
            focusPendingAutomation()
        }
        .task(id: sidebarState.isSelected) {
            if sidebarState.isSelected { await refresh() }
        }
        .onChange(of: scheduling.overviewRevision, initial: true) { _, _ in
            updateVisibleAutomations()
            focusPendingAutomation()
        }
        .onReceive(router.$pendingAutomationId.removeDuplicates().receive(on: DispatchQueue.main)) { value in
            pendingTarget = value
            focusPendingAutomation()
        }
        .onReceive(backendClient.appState.$commitToken.map(\.sessions).removeDuplicates().receive(on: DispatchQueue.main)) { _ in updateTargets() }
        .onChange(of: category) { _, _ in updateVisibleAutomations() }
        .onChange(of: searchText) { _, _ in updateVisibleAutomations() }
        .sheet(item: $editingAutomation) { automation in
            if let session = targetSession(for: automation) {
                ScheduledTaskEditorSheet(
                    session: session,
                    existingTask: automation,
                    onSaved: { Task { await scheduling.loadAutomations() } }
                )
                .environmentObject(backendClient)
            }
        }
    }

    private var categoryList: some View {
        List {
            ForEach(AutomationCategory.allCases) { item in
                Button {
                    category = item
                } label: {
                    ManagementCategoryRow(title: "\(item.title) · \(tasks(in: item).count + remoteCount(item))", systemImage: item.symbol,
                                          isSelected: category == item)
                        .padding(.vertical, 2)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.corptieContainer)
                .accessibilityIdentifier("automations.category.\(item.rawValue)")
                .accessibilityAddTraits(category == item ? .isSelected : [])
                .listRowInsets(EdgeInsets())
                .listRowSeparator(.hidden)
                .listRowBackground(Color.clear)
            }
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .environment(\.defaultMinListRowHeight, 36)
        .padding(16)
    }

    private var pageHeader: some View {
        MainWindowPageHeader(
            title: category?.title ?? L10n("Automations"),
            systemImage: AutomationCategory.all.symbol
        ) {
            if sharedSidebar.collapsed { createButton }
            if local && scheduling.isLoadingAutomations { ProgressView().controlSize(.small) }
            if sharedSidebar.collapsed { refreshButton }
        }
    }

    private var createButton: some View {
        Button { showsCreationHelp = true } label: {
            Label(L10n("创建自动化"), systemImage: "plus").labelStyle(.iconOnly)
        }
            .buttonStyle(.corptieAction)
            .disabled(!devices.contains { $0.route.ready })
            .conversationCard(isPresented: $showsCreationHelp) {
                creationHelpPopover
            }
            .accessibilityIdentifier("automations.create")
    }

    private var refreshButton: some View {
        Button {
            Task { await refresh() }
        } label: {
            Label(L10n("Refresh"), systemImage: "arrow.clockwise")
                .labelStyle(.iconOnly)
                .frame(width: 28, height: 28)
        }
        .buttonStyle(.corptieInline)
        .disabled(!devices.contains { $0.route.ready })
        .help(L10n("Refresh"))
        .accessibilityIdentifier("automations.refresh")
    }

    private var creationHelpPopover: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(L10n("选择承载自动化的会话")).font(.headline)
            Text(L10n("在会话输入区的更多菜单中创建定时或条件触发任务。结果会保留在对应会话中。"))
            Button(L10n("前往工作台选择会话")) {
                showsCreationHelp = false
                router.selectTab(.console)
            }
            .buttonStyle(.corptieAction)
        }.padding(20).frame(width: 320)
    }

    @ViewBuilder
    private var content: some View {
        if visibleAutomations.isEmpty && ((local && scheduling.isLoadingAutomations) || pages.values.contains { $0.request != nil }) {
            ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if visibleAutomations.isEmpty {
            ContentUnavailableView {
                Label(L10n(scheduling.automations.isEmpty ? "No Automations" : "No matching Automations"),
                      systemImage: "bolt.badge.clock")
                    .font(WorkbenchTypography.font(for: .cardTitle))
            } description: {
                Text(L10n(scheduling.automations.isEmpty
                    ? "Create an Automation from a Session’s message composer."
                    : "Tasks in this category will appear here."))
                    .font(WorkbenchTypography.font(for: .help))
            } actions: {
                if category != .history && !scheduling.automations.isEmpty {
                    Button(L10n("查看执行历史")) { category = .history; searchText = "" }
                        .buttonStyle(.corptieAction)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVGrid(
                        columns: showsCards
                            ? [GridItem(.adaptive(minimum: 340, maximum: 520), spacing: 12, alignment: .top)]
                            : [GridItem(.flexible(), alignment: .top)],
                        alignment: .leading,
                        spacing: 12
                    ) {
                        ForEach(visibleAutomations) { row in
                            Group {
                            switch row {
                            case .device(let source, let item):
                                DeviceAutomationCard(source: source, item: item) { await load(source) }
                            case .local(let automation):
                                AutomationMutationCard(
                                automation: automation,
                                targetName: targetName(for: automation),
                                openTarget: { openTarget(automation) },
                                edit: { edit(automation) },
                                perform: { action in
                                    Task { await scheduling.performAutomationAction(action, task: automation) }
                                }, isList: !showsCards
                            )
                            }
                            }
                            .id(row.id)
                            .overlay {
                                if focusedAutomationID == row.id {
                                    RoundedRectangle(cornerRadius: 14).fill(Color.accentColor.opacity(0.12))
                                        .allowsHitTesting(false)
                                }
                            }
                        }
                    }
                    .padding(16)
                }
                .onChange(of: focusRevision, initial: true) { _, _ in
                    guard let focusedAutomationID else { return }
                    proxy.scrollTo(focusedAutomationID, anchor: .center)
                }
            }

        }
    }

    private func focusPendingAutomation() {
        guard let id = router.pendingAutomationId else { return }
        if let link = ClientWorkspaceScope.parse(id) {
            guard let source = remotes.first(where: { $0.route.scope == link.scope }), directory.canUse(source),
                  var state = pages[link.scope.key], state.request == nil, state.error == nil else { return }
            if state.cursor != nil, let preview = router.automationPreview,
               preview.id == link.resource, !state.items.contains(where: { $0.id == preview.id }) {
                state.items.insert(preview, at: 0)
                pages[link.scope.key] = state
                updateVisibleAutomations()
            }
            guard let item = state.items.first(where: { $0.id == link.resource }) else { return }
            category = matches(item, category: .all) ? .all : .history
        } else {
            guard local, scheduling.automations.contains(where: { $0.id == id }) else { return }
            category = tasks(in: .history).contains(where: { $0.id == id }) ? .history : .all
        }
        searchText = ""
        focusedAutomationID = id
        focusRevision += 1
        router.consumeAutomation(id)
    }

    private func targetName(for automation: ScheduledSessionTask) -> String {
        targets[automation.logicalSessionId]?.title ?? automation.logicalSessionId
    }

    private func targetSession(for automation: ScheduledSessionTask) -> TaskSession? {
        guard let target = targets[automation.logicalSessionId],
              let session = backendClient.appState.session(target.sessionID),
              session.archived != true,
              (session.external?.logicalSessionId ?? session.id) == automation.logicalSessionId else { return nil }
        return session
    }

    private func edit(_ automation: ScheduledSessionTask) {
        guard targetSession(for: automation) != nil else {
            router.navigationError = L10n("The target Logical Session is unavailable.")
            return
        }
        editingAutomation = automation
    }

    private func openTarget(_ automation: ScheduledSessionTask) {
        guard let session = targetSession(for: automation) else {
            router.navigationError = L10n("The target Logical Session is unavailable.")
            return
        }
        router.openSession(session.id, source: .userSelection)
    }
}

// The mutation publisher affects only the matching visible card, not the
// whole grid, its filtering or its other rows.
private struct AutomationMutationCard: View {
    let automation: ScheduledSessionTask
    let targetName: String
    let openTarget: () -> Void
    let edit: () -> Void
    let perform: (ScheduledSessionTaskAction) -> Void
    let isList: Bool
    @State private var isMutating = false

    var body: some View {
        AutomationCard(automation: automation, targetName: targetName, isMutating: isMutating,
                       openTarget: openTarget, edit: edit, perform: perform, isList: isList)
            .onReceive(BackendClient.shared.sessionCommandController.$scheduledTaskMutationIds
                .map { $0.contains(automation.id) }.removeDuplicates()) { isMutating = $0 }
    }
}

private struct AutomationCard: View {
    let automation: ScheduledSessionTask
    let targetName: String
    let isMutating: Bool
    let openTarget: () -> Void
    let edit: () -> Void
    let perform: (ScheduledSessionTaskAction) -> Void
    @State private var historyExpanded = false
    @State private var historyRows: [ScheduledSessionRun] = []
    @State private var historyError: String?
    @State private var isShowingDetails = false

    var isList = false

    var body: some View {
        Group {
            if isList { listBody }
            else { cardBody }
        }
    }

    private var cardBody: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top) {
                Text(automation.name)
                    .font(WorkbenchTypography.font(for: .cardTitle))
                    .lineLimit(2)
                Spacer()
                statusBadge
            }

            Button(action: openTarget) {
                Label(targetName, systemImage: "bubble.left.and.bubble.right")
                    .lineLimit(1)
            }
            .buttonStyle(.corptieLink)
            .font(WorkbenchTypography.font(for: .help))

            HStack(spacing: 8) {
                Label(triggerLabel, systemImage: "bolt.badge.clock")
                    .lineLimit(1)
                Spacer(minLength: 4)
                if automation.scheduleType.hasPredictableNextRun,
                   let nextRunLabel = optionalDateLabel(automation.nextRunAt) {
                    Label(nextRunLabel, systemImage: "calendar")
                        .lineLimit(1)
                }
            }
            .font(WorkbenchTypography.font(for: .metadata))
            .foregroundStyle(.secondary)

            Text(automation.message)
                .font(WorkbenchTypography.font(for: .body))
                .foregroundStyle(.secondary)
                .lineLimit(2)
                .textSelection(.enabled)

            if isShowingDetails { details }

            Divider()
            HStack(spacing: 8) {
                Button {
                    isShowingDetails.toggle()
                } label: {
                    Label(
                        L10n("详情"),
                        systemImage: isShowingDetails ? "chevron.up" : "chevron.down"
                    )
                }
                .buttonStyle(.corptieInline)

                Spacer(minLength: 4)
                compactActionButton(L10n("Edit"), systemImage: "pencil", action: edit)
                    .disabled(!automation.status.permitsEditing
                        || ![ScheduledSessionScheduleType.once, .interval].contains(automation.scheduleType))
                if automation.lastErrorCode == "AUTOMATION_TAKEOVER_REQUIRED" && automation.status.permitsResume {
                    Button(L10n("接管并恢复")) { perform(.takeover) }.buttonStyle(.corptieAction)
                } else if automation.status.permitsResume {
                    compactActionButton(L10n("Retry"), systemImage: "arrow.clockwise") { perform(.retry) }
                }
                compactActionButton(L10n("Run Now"), systemImage: "play.fill") { perform(.runNow) }
                    .disabled(!automation.status.permitsRunNow)
                compactActionButton(L10n("Cancel"), systemImage: "xmark", role: .destructive) { perform(.cancel) }
                    .disabled(!automation.status.permitsCancel)
                if isMutating { ProgressView().controlSize(.mini) }
            }
            .disabled(isMutating || automation.operationsDisabledReason != nil)
        }
        .padding(12)
        .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 11))
    }

    private var listBody: some View {
        VStack(alignment: .leading, spacing: 12) {
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .top, spacing: 16) {
                    listIdentity.frame(minWidth: 200, maxWidth: .infinity, alignment: .leading)
                    triggerSummary.frame(width: 210, alignment: .leading)
                    statusBadge
                    listActions
                }
                VStack(alignment: .leading, spacing: 12) {
                    listIdentity
                    triggerSummary
                    HStack { statusBadge; Spacer(); listActions }
                }
            }
            if isShowingDetails { Divider(); details }
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .overlay(alignment: .bottom) { Divider() }
        .controlSize(.small)
    }

    private var listIdentity: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(automation.name).font(WorkbenchTypography.font(for: .cardTitle))
                .lineLimit(2).help(automation.name)
            Button(action: openTarget) {
                Label(targetName, systemImage: "bubble.left.and.bubble.right").lineLimit(1)
            }.buttonStyle(.corptieLink).font(WorkbenchTypography.font(for: .help))
        }
    }

    private var triggerSummary: some View {
        VStack(alignment: .leading, spacing: 6) {
            Label(triggerLabel, systemImage: "bolt.badge.clock")
            if automation.scheduleType.hasPredictableNextRun, let next = optionalDateLabel(automation.nextRunAt) {
                Text("\(L10n("下次执行"))：\(next)")
            } else if let last = optionalDateLabel(automation.lastRunAt) {
                Text("\(L10n("最近执行"))：\(last)")
            }
        }.font(WorkbenchTypography.font(for: .metadata)).foregroundStyle(.secondary)
    }

    private var listActions: some View {
        HStack {
            Button(L10n("详情")) { isShowingDetails.toggle() }.buttonStyle(.corptieAction)
            Menu {
                Button(L10n("Edit"), action: edit)
                    .disabled(!automation.status.permitsEditing || ![ScheduledSessionScheduleType.once, .interval].contains(automation.scheduleType))
                if automation.lastErrorCode == "AUTOMATION_TAKEOVER_REQUIRED" && automation.status.permitsResume {
                    Button(L10n("接管并恢复")) { perform(.takeover) }
                } else if automation.status.permitsResume { Button(L10n("Retry")) { perform(.retry) } }
                Button(L10n("Run Now")) { perform(.runNow) }.disabled(!automation.status.permitsRunNow)
                Button(L10n("Cancel"), role: .destructive) { perform(.cancel) }.disabled(!automation.status.permitsCancel)
            } label: { Image(systemName: "ellipsis").frame(width: 28, height: 24) }
            .corptieIconMenuStyle()
            .accessibilityLabel(L10n("更多"))
            if isMutating { ProgressView().controlSize(.small) }
        }.disabled(isMutating || automation.operationsDisabledReason != nil)
            .help(automation.operationsDisabledReason ?? "")
    }

    @ViewBuilder
    private var details: some View {
        VStack(alignment: .leading, spacing: 8) {
            LazyVGrid(columns: Array(repeating: GridItem(.flexible(), alignment: .leading), count: 2), spacing: 8) {
                metric(L10n("创建时间"), dateLabel(automation.createdAt), "calendar.badge.plus")
                metric(L10n("上次执行时间"), dateLabel(automation.lastRunAt), "clock.arrow.circlepath")
                if automation.scheduleType.hasPredictableNextRun {
                    metric(L10n("预计下次执行时间"), dateLabel(automation.nextRunAt), "calendar")
                }
                metric(L10n("过期时间"), automation.expiresAt.map { dateLabel($0) }
                    ?? (automation.scheduleType == .interval ? L10n("永久循环") : L10n("不过期")), "calendar.badge.exclamationmark")
            }

            Label(
                L10nFormat(
                    "Times use system time zone: %@",
                    ScheduledSessionManagementTimeFormatting.timeZoneLabel()
                ),
                systemImage: "globe"
            )
            .font(WorkbenchTypography.font(for: .metadata))
            .foregroundStyle(.secondary)

            HStack(spacing: 12) {
                metric(L10n("Last Result"), automation.lastRunStatus.map { AutomationPresentation.status($0.rawValue) } ?? L10n("Not run"), "checklist")
                metric(L10n("Risk"), automation.risk?.level ?? "minimal", "shield")
            }

            Text(automation.risk?.summary ?? L10n("Local-only actions; remote writes and destructive operations are disabled."))
                .font(WorkbenchTypography.font(for: .metadata))
                .foregroundStyle(.secondary)

            if !automation.actions.isEmpty {
                HStack(spacing: 6) {
                    ForEach(Array(automation.actions.enumerated()), id: \.offset) { _, action in
                        Text(action.type)
                            .font(WorkbenchTypography.font(for: .technical))
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(Color.accentColor.opacity(0.1), in: Capsule())
                    }
                }
            }

            if (automation.historyCount ?? automation.runs.count) > 0 {
                DisclosureGroup(L10nFormat("Run History (%lld)", min(100, automation.historyCount ?? automation.runs.count)), isExpanded: $historyExpanded) {
                    VStack(spacing: 8) {
                        if let historyError { Text(historyError) }
                        ForEach(automation.historyCount == nil ? automation.runs : historyRows) { run in AutomationRunRow(run: run) }
                    }
                    .padding(.top, 8)
                }
                .task(id: "\(automation.id)|\(automation.resourceVersion)|\(historyExpanded)") {
                    guard historyExpanded, automation.historyCount != nil else { return }
                    do {
                        let rows = try await ScheduledTaskAPI.history(for: automation.id, baseURL: BackendClient.shared.baseURL)
                        guard !Task.isCancelled else { return }
                        historyRows = rows
                        historyError = nil
                    } catch {
                        ClientFailureDiagnostics.log(error, operation: "AutomationsView." + #function)
                        if !Task.isCancelled { historyError = error.localizedDescription }
                    }
                }
                .font(WorkbenchTypography.font(for: .help).weight(.semibold))
            }

            Text("misfire: \(automation.policy?.misfire ?? automation.missedPolicy.rawValue)")
                .font(WorkbenchTypography.font(for: .technical))
                .foregroundStyle(.secondary)
        }
    }

    private var statusBadge: some View {
        Text(automation.presentationStatusText)
            .font(WorkbenchTypography.font(for: .help).weight(.semibold))
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(automation.statusTint.opacity(0.13), in: Capsule())
            .foregroundStyle(automation.statusTint)
    }

    private var triggerLabel: String {
        guard let trigger = automation.trigger else { return AutomationPresentation.trigger(automation.scheduleType.rawValue) }
        if trigger.type == "interval", let seconds = trigger.intervalSeconds { return L10nFormat("Every %lld seconds", seconds) }
        if trigger.type == "after", let seconds = trigger.delaySeconds { return L10nFormat("After %lld seconds", seconds) }
        return AutomationPresentation.trigger(trigger.type)
    }

    private func metric(_ label: String, _ value: String, _ image: String) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Label(label, systemImage: image).font(WorkbenchTypography.font(for: .metadata)).foregroundStyle(.secondary)
            Text(value).font(WorkbenchTypography.font(for: .body)).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func dateLabel(_ value: String?) -> String {
        optionalDateLabel(value) ?? L10n("None")
    }

    private func optionalDateLabel(_ value: String?) -> String? {
        ScheduledSessionManagementTimeFormatting.string(
            from: value,
            locale: AppLanguageController.shared.locale
        )
    }

    private func compactActionButton(
        _ title: String,
        systemImage: String,
        role: ButtonRole? = nil,
        action: @escaping () -> Void
    ) -> some View {
        Button(role: role, action: action) {
            Image(systemName: systemImage)
                .frame(width: 28, height: 28)
        }
        .buttonStyle(.corptieInline)
        .help(title)
        .accessibilityLabel(title)
    }
}

private struct AutomationRunRow: View {
    let run: ScheduledSessionRun

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack {
                Text(AutomationPresentation.status(run.status.rawValue)).font(WorkbenchTypography.font(for: .body).weight(.semibold))
                Spacer()
                Text(ScheduledSessionManagementTimeFormatting.string(from: run.scheduledFor, locale: AppLanguageController.shared.locale) ?? run.scheduledFor).font(WorkbenchTypography.font(for: .metadata)).foregroundStyle(.secondary)
            }
            if let bindingId = run.bindingId {
                Text("binding \(bindingId) · routing v\(run.routingVersion ?? 0)")
                    .font(WorkbenchTypography.font(for: .technical)).foregroundStyle(.secondary).textSelection(.enabled)
            }
            ForEach(Array((run.stages ?? []).enumerated()), id: \.offset) { _, stage in
                HStack(spacing: 6) {
                    Image(systemName: stage.status == "completed" ? "checkmark.circle.fill" : "circle.dashed")
                    Text(stage.name)
                    Spacer()
                    Text(AutomationPresentation.status(stage.status))
                }
                .font(WorkbenchTypography.font(for: .metadata))
                .foregroundStyle(stage.status == "completed" ? Color.green : Color.secondary)
            }
            if let error = run.errorMessage {
                Text([run.errorCode, error].compactMap { $0 }.joined(separator: " · "))
                    .font(WorkbenchTypography.font(for: .metadata)).foregroundStyle(.red).textSelection(.enabled)
            }
        }
        .padding(8)
        .background(Color.primary.opacity(0.025), in: RoundedRectangle(cornerRadius: 8))
    }
}

private extension ScheduledSessionTask {
    @MainActor var presentationStatusText: String {
        switch status {
        case .active: L10n("生效中")
        case .cancelled: L10n("已取消")
        case .completed: L10n("已完成")
        case .expired: L10n("已过期")
        case .error: L10n("异常")
        default: L10n("异常")
        }
    }

    var statusTint: Color {
        switch status {
        case .active: .blue
        case .cancelled: .secondary
        case .completed: .green
        case .expired: .orange
        case .error: .red
        default: .red
        }
    }
}

@MainActor
enum AutomationPresentation {
    static func status(_ value: String) -> String {
        switch value {
        case "claimed": L10n("Claimed")
        case "queued": L10n("Queued")
        case "running": L10n("Running")
        case "completed": L10n("Completed")
        case "failed": L10n("Failed")
        case "cancelled": L10n("Cancelled")
        case "skipped": L10n("Skipped")
        case "missed": L10n("Missed")
        case "retry_wait": L10n("Waiting to retry")
        default: value
        }
    }

    static func trigger(_ value: String) -> String {
        switch value {
        case "at", "once": L10n("One time")
        case "after": L10n("After a delay")
        case "interval": L10n("Interval")
        case "process", "processExit": L10n("Process exit")
        case "condition": L10n("Condition")
        default: value
        }
    }
}
