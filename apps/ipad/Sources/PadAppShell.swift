import SwiftUI
import UIKit
import Observation
import CorptieClientCore
import CorptieConversation
@preconcurrency import UserNotifications

extension PadConnection {
    var resourceDeviceScope: String { inventoryScope ?? automationNotificationScope }

    func openResource(_ focus: ClientResourceFocus) {
        NotificationCenter.default.post(name: .corptieOpenResource, object: focus, userInfo: ["connection": self])
    }
}

/// Feature state and the single event subscription outlive individual navigation pages.
struct PadAppShell: View {
    @Environment(\.scenePhase) private var scenePhase
    let connection: PadConnection
    let workspace: PadWorkspace
    @State private var controls = PadControlStore()
    @State private var pendingNotification: [AnyHashable: Any]?
    @AppStorage("corptie.mobile.appearance") private var appearance = PadAppearance.system.rawValue
    @State private var navigation = PadMobileNavigation()
    @State private var tabPreferences = PadTabPreferences()
    @State private var sheet: Sheet?
    @State private var wasBackgrounded = false
    private let notificationManager = PadNotificationManager.shared
    private enum Sheet: Identifiable {
        case operation(OperationNotificationEvent)
        case conflict(ConflictProcessingTarget)
        var id: String {
            switch self { case .operation(let event): "operation:" + event.id
            case .conflict(let target): "conflict:" + target.id }
        }
    }

    private var isTablet: Bool {
        UIDevice.current.userInterfaceIdiom == .pad
    }

    private var tab: PadTab {
        get { navigation.selection }
        nonmutating set {
            navigation.open(newValue, visibleTabs: tabPreferences.visibleTabs, isTablet: isTablet)
        }
    }
    private var keyboardViewport: PadKeyboardViewport {
        get { navigation.keyboardViewport }
        nonmutating set { navigation.keyboardViewport = newValue }
    }
    private var resourceFocus: ClientResourceFocus? {
        get { navigation.resourceFocus }
        nonmutating set { navigation.resourceFocus = newValue }
    }
    private var compactOpenSessionRequest: Int {
        get { navigation.compactOpenSessionRequest }
        nonmutating set { navigation.compactOpenSessionRequest = newValue }
    }

    var body: some View {
        appContent
            .background {
                // Keep the window and its navigation mounted while a saved
                // directory becomes live. Only a connected host owns services.
                if connection.connected {
                    synchronizedContent
                } else {
                    Color.clear.frame(width: 0, height: 0)
                        .task(id: connection.inventoryScope) { await workspace.restoreInventory(connection) }
                }
            }
            .overlay(alignment: .topTrailing) {
                if connection.connected {
                    PadOperationBanner(primary: connection, workspace: workspace, workbench: navigation.workbench) { event in
                        navigateFromNotification(event.navigationInfo(scope: connection.operationScope))
                    }
                }
            }
            .preferredColorScheme(PadAppearance(rawValue: appearance)?.scheme)
    }

    private var appContent: some View {
        PadMobileTabs(connection: connection, workspace: workspace, controls: controls,
                      navigation: navigation, preferences: tabPreferences)
        .background {
            Color(uiColor: .systemBackground).ignoresSafeArea()
        }
        .background { PadKeyboardDismissal().frame(width: 0, height: 0) }
        .modifier(PadUnifiedTopScrollEdges(enabled: isTablet && tab == .workspace))
        .overlay(alignment: .top) {
            if isTablet, tab == .workspace {
                PadUnifiedStatusBarBackdrop()
            }
        }
        .sheet(item: $sheet) { destination in
            switch destination {
            case .operation(let event): PadOperationResultView(event: event)
            case .conflict(let target): PadConflictProcessingPanel(target: target, connection: connection)
            }
        }
        .environment(\.padKeyboardViewport, keyboardViewport)
        .onChange(of: scenePhase, initial: true) { _, phase in navigation.scenePhase = phase }
        .alert("通知来源设备未选中", isPresented: Binding(get: { pendingNotification != nil },
            set: { if !$0 { pendingNotification = nil } }), presenting: pendingNotification) { info in
            Button("显示该设备") {
                let id = PadWorkspaceDevice.key(connection.serverID)
                guard !id.isEmpty, let ids = connection.deviceScope?.selection.ids else { return }
                connection.selectWorkspaceDevices(ids.union([id]))
                navigateFromNotification(info)
            }
            Button("取消", role: .cancel) {}
        }
        .onChange(of: connection.automationNotificationScope) { _, _ in pendingNotification = nil }
        .onChange(of: tabPreferences.visibleTabs) { _, tabs in
            if !tabs.contains(navigation.selection) { navigation.selection = .workspace }
        }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillChangeFrameNotification)) { notification in
            updateKeyboardViewport(notification, changing: true)
        }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardDidChangeFrameNotification)) { notification in
            updateKeyboardViewport(notification, changing: false)
        }
    }

    private var connectionServices: some View {
        Color.clear.frame(width: 0, height: 0)
        .onChange(of: navigation.secondaryTab) { _, _ in
            if scenePhase == .active {
                controls.activate(navigation.secondaryTab ?? tab, connection: connection)
            }
            updateNotificationVisibility(sessionID: workspace.selection)
        }
        .onReceive(NotificationCenter.default.publisher(for: .corptieOpenResource)) { notification in
            guard let focus = notification.object as? ClientResourceFocus,
                  let origin = notification.userInfo?["connection"] as? PadConnection else { return }
            if let device = navigation.workbench.source(for: origin) {
                navigation.workbench.selected = device
            } else if origin !== connection { return }
            navigation.resourceScope = origin.resourceDeviceScope
            resourceFocus = focus
            navigation.open(.resources, visibleTabs: tabPreferences.visibleTabs, isTablet: isTablet)
        }
        .task(id: scenePhase == .active ? workspace.reconciliationKey(connection) : nil) {
            guard scenePhase == .active else { return }
            await workspace.reconcileAutomatically(connection)
        }
        // One foreground scene owns one resident event stream. Selecting a
        // Task only changes the local timeline projection; it must never tear
        // down the connection and request another bootstrap snapshot.
        .task { await connection.monitorNetwork() }
        .task(id: [connection.automationNotificationScope, String(connection.recoveryRevision), String(scenePhase == .active)]) {
            if scenePhase == .active { await connection.observeSharedHosts() }
        }
        .onChange(of: workspace.deliveryKey(connection), initial: true) {
            workspace.scheduleMessageDelivery(connection)
        }
        .task(id: [connection.automationNotificationScope, String(connection.recoveryRevision)]) {
            await workspace.restoreInventory(connection)
            guard !Task.isCancelled else { return }
            guard connection.networkAvailable, connection.recoveryBlockedMessage == nil else {
                if connection.recoveryBlockedMessage != nil { workspace.clearInventory() }
                workspace.prepareForegroundRealtime()
                return
            }
            controls.activate(navigation.secondaryTab ?? tab, connection: connection)
            // Keep the single server-pushed stream resident while the scene is
            // backgrounded. iPadOS may suspend the process, but the client must
            // not voluntarily tear down its only notification data source.
            await workspace.runRealtime(connection)
        }
    }

    private func updateKeyboardViewport(_ notification: Notification, changing: Bool) {
        guard let frame = notification.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect,
              let window = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene })
                .flatMap(\.windows).first(where: \.isKeyWindow) else { return }
        let localFrame = window.convert(frame, from: window.screen.coordinateSpace)
        let visible = window.bounds.intersection(localFrame).height > 1
        guard visible != keyboardViewport.isVisible || changing != keyboardViewport.isChanging else { return }
        // System safe-area propagation owns the keyboard animation. Do not
        // run a second, independently timed composer/navigation animation.
        keyboardViewport.isVisible = visible
        keyboardViewport.isChanging = changing
        keyboardViewport.revision &+= 1
    }

    private var synchronizedContent: some View {
        connectionServices
        .onChange(of: scenePhase) {
            workspace.messageDeliverySceneChanged(active: scenePhase == .active, connection: connection)
            if scenePhase == .background { wasBackgrounded = true }
            if scenePhase == .active {
                if wasBackgrounded {
                    wasBackgrounded = false
                    connection.recoverOnForeground()
                }
                controls.activate(navigation.secondaryTab ?? tab, connection: connection)
            }
            else { controls.pause() }
        }
        .onChange(of: tab) {
            if scenePhase == .active { controls.activate(navigation.secondaryTab ?? tab, connection: connection) }
        }
        .onChange(of: connection.showsCurrentDevice) { _, included in
            if included && scenePhase == .active {
                controls.activate(navigation.secondaryTab ?? tab, connection: connection)
            }
        }
        .onChange(of: workspace.controlRevision) {
            if !workspace.controlPages.isEmpty { controls.apply(workspace.controlPages) }
            else if let snapshot = workspace.directControlSnapshot { controls.apply(snapshot) }
            else { controls.invalidate(connection) }
        }
        .onChange(of: workspace.controlResourceRevision) { _, _ in
            NotificationCenter.default.post(name: .corptieResourceCatalogChanged, object: nil)
        }
        .onChange(of: workspace.sessions) { _, sessions in
            notificationManager.syncSessions(sessions, projects: workspace.projects, tasks: workspace.tasks)
        }
        .onChange(of: controls.items[.automations] ?? []) { _, automations in
            notificationManager.syncAutomations(
                automations,
                projects: workspace.projects,
                tasks: workspace.tasks,
                sessions: workspace.sessions
            )
        }
        .onChange(of: workspace.selection) { _, sessionID in
            updateNotificationVisibility(sessionID: sessionID)
        }
        .onChange(of: tab) { _, _ in
            updateNotificationVisibility(sessionID: workspace.selection)
        }
        .onReceive(NotificationCenter.default.publisher(for: .padNotificationNavigationRequested)) { notification in
            navigateFromNotification(notification.userInfo ?? [:])
        }
        .task(id: connection.operationScope) {
            notificationManager.setScope(connection)
            notificationManager.updateVisibility(
                sessionID: workspace.selection,
                tab: navigation.secondaryTab ?? tab,
                sceneIsActive: scenePhase == .active
            )
            notificationManager.syncSessions(workspace.sessions, projects: workspace.projects, tasks: workspace.tasks)
            notificationManager.syncAutomations(
                controls.items[.automations] ?? [],
                projects: workspace.projects,
                tasks: workspace.tasks,
                sessions: workspace.sessions
            )
            if let pending = notificationManager.takePendingNavigation() {
                navigateFromNotification(pending)
            }
            await notificationManager.requestAuthorizationIfNeeded()
        }
        .onChange(of: scenePhase) { _, phase in
            notificationManager.updateVisibility(
                sessionID: workspace.selection,
                tab: navigation.secondaryTab ?? tab,
                sceneIsActive: phase == .active
            )
            if phase == .active {
                PadOperationNotifications.shared.recover(connection: connection)
                if connection.cloudSignedIn && !connection.busy {
                    Task { await connection.refreshCloudDevices(reportSuccess: false) }
                }
            }
        }
        .onDisappear { controls.pause() }
    }

    private func updateNotificationVisibility(sessionID: String?) {
        notificationManager.updateVisibility(
            sessionID: sessionID,
            tab: navigation.secondaryTab ?? tab,
            sceneIsActive: scenePhase == .active
        )
    }

    private func navigateFromNotification(_ userInfo: [AnyHashable: Any]) {
        guard connection.showsCurrentDevice else {
            pendingNotification = userInfo
            return
        }
        if let id = userInfo["operationEventId"] as? String {
            let operations = PadOperationNotifications.shared
            guard userInfo["operationScope"] as? String == connection.operationScope,
                  operations.matches(connection), operations.result(id) != nil else { return }
            operations.markRead(id)
            if operations.banner?.id == id { operations.banner = nil }
        }
        if let id = userInfo["operationEventId"] as? String, id.hasPrefix("conflict-decision:"),
           let session = userInfo["sessionId"] as? String {
            let event = PadOperationNotifications.shared.result(id)
            sheet = .conflict(.init(sessionID: session, messageID: userInfo["decisionMessageId"] as? String ?? event?.decisionMessageID ?? id,
                                    title: event?.name ?? "合并冲突处理", reason: event?.summary ?? "", jobID: event?.jobID ?? userInfo["jobId"] as? String))
            return
        }
        if userInfo["destination"] as? String == "operation", let id = userInfo["operationEventId"] as? String,
           !id.hasPrefix("child-discard:"),
           let event = PadOperationNotifications.shared.result(id) { sheet = .operation(event) }
        if userInfo["destination"] as? String == "operation", let id = userInfo["repositoryId"] as? String {
            controls.selections[.repositories] = id
            controls.routes[.worktrees] = PadControlSelection(kind: .repositories, id: id)
            controls.worktrees.pendingNotificationJobID = userInfo["jobId"] as? String
            controls.worktrees.pendingNotificationWorktreeID = userInfo["worktreeId"] as? String
            tab = .worktrees
        } else if let sessionID = userInfo["sessionId"] as? String, !sessionID.isEmpty {
            workspace.selection = sessionID
            compactOpenSessionRequest &+= 1
            tab = .workspace
        } else if userInfo["destination"] as? String == "automation" {
            if let automationID = userInfo["automationId"] as? String {
                controls.selectAutomation(id: automationID)
            }
            tab = .automations
        } else {
            tab = .workspace
        }
    }
}

