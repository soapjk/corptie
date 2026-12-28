import SwiftUI
import CorptieClientCore
import CorptieConversation

private extension View {
    @ViewBuilder func phoneSessionCard(_ enabled: Bool, radius: CGFloat = 19) -> some View {
        if enabled {
            // Clip the entire group, including row feedback and swipe actions.
            background(Color(uiColor: .secondarySystemGroupedBackground))
                .clipShape(RoundedRectangle(cornerRadius: radius))
        } else {
            self
        }
    }
}

struct PadAddIcon: View {
    var body: some View {
        Image(systemName: "plus").font(.title3)
            .foregroundStyle(Color(uiColor: .systemBackground))
            .frame(width: 44, height: 44).background(Color.primary, in: Circle())
    }
}

/// One inventory, cursor set, command journal and conversation cache per authenticated device.
/// The merged outline only stores references. Raw IDs never leave their owning workspace.
@MainActor @Observable
final class PadOutlineDevice: Identifiable {
    let id = UUID()
    var device: PadWorkspaceDevice
    let connection: PadConnection
    let workspace: PadWorkspace
    let controls: PadControlStore
    let avatars: PadProjectAvatarStore
    @ObservationIgnored lazy var images = PadMessageImageStore()
    @ObservationIgnored lazy var details = ConversationDetailPresentationRepository()
    let directoryOnly: ClientSharedHost?
    let gatewayScope: String
    var expandedParents = Set<String>()
    var fullyExpanded = Set<String>()
    var fullBotGroups = Set<BotChatKey>()
    var entityRoute: PadEntityRoute?
    var controlTab: PadTab?
    var retry = 0
    var failure: String?
    var loading = false
    var rows = PadDeviceRows()
    var archived: [ClientSession] = []
    var archiveLoaded = false
    var isPrimary: Bool { device.route == .current }
    var remoteIssue: String? {
        connection.remoteDeviceIssue(reconnectFailed: workspace.realtimeReconnectFailed, loading: loading,
                                     directoryOnly: directoryOnly != nil, failure: failure)
    }

    func relayStatus(for device: PadWorkspaceDevice, via gateway: PadConnection) -> PadDeviceStatus? {
        connection.relayStatus(for: device, via: gateway, workspace: workspace)
    }

    func retryRemote() {
        guard remoteIssue != nil else { return }
        if connection.connected {
            workspace.prepareForegroundRealtime()
            connection.retryRealtimeRecovery()
        } else {
            // Re-read the directory or restore the pairing on its existing route.
            loading = true
            retry += 1
        }
    }
    var ready: Bool {
        directoryOnly == nil && connection.canWriteWorkspace &&
            failure == nil && !workspace.realtimeReconnectFailed
    }
    func key(_ id: String) -> String { PadProjectOrder.key(device.id, id) }
    var titleDevice: ProjectTitleDevice {
        if !connection.supportsHostManagement, let host = device.relayGrant {
            let icon = host.deviceIcon ?? connection.currentHostIcon
            return .init(id: device.id, icon: icon, name: PadManagedDevice.displayName(host.name, icon: icon))
        }
        return connection.projectTitleDevice
    }

    init(device: PadWorkspaceDevice, gateway: PadConnection, primary: PadWorkspace,
         controls: PadControlStore, avatars: PadProjectAvatarStore, viaRelay: ClientSharedHost? = nil) {
        self.device = device
        gatewayScope = gateway.automationNotificationScope
        if device.route == .current {
            connection = gateway
            workspace = primary
            self.controls = controls
            self.avatars = avatars
            directoryOnly = nil
            return
        }
        workspace = PadWorkspace()
        self.avatars = PadProjectAvatarStore()
        if case .cloud(let registration) = device.route {
            connection = gateway.cloudHosts[registration] ?? PadConnection(additionalHost: true)
            directoryOnly = nil
        } else if case .paired(let id, _) = device.route, viaRelay == nil {
            connection = PadPairedHosts.shared.session(id: id, address: device.name)
            directoryOnly = nil
        } else {
            let host: ClientSharedHost
            if case .relay(let relay) = device.route { host = relay }
            else if let viaRelay { host = viaRelay }
            else { preconditionFailure("Missing relay host") }
            connection = PadConnection(gateway: gateway, host: host)
            directoryOnly = host.canOperate ? nil : host
        }
        self.controls = PadControlStore(worktrees: PadWorktreeStore(notifications: connection.operationNotifications))
    }

    func matches(_ device: PadWorkspaceDevice, gateway: PadConnection) -> Bool {
        if case .cloud(let registration) = device.route, gateway.cloudHosts[registration] !== connection { return false }
        return gatewayScope == gateway.automationNotificationScope &&
        self.device.sessionPageKey(gateway: gatewayScope, archived: false) ==
            device.sessionPageKey(gateway: gatewayScope, archived: false)
    }
}

@MainActor @Observable
final class PadWorkbench {
    let columnWidth = PadWorkspaceColumnWidth()
    var devices: [PadOutlineDevice] = []
    var compactPath: [CompactWorkspacePage] = []
    var creationFocus = PadCreationFocus()
    var selected: PadOutlineDevice?
    var last: PadOutlineDevice?
    var feedback: PadBriefFeedback?
    var order = PadProjectOrder()
    private var orderKey = ""

    func contains(_ source: PadOutlineDevice) -> Bool { devices.contains { $0 === source } }

    var devicesByID: [String: PadOutlineDevice] {
        Dictionary(uniqueKeysWithValues: devices.lazy.map { ($0.device.id, $0) })
    }

    func update(_ visible: [PadWorkspaceDevice], gateway: PadConnection, primary: PadWorkspace,
                controls: PadControlStore, avatars: PadProjectAvatarStore) {
        let scope = "corptie.mobile.projectOrder." + gateway.automationNotificationScope
        if scope != orderKey {
            orderKey = scope
            order = PadProjectOrder(UserDefaults.standard.stringArray(forKey: scope) ?? [])
        }
        let current = devicesByID
        let next = visible.map { device in
            if let old = current[device.id], old.matches(device, gateway: gateway) {
                if device != old.device { old.device = device }
                return old
            }
            return PadOutlineDevice(device: device, gateway: gateway, primary: primary, controls: controls, avatars: avatars)
        }
        for source in devices where !next.contains(where: { $0 === source }) {
            retire(source)
        }
        devices = next
    }

    private func retire(_ source: PadOutlineDevice) {
        feedback = nil
        if creationFocus.expansion?.device == source.id { creationFocus = PadCreationFocus() }
        if selected === source { selected = nil }
        if last === source { last = nil }
        source.workspace.cleanup.cancelUnsent()
        source.workspace.cleanupScope = nil
        source.workspace.selection = nil
        if !source.isPrimary { source.controls.pause() }
    }

    func relay(_ host: ClientSharedHost, replacing source: PadOutlineDevice, gateway: PadConnection) {
        guard let index = devices.firstIndex(where: { $0 === source }),
              source.gatewayScope == gateway.automationNotificationScope,
              gateway.sharedHosts.contains(where: host.sameRoute) else { return }
        retire(source)
        devices[index] = PadOutlineDevice(device: source.device, gateway: gateway, primary: source.workspace,
            controls: source.controls, avatars: source.avatars, viaRelay: host)
    }

    func remember(_ ids: [String]) {
        let count = order.ids.count
        order.include(ids)
        if count != order.ids.count { UserDefaults.standard.set(order.ids, forKey: orderKey) }
    }

    func move(_ sources: [String], before target: String?, visible: [String]) {
        order.move(sources, before: target, visible: visible)
        UserDefaults.standard.set(order.ids, forKey: orderKey)
    }

    func source(for device: PadConnection) -> PadOutlineDevice? {
        devices.first { $0.connection === device } ?? devices.first {
            $0.device.id == PadWorkspaceDevice.key(device.serverID) &&
            $0.connection.automationNotificationScope == device.automationNotificationScope && $0.directoryOnly == nil
        }
    }
}

struct PadDeviceRuntime: View {
    let source: PadOutlineDevice
    let gateway: PadConnection
    let workbench: PadWorkbench
    @Environment(\.scenePhase) private var scenePhase
    private var connection: PadConnection { source.connection }
    private var workspace: PadWorkspace { source.workspace }

    var body: some View {
        Color.clear.frame(width: 0, height: 0)
            .task(id: source.retry) {
                source.failure = nil
                if let host = source.directoryOnly {
                    await loadDirectory(host)
                } else if case .paired(_, let relay) = source.device.route, connection.supportsHostManagement {
                    source.loading = true
                    defer { source.loading = false }
                    await connection.connectIfNeeded()
                    guard !Task.isCancelled, !connection.connected else { return }
                    if connection.lanRouteUnreachable, let relay {
                        workbench.relay(relay, replacing: source, gateway: gateway)
                    } else {
                        source.failure = connection.lanRouteUnreachable ? PadL10n("暂时无法连接") : connection.lanConnectionNotice
                    }
                }
            }
            .task(id: connection.inventoryScope) {
                if !connection.connected, source.directoryOnly == nil { await workspace.restoreInventory(connection) }
            }
            .task(id: connection.connected) {
                guard connection.connected else { return }
                source.failure = nil
                await connection.monitorNetwork()
            }
            .task(id: [String(connection.recoveryRevision), String(connection.connected), String(source.retry)]) {
                guard connection.connected, connection.networkAvailable, connection.recoveryBlockedMessage == nil else { return }
                await workspace.runRealtime(connection, ownsGlobalNotifications: false)
            }
            .task(id: scenePhase == .active ? workspace.reconciliationKey(connection) : nil) {
                if scenePhase == .active, connection.connected { await workspace.reconcileAutomatically(connection) }
            }
            .onChange(of: workspace.deliveryKey(connection), initial: true) {
                if connection.connected { workspace.scheduleMessageDelivery(connection) }
            }
            .onChange(of: scenePhase) {
                workspace.messageDeliverySceneChanged(active: scenePhase == .active, connection: connection)
                if scenePhase == .active {
                    connection.recoverOnForeground()
                }
                else { source.controls.pause(); workspace.cleanup.cancelUnsent() }
            }
            .onChange(of: workspace.controlRevision) {
                if !workspace.controlPages.isEmpty { source.controls.apply(workspace.controlPages) }
                else if let snapshot = workspace.directControlSnapshot { source.controls.apply(snapshot) }
            }
    }

    private func loadDirectory(_ host: ClientSharedHost) async {
        source.loading = true
        defer { source.loading = false }
        do {
            let api = ClientInventory(transport: try await gateway.transport().readOnlyTransport(to: host))
            var projects: [ClientProject] = []
            var cursor: String?
            var seen = Set<String>()
            repeat {
                let page = try await api.projects(cursor: cursor)
                try Task.checkCancellation()
                projects += page.items
                cursor = page.nextCursor
                if let cursor, !seen.insert(cursor).inserted { throw ClientConnectionError.invalidResponse }
            } while cursor != nil
            guard source.gatewayScope == gateway.automationNotificationScope,
                  gateway.sharedHosts.contains(where: host.sameRoute) else { return }
            workspace.projects = PadWorkspace.merge([], projects)
        } catch {
            if !Task.isCancelled { source.failure = PadConnection.explain(error) }
        }
    }
}

private struct PadDeviceProjection: View {
    let source: PadOutlineDevice
    let primary: PadWorkspace
    let active: Bool
    let sort: PadOutlineSort
    let search: String
    let archive: Bool
    let focused: ClientProject?
    @Binding var expandedProjectIDs: Set<String>
    @State private var revealedSelection: String?
    @State private var appliedInput: Input?
    private var workspace: PadWorkspace { source.workspace }
    private var connection: PadConnection { source.connection }

    private struct Input: Equatable {
        let projects: [ClientProject]
        let roleIDs: [String]
        let focusedProjectID: String?
        let tasks: [ClientWorkerSession]
        let outlineRevision: Int
        let archived: [ClientSession]
        let parents: Set<String>
        let cleanup: UInt64
        let creating: Set<String>
        let sort: PadOutlineSort
        let query: String
        let archive: Bool
    }

    // The inventory drives the outline. A navigation transition only changes
    // interaction and animation, never the identity or contents of the rows.
    private var input: Input {
        let pending = Set(primary.creations.compactMap { item -> String? in
            guard item.connection.automationNotificationScope == connection.automationNotificationScope, item.matchesDevice, item.phase != .ready else { return nil }
            return item.receipt?.sessionID
        })
        return Input(projects: workspace.projects, roleIDs: source.controls.roleIDs, focusedProjectID: focused?.id,
            tasks: workspace.tasks, outlineRevision: workspace.outlineRevision,
            archived: source.archived, parents: source.expandedParents, cleanup: workspace.cleanup.revision,
            creating: pending, sort: sort, query: search, archive: archive)
    }

    var body: some View {
        Color.clear.frame(width: 0, height: 0)
            .onChange(of: connection.inventoryScope, initial: true) { _, scope in
                workspace.botExpansion.bind(to: scope)
            }
            .onChange(of: input, initial: true) { previous, input in
                // NavigationStack can run the initial callback again on pop.
                if previous.outlineRevision == input.outlineRevision, appliedInput == input { return }
                appliedInput = input
                workspace.prepareTaskChildrenScope(connection)
                if !source.isPrimary { primary.retireSyncedCreations(remote: workspace, connection: connection) }
                let next = PadDeviceRows(workspace: workspace, sort: sort, searchText: search,
                    showingArchived: archive, archivedSessions: source.archived,
                    focusedProject: focused,
                    expandedParentIDs: source.expandedParents, creatingSessionIDs: input.creating, roleIDs: input.roleIDs)
                // Only a live activity reorder should leave the absolute offset
                // unchanged. Inserts, removals and navigation need native anchoring.
                if active, sort == .updated, previous.sort == sort,
                   previous.outlineRevision != input.outlineRevision,
                   previous.parents == input.parents, previous.query == input.query, previous.archive == input.archive,
                   next.isActivityReorder(of: source.rows) {
                    var transaction = Transaction(animation: nil)
                    transaction.scrollContentOffsetAdjustmentBehavior = .disabled
                    withTransaction(transaction) { source.rows = next }
                } else {
                    source.rows = next
                }
                if active { revealSelectedChild() }
            }
            .onChange(of: active) { _, visible in
                if visible { revealSelectedChild() }
            }
            .onChange(of: workspace.selection) { _, _ in
                revealedSelection = nil
                if active { revealSelectedChild() }
            }
            .task(id: archive && active && source.ready ? workspace.tasks.lazy.filter(\.archived).count : nil) {
                guard archive, active, source.ready else { return }
                source.archiveLoaded = false
                await connection.perform(independent: true) {
                    let api = ClientInventory(transport: try await connection.transport())
                    var cursor: String?
                    var result: [ClientSession] = []
                    var seen = Set<String>()
                    repeat {
                        let page = try await api.sessions(cursor: cursor, archived: true)
                        try Task.checkCancellation()
                        result += page.items
                        cursor = page.nextCursor
                        if let cursor, !seen.insert(cursor).inserted { throw ClientConnectionError.invalidResponse }
                    } while cursor != nil
                    source.archived = PadWorkspace.merge([], result)
                    source.archiveLoaded = true
                }
            }
    }