/// One stationary backdrop for the entire iPad workspace, not one per column.
private struct PadUnifiedStatusBarBackdrop: View {
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

    var body: some View {
        GeometryReader { geometry in
            let topInset = geometry.safeAreaInsets.top
            let height = PadStatusBarBackdropLayout.height(topInset: topInset)
            Group {
                if reduceTransparency {
                    Rectangle().fill(WorkbenchCanvasSurface.defaultColor)
                } else {
                    Rectangle().fill(.regularMaterial)
                }
            }
            .frame(height: height)
            .mask {
                LinearGradient(stops: [
                    .init(color: .black, location: 0),
                    .init(color: .black, location: PadStatusBarBackdropLayout.solidStop(topInset: topInset)),
                    .init(color: .clear, location: 1)
                ], startPoint: .top, endPoint: .bottom)
            }
            .offset(y: -topInset)
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}

private struct PadUnifiedTopScrollEdges: ViewModifier {
    let enabled: Bool

    @ViewBuilder func body(content: Content) -> some View {
        if #available(iOS 26.0, *), enabled {
            content.scrollEdgeEffectHidden(true, for: .top)
        } else {
            content
        }
    }
}

/// Presentation state crosses the SwiftUI/UIKit boundary without replacing any
/// hosting root on message delivery. Business stores remain owned by PadAppShell.
@MainActor @Observable
final class PadMobileNavigation {
    let workbench = PadWorkbench()
    var quotaDestination: ProviderQuotaDestination?
    var openDevices = false
    var selection = PadTab.workspace
    var secondaryTab: PadTab?
    var resourceScope: String?
    var resourceFocus: ClientResourceFocus?
    var compactOpenSessionRequest = 0
    var keyboardViewport = PadKeyboardViewport()
    var scenePhase = ScenePhase.active

    func open(_ destination: PadTab, visibleTabs: [PadTab], isTablet: Bool) {
        if isTablet || visibleTabs.contains(destination) {
            secondaryTab = nil
            selection = destination
        } else {
            // A business link may open a hidden module, but must not change the
            // user's Tab configuration or insert a sixth/temporary Tab.
            secondaryTab = destination
        }
    }
}

/// Only the window owns the bottom controls. Individual scroll views reserve
/// their space without mounting another selector or changing its identity.
struct PadMobileTabs: View {
    let connection: PadConnection
    let workspace: PadWorkspace
    let controls: PadControlStore
    let navigation: PadMobileNavigation
    let preferences: PadTabPreferences
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    private var isTablet: Bool { UIDevice.current.userInterfaceIdiom == .pad }

    var body: some View {
        GeometryReader { geometry in
            let layout = PadWorkspaceLayoutPolicy.columns(
                isRegularWidth: isTablet && horizontalSizeClass == .regular, width: geometry.size.width)
            let bottom = geometry.safeAreaInsets.bottom
            pages
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .safeAreaInset(edge: .bottom, spacing: 0) {
                    if !isTablet && navigation.selection != .workspace {
                        PadBottomBarInset(isPhone: true, bottomSafeArea: bottom,
                                          keyboardVisible: navigation.keyboardViewport.isVisible)
                    }
                }
                .overlay(alignment: .bottomLeading) {
                    PadMobileBottomBar(navigation: navigation, preferences: preferences, connection: connection,
                                       workspace: workspace, isPhone: !isTablet, bottomSafeArea: bottom)
                        .frame(maxWidth: .infinity)
                        .modifier(PadWorkspaceColumnFrame(layout: layout, width: navigation.workbench.columnWidth))
                }
        }
        .onChange(of: hasHost) { _, connected in
            if !connected {
                navigation.secondaryTab = nil
                navigation.selection = .workspace
                navigation.openDevices = false
            }
        }
    }

    private var hasHost: Bool {
        connection.connected || navigation.workbench.devices.contains { $0.connection.connected && $0.directoryOnly == nil }
    }

    @ViewBuilder private var pages: some View {
        if isTablet {
            ZStack {
                ForEach(hasHost ? PadTab.allCases : [.workspace]) { page in
                    let visible = navigation.selection == page
                    residentPage(page)
                        .opacity(visible ? 1 : 0)
                        .allowsHitTesting(visible)
                        .accessibilityHidden(!visible)
                }
            }
        } else {
            PadPhoneTabs(navigation: navigation, visibleTabs: hasHost ? preferences.visibleTabs : [.workspace],
                         selection: navigation.selection, secondaryTab: navigation.secondaryTab, page: residentPage)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .ignoresSafeArea(.container, edges: navigation.selection == .workspace ||
                                 navigation.keyboardViewport.isVisible ? .vertical : .top)
        }
    }

    private func residentPage(_ page: PadTab) -> some View {
        PadResidentTabPage(page: page, connection: connection, workspace: workspace, controls: controls,
                           navigation: navigation, preferences: preferences, isTablet: isTablet)
    }
}

private struct PadResidentTabPage: View {
    let page: PadTab
    let connection: PadConnection
    let workspace: PadWorkspace
    let controls: PadControlStore
    @Bindable var navigation: PadMobileNavigation
    let preferences: PadTabPreferences
    let isTablet: Bool

    private var active: Bool {
        navigation.secondaryTab == page || (navigation.secondaryTab == nil && navigation.selection == page)
    }

    var body: some View {
        content
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .environment(navigation.workbench)
            .environment(\.padKeyboardViewport, navigation.keyboardViewport)
            .environment(\.openProviderQuota, { destination in
                navigation.quotaDestination = destination
                open(.settings)
            })
            .environment(\.scenePhase, navigation.scenePhase)
            .safeAreaInset(edge: .bottom, spacing: 0) {
                if isTablet && page != .workspace {
                    PadBottomBarInset(isPhone: false, bottomSafeArea: 0, keyboardVisible: false)
                }
            }
            .safeAreaInset(edge: .top, spacing: 0) {
                if navigation.secondaryTab == page {
                    HStack {
                        Text(page.title).font(.headline)
                        Spacer()
                        Button("完成") { navigation.secondaryTab = nil }.buttonStyle(.corptieAction)
                    }
                    .padding()
                }
            }
    }

    @ViewBuilder private var content: some View {
        switch page {
        case .workspace:
            WorkspaceView(connection: connection, workspace: workspace,
                workbench: navigation.workbench,
                compactOpenSessionRequest: navigation.compactOpenSessionRequest, isMainWorkspace: true,
                onOpenWorktrees: { open(.worktrees) },
                openAutomation: { id, preview in
                    guard connection.connected else { return }
                    if let destination = controls.selectAutomation(id: id, preview: preview) { open(destination) }
                }, navigationGesturesEnabled: active)
                .environment(controls)
        case .automations, .worktrees:
            PadControlView(tab: page, connection: connection, store: controls, openSession: openSession,
                           active: active && navigation.scenePhase == .active, workbench: navigation.workbench,
                           openOnDevice: { id, source in openSession(id, on: source) })
        case .resources:
            resourceBrowser
        case .settings:
            PadSettingsView(connection: connection, workspace: workspace, controls: controls,
                            tabPreferences: preferences, navigation: navigation, active: active && navigation.scenePhase == .active,
                            showsDoneButton: false)
        }
    }

    private var resourceBrowser: some View {
        let workbench = navigation.workbench
        var seen = Set<String>()
        let devices = workbench.devices.compactMap { source -> ResourceDevice? in
            let device = source.connection
            let scope = device.resourceDeviceScope
            let key = source.directoryOnly == nil ? scope : "directory:" + source.device.id
            guard seen.insert(key).inserted else { return nil }
            let issue = source.directoryOnly != nil ? "此连接仅供浏览目录" : (!device.connected ? "设备未连接" : nil)
            return ResourceDevice(key: key, name: source.titleDevice.name, badge: source.titleDevice, issue: issue,
                projects: source.workspace.projects.map { ($0.id, $0.displayName) },
                api: {
                    guard workbench.contains(source), source.directoryOnly == nil,
                          device.resourceDeviceScope == scope,
                          device.connected else { throw ClientConnectionError.invalidCredential }
                    let transport = try await device.transport()
                    guard workbench.contains(source), device.connected, device.resourceDeviceScope == scope else { throw ClientConnectionError.invalidCredential }
                    return ClientResourceAPI(transport: transport, route: .pairedDevice)
                }, openSession: { id in
                    guard device.resourceDeviceScope == scope else { return }
                    openSession(id, on: source)
                })
        }
        let selected = workbench.selected
        let project = selected.flatMap { source in
            source.workspace.selection.flatMap { source.workspace.detailSession($0)?.projectId }
        }
        let current = devices.first { $0.key == selected?.connection.resourceDeviceScope }
        return ResourceBrowser(focus: Binding(get: {
            guard let device = devices.first(where: { $0.key == navigation.resourceScope }),
                  workbench.devices.contains(where: { $0.connection.resourceDeviceScope == device.key && $0.connection.connected })
            else { return nil }
            return navigation.resourceFocus.map(device.scoped)
        }, set: { value in
            guard active else { return }
            guard let value else { navigation.resourceFocus = nil; navigation.resourceScope = nil; return }
            for device in devices {
                guard let raw = device.raw(value), workbench.devices.contains(where: {
                    $0.directoryOnly == nil && $0.connection.resourceDeviceScope == device.key && $0.connection.connected
                }) else { continue }
                navigation.resourceScope = device.key
                navigation.resourceFocus = raw
                return
            }
        }), active: active, devices: devices, currentProjectId: project.flatMap { current?.scoped($0) })
    }

    private func openSession(_ id: String, on source: PadOutlineDevice) {
        guard navigation.workbench.contains(source) else { return }
        navigation.workbench.selected = source
        source.workspace.selection = id
        navigation.compactOpenSessionRequest &+= 1
        navigation.open(.workspace, visibleTabs: preferences.visibleTabs, isTablet: isTablet)
    }

    private func open(_ destination: PadTab) {
        guard connection.connected || navigation.workbench.devices.contains(where: { $0.connection.connected && $0.directoryOnly == nil }) else { return }
        navigation.open(destination, visibleTabs: preferences.visibleTabs, isTablet: isTablet)
    }
    private func openSession(_ id: String) {
        workspace.selection = id
        navigation.compactOpenSessionRequest &+= 1
        open(.workspace)
    }
}

struct PadPhoneDeviceEmptyState: View {
    let connection: PadConnection

    var body: some View {
        if connection.discoveringSharedHosts {
            ProgressView().accessibilityLabel("正在读取所选设备")
        } else {
            Text("所选设备暂不可用，可在底部选择其他设备。")
                .font(.subheadline).foregroundStyle(.secondary)
        }
    }
}

struct PadWorkspaceDeviceButton: View {
    @ObservedObject private var profile = AccountProfileStore.shared
    let connection: PadConnection
    let workspace: PadWorkspace
    let workbench: PadWorkbench
    let manageDevices: () -> Void

    var body: some View {
        if let scope = connection.deviceScope {
            let phone = UIDevice.current.userInterfaceIdiom == .phone
            let sources = workbench.devicesByID
            let rows = connection.managedDevices(includeCloud: !profile.requiresProfileLogin) { device in
                sources[device.id]?.relayStatus(for: device, via: connection)
            }
            let options = rows.compactMap { row in
                let source = row.host.flatMap { sources[$0.id] }
                return row.selectorOption(connection: connection, workspace: workspace,
                                          loading: source?.loading == true, issue: source?.remoteIssue)
            }
            GlobalDeviceSelector(devices: options, selection: Binding(
                get: { scope.selection.ids }, set: { connection.selectWorkspaceDevices($0) }
            ), diameter: phone ? PadBottomTabBar.phoneHeight : PadBottomTabBar.tabletHeight, retry: { id in
                guard let source = sources[id], workbench.contains(source),
                      source.gatewayScope == connection.automationNotificationScope else { return }
                source.retryRemote()
            }, manageDevices: manageDevices)
            .padGlassSurface(in: Circle(), interactive: true)
            .accessibilityIdentifier(phone ? "phone-device-selector" : "project-outline-devices")
        }
    }
}

private struct PadMobileBottomBar: View {
    @Bindable var navigation: PadMobileNavigation
    @State private var managingDevices = false
    let preferences: PadTabPreferences
    let connection: PadConnection
    let workspace: PadWorkspace
    let isPhone: Bool
    let bottomSafeArea: CGFloat

    private func openDevices() {
        guard isPhone && connection.connected else {
            managingDevices = true
            return
        }
        navigation.openDevices = true
        navigation.open(.settings, visibleTabs: preferences.visibleTabs, isTablet: false)
    }

    private var deviceSettings: some View {
        NavigationStack {
            PadDeviceSettingsView(connection: connection, workspace: workspace) { managingDevices = false }
                .navigationTitle("设备管理")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .confirmationAction) {
                        Button("完成") { managingDevices = false }.buttonStyle(.corptieInline)
                    }
                }
        }
    }

    var body: some View {
        let hidden = isPhone && (navigation.keyboardViewport.isVisible ||
            (navigation.selection == .workspace && !navigation.workbench.compactPath.isEmpty))
        let tabs = PadBottomTabBar(selection: $navigation.selection, tabs: preferences.visibleTabs,
                                   isPhone: isPhone, showsTabs: connection.connected || navigation.workbench.devices.contains { $0.connection.connected && $0.directoryOnly == nil })
        PadBottomControls(tabs: tabs) {
            PadWorkspaceDeviceButton(connection: connection, workspace: workspace, workbench: navigation.workbench) {
                openDevices()
            }
        }
        .padding(.top, isPhone ? PadBottomTabBar.phoneTopPadding : 0)
        .padding(.bottom, isPhone ? PadBottomTabBar.phoneBottomPadding(safeArea: bottomSafeArea) : 0)
        .fixedSize(horizontal: false, vertical: true)
        // A push or keyboard covers the bar without dismissing a selector sheet.
        .opacity(hidden ? 0 : 1)
        .allowsHitTesting(!hidden)
        .accessibilityHidden(hidden)
        .sheet(isPresented: $managingDevices) { deviceSettings }
    }
}

/// UIKit owns tab transitions. Cached
/// hosts also retain temporarily disabled pages; configuration never rebuilds
/// a message timeline, navigation stack, Detail state or network subscription.
private final class PadPhoneTabController: UITabBarController {
    var appeared: (() -> Void)?

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        appeared?()
    }
}

private struct PadPhoneTabs<Page: View>: UIViewControllerRepresentable {
    let navigation: PadMobileNavigation
    let visibleTabs: [PadTab]
    let selection: PadTab
    let secondaryTab: PadTab?
    @ViewBuilder let page: (PadTab) -> Page

    func makeCoordinator() -> Coordinator { Coordinator(navigation: navigation) }

    func makeUIViewController(context: Context) -> UITabBarController {
        let controller = PadPhoneTabController()
        controller.mode = .tabBar
        controller.view.tintColor = .systemIndigo
        controller.view.backgroundColor = .clear
        controller.customizableViewControllers = []
        context.coordinator.controller = controller
        controller.appeared = { [weak coordinator = context.coordinator] in
            coordinator?.reconcileSecondary()
        }
        updateUIViewController(controller, context: context)
        return controller
    }