    private func revealSelectedChild() {
        guard connection.showsCurrentDevice, let selected = workspace.selection,
              selected != revealedSelection,
              let workerSessionID = workspace.sessionsByID[selected]?.workerSessionId,
              let child = workspace.tasks.first(where: { $0.id == workerSessionID }) else { return }
        revealedSelection = selected
        guard let parent = workspace.parentTask(of: child)?.id else { return }
        expandedProjectIDs.insert(source.key(child.projectId))
        source.fullyExpanded.insert(child.projectId)
        source.expandedParents.insert(parent)
        if let parentTask = workspace.tasks.first(where: { $0.id == parent }) {
            Task { await workspace.loadTaskChildren(parentTask, connection: connection) }
        }
    }
}

private struct PadOutlineItem<Value>: Identifiable {
    let id: String
    let source: PadOutlineDevice
    let value: Value
    @MainActor init(_ source: PadOutlineDevice, _ value: Value) where Value: Identifiable, Value.ID == String {
        self.id = source.key(value.id)
        self.source = source
        self.value = value
    }
}

/// Only the main host can interrupt the outline. Brief network changes during a
/// route switch should not push the project list down and immediately back up.
private struct PadPrimaryConnectionNotice: View {
    let connection: PadConnection
    let workspace: PadWorkspace
    var body: some View {
        if let notice = connection.connectionStatusNotice(reconnectFailed: workspace.realtimeReconnectFailed) {
            HStack {
                Label(PadL10n(notice), systemImage: "wifi.slash")
                Spacer(minLength: 8)
                if connection.networkAvailable, connection.recoveryBlockedMessage == nil {
                    Button("重试") { connection.retryRealtimeRecovery() }
                        .buttonStyle(.corptieInline)
                        .frame(minHeight: 44)
                        .accessibilityLabel("重新连接服务器")
                }
            }
            .font(.subheadline)
            .foregroundStyle(.red)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .background(Color(uiColor: .secondarySystemBackground), in: RoundedRectangle(cornerRadius: 8))
            .accessibilityIdentifier("server-connection-status")
        }
    }
}

struct PadRemoteDeviceNotice: View {
    let source: PadOutlineDevice

    var body: some View {
        if let issue = source.remoteIssue {
            HStack(spacing: 8) {
                Label {
                    Text(verbatim: "\(source.titleDevice.name) · \(issue)")
                } icon: {
                    Image(systemName: "exclamationmark.circle")
                }
                .font(.footnote).foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
                Button("重试") { source.retryRemote() }
                    .buttonStyle(.corptieInline)
                    .frame(minWidth: 44, minHeight: 44)
                    .accessibilityValue(source.titleDevice.name)
            }
            .accessibilityIdentifier("remote-device-issue-\(source.device.id)")
        }
    }
}

@MainActor private struct PadOutlineNotices {
    let primary: PadConnection
    let workbench: PadWorkbench

    var hosts: [PadConnection] {
        let others = workbench.devices.compactMap { source in
            source.isPrimary || source.directoryOnly != nil ? nil : source.connection
        }
        return ((primary.showsCurrentDevice ? [primary] : []) + others).filter { $0.connected && $0.recoveryBlockedMessage == nil }
    }

    var hasUnread: Bool {
        hosts.contains { host in
            let operations = host.operationNotifications
            return host.projectCommands().hasUnreadNotice || (operations.matches(host) && operations.hasUnread)
        }
    }
}

private struct PadMoreIndicator: ViewModifier {
    let deviceIssue: Bool

    func body(content: Content) -> some View {
        content.overlay(alignment: .topTrailing) {
            if deviceIssue {
                Image(systemName: "exclamationmark.circle.fill")
                    .font(.caption).foregroundStyle(.orange)
                    .accessibilityHidden(true).allowsHitTesting(false)
            }
        }
        .accessibilityHint(deviceIssue ? PadL10n("设备连接异常") : "")
    }
}

private struct PadOutlineNotificationCenter: View {
    let notices: PadOutlineNotices
    let open: (OperationNotificationEvent) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var localResult: OperationNotificationEvent?

    var body: some View {
        let groups = notices.hosts.map { host in
            let operations = host.operationNotifications
            return (host: host, scope: host.operationScope, history: operations.matches(host) ? operations.history : [])
        }.filter { !$0.history.isEmpty || $0.host.projectCommands().reviewNotice != nil }
        NavigationStack {
            List {
                ForEach(groups, id: \.scope) { group in
                    let host = group.host
                    Section(host.projectTitleDevice.name) {
                        commandReview(host)
                        let operations = host.operationNotifications
                        if operations.matches(host), host.operationScope == group.scope {
                            ForEach(group.history) { event in
                                Button {
                                    guard operations.matches(host), operations.result(event.id) == event else { return }
                                    if host === notices.primary, !host.additionalHost {
                                        open(event)
                                    } else {
                                        localResult = event
                                    }
                                } label: {
                                    VStack(alignment: .leading, spacing: 4) {
                                        Text(operationNotificationLabel(event.outcome.title)).font(.subheadline.bold())
                                        Text(operationNotificationLabel(operations.preferences.hideDetails
                                            ? event.category.title : event.name))
                                        if !operations.preferences.hideDetails, !event.summary.isEmpty {
                                            Text(event.summary).foregroundStyle(.secondary).lineLimit(3)
                                        }
                                        Text(event.occurredAt.formatted(date: .abbreviated, time: .shortened))
                                            .font(.caption).foregroundStyle(.secondary)
                                    }
                                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.corptieRow)
                                .accessibilityIdentifier("operation-history-\(event.id)")
                            }
                        }
                    }
                }
            }
            .overlay {
                if groups.isEmpty { ContentUnavailableView("暂无通知", systemImage: "bell") }
            }
            .navigationTitle("通知")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if groups.contains(where: { !$0.history.isEmpty }) {
                    ToolbarItem(placement: .topBarLeading) {
                        ClearAllButton {
                            let current = Set(notices.hosts.map(ObjectIdentifier.init))
                            for group in groups where current.contains(ObjectIdentifier(group.host)) {
                                let operations = group.host.operationNotifications
                                guard operations.matches(group.host) else { continue }
                                operations.clearHistory(group.history, expectedScope: group.scope)
                            }
                        }
                        .accessibilityIdentifier("outline-notifications-clear-all")
                    }
                    .sharedBackgroundVisibility(.hidden)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("完成") { dismiss() }.buttonStyle(.corptieInline)
                }
            }
            .onAppear {
                for group in groups {
                    let host = group.host
                    host.projectCommands().markNoticeRead()
                    let operations = host.operationNotifications
                    if operations.matches(host) {
                        operations.markRead()
                        operations.banner = nil
                    }
                }
            }
            .sheet(item: $localResult) { event in
                PadOperationResultView(event: event, showsDetails: false)
            }
        }
    }

    @ViewBuilder private func commandReview(_ host: PadConnection) -> some View {
        let commands = host.projectCommands()
        if let message = commands.reviewNotice {
            VStack(alignment: .leading, spacing: 6) {
                Text(message).textSelection(.enabled)
                if let request = commands.pending?.requestID, !commands.recoveryBlocked {
                    Button("核对") {
                        Task {
                            guard notices.hosts.contains(where: { $0 === host }), commands.pending?.requestID == request,
                                  host.canWriteWorkspace else { return }
                            await commands.reconcile(host)
                        }
                    }
                    .buttonStyle(.corptieInline)
                    .frame(minHeight: 44)
                    .disabled(commands.checking || !host.canWriteWorkspace)
                    .accessibilityIdentifier("review-pending-command")
                }
            }
        }
    }
}