    func updateUIViewController(_ controller: UITabBarController, context: Context) {
        let coordinator = context.coordinator
        let selected = visibleTabs.contains(selection) ? selection : .workspace
        if coordinator.visibleTabs != visibleTabs {
            // A cached directory only needs the outline. Mount the remaining
            // hosts once the gateway is live, keeping the existing list host.
            let pages = visibleTabs == [.workspace] ? visibleTabs : PadTab.allCases
            for tab in pages where coordinator.hosts[tab] == nil {
                let host = UIHostingController(rootView: page(tab))
                host.view.backgroundColor = .clear
                coordinator.hosts[tab] = host
            }
            // Select a surviving host before changing the list. Never give
            // UIKit >5 controllers, so it cannot synthesize a More item.
            if let host = coordinator.hosts[selected], controller.viewControllers?.contains(host) == true {
                controller.selectedViewController = host
            }
            controller.setViewControllers(visibleTabs.compactMap { coordinator.hosts[$0] }, animated: false)
            controller.customizableViewControllers = []
            coordinator.visibleTabs = visibleTabs
        }
        if let host = coordinator.hosts[selected], controller.selectedViewController !== host {
            controller.selectedViewController = host
        }
        if !controller.isTabBarHidden { controller.setTabBarHidden(true, animated: false) }
        coordinator.reconcileSecondary()
    }

    final class Coordinator: NSObject, UIAdaptivePresentationControllerDelegate {
        let navigation: PadMobileNavigation
        var hosts: [PadTab: UIHostingController<Page>] = [:]
        var visibleTabs: [PadTab] = []
        weak var controller: UITabBarController?
        private var presentedTab: PadTab?
        private var transitioning = false

        init(navigation: PadMobileNavigation) { self.navigation = navigation }

        func reconcileSecondary() {
            guard let controller, !transitioning else { return }
            if let presentedTab, presentedTab != navigation.secondaryTab {
                guard controller.presentedViewController === hosts[presentedTab] else { return }
                transitioning = true
                controller.dismiss(animated: true) { [weak self] in
                    guard let self else { return }
                    self.presentedTab = nil
                    self.transitioning = false
                    self.reconcileSecondary()
                }
            } else if presentedTab == nil, let target = navigation.secondaryTab,
                      let host = hosts[target], controller.presentedViewController == nil,
                      controller.view.window != nil, !visibleTabs.contains(target) {
                presentedTab = target
                transitioning = true
                controller.present(host, animated: true) { [weak self] in
                    guard let self else { return }
                    self.transitioning = false
                    self.reconcileSecondary()
                }
                host.presentationController?.delegate = self
            }
        }

        func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
            presentedTab = nil
            navigation.secondaryTab = nil
        }
    }
}

struct PadPhoneAccountPage: View {
    let connection: PadConnection
    let workspace: PadWorkspace
    var fromDevices = false
    @Environment(\.dismiss) private var dismiss
    @State private var showDevices = false
    @State private var showLogin = false
    @State private var recoveryEmail: String?

    private var retry: (() -> Void)? {
        guard connection.cloudAccountNeedsRecovery, connection.cloudAccountState != .restoring else { return nil }
        return { Task { await connection.retryCloudRestore() } }
    }

    private var retryTarget: (() -> Void)? {
        guard let mac = connection.failedCloudTarget else { return nil }
        return { Task { await connection.connectCloud(to: mac) } }
    }

    var body: some View {
        CorptieAccountView(
            signedIn: connection.cloudSignedIn,
            busy: connection.busy || connection.cloudSignInPreparing || connection.cloudAccountState == .restoring,
            directory: connection.accountDeviceDirectory,
            host: connection.accountHostPresentation(realtimeConnected: workspace.realtimeConnected,
                                                     hasInterrupted: workspace.realtimePausedAt != nil),
            targetNotice: connection.targetNotice, retryTarget: retryTarget, targetNeedsUpdate: connection.targetUpdate != nil,
            signIn: {
                if connection.cloudAccountState == .storageUnavailable {
                    Task { await connection.retryCloudRestore() }
                    return
                }
                recoveryEmail = nil
                showLogin = true
            },
            signOut: { Task { await connection.signOutCloud() } },
            manageDevices: {
                if fromDevices { dismiss() } else { showDevices = true }
            },
            resetPassword: { email in
                recoveryEmail = email
                showLogin = true
            },
            notice: connection.accountNotice,
            retry: retry, needsLogin: connection.cloudNeedsLogin, directoryState: connection.accountDirectory,
            refreshDevices: { Task { await connection.refreshCloudDevices() } },
            refreshProfile: { Task { await connection.refreshAccountProfile() } }
        )
        .refreshable { await connection.refreshAccountProfile() }
        .navigationTitle("我的账号")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.visible, for: .navigationBar)
        .navigationDestination(isPresented: $showDevices) {
            PadDeviceSettingsView(connection: connection, workspace: workspace,
                                  fromAccount: true, disconnected: { showDevices = false })
                .navigationTitle(PadSettingsTab.devices.title)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar(.visible, for: .navigationBar)
        }
        .fullScreenCover(isPresented: $showLogin) {
            MobileCloudLogin(connection: connection, recoveryEmail: recoveryEmail)
        }
    }
}

enum PadNavigationColors {
    static let accent = Color.indigo
    static let selection = Color.indigo.opacity(0.14)
    static let sidebar = Color(uiColor: .secondarySystemBackground)
}