struct PadProjectOutline: View {
    let connection: PadConnection
    let workspace: PadWorkspace
    @Bindable var workbench: PadWorkbench
    let isActive: Bool
    @Binding var expandedProjectIDs: Set<String>
    @Binding var isChatExpanded: Bool
    let showsPersistentSelection: Bool
    let openSession: (PadOutlineDevice, String) -> Void
    let openCreation: (PadOutlineDevice, ClientProject?, ClientWorkerSession?) -> Void
    let entity: (PadOutlineDevice, PadEntityRoute) -> Void
    let review: (PadOutlineDevice, ClientWorkerSession, String) -> Bool
    var focusedProject: ClientProject?
    let openAccount: () -> Void
    @AppStorage("corptie.mobile.projectOutlineSort") private var sortRaw = PadOutlineSort.initial.rawValue
    @AppStorage("corptie.mobile.projectOutlineView") private var viewMode = "groups"
    @State private var activeSwipeID: String?
    @State private var compactCounts = false
    @State private var activeDeviceBadge: Namespace.ID?
    @State private var isSearching = false
    @State private var searchText = ""
    @State private var showingArchived = false
    @State private var sustainedOutage = false
    @State private var pairing = false
    @State private var showingDeviceIssues = false
    @State private var showingNotifications = false
    @State private var showingAccount = false
    @State private var listPosition = ScrollPosition()
    @State private var scrollBeforeSearch: CGFloat?
    @State private var lastRestingOffset: CGFloat = 0
    @State private var selectedNotification: OperationNotificationEvent?
    @State private var creationDetails: PadConversationCreation?
    @State private var choosingBotHost = false
    @State private var botTarget: PadRoleCreationTarget?
    @State private var createdBot: (device: UUID, roleID: String)?
    @FocusState private var searchFocused: Bool
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    private var devices: [PadOutlineDevice] { workbench.devices }
    private var usesCards: Bool { isPhone && viewMode == "cards" }
    private var isFlat: Bool { viewMode == "tasks" || usesCards }
    private var phoneBackground: Color {
        Color(uiColor: viewMode == "tasks" ? .systemBackground : .systemGroupedBackground)
    }
    private var hostName: String { connection.connectedCloudMacName ?? connection.address }
    private var phoneFonts: PadPhoneTypography { PadPhoneTypography(dynamicTypeSize) }
    private var sort: PadOutlineSort { PadOutlineSort(rawValue: sortRaw) ?? .initial }
    private var hasSearch: Bool { !searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    private var isPhone: Bool { UIDevice.current.userInterfaceIdiom == .phone }
    private var creationSource: PadOutlineDevice? {
        if focusedProject != nil { return devices.first(where: \.isPrimary) }
        if let id = workbench.creationFocus.expansion?.device { return devices.first { $0.id == id } }
        if let selected = workbench.selected { return selected }
        return devices.first(where: \.ready)
    }
    private var canReorder: Bool { connection.canWriteWorkspace && sort == .standard && !showingArchived && !isSearching && focusedProject == nil }
    private var creationRows: [PadConversationCreation] {
        guard !showingArchived, !workspace.creations.isEmpty else { return [] }
        let query = searchText.trimmingCharacters(in: .whitespacesAndNewlines)
        return workspace.creations.filter { item in
            item.isVisible(on: connection) && workbench.source(for: item.connection) != nil &&
            (focusedProject == nil || item.task?.projectID == focusedProject?.id) &&
            (query.isEmpty || item.title.localizedCaseInsensitiveContains(query)
                || item.projectName?.localizedCaseInsensitiveContains(query) == true)
        }
    }

    private func openCreationRow(_ item: PadConversationCreation) {
        guard item.isVisible(on: connection), let target = workbench.source(for: item.connection) else { return }
        guard item.phase == .ready, let receipt = item.receipt else { creationDetails = item; return }
        openSession(target, receipt.sessionID)
    }

    var body: some View {
        ScrollViewReader { proxy in
            outlineList
                .onChange(of: createdBotAnchor) { _, anchor in
                    guard let anchor else { return }
                    proxy.scrollTo(anchor)
                    createdBot = nil
                }
        }
            .onGeometryChange(for: Bool.self) { $0.size.width < 350 } action: { compactCounts = $0 }
            .background {
                ForEach(devices) { source in
                    PadDeviceProjection(source: source, primary: workspace, active: isActive, sort: sort,
                        search: searchText, archive: showingArchived, focused: focusedProject, expandedProjectIDs: $expandedProjectIDs)
                }
            }
            .onChange(of: [sortRaw, viewMode, searchText, String(showingArchived)]) { activeSwipeID = nil }
            .safeAreaInset(edge: .top, spacing: 0) { outlineToolbar }
            .task(id: connection.networkAvailable) {
                sustainedOutage = false
                guard !connection.networkAvailable, !connection.additionalHost else { return }
                do { try await Task.sleep(for: .seconds(2)) } catch { return }
                sustainedOutage = !connection.networkAvailable
            }
            .sheet(isPresented: $showingDeviceIssues) {
                NavigationStack {
                    List {
                        ForEach(devices) { source in
                            if source.remoteIssue != nil { PadRemoteDeviceNotice(source: source) }
                        }
                    }
                    .overlay {
                        if !hasDeviceIssue {
                            ContentUnavailableView("暂无设备异常", systemImage: "desktopcomputer")
                        }
                    }
                    .navigationTitle("设备连接异常")
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar {
                        ToolbarItem(placement: .confirmationAction) {
                            Button("完成") { showingDeviceIssues = false }.buttonStyle(.corptieInline)
                        }
                    }
                }
            }
            .sheet(item: $creationDetails) { item in
                PadCreationProgress(item: item, primary: connection, workspace: workspace) {
                    creationDetails = nil
                    openCreationRow(item)
                }
            }
            .sheet(item: $botTarget) { target in
                PadRoleCreationSheet(target: target) { id, name in
                    guard let source = workbench.devices.first(where: { $0.connection === target.connection }),
                          target.matchesConnection else { return }
                    scrollBeforeSearch = nil
                    endSearch()
                    isChatExpanded = true
                    workbench.creationFocus.disclose(.bot(id), on: source.id, expanded: true)
                    createdBot = (source.id, id)
                    workbench.feedback = PadBriefFeedback(String(format: PadL10n("已创建「%@」"), name))
                }
            }
            .background(isPhone ? phoneBackground : WorkbenchCanvasSurface.color)
    }

    private func showsSelection(in source: PadOutlineDevice) -> Bool {
        showsPersistentSelection && (workbench.selected.map { $0 === source } ?? source.isPrimary)
    }

    private func items(_ source: PadOutlineDevice, _ row: PadOutlineRow.Content) -> some View {
        PadOutlineRow(source: source, content: row, compactCounts: compactCounts, isActive: isActive, viewMode: viewMode,
            hasSearch: hasSearch, showingArchived: showingArchived, activeSwipeID: $activeSwipeID,
            expandedProjectIDs: $expandedProjectIDs,
            showsPersistentSelection: showsSelection(in: source),
            onOpenSession: { openSession(source, $0) },
            onProjectExpansion: { id, expanded in
                if source.directoryOnly == nil {
                    workbench.creationFocus.disclose(.project(id), on: source.id, expanded: expanded)
                }
            },
            createTask: { openCreation(source, $0, nil) },
            createChild: { task in
                if let project = source.rows.projectsByID[task.projectId] { openCreation(source, project, task) }
            }, onEntityRoute: { entity(source, $0) }, reviewDeletion: { review(source, $0, $1) })
    }

    private var projects: [PadOutlineItem<ClientProject>] {
        let all = devices.flatMap { source in source.rows.orderedProjects.map { PadOutlineItem(source, $0) } }
        return workbench.order.ordered(all, by: sort, project: { $0.value },
            activity: { $0.source.rows.projectActivity[$0.value.id] })
    }

    private func workerRows() -> [PadOutlineItem<ClientSession>] {
        let all = devices.flatMap { source in
            source.rows.workerSessions.map { PadOutlineItem(source, $0) }
        }
        guard devices.count > 1, sort != .standard else { return all }
        // A child follows its parent even when timestamps interleave across devices.
        var children: [String: [PadOutlineItem<ClientSession>]] = [:]
        var roots: [PadOutlineItem<ClientSession>] = []
        for item in all {
            if item.source.rows.branches[item.value.id] != nil, let parent = item.value.parentLogicalSessionId {
                children[item.source.key(parent), default: []].append(item)
            } else { roots.append(item) }
        }
        let sorted = sort.ordered(roots, id: { $0.id }, title: { $0.value.title },
            sortAt: { $0.source.rows.sessionSortTime($0.value) }, pinned: { $0.value.pinned })
        guard !children.isEmpty else { return sorted }
        var result: [PadOutlineItem<ClientSession>] = []
        func append(_ row: PadOutlineItem<ClientSession>) {
            result.append(row)
            if let nested = children.removeValue(forKey: row.source.key(row.value.logicalSessionId ?? row.value.id)) {
                for child in nested { append(child) }
            }
        }
        for root in sorted { append(root) }
        return result
    }

    private var groups: some View {
        let rows = projects
        let visible = rows.map(\.id)
        let sections = ForEach(rows) { row in
            Section {
                projectSessions(row)
            } header: {
                items(row.source, .project(row.value))
                    .accessibilityActions {
                        if canReorder, let index = visible.firstIndex(of: row.id) {
                            if index > 0 {
                                Button("上移") { workbench.move([row.id], before: visible[index - 1], visible: visible) }
                            }
                            if index + 1 < visible.count {
                                Button("下移") {
                                    workbench.move([row.id], before: index + 2 < visible.count ? visible[index + 2] : nil,
                                                   visible: visible)
                                }
                            }
                        }
                    }
            }
        }
        return LazyVStack(alignment: .leading, spacing: 0) {
            if sort == .standard {
                sections.reorderable()
            } else {
                // A project is the drag unit in manual order. For automatic
                // ordering, expose each header and session as a separate lazy row.
                ForEach(subviews: sections) { row in row }
            }
        }
        .reorderContainer(for: PadOutlineItem<ClientProject>.self, isEnabled: canReorder) { difference in
            switch difference.destination.position {
            case .before(let target): workbench.move(difference.sources, before: target, visible: visible)
            case .end: workbench.move(difference.sources, before: nil, visible: visible)
            }
        }
        .phoneSessionCard(isPhone)
        .onChange(of: visible, initial: true) { _, ids in
            if canReorder { workbench.remember(ids) }
        }
    }

    @ViewBuilder private func projectSessions(_ row: PadOutlineItem<ClientProject>) -> some View {
        let source = row.source
        let projectID = row.value.id
        if (hasSearch || expandedProjectIDs.contains(row.id)), source.directoryOnly == nil,
           let group = source.rows.workersByProject[projectID] {
            let rows = group.rows(showsAll: source.fullyExpanded.contains(projectID) || hasSearch || showingArchived,
                                  selection: source.workspace.selection, unreadIDs: source.workspace.unreadSessionIDs)
            let selected = showsSelection(in: source) ? source.workspace.selection : nil
            ForEach(rows.items.enumerated(), id: \.element.id) { index, session in
                let next = rows.items.startIndex + index + 1
                let nextID = next < rows.items.endIndex ? rows.items[next].id : nil
                let depth = nextID.flatMap { source.rows.branches[$0]?.depth } ?? 0
                let separator = nextID.map { $0 != selected } ?? (isPhone && rows.hiddenCount > 0)
                items(source, .groupedWorker(session, separator, depth))
                    .padGroupGuide(phone: isPhone, last: next == rows.items.endIndex && rows.hiddenCount == 0)
            }
            if rows.hiddenCount > 0 {
                showAllTasksButton(source: source, projectID: projectID, hiddenCount: rows.hiddenCount)
                    .padGroupGuide(phone: isPhone)
            }
        }
    }

    private func showAllTasksButton(source: PadOutlineDevice, projectID: String, hiddenCount: Int) -> some View {
        Button {
            withAnimation(!isPhone || reduceMotion ? nil : ConsoleProjectOutlineMetrics.disclosureAnimation) {
                _ = source.fullyExpanded.insert(projectID)
            }
        } label: {
            Label("展开其余 \(hiddenCount) 个会话", systemImage: "chevron.down")
                .font(isPhone ? .caption : .footnote)
                .foregroundStyle(.secondary)
                .padding(.vertical, isPhone ? 8 : 0)
                .frame(maxWidth: .infinity, minHeight: 44, alignment: isPhone ? .center : .leading)
                .contentShape(Rectangle())
        }
        .buttonStyle(.corptieInline)
        .padding(.leading, isPhone ? 0 : PadOutlineMetrics.tabletTextInset)
        .accessibilityLabel("展开全部会话，还剩 \(hiddenCount) 个")
    }

    @ViewBuilder private var mergedRows: some View {
        if devices.isEmpty {
            PadPhoneDeviceEmptyState(connection: connection).padding()
        } else {
            if !showingArchived, focusedProject == nil, !hasSearch || devices.contains(where: { !$0.rows.visibleChats.isEmpty }) {
                chatGroup
            }
            if isFlat {
                let rows = workerRows()
                LazyVStack(alignment: .leading, spacing: usesCards ? 12 : 0) {
                    ForEach(rows.enumerated(), id: \.element.id) { index, row in
                        items(row.source, .worker(row.value, !usesCards && index + 1 < rows.count))
                            .padding(.horizontal, usesCards ? 5 : 0).phoneSessionCard(usesCards)
                    }
                }
            } else if devices.contains(where: { !$0.rows.orderedProjects.isEmpty }) {
                if focusedProject == nil {
                    Text("项目").font(.subheadline.weight(.semibold)).foregroundStyle(.secondary)
                        .padding(.leading, 8).padding(.top, 4)
                }
                groups
            }
            if creationRows.isEmpty, devices.allSatisfy({ $0.rows.workerSessions.isEmpty && $0.rows.chatGroups.isEmpty &&
                (showingArchived || focusedProject != nil || hasSearch || !isChatExpanded || $0.remoteIssue != nil) &&
                (isFlat || $0.rows.orderedProjects.isEmpty) && !$0.loading &&
                (!showingArchived || $0.archiveLoaded || $0.directoryOnly != nil || $0.remoteIssue != nil) }) {
                if devices.allSatisfy({ $0.remoteIssue != nil }) {
                    ContentUnavailableView("所选设备暂不可用", systemImage: "desktopcomputer")
                } else {
                    ContentUnavailableView(showingArchived ? PadL10n("没有归档会话") :
                        (hasSearch ? PadL10n("没有匹配的会话") : PadL10n("暂无任务会话")),
                        systemImage: hasSearch ? "magnifyingglass" : "bubble.left")
                }
            }
        }
    }

    private var outlineList: some View {
        ScrollView {
            // A small, fixed set of blocks. Only the actual row collections
            // virtualize, so no lazy parent can discard a whole list on pop.
            VStack(alignment: .leading, spacing: 8) {
                if !connection.additionalHost, connection.networkAvailable || sustainedOutage {
                    PadPrimaryConnectionNotice(connection: connection, workspace: workspace)
                }
                ForEach(creationRows) { item in
                    PadCreatingSessionRow(item: item, tablet: !isPhone) { openCreationRow(item) }
                        .phoneSessionCard(isPhone && viewMode != "tasks")
                }
                mergedRows
            }
            .padding(.horizontal, isPhone ? 16 : ConsoleProjectOutlineMetrics.groupHorizontalInset)
            .padding(.vertical, 4)
            .environment(\.layoutDirection, .leftToRight)
        }
        .accessibilityIdentifier("project-outline-scroll")
        // Apply the new order immediately, without following a moved row or
        // compensating for its height. The user's gesture still owns scrolling.
        .transaction { transaction in
            transaction.scrollContentOffsetAdjustmentBehavior = .disabled
        }
        .scrollPosition($listPosition)
        .onChange(of: isSearching) { _, active in
            guard !active, let offset = scrollBeforeSearch else { return }
            // Restore after the query has left the device projections.
            listPosition.scrollTo(y: offset)
            scrollBeforeSearch = nil
        }
        .onScrollPhaseChange { _, phase, context in
            if phase == .idle && !isSearching && scrollBeforeSearch == nil {
                lastRestingOffset = max(0, context.geometry.contentOffset.y + context.geometry.contentInsets.top)
            }
            if phase == .interacting { activeSwipeID = nil }
            if phase == .interacting || phase == .animating { activeDeviceBadge = nil }
        }
        .simultaneousGesture(TapGesture().onEnded { activeSwipeID = nil }, isEnabled: isPhone)
        .overlay(alignment: .bottom) {
            PadFeedbackToast(feedback: $workbench.feedback).padding(.bottom, 8)
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if isPhone && !isSearching { phoneBottomBar }
        }
        .environment(\.layoutDirection, isPhone ? .leftToRight : .rightToLeft)
        .scrollIndicators(.automatic)
        .projectDeviceNameHints(selection: $activeDeviceBadge)
    }

    // Standalone hosts have no account-wide selector.
    private var hasDeviceIssue: Bool {
        connection.deviceScope == nil && devices.contains { $0.remoteIssue != nil }
    }

    private var notices: PadOutlineNotices { .init(primary: connection, workbench: workbench) }

    private func openSelectedNotification() {
        defer { selectedNotification = nil }
        let operations = connection.operationNotifications
        guard let event = selectedNotification, operations.matches(connection),
              operations.result(event.id) == event else { return }
        NotificationCenter.default.post(name: .padNotificationNavigationRequested, object: nil,
            userInfo: event.navigationInfo(scope: connection.operationScope))
    }

    private var notificationCenter: some View {
        PadOutlineNotificationCenter(notices: notices) { event in
            selectedNotification = event
            showingNotifications = false
        }
    }

    @ViewBuilder private var notificationButton: some View {
        let bell = PadOutlineNotificationButton(isPhone: isPhone, hasUnread: { [notices] in notices.hasUnread }) {
            showingNotifications = true
        }
        if isPhone {
            bell.sheet(isPresented: $showingNotifications, onDismiss: openSelectedNotification) { notificationCenter }
        } else {
            bell.conversationCard(isPresented: $showingNotifications, mobileAlignment: .topLeading,
                                  onMobileDismiss: openSelectedNotification) {
                notificationCenter.frame(maxWidth: 350, maxHeight: 430)
            }
        }
    }

    @ViewBuilder private var deviceIssueOption: some View {
        if hasDeviceIssue {
            Button("设备连接异常", systemImage: "exclamationmark.circle") { showingDeviceIssues = true }
            Divider()
        }
    }

    private var phoneToolbar: some View {
        HStack(spacing: 8) {
            if focusedProject == nil, connection.connected, !connection.additionalHost {
                Button(action: openAccount) {
                    AccountIdentityLabel(signedIn: connection.cloudSignedIn, style: .phoneWorkbench,
                                         needsLogin: connection.cloudNeedsLogin)
                        .font(PadPhoneTypography.navigationTitle)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.corptieContainer)
                .accessibilityHint("打开我的账号")
                .accessibilityIdentifier("workbench-account")
            } else {
                Group {
                    if !showingArchived, let focusedProject {
                        ProjectTitleLabel(focusedProject.projectTitle)
                    } else {
                        Text(showingArchived ? PadL10n("归档会话") : (connection.connected ? hostName : PadL10n("项目")))
                    }
                }
                    .font(PadPhoneTypography.navigationTitle).lineLimit(1).accessibilityAddTraits(.isHeader)
            }
            Spacer(minLength: 0)
            notificationButton
                .buttonStyle(.corptieCircle)
                .background(Color(uiColor: .secondarySystemGroupedBackground), in: Circle())
            HStack(spacing: 0) {
                Button(action: beginSearch) {
                    Image(systemName: "magnifyingglass").frame(width: 44, height: 44)
                }
                .accessibilityLabel("搜索").accessibilityIdentifier("project-outline-search")
                Menu {
                    deviceIssueOption
                    viewOptions
                    Divider()
                    sortOptions
                } label: { Image(systemName: "ellipsis").frame(width: 44, height: 44) }
                .corptieIconMenuStyle()
                .modifier(PadMoreIndicator(deviceIssue: hasDeviceIssue))
                .accessibilityLabel("更多")
                .accessibilityValue(viewTitle + " · " + PadL10n(sort.title))
                .accessibilityIdentifier("project-outline-more")
            }
            .background(Color(uiColor: .secondarySystemGroupedBackground), in: Capsule())
            if showingArchived {
                Button { showingArchived = false } label: {
                    Image(systemName: "xmark").frame(width: 44, height: 44)
                }.accessibilityLabel("返回活动会话")
            } else {
                creationButton
            }
        }
        .padding(.horizontal, 16).padding(.vertical, 8)
    }

    private var creationButton: some View {
        Button {
            guard let source = creationSource else { return }
            let current = source.workspace
            if let focusedProject { return openCreation(source, focusedProject, nil) }
            let selected = current.selection.flatMap { current.sessionsByID[$0] }
            switch workbench.creationFocus.target(on: source.id, selected: selected) {
            case .project(let id):
                if let project = source.rows.projectsByID[id] {
                    openCreation(source, project, nil)
                } else {
                    workbench.creationFocus = PadCreationFocus()
                    workbench.feedback = PadBriefFeedback(PadL10n("此项目已不在当前列表中"))
                }
            case .bot(let id): entity(source, .createChat(roleID: id))
            case nil: openCreation(source, nil, nil)
            }
        } label: {
            if isPhone {
                PadAddIcon()
            } else {
                WorkbenchActionGlyph.plus
                    .frame(width: 44, height: 44).contentShape(Rectangle())
            }
        }
        .disabled(creationSource?.ready != true)
        .accessibilityLabel("新建")
        .accessibilityIdentifier("project-outline-create")
    }

    @ViewBuilder private var phoneBottomBar: some View {
        if !showingArchived, let source = workbench.last ?? devices.first(where: \.isPrimary), source.ready,
           let id = source.workspace.previousMobileTaskSession(source.connection),
           let session = source.workspace.sessionsByID[id],
           focusedProject == nil || session.projectId == focusedProject?.id {
            Button { openSession(source, id) } label: {
                HStack(spacing: 7) {
                    Image(systemName: "arrow.uturn.backward")
                    Text("回到").foregroundStyle(.secondary)
                    Text(session.title).font(phoneFonts.title).lineLimit(1)
                    Spacer(minLength: 0)
                    Image(systemName: "chevron.right").font(.caption2).foregroundStyle(.secondary)
                }
                .padding(.horizontal, 14).frame(minHeight: 44)
                .padGlassSurface(in: Capsule(), interactive: true)
            }
            .accessibilityIdentifier("project-outline-resume")
            .buttonStyle(.corptieContainer).font(.subheadline)
            .padding(.horizontal, 16).padding(.vertical, 6)
            .environment(\.layoutDirection, .leftToRight)
        }
    }

    private var viewTitle: String {
        if usesCards { return PadL10n("平铺卡片") }
        if viewMode == "tasks" { return isPhone ? PadL10n("紧凑列表") : PadL10n("任务列表") }
        return PadL10n("项目分组")
    }

    @ViewBuilder private var viewOptions: some View {
        Picker("视图", selection: $viewMode) {
            Text("项目分组").tag("groups")
            if isPhone { Text("平铺卡片").tag("cards") }
            Text(isPhone ? PadL10n("紧凑列表") : PadL10n("任务列表")).tag("tasks")
        }
        .pickerStyle(.inline)
    }

    private var sortOptions: some View {
        Picker("排序方式", selection: $sortRaw) {
            ForEach(PadOutlineSort.allCases, id: \.rawValue) { mode in
                Text(PadL10n(mode.title)).tag(mode.rawValue)
            }
        }
        .pickerStyle(.inline)
    }

    private func beginSearch() {
        if !isSearching { scrollBeforeSearch = lastRestingOffset }
        isSearching = true
        searchFocused = true
    }

    private func endSearch() {
        searchText = ""
        searchFocused = false
        isSearching = false
    }

    private var searchEditor: some View {
        HStack(spacing: 6) {
            HStack(spacing: 6) {
                Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
                TextField("搜索项目和会话", text: $searchText)
                    .textFieldStyle(.plain).focused($searchFocused)
                    .submitLabel(.search)
                    .onAppear { searchFocused = true }
                if !searchText.isEmpty {
                    Button { searchText = ""; searchFocused = true } label: {
                        Image(systemName: "xmark.circle.fill").foregroundStyle(.secondary)
                            .frame(width: 36, height: 44).contentShape(Rectangle())
                    }
                    .buttonStyle(.corptieInline)
                    .accessibilityLabel("清空搜索")
                }
            }
            .padding(.leading, 10)
            .frame(height: 36)
            .background(Color.primary.opacity(0.05), in: RoundedRectangle(cornerRadius: 11))
            Button(action: endSearch) {
                Text("取消").frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
            }
            .buttonStyle(.corptieInline)
            .accessibilityLabel("关闭搜索")
            .keyboardShortcut(.cancelAction)
        }
        .frame(height: 44)
        .font(.subheadline)
    }

    private var outlineToolbar: some View {
        VStack(spacing: 0) {
            if isPhone {
                phoneToolbar
                if isSearching { searchEditor.padding(.horizontal, 16) }
            } else {
                VStack(spacing: 0) {
                    HStack(spacing: 0) {
                        if showsTabletAccount {
                            tabletIdentity.padding(.leading, 4)
                        } else {
                            Spacer(minLength: 0)
                        }
                        tabletToolbar
                    }
                    if isSearching { searchEditor.padding(.leading, 4) }
                }
                .padding(.horizontal, 10).padding(.vertical, 8)
            }
            if !connection.connected && !connection.additionalHost {
                PadOfflineConnectionRow(restoring: connection.restoringConnection,
                                        readOnly: connection.inventoryScope != nil, connect: { pairing = true })
                    .padding(.horizontal, isPhone ? 16 : 10)
                    .sheet(isPresented: $pairing) { PairingView(connection: connection, close: { pairing = false }) }
            }
            if !isPhone { Divider().padding(.horizontal, 14) }
        }
        .buttonStyle(.corptieInline)
        .environment(\.layoutDirection, .leftToRight)
        .background(isPhone ? phoneBackground : PadNavigationColors.sidebar)
    }

    private var showsTabletAccount: Bool { focusedProject == nil && !connection.additionalHost }

    private var tabletIdentity: some View {
        Button { showingAccount = true } label: {
            AccountIdentityLabel(signedIn: connection.cloudSignedIn, style: .workbench,
                                 needsLogin: connection.cloudNeedsLogin)
                .frame(minWidth: 44, minHeight: 44, alignment: .leading)
                .contentShape(Rectangle())
        }
        .buttonStyle(.corptieContainer)
        .accessibilityIdentifier("workbench-account")
        .accessibilityHint("打开我的账号")
        .sheet(isPresented: $showingAccount) {
            NavigationStack {
                PadPhoneAccountPage(connection: connection, workspace: workspace)
                    .toolbar {
                        ToolbarItem(placement: .confirmationAction) {
                            Button("完成") { showingAccount = false }.buttonStyle(.corptieInline)
                        }
                    }
            }
            .frame(idealWidth: 380, idealHeight: 520)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var tabletToolbar: some View {
        let searchInMenu = showsTabletAccount && (compactCounts || dynamicTypeSize.isAccessibilitySize)
        let openSearch: (() -> Void)? = searchInMenu ? nil : { beginSearch() }
        return WorkbenchActionRow(openSearch: openSearch, searching: isSearching) {
            notificationButton.buttonStyle(.corptieShaped)
        } options: {
            tabletOptions(searchInMenu: searchInMenu)
        } creation: {
            creationButton.buttonStyle(.corptieShaped)
        }
    }

    private func tabletOptions(searchInMenu: Bool) -> some View {
        Menu {
            if searchInMenu {
                Button("搜索项目和会话", systemImage: "magnifyingglass") { beginSearch() }
                    .accessibilityIdentifier("project-outline-search")
                Divider()
            }
            deviceIssueOption
            viewOptions
            Divider()
            sortOptions
            Divider()
            Button(showingArchived ? PadL10n("返回活动会话") : PadL10n("查看归档会话"),
                   systemImage: "archivebox") { showingArchived.toggle() }
                .accessibilityIdentifier("project-outline-archive")
        } label: {
            Image(systemName: showingArchived ? "archivebox.fill" : "ellipsis")
                .foregroundStyle(.secondary)
                .frame(width: 44, height: 44).contentShape(Rectangle())
        }
        .corptieIconMenuStyle()
        .modifier(PadMoreIndicator(deviceIssue: hasDeviceIssue))
        .accessibilityLabel("更多")
        .accessibilityValue(viewTitle + " · " + PadL10n(sort.title))
        .accessibilityIdentifier("project-outline-more")
    }

    // MARK: Chat group (independent Sessions)

    private var chatGroup: some View {
        VStack(alignment: .leading, spacing: 0) {
            PadBotSectionHeader(expanded: isChatExpanded, searching: hasSearch,
                hasUnread: { devices.contains { $0.workspace.hasUnreadIndependentSessions } },
                canCollapse: { devices.contains { $0.workspace.botExpansion.canCollapse($0.rows.chatGroups) } },
                toggle: toggleChat, collapse: collapseBots, create: beginCreatingBot,
                canCreateChat: { creationSource?.ready == true }, createChat: {
                    if let source = creationSource { openCreation(source, nil, nil) }
                })
            .confirmationDialog("选择创建位置", isPresented: $choosingBotHost, titleVisibility: .visible) {
                ForEach(devices) { source in
                    let issue = botCreationIssue(source)
                    let name = botHostName(source)
                    Button(issue.map { name + " · " + $0 } ?? name) { createBot(on: source) }
                        .disabled(issue != nil)
                }
                Button("取消", role: .cancel) {}
            }
            if isChatExpanded || hasSearch {
                if devices.allSatisfy({ $0.rows.chatGroups.isEmpty }) {
                    if !hasSearch, devices.contains(where: { $0.ready && !$0.loading }) {
                        VStack(alignment: .leading, spacing: 5) {
                            Text("暂无 BOT").font(.subheadline.weight(.medium))
                            Text("轻点 BOT 右侧的人像加号，添加第一位助手。").font(.footnote).foregroundStyle(.secondary)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(16).phoneSessionCard(isPhone)
                    }
                } else {
                    LazyVStack(alignment: .leading, spacing: 0) {
                        ForEach(devices) { source in
                            let snapshot = source.rows
                            ForEach(snapshot.chatGroups) { group in
                                Section {
                                    if source.workspace.botExpansion.isExpanded(group.id, searching: hasSearch) {
                                        botSessions(group, chats: snapshot.visibleChats, source: source)
                                    }
                                } header: {
                                    botHeader(group, chats: snapshot.visibleChats, source: source)
                                        .id(source.key(group.id.outlineID))
                                }
                            }
                        }
                    }
                    .phoneSessionCard(isPhone)
                }
            }
        }
    }

    private var createdBotAnchor: String? {
        guard let createdBot, isChatExpanded, !hasSearch,
              let source = devices.first(where: { $0.id == createdBot.device }),
              let group = source.rows.chatGroups.first(where: { $0.id.roleID == createdBot.roleID }) else { return nil }
        return source.key(group.id.outlineID)
    }

    private func beginCreatingBot() {
        activeSwipeID = nil
        if devices.count == 1, let source = devices.first, botCreationIssue(source) == nil {
            createBot(on: source)
        } else {
            choosingBotHost = true
        }
    }

    private func botHostName(_ source: PadOutlineDevice) -> String {
        let name = source.titleDevice.name
        guard devices.contains(where: { $0 !== source && $0.titleDevice.name == name }) else { return name }
        return name + " · " + String(source.device.id.prefix(8))
    }

    private func botCreationIssue(_ source: PadOutlineDevice) -> String? {
        if !source.connection.supportsHostManagement || source.directoryOnly != nil { return PadL10n("无 BOT 管理权限") }
        guard source.ready, source.connection.inventoryScope != nil else { return PadL10n("设备暂不可用") }
        return nil
    }

    private func createBot(on source: PadOutlineDevice) {
        guard workbench.contains(source), botCreationIssue(source) == nil else {
            workbench.feedback = PadBriefFeedback(PadL10n("设备暂不可用"))
            return
        }
        botTarget = PadRoleCreationTarget(connection: source.connection, store: source.controls,
            name: botHostName(source), available: { [workbench] in
                workbench.contains(source) && source.failure == nil && !source.workspace.realtimeReconnectFailed
            })
    }

    private func collapseBots() {
        guard !hasSearch, isChatExpanded else { return }
        var transaction = Transaction(animation: nil)
        transaction.disablesAnimations = true
        withTransaction(transaction) {
            activeSwipeID = nil
            for source in devices {
                source.workspace.botExpansion.collapseAll()
                source.fullBotGroups.removeAll()
            }
            workbench.creationFocus.collapseBots()
        }
    }

    @ViewBuilder private func botSessions(_ group: BotChatGroup<Int>, chats: [ClientSession], source: PadOutlineDevice) -> some View {
        let key = group.id
        let selected = source.workspace.selection
        let full = hasSearch || source.fullBotGroups.contains(key)
        let preview = group.rows.prefix(BotChatPreview.visibleCount(total: group.rows.count, showsAll: full))
        let selectedChat = selected.flatMap { source.workspace.sessionsByID[$0] }
        let extra = !full && selectedChat?.isPersonalChat == true && selectedChat?.roleId == key.roleID
            ? group.rows.dropFirst(preview.count).first { chats[$0].id == selected } : nil
        let remaining = group.rows.count - preview.count - (extra == nil ? 0 : 1)
        let highlighted = showsSelection(in: source) ? selected : nil
        ForEach(preview.lazy.map { chats[$0] }.enumerated(), id: \.element.id) { index, session in
            let separator = index + 1 < preview.count ? chats[preview[index + 1]].id != highlighted
                : extra != nil && highlighted == nil
            items(source, .chat(session, separator))
                .padGroupGuide(phone: isPhone, last: index + 1 == preview.count && extra == nil && remaining == 0)
        }
        if let extra { items(source, .chat(chats[extra], false)).padGroupGuide(phone: isPhone, last: remaining == 0) }
        if remaining > 0 {
            Button {
                source.fullBotGroups.insert(key)
            } label: {
                Label("展开其余 \(remaining) 个会话", systemImage: "chevron.down")
                    .font(isPhone ? .caption : .footnote)
                    .frame(maxWidth: .infinity, minHeight: 44, alignment: isPhone ? .center : .leading)
            }
            .buttonStyle(.corptieInline)
            .padding(.leading, isPhone ? 0 : PadOutlineMetrics.tabletTextInset)
            .accessibilityIdentifier("outline-more-" + source.key(key.outlineID) + "-history")
            .padGroupGuide(phone: isPhone)
        }
    }

    private func botHeader(_ group: BotChatGroup<Int>, chats: [ClientSession], source: PadOutlineDevice) -> some View {
        let key = group.id
        let expansion = source.workspace.botExpansion
        let expanded = expansion.isExpanded(key, searching: hasSearch)
        let name = key.roleID.flatMap { source.controls.roleNames[$0] }
        let title = name ?? key.roleID ?? PadL10n("未绑定 BOT")
        let create: (() -> Void)? = key.roleID.flatMap { id in
            guard name != nil, source.controls.roleIDs.contains(id), source.ready, !source.connection.deviceCommands().chats.isBusy else { return nil }
            return { entity(source, .createChat(roleID: id)) }
        }
        let empty = group.rows.isEmpty
        let toggle: () -> Void = {
            guard !hasSearch else { return }
            activeSwipeID = nil
            expansion.toggle(key)
            if expanded { source.fullBotGroups.remove(key) }
            if let id = key.roleID, name != nil {
                workbench.creationFocus.disclose(.bot(id), on: source.id, expanded: !expanded)
            }
        }
        return PadGroupHeader(expanded: empty ? nil : expanded, count: group.rows.count, compact: compactCounts,
                       unread: !expanded && group.rows.contains { source.workspace.unreadSessionIDs.contains(chats[$0].id) },
                       device: devices.count > 1 ? source.titleDevice : nil,
                       identifier: "outline-" + source.key(key.outlineID),
                       deviceIdentifier: "bot-device-" + source.key(key.outlineID),
                       firstRowSelected: expanded && showsSelection(in: source) && group.rows.first.map {
                           chats[$0].id == source.workspace.selection
                       } == true, action: empty ? create : toggle) { size in
            if let roleID = key.roleID {
                PadRoleAvatar(roleID: roleID, reference: source.controls.roleAvatars[roleID], size: size)
            } else {
                ChatGroupIcon()
            }
        } title: {
            Text(verbatim: title)
        } trailing: {
            EmptyView()
        }
        .contextMenu {
            if let create {
                Button(action: create) { Label("新建聊天", systemImage: "plus.bubble") }
                    .buttonStyle(.corptieInline)
            }
        }
    }

    private func toggleChat() {
        guard !hasSearch else { return }
        withAnimation(reduceMotion ? nil : ConsoleProjectOutlineMetrics.disclosureAnimation) { isChatExpanded.toggle() }
    }

}

/// The name and count share the disclosure action. Badge and discussion taps
/// are independent buttons, so neither one changes the next creation target.
struct PadGroupHeader<Avatar: View, Title: View, Trailing: View>: View {
    let expanded: Bool?
    let count: Int
    let compact: Bool
    let unread: Bool
    let device: ProjectTitleDevice?
    let identifier: String
    let deviceIdentifier: String
    var directoryOnly = false
    var firstRowSelected = false
    let action: (() -> Void)?
    @ViewBuilder let avatar: (CGFloat) -> Avatar
    @ViewBuilder let title: () -> Title
    @ViewBuilder let trailing: () -> Trailing
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.pixelLength) private var pixel
    private var phone: Bool { UIDevice.current.userInterfaceIdiom == .phone }

    @ViewBuilder private var detail: some View {
        if directoryOnly {
            Label("仅目录", systemImage: "lock")
        } else if expanded == nil {
            if action != nil { Text("开始聊天") }
        } else if compact || typeSize.isAccessibilitySize {
            Text(count, format: .number)
                .font(.caption2.weight(.medium)).padding(.horizontal, 5).frame(minWidth: 18, minHeight: 18)
                .background(.secondary.opacity(0.10), in: Capsule())
                .accessibilityLabel(Text("\(count) 个会话"))
        } else {
            Text("\(count) 个会话")
        }
    }

    var body: some View {
        let edge: CGFloat = phone ? 31 : PadOutlineMetrics.tabletAvatar
        let height: CGFloat = phone ? 55 : 48
        let leading: CGFloat = phone ? 9 : PadOutlineMetrics.tabletHeaderLeading
        let titleSpacing: CGFloat = 10
        ProjectOutlineHeaderRow(minimumHeight: height, toggleExpanded: action) {
            Button { action?() } label: {
                HStack(spacing: 0) {
                    avatar(edge).frame(width: edge, height: edge)
                    title()
                        .font(phone ? PadPhoneTypography(typeSize).title : PadOutlineMetrics.projectTitle)
                        .multilineTextAlignment(.leading).lineLimit(typeSize.isAccessibilitySize ? 2 : 1)
                        .padding(.leading, titleSpacing)
                    if unread { UnreadSessionDot(color: .blue).padding(.leading, 5) }
                    if let expanded {
                        Image(systemName: expanded ? "chevron.down" : "chevron.right")
                            .font(.caption2.weight(.semibold)).foregroundStyle(.secondary)
                            .padding(.leading, 6).accessibilityHidden(true)
                    }
                }
                .padding(.vertical, 4)
                .frame(minHeight: height, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(ProjectOutlineTitleButtonStyle())
            .disabled(action == nil)
            .accessibilityValue(expanded.map { $0 ? PadL10n("已展开") : PadL10n("已折叠") } ?? "")
            .accessibilityIdentifier(identifier)
        } discussion: {
            if let device {
                ProjectTitleDeviceBadge(device)
                    .accessibilityIdentifier(deviceIdentifier)
            }
        } actions: {
            HStack(spacing: 8) {
                detail.font(.footnote).monospacedDigit().foregroundStyle(.secondary)
                    .lineLimit(1).allowsHitTesting(false)
                trailing()
            }
        }
        .padding(.leading, leading)
        .padding(.trailing, phone ? 16 : 12)
        .overlay(alignment: .bottom) {
            if !firstRowSelected {
                Rectangle().fill(.primary.opacity(0.10)).frame(height: pixel)
                    .padding(.leading, leading + edge + titleSpacing).allowsHitTesting(false)
            }
        }
    }
}

private struct PadOutlineRow: View {
    enum Content {
        case project(ClientProject)
        case worker(ClientSession, Bool)
        case groupedWorker(ClientSession, Bool, Int)
        case chat(ClientSession, Bool)
    }
    let source: PadOutlineDevice
    let content: Content
    let compactCounts: Bool
    let isActive: Bool
    let viewMode: String
    let hasSearch: Bool
    let showingArchived: Bool
    @Binding var activeSwipeID: String?
    @Binding var expandedProjectIDs: Set<String>
    let showsPersistentSelection: Bool
    let onOpenSession: (String) -> Void
    let onProjectExpansion: (String, Bool) -> Void
    let createTask: (ClientProject) -> Void
    let createChild: (ClientWorkerSession) -> Void
    let onEntityRoute: (PadEntityRoute) -> Void
    let reviewDeletion: (ClientWorkerSession, String) -> Bool
    private var connection: PadConnection { source.connection }
    private var workspace: PadWorkspace { source.workspace }
    private var controls: PadControlStore { source.controls }
    private var projectAvatars: PadProjectAvatarStore { source.avatars }
    private var entityCommands: PadEntityCommandState { connection.projectCommands() }
    private var projectsByID: [String: ClientProject] { source.rows.projectsByID }
    private var hierarchyProjection: PadTaskOutlineHierarchy { source.rows.hierarchyProjection }
    private var workersByProject: [String: PadProjectWorkerGroup] { source.rows.workersByProject }
    private var taskMetadata: [String: ClientWorkerSession] { source.rows.taskMetadata }
    private var usesCards: Bool { isPhone && viewMode == "cards" }
    private var canManageHere: Bool { source.ready && !entityCommands.isBusy }
    private var deletions: PadEntityCommandState { connection.deviceCommands().deletions }
    private func canCreate(in projectID: String, parentID: String? = nil) -> Bool {
        source.ready && connection.deviceCommands().creationBlock(projectID: projectID, parentID: parentID, workspace: workspace) == nil
    }
    @State private var actionChat: ClientSession?
    @State private var chatTitle = ""
    @State private var renamingChat = false
    @State private var deletingChat = false
    @State private var modifyingChat = false
    @State private var selectedArchivedTask: ClientWorkerSession?
    @State private var processingTarget: ConflictProcessingTarget?
    @State private var startupRecoveryTask: ClientWorkerSession?
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.colorScheme) private var scheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    private var phoneFonts: PadPhoneTypography { PadPhoneTypography(dynamicTypeSize) }
    private var isPhone: Bool { UIDevice.current.userInterfaceIdiom == .phone }
    private func headerColor(selected: Bool) -> Color {
        if selected && showsPersistentSelection { return .primary }
        return isPhone ? .primary : PadOutlineMetrics.projectColor(scheme)
    }
    private var rowPadding: CGFloat { isPhone ? 8 : ProjectOutlineMetrics.rowPadding }
    private var headerPadding: CGFloat { isPhone ? 8 : ProjectOutlineMetrics.headerPadding }

    private var selectedProjectID: String? {
        workspace.selection.flatMap { workspace.sessionsByID[$0]?.projectId }
    }

    var body: some View {
        Group {
            switch content {
            case .project(let project): projectGroup(project)
            case .groupedWorker(let session, let separator, let depth):
                workerRow(session, grouped: true, showsSeparator: separator, nextDepth: depth)
            case .worker(let session, let separator):
                workerRow(session, grouped: false, showsSeparator: separator)
            case .chat(let item, let separator):
                let session = workspace.sessionsByID[item.id] ?? item
                sessionRow(session, layout: sessionListRow(session, grouped: true, showsSeparator: separator))
                    .contextMenu {
                        Button { renameChat(session) } label: { Label("重命名", systemImage: "pencil") }
                            .disabled(!source.ready || modifyingChat)
                        Button(role: .destructive) { confirmChatDeletion(session) } label: { Label("删除", systemImage: "trash") }
                            .disabled(!source.ready || modifyingChat)
                    }
                    .modifier(sessionSwipe(session))
            }
        }
        .confirmationDialog("归档会话", isPresented: Binding<Bool>(
            get: { selectedArchivedTask != nil },
            set: { if !$0 { selectedArchivedTask = nil } }
        ), titleVisibility: .visible, presenting: selectedArchivedTask) { task in
            Button("恢复会话") { toggleTaskArchive(task) }
            Button("编辑会话") { onEntityRoute(.editTask(task)) }
        } message: { task in
            Text(task.title)
        }
        .alert("重命名聊天", isPresented: $renamingChat, presenting: actionChat) { chat in
            TextField("会话名称", text: $chatTitle)
            Button("保存") { modifyChat(chat, title: chatTitle.trimmingCharacters(in: .whitespacesAndNewlines)) }
                .disabled(chatTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            Button("取消", role: .cancel) {}
        }
        .alert("删除聊天？", isPresented: $deletingChat, presenting: actionChat) { chat in
            Button("删除", role: .destructive) { modifyChat(chat, title: nil) }
            Button("取消", role: .cancel) {}
        } message: { chat in
            Text("将删除「\(chat.title)」及其会话记录。")
        }
        .sheet(item: $processingTarget) { target in
            PadConflictProcessingPanel(target: target, connection: connection)
        }
        .sheet(item: $startupRecoveryTask) { task in
            ConversationTaskStartupRecovery(workerSessionId: task.id, api: {
                let candidates = workspace.sessions.lazy.filter {
                    $0.projectId == task.projectId && !$0.archived && $0.sessionPurpose != .coordinationShadow
                }
                let parent = workspace.parentTask(of: task)?.id
                let source = candidates.first(where: { $0.sessionKind == "projectChat" })
                    ?? parent.flatMap { id in candidates.first(where: { $0.workerSessionId == id }) }
                return ClientSessionStartupAPI(transport: try await connection.transport(), route: .paired,
                    sourceSessionId: source?.id, logicalSessionID: task.logicalSessionId)
            }, openSession: onOpenSession, openParent: { parentId in
                if let sessionId = workspace.sessionIDByWorkerSessionID[parentId] { onOpenSession(sessionId) }
            })
        }
    }
    private func renameChat(_ chat: ClientSession) {
        actionChat = chat
        chatTitle = chat.title
        renamingChat = true
    }

    private func confirmChatDeletion(_ chat: ClientSession) {
        actionChat = chat
        deletingChat = true
    }

    private func deleteSessionButton(_ task: ClientWorkerSession, _ session: ClientSession) -> some View {
        Button("删除会话", systemImage: "trash", role: .destructive) {
            requestTaskSessionDeletion(task, session)
        }
        .buttonStyle(.corptieInline)
        .disabled(task.deletionStatus == "deleting" || !canManageHere || deletions.isBusy || workspace.cleanup.isPending(task.id)
                  || session.logicalSessionId == nil || session.logicalSessionId != task.logicalSessionId)
    }

    private func requestTaskSessionDeletion(_ task: ClientWorkerSession, _ session: ClientSession) {
        guard canManageHere, !deletions.isBusy, task.deletionStatus != "deleting", !workspace.cleanup.isPending(task.id) else { return }
        guard session.workerSessionId == task.id, session.projectId == nil || session.projectId == task.projectId,
              let logicalID = session.logicalSessionId, task.logicalSessionId == logicalID else {
            workspace.deletionIssues[.task(task.id)] = PadL10n("会话绑定已变化，请刷新后再删除。")
            return
        }
        workspace.deletionIssues[.task(task.id)] = nil
        if session.sessionPurpose == .temporaryProcessing {
            // Quick cleanup excludes integration workers. Always review the host's deletion plan.
            guard let current = workspace.shortcutTaskByID[task.id], current.projectId == task.projectId,
                  let row = workspace.sessionsByID[session.id], current.canRequestConflictDeletion(for: row) else {
                workspace.deletionIssues[.task(task.id)] = PadL10n("冲突处理状态或会话绑定已变化，请刷新后再删除。")
                return
            }
            onEntityRoute(.deleteTask(current, reason: PadL10n("请核对冲突处理任务的清理范围")))
            return
        }
        if task.deletionStatus == "delete_failed" {
            onEntityRoute(.deleteTask(task, reason: PadL10n("上次删除未完成，请核对清理进度")))
            return
        }
        guard task.currentSessionId == session.id,
              TaskDeletionConfirmationPolicy.canBeginCountdown(SessionExecutionState(executionStatus: session.executionStatus)) else {
            let reason = task.currentSessionId == session.id ? "SESSION_BUSY" : "CLEANUP_SCOPE_CHANGED"
            connection.operationNotifications.complete(.init(category: .worktree, outcome: .attention,
                name: PadL10n("已保留会话"), summary: taskSessionCleanupReason(reason)), expectedScope: connection.operationScope)
            return
        }
        let scope = connection.automationNotificationScope
        workspace.beginCleanup(projectId: task.projectId, items: [
            .init(workerSessionId: task.id, logicalSessionId: logicalID, sessionId: session.id, title: session.title)
        ], connection: connection) { reason in
            guard scope == connection.automationNotificationScope, canManageHere, !deletions.isBusy,
                  workspace.cleanupScope == nil,
                  let current = workspace.shortcutTaskByID[task.id], current.projectId == task.projectId,
                  current.logicalSessionId == logicalID, current.currentSessionId == session.id,
                  current.deletionStatus != "deleting" else { return false }
            return reviewDeletion(current, taskSessionCleanupReason(reason))
        }
    }

    private func sessionSwipe(_ session: ClientSession, task: ClientWorkerSession? = nil) -> PadSessionSwipe {
        let kind: PadSessionSwipeOptions.Kind = task.map {
            if $0.sessionPurpose == .temporaryProcessing { return .conflict }
            return $0.archived ? .archivedTask : .task
        } ?? .chat
        let options = PadSessionSwipeOptions(kind: kind, unread: workspace.unreadSessionIDs.contains(session.id))
        let allowed = isPhone && isActive && source.ready && connection.showsCurrentDevice
            && connection.recoveryBlockedMessage == nil
            && (task == nil ? !modifyingChat : !entityCommands.isBusy && task?.deletionStatus != "deleting"
                && task.map { deletions.isPending(.task($0.id)) || deletions.isPending(.project($0.projectId)) } != true
                && task.map { workspace.cleanup.isPending($0.id) } != true)
        return PadSessionSwipe(sessionID: source.key(session.id), options: options, activeID: $activeSwipeID, enabled: allowed) { action in
            switch action {
            case .read:
                workspace.acknowledgeSession(session.id, connection: connection)
            case .rename:
                if let task { onEntityRoute(.renameTask(task, session)) }
                else { renameChat(session) }
            case .archive, .restore:
                if let task, task.archived == (action == .restore) { toggleTaskArchive(task) }
            case .delete:
                if let task { requestTaskSessionDeletion(task, session) }
                else { confirmChatDeletion(session) }
            }
        }
    }

    private func modifyChat(_ chat: ClientSession, title: String?) {
        guard source.ready, !modifyingChat else { return }
        modifyingChat = true
        let name = title == nil ? "删除聊天" : "重命名聊天"
        let scope = connection.operationScope
        Task { @MainActor in
            defer { modifyingChat = false }
            do {
                let api = ClientSessionAPI(transport: try await connection.transport())
                if let title { try await api.renameChat(sessionID: chat.id, title: title) }
                else { try await api.deleteChat(sessionID: chat.id) }
                connection.operationNotifications.complete(.init(category: .environment, outcome: .succeeded,
                    name: name, summary: title ?? chat.title), expectedScope: scope)
                await workspace.inventory(connection)
            } catch {
                connection.operationNotifications.complete(.init(category: .environment,
                    outcome: OperationNotificationOutcome.errorOutcome(error), name: name, summary: PadConnection.explain(error)), expectedScope: scope)
            }
        }
    }

    private func sessionListRow(_ session: ClientSession, grouped: Bool, showsSeparator: Bool,
                                nextDepth: Int? = nil) -> PadSessionListRow {
        PadSessionListRow(grouped: grouped, selected: showsPersistentSelection && workspace.selection == session.id,
                          showsSeparator: showsSeparator, tablet: !isPhone,
                          branch: source.rows.branches[session.id],
                          showsProjectAvatar: isPhone && viewMode == "tasks" && session.projectId.flatMap { projectsByID[$0] } != nil,
                          nextDepth: nextDepth)
    }

    private func phoneSessionLabelForVoiceOver(_ session: ClientSession, scheduled: Bool = false,
                                               verificationPaused: Bool = false) -> Text {
        var label = Text(verbatim: session.title)
        if let branch = source.rows.branches[session.id] {
            label = Text("\(label)，父会话 \(branch.parentTitle)，第 \(branch.depth) 层")
        }
        if source.rows.showsUnread(session.id, unread: workspace.unreadSessionIDs) { label = Text("\(label)，未读会话") }
        if let preview = session.replyPreview { label = Text("\(label)，\(preview)") }
        if scheduled { label = Text("\(label)，存在等待执行的计划任务") }
        if verificationPaused { label = Text("\(label)，验证预算耗尽") }
        return label
    }

    @ViewBuilder private func groupedSession<Indicators: View, Actions: View>(
        _ session: ClientSession, layout: PadSessionListRow, activity: TaskSessionActivity?, lifecycleState: String,
        @ViewBuilder indicators: () -> Indicators, @ViewBuilder actions: () -> Actions
    ) -> some View {
        let unread = source.rows.showsUnread(session.id, unread: workspace.unreadSessionIDs)
        if let branch = layout.branch, !dynamicTypeSize.isAccessibilitySize, session.verificationPause == nil {
            HStack(spacing: 5) {
                if branch.depth > PadSessionBranch.maximumIndent {
                    Text("L\(branch.depth)").font(.caption2.monospacedDigit()).foregroundStyle(.secondary)
                }
                Text(verbatim: session.title)
                    .font(isPhone ? phoneFonts.preview : .subheadline)
                    .fontWeight(layout.selected ? .semibold : .regular)
                    .lineLimit(1).frame(maxWidth: .infinity, alignment: .leading)
                    .allowsHitTesting(false).accessibilityHidden(true)
                if unread { UnreadSessionDot(color: .blue).allowsHitTesting(false) }
                indicators().allowsHitTesting(false)
                if let activity {
                    TaskActivityIndicator.sessionList(activity: activity, lifecycleState: lifecycleState, isActive: isActive)
                        .allowsHitTesting(false).accessibilityHidden(true)
                }
                actions().font(.caption)
            }
            .padding(.leading, layout.titleLeadingInset(card: false))
            .padding(.trailing, isPhone ? PadSessionListRow.phoneGroupInset : 12)
            .frame(minHeight: 44)
        } else {
            layout.groupedContent(session.title, dynamicTypeSize: dynamicTypeSize) {
                phoneTimestamp(ConversationTimestampText.date(from: workspace.phoneMessageTime(session)))
            } status: {
                HStack(spacing: 4) {
                    if let activity {
                        TaskActivityIndicator.sessionList(activity: activity, lifecycleState: lifecycleState, isActive: isActive)
                    }
                    if unread { UnreadSessionDot(color: .blue) }
                    indicators()
                    if let preview = session.replyPreview {
                        Text(verbatim: preview).lineLimit(1).truncationMode(.tail)
                            .frame(maxWidth: .infinity, alignment: .leading).layoutPriority(-1)
                    } else {
                        Spacer(minLength: 0)
                    }
                    if let roleID = session.roleId {
                        PadRoleAvatar(roleID: roleID, reference: controls.roleAvatars[roleID], size: 16)
                    }
                }
                .foregroundStyle(.secondary)
            } actions: {
                actions()
            }
        }
    }

    @ViewBuilder private func phoneSessionLabel<Trailing: View>(
        _ session: ClientSession, activity: TaskSessionActivity?, lifecycleState: String,
        @ViewBuilder trailing: () -> Trailing
    ) -> some View {
        let project = session.projectId.flatMap { projectsByID[$0] }
        let unread = workspace.unreadSessionIDs.contains(session.id)
        let card = usesCards && session.projectId != nil
        let compact = viewMode == "tasks" && session.projectId != nil
        let date = ConversationTimestampText.date(from: workspace.phoneMessageTime(session))
        HStack(alignment: compact ? .center : .top, spacing: ProjectOutlineMetrics.rowSpacing) {
            if compact, let project {
                phoneProjectIcon(project, size: PadSessionListRow.avatarSize)
            } else if !card {
                if let activity {
                    TaskActivityIndicator(activity: activity, lifecycleState: lifecycleState, isActive: isActive)
                        .frame(width: TaskActivityIndicator.size, height: 21)
                        .accessibilityHidden(true)
                }
            }
            VStack(alignment: .leading, spacing: card ? 9 : 5) {
                if card {
                    HStack(spacing: 7) {
                        if let project { phoneProjectIcon(project, size: 24) }
                        ProjectTitleLabel(project?.projectTitle ?? ClientProjectTitle(PadL10n("项目"))).lineLimit(1)
                        DeviceBadge(id: source.device.id, icon: source.titleDevice.icon, side: 20).accessibilityLabel(source.titleDevice.name)
                        Spacer(minLength: 4)
                        phoneTimestamp(date).font(phoneFonts.date)
                    }
                    .font(phoneFonts.preview).foregroundStyle(.secondary)
                }
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(session.title).font(phoneFonts.title)
                        .multilineTextAlignment(.leading).lineLimit(card || dynamicTypeSize.isAccessibilitySize ? 2 : 1)
                    Spacer(minLength: 0)
                    if !card { phoneTimestamp(date).font(phoneFonts.date) }
                }
                if card, let summary = session.summary, !summary.isEmpty, summary != session.title {
                    Text(summary).font(phoneFonts.preview).foregroundStyle(.secondary)
                        .multilineTextAlignment(.leading).lineLimit(2)
                }
                HStack(spacing: 6) {
                    if compact, let project {
                        ProjectTitleLabel(project.projectTitle).lineLimit(1)
                        DeviceBadge(id: source.device.id, icon: source.titleDevice.icon, side: 20).accessibilityLabel(source.titleDevice.name)
                        Text("·")
                    }
                    if card, let activity {
                        TaskActivityIndicator(activity: activity, lifecycleState: lifecycleState, isActive: isActive)
                            .accessibilityHidden(true)
                    }
                    if unread { UnreadSessionDot(color: .blue) }
                    if let activity {
                        Text(LocalizedStringKey(phoneStatusTitle(activity)))
                            .foregroundStyle(phoneStatusColor(activity)).layoutPriority(1)
                    }
                    trailing()
                    if let roleID = session.roleId, !session.isPersonalChat {
                        Text("·")
                        PadRoleAvatar(roleID: roleID, reference: controls.roleAvatars[roleID], size: 18)
                    }
                    if card {
                        Spacer(minLength: 0)
                        Image(systemName: "chevron.right").font(.caption2)
                    }
                }
                .font(phoneFonts.preview).foregroundStyle(.secondary)
            }
        }
        .padding(.vertical, card ? 15 : 12)
    }

    private func phoneProjectIcon(_ project: ClientProject, size: CGFloat) -> some View {
        PadProjectAvatar(project: project, size: size, image: projectAvatars.image(for: project), style: .projectCircle)
            .onChange(of: project.updatedAt, initial: true) { if source.ready { projectAvatars.ensure(project, connection: connection) } }
    }

    @ViewBuilder private func phoneTimestamp(_ date: Date?) -> some View {
        if let date {
            Group {
                if Calendar.current.isDateInToday(date) {
                    Text(date, format: .dateTime.hour().minute())
                } else if Calendar.current.isDateInYesterday(date) {
                    Text("昨天")
                } else {
                    Text(date, format: .dateTime.month(.defaultDigits).day())
                }
            }
            .foregroundStyle(.secondary).lineLimit(1)
        }
    }

    private func phoneStatusTitle(_ activity: TaskSessionActivity) -> String {
        switch activity {
        case .processing: "执行中"
        case .waitingForInput: "等待回复"
        case .idle: "已完成"
        case .paused: "已暂停"
        case .failed: "已失败"
        case .interrupted: "已停止"
        case .noSession: "尚未启动"
        case .unknown: "状态未知"
        }
    }

    private func phoneStatusColor(_ activity: TaskSessionActivity) -> Color {
        switch activity {
        case .processing: .green
        case .waitingForInput: .orange
        case .failed: .red
        default: .secondary
        }
    }

    @ViewBuilder private func sessionLabel<Trailing: View>(_ session: ClientSession, activity: TaskSessionActivity?,
        lifecycleState: String, @ViewBuilder trailing: () -> Trailing = { EmptyView() }) -> some View {
        if isPhone {
            phoneSessionLabel(session, activity: activity, lifecycleState: lifecycleState, trailing: trailing)
        } else {
            VStack(alignment: .leading, spacing: 2) {
                ProjectOutlineSessionRow(session.title, activity: activity, lifecycleState: lifecycleState,
                    isActive: isActive, isUnread: workspace.unreadSessionIDs.contains(session.id),
                    titleFont: PadOutlineMetrics.sessionTitle) {
                        trailing()
                        if let roleID = session.roleId, !session.isPersonalChat {
                            PadRoleAvatar(roleID: roleID, reference: controls.roleAvatars[roleID], size: 23)
                        }
                    }
                    .foregroundStyle(isPhone || (showsPersistentSelection && workspace.selection == session.id)
                        ? Color.primary : PadOutlineMetrics.sessionColor(scheme))
                if viewMode == "tasks", let projectID = session.projectId {
                    HStack(spacing: 4) {
                        ProjectTitleLabel(projectsByID[projectID]?.projectTitle ?? ClientProjectTitle(PadL10n("项目")))
                            .font(.caption).foregroundStyle(.secondary).lineLimit(1)
                        DeviceBadge(id: source.device.id, icon: source.titleDevice.icon, side: 20)
                            .accessibilityLabel(source.titleDevice.name)
                    }
                    .padding(.leading, activity == nil ? 0 : PadSessionListRow.titleInset)
                }
            }
            .padding(.vertical, rowPadding)
        }
    }

    private func sessionRow(_ session: ClientSession, layout: PadSessionListRow) -> some View {
        let activity = TaskSessionActivity.resolve(hasBinding: true, sessionExecutionStatus: session.executionStatus,
                                                   taskExecutionStatus: nil)
        return Button {
            onOpenSession(session.id)
        } label: {
            if layout.grouped {
                groupedSession(session, layout: layout, activity: activity, lifecycleState: session.lifecycleState ?? "",
                               indicators: { EmptyView() }, actions: { EmptyView() })
                    .contentShape(Rectangle())
                    .accessibilityLabel(phoneSessionLabelForVoiceOver(session))
            } else {
                layout.label {
                    sessionLabel(session, activity: activity, lifecycleState: session.lifecycleState ?? "")
                }
            }
        }
        .buttonStyle(ProjectOutlineRowButtonStyle())
        .modifier(layout)
        .accessibilityValue(layout.grouped ? PadL10n(phoneStatusTitle(activity))
            : showsPersistentSelection && workspace.selection == session.id ? "已选中" : "")
        .accessibilityAddTraits(layout.selected ? .isSelected : [])
        .accessibilityIdentifier("outline-session-\(session.id)")
    }

    // MARK: Project group

    @ViewBuilder private func workerRow(_ item: ClientSession, grouped: Bool, showsSeparator: Bool,
                                        nextDepth: Int? = nil) -> some View {
        let session = showingArchived ? item : workspace.sessionsByID[item.id] ?? item
        let layout = sessionListRow(session, grouped: grouped, showsSeparator: showsSeparator, nextDepth: nextDepth)
        let task = session.workerSessionId.flatMap { taskMetadata[$0] }
        if (session.sessionPurpose ?? .ordinary) == .ordinary, let task, (task.sessionPurpose ?? .ordinary) == .ordinary {
            hierarchyTaskRow(task, session: session, layout: layout)
        } else if let task, task.canRequestConflictDeletion(for: session) {
            sessionRow(session, layout: layout)
                .contextMenu { deleteSessionButton(task, session) }
                .modifier(sessionSwipe(session, task: task))
        } else {
            sessionRow(session, layout: layout)
        }
    }

    private func projectGroup(_ project: ClientProject) -> some View {
        let isExpanded = expandedProjectIDs.contains(source.key(project.id)) || hasSearch
        return VStack(alignment: .leading, spacing: 0) {
            projectHeader(project, isExpanded: isExpanded)
            if isExpanded, connection.additionalHost {
                PadRemoteDeviceNotice(source: source)
            }
            if let issue = workspace.deletionIssues[.project(project.id)] {
                Text(issue).font(.caption).foregroundStyle(.secondary).padding(.horizontal, headerPadding)
            }
            if isExpanded, source.directoryOnly != nil {
                emptyRow(PadL10n("此设备仅共享项目目录，无法读取会话。"))
            }
        }
        .onChange(of: project.updatedAt, initial: true) { if source.ready { projectAvatars.ensure(project, connection: connection) } }
    }

    private func projectHeader(_ project: ClientProject, isExpanded: Bool) -> some View {
        let toggle = { toggleProject(project.id) }
        let isSelected = selectedProjectID == project.id
        let discussions = workspace.discussionsByProject[project.id] ?? []
        return PadGroupHeader(expanded: isExpanded, count: workersByProject[project.id]?.count ?? 0,
                              compact: compactCounts, unread: !isExpanded && workspace.unreadProjectIDs.contains(project.id),
                              device: source.titleDevice, identifier: "project-header-\(project.id)",
                              deviceIdentifier: "project-device-\(project.id)",
                              directoryOnly: source.directoryOnly != nil,
                              firstRowSelected: isExpanded && isSelected && showsPersistentSelection &&
                                  workersByProject[project.id]?.firstSessionID == workspace.selection,
                              action: toggle) { size in
            PadProjectAvatar(project: project, size: size, image: projectAvatars.image(for: project), style: .project)
        } title: {
            ProjectTitleLabel(project.projectTitle, isWorking: workspace.processingProjectIDs.contains(project.id),
                              isActive: isActive, branchBelowName: true)
                .foregroundStyle(headerColor(selected: isSelected))
        } trailing: {
            if discussions.count == 1, let discussion = discussions.first {
                projectDiscussionButton(discussion)
            } else if !discussions.isEmpty {
                Menu {
                    ForEach(discussions) { discussion in
                        let states = [showsPersistentSelection && workspace.selection == discussion.id ? "已选中" : "",
                            workspace.unreadSessionIDs.contains(discussion.id) ? "未读" : "",
                            SessionExecutionState(executionStatus: discussion.executionStatus) == .running ? "运行中" : ""]
                            .filter { !$0.isEmpty }.joined(separator: " · ")
                        Button { onOpenSession(discussion.id) } label: {
                            Label(states.isEmpty ? discussion.title : "\(discussion.title) · \(states)", systemImage: "bubble.left")
                        }
                    }
                } label: {
                    ProjectDiscussionLabel(isSelected: showsPersistentSelection && discussions.contains { workspace.selection == $0.id },
                        isRunning: discussions.contains { SessionExecutionState(executionStatus: $0.executionStatus) == .running },
                        isActive: isActive, hasUnread: discussions.contains { workspace.unreadSessionIDs.contains($0.id) },
                        title: compactCounts ? String(discussions.count) : "\(PadL10n("讨论")) \(discussions.count)", minimumHitHeight: 44)
                }
                .corptieIconMenuStyle()
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(Rectangle())
                .fixedSize()
                .accessibilityLabel("选择项目讨论")
                .accessibilityIdentifier("project-discussions-menu-\(project.id)")
            }
        }
        .contextMenu {
            Button {
                createTask(project)
            } label: {
                Label("新建会话", systemImage: "plus")
            }
            .disabled(!canCreate(in: project.id))
            if connection.supportsHostManagement {
                Divider()
                Button("批量删除任务会话…", systemImage: "checklist") {
                    workspace.cleanupScope = .init(projectId: project.id, completedOnly: false)
                }.disabled(!canManageHere || deletions.isPending(.project(project.id)))
                Button("清理已完成会话…", systemImage: "checkmark.circle") {
                    workspace.cleanupScope = .init(projectId: project.id, completedOnly: true)
                }.disabled(!canManageHere || deletions.isPending(.project(project.id)))
            }
            Divider()
            Button {
                onEntityRoute(.editProject(project))
            } label: {
                Label("编辑", systemImage: "square.and.pencil")
            }
            .disabled(!canManageHere || deletions.isPending(.project(project.id)))
            if connection.supportsHostManagement {
                Divider()
                Button(role: .destructive) {
                    workspace.deletionIssues[.project(project.id)] = nil
                    onEntityRoute(.deleteProject(project))
                } label: {
                    Label("删除", systemImage: "trash")
                }
                .disabled(!canManageHere || deletions.isBusy)
            } else {
                Text(source.directoryOnly == nil ? "转接授权不含项目删除和批量清理" : "仅共享项目目录")
            }
        }
    }

    private func projectDiscussionButton(_ discussion: ClientSession) -> some View {
        ProjectDiscussionButton(isSelected: showsPersistentSelection && workspace.selection == discussion.id,
            isRunning: SessionExecutionState(executionStatus: discussion.executionStatus) == .running,
            isActive: isActive, hasUnread: workspace.unreadSessionIDs.contains(discussion.id),
            title: compactCounts ? "" : PadL10n("讨论"), accessibilityState: showsPersistentSelection && workspace.selection == discussion.id ? "已选中"
                : workspace.unreadSessionIDs.contains(discussion.id) ? "未读会话" : "",
            minimumHitHeight: 44) { onOpenSession(discussion.id) }
            .accessibilityIdentifier("project-discussion-\(discussion.id)")
    }

    private func toggleProject(_ id: String) {
        guard !hasSearch else { return }
        onProjectExpansion(id, !expandedProjectIDs.contains(source.key(id)))
        withAnimation(reduceMotion ? nil : ConsoleProjectOutlineMetrics.disclosureAnimation) {
            if expandedProjectIDs.contains(source.key(id)) {
                source.fullyExpanded.remove(id)
                expandedProjectIDs.remove(source.key(id))
            } else {
                expandedProjectIDs.insert(source.key(id))
            }
        }
    }

    private func hierarchyTaskRow(_ task: ClientWorkerSession, session: ClientSession, layout: PadSessionListRow) -> some View {
        let count = max(task.hierarchy?.childCount ?? 0, hierarchyProjection.childCountByParent[task.id] ?? 0)
        let parent = count > 0 || task.hierarchy?.pendingChildren?.isEmpty == false
        let expanded = hasSearch || source.expandedParents.contains(task.id)
        return VStack(alignment: .leading, spacing: 0) {
            taskRow(task, session: session, layout: layout) {
                if !showingArchived, let activity = task.hierarchy?.activity, let target = activity.deliveryTarget {
                    OutlineDeliveryButton(target: target, api: {
                        ClientWorkerSessionHierarchyAPI(transport: try await connection.transport(), surface: .pairedDevice)
                    }) {
                        Label(activity.title, systemImage: activity.symbol).font(.caption).frame(minHeight: 44)
                    }.buttonStyle(.corptieInline)
                } else if !showingArchived, let activity = task.hierarchy?.activity,
                   activity.phase == "conflict_resolution", let target = activity.sessionId {
                    Button {
                        processingTarget = .init(sessionID: target, messageID: activity.messageId,
                                                 title: activity.title, reason: activity.reason, jobID: activity.jobId)
                    } label: {
                        Label(activity.title, systemImage: activity.symbol)
                            .font(.caption).frame(minHeight: 44)
                    }
                    .buttonStyle(.corptieInline)
                    .accessibilityHint("打开合并冲突处理会话")
                }
                if parent || task.hierarchy?.reclamationBatch != nil {
                    let expansion = expanded ? "已展开" : "已收起"
                    Button {
                        if !source.expandedParents.insert(task.id).inserted {
                            source.expandedParents.remove(task.id)
                        } else {
                            Task { await workspace.loadTaskChildren(task, connection: connection) }
                        }
                    } label: {
                        HStack(spacing: layout.phoneGroup ? 6 : 3) {
                            if layout.grouped {
                                PadPhoneChildProgress(hierarchy: task.hierarchy, count: count, isActive: isActive,
                                                      compact: layout.depth > 0 || layout.tablet && compactCounts)
                            } else {
                                Text(task.hierarchy?.disclosureSummary() ?? "0/\(count)")
                                    .font(.caption2.monospacedDigit())
                            }
                            Image(systemName: expanded ? "chevron.down" : "chevron.right")
                                .font(.caption).frame(width: layout.phoneGroup ? 11 : nil)
                        }
                        .foregroundStyle(.secondary).frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
                    }
                    .buttonStyle(.corptieInline)
                    .disabled(hasSearch)
                    .accessibilityLabel(String(format: expanded ? PadL10n("收起%@的子会话") : PadL10n("展开%@的子会话"), task.title))
                    .accessibilityValue(layout.grouped
                        ? "\(expansion)，\(task.hierarchy?.disclosureSummary() ?? "0/\(count)")" : expansion)
                    .accessibilityIdentifier("task-children-disclosure-\(task.id)")
                }
            }
            .modifier(layout)
            .modifier(sessionSwipe(session, task: task))
            .taskSessionCleanupRow(workspace.cleanup, workerSessionID: task.id, sessionID: session.id, title: session.title) { undo in
                VStack(alignment: .leading, spacing: layout.tablet ? 2 : 0) {
                    layout.heading(session.title, dynamicTypeSize: dynamicTypeSize) {
                        if isPhone {
                            phoneTimestamp(ConversationTimestampText.date(from: workspace.phoneMessageTime(session)))
                        }
                    }
                    .foregroundStyle(.primary.opacity(0.64))
                    .fixedSize(horizontal: false, vertical: true)
                    undo
                }
                .padding(.leading, layout.titleLeadingInset(card: usesCards && session.projectId != nil))
                .padding(.trailing, layout.phoneGroup ? PadSessionListRow.phoneGroupInset : ProjectOutlineMetrics.rowSpacing)
                .padding(.top, layout.phoneGroup ? 10 : 0)
            }
            if let issue = workspace.deletionIssues[.task(task.id)], !workspace.cleanup.isPending(task.id) {
                Text(issue).font(.caption).foregroundStyle(.secondary)
                    .padding(.leading, layout.titleLeadingInset(card: usesCards && session.projectId != nil))
            }
            if let parentID = hierarchyProjection.footerParentByRowID[task.id],
               let parentTask = hierarchyProjection.taskByID[parentID] {
                childrenFooter(parentTask)
                    .padding(.leading, isPhone ? 64 : 64 - PadOutlineMetrics.tabletGroupInset)
            }
        }
    }

    @ViewBuilder private func childrenFooter(_ parent: ClientWorkerSession) -> some View {
        let pending = showingArchived ? [] : (parent.hierarchy?.pendingChildren ?? [])
        ForEach(pending) { child in
            let label = HStack {
                Text(child.title).font(isPhone ? phoneFonts.title : nil).lineLimit(1)
                Spacer()
                Text(child.activity.title).font(isPhone ? phoneFonts.preview : .caption).foregroundStyle(.secondary)
            }.frame(minHeight: 44).contentShape(Rectangle())
            if let target = child.activity.deliveryTarget {
                OutlineDeliveryButton(target: target, api: {
                    ClientWorkerSessionHierarchyAPI(transport: try await connection.transport(), surface: .pairedDevice)
                }) { label }.buttonStyle(.corptieInline)
            } else {
                label.accessibilityHint(child.activity.reason)
            }
        }
        if workspace.taskChildrenLoading.contains(parent.id) {
            HStack(spacing: 8) {
                ProgressView().controlSize(.small)
                Text("正在加载子会话…").font(.caption).foregroundStyle(.secondary)
            }.frame(minHeight: 44)
                .accessibilityIdentifier("task-children-loading-\(parent.id)")
        } else if let error = workspace.taskChildrenErrors[parent.id] {
            VStack(alignment: .leading, spacing: 2) {
                Text(error).font(.caption).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                Button("重试加载子会话") {
                    Task { await workspace.loadTaskChildren(parent, connection: connection,
                        more: workspace.taskChildrenCursors[parent.id] != nil, force: true) }
                }.font(.caption).frame(minHeight: 44).buttonStyle(.corptieInline)
                    .accessibilityIdentifier("task-children-retry-\(parent.id)")
            }
        } else if workspace.taskChildrenCursors[parent.id] != nil {
            Button {
                Task { await workspace.loadTaskChildren(parent, connection: connection, more: true) }
            } label: {
                Label("加载更多子会话", systemImage: "chevron.down")
                    .font(.caption).foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                    .contentShape(Rectangle())
            }.buttonStyle(.corptieInline)
                .accessibilityIdentifier("task-children-more-\(parent.id)")
        } else if pending.isEmpty, workspace.loadedTaskChildrenVersions[parent.id] != nil,
                  (hierarchyProjection.childCountByParent[parent.id] ?? 0) == 0 {
            Text(showingArchived ? PadL10n("没有归档子会话") : PadL10n("没有可显示的子会话"))
                .font(.caption).foregroundStyle(.secondary).frame(minHeight: 44)
        }
    }

    @ViewBuilder private func taskRow<Actions: View>(
        _ task: ClientWorkerSession, session: ClientSession, layout: PadSessionListRow, @ViewBuilder actions: () -> Actions
    ) -> some View {
        let sessionID: String? = session.id
        // Use the same activity projection that drives the running Project title.
        let activity = workspace.activityByWorkerSessionID[task.id]
            ?? .resolve(hasBinding: sessionID != nil, sessionExecutionStatus: session.executionStatus,
                        taskExecutionStatus: task.executionStatus)
        let isDeleting = task.deletionStatus == "deleting"
        let mutationBlocked = isDeleting || !canManageHere || deletions.isPending(.task(task.id))
            || deletions.isPending(.project(task.projectId))
        let reclamation = (task.hierarchy?.activity).flatMap {
            ["reclamation", "reclamation_request"].contains($0.phase) ? $0 : nil
        }
        let scheduled = task.hasPendingScheduledWake
        let verificationPaused = workspace.sessionsByID[session.id]?.verificationPause != nil
        let indicators = Group {
            if scheduled {
                ScheduledWakeIcon(isActive: isActive)
            }
            if verificationPaused {
                Label("验证预算耗尽", systemImage: "pause.circle").font(.caption2).foregroundStyle(.orange)
            }
            if isDeleting {
                TaskReclaimingLabel()
            } else if let reclamation {
                Label(LocalizedStringKey(reclamation.title), systemImage: reclamation.symbol)
                    .font(.caption2).fixedSize()
            }
        }
        let visibleActivity = isDeleting || reclamation != nil ? nil : activity
        let primary = Button {
            if showingArchived {
                selectedArchivedTask = task
            } else if let sessionID, !workspace.sessionIsKnownUnavailable(sessionID) {
                onOpenSession(sessionID)
            }
        } label: {
            if layout.grouped {
                Color.clear.contentShape(Rectangle())
                    .accessibilityLabel(phoneSessionLabelForVoiceOver(session, scheduled: scheduled,
                                                                     verificationPaused: verificationPaused))
            } else {
                layout.label {
                    sessionLabel(session, activity: visibleActivity, lifecycleState: task.lifecycleState) { indicators }
                }
            }
        }
        .buttonStyle(ProjectOutlineRowButtonStyle())
        .disabled(isDeleting)
        .accessibilityValue(Text(LocalizedStringKey(isDeleting ? "回收中"
            : reclamation?.title ?? (isPhone ? phoneStatusTitle(activity) : activity.labelKey))))
        .accessibilityAddTraits(layout.selected ? .isSelected : [])
        .accessibilityIdentifier("project-task-\(task.id)")
        .contextMenu {
            if (sessionID == nil || task.logicalSessionId == nil) && task.deletionStatus == nil {
                Button("启动状态与恢复", systemImage: "arrow.clockwise") { startupRecoveryTask = task }
            }
            if task.hierarchy?.canCreateChild == true {
                Button("新建子会话", systemImage: "plus") { createChild(task) }
                    .disabled(task.logicalSessionId == nil || !canCreate(in: task.projectId, parentID: task.logicalSessionId))
            }
            if let parentID = task.parentLogicalSessionId, let sessionID = workspace.detailSession(parentID)?.id {
                Button("打开父会话",systemImage:"arrow.turn.up.left") {onOpenSession(sessionID)}
            }
            Button {
                onEntityRoute(.renameTask(task, session))
            } label: {
                Label("重命名", systemImage: "pencil")
            }
            .disabled(mutationBlocked)

            Button {
                onEntityRoute(.editTask(task))
            } label: {
                Label("编辑", systemImage: "square.and.pencil")
            }
            .disabled(mutationBlocked)

            Button {
                Task {
                    _ = await entityCommands.run(connection, target: .task(task.logicalSessionId ?? task.id), kind: "task_restart", label: "重启会话") { api, requestID in
                        try await api.workerSessionCommand(workerSessionId: task.id, command: .restart, body: ClientEntityRequest(requestId: requestID))
                    }
                }
            } label: {
                Label("重启会话", systemImage: "arrow.clockwise")
            }
            .disabled(mutationBlocked || sessionID == nil || task.logicalSessionId != task.id)

            Button {
                toggleTaskArchive(task)
            } label: {
                Label(task.archived ? PadL10n("恢复会话") : PadL10n("归档会话"), systemImage: "archivebox")
            }
            .disabled(mutationBlocked)

            Divider()

            deleteSessionButton(task, session)
        }

        if layout.grouped {
            // As in ProjectOutlineHeaderRow, the main action fills the row
            // behind the independent controls, without nesting buttons.
            groupedSession(session, layout: layout, activity: visibleActivity, lifecycleState: task.lifecycleState,
                           indicators: { indicators }, actions: actions)
                .background { primary }
        } else {
            HStack(spacing: 0) {
                primary
                actions()
            }
        }
    }

    // MARK: Shared pieces

    private func toggleTaskArchive(_ task: ClientWorkerSession) {
        guard canManageHere, task.deletionStatus != "deleting", !deletions.isPending(.task(task.id)),
              !deletions.isPending(.project(task.projectId)) else { return }
        let willArchive = !task.archived
        Task {
            _ = await entityCommands.run(connection, target: .task(task.logicalSessionId ?? task.id), kind: "task_archive",
                                          label: willArchive ? "归档会话" : "恢复会话") { api, requestID in
                try await api.workerSessionCommand(logicalSessionID: task.logicalSessionId, command: .archive,
                    body: ClientWorkerSessionArchive(requestId: requestID, archived: willArchive))
            }
        }
    }

    private func emptyRow(_ title: String) -> some View {
        Text(title)
            .font(.system(size: 11))
            .foregroundStyle(.secondary)
            .padding(.leading, ConsoleProjectOutlineMetrics.childIndent + 24)
            .padding(.vertical, ProjectOutlineMetrics.rowPadding)
    }
}

private struct PadCreatingSessionRow: View {
    let item: PadConversationCreation
    let tablet: Bool
    let open: () -> Void
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        let row = PadSessionListRow(grouped: false, selected: false, showsSeparator: false, tablet: tablet)
        Button(action: open) {
            row.label {
                HStack(spacing: 8) {
                    Image(systemName: item.phase == .ready ? "bubble.left" :
                            (item.retryTitle != nil || !item.issue.isEmpty ? "exclamationmark.circle" : "clock"))
                        .foregroundStyle(.secondary).accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(item.title).lineLimit(2)
                            .font(tablet ? PadOutlineMetrics.sessionTitle : PadPhoneTypography(dynamicTypeSize).title)
                        Text([item.phase.rawValue, item.projectName, item.remoteWorkspace == nil ? nil : item.connection.address]
                            .compactMap { $0 }.joined(separator: " · "))
                            .font(.caption).foregroundStyle(.secondary).lineLimit(2)
                    }
                }
                .padding(.vertical, 6).frame(minHeight: 44)
            }
        }
        .buttonStyle(ProjectOutlineRowButtonStyle())
        .modifier(row)
        .accessibilityIdentifier("outline-creation-\(item.id)")
    }
}

private struct PadCreationProgress: View {
    let item: PadConversationCreation
    let primary: PadConnection
    let workspace: PadWorkspace
    let open: () -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var discard = false

    var body: some View {
        if !item.isVisible(on: primary) {
            Text("设备连接已变化。").onAppear { dismiss() }
        } else if item.phase == .startup, let state = item.task, let id = state.failedWorkerSessionID {
            ConversationTaskStartupRecovery(workerSessionId: id, api: {
                guard item.matchesDevice else { throw ClientConnectionError.invalidCredential }
                return ClientSessionStartupAPI(transport: try await item.connection.transport(), route: .paired,
                    sourceSessionId: state.recoverySourceSessionID, logicalSessionID: state.failedWorkerSessionID)
            }, openSession: { sessionID in
                guard item.matchesDevice else { return }
                item.recoveredStartup(workerSessionID: id, sessionID: sessionID)
                dismiss()
            })
        } else {
            NavigationStack {
                Form {
                    Section {
                        Text(item.prompt.isEmpty ? item.title : item.prompt).textSelection(.enabled)
                        if !item.images.isEmpty { Text("\(item.images.count) 张图片").foregroundStyle(.secondary) }
                    }
                    Section {
                        if !item.issue.isEmpty { Text(item.issue).foregroundStyle(.secondary) }
                        if let title = item.retryTitle {
                            Button(title) {
                                item.resume(in: workspace)
                                dismiss()
                            }.corptieFormRow()
                        } else if item.phase == .ready {
                            Button("打开会话", action: open).corptieFormRow()
                        }
                        if item.phase == .rejected || item.phase == .failed {
                            Button("放弃首条消息", role: .destructive) { discard = true }.corptieFormRow()
                        }
                    }
                }
                .navigationTitle(item.phase.rawValue)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .confirmationAction) {
                        Button("完成") { dismiss() }.buttonStyle(.corptieInline)
                    }
                }
                .confirmationDialog("放弃未发送的消息和附件？已创建的会话会保留。", isPresented: $discard, titleVisibility: .visible) {
                    Button("放弃首条消息", role: .destructive) {
                        workspace.creations.removeAll { $0 === item }
                        dismiss()
                    }
                }
            }
            .presentationDetents([.medium, .large])
        }
    }
}