private struct PadSettingsView: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    let connection: PadConnection
    let workspace: PadWorkspace
    let controls: PadControlStore
    let tabPreferences: PadTabPreferences
    let navigation: PadMobileNavigation
    let active: Bool
    @State private var settingsPath: [PadSettingsTab] = []
    @State private var providerPage = ProviderSettingsState()
    var showsDoneButton = true
    @State private var selectedTab = PadSettingsTab.general
    @AppStorage("corptie.mobile.appearance") private var appearance = PadAppearance.system.rawValue
    private var phone: Bool { UIDevice.current.userInterfaceIdiom == .phone }

    private var compact: Bool {
        phone || PadSettingsNavigationPolicy.usesStack(isCompactWidth: horizontalSizeClass == .compact)
    }
    private var visibleSettings: PadSettingsTab? {
        guard active else { return nil }
        return compact ? settingsPath.first : selectedTab
    }

    var body: some View {
        Group {
            if compact {
                compactSettings
            } else {
                regularSettings
            }
        }
        .tint(phone ? Color.primary : PadNavigationColors.accent)
        .onChange(of: compact) { _, isCompact in
            if isCompact { settingsPath = [selectedTab] }
        }
        .onChange(of: navigation.openDevices, initial: true) { _, requested in
            guard requested else { return }
            selectedTab = .devices
            settingsPath = [.devices]
            navigation.openDevices = false
        }
        .onChange(of: navigation.quotaDestination, initial: true) { _, destination in
            guard let destination else { return }
            installProviderDevices()
            selectedTab = .provider
            settingsPath = [.provider]
            providerPage.open(destination)
            navigation.quotaDestination = nil
        }
    }

    private func installProviderDevices() {
        providerPage.install(providerDevices())
    }

    private var selectedDevices: [PadOutlineDevice] { navigation.workbench.devices }

    private var deviceKeys: [String] {
        selectedDevices.map { $0.id.uuidString + $0.connection.resourceDeviceScope + String($0.connection.connected) }
    }

    private func providerDevices() -> [ProviderSettingsHost] {
        selectedDevices.compactMap { source in
            let target = source.connection
            guard source.directoryOnly == nil, !target.serverID.isEmpty else { return nil }
            let scope = target.resourceDeviceScope
            return ProviderSettingsHost(id: target.serverID, name: source.titleDevice.name, expectedServer: target.serverID,
                                        principalID: target.deviceID.flatMap(UUID.init(uuidString:))) {
                guard navigation.workbench.contains(source), target.resourceDeviceScope == scope, target.connected else {
                    throw ClientConnectionError.invalidCredential
                }
                let transport = try await target.transport()
                guard target.resourceDeviceScope == scope else { throw ClientConnectionError.invalidCredential }
                return transport
            }
        }
    }

    @State private var settingsSource: UUID?

    @ViewBuilder private func hostSettings(_ tab: PadSettingsTab) -> some View {
        let available = selectedDevices.filter { $0.directoryOnly == nil }
        let target = selectedDevices.count == 1 ? available.first : available.first { $0.id == settingsSource }
        VStack(alignment: .leading, spacing: 8) {
            if selectedDevices.count > 1 {
                CorptiePicker("设备", selection: $settingsSource) {
                    Text("选择设备").tag(UUID?.none)
                    ForEach(available) { source in
                        Text(source.titleDevice.name).tag(Optional(source.id))
                    }
                }.padding(.horizontal)
            }
            if let target, target.connection.connected {
                let device = target.connection
                Group {
                    switch tab {
                    case .roles:
                        PadRoleSettings(connection: device, store: target.controls, workspace: target.workspace,
                                        active: visibleSettings == .roles, compact: compact, onChatSubmitted: {
                            guard navigation.workbench.contains(target) else { return }
                            navigation.workbench.selected = target
                            navigation.selection = .workspace
                        })
                        .onChange(of: visibleSettings == .roles, initial: true) { _, visible in
                            target.controls.setRolesVisible(visible, connection: device)
                        }
                        .onDisappear { target.controls.setRolesVisible(false, connection: device) }
                    case .memory: DeviceMemorySettings(connection: device, active: visibleSettings == .memory)
                    default: DeviceConnectionSettings(connection: device, showsProxy: tab == .proxy, active: visibleSettings == tab)
                    }
                }.id([target.id.uuidString, device.resourceDeviceScope, tab.rawValue])
            } else {
                ContentUnavailableView(available.isEmpty && !selectedDevices.isEmpty ? "此连接仅供浏览目录" :
                    target == nil ? "选择设备" : "设备未连接", systemImage: "desktopcomputer")
            }
        }
    }

    private var phoneCategories: some View {
        List {
            Section {
                NavigationLink {
                    PadPhoneAccountPage(connection: connection, workspace: workspace)
                } label: {
                    AccountIdentityLabel(signedIn: connection.cloudSignedIn, style: .settings,
                                         needsLogin: connection.cloudNeedsLogin)
                        .padding(.vertical, 6)
                }
                .buttonStyle(.corptieContainer)
                .accessibilityHint("打开我的账号")
                .accessibilityIdentifier("settings.account")
            }
            ForEach(PadSettingsGroup.allCases) { group in
                Section(PadL10n(group.rawValue)) {
                    ForEach(group.phoneTabs) { tab in
                        NavigationLink(value: tab) {
                            HStack(spacing: 12) {
                                Image(systemName: tab.symbol).font(.body)
                                    .frame(width: 30, height: 30)
                                    .background(.primary.opacity(0.05), in: RoundedRectangle(cornerRadius: 9))
                                Text(tab.title).font(.body.weight(.medium))
                                if tab == .appearance {
                                    Spacer()
                                    Text(appearance).font(.subheadline).foregroundStyle(.secondary)
                                }
                            }
                            .foregroundStyle(.primary).frame(minHeight: 36)
                        }
                        .accessibilityIdentifier("settings.tab.\(tab.rawValue)")
                    }
                }
            }
        }
        .listStyle(.insetGrouped)
        .accessibilityIdentifier("settings.categories")
    }
    private var compactSettings: some View {
        NavigationStack(path: $settingsPath) {
            Group {
                if phone { phoneCategories } else { categories }
            }
                .navigationTitle("设置")
                .navigationBarTitleDisplayMode(phone ? .large : .inline)
                .toolbar { doneToolbar }
                .navigationDestination(for: PadSettingsTab.self) { tab in
                    settingsDetail(for: tab)
                        .navigationTitle(tab.title)
                        .navigationBarTitleDisplayMode(.inline)
                        .toolbar { doneToolbar }
                }
        }
    }

    private var regularSettings: some View {
        HStack(spacing: 0) {
            VStack(alignment: .leading, spacing: 0) {
                Text("设置").font(.headline).padding(.horizontal, 16)
                    .frame(height: 44).accessibilityAddTraits(.isHeader)
                categories
            }
            .frame(width: PadSettingsNavigationPolicy.outlineWidth)
            .background(PadNavigationColors.sidebar)
            Divider()
            NavigationStack {
                settingsDetail(for: selectedTab)
                    .navigationTitle(selectedTab.title)
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar { doneToolbar }
            }
            .id(selectedTab == .tokenUsage ? PadSettingsTab.provider : selectedTab)
        }
    }

    private var categories: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                ForEach(PadSettingsGroup.allCases) { group in
                    VStack(alignment: .leading, spacing: 5) {
                        Text(PadL10n(group.rawValue))
                            .font(.system(size: 13, weight: .medium))
                            .foregroundStyle(.secondary).padding(.horizontal, 16)
                            .accessibilityAddTraits(.isHeader)
                        VStack(spacing: 0) {
                            ForEach(group.tabs) { tab in
                                category(tab)
                                if compact && tab != group.tabs.last { Divider().padding(.leading, 50) }
                            }
                        }
                        .background(compact ? Color(uiColor: .systemBackground) : Color.clear)
                    }
                }
            }
            .padding(.vertical, 12)
        }
        .background(PadNavigationColors.sidebar)
        .accessibilityIdentifier("settings.categories")
    }

    private func category(_ tab: PadSettingsTab) -> some View {
        let selected = !compact && selectedTab == tab
        return Button {
            selectedTab = tab
            if compact { settingsPath = [tab] }
        } label: {
            HStack(spacing: 12) {
                Image(systemName: tab.symbol).font(.system(size: 16)).frame(width: 22)
                Text(tab.title).font(.system(size: compact ? 17 : 15, weight: selected ? .semibold : .regular))
                Spacer(minLength: 0)
                if compact {
                    Image(systemName: "chevron.right").font(.caption.weight(.medium)).foregroundStyle(.tertiary)
                }
            }
            .foregroundStyle(selected ? PadNavigationColors.accent : Color.primary)
            .padding(.horizontal, 16).frame(minHeight: compact ? 50 : 44)
            .contentShape(Rectangle())
            .background(selected ? PadNavigationColors.selection : Color.clear)
            .overlay(alignment: .leading) {
                if selected { PadNavigationColors.accent.frame(width: 3) }
            }
        }
        .buttonStyle(.corptieContainer)
        .accessibilityIdentifier("settings.tab.\(tab.rawValue)")
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    @ViewBuilder
    private func settingsDetail(for tab: PadSettingsTab) -> some View {
        switch tab {
        case .general:
            PadGeneralSettingsView(connection: connection, workspace: workspace, tabPreferences: tabPreferences)
        case .provider, .tokenUsage:
            let online = selectedDevices.contains { $0.connection.connected && $0.connection.networkAvailable && !$0.connection.streamInterrupted }
            ProviderSettingsPanel(model: providerPage, active: visibleSettings == tab && online,
                                  showsUsage: tab == .tokenUsage, connectionID: connection.deliveryTransportGeneration,
                                  brand: { _, name in
                Text(verbatim: name).font(.callout.weight(.semibold))
            }) { common in
                ProviderCommonSettingsView(state: common) { scene, selection, settings in
                    PairedDefaultsModelButton(scene: scene, selection: selection, settings: settings, load: common.models)
                }
            }
            .environment(\.phoneProviderSettings, phone)
            .padding(.horizontal, phone ? 16 : 14)
            .padding(.top, 8)
            .background {
                if phone { Color(uiColor: .systemGroupedBackground).ignoresSafeArea() }
            }
            .onChange(of: deviceKeys, initial: true) { _, _ in installProviderDevices() }
        case .appearance:
            PadAppearanceSettings()
        case .notifications:
            PadNotificationSettingsView()
        case .roles, .proxy, .gateway, .memory:
            hostSettings(tab)
        case .archivedSessions:
            PadArchivedSettings(connection: connection, workspace: workspace,
                                active: visibleSettings == .archivedSessions)
                .id([connection.serverID, connection.address, connection.deviceID ?? ""])
        case .devices:
            PadDeviceSettingsView(connection: connection, workspace: workspace) {
                dismiss()
            }
        }
    }

    @ToolbarContentBuilder
    private var doneToolbar: some ToolbarContent {
        if showsDoneButton {
            ToolbarItem(placement: .confirmationAction) {
                Button("完成") { dismiss() }.buttonStyle(.corptieInline)
            }
        }
    }
}

enum PadAppearance: String, CaseIterable {
    case system = "跟随系统", light = "浅色", dark = "深色"
    var scheme: ColorScheme? {
        switch self {
        case .system: nil
        case .light: .light
        case .dark: .dark
        }
    }
}

private struct PadAppearanceSettings: View {
    @AppStorage("corptie.mobile.appearance") private var appearance = PadAppearance.system.rawValue
    var body: some View {
        Form {
            Section("本机外观") {
                Picker("外观", selection: $appearance) {
                    ForEach(PadAppearance.allCases, id: \.rawValue) { Text(PadL10n($0.rawValue)).tag($0.rawValue) }
                }
                .pickerStyle(.segmented)
            }
        }
    }
}

private struct PadGeneralSettingsView: View {
    let connection: PadConnection
    let workspace: PadWorkspace
    let tabPreferences: PadTabPreferences

    var body: some View {
        Form {
            if UIDevice.current.userInterfaceIdiom == .phone {
                PadTabConfigurationView(preferences: tabPreferences).sections
            }
            Section {
                LabeledContent("版本", value: Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "—")
                Button("语言与系统设置") {
                    if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
                }.corptieFormRow()
                LabeledContent("服务器", value: connection.serverID)
                LabeledContent("实时同步", value: workspace.liveStatus)
            } header: {
                Text("通用")
            } footer: {
                Text("会话、自动化、Worktree 与 BOT 数据均由已配对的 Mac 通过长连接主动推送。")
            }
            if UIDevice.current.userInterfaceIdiom != .phone {
                Section {
                    NavigationLink {
                        PadTabConfigurationView(preferences: tabPreferences)
                    } label: {
                        LabeledContent("Tab 栏", value: String(format: PadL10n("已启用 %lld / 5 项"), tabPreferences.visibleTabs.count))
                    }
                    .accessibilityIdentifier("settings.general.tabs")
                }
            }
        }
    }
}

private struct PadTabConfigurationView: View {
    let preferences: PadTabPreferences

    var body: some View {
        Form { sections }
            .navigationTitle("Tab 栏")
            .navigationBarTitleDisplayMode(.inline)
    }

    @ViewBuilder var sections: some View {
        let phone = UIDevice.current.userInterfaceIdiom == .phone
        Section {
            ForEach(PadTab.allCases) { tab in
                if phone && tab.isRequired {
                    LabeledContent {
                        Text("必选").font(.caption).foregroundStyle(.secondary)
                    } label: {
                        Label(tab.title, systemImage: tab.symbol)
                    }
                    .accessibilityIdentifier("settings.tabs.\(tab.preferenceID)")
                } else {
                    Toggle(isOn: Binding(get: { preferences.contains(tab) }, set: { preferences.setEnabled(tab, $0) })) {
                        Label {
                            HStack {
                                Text(tab.title)
                                if tab.isRequired { Text("必选").font(.caption).foregroundStyle(.secondary) }
                            }
                        } icon: { Image(systemName: tab.symbol) }
                    }
                    .disabled(tab.isRequired || !preferences.canEnable(tab))
                    .accessibilityIdentifier("settings.tabs.\(tab.preferenceID)")
                }
            }
        } header: {
            HStack {
                if phone { Text("底部导航"); Spacer() }
                Text("已启用 \(preferences.visibleTabs.count) / 5 项")
            }
        } footer: {
            if phone {
                Text("工作台和设置始终保留。可在这里重新打开隐藏的标签页。")
            } else {
                Text("工作台固定最前，设置固定最后。关闭 Tab 不会禁用对应功能，仍可通过业务入口打开。")
            }
        }
        Section {
            Button("恢复默认") { preferences.restoreDefaults() }.corptieFormRow()
                .accessibilityIdentifier("settings.tabs.restore-defaults")
        } footer: {
            Text("默认显示全部五项。配置只保存在本机。")
        }
    }
}

struct PadDeviceSettingsView: View {
    let connection: PadConnection
    let workspace: PadWorkspace
    var fromAccount = false
    let disconnected: () -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var pairing: PadConnection?
    @ObservedObject private var profile = AccountProfileStore.shared
    @State private var showCloudConnection = false

    private var showsDirectory: Bool { connection.cloudSignedIn && !profile.requiresProfileLogin }

    var body: some View {
        PadDeviceList(connection: connection, workspace: workspace, includeCloud: showsDirectory,
                      openCloudAccount: openCloudAccount, disconnected: disconnected)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Menu {
                        Button { pairing = PadConnection(additionalHost: true) } label: {
                            Label("扫码配对", systemImage: "qrcode.viewfinder")
                            Text("同一局域网")
                        }
                        Button(action: openCloudAccount) {
                            Label("Cloud 连接", systemImage: "icloud")
                            Text(cloudDetail)
                        }.disabled(connection.busy || connection.cloudSignInPreparing || connection.cloudAccountState == .restoring)
                    } label: { PadAddIcon() }
                    .corptieIconMenuStyle()
                    .accessibilityLabel("添加设备")
                }
                .sharedBackgroundVisibility(.hidden)
            }
            .sheet(isPresented: $showCloudConnection) {
                PadCloudConnectionSheet(connection: connection, workspace: workspace)
            }
            .sheet(isPresented: Binding(get: { pairing != nil }, set: { if !$0 { pairing = nil } })) {
                if let pairing { PairingLANView(connection: pairing, start: .scanner) }
            }
    }
    private func openCloudAccount() {
        if fromAccount && (!showsDirectory || connection.accountDirectory == .registrationRequiresLogin) {
            dismiss()
        } else {
            showCloudConnection = true
        }
    }

    private var cloudDetail: String {
        if connection.accountDirectory == .registrationRequiresLogin || profile.requiresProfileLogin {
            return PadL10n("重新登录后自动连接")
        }
        return switch connection.cloudAccountState {
        case .credentialAvailable: PadL10n("刷新设备列表")
        case .signedOut: PadL10n("登录后自动连接")
        case .reauthenticationRequired: PadL10n("重新登录后自动连接")
        case .restoring: PadL10n("正在恢复账号…")
        case .storageUnavailable: PadL10n("重试读取账号凭据")
        case .temporarilyUnavailable: PadL10n("暂时无法验证登录状态")
        case .authenticated: PadL10n("同一账号下的电脑")
        }
    }

}

private struct PadCloudConnectionSheet: View {
    let connection: PadConnection
    let workspace: PadWorkspace
    @Environment(\.dismiss) private var dismiss
    @State private var selectedMac: CloudDevice?
    @ObservedObject private var profile = AccountProfileStore.shared
    @State private var installingLogin = false

    var body: some View {
        if connection.deviceScope == nil && (!connection.cloudSignedIn || installingLogin) {
            // Keep the login view mounted until the new credential's device registration finishes.
            MobileCloudLogin(connection: connection, onClose: {
                if !connection.cloudSignedIn { dismiss() }
            })
                .onChange(of: connection.busy) { _, busy in installingLogin = busy }
        } else {
            NavigationStack {
                Group {
                    if connection.cloudSignedIn && !profile.requiresProfileLogin &&
                        connection.accountDirectory != .registrationRequiresLogin {
                        macPicker
                    } else {
                        PadPhoneAccountPage(connection: connection, workspace: workspace, fromDevices: true)
                    }
                }
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("关闭") { dismiss() }.buttonStyle(.corptieInline)
                    }
                }
            }
        }
    }

    private var macPicker: some View {
        let macs = connection.availableCloudHosts
        let connectedID = connection.connectedThroughCloud && workspace.realtimeConnected ? connection.connectedCloudMacID : nil
        return Form {
            Section {
                if connection.cloudAccountNeedsRecovery {
                    Text(connection.cloudAccountStatus).foregroundStyle(.secondary)
                    Button("重试验证") { Task { await connection.retryCloudRestore() } }.corptieFormRow()
                } else if connection.accountDirectory == .unavailable {
                    Text("设备列表暂未刷新，请重试。").foregroundStyle(.secondary)
                } else if macs.isEmpty && !connection.busy && connection.accountDirectory == .ready {
                    ContentUnavailableView("没有可连接的主机", systemImage: "desktopcomputer.trianglebadge.exclamationmark",
                                           description: Text("在 Mac 或 Windows 上登录同一账号后会自动连接。"))
                }
                CloudDeviceRows(macs, connected: connectedID) { mac, duplicate in
                    let connected = connectedID == mac.id || connection.cloudHosts[mac.id]?.connected == true
                    let status = connected ? PadL10n("已连接") : (mac.isReachableHost ? PadL10n("通过 Cloud 连接") : PadL10n("已离线"))
                    let name = duplicate
                        ? mac.displayName + " · " + String(mac.id.uuidString.prefix(8)) : mac.displayName
                    Button { selectedMac = mac } label: {
                        ConnectedDeviceRow(name, status: status,
                                           state: connected ? .online : nil, hasActions: false) { EmptyView() }
                            .frame(minHeight: 44)
                    }
                    .buttonStyle(.corptieRow)
                    .disabled(connected || !mac.isReachableHost || !connection.canSelectCloudHost)
                    .accessibilityIdentifier("devices.cloud.connect.\(mac.id.uuidString)")
                }
                if connection.busy { ProgressView("正在处理 Cloud 连接…") }
                if let message = connection.targetNotice, connection.canSelectCloudHost || connection.targetUpdate != nil {
                    Text(message).font(.footnote).foregroundStyle(.secondary)
                }
                if !connection.cloudNotice.isEmpty {
                    Text(connection.cloudNotice).font(.footnote).foregroundStyle(.secondary)
                }
                if !connection.cloudAccountNeedsRecovery {
                    Button("刷新设备列表", systemImage: "arrow.clockwise") {
                        Task { await connection.refreshCloudDevices() }
                    }.corptieFormRow()
                }
            }.disabled(connection.busy || selectedMac != nil)
        }
        .navigationTitle("同一账号下的电脑")
        .navigationBarTitleDisplayMode(.inline)
        .task(id: selectedMac?.id) {
            guard let mac = selectedMac, !Task.isCancelled else { return }
            let connected = await connection.connectCloud(to: mac)
            selectedMac = nil
            if connected && !Task.isCancelled { dismiss() }
        }
    }
}

private struct PadDeviceList: View {
    let connection: PadConnection
    let workspace: PadWorkspace
    let includeCloud: Bool
    @Environment(PadWorkbench.self) private var workbench: PadWorkbench?
    let openCloudAccount: () -> Void
    @ObservedObject private var profile = AccountProfileStore.shared
    let disconnected: () -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var feedback = ""

    var body: some View {
        let sources = workbench?.devicesByID ?? [:]
        let rows = connection.managedDevices(includeCloud: includeCloud) { device in
            sources[device.id]?.relayStatus(for: device, via: connection)
        }
        List {
            Section {
                if profile.requiresProfileLogin || connection.accountDirectory == .registrationRequiresLogin {
                    Button("重新登录", action: openCloudAccount).buttonStyle(.corptieRow).disabled(connection.busy)
                } else if connection.cloudAccountNeedsRecovery && connection.cloudAccountState != .restoring {
                    Button("重试验证") { Task { await connection.retryCloudRestore() } }.buttonStyle(.corptieRow).disabled(connection.busy)
                }
                ForEach(rows) { row in
                    HStack(spacing: 8) {
                        NavigationLink {
                            PadDeviceDetails(device: row, connection: connection, workspace: workspace,
                                             disconnected: disconnected, listFeedback: $feedback)
                        } label: { label(row) }
                        if row.host != nil {
                            DeviceAccessIndicator(.outgoing, name: row.name, localName: UIDevice.current.name)
                        }
                        if row.isCurrent {
                            Button("断开连接") {
                                connection.disconnect()
                                disconnected()
                            }.buttonStyle(.corptieAction).disabled(connection.busy)
                        } else if row.host == nil, let mac = row.registration, mac.isDesktopHost, connection.canSelectCloudHost {
                            Button("连接") {
                                Task {
                                    if !(await connection.connectCloud(to: mac)) {
                                        feedback = connection.targetNotice ?? connection.cloudNotice
                                    }
                                }
                            }.buttonStyle(.corptieAction).disabled(connection.busy)
                        }
                    }
                    .listRowInsets(EdgeInsets(top: 0, leading: 16, bottom: 0, trailing: 16))
                    .alignmentGuide(.listRowSeparatorLeading) { $0[.leading] + 49 }
                }
            } header: {
                Text("我的设备")
            } footer: {
                if !feedback.isEmpty { Text(feedback) }
                else if connection.cloudAccountNeedsRecovery || connection.cloudNeedsLogin {
                    Text(connection.cloudAccountStatus)
                }
            }
        }
        .listStyle(.insetGrouped)
        .deviceAccessCards()
        .refreshable {
            guard connection.cloudSignedIn, !connection.busy else { return }
            feedback = ""
            await connection.refreshCloudDevices(reportSuccess: false)
            feedback = connection.cloudNotice
        }
    }