/// Device management keeps independent archive cursors for its recovery list.
struct PadDeviceArchive: View {
    let device: PadWorkspaceDevice
    let gateway: PadConnection
    let active: Bool
    let workspace: PadWorkspace

    @State private var source: PadConnection?
    @State private var sessions: [ClientSession] = []
    @State private var cursor: String?
    @State private var next: String?
    @State private var revision = 0
    @State private var loading = false
    @State private var error: String?

    private struct Request: Equatable {
        let device: PadWorkspaceDevice
        let gateway: String
        let cursor: String?
        let revision: Int
    }

    var body: some View {
        let request = Request(device: device, gateway: gateway.automationNotificationScope,
                              cursor: cursor, revision: revision)
        LazyVStack(alignment: .leading, spacing: 6) {
            Label { Text(device.name) } icon: {
                DeviceBadge(id: device.id, icon: gateway.icon(for: device), side: 20)
            }.font(.subheadline).foregroundStyle(.secondary).lineLimit(1)
            if !device.canOpenSessions {
                Text("此设备仅共享项目目录，无法读取会话。").font(.footnote).foregroundStyle(.secondary)
            } else {
                if let source {
                    let commands = source.projectCommands()
                    if commands.pending?.kind == "task_archive" {
                        Button("核对恢复结果") { Task { await commands.reconcile(source) } }
                            .buttonStyle(.corptieActionRow).disabled(commands.checking || commands.submitting)
                    }
                    if !commands.notice.isEmpty &&
                        (commands.outcome?.pending.kind == "task_archive" || commands.pending != nil) {
                        Text(commands.notice).font(.footnote)
                    }
                    if sessions.isEmpty && !loading && error == nil && next == nil {
                        Text("没有归档会话").font(.footnote).foregroundStyle(.secondary)
                    }
                    ForEach(sessions) { session in
                        PadArchivedSessionRow(session: session, connection: source, active: active && source.connected)
                    }
                }
                if loading {
                    ProgressView().accessibilityLabel("正在读取会话")
                } else if let error {
                    Text(error).font(.footnote).foregroundStyle(.secondary)
                    Button("重试") { revision &+= 1 }.buttonStyle(.corptieActionRow)
                } else if let next {
                    Button("加载更多") { cursor = next }.buttonStyle(.corptieActionRow)
                }
            }
        }
        .task(id: active && device.canOpenSessions ? request : nil) {
            guard active, device.canOpenSessions else { return }
            await load(request)
        }
        .onChange(of: source?.projectCommands().outcome) { _, value in
            guard value?.pending.kind == "task_archive",
                  value?.status == "completed", let source else { return }
            cursor = nil
            revision &+= 1
            if source === gateway { Task { await workspace.inventory(source) } }
        }
    }