    private func label(_ row: PadManagedDevice) -> some View {
        HStack(spacing: 15) {
            DeviceBadge(id: row.badgeID, icon: row.icon, side: 34)
            VStack(alignment: .leading, spacing: 2) {
                Text(row.name).font(.body.weight(.medium)).lineLimit(2)
                HStack(spacing: 5) {
                    if let status = row.isCurrent ? connection.deviceStatus(in: workspace) : row.relayStatus {
                        status.state?.indicator
                        Text(status.text).layoutPriority(1)
                        Text("·")
                    } else if let host = row.host, case .paired(let id, nil) = host.route,
                              PadPairedHosts.shared.isUnreachable(id: id, address: host.name) {
                        Text("暂时无法连接 ·")
                    }
                    if let host = row.host {
                        ForEach(host.routeIcons(using: connection, hasCloud: row.registration != nil), id: \.rawValue) { $0.indicator }
                    }
                    Text(row.subtitle)
                }
                .font(.footnote).foregroundStyle(.secondary)
            }
        }
        .frame(maxWidth: .infinity, minHeight: 67, alignment: .leading)
        .contentShape(Rectangle())
    }
}

private struct PadDeviceDetails: View {
    @ObservedObject private var profile = AccountProfileStore.shared
    let device: PadManagedDevice
    let connection: PadConnection
    let workspace: PadWorkspace
    let disconnected: () -> Void
    @Environment(\.dismiss) private var dismiss
    @Binding var listFeedback: String
    @State private var cloudRevocation: CloudDevice?
    @State private var sharedDirectory: ClientSharedHost?
    @State private var feedback = ""

    var body: some View {
        let generation = connection.deliveryTransportGeneration
        Form {
            Section {
                LabeledContent("设备名称", value: device.name)
                if device.isLocal {
                    LabeledContent("系统", value: UIDevice.current.systemName + " " + UIDevice.current.systemVersion)
                }
                if device.isCurrent {
                    LabeledContent("连接方式", value: connection.usesCloudRoute ? "Cloud" : PadL10n("局域网"))
                    if let issue = connection.alternateRouteIssue {
                        Text(issue).foregroundStyle(.secondary)
                    }
                    if !connection.usesDirectCloudWorkspace && connection.linkedCloudMacID != nil {
                        LabeledContent(connection.usesCloudRoute ? "局域网" : "Cloud",
                            value: connection.usesCloudRoute && connection.lanRouteUnreachable ? PadL10n("当前网络不可达") : PadL10n("已关联"))
                    } else if connection.canSelectCloudHost && !connection.usesCloudRoute {
                        LabeledContent("Cloud", value: PadL10n("尚未关联"))
                        Text("请确认 Mac 已登录同一账号并在线。").font(.footnote).foregroundStyle(.secondary)
                        if connection.availableCloudHosts.contains(where: { $0.isAccountHost }) {
                            DisclosureGroup("关联已有主机") {
                                ForEach(connection.availableCloudHosts.filter { $0.isAccountHost }, id: \.id) { mac in
                                    Button {
                                        Task {
                                            let linked = await connection.associateCloudMac(mac)
                                            feedback = linked ? "" : connection.cloudNotice
                                        }
                                    } label: {
                                        Text(mac.displayName + " · " + String(mac.id.uuidString.prefix(8)))
                                    }.buttonStyle(.corptieRow).disabled(connection.busy)
                                }
                            }
                        }
                    }
                }
            }
            if let host = device.host {
                switch host.route {
                case .current:
                    if host.id == PadWorkspaceDevice.key(connection.serverID), connection.connected {
                        if !connection.connectedThroughCloud {
                            LabeledContent("地址", value: connection.address)
                            LabeledContent("服务器", value: connection.serverID)
                        }
                        ProjectDirectorySettingsSection {
                            try ClientSessionAPI(transport: await connection.transport())
                        }.id(connection.automationNotificationScope)
                        Button("断开连接", role: .destructive) {
                            guard generation == connection.deliveryTransportGeneration, connection.connected, !connection.busy else { return }
                            connection.disconnect()
                            disconnected()
                        }.buttonStyle(.corptieRow).disabled(connection.busy)
                    }
                case .cloud(let id):
                    LabeledContent("连接方式", value: "Cloud")
                    if let target = connection.cloudHosts[id], target.connected, target.serverID == host.id {
                        ProjectDirectorySettingsSection {
                            guard connection.cloudHosts[id] === target, target.connected, target.serverID == host.id else {
                                throw ClientConnectionError.invalidCredential
                            }
                            return try ClientSessionAPI(transport: await target.transport())
                        }.id(target.automationNotificationScope)
                    }
                case .paired(let id, let relay):
                    PadPairedHostDetails(serverID: id, address: host.name)
                    if let relay {
                        relayActions(relay, showSettings: !PadPairedHosts.shared.session(id: id, address: host.name).connected)
                    }
                case .relay(let shared):
                    relayActions(shared)
                }
            }
            if let registration = device.registration, connection.cloudSignedIn, !profile.requiresProfileLogin,
               let live = connection.cloudDevices.first(where: { $0.id == registration.id && $0.revokedAt == nil }) {
                cloudSection(live)
            }
            if !feedback.isEmpty { Text(feedback).foregroundStyle(.secondary) }
            if device.isLocal, connection.deviceScope == nil, connection.cloudSignedIn {
                Button("退出 Cloud 账号", role: .destructive) {
                    Task {
                        await connection.signOutCloud()
                        if !connection.connected { disconnected() }
                    }
                }.buttonStyle(.corptieRow).disabled(connection.busy)
            }
        }
        .navigationTitle("设备详情")
        .onChange(of: connection.cloudCurrentDeviceID) { _, _ in cloudRevocation = nil }
        .onChange(of: profile.requiresProfileLogin) { _, expired in
            if expired { cloudRevocation = nil }
        }
        .sheet(item: $sharedDirectory) { host in
            PadSharedHostDirectory(connection: connection, host: host)
        }
        .onChange(of: connection.sharedHosts) { _, hosts in
            if let sharedDirectory, !hosts.contains(where: sharedDirectory.sameRoute) { self.sharedDirectory = nil }
        }
        .alert("移除 Cloud 设备？", isPresented: Binding(
            get: { cloudRevocation != nil }, set: { if !$0 { cloudRevocation = nil } }
        ), presenting: cloudRevocation) { target in
            Button("取消", role: .cancel) { cloudRevocation = nil }
            Button("移除设备", role: .destructive) {
                cloudRevocation = nil
                Task {
                    feedback = ""
                    guard connection.cloudDevices.contains(where: { $0.id == target.id && $0.revokedAt == nil }) else { return }
                    await connection.revokeCloudDevice(target)
                    if connection.cloudDevices.contains(where: { $0.id == target.id }) {
                        feedback = connection.cloudNotice
                    } else {
                        listFeedback = connection.cloudNotice
                        dismiss()
                    }
                }
            }
        } message: { device in
            CloudDeviceRemovalMessage(device: device,
                disconnectsCurrentMac: connection.usesAccountGrant && device.id == connection.linkedCloudMacID)
        }
    }

    @ViewBuilder private func relayActions(_ host: ClientSharedHost, showSettings: Bool = true) -> some View {
        if connection.sharedHosts.contains(where: host.sameRoute) {
            if showSettings && host.canOperate {
                ProjectDirectorySettingsSection {
                    try ClientSessionAPI(transport: await connection.directoryTransport(to: host))
                }.id(host.principalId)
            }
            Section("转接") {
                Button("经网关浏览目录") { sharedDirectory = host }.buttonStyle(.corptieRow)
            }
        }
    }

    private func cloudSection(_ registration: CloudDevice) -> some View {
        Section("Cloud") {
            LabeledContent("设备编号", value: registration.id.uuidString)
            if !device.isLocal, registration.id != connection.cloudCurrentDeviceID {
                if registration.isReachableHost, connection.canSelectCloudHost, connection.cloudHosts[registration.id] == nil,
                   registration.id != connection.connectedCloudMacID || !workspace.realtimeConnected {
                    Button("通过 Cloud 连接") {
                        Task {
                            feedback = ""
                            if await connection.connectCloud(to: registration) { dismiss() }
                            else { feedback = connection.targetNotice ?? connection.cloudNotice }
                        }
                    }.buttonStyle(.corptieRow)
                }
                Button("移除 Cloud 设备…", role: .destructive) {
                    cloudRevocation = registration
                }.buttonStyle(.corptieRow)
            }
        }.disabled(connection.busy)
    }
}

private struct PadPairedHostDetails: View {
    let serverID: String
    let address: String
    private var connection: PadConnection { PadPairedHosts.shared.session(id: serverID, address: address) }