    private func load(_ request: Request) async {
        loading = true
        error = nil
        defer { if !Task.isCancelled { loading = false } }
        do {
            let (target, page) = try await gateway.sessionPage(for: device, source: source,
                                                              cursor: request.cursor, archived: true)
            try Task.checkCancellation()
            guard gateway.automationNotificationScope == request.gateway else { return }
            if let tail = page.nextCursor, tail == request.cursor || page.items.isEmpty {
                throw ClientConnectionError.invalidResponse
            }
            source = target
            sessions = PadWorkspace.merge(request.cursor == nil ? [] : sessions, page.items)
            next = page.nextCursor
        } catch {
            guard !Task.isCancelled else { return }
            if case .paired(let id, _) = device.route {
                let direct = PadPairedHosts.shared.session(id: id, address: device.name)
                if !direct.connected, !direct.lanConnectionNotice.isEmpty {
                    self.error = direct.lanConnectionNotice
                    return
                }
            }
            self.error = PadConnection.explain(error)
        }
    }
}

struct PadSharedHostDirectory: View {
    let connection: PadConnection
    let host: ClientSharedHost
    @State private var listing: ClientProjectDirectory?
    @State private var path: String?
    @State private var retry = 0
    @State private var error: String?
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                if let error {
                    Text(error)
                    Button("重试") { retry += 1 }.corptieFormRow()
                } else if let listing {
                    DirectoryPathLabel(listing.path)
                    if let parent = listing.parent { Button("上一级") { path = parent }.corptieFormRow() }
                    ForEach(listing.directories, id: \.self) { name in
                        Button { path = (listing.path as NSString).appendingPathComponent(name) } label: {
                            DirectoryPathLabel(name)
                        }
                        .corptieFormRow()
                    }
                } else { ProgressView() }
            }
            .navigationTitle(host.name)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("完成") { dismiss() }.buttonStyle(.corptieInline) } }
            .task(id: [path ?? "", String(retry)]) {
                listing = nil
                error = nil
                do {
                    let transport = try await connection.transport().readOnlyTransport(to: host)
                    let result = try await ClientSessionAPI(transport: transport).browseProjectDirectory(path)
                    try Task.checkCancellation()
                    listing = result
                } catch {
                    guard !Task.isCancelled else { return }
                    self.error = PadConnection.explain(error)
                }
            }
        }
    }
}

/// A project opened from the cross-host list keeps its own selection, command
/// receipts, timeline and inventory throughout the life of the presentation.
struct PadHostProjectWorkspace: View {
    @State private var workbench = PadWorkbench()
    let connection: PadConnection
    let project: ClientProject?
    let hostName: String
    var initialSession: String? = nil
    @State var workspace = PadWorkspace()
    private var controls: PadControlStore { connection.pairedControls() }
    @State private var controlTab: PadTab?
    @State private var openRequest = 0
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                ProjectTitleLabel(project?.projectTitle ?? ClientProjectTitle(PadL10n("任务会话")))
                    .font(.headline).lineLimit(1)
                ProjectTitleDeviceBadge(.init(id: PadWorkspaceDevice.key(connection.serverID),
                    icon: connection.currentHostIcon, name: PadManagedDevice.displayName(hostName, icon: connection.currentHostIcon)))
                Spacer().layoutPriority(-1)
                Button("完成") { dismiss() }.buttonStyle(.corptieAction)
            }.padding(.horizontal).padding(.vertical, 8)
                .projectDeviceNameHints()
            WorkspaceView(connection: connection, workspace: workspace, workbench: workbench, compactOpenSessionRequest: openRequest,
                onOpenWorktrees: { controlTab = .worktrees },
                openAutomation: { id, preview in controlTab = controls.selectAutomation(id: id, preview: preview) },
                focusedProject: project)
                .environment(controls)
                .onAppear {
                    if let initialSession, openRequest == 0 {
                        workspace.selection = initialSession
                        openRequest += 1
                    }
                }
        }
        .sheet(isPresented: Binding(get: { controlTab != nil }, set: { if !$0 { controlTab = nil } })) {
            if let tab = controlTab {
                PadControlView(tab: tab, connection: connection, store: controls, openSession: { id in
                    controlTab = nil
                    workspace.selection = id
                    openRequest += 1
                })
                .task { controls.activate(tab, connection: connection) }
            }
        }
        .onChange(of: workspace.controlRevision) {
            if !workspace.controlPages.isEmpty { controls.apply(workspace.controlPages) }
            else if let snapshot = workspace.directControlSnapshot { controls.apply(snapshot) }
            else { controls.invalidate(connection) }
        }
        .onChange(of: scenePhase) {
            workspace.messageDeliverySceneChanged(active: scenePhase == .active, connection: connection)
            if scenePhase == .active {
                connection.recoverOnForeground()
            }
            else { controls.pause() }
        }
        .task { await connection.monitorNetwork() }
        .task(id: connection.recoveryRevision) {
            guard connection.networkAvailable, connection.recoveryBlockedMessage == nil else { return }
            await workspace.runRealtime(connection, ownsGlobalNotifications: false)
        }
        .task(id: scenePhase == .active ? workspace.reconciliationKey(connection) : nil) {
            if scenePhase == .active { await workspace.reconcileAutomatically(connection) }
        }
        .onChange(of: workspace.deliveryKey(connection), initial: true) {
            workspace.scheduleMessageDelivery(connection)
        }
    }
}