    var body: some View {
        Section {
            LabeledContent("地址", value: address)
            LabeledContent("服务器", value: serverID)
        }
        .task(id: serverID) { await connection.connectIfNeeded() }
        Group {
            if connection.connected {
                ProjectDirectorySettingsSection {
                    try ClientSessionAPI(transport: await connection.transport())
                }
                Button("断开连接") { connection.disconnect() }.buttonStyle(.corptieRow)
            } else if connection.lanConnecting {
                ProgressView("正在验证主机…")
            } else {
                if !connection.lanConnectionNotice.isEmpty { Text(connection.lanConnectionNotice) }
                Button("连接") { Task { await connection.reconnect() } }
                    .buttonStyle(.corptieRow)
            }
        }
    }
}

private struct PadNotificationSettingsView: View {
    @Environment(\.scenePhase) private var scenePhase
    @Bindable private var preferences = PadNotificationPreferences.shared
    @Bindable private var operations = PadOperationNotifications.shared.preferences
    @State private var authorizationStatus: UNAuthorizationStatus?
    private let manager = PadNotificationManager.shared

    var body: some View {
        Form {
            Section("基础操作通知") {
                Toggle("启用基础操作通知", isOn: $operations.enabled)
                Group {
                    Toggle("操作完成", isOn: $operations.success)
                    Toggle("操作失败或部分完成", isOn: $operations.failure)
                    Toggle("需要人工处理", isOn: $operations.attention)
                    Toggle("操作取消", isOn: $operations.cancellation)
                    ForEach(OperationNotificationCategory.allCases.filter { $0 != .backendUpgrade }, id: \.rawValue) { category in
                        Toggle(operationNotificationLabel(category.title), isOn: Binding(
                            get: { operations.categoryEnabled(category) },
                            set: { operations.setCategory(category, enabled: $0) }))
                    }
                    Toggle("通知声音", isOn: $operations.sound)
                    Toggle("隐藏通知中的操作详情", isOn: $operations.hideDetails)
                    Toggle("正在查看操作时不弹出", isOn: $operations.suppressWhenVisible)
                }.disabled(!operations.enabled)
                Text("只通知本设备发起的操作。关闭通知不会停止操作。App 被系统挂起时不保证即时通知。")
                    .font(.footnote).foregroundStyle(.secondary)
            }
            Section {
                notificationToggle(
                    "计划任务通知",
                    description: "只提醒新的执行结果；历史同步不补弹，离线恢复合并提醒，周期完成自动覆盖。",
                    isOn: $preferences.notifyOnAutomations
                )
                if !manager.automationEventFeedAvailable {
                    Text("当前连接尚未启用通知事件恢复；旧版服务端仅支持在线观察到的结果变化，不补发离线历史。")
                        .font(.footnote).foregroundStyle(.secondary)
                }
            }

            Section("任务通知") {
                notificationToggle(
                    "所有会话都在等待交互",
                    description: "至少一个会话曾在运行，并且当前已无会话运行时通知一次。",
                    isOn: $preferences.notifyWhenAllSessionsWaiting
                )

                Picker("等待通知声音", selection: $preferences.waitingSoundEnabled) {
                    Text("默认").tag(true)
                    Text("关闭").tag(false)
                }
                .corptiePickerStyle()
                .disabled(!preferences.notifyWhenAllSessionsWaiting)

                notificationToggle(
                    "会话完成",
                    description: "会话从运行变为完成，并且最终回复已经可靠写入时通知。",
                    isOn: $preferences.notifyOnComplete
                )
                notificationToggle(
                    "会话需要交互",
                    description: "会话从运行变为阻塞时通知。",
                    isOn: $preferences.notifyOnBlocked
                )
                notificationToggle(
                    "会话失败",
                    description: "会话从运行变为失败时通知。",
                    isOn: $preferences.notifyOnFailed
                )
            }

            Section {
                if authorizationStatus == .notDetermined || authorizationStatus == .denied {
                    Button {
                        if authorizationStatus == .denied { openSystemSettings() }
                        else { Task { await requestAuthorization() } }
                    } label: {
                        HStack {
                            Label(authorizationLabel, systemImage: authorizationSymbol)
                            Spacer()
                            (authorizationStatus == .denied ? Text(PadL10n("打开系统设置")) : Text(PadL10n("允许通知")))
                                .foregroundStyle(.secondary)
                        }
                    }
                    .corptieFormRow()
                } else {
                    Label(authorizationLabel, systemImage: authorizationSymbol)
                }
                Button("发送测试通知") {
                    Task {
                        await manager.sendTestNotification()
                        await refreshAuthorizationStatus()
                    }
                }
                .corptieFormRow()
            } footer: {
                Text("如果最后一个会话的终态同时使全部会话停止运行，Corptie 只发送一条合并通知。当前正在查看目标会话时不会重复弹出横幅。")
            }
        }
        .task { await refreshAuthorizationStatus() }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active { Task { await refreshAuthorizationStatus() } }
        }
    }

    private func notificationToggle(_ title: String, description: String, isOn: Binding<Bool>) -> some View {
        Toggle(isOn: isOn) {
            VStack(alignment: .leading, spacing: 3) {
                Text(title)
                Text(description)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private var authorizationLabel: String {
        switch authorizationStatus {
        case .authorized, .provisional, .ephemeral: "系统通知已允许"
        case .denied: "系统通知已拒绝"
        case .notDetermined: "尚未请求系统通知权限"
        case nil: "正在检查通知权限…"
        @unknown default: "无法读取系统通知状态"
        }
    }

    private var authorizationSymbol: String {
        switch authorizationStatus {
        case .authorized, .provisional, .ephemeral: "checkmark.circle.fill"
        case .denied: "exclamationmark.triangle.fill"
        default: "bell.badge"
        }
    }

    private func requestAuthorization() async {
        await manager.requestAuthorizationIfNeeded()
        await refreshAuthorizationStatus()
    }

    private func refreshAuthorizationStatus() async {
        authorizationStatus = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
    }

    private func openSystemSettings() {
        guard let url = URL(string: UIApplication.openNotificationSettingsURLString) else { return }
        UIApplication.shared.open(url)
    }
}

private struct PadOperationBanner: View {
    let primary: PadConnection
    let workspace: PadWorkspace
    let workbench: PadWorkbench
    let open: (OperationNotificationEvent) -> Void
    @State private var localResult: OperationNotificationEvent?

    private var activeHost: PadConnection? {
        func canShow(_ host: PadConnection) -> Bool {
            let operations = host.operationNotifications
            guard let event = operations.banner else { return false }
            return operations.matches(host) && operations.preferences.allows(event)
        }
        if primary.showsCurrentDevice && canShow(primary) { return primary }
        return workbench.devices.first {
            !$0.isPrimary && canShow($0.connection)
        }?.connection
    }

    var body: some View {
        VStack(alignment: .trailing, spacing: 0) {
            if primary.showsCurrentDevice { TaskSessionCleanupBatchNotices(workspace.cleanup) }
            ForEach(workbench.devices) { host in
                if !host.isPrimary { TaskSessionCleanupBatchNotices(host.workspace.cleanup) }
            }
            if let connection = activeHost, let event = connection.operationNotifications.banner {
                banner(event, on: connection)
            }
        }
        .sheet(item: $localResult) { PadOperationResultView(event: $0, showsDetails: false) }
    }

    private func banner(_ event: OperationNotificationEvent, on connection: PadConnection) -> some View {
        let operations = connection.operationNotifications
        return HStack(spacing: 8) {
            Button {
                guard operations.matches(connection), operations.result(event.id) == event else { return }
                if connection === primary { open(event) }
                else {
                    operations.markRead(event.id)
                    operations.banner = nil
                    localResult = event
                }
            } label: {
                VStack(alignment: .leading, spacing: 3) {
                    Text(connection.additionalHost && !operations.preferences.hideDetails
                        ? "\(connection.projectTitleDevice.name) · \(operationNotificationLabel(event.outcome.title))"
                        : operationNotificationLabel(event.outcome.title))
                        .font(.subheadline.bold()).lineLimit(2)
                    Text(operationNotificationLabel(operations.preferences.hideDetails ? event.category.title : event.name))
                        .font(.footnote).lineLimit(2)
                }
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.corptieContainer)
            Button { operations.banner = nil } label: {
                Image(systemName: "xmark").frame(width: 44, height: 44)
            }
            .buttonStyle(.corptieInline)
            .accessibilityLabel("关闭")
        }
        .padding(.leading, 14).padding(.vertical, 6)
        .frame(maxWidth: 340)
        .background(Color(uiColor: .secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 16))
        .padding(12)
        .accessibilityIdentifier("operation-banner")
        .task(id: [connection.operationScope, event.id]) {
            do { try await Task.sleep(for: .seconds(5)) } catch { return }
            if operations.banner?.id == event.id { operations.banner = nil }
        }
    }
}

struct PadOperationResultView: View {
    @Environment(\.dismiss) private var dismiss
    let event: OperationNotificationEvent
    var showsDetails = true
    var body: some View {
        NavigationStack {
            Form {
                Section {
                    LabeledContent("操作", value: operationNotificationLabel(event.name))
                    LabeledContent("结果", value: operationNotificationLabel(event.outcome.title))
                    if !event.summary.isEmpty { Text(event.summary).textSelection(.enabled) }
                    if let counts = event.counts {
                        LabeledContent("已完成", value: "\(counts.completed)")
                        LabeledContent("失败", value: "\(counts.failed)")
                        LabeledContent("待处理", value: "\(counts.pending)")
                    }
                }
                if showsDetails, event.repositoryID != nil || event.sessionID != nil {
                    Section { Button("查看详情") { dismiss() }.corptieFormRow() }
                }
            }
            .navigationTitle("操作结果")
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("完成") { dismiss() }.buttonStyle(.corptieInline) } }
        }
    }
}
