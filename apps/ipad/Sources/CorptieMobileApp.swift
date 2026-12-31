import SwiftUI
import UIKit
import CorptieClientCore
import CorptieConversation
import Observation
import OSLog
import ImageIO
import UniformTypeIdentifiers

@main
struct CorptieMobileApp: App {
    init() {
        #if DEBUG
        PadTimelineDiagnosticLog.shared.append(.init(event: "app-start-diagnostic-v1",
            page: UUID(), flags: [:], numbers: [:]))
        #endif
    }
    @UIApplicationDelegateAdaptor(PadAppDelegate.self) private var appDelegate
    @State private var connection = PadConnection(
        deviceScope: PadWorkspaceDeviceScope())
    private var runsIsolatedNativeTests: Bool {
        #if DEBUG
        ProcessInfo.processInfo.environment["CORPTIE_NATIVE_LAYOUT_TESTS"] == "1"
        #else
        false
        #endif
    }
    private var runsStandardTimelineFixture: Bool {
        #if DEBUG
        ProcessInfo.processInfo.environment["CORPTIE_STANDARD_TIMELINE_FIXTURE"] == "1"
        #else
        false
        #endif
    }
    // A new pairing may stage a different server ID before approval. Only a committed
    // primary host should change the root view while its sheet is on screen.
    @Environment(\.scenePhase) private var appPhase
    @AppStorage("serverID") private var primaryServerID = ""
    var body: some Scene {
        WindowGroup {
            ZStack {
                if runsStandardTimelineFixture {
                    #if DEBUG
                    PadStandardTimelineFixture()
                    #else
                    Color.clear
                    #endif
                } else if runsIsolatedNativeTests {
                    #if DEBUG && targetEnvironment(simulator)
                    if ProcessInfo.processInfo.environment["CORPTIE_LOGIN_UI_TEST"] == "1" {
                        MobileCloudLogin(connection: connection)
                    } else if let scenario = ProcessInfo.processInfo.environment["CORPTIE_PAIRING_UI_TEST"] {
                        AccountLayoutFixture(pairing: scenario)
                    } else if ProcessInfo.processInfo.environment["CORPTIE_ACCOUNT_UI_TEST"] == "1" {
                        AccountLayoutFixture()
                    } else {
                        Color.clear
                    }
                    #else
                    Color.clear
                    #endif
                } else if connection.connected || connection.inventoryScope != nil ||
                            connection.hasOtherPairedHosts(excluding: primaryServerID) {
                    PadHostWorkspace(connection: connection)
                        .id(connection.inventoryScope)
                } else if connection.restoringConnection {
                    VStack(spacing: 20) {
                        CorptieStartupTie()
                            .frame(width: 112, height: 112)
                            .accessibilityHidden(true)
                        Text("正在准备数据…")
                            .font(.callout)
                            .foregroundStyle(.white.opacity(0.72))
                    }
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .background(LinearGradient(colors: [Color(red: 0.025, green: 0.055, blue: 0.07), .black, Color(red: 0.045, green: 0.03, blue: 0.07)], startPoint: .topLeading, endPoint: .bottomTrailing).ignoresSafeArea())
                } else {
                    PairingView(connection: connection)
                }
            }
            .environment(\.locale, PadControlPresentation.appLocale(
                preferred: Bundle.main.preferredLocalizations.first, current: .autoupdatingCurrent))
            .task {
                guard !runsIsolatedNativeTests,
                      !runsStandardTimelineFixture else { return }
                await connection.restoreLastConnection()
            }
            .task(id: appPhase == .active && connection.cloudSignedIn) {
                guard !runsIsolatedNativeTests, !runsStandardTimelineFixture, appPhase == .active,
                      connection.cloudSignedIn else { return }
                await connection.observeAccountHosts()
            }
        }
    }
}

#if DEBUG && targetEnvironment(simulator)
import CorptieClientSecurity
import os

// Exercise the real account and management pages without a paired device or a live account.
private struct AccountLayoutFixture: View {
    var pairing: String?
    @State private var workspace = PadWorkspace()
    @State private var connection: PadConnection?
    @State private var hosts = PadPairedHosts(defaults: UserDefaults(suiteName: UUID().uuidString)!)

    var body: some View {
        NavigationStack {
            if let connection {
                if pairing != nil {
                    PairingView(connection: connection, hosts: hosts)
                } else {
                    PadPhoneAccountPage(connection: connection, workspace: workspace)
                }
            } else {
                ProgressView().task {
                    if pairing == "welcome" {
                        connection = PadConnection(additionalHost: true)
                        return
                    }
                    let endpoint = try! BackendEndpoint(URL(string: "http://127.0.0.1")!)
                    let configuration = URLSessionConfiguration.ephemeral
                    configuration.protocolClasses = [AccountFixtureProtocol.self]
                    let client = try! CloudDeviceClient(endpoint: endpoint, accessToken: "fixture", configuration: configuration)
                    let identity = try! CloudDeviceIdentity(id: AccountFixtureProtocol.localID, kind: .mobile,
                        displayName: "iPhone", privateKey: Data(repeating: 7, count: 32))
                    let credential = CloudCredential(tokens: try! JSONDecoder().decode(CloudOAuthTokens.self, from: Data(
                        #"{"accessToken":"fixture","refreshToken":"fixture","tokenType":"Bearer","expiresAt":10000000000,"scope":"openid"}"#.utf8)),
                        identity: identity)
                    let local = DeviceCredentials(serverId: "fixture", deviceId: "local", accessToken: "",
                                                  refreshToken: "", accessExpiresAt: 0, refreshExpiresAt: 0)
                    let transport = BackendTransport(endpoint: endpoint, data: { _ in throw CancellationError() },
                                                     bytes: { _ in throw CancellationError() })
                    let value = PadConnection(transportOverride: transport,
                        cloudTargetMacID: pairing == "reconnect" ? AccountFixtureProtocol.firstMac : nil,
                        relayFactory: { _ in throw URLError(.timedOut) },
                        credentials: local, cloudAuthDependencies: .init(load: { _ in credential }, save: { _, _ in },
                        refresh: { tokens, _ in tokens }, deviceClient: client), deviceScope: PadWorkspaceDeviceScope())
                    value.address = "192.0.2.1"
                    value.serverID = local.serverId
                    value.connected = true
                    workspace.realtimeConnected = true
                    await value.restoreCloudConnection()
                    if pairing == "empty" { value.cloudDevices = [] }
                    if pairing != nil { value.disconnect() }
                    connection = value
                }
            }
        }
    }
}

private final class AccountFixtureProtocol: URLProtocol, @unchecked Sendable {
    private static let profileReads = OSAllocatedUnfairLock(initialState: 0)
    static let localID = UUID()
    static let firstMac = UUID(uuidString: "3F2A91C8-07E3-47D5-A410-59C3DFA462DA")!
    static let secondMac = UUID(uuidString: "7D05BE46-AE76-49A9-8D76-FE86092AABCA")!
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        func record(_ id: UUID, _ name: String, _ kind: String = "mac") -> String {
            """
            {"id":"\(id)","kind":"\(kind)","displayName":"\(name)","publicKeyAlgorithm":"X25519",
            "publicKey":"fixture","authEpoch":1,"createdAt":"2026-10-04T00:00:00Z",
            "updatedAt":"2026-10-04T00:00:00Z","lastSeenAt":"2026-10-04T00:00:00Z"}
            """
        }
        let phone = record(Self.localID, "iPhone", "mobile")
        let body: String
        if request.url?.path == "/v1/account" {
            let read = Self.profileReads.withLock { count in count += 1; return count }
            let name = read == 1 ? "林知夏" : "林知夏（已更新）"
            body = #"{"sub":"fixture","name":"\#(name)","email":"zhixia.lin@example.test","email_verified":true,"created_at":"2026-10-04T12:00:00Z"}"#
        } else if request.httpMethod == "POST" {
            body = "{\"device\":\(phone)}"
        } else {
            var macs = [record(Self.firstMac, "Mac mini"), record(Self.secondMac, "Mac mini")]
            if ProcessInfo.processInfo.environment["CORPTIE_PAIRING_UI_TEST"] == nil {
                macs += (3...999).map { record(UUID(), "Studio \($0)") }
            }
            body = "{\"devices\":[\(phone),\(macs.joined(separator: ","))]}"
        }
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: 200,
            httpVersion: "HTTP/1.1", headerFields: nil)!, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}
#endif

/// Retain the same local state during a reconnect, never across identities.
private struct PadHostWorkspace: View {
    let connection: PadConnection
    @State private var workspace = PadWorkspace()
    @State private var browsingProjects = false

    var body: some View {
        if connection.disconnectedHost != nil && !browsingProjects {
            PairingView(connection: connection, showProjects: { browsingProjects = true })
        } else {
            PadAppShell(connection: connection, workspace: workspace)
                .onChange(of: connection.connected) { _, connected in
                    if connected { browsingProjects = false }
                }
        }
    }
}

enum CompactWorkspacePage: Hashable {
    case account
    case conversation(UUID, String)
    case detail(UUID, String)
}

struct WorkspaceView: View {
    let connection: PadConnection
    @Bindable var workspace: PadWorkspace
    @Bindable var workbench: PadWorkbench
    let compactOpenSessionRequest: Int
    var isMainWorkspace = false
    let onOpenWorktrees: () -> Void
    let openAutomation: (String, ClientControlItem?) -> Void
    var navigationGesturesEnabled = true
    var focusedProject: ClientProject?
    @AppStorage("serverID") private var primaryServerID = ""
    @Environment(\.padKeyboardViewport) private var keyboardViewport
    @State private var expandedProjectIDs = Set<String>()
    @State private var isChatExpanded = PadProjectExpansionStore().loadChat()
    @State private var creationTarget: PadOutlineDevice?
    @State private var creationParent: ClientWorkerSession?
    @State private var creationProjectID: String?
    @State private var chatPreset: PadChatPreset?
    private var compactPath: [CompactWorkspacePage] {
        get { workbench.compactPath }
        nonmutating set { workbench.compactPath = newValue }
    }
    @State private var showingInspector = false
    @State private var projectAvatars = PadProjectAvatarStore()
    @Environment(PadControlStore.self) private var controls
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var primary: PadOutlineDevice? { workbench.devices.first(where: \.isPrimary) }
    private var current: PadOutlineDevice? { workbench.selected ?? primary }
    private var visibleDevices: [PadWorkspaceDevice] {
        if isMainWorkspace && !connection.connected {
            return connection.offlineWorkspaceDevices(primaryServerID: primaryServerID)
        }
        return connection.visibleWorkspaceDevices
    }

    private struct Directory: Equatable {
        let scope: String
        let devices: [PadWorkspaceDevice]
    }

    // Reserve space only on the list and creation pages. A pushed conversation
    // owns the full viewport, while the window keeps its single device selector.
    @ViewBuilder private func bottomInset(safeArea: CGFloat) -> some View {
        if isMainWorkspace {
            PadBottomBarInset(isPhone: UIDevice.current.userInterfaceIdiom == .phone,
                              bottomSafeArea: safeArea, keyboardVisible: keyboardViewport.isVisible)
        }
    }

    var body: some View {
        GeometryReader { geometry in
            let layout = PadWorkspaceLayoutPolicy.columns(
                isRegularWidth: UIDevice.current.userInterfaceIdiom == .pad && horizontalSizeClass == .regular,
                width: geometry.size.width)
            let wide = layout != nil
            ZStack {
                Group {
                    if let layout { columns(layout) }
                    else {
                        compactWorkspace(bottomSafeArea: geometry.safeAreaInsets.bottom)
                            .safeAreaInset(edge: .bottom, spacing: 0) {
                                if UIDevice.current.userInterfaceIdiom == .pad {
                                    bottomInset(safeArea: geometry.safeAreaInsets.bottom)
                                }
                            }
                    }
                }
                .allowsHitTesting(creationTarget == nil)
                .accessibilityHidden(creationTarget != nil)
                if creationTarget != nil {
                    PadConversationCreationPage(primary: connection, primaryWorkspace: workspace,
                        primaryAvatars: projectAvatars,
                        workbench: workbench, target: $creationTarget, parent: creationParent,
                        projectID: $creationProjectID, preset: chatPreset, close: { creationTarget = nil })
                        .environment(\.compactCreationControls, geometry.size.width < ComposerToolbarDensity.collapseBelow)
                        .safeAreaInset(edge: .bottom, spacing: 0) {
                            bottomInset(safeArea: geometry.safeAreaInsets.bottom)
                        }
                        .background(Color(uiColor: .systemBackground).ignoresSafeArea())
                }
            }
            .background {
                ForEach(workbench.devices) { source in
                    if !source.isPrimary {
                        PadDeviceRuntime(source: source, gateway: connection, primary: workspace, workbench: workbench)
                    }
                    PadDeviceActions(source: source, workspace: source.workspace, primary: workspace, workbench: workbench,
                        expandedProjectIDs: $expandedProjectIDs, open: { id in
                            isChatExpanded = true
                            select(source, id, compact: !wide)
                        })
                }
            }
            .onChange(of: wide) { _, persistent in
                if persistent {
                    compactPath.removeAll()
                } else if let current, let id = current.workspace.selection {
                    showCompactConversation(current, id)
                }
            }
            .onChange(of: layout?.showsDetails) { showingInspector = false }
            .onChange(of: readAcknowledgementKey(wide: wide), initial: true) { _, opened in
                guard let opened, let current, current.ready, current.id == opened.source else { return }
                current.workspace.acknowledgeOpenedSession(current.connection, isActive: opened.isActive)
            }
            .onChange(of: compactOpenSessionRequest) {
                if let primary, let id = workspace.selection {
                    creationTarget = nil
                    select(primary, id, compact: !wide)
                }
            }
        }
        .environment(connection.projectCommands())
        .overlay {
            // A separately presented project has its own workbench and no window Tab bar.
            if !isMainWorkspace {
                PadWindowFeedback(primary: connection, workbench: workbench)
            }
        }
        .toolbar(removing: .sidebarToggle)
        .onChange(of: Directory(scope: connection.automationNotificationScope, devices: visibleDevices),
                  initial: true) { _, directory in
            let old = current
            workbench.update(directory.devices, gateway: connection, primary: workspace, controls: controls, avatars: projectAvatars)
            if let old, !workbench.contains(old) { compactPath = [] }
            if let creationTarget, creationTarget.gatewayScope != connection.automationNotificationScope {
                self.creationTarget = nil
            }
            if let focusedProject, let primary {
                expandedProjectIDs.insert(primary.key(focusedProject.id))
            } else if !connection.serverID.isEmpty {
                expandedProjectIDs = PadProjectExpansionStore().loadMobile(serverID: connection.serverID)
            }
        }
        .onChange(of: expandedProjectIDs) { _, projectIDs in
            if focusedProject == nil { PadProjectExpansionStore().save(projectIDs) }
        }
        .onChange(of: isChatExpanded) { _, expanded in
            if focusedProject == nil { PadProjectExpansionStore().saveChat(expanded) }
        }
        .onChange(of: workspace.creations.first?.id) {
            guard let item = workspace.creations.first, let source = workbench.source(for: item.connection),
                  item.phase == .creating else { return }
            if let project = item.task?.projectID { expandedProjectIDs.insert(source.key(project)) }
            else { isChatExpanded = true }
        }
    }

    private func columns(_ layout: PadWorkspaceLayoutPolicy.Columns) -> some View {
        HStack(spacing: 0) {
            projectColumn(wide: true)
                .safeAreaInset(edge: .bottom, spacing: 0) { bottomInset(safeArea: 0) }
                .modifier(PadWorkspaceColumnFrame(layout: layout, width: workbench.columnWidth))
                .background(PadNavigationColors.sidebar)
            PadWorkspaceDivider(layout: layout, width: workbench.columnWidth)
            if let current, let id = current.workspace.selection {
                conversation(current, id, compact: false, inspectorButton: !layout.showsDetails)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .sheet(isPresented: $showingInspector) {
                        NavigationStack {
                            inspector(current, id)
                                .toolbar {
                                    ToolbarItem(placement: .confirmationAction) {
                                        Button("完成") { showingInspector = false }.buttonStyle(.corptieInline)
                                    }
                                }
                        }
                    }
                if layout.showsDetails {
                    Divider()
                    inspector(current, id).frame(width: PadWorkspaceLayoutPolicy.detailsWidth)
                }
            } else {
                ContentUnavailableView("选择一个会话", systemImage: "bubble.left.and.text.bubble.right",
                    description: Text("消息与状态自动更新。"))
            }
        }
        .background(Color(uiColor: .systemBackground))
    }

    private func compactWorkspace(bottomSafeArea: CGFloat) -> some View {
        NavigationStack(path: $workbench.compactPath) {
            projectColumn(wide: false)
                .safeAreaInset(edge: .bottom, spacing: 0) {
                    if UIDevice.current.userInterfaceIdiom == .phone { bottomInset(safeArea: bottomSafeArea) }
                }
                .toolbar(.hidden, for: .navigationBar)
                .modifier(CompactPageSwipe(onBack: nil, onOpenDetail: {
                    guard compactPath.isEmpty, let source = workbench.last ?? primary, source.ready,
                          let id = source.workspace.previousMobileTaskSession(source.connection) else { return }
                    select(source, id, compact: true)
                }, enabled: navigationGesturesEnabled && compactPath.isEmpty && creationTarget == nil))
                .padWorkspaceNavigationBackground()
                .navigationDestination(for: CompactWorkspacePage.self) { page in
                    switch page {
                    case .account:
                        PadPhoneAccountPage(connection: connection, workspace: workspace)
                            .toolbar(.visible, for: .navigationBar)
                    case .conversation(let key, let id):
                        if let source = workbench.devices.first(where: { $0.id == key }) {
                            conversation(source, id, compact: true)
                                .padWorkspaceNavigationBackground()
                                .navigationTransition(conversationTransition)
                        }
                    case .detail(let key, let id):
                        if let source = workbench.devices.first(where: { $0.id == key }) {
                            inspector(source, id)
                                .safeAreaInset(edge: .top, spacing: 0) { compactDetailHeader }
                                .toolbar(.hidden, for: .navigationBar)
                                .modifier(CompactBackSwipe(enabled: navigationGesturesEnabled && compactPath.last == page) {
                                    if compactPath.last == page { compactPath.removeLast() }
                                })
                                .padWorkspaceNavigationBackground()
                        }
                    }
                }
        }
        .accessibilityIdentifier("compact-workspace")
        .onChange(of: current?.workspace.selection) { _, id in
            guard compactPath.first != .account, let source = current else { return }
            guard let id else { compactPath = []; return }
            guard compactPath.last != .conversation(source.id, id), compactPath.last != .detail(source.id, id) else { return }
            showCompactConversation(source, id)
        }
    }

    private func select(_ source: PadOutlineDevice, _ id: String, compact: Bool) {
        guard workbench.contains(source), source.directoryOnly == nil else { return }
        if let previous = current, previous !== source { previous.workspace.selection = nil }
        workbench.selected = source
        workbench.creationFocus.openedSession()
        source.workspace.selection = id
        if source.workspace.sessionsByID[id]?.workerSessionId != nil {
            workbench.last = source
            source.workspace.rememberOpenedMobileTask(source.connection, sessionID: id,
                defaults: UIDevice.current.userInterfaceIdiom == .phone ? .standard : nil)
        }
        if compact { showCompactConversation(source, id) }
    }

    // Telegram's chat slide follows UIKit's fluid push. Leave the two screens,
    // corner masks, parallax, dimming and swipe reversal on that single timeline.
    private var conversationTransition: AnyNavigationTransition {
        if UIDevice.current.userInterfaceIdiom == .phone && reduceMotion {
            return AnyNavigationTransition(.crossFade)
        }
        return AnyNavigationTransition(.automatic)
    }

    private func showCompactConversation(_ source: PadOutlineDevice, _ id: String) {
        let page = CompactWorkspacePage.conversation(source.id, id)
        if compactPath.isEmpty, UIDevice.current.userInterfaceIdiom == .phone {
            // Only the push gets the transition. A selection change also loads
            // the conversation, which must not animate its initial layout.
            withAnimation(reduceMotion ? .easeOut(duration: 0.18) : .spring(response: 0.30, dampingFraction: 1)) {
                compactPath.append(page)
            }
        } else if compactPath.last != page {
            compactPath = [page]
        }
    }

    private var compactDetailHeader: some View {
        HStack(spacing: 8) {
            Button {
                if !compactPath.isEmpty { compactPath.removeLast() }
            } label: {
                Image(systemName: "chevron.left")
                    .font(.system(size: 16, weight: .semibold))
                    .frame(width: 44, height: 44)
                    .padGlassSurface(in: Circle(), interactive: true)
            }
            .buttonStyle(.corptieCircle)
            .accessibilityLabel("返回聊天")
            .accessibilityIdentifier("conversation-detail-back")
            Spacer(minLength: 0)
            Text(UIDevice.current.userInterfaceIdiom == .phone ? PadL10n("会话信息") : PadL10n("Detail"))
                .font(.title3.weight(.semibold))
                .accessibilityAddTraits(.isHeader)
            Spacer(minLength: 0)
            Color.clear.frame(width: 44, height: 44)
                .accessibilityHidden(true)
        }
        .padding(.horizontal, 12)
        .padding(.top, UIDevice.current.userInterfaceIdiom == .phone ? 0 : 4)
        .padding(.bottom, 8)
    }

    private func projectColumn(wide: Bool) -> some View {
        PadProjectOutline(connection: connection, workspace: workspace, workbench: workbench,
            isActive: scenePhase == .active && navigationGesturesEnabled && creationTarget == nil && (wide || compactPath.isEmpty),
            expandedProjectIDs: $expandedProjectIDs, isChatExpanded: $isChatExpanded,
            showsPersistentSelection: wide, openSession: { select($0, $1, compact: !wide) },
            openCreation: { showCreation($0, $1, $2) }, entity: { source, route in
                if case .createChat(let id) = route { showCreation(source, nil, nil, roleID: id) }
                else { source.entityRoute = route }
            }, review: { source, task, reason in
                guard scenePhase == .active, source.entityRoute == nil, creationTarget == nil,
                      workbench.contains(source) else { return false }
                source.entityRoute = .deleteTask(task, reason: reason)
                return true
            }, focusedProject: focusedProject, openAccount: { compactPath.append(.account) })
    }

    private func showCreation(_ source: PadOutlineDevice, _ project: ClientProject?, _ parent: ClientWorkerSession?, roleID: String? = nil) {
        guard source.ready, workbench.contains(source) else { return }
        chatPreset = roleID.map { PadChatPreset(roleID: $0, connection: source.connection) }
        creationProjectID = project?.id
        creationParent = parent
        creationTarget = source
    }

    private func automation(_ source: PadOutlineDevice, _ id: String, _ preview: ClientControlItem?) {
        if source.isPrimary { openAutomation(id, preview) }
        else if source.directoryOnly == nil {
            source.controlTab = source.controls.selectAutomation(id: id, preview: preview)
        }
    }

    private func conversation(_ source: PadOutlineDevice, _ id: String, compact: Bool, inspectorButton: Bool = false) -> some View {
        let page = CompactWorkspacePage.conversation(source.id, id)
        return ConversationView(connection: source.connection, workspace: source.workspace, sessionID: id,
            deviceSource: source,
            messageImages: source.images, onBack: compact ? {
                if compactPath.last == page { compactPath.removeLast() }
            } : nil, onOpenDetail: compact || inspectorButton ? {
                guard source.ready else { return }
                if inspectorButton { showingInspector = true }
                else if compactPath.last == page { compactPath.append(.detail(source.id, id)) }
            } : nil, onOpenWorktrees: {
                if source.isPrimary { onOpenWorktrees() }
                else if source.directoryOnly == nil { source.controlTab = .worktrees }
            }, openScheduledTask: source.ready ? { automation(source, $0.id, $0) } : nil,
            navigationGesturesEnabled: navigationGesturesEnabled && (!compact || compactPath.last == page))
            .environment(source.controls)
            .environment(source.connection.projectCommands())
            .id(page)
    }

    private func inspector(_ source: PadOutlineDevice, _ id: String) -> some View {
        PadConversationInspector(workspace: source.workspace, connection: source.connection, sessionID: id,
            onOpenAutomation: { automation(source, $0, nil) }, entityCommands: source.connection.projectCommands(),
            detailPresentation: source.details)
            .environment(source.controls)
            .environment(source.connection.projectCommands())
            .disabled(!source.ready)
            .id(CompactWorkspacePage.detail(source.id, id))
    }

    private struct ReadAcknowledgementKey: Equatable {
        let source: UUID
        let sessionID: String
        let lastAgentMessageSequence: Int
        let isActive: Bool
    }

    private func readAcknowledgementKey(wide: Bool) -> ReadAcknowledgementKey? {
        guard navigationGesturesEnabled, creationTarget == nil, let source = current, source.ready,
              let id = source.workspace.selection,
              wide || compactPath.first == .conversation(source.id, id) else { return nil }
        return ReadAcknowledgementKey(source: source.id, sessionID: id,
            lastAgentMessageSequence: source.workspace.sessionsByID[id]?.lastAgentMessageSequence ?? 0,
            isActive: scenePhase == .active)
    }
}

private struct PadDeviceActions: View {
    @Bindable var source: PadOutlineDevice
    @Bindable var workspace: PadWorkspace
    let primary: PadWorkspace
    let workbench: PadWorkbench
    @Binding var expandedProjectIDs: Set<String>
    let open: (String) -> Void
    @Environment(\.scenePhase) private var scenePhase
    private var connection: PadConnection { source.connection }

    @ViewBuilder private func recovery(_ commands: PadEntityCommandState) -> some View {
        if let request = commands.pending?.requestID, !commands.submitting, !commands.recoveryBlocked,
           scenePhase == .active, connection.connected, connection.networkAvailable,
           connection.recoveryBlockedMessage == nil,
           commands.pending?.kind != "chat_create" || !primary.creations.contains(where: { $0.ownsChatRequest(request) }) {
            Color.clear.frame(width: 0, height: 0)
                .task(id: "\(request):\(connection.recoveryRevision):\(workspace.realtimeConnected)") {
                    await commands.recover(connection, requestID: request)
                }
        }
    }

    var body: some View {
        let journals = connection.deviceCommands()
        let commands = journals.management
        Color.clear.frame(width: 0, height: 0)
        .onChange(of: [connection.operationScope, String(connection.connected)], initial: true) {
            if connection.additionalHost, connection.connected {
                connection.operationNotifications.setScope(connection)
            }
        }
        .onChange(of: [connection.serverID, connection.deviceID ?? ""], initial: true) {
            if UIDevice.current.userInterfaceIdiom == .phone {
                workspace.restoreMobileTask(connection, defaults: .standard)
            }
        }
        .sheet(isPresented: Binding(get: { source.controlTab != nil }, set: { if !$0 { source.controlTab = nil } })) {
            if let tab = source.controlTab {
                PadControlView(tab: tab, connection: connection, store: source.controls, openSession: { id in
                    source.controlTab = nil
                    open(id)
                })
                .task { source.controls.activate(tab, connection: connection) }
            }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .background { workspace.cleanup.cancelUnsent() }
        }
        .onChange(of: connection.connected) { _, online in
            if !online { workspace.cleanup.cancelUnsent() }
        }
        .onChange(of: connection.automationNotificationScope) { _, _ in
            workspace.cleanup.cancelUnsent()
            workspace.cleanupScope = nil
            workspace.deletionIssues.removeAll()
        }
        .sheet(item: $workspace.cleanupScope) { scope in
            TaskSessionCleanupSheet(scope: scope, cleanup: workspace.cleanup,
                open: { try await workspace.cleanupClient(connection) },
                protected: { try workspace.protectedCleanupTasks($0, connection: connection) }) { selected in
                    workspace.beginCleanup(projectId: scope.projectId, items: selected, connection: connection, completedOnly: scope.completedOnly)
                }
        }
        .sheet(item: $source.entityRoute) { route in
            switch route {
            case .createChat(let id):
                PadCreateChatSheet(connection: connection, commands: journals.chats, initialRoleID: id)
            case .createProject:
                PadCreateProjectSheet(connection: connection, commands: commands)
            case .editProject(let project):
                PadEditProjectSheet(connection: connection, commands: commands, project: project, onBranchChanged: { branch in
                    workspace.acceptMaintenanceBranch(branch, for: project)
                }) { }
            case .renameTask(let task, let session):
                PadRenameTaskSheet(connection: connection, commands: commands, task: task, session: session) { }
            case .editTask(let task):
                PadEditTaskSheet(connection: connection, commands: commands, task: task) { }
            case .deleteTask(let task, let reason):
                PadDeleteTaskSheet(connection: connection, commands: journals.deletions, task: task, cleanupReason: reason)
            case .deleteProject(let project):
                PadDeleteProjectSheet(connection: connection, commands: journals.deletions, project: project)
            }
        }
        .background {
            recovery(commands)
            recovery(journals.chats)
            recovery(journals.deletions)
        }
        .onChange(of: journals.deletions.outcome) { _, outcome in
            guard let outcome, journals.deletions.matches(connection) else { return }
            workspace.applyDeletion(outcome, notice: journals.deletions.notice, connection: connection)
            if let operation = outcome.result?.operationId {
                source.controls.worktrees.trackDeletion(operation, connection: connection)
            }
            if outcome.status == "completed" || outcome.status == "target_absent",
               case .project(let id) = outcome.pending.target {
                expandedProjectIDs.remove(source.key(id))
            }
        }
        .onChange(of: workspace.pushedReceiptRevision) {
            guard let receipt = workspace.pushedReceipt else { return }
            commands.acceptPushed(receipt)
            journals.chats.acceptPushed(receipt)
        }
        .onChange(of: commands.outcome) { _, outcome in
            guard let outcome, commands.matches(connection) else { return }
            if commands.completedNotice, outcome.pending.kind != ClientProjectCommand.repairLocalState.kind {
                workbench.feedback = PadBriefFeedback(commands.notice)
            }
            workspace.acceptSuperMode(outcome, connection: connection)
            if !workspace.realtimeConnected, outcome.status == "completed" {
                Task { await workspace.inventory(connection) }
            }
        }
        .onChange(of: journals.chats.outcome) { _, outcome in
            guard let outcome, journals.chats.matches(connection), outcome.pending.backgroundCreation != true,
                  outcome.status == "completed", let id = outcome.result?.sessionId else { return }
            Task {
                await workspace.inventory(connection)
                if journals.chats.matches(connection) { open(id) }
            }
        }
    }
}

struct ConversationView: View {
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.colorScheme) private var composerColorScheme
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @ScaledMetric(relativeTo: .body) private var progressNoteSize: CGFloat = 14
    let connection: PadConnection
    @Bindable var workspace: PadWorkspace
    let sessionID: String
    var deviceSource: PadOutlineDevice?
    let messageImages: PadMessageImageStore
    let onBack: (() -> Void)?
    let onOpenDetail: (() -> Void)?
    let onOpenWorktrees: () -> Void
    var openScheduledTask: ((ClientControlItem) -> Void)?
    var navigationGesturesEnabled = true
    @State private var confirmForget = false
    @State private var nativeTimeline = PadNativeTimelineHandle()
    @State private var timelineScrollView: UIScrollView?
    @State private var explicitJumpRevision: UInt64 = 0
    @Environment(\.padKeyboardViewport) private var keyboardViewport
    @State private var timelineReady = false
    @State private var savedNativePosition: PadTimelineReadingPosition?
    @State private var preserveSavedPosition = false
    @State private var readingScope: [String] = []
    @State private var historyAutoLoadGate = PadHistoryAutoLoadGate()
    @State private var nativeNearTop = false
    @State private var nativeHistoryUserInitiated = false
    @State private var nativeUnderfilled = false
    @State private var nativeHistoryTask: Task<Void, Never>?
    @State private var nativeHistoryGeneration: UInt64 = 0
    private struct InspectedAction: Identifiable {
        let entryID: String
        let id: String
        let ordinal: Int
        let count: Int
    }
    @State private var inspected: InspectedAction?
    @State private var listPositions = ExecutionListPositions()
    @State private var commandListLimit: CGFloat = 288
    @State private var phaseStates: [String: ExecutionPhaseDisclosure] = [:]
    @State private var phaseRevisions: [String: Int] = [:]
    // Timeline IDs stay stable when the live log becomes a completed disclosure.
    @State private var expandedProcesses: [String: String] = [:]
    @State private var dismissedDeliveryNoticeIDs: Set<String> = []
    @State private var attachmentPreview: PadAttachmentPreview?
    @State private var feedback: PadBriefFeedback?
    // A drop reads the last viewport at event time. This geometry must not
    // invalidate the message projection on every window-size notification.
    private final class DropViewport { var size = CGSize.zero }
    @State private var quickMessageDropViewport = DropViewport()
    @State private var composerSheet: ComposerSheet?
    private enum ComposerSheet: String, Identifiable {
        case schedule
        var id: String { rawValue }
    }
    private var draft: Binding<String> {
        Binding(get: { workspace.drafts[sessionID] ?? "" }, set: { workspace.drafts[sessionID] = $0 })
    }
    private var usesPhoneNavigationBar: Bool {
        UIDevice.current.userInterfaceIdiom == .phone && onOpenDetail != nil
    }

    var body: some View {
        if usesPhoneNavigationBar, let onOpenDetail {
            let info = headerInfo
            conversationPage
                // The shared canvas is clear. While dragging, the moving page
                // must cover the outline everywhere inside its own bounds.
                .background(WorkbenchCanvasSurface.defaultColor, ignoresSafeAreaEdges: .all)
                .toolbar(.visible, for: .navigationBar)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .principal) {
                        phoneConversationTitle(title: info.title, session: info.session, scheduled: info.scheduled)
                    }
                    ToolbarItem(placement: .topBarTrailing) {
                        Button(action: onOpenDetail) {
                            Image(systemName: "info.circle").font(.body.weight(.semibold))
                                .frame(width: 44, height: 44)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.corptieCircle)
                        .background(Color(uiColor: .secondarySystemBackground), in: Circle())
                        .accessibilityLabel("打开会话信息")
                        .accessibilityIdentifier("conversation-open-detail")
                        .disabled(!connection.canWriteWorkspace)
                    }
                    .sharedBackgroundVisibility(.hidden)
                }
        } else {
            conversationPage.toolbar(.hidden, for: .navigationBar)
        }
    }

    private var conversationPage: some View {
        SessionConversationPage(jumpAlignment: .bottomTrailing) {
            VStack(spacing: 0) {
                if !usesPhoneNavigationBar { conversationHeader }
                if hasShadowHistory && !showsShadowHistoryInline {
                    shadowHistory(compact: true)
                }
                if connection.canWriteWorkspace, workspace.capabilities?.readiness == "not_ready",
                   workspace.capabilities?.preparation == true {
                    SessionPreparationNotice(sessionID: sessionID, api: {
                        ClientSessionPreparationAPI(transport: try await connection.transport(), route: .paired)
                    }, refreshSnapshot: {
                        await workspace.refreshPreparedCapabilities(connection, sessionID: sessionID)
                    })
                    .padding(.horizontal, 12)
                    .padding(.bottom, 4)
                }
            }
            .background(Color(uiColor: .systemBackground), ignoresSafeAreaEdges: .top)
            .overlay(alignment: .bottom) { Divider() }
            .zIndex(1)
        } timeline: { actionsHeight in
            conversationContent(actionsHeight: actionsHeight)
        } jump: {
            jumpToLatestControl
        } actions: {
            if connection.canWriteWorkspace {
                PadConversationShortcuts(connection: connection, workspace: workspace, sessionID: sessionID,
                    openScheduledTask: openScheduledTask,
                    quickMessageDragScope: quickMessageDragScope,
                    quickMessageSingleTap: {
                        feedback = PadBriefFeedback(PadL10n("双击发送快捷消息"), identifier: "quick-message-tap-hint")
                    }, sendQuickMessage: sendQuickMessage)
                    .padding(.horizontal, 12)
            }
        } editor: {
            if connection.canWriteWorkspace {
                composer
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityElement(children: .contain)
                    .accessibilityIdentifier("conversation-composer")
                    .environment(\.padKeyboardViewport, keyboardViewport)
            } else if let deviceSource, deviceSource.remoteIssue != nil {
                PadRemoteDeviceNotice(source: deviceSource).padding(.horizontal, 12)
            } else if !connection.connected || !connection.networkAvailable || workspace.realtimeReconnectFailed {
                Label("离线只读", systemImage: "wifi.slash").font(.footnote).foregroundStyle(.secondary).padding(8)
            }
        }
        .coordinateSpace(name: "conversation-viewport")
    }

    private var hasShadowHistory: Bool {
        guard workspace.selection == sessionID, workspace.selectedTimelineReady,
              let session = workspace.detailSession(sessionID) else { return false }
        return session.sessionPurpose == .coordinationShadow && !session.archived
    }

    private var showsShadowHistoryInline: Bool {
        hasShadowHistory && workspace.historyRequestCursor == nil && !workspace.isNavigatingHistory
            && workspace.messages.allSatisfy(ConversationReplyProgressProjection.isCoordinationFailure)
    }

    private func shadowHistory(compact: Bool) -> some View {
        let session = workspace.detailSession(sessionID)
        return ShadowCoordinationHistory(compact: compact, diagnostics: compact ? [] : workspace.messages,
            online: connection.connected, active: scenePhase == .active, current: session?.executionTurn) {
            try await ClientDetailAPI(transport: try await connection.transport(), route: .pairedDevice)
                .coordinationHistory(sessionID: session?.logicalSessionId ?? sessionID)
        }.id([connection.serverID, connection.deviceID ?? "", sessionID])
    }

    private func conversationContent(actionsHeight: CGFloat) -> some View {
        let nativeScope = [connection.serverID, connection.deviceID ?? "", sessionID]
        let timeline = PadNativeTimeline(ids: ["__history__"] + nativeTimeline.motion.presentedIDs(visibleTimelineEntryIDs),
            versions: nativeRowVersions, ready: timelineReady && readingScope == nativeScope,
            savedPosition: readingScope == nativeScope ? savedNativePosition
                : workspace.readingPosition(serverID: nativeScope[0], deviceID: nativeScope[1], sessionID: nativeScope[2]),
            jumpRevision: explicitJumpRevision, keyboard: keyboardViewport, handle: nativeTimeline,
            bottomOverlayHeight: actionsHeight,
            imageStore: messageImages,
            tracksVisibleFrames: false,
            rowAliases: workspace.timelineRowAliases,
            renderSessionID: workspace.detailSession(sessionID)?.logicalSessionId ?? sessionID,
            dynamicTypeSize: dynamicTypeSize, noteSize: progressNoteSize,
            row: { id, width in timelineRow(id: id, width: width) },
            composer: EmptyView(),
            onScrollView: { timelineScrollView = $0 },
            onNearTop: { top, user, underfilled in
                nativeNearTop = top
                nativeHistoryUserInitiated = user
                nativeUnderfilled = underfilled
            },
            onSave: { persistNativePosition($0, scope: nativeScope) },
            onUserInteraction: { takeTimelineControl() },
            onVisibleFrames: { _, _ in })
        return Group {
            if showsShadowHistoryInline {
                shadowHistory(compact: false).padding(.bottom, actionsHeight)
            } else {
                timeline
            }
        }
        .onGeometryChange(for: CGSize.self) { $0.size } action: { size in
            quickMessageDropViewport.size = size
            let limit = min(288, max(32, (size.height - actionsHeight) / 2))
            if commandListLimit != limit { commandListLimit = limit }
        }
        .dropDestination(for: ConversationQuickMessageDrag.self) { items, location in
            guard items.count == 1, let text = items[0].acceptedText(
                scope: quickMessageDragScope, enabled: canSendQuickMessage, location: location,
                viewport: quickMessageDropViewport.size, topInset: 0,
                bottomInset: actionsHeight) else { return false }
            sendQuickMessage(text)
            return true
        }
        .id([connection.serverID, connection.deviceID ?? "", sessionID])
        .overlay(alignment: .trailing) {
            if !showsShadowHistoryInline {
                TimelineDragOnlyScrollbar(scrollView: timelineScrollView,
                    jumpRevision: explicitJumpRevision) {
                    nativeTimeline.scrollbarInteraction?($0)
                }
                .frame(width: 24)
            }
        }
        .overlay {
            if workspace.displayEntries.isEmpty && !showsShadowHistoryInline {
                let empty = workspace.emptyTimelinePresentation(connected: connection.canWriteWorkspace)
                ConversationWelcomeContent(title: empty.title, symbol: empty.symbol)
                    .allowsHitTesting(false)
            }
        }
        .modifier(CompactPageSwipe(onBack: onBack, onOpenDetail: onBack == nil ? nil : onOpenDetail,
                                  enabled: navigationGesturesEnabled))
        .overlay(alignment: .bottom) {
            PadFeedbackToast(feedback: $feedback).padding(.bottom, actionsHeight + 8)
        }
        .background(WorkbenchCanvasSurface.color)
        .task(id: [connection.automationNotificationScope, connection.address, sessionID,
                   String(connection.recoveryRevision), String(connection.canWriteWorkspace), String(scenePhase == .active)]) {
            guard scenePhase == .active else { return }
            await workspace.observeSessionPage(connection, id: sessionID)
        }
        .task(id: nativeScope + [String(hasInitialTimeline)]) {
            guard hasInitialTimeline, workspace.selection == sessionID,
                  !timelineReady || readingScope != nativeScope else { return }
            await prepareNativeTimeline()
        }
        .task(id: workspace.presentationReadKey(connection)) {
            await workspace.loadPresentation(connection)
        }
        .task(id: workspace.usageReadKey(connection)) {
            await workspace.loadPresentationUsage(connection)
        }
        .task(id: workspace.selectedCapabilityKey(connection)) {
            await workspace.refreshSelectedCapabilities(connection)
        }
        .onChange(of: "\(workspace.historyRequestCursor ?? ""):\(nativeNearTop):\(nativeHistoryUserInitiated):\(nativeUnderfilled):\(connection.busy):\(timelineReady)", initial: true) {
            requestNativeHistoryIfNeeded()
        }
        .onChange(of: workspace.scrollRequest) {
            takeTimelineControl()
            cancelNativeHistory()
            workspace.returnToLatestMessages()
            explicitJumpRevision &+= 1
            nativeTimeline.jump?()
        }
        .onChange(of: workspace.timelineRowAliases) {
            for old in Array(phaseStates.keys) {
                let resolved = workspace.resolveProcessDisclosureRowID(old)
                guard resolved != old else { continue }
                let state = phaseStates.removeValue(forKey: old)
                let revision = phaseRevisions.removeValue(forKey: old)
                if let resolved, phaseStates[resolved] == nil {
                    phaseStates[resolved] = state
                    phaseRevisions[resolved] = revision
                }
            }
            for id in Array(expandedProcesses.keys) {
                let resolved = workspace.resolveProcessDisclosureRowID(id)
                guard resolved != id else { continue }
                expandedProcesses.removeValue(forKey: id)
                if let resolved, let entry = workspace.displayEntryByID[resolved], entry.isProcessGroup {
                    let turn = ConversationExecutionTurn.resolve(entry, current: workspace.syncTurn)
                    expandedProcesses[resolved] = entry.processDisclosureID(resolvedTurn: turn)
                }
            }
        }
        .onChange(of: sessionID) { previous, _ in
            ConversationVoicePlayback.stop(in: previous)
            inspected = nil
            listPositions = ExecutionListPositions()
        }
        .onDisappear {
            ConversationVoicePlayback.stop(in: sessionID)
            if let value = nativeTimeline.currentPosition?() { persistNativePosition(value, scope: nativeScope) }
            cancelNativeHistory()
        }
        .onChange(of: scenePhase) { _, phase in
            if phase != .active, let value = nativeTimeline.currentPosition?() { persistNativePosition(value, scope: nativeScope) }
        }
        .confirmationDialog("已核对消息与执行状态？清除记录不会取消后台执行。", isPresented: $confirmForget, titleVisibility: .visible) {
            Button("已核对，清除本机待核对记录", role: .destructive) { workspace.forgetPending() }
        }
        .sheet(item: $inspected) { selection in
            let key = workspace.resolveTimelineRowID(selection.entryID) ?? selection.entryID
            if let step = workspace.processRows[key]?.steps.first(where: { $0.id == selection.id }) {
                ExecutionSelectionSheet(selection: .init(step: step, ordinal: selection.ordinal, count: selection.count))
            } else {
                Text("这条执行记录已不在当前会话中。")
                    .presentationDetents([.medium])
            }
        }
        .sheet(item: $composerSheet) { _ in
            PadScheduleMessageView(connection: connection, workspace: workspace, sessionID: sessionID)
        }
        .sheet(item: $workspace.commandConfirmation) { proposal in
            PadCommandConfirmationView(connection: connection, workspace: workspace, proposal: proposal)
        }
        .sheet(item: $attachmentPreview) { preview in
            PadAttachmentViewer(connection: connection, preview: preview, images: messageImages)
        }

    }

    @ViewBuilder
    private func processCard(entry: ConversationEntry<ClientMessage>, laneWidth: CGFloat) -> some View {
        let entryID = entry.id
        let turn = ConversationExecutionTurn.resolve(entry, current: workspace.syncTurn)
        if let cached = workspace.processPresentations[entryID] {
            let state = turn?.processState ?? cached.state
            let start = ConversationProcessPresentation.executionDate(turn?.startedAt) ?? workspace.processReplyBounds[entryID]?.startedAt
            let end = ConversationProcessPresentation.executionDate(turn?.endedAt)
            let duration = start.flatMap { start in end.flatMap { ConversationProcessPresentation.durationText(startedAt: start, endingAt: $0) } }
            let presentation = ConversationProcessPresentation(state: state, count: cached.count, duration: duration ?? cached.duration,
                currentStepTitle: state == .running ? cached.currentStepTitle : nil, subagentCount: cached.subagentCount)
            let disclosureID = entry.processDisclosureID(resolvedTurn: turn)
            PadProcessCard(commentarySize: progressNoteSize, layout: entry.processLayout,
                           steps: workspace.processRows[entryID]?.steps ?? [],
                           phases: workspace.processRows[entryID]?.phases ?? [],
                           failureDetail: entry.processFailureDetail, presentation: presentation,
                           laneWidth: laneWidth,
                           startedAt: presentation.state == .running
                               ? start : nil,
                           canAdvance: PadProcessClockPolicy.canAdvance(
                               isActiveProcess: entryID == workspace.activeProcessEntryID || entry.processLayout == .tools,
                               clientIsOnline: connection.canWriteWorkspace,
                               sessionExecutionStatus: workspace.syncExecutionStatus,
                               sceneIsActive: scenePhase == .active),
                           listHeight: commandListLimit, positions: listPositions, inspect: { selection in
                               inspected = .init(entryID: entryID, id: selection.id, ordinal: selection.ordinal, count: selection.count)
                           },
                           phaseState: phaseStates[entryID], changePhases: { state in
                               phaseStates[entryID] = state
                               phaseRevisions[entryID, default: 0] += 1
                           }, expanded: expandedProcesses[entryID] == disclosureID,
                           toggle: { toggleProcess(entryID, disclosureID: disclosureID) })
        }
    }

    private func toggleProcess(_ entryID: String, disclosureID: String) {
        if expandedProcesses[entryID] == disclosureID {
            expandedProcesses.removeValue(forKey: entryID)
        } else {
            if phaseStates[entryID] == nil {
                phaseStates[entryID] = ExecutionPhaseDisclosure(phases: workspace.processRows[entryID]?.phases ?? [])
            }
            expandedProcesses[entryID] = disclosureID
        }
    }

    private var nativeRowVersions: [String: PadNativeTimelineRowVersion] {
        var result: [String: PadNativeTimelineRowVersion] = [
            "__history__": .init(decoration: "\(workspace.isLoadingEarlier):\(workspace.historyRequestCursor ?? "")")
        ]
        let currentTurn = workspace.syncTurn
        var precedingArchive: String?
        var precedingAnswer: String?
        for entry in workspace.displayEntries where !dismissedDeliveryNoticeIDs.contains(entry.id) {
            if let group = entry.automationGroup {
                if let precedingAnswer { result[precedingAnswer]?.spacingAfter = 0 }
                precedingArchive = nil
                precedingAnswer = nil
                for id in workspace.automationRows.ids[entry.id] ?? [] {
                    guard let child = workspace.automationRows.byID[id] else { continue }
                    let row = child.row
                    if case .record(let index) = row.content {
                        result[id] = .init(messages: [group.items[index]], expanded: row.expanded, spacingAfter: child.spacingAfter)
                    } else {
                        result[id] = .init(decoration: "automation-\(row.hashValue)", expanded: row.expanded,
                                           automationGuide: child.guide, spacingAfter: child.spacingAfter)
                    }
                }
                continue
            }
            let messages: [ClientMessage]
            let canFork: Bool
            switch entry.kind {
            case .message(let message):
                let answer = message.presentationRole == "final_answer" && message.messageOrigin != "scheduled_task"
                if answer, let precedingArchive, let archive = result[precedingArchive],
                   archive.messages.first?.timelineTurnID == message.timelineTurnID {
                    result[precedingArchive]?.spacingAfter = archive.expanded ? 6 : 0
                }
                precedingAnswer = answer ? entry.id : nil
                precedingArchive = nil
                messages = entry.messageItems
                canFork = workspace.capabilities?.fork?.available == true &&
                    ClientSessionForkAPI.isForkPoint(type: message.type, role: message.presentationRole, turnStatus: message.turnStatus)
            case .process(_, let items):
                precedingArchive = entry.processLayout == .turn ? entry.id : nil
                precedingAnswer = nil
                messages = items
                canFork = false
            }
            let decoration = messages.map {
                "\(workspace.outgoingStates[$0.id] ?? "")"
                    + ($0.replyAssociation.flatMap { workspace.replyQuestions[$0.replyToMessageId] } ?? "")
            }.joined(separator: "|") + ":\(connection.connected):\(connection.busy):\(scenePhase == .active)"
            let turn = ConversationExecutionTurn.resolve(entry, current: currentTurn)
            let expanded = expandedProcesses[entry.id].map { $0 == entry.processDisclosureID(resolvedTurn: turn) } ?? false
            let progress = workspace.progressRows[entry.id]
            result[entry.id] = .init(messages: messages, decoration: decoration + ":phases-\(phaseRevisions[entry.id] ?? 0)" +
                (expanded ? ":limit-\(commandListLimit)" : ""),
                expanded: expanded || (messages.first.map {
                    $0.type == "automationEvent" && workspace.automationDisclosures.contains(ConversationAutomationRow.detailKey($0.id))
                } ?? false),
                canRespond: connection.canWriteWorkspace && workspace.capabilities?.collaborationConfirmation?.available == true, canFork: canFork,
                executionTurn: turn, failureDetail: entry.processFailureDetail, replyState: entry.processReplyState,
                isReplyTail: entry.isReplyTail,
                replyStartedAt: workspace.processReplyBounds[entry.id]?.startedAt,
                replyEndedAt: workspace.processReplyBounds[entry.id]?.endedAt,
                progress: progress, noteSize: progress?.part == .note || (expanded && entry.processLayout == .turn)
                    ? progressNoteSize : nil, spacingAfter: progress?.spacingAfter)
        }
        return result
    }

    private var visibleTimelineEntryIDs: [String] {
        if dismissedDeliveryNoticeIDs.isEmpty && workspace.automationRows.ids.isEmpty {
            return workspace.displayEntries.map(\.id)
        }
        var ids: [String] = []
        for entry in workspace.displayEntries where !dismissedDeliveryNoticeIDs.contains(entry.id) {
            if let group = workspace.automationRows.ids[entry.id] { ids.append(contentsOf: group) }
            else { ids.append(entry.id) }
        }
        return ids
    }

    private func locateReplyAction(_ reply: ConversationMessageReply?) -> (() -> Void)? {
        guard let reply else { return nil }
        return {
            takeTimelineControl()
            cancelNativeHistory()
            Task { @MainActor in
                guard let rowID = await workspace.locateMessage(reply.replyToMessageId, connection: connection),
                      workspace.selection == sessionID else { return }
                nativeTimeline.scrollToEntry?(rowID)
            }
        }
    }

    @ViewBuilder private func timelineRow(id: String, width: CGFloat) -> some View {
        if id == "__history__" {
            Group {
                if workspace.isLoadingEarlier {
                    HStack(spacing: 8) {
                        ProgressView().controlSize(.small)
                        Text("正在加载更早消息…").font(.caption).foregroundStyle(.secondary)
                    }.padding(.vertical, 8)
                } else if workspace.historyRequestCursor == nil, !workspace.messages.isEmpty {
                    Text("已显示全部历史消息").font(.caption2).foregroundStyle(.tertiary).padding(.vertical, 8)
                } else {
                    Color.clear.frame(height: 1)
                }
            }.frame(width: width)
        } else if let child = workspace.automationRows.byID[id],
                  let group = workspace.displayEntryByID[child.parentID]?.automationGroup {
            Group {
                if case .record(let index) = child.row.content {
                    PadSpecialEventCard(message: group.items[index], receiptExpanded: Binding(
                        get: { child.row.expanded }, set: { _ in workspace.toggleAutomation(id) }))
                } else {
                    ConversationAutomationDisclosure(row: child.row, laneWidth: PadTimelineLayoutMetrics.processWidth(lane: width),
                                                     compact: true) {
                        workspace.toggleAutomation(id)
                    }
                    .overlay(alignment: .topLeading) {
                        if let guide = child.guide { ProcessTimelineGuide(guide) }
                    }
                    .padding(.leading, PadTimelineLayoutMetrics.processInset)
                }
            }
            .id(id)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier(id == (workspace.displayEntries.last.flatMap { workspace.automationRows.ids[$0.id]?.last })
                ? "conversation-latest-entry" : "conversation-entry-\(id)")
        } else if let entry = workspace.displayEntryByID[id] {
            let progress = workspace.progressRows[id]
            VStack(spacing: 0) {
                        switch entry.kind {
                        case .message(let message):
                            if let event = message.coordinationEvent {
                                CoordinationSummaryCard(event: event, text: message.text, api: {
                                    ClientDetailAPI(transport: try await connection.transport(), route: .pairedDevice)
                                }, dismiss: { dismissedDeliveryNoticeIDs.insert(entry.id) })
                            } else if let progress = message.coordinationProgress {
                                CoordinationProgressCard(progress: progress, api: {
                                    ClientDetailAPI(transport: try await connection.transport(), route: .pairedDevice)
                                }, openArtifact: { connection.openResource($0) }, openSession: { id in
                                    if let target = workspace.sessions.first(where: { $0.id == id || $0.logicalSessionId == id }) { workspace.selection = target.id }
                                })
                            } else if message.presentationKind == .collaborationMessage
                                || message.presentationKind == .collaborationConfirmation {
                                PadCollaborationCard(message: message, connection: connection, sessionID: sessionID,
                                    canRespond: connection.canWriteWorkspace && workspace.capabilities?.collaborationConfirmation?.available == true,
                                    onSubmitted: {
                                        let revision = workspace.lastTimelineRevision
                                        await workspace.waitForRealtimeTimelineOrFallback(connection, after: revision)
                                    })
                            } else if message.presentationKind == .automationEvent
                                        || message.presentationKind == .systemEvent
                                        || message.presentationKind == .unknown {
                                PadSpecialEventCard(message: message, receiptExpanded: message.isAutomationReceipt
                                    ? Binding(get: { workspace.automationDisclosures.contains(ConversationAutomationRow.detailKey(message.id)) },
                                              set: { _ in workspace.toggleAutomation(id) }) : nil)
                            } else if message.type == "userInput" {
                                PadUserInputCard(message: message, connection: connection, sessionID: sessionID,
                                    onSubmitted: {
                                        let revision = workspace.lastTimelineRevision
                                        await workspace.waitForRealtimeTimelineOrFallback(connection, after: revision)
                                    }).disabled(!connection.canWriteWorkspace)
                            } else if message.type == "choice" || message.type == "approval" {
                                PadApprovalCard(message: message, connection: connection, sessionID: sessionID,
                                    onSubmitted: {
                                        let revision = workspace.lastTimelineRevision
                                        await workspace.waitForRealtimeTimelineOrFallback(connection, after: revision)
                                    }).disabled(!connection.canWriteWorkspace)
                            } else if (message.type == "executionPlan" || message.type == "plan" || message.type == "executionChecklist"),
                                      let plan = message.executionPlan {
                                PadExecutionPlanTimelineCard(plan: plan, laneWidth: width,
                                    canEdit: connection.canWriteWorkspace && workspace.canEditChecklist(plan, in: sessionID),
                                    openAssignment: workspace.openChecklistAssignment, submit: { command in
                                    guard connection.canWriteWorkspace, workspace.canEditChecklist(plan, in: sessionID) else { throw ClientConnectionError.invalidResponse }
                                    _ = try await ClientExecutionChecklistAPI(transport: try await connection.transport(), route: .pairedDevice).update(logicalSessionID: plan.logicalSessionId, command: command)
                                })
                            } else {
                                MobileMessageBubble(message: message, openHandlerSession: { workspace.selection = $0 },
                                    timelineEntryID: id, progressNoteSize: progress?.part == .note ? progressNoteSize : nil,
                                    replyQuestion: message.replyAssociation.flatMap { workspace.replyQuestions[$0.replyToMessageId] },
                                    locateReply: locateReplyAction(message.replyAssociation), groupedMessages: entry.mediaItems, deliveryState: workspace.outgoingStates[message.id],
                                    resend: connection.canWriteWorkspace && workspace.outgoingStates[message.id] == "发送失败" ? {
                                        Task { await workspace.retryFailedMessage(connection, sessionID: sessionID, messageID: message.id) }
                                    } : nil,
                                    canFork: connection.canWriteWorkspace && workspace.capabilities?.fork?.available == true,
                                    laneWidth: width, connection: connection, sessionID: sessionID,
                                    resourceSessionID: workspace.detailSession(sessionID)?.logicalSessionId ?? sessionID,
                                    images: messageImages,
                                    openAttachment: { attachmentPreview = PadAttachmentPreview(sessionID: workspace.detailSession(sessionID)?.logicalSessionId ?? sessionID, image: $0) },
                                    canSendSuggestedReply: connection.canWriteWorkspace && !connection.busy && workspace.pending == nil
                                        && workspace.capabilities?.send.available == true,
                                    sendSuggestedReply: { text in
                                        Task { await workspace.sendSuggestedReply(connection, sessionID: sessionID, text: text) }
                                    }, delete: connection.canWriteWorkspace && workspace.canDeleteUnreceivedMessage(message) ? {
                                        Task { await workspace.deleteUnreceivedMessage(connection,
                                            sessionID: sessionID, messageID: message.id) }
                                    } : nil, cancelQueued: connection.canWriteWorkspace && workspace.capabilities?.cancelQueuedMessage == true
                                        && (message.cancellableQueuedMessageOperationID != nil || message.receiptWaitOperationId != nil) ? {
                                        Task { await workspace.cancelQueuedMessage(connection,
                                            sessionID: sessionID, messageID: message.id) }
                                    } : nil)
                            }
                        case .process:
                            processCard(entry: entry, laneWidth: width)
                        }

            }
            .modifier(PadProgressDecoration(row: progress, expanded: progress?.part == .tools && expandedProcesses[id] != nil))
            .id(entry.id)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier(entry.id == workspace.displayEntries.last(where: { !dismissedDeliveryNoticeIDs.contains($0.id) })?.id
                ? "conversation-latest-entry" : "conversation-entry-\(entry.id)")
        }
    }

    private func persistNativePosition(_ position: PadTimelineReadingPosition, scope: [String]) {
        guard timelineReady, !workspace.isNavigatingHistory, !preserveSavedPosition, readingScope.count == 3, scope == readingScope else { return }
        if workspace.selection == sessionID { workspace.holdsReadingWindow = !position.followsLatest }
        workspace.saveReadingPosition(position, serverID: readingScope[0],
            deviceID: readingScope[1], sessionID: readingScope[2])
    }

    // A user may start reading cached rows while the initial bookmark is
    // still paging in. The last position they chose now owns this page.
    private func takeTimelineControl() {
        workspace.holdsReadingWindow = true
        preserveSavedPosition = false
        if !timelineReady {
            savedNativePosition = nil
            timelineReady = true
        }
    }

    private var hasInitialTimeline: Bool {
        workspace.syncPageRevision != nil || workspace.lastTimelineRevision != nil || !workspace.displayEntries.isEmpty
    }

    private func prepareNativeTimeline() async {
        cancelNativeHistory()
        timelineReady = false
        preserveSavedPosition = false
        let scope = [connection.serverID, connection.deviceID ?? "", sessionID]
        readingScope = scope
        savedNativePosition = workspace.readingPosition(serverID: scope[0],
            deviceID: scope[1], sessionID: scope[2])
        workspace.holdsReadingWindow = savedNativePosition?.followsLatest == false
        if let saved = savedNativePosition, !saved.followsLatest, saved.entryID != nil {
            for _ in 0..<20 {
                guard !Task.isCancelled, !timelineReady, readingScope == scope, workspace.selection == sessionID else { return }
                if let target = saved.resolvingRowID(workspace.resolveTimelineRowID).entryID,
                   workspace.displayEntryByID[target] != nil || workspace.automationRows.byID[target] != nil { break }
                guard !connection.busy, !workspace.isLoadingEarlier,
                      let cursor = workspace.historyRequestCursor else { break }
                await workspace.loadEarlierMessagesIfNeeded(connection)
                guard workspace.historyRequestCursor != cursor else { break }
            }
            guard !Task.isCancelled, !timelineReady, readingScope == scope, workspace.selection == sessionID else { return }
            if let target = saved.resolvingRowID(workspace.resolveTimelineRowID).entryID,
               workspace.displayEntryByID[target] != nil || workspace.automationRows.byID[target] != nil {
                savedNativePosition = saved.resolvingRowID(workspace.resolveTimelineRowID)
            } else {
                preserveSavedPosition = workspace.historyRequestCursor != nil
                savedNativePosition = workspace.displayEntries.first.map {
                    .init(followsLatest: false, entryID: $0.id, minY: 0)
                }
            }
        }
        timelineReady = true
    }

    private func cancelNativeHistory() {
        nativeHistoryGeneration &+= 1
        nativeHistoryTask?.cancel()
        nativeHistoryTask = nil
    }

    private func requestNativeHistoryIfNeeded() {
        guard timelineReady, nativeHistoryTask == nil,
              let cursor = historyAutoLoadGate.requestCursor(scope: sessionID, before: workspace.historyRequestCursor,
                nearTop: nativeNearTop, userInitiated: nativeHistoryUserInitiated,
                underfilled: nativeUnderfilled, isLoading: workspace.isLoadingEarlier,
                connectionBusy: connection.busy) else { return }
        let generation = nativeHistoryGeneration
        let scope = readingScope
        if !nativeUnderfilled { nativeHistoryUserInitiated = false }
        // Ending a drag must not cancel the page it requested. Only leaving
        // this scope cancels it; underfilled auto-fill is capped by the gate.
        nativeHistoryTask = Task {
            // A resident page can insert a hundred messages synchronously.
            // Let the finger and any inertia finish before expanding it.
            await nativeTimeline.motion.waitUntilIdle()
            guard !Task.isCancelled, generation == nativeHistoryGeneration, scope == readingScope else { return }
            guard nativeNearTop || nativeUnderfilled, cursor == workspace.historyRequestCursor else {
                nativeHistoryTask = nil
                requestNativeHistoryIfNeeded()
                return
            }
            await workspace.loadEarlierMessagesIfNeeded(connection)
            guard !Task.isCancelled, generation == nativeHistoryGeneration, scope == readingScope else { return }
            nativeHistoryTask = nil
            if nativeUnderfilled { requestNativeHistoryIfNeeded() }
        }
    }

    private var headerInfo: (title: String, session: ClientSession?, scheduled: Bool) {
        let session = workspace.sessionsByID[sessionID]
        let task = workspace.tasks.first(where: { $0.id == session?.workerSessionId })
        let rawTitle = session?.title ?? task?.title ?? "会话"
        let title = rawTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "会话" : rawTitle
        return (title, session, task?.hasPendingScheduledWake == true)
    }

    @ViewBuilder private var conversationHeader: some View {
        let (title, _, scheduled) = headerInfo
        HStack(spacing: 8) {
            if let onBack {
                Button(action: onBack) {
                    Image(systemName: "chevron.left")
                        .font(.system(size: 16, weight: .semibold))
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.corptieInline)
                .accessibilityLabel("返回项目")
                .accessibilityIdentifier("conversation-back")
            }
            conversationTitleButton(title) {
                Text(title)
                    .font(.system(size: 16, weight: .semibold))
                    .lineLimit(1)
                    .minimumScaleFactor(0.75)
                    .truncationMode(.tail)
                    .multilineTextAlignment(.leading)
                    .frame(minHeight: 44, alignment: .leading)
            }
            PadThreadMetaView(executionStatus: workspace.syncExecutionStatus, activity: workspace.syncActivity,
                              capabilities: workspace.capabilities,
                              queuePaused: workspace.messageQueue.pausedGeneration != nil)
                .layoutPriority(1)
            Spacer(minLength: 0)
            if scheduled {
                ScheduledWakeIcon(isActive: scenePhase == .active)
                    .accessibilityIdentifier("conversation-task-scheduled-wake")
            }
            if connection.canWriteWorkspace, let onOpenDetail {
                Button(action: onOpenDetail) {
                    Image(systemName: "sidebar.right")
                        .font(.system(size: 16, weight: .medium))
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.corptieInline)
                .accessibilityLabel("打开 Detail")
                .accessibilityIdentifier("conversation-open-detail")
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.horizontal, onBack == nil ? 16 : 4)
    }

    private func phoneConversationTitle(title: String, session: ClientSession?, scheduled: Bool) -> some View {
        VStack(spacing: 0) {
            conversationTitleButton(title) {
                HStack(spacing: 5) {
                    Text(title).font(PadPhoneTypography.navigationTitle).lineLimit(1)
                        .truncationMode(.tail)
                    if scheduled {
                        ScheduledWakeIcon(isActive: scenePhase == .active)
                            .accessibilityIdentifier("conversation-task-scheduled-wake")
                    }
                }.frame(maxWidth: .infinity)
            }
            HStack(spacing: 5) {
                if let id = session?.projectId, let project = workspace.projects.first(where: { $0.id == id }) {
                    ProjectTitleLabel(project.projectTitle).lineLimit(1)
                    Text("·")
                }
                PadThreadMetaView(executionStatus: workspace.syncExecutionStatus, activity: workspace.syncActivity,
                                  capabilities: workspace.capabilities,
                                  queuePaused: workspace.messageQueue.pausedGeneration != nil,
                                  statusFont: PadPhoneTypography.navigationSubtitle)
                    .layoutPriority(1)
            }
            .font(PadPhoneTypography.navigationSubtitle).foregroundStyle(.secondary)
            .disabled(!connection.canWriteWorkspace)
        }
        .frame(maxWidth: .infinity, minHeight: 44)
    }

    private func conversationTitleButton<Label: View>(_ title: String, @ViewBuilder label: () -> Label) -> some View {
        Button {
            UIPasteboard.general.string = title
            feedback = PadBriefFeedback(PadL10n("标题已复制"))
        } label: {
            label().contentShape(Rectangle())
        }
        .buttonStyle(.corptieInline)
        .accessibilityHint("复制标题")
        .accessibilityAddTraits(.isHeader)
        .accessibilityIdentifier("conversation-task-title")
    }

    private var canStopCurrentSession: Bool {
        workspace.syncActiveTurnID != nil && workspace.selectedSessionIsRunning
    }

    private func stopCurrentSession() {
        guard let turn = workspace.syncActiveTurnID else { return }
        workspace.interruptPage(connection, sessionID: sessionID, turnID: turn)
    }

    private var composer: some View {
        VStack(alignment: .leading, spacing: 6) {
            if workspace.statusError == nil, !workspace.status.isEmpty { Text(workspace.status).font(.caption).foregroundStyle(.secondary) }
            if let pending = workspace.pending, !connection.busy, !workspace.automaticReconciliationActive {
                Text("有待核对的\(pending.kind == "send" ? "发送" : pending.kind == "conversation_command" ? "命令" : "停止")请求：\(pending.sessionID)")
                    .font(.caption).textSelection(.enabled)
                HStack {
                    Button("查询回执") { Task { await workspace.reconcile(connection) } }
                        .buttonStyle(.corptieAction)
                        .disabled(connection.busy || pending.serverID != connection.serverID || pending.address != connection.address)
                    Button("已人工核对…") { confirmForget = true }.buttonStyle(.corptieAction).disabled(connection.busy)
                }
            }
            if let catalog = workspace.commandCatalog,
               let prefix = slashCommandPrefix(draft.wrappedValue),
               !catalog.commands.isEmpty {
                let matching = catalog.commands.filter { prefix.isEmpty || $0.name.lowercased().hasPrefix(prefix.lowercased()) }
                if !matching.isEmpty {
                    ScrollView(.horizontal, showsIndicators: false) {
                        LazyHStack(spacing: 8) {
                            ForEach(matching) { cmd in
                                Button {
                                    draft.wrappedValue = "/\(cmd.name) "
                                } label: {
                                    HStack(spacing: 4) {
                                        Text("/\(cmd.name)").font(.system(size: 12, weight: .semibold))
                                        Text(cmd.summary).font(.system(size: 11)).foregroundStyle(.secondary)
                                    }
                                    .padding(.horizontal, 8).padding(.vertical, 4)
                                    .padGlassSurface(in: Capsule(), interactive: true,
                                                     fallbackUsesMaterial: false)
                                }
                                .buttonStyle(.corptieContainer)
                                .accessibilityIdentifier("command-suggestion-\(cmd.name)")
                            }
                        }
                        .padding(.horizontal, 4).padding(.vertical, 2)
                    }
                }
            }
            PadComposer(connection: connection, workspace: workspace, sessionID: sessionID,
                        scheduleMessage: { composerSheet = .schedule },
                        canStop: canStopCurrentSession, stop: stopCurrentSession)
        }
        .background {
            RoundedRectangle(cornerRadius: 20, style: .continuous)
                .fill(composerColorScheme == .dark ? Color(white: 0.12) : .white)
                .shadow(color: .black.opacity(0.15), radius: 4, y: 1)
        }
        .padding(.horizontal, 12)
        .padding(.bottom, 8)
    }

    @ViewBuilder private var jumpToLatestControl: some View {
        if nativeTimeline.showsJump || workspace.isNavigatingHistory {
            ConversationJumpToLatestButton(diameter: 36, label: PadL10n("跳到最新消息"), unread: nativeTimeline.hasNewMessagesBelow) {
                takeTimelineControl()
                cancelNativeHistory()
                workspace.returnToLatestMessages()
                explicitJumpRevision &+= 1
                nativeTimeline.jump?()
            }
            .padding(.trailing, 14).padding(.bottom, 12)
        }
    }

    private func slashCommandPrefix(_ text: String) -> String? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.hasPrefix("/"), !trimmed.contains(where: { $0.isWhitespace }) else { return nil }
        return String(trimmed.dropFirst())
    }

    private var quickMessageDragScope: String {
        "\(connection.serverID)|\(connection.deviceID ?? "")|\(sessionID)"
    }
    private var canSendQuickMessage: Bool {
        workspace.sendControlEnabled(connection, sessionID: sessionID)
    }
    private func sendQuickMessage(_ text: String) {
        guard canSendQuickMessage else { return }
        Task {
            await workspace.sendSuggestedReply(connection, sessionID: sessionID, text: text)
        }
    }
}

struct PadBriefFeedback: Identifiable {
    let id = UUID()
    let text: String
    let identifier: String

    init(_ text: String, identifier: String = "brief-feedback") {
        self.text = text
        self.identifier = identifier
    }
}

struct PadFeedbackToast: View {
    @Binding var feedback: PadBriefFeedback?

    var body: some View {
        if let message = feedback {
            Text(message.text)
                .font(.footnote.weight(.medium))
                .foregroundStyle(Color(uiColor: .systemBackground))
                .padding(.horizontal, 14).padding(.vertical, 8)
                .background(Color.primary.opacity(0.9), in: RoundedRectangle(cornerRadius: 16))
                .padding(.horizontal, 16)
                .allowsHitTesting(false)
                .accessibilityIdentifier(message.identifier)
                .task(id: message.id) {
                    UIAccessibility.post(notification: .announcement, argument: message.text)
                    do { try await Task.sleep(for: .seconds(1.8)) } catch { return }
                    if feedback?.id == message.id { feedback = nil }
                }
        }
    }
}

private struct CompactPageSwipe: ViewModifier {
    let onBack: (() -> Void)?
    let onOpenDetail: (() -> Void)?
    var enabled = true
    var edgeOnly = false

    @ViewBuilder func body(content: Content) -> some View {
        if onBack != nil || onOpenDetail != nil {
            content.background(CompactConversationPan(onBack: onBack, onOpenDetail: onOpenDetail,
                                                     enabled: enabled, edgeOnly: edgeOnly))
        } else {
            content
        }
    }
}

/// UIKit's delegate can reject a pan before recognition, without stealing
/// vertical scrolling or content-owned horizontal/selection gestures.
private struct CompactConversationPan: UIViewRepresentable {
    let onBack: (() -> Void)?
    let onOpenDetail: (() -> Void)?
    let enabled: Bool
    let edgeOnly: Bool

    func makeCoordinator() -> Coordinator { Coordinator() }
    func makeUIView(context: Context) -> AttachmentView {
        let view = AttachmentView()
        view.isUserInteractionEnabled = false
        updateUIView(view, context: context)
        return view
    }
    func updateUIView(_ view: AttachmentView, context: Context) {
        context.coordinator.onBack = onBack
        context.coordinator.onOpenDetail = onOpenDetail
        context.coordinator.configure(enabled: enabled, edgeOnly: edgeOnly)
        context.coordinator.region = view
        view.onAttachmentChange = { [weak coordinator = context.coordinator] in coordinator?.attach(to: $0) }
        view.onNativeBack = { [weak coordinator = context.coordinator] in coordinator?.preferNativeBack($0) }
        view.refreshAttachment()
    }
    static func dismantleUIView(_ view: AttachmentView, coordinator: Coordinator) {
        view.onAttachmentChange = nil
        view.onNativeBack = nil
        coordinator.detach()
    }

    /// Resolve the owning surface from lifecycle events, not timeline size
    /// estimates or a fixed number of asynchronous retries.
    final class AttachmentView: UIView {
        var onAttachmentChange: ((UIView?) -> Void)?
        override func didMoveToWindow() {
            super.didMoveToWindow()
            refreshAttachment()
        }
        override func didMoveToSuperview() {
            super.didMoveToSuperview()
            refreshAttachment()
        }
        override func layoutSubviews() {
            super.layoutSubviews()
            refreshAttachment()
        }
        func refreshAttachment() {
            guard window != nil else { onAttachmentChange?(nil); return }
            // Own the whole page, including header, composer and edge gutters;
            // a nested scroll view cannot receive touches outside its bounds.
            var responder: UIResponder? = next
            while let current = responder {
                if let controller = current as? UIViewController,
                   let owner = controller.viewIfLoaded, owner.window === window {
                    onAttachmentChange?(owner)
                    if let navigation = controller.navigationController {
                        onNativeBack?(navigation)
                    }
                    return
                }
                responder = current.next
            }
            onAttachmentChange?(nil)
        }
        var onNativeBack: ((UINavigationController) -> Void)?
    }

    final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        var onBack: (() -> Void)?
        var onOpenDetail: (() -> Void)?
        weak var region: UIView?
        private weak var attachmentView: UIView?
        private weak var nativeBack: UIGestureRecognizer?
        private weak var nativeContentBack: UIGestureRecognizer?
        private lazy var leftEdge = makeEdge(.left)
        private lazy var rightEdge = makeEdge(.right)
        private func makeEdge(_ edge: UIRectEdge) -> UIScreenEdgePanGestureRecognizer {
            let value = UIScreenEdgePanGestureRecognizer(target: self, action: #selector(handlePan(_:)))
            value.edges = edge
            value.delegate = self
            return value
        }
        func configure(enabled: Bool, edgeOnly: Bool) {
            pan.isEnabled = enabled && !edgeOnly
            leftEdge.isEnabled = enabled && onBack != nil
            rightEdge.isEnabled = enabled && onOpenDetail != nil
        }
        func preferNativeBack(_ navigation: UINavigationController) {
            if let native = navigation.interactivePopGestureRecognizer, native !== nativeBack {
                nativeBack = native
                leftEdge.require(toFail: native)
                pan.require(toFail: native)
            }
            // A cancelled interactive pop must not trigger the page swipe on lift.
            if onBack != nil, onOpenDetail != nil, UIDevice.current.userInterfaceIdiom == .phone,
               let content = navigation.interactiveContentPopGestureRecognizer, content !== nativeContentBack {
                nativeContentBack = content
                pan.require(toFail: content)
            }
        }
        private lazy var pan: UIPanGestureRecognizer = {
            let value = UIPanGestureRecognizer(target: self, action: #selector(handlePan(_:)))
            value.maximumNumberOfTouches = 1
            value.cancelsTouchesInView = true
            value.delegate = self
            value.require(toFail: leftEdge)
            value.require(toFail: rightEdge)
            return value
        }()
        func attach(to view: UIView?) {
            guard attachmentView !== view else { return }
            detach()
            attachmentView = view
            view?.addGestureRecognizer(pan)
            view?.addGestureRecognizer(leftEdge)
            view?.addGestureRecognizer(rightEdge)
        }
        func detach() {
            for recognizer in [pan, leftEdge, rightEdge] { attachmentView?.removeGestureRecognizer(recognizer) }
            attachmentView = nil
        }
        func gestureRecognizer(_ recognizer: UIGestureRecognizer,
                               shouldRequireFailureOf other: UIGestureRecognizer) -> Bool {
            // A swipe outside a session can still return to the previous conversation.
            recognizer === pan && other is PadSessionRowPan
        }
        func gestureRecognizerShouldBegin(_ recognizer: UIGestureRecognizer) -> Bool {
            guard let recognizer = recognizer as? UIPanGestureRecognizer else { return false }
            let velocity = recognizer.velocity(in: attachmentView)
            guard PadConversationSwipePolicy.isHorizontal(x: velocity.x, y: velocity.y) else { return false }
            if recognizer === leftEdge { return velocity.x > 0 && onBack != nil }
            if recognizer === rightEdge { return velocity.x < 0 && onOpenDetail != nil }
            return velocity.x > 0 ? onBack != nil : onOpenDetail != nil
        }
        func gestureRecognizer(_ recognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
            guard let region, region.window != nil,
                  region.bounds.contains(touch.location(in: region)) else { return false }
            // Screen-edge intent takes priority over content controls. Ordinary
            // horizontal drags still belong to text selection and nested content.
            if recognizer === leftEdge || recognizer === rightEdge { return true }
            let point = touch.location(in: attachmentView)
            if let attachmentView,
               point.x <= 32 || point.x >= attachmentView.bounds.width - 32 { return false }
            var candidate = touch.view
            while let view = candidate, view !== attachmentView {
                if view is UIControl { return false }
                if let text = view as? UITextView,
                   text.isEditable || text.selectedRange.length > 0 {
                    return false
                }
                if let nested = view as? UIScrollView, nested.isScrollEnabled,
                   nested.contentSize.width > nested.bounds.width + 1 { return false }
                candidate = view.superview
            }
            return true
        }
        func gestureRecognizer(_ recognizer: UIGestureRecognizer,
                               shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool {
            // Only the timeline's vertical pan may run alongside page navigation.
            guard let scroll = other.view as? UIScrollView, !(scroll is UITextView),
                  other === scroll.panGestureRecognizer else { return false }
            return scroll.contentSize.width <= scroll.bounds.width + 1
        }
        @objc private func handlePan(_ recognizer: UIPanGestureRecognizer) {
            guard recognizer.state == .ended else { return }
            let value = recognizer.translation(in: attachmentView)
            let edge: PadConversationSwipePolicy.Edge? = recognizer === leftEdge ? .left
                : recognizer === rightEdge ? .right : nil
            if edge == nil, onBack == nil {
                if PadProjectReturnSwipePolicy.opensPreviousTask(horizontal: value.x, vertical: value.y) {
                    onOpenDetail?()
                }
                return
            }
            switch PadConversationSwipePolicy.destination(horizontal: value.x, vertical: value.y, edge: edge) {
            case .taskList: onBack?()
            case .detail: onOpenDetail?()
            case nil: break
            }
        }
    }
}

private struct CompactBackSwipe: ViewModifier {
    var enabled = true
    let onBack: () -> Void

    func body(content: Content) -> some View {
        content.modifier(CompactPageSwipe(onBack: onBack, onOpenDetail: nil,
                                         enabled: enabled, edgeOnly: true))
    }
}

/// Edge-only separation. The control row itself is transparent: each control
/// supplies its own glass surface, with no solid toolbar backing between them.
private struct ConversationChromeBackdrop: View {
    let isBottom: Bool
    private let depth: CGFloat = 18
    private var surface: Color { WorkbenchCanvasSurface.color }

    var body: some View {
        VStack(spacing: 0) {
            if isBottom { fade }
            Color.clear
            if !isBottom { fade }
        }
        .mask {
            HStack(spacing: 0) {
                LinearGradient(colors: [.clear, .black], startPoint: .leading, endPoint: .trailing)
                    .frame(width: 12)
                Rectangle()
                LinearGradient(colors: [.black, .clear], startPoint: .leading, endPoint: .trailing)
                    .frame(width: 12)
            }
        }
        .padding(isBottom ? .top : .bottom, -depth)
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }

    private var fade: some View {
        // Fade to zero on both sides so there is no seam at the transparent row.
        LinearGradient(colors: [.clear, surface.opacity(0.35), .clear],
                       startPoint: .top, endPoint: .bottom)
            .frame(height: depth)
    }
}

private struct PadCommandConfirmationView: View {
    @Environment(\.dismiss) private var dismiss
    @State private var submitting = false
    let connection: PadConnection
    let workspace: PadWorkspace
    let proposal: CommandConfirmation

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 16) {
                Text("后端要求确认此命令。执行后可能清除目标或会话上下文，请核对命令和会话。")
                Text(proposal.text).font(.body.monospaced()).textSelection(.enabled)
                LabeledContent("会话", value: workspace.sessionsByID[proposal.draftSessionID]?.title ?? proposal.draftSessionID)
                LabeledContent("Mac", value: proposal.address)
                Button("确认执行", role: .destructive) {
                    submitting = true
                    Task {
                        await workspace.command(connection, confirmation: proposal)
                        dismiss()
                    }
                }
                .buttonStyle(.corptiePrimary)
                .disabled(submitting || connection.busy)
                .accessibilityIdentifier("confirm-conversation-command")
            }
            .padding(24)
            .navigationTitle("确认命令")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }.buttonStyle(.corptieInline).disabled(submitting)
                }
            }
        }
        .presentationDetents([.medium, .large])
        .interactiveDismissDisabled(submitting)
    }
}

private struct PadProgressDecoration: ViewModifier {
    let row: PadProgressRow?
    let expanded: Bool

    func body(content: Content) -> some View {
        if let row {
            content
                .padding(.bottom, row.bottomInset(expanded: expanded))
                .overlay(alignment: .topLeading) {
                    if let guide = row.guide {
                        ProcessTimelineGuide(guide).padding(.leading, PadTimelineLayoutMetrics.processInset)
                    }
                }
        } else {
            content
        }
    }
}

private struct PadProcessCard: View {
    let commentarySize: CGFloat
    let layout: ConversationProcessLayout
    let steps: [ConversationExecutionStep]
    let phases: [ExecutionPhase]
    let failureDetail: String?
    let presentation: ConversationProcessPresentation
    @Environment(\.locale) private var locale
    private var languageCode: String { locale.identifier }
    let laneWidth: CGFloat
    let startedAt: Date?
    let canAdvance: Bool
    let listHeight: CGFloat
    let positions: ExecutionListPositions
    let inspect: (ExecutionSelection) -> Void
    let phaseState: ExecutionPhaseDisclosure?
    let changePhases: (ExecutionPhaseDisclosure) -> Void
    let expanded: Bool
    let toggle: () -> Void
    @State private var locallyPausedAt: Date?
    private var progressLabel: String? {
        guard let plan = steps.last(where: { $0.plan != nil })?.plan, plan.completionFraction != nil else { return nil }
        return plan.progressLabel(locale: locale)
    }

    var body: some View {
        let hasBody = layout.hasDetails(steps: steps, failureDetail: failureDetail)
        let clockStart = presentation.state == .running && layout != .tools ? startedAt : nil
        let single = layout == .tools && steps.count == 1 && steps[0].isToolCall
        let showBody = expanded && hasBody && !single
        let toggle = single ? { inspect(ExecutionSelection(step: steps[0])) } : self.toggle
        let indent = layout == .tools ? ProcessTimelineGuide.indent : 0
        ProcessCard(presentation: clockPresentation(start: clockStart), phases: phases, languageCode: languageCode,
                    layout: layout, steps: steps, compact: true,
                    failureDetail: failureDetail, liveElapsed: liveElapsed(start: clockStart), isActive: canAdvance,
                    expanded: showBody, progressLabel: progressLabel, toggle: hasBody ? toggle : nil) {
            ExecutionPhaseList(steps: steps, phases: phases, layout: layout,
                live: presentation.state == .running, phaseState: phaseState,
                languageCode: languageCode, failureDetail: failureDetail, changePhases: changePhases,
                listHeight: listHeight, positions: positions, inspect: inspect) { step in
                if step.isCommentary {
                    PadMessageText(text: step.detail ?? step.title, fromUser: false, commentarySize: commentarySize)
                } else {
                    PadExecutionStepCard(step: step)
                }
            }
        }
        .frame(width: max(1, PadTimelineLayoutMetrics.processWidth(lane: laneWidth) - indent), alignment: .leading)
        .fixedSize(horizontal: false, vertical: true)
        .padding(.leading, PadTimelineLayoutMetrics.processInset + indent)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityIdentifier("conversation-process")
        .onChange(of: canAdvance, initial: true) { previous, current in
            if previous && !current {
                locallyPausedAt = Date()
            } else if current {
                locallyPausedAt = nil
            }
        }
    }

    private func clockPresentation(start: Date?) -> ConversationProcessPresentation {
        guard !canAdvance, let start, let locallyPausedAt else { return presentation }
        let duration = ConversationProcessPresentation.durationText(startedAt: start, endingAt: locallyPausedAt, showSeconds: true)
        return ConversationProcessPresentation(state: presentation.state, count: presentation.count,
            duration: duration ?? presentation.duration, currentStepTitle: presentation.currentStepTitle,
            subagentCount: presentation.subagentCount)
    }

    private func liveElapsed(start: Date?) -> ((Date) -> String)? {
        guard canAdvance, let start else { return nil }
        let language = languageCode
        let initialDuration = presentation.duration
        return { date in
            let duration = ConversationProcessPresentation.durationText(startedAt: start, endingAt: date, showSeconds: true)
            return ConversationProcessPresentation.elapsedLabel(duration ?? initialDuration ?? "0s", languageCode: language)
        }
    }
}

private struct PadExecutionStepCard: View {
    let step: ConversationExecutionStep
    let presentation: ExecutionStepDetailPresentation
    let structuredPresentation: ExecutionStructuredStepPresentation?

    init(step: ConversationExecutionStep) {
        self.step = step
        self.presentation = ExecutionStepDetailPresentation(step: step)
        self.structuredPresentation = step.tool != nil || step.changeSet != nil
            ? ExecutionStructuredStepPresentation(step: step) : nil
    }

    var body: some View {
        ExecutionStepCard(step: step, isCommentary: step.isCommentary, structuredPresentation: structuredPresentation,
                          hasOverflow: structuredPresentation?.hasOverflow ?? presentation.hasOverflow) {
            PadMessageText(text: "", fromUser: false, steps: [presentation.displayedStep])
        }
    }
}

private struct TimelineDragOnlyScrollbar: UIViewRepresentable {
    let scrollView: UIScrollView?
    let jumpRevision: UInt64
    let onInteraction: (Bool) -> Void

    func makeUIView(context: Context) -> IndicatorView { IndicatorView() }
    func updateUIView(_ view: IndicatorView, context: Context) {
        view.configure(scrollView: scrollView, jumpRevision: jumpRevision, onInteraction: onInteraction)
    }
    static func dismantleUIView(_ view: IndicatorView, coordinator: ()) { view.detach() }

    final class IndicatorView: UIView, UIGestureRecognizerDelegate {
        private weak var scrollView: UIScrollView?
        private var observations: [NSKeyValueObservation] = []
        private let thumb = UIView()
        private var onInteraction: ((Bool) -> Void)?
        private var jumpRevision: UInt64 = 0
        private var dragGeometry: PadTimelineScrollbarGeometry?
        private var dragStartOffset: CGFloat = 0
        private lazy var pan = UIPanGestureRecognizer(target: self, action: #selector(drag(_:)))

        init() {
            super.init(frame: .zero)
            thumb.backgroundColor = .secondaryLabel
            thumb.alpha = 0.55
            thumb.layer.cornerRadius = 2
            thumb.isUserInteractionEnabled = false
            addSubview(thumb)
            pan.delegate = self
            addGestureRecognizer(pan)
            isAccessibilityElement = true
            accessibilityLabel = PadL10n("消息滚动条")
            accessibilityTraits = .adjustable
        }
        required init?(coder: NSCoder) { fatalError() }

        func configure(scrollView: UIScrollView?, jumpRevision: UInt64, onInteraction: @escaping (Bool) -> Void) {
            self.onInteraction = onInteraction
            if self.jumpRevision != jumpRevision {
                // Explicit latest jumps cancel an active thumb drag too.
                // Do not let its cancellation publish stale bottom proximity
                // over the explicit jump's new follow intent.
                dragGeometry = nil
                pan.isEnabled = false
                pan.isEnabled = true
                self.jumpRevision = jumpRevision
            }
            if self.scrollView !== scrollView {
                detach()
                self.scrollView = scrollView
                if let scrollView {
                    observations = [
                        scrollView.observe(\.contentOffset, options: [.new]) { [weak self] _, _ in
                            MainActor.assumeIsolated { self?.updateThumb() }
                        },
                        scrollView.observe(\.contentSize, options: [.new]) { [weak self] _, _ in
                            MainActor.assumeIsolated { self?.updateThumb() }
                        },
                        scrollView.observe(\.bounds, options: [.new]) { [weak self] _, _ in
                            MainActor.assumeIsolated { self?.updateThumb() }
                        }
                    ]
                }
            }
            updateThumb()
        }

        func detach() {
            if dragGeometry != nil { dragGeometry = nil; onInteraction?(false) }
            observations.removeAll()
            scrollView = nil
        }

        private var geometry: PadTimelineScrollbarGeometry {
            let inset = scrollView?.adjustedContentInset ?? .zero
            return PadTimelineScrollbarGeometry(contentHeight: scrollView?.contentSize.height ?? 0,
                viewportHeight: scrollView?.bounds.height ?? 0, topInset: inset.top,
                bottomInset: inset.bottom, trackHeight: max(0, bounds.height - 8),
                offset: scrollView?.contentOffset.y ?? 0)
        }

        override func layoutSubviews() { super.layoutSubviews(); updateThumb() }

        private func updateThumb() {
            let metrics = geometry
            thumb.isHidden = !metrics.isScrollable
            accessibilityElementsHidden = !metrics.isScrollable
            let frame = CGRect(x: max(0, bounds.width - 7), y: 4 + metrics.thumbY,
                               width: 4, height: metrics.thumbHeight)
            if thumb.frame != frame { thumb.frame = frame }
        }

        override func point(inside point: CGPoint, with event: UIEvent?) -> Bool {
            // Empty track is transparent to input; a tap on the thumb also
            // does nothing until UIPanGestureRecognizer recognizes movement.
            !thumb.isHidden && bounds.contains(point)
                && thumb.frame.insetBy(dx: -20, dy: 0).contains(point)
        }

        override func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
            let velocity = pan.velocity(in: self)
            // A horizontal edge swipe belongs to page navigation, even if it
            // starts on the thumb. This control owns vertical drags only.
            return abs(velocity.y) > abs(velocity.x)
        }

        @objc private func drag(_ gesture: UIPanGestureRecognizer) {
            guard let scrollView else { return }
            switch gesture.state {
            case .began:
                dragGeometry = geometry
                dragStartOffset = scrollView.contentOffset.y
                scrollView.setContentOffset(scrollView.contentOffset, animated: false)
                onInteraction?(true)
                applyDrag(gesture)
            case .changed: applyDrag(gesture)
            case .ended, .cancelled, .failed:
                guard dragGeometry != nil else { return }
                dragGeometry = nil
                onInteraction?(false)
            default: break
            }
        }

        private func applyDrag(_ gesture: UIPanGestureRecognizer) {
            guard let dragGeometry else { return }
            let requested = dragGeometry.offset(start: dragStartOffset, translation: gesture.translation(in: self).y)
            let current = geometry
            move(to: min(current.maximumOffset, max(current.minimumOffset, requested)))
        }

        override func accessibilityIncrement() { accessibilityMove(1) }
        override func accessibilityDecrement() { accessibilityMove(-1) }
        private func accessibilityMove(_ direction: CGFloat) {
            guard let scrollView, geometry.isScrollable else { return }
            onInteraction?(true)
            let metrics = geometry
            move(to: min(metrics.maximumOffset, max(metrics.minimumOffset,
                scrollView.contentOffset.y + direction * scrollView.bounds.height * 0.8)))
            onInteraction?(false)
        }
        private func move(to offset: CGFloat) {
            if let scrollView {
                scrollView.setContentOffset(CGPoint(x: scrollView.contentOffset.x, y: offset), animated: false)
            }
        }
    }
}

struct PadAttachmentPreview: Identifiable {
    let sessionID: String
    let image: ClientMessageImage
    var id: String { sessionID + "\u{0}" + image.managedPath }
}

private struct PadApprovalCard: View {
    let message: ClientMessage
    let connection: PadConnection
    let sessionID: String
    let onSubmitted: () async -> Void

    var body: some View {
        ConversationInlineApproval(title: message.title ?? "",
            text: ConversationMessageDisplayText.resolve(text: message.text, presentationText: message.presentationText,
                title: message.title, type: message.type), status: message.status, options: message.options ?? []) { optionID in
                let api = ClientSessionAPI(transport: try await connection.transport())
                _ = try await api.respondToApproval(sessionId: sessionID, itemId: message.id, optionId: optionID)
                await onSubmitted()
            }
            .id(message.id)
            .frame(maxWidth: 560, alignment: .leading)
            .padding(14)
            .conversationInputCardSurface()
            .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct PadCollaborationCard: View {
    @Environment(\.colorScheme) private var colorScheme
    let message: ClientMessage
    let connection: PadConnection
    let sessionID: String
    let canRespond: Bool
    let onSubmitted: () async -> Void
    @State private var isExpanded = false
    @State private var submitting = false
    @State private var resolvedStatus: String?
    @State private var errorText: String?

    private var presentation: ClientCollaborationPresentation? { message.collaborationPresentation }
    private var status: String { submitting ? "submitting" : (resolvedStatus ?? presentation?.status ?? "queued") }
    private var isPending: Bool {
        presentation?.isPendingConfirmation == true && status.lowercased() == "pending"
    }
    private var title: String {
        if isPending { return "创建会话并发送" }
        return "跨会话协作 · \(kindLabel)"
    }
    private var kindLabel: String {
        switch presentation?.messageKind.lowercased() {
        case "question": return "请求"
        default: return "协作消息"
        }
    }
    private var statusLabel: String {
        switch status.lowercased() {
        case "sent", "delivered": return "已发送"
        case "confirmed": return "已发送"
        case "submitting": return "正在提交…"
        case "completed", "complete": return "已处理"
        case "running", "processing": return "处理中"
        case "failed": return presentation?.isConfirmation == true ? "未发送" : "处理失败"
        case "rejected", "cancelled", "canceled": return "已取消"
        default: return presentation?.isConfirmation == true ? "等待确认" : "等待处理"
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 7) {
                Group {
                    if presentation?.isChannelAuthorization == true {
                        Image(systemName: "bubble.left.and.bubble.right.fill")
                    } else {
                        CollaborationHandshakeIcon().frame(width: 18, height: 18)
                    }
                }
                    .foregroundStyle(.orange)
                    .accessibilityHidden(true)
                Text(title).font(.headline)
                Spacer(minLength: 8)
                Text(statusLabel).font(.caption.weight(.semibold)).foregroundStyle(.secondary)
            }
            if let source = presentation?.sourceSession, let target = presentation?.targetSession {
                Text("\(source) → \(target)")
                    .font(.caption).foregroundStyle(.secondary).lineLimit(2)
                    .accessibilityLabel("来源 Session：\(source)，目标 Session：\(target)")
            }
            if isPending {
                Text("确认后将创建新任务和会话，并发送这条消息。")
                    .font(.caption).foregroundStyle(.secondary)
            }
            if let body = presentation?.body, !body.isEmpty {
                PadMessageText(text: body, fromUser: false, isTextSelectionEnabled: .constant(true))
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            if hasDetails {
                DisclosureGroup(isExpanded: $isExpanded) {
                    VStack(alignment: .leading, spacing: 6) {
                        detail("来源项目", presentation?.sourceProject)
                        detail("目标项目", presentation?.targetProject)
                        detail("来源会话", presentation?.sourceWorkerSessionID)
                        detail("目标会话", presentation?.targetWorkerSessionID)
                        detail("Channel", presentation?.channelID)
                    }
                    .padding(.top, 6)
                } label: {
                    Text("路由详情").font(.caption.weight(.semibold))
                }
            }
            if isPending {
                if canRespond {
                    HStack(spacing: 10) {
                        Button("确认发送") {
                            Task { await respond(approve: true) }
                        }
                        .buttonStyle(.corptiePrimary)
                        .disabled(submitting)
                        .accessibilityIdentifier("collaboration-confirm")
                        Button("取消", role: .cancel) { Task { await respond(approve: false) } }
                            .buttonStyle(.corptieAction)
                            .disabled(submitting)
                            .accessibilityIdentifier("collaboration-reject")
                    }
                    .frame(minHeight: 44)
                } else {
                    Text("当前连接不支持处理此协作确认。")
                        .font(.caption).foregroundStyle(.secondary)
                }
            }
            if let errorText { Text(errorText).font(.caption).foregroundStyle(.red) }
        }
        .padding(14)
        .frame(maxWidth: 560, alignment: .leading)
        .modifier(ConversationContentSurface(cornerRadius: 14,
            tint: presentation?.isConfirmation == true ? .orange : MessageTextCardPalette.background(for: .collaboration, dark: colorScheme == .dark),
            tintOpacity: presentation?.isConfirmation == true ? 0.105 : ConversationContentSurfacePolicy.tintOpacity, isMessage: true))
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier(presentation?.isConfirmation == true
            ? "conversation-collaboration-confirmation" : "conversation-collaboration-message")
    }

    private var hasDetails: Bool {
        [presentation?.sourceProject, presentation?.targetProject, presentation?.sourceWorkerSessionID,
         presentation?.targetWorkerSessionID, presentation?.channelID].contains { $0 != nil }
    }

    @ViewBuilder private func detail(_ label: String, _ value: String?) -> some View {
        if let value, !value.isEmpty {
            LabeledContent(label, value: value).font(.caption).textSelection(.enabled)
        }
    }

    private func respond(approve: Bool) async {
        guard !submitting, isPending else { return }
        submitting = true
        errorText = nil
        defer { submitting = false }
        do {
            let api = ClientSessionAPI(transport: try await connection.transport())
            let response = try await api.respondToCollaborationConfirmation(
                sessionId: sessionID, itemId: message.id, approve: approve)
            resolvedStatus = response.status
            await onSubmitted()
        } catch {
            errorText = PadConnection.explain(error)
        }
    }
}

private struct PadSpecialEventCard: View {
    let message: ClientMessage
    var receiptExpanded: Binding<Bool>? = nil
    @Environment(\.locale) private var locale
    private var words: ConversationEventText { .init(languageCode: locale.identifier) }

    private var isSystemEvent: Bool { message.presentationKind == .systemEvent }
    private var isChildTaskResult: Bool { isSystemEvent && message.systemEventKind == "child_task_result" }
    private var title: String {
        if message.presentationKind == .automationEvent { return message.automationName ?? words.automationTitle }
        if isSystemEvent { return words.systemKind(message.systemEventKind) }
        return message.title ?? words.systemTitle
    }
    private var bodyText: String {
        ConversationMessageDisplayText.resolve(text: message.text,
            presentationText: message.presentationText, title: message.title, type: message.type)
    }

    var body: some View {
        if message.presentationKind == .automationEvent, let receipt = message.automationReceipt {
            ConversationAutomationReceiptCard(title: title, receipt: receipt, languageCode: locale.identifier,
                conditionInterval: message.automationConditionCheckIntervalSeconds,
                processInterval: message.automationProcessPollIntervalSeconds, messageExpanded: receiptExpanded)
                .frame(maxWidth: ConversationAutomationReceiptCard.maximumWidth, alignment: .leading)
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityIdentifier("conversation-special-event")
        } else {
            eventCard
        }
    }

    private var eventCard: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 7) {
                Image(systemName: isChildTaskResult ? "tray.and.arrow.down" : isSystemEvent ? "exclamationmark.triangle" : "clock.arrow.circlepath")
                    .foregroundStyle(isSystemEvent && !isChildTaskResult ? .orange : .secondary)
                    .accessibilityHidden(true)
                Text(title).font(.headline)
            }
            if let eventType = message.automationEventType {
                Text(message.automationRunId == nil ? words.eventLabel(eventType) : words.runStatus(message.automationRunStatus))
                    .font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                    .frame(height: 18)
                if message.automationRunError != nil {
                    Text(words.text("本次运行失败，请查看执行记录。", "This run failed. Check its execution history."))
                        .font(.caption).foregroundStyle(.red)
                }
                if let date = eventDate(message.automationEventOccurredAt ?? message.createdAt) {
                    LabeledContent(message.automationRunId == nil ? words.timeLabel(eventType)
                        : words.text("触发时间", "Triggered at"), value: date).font(.caption)
                }
                if let plan = words.executionPlan(trigger: message.automationTriggerType ?? message.automationScheduleType,
                    runAt: message.automationRunAt, nextRunAt: message.automationNextRunAt,
                    interval: message.automationIntervalSeconds, conditionInterval: message.automationConditionCheckIntervalSeconds,
                    processInterval: message.automationProcessPollIntervalSeconds, formatDate: eventDate) {
                    LabeledContent(words.text("执行计划", "Execution plan"), value: plan).font(.caption)
                }
                if let expires = eventDate(message.automationExpiresAt) {
                    LabeledContent(words.text("过期时间", "Expires at"), value: expires).font(.caption)
                }
            }
            if !isSystemEvent && (message.automationRunId == nil || message.messageOrigin == "scheduled_task") && !bodyText.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    if message.presentationKind == .automationEvent {
                        Text(words.text("触发消息", "Trigger message")).font(.caption.weight(.semibold))
                    }
                    Text(bodyText).font(.caption).textSelection(.enabled)
                }
            }
            if let reason = message.systemEventReason {
                LabeledContent(words.reasonLabel, value: words.reason(reason)).font(.caption).textSelection(.enabled)
            }
            if isChildTaskResult {
                Text(bodyText).font(.callout).textSelection(.enabled)
            } else if isSystemEvent {
                Text(words.systemNotice).font(.caption).foregroundStyle(.secondary)
            }
        }
        .padding(14)
        .frame(maxWidth: 560, alignment: .leading)
        .modifier(ConversationContentSurface(cornerRadius: 14, tint: .secondary, tintOpacity: 0.045, isMessage: true, role: .interaction))
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier(isSystemEvent ? "conversation-system-event" : "conversation-special-event")
    }

    private func eventDate(_ value: String?) -> String? {
        guard let value, let date = ConversationTimestampText.date(from: value) else { return nil }
        return date.formatted(Date.FormatStyle(date: .numeric, time: .shortened).locale(locale))
    }
}

private struct PadUserInputCard: View {
    let message: ClientMessage
    let connection: PadConnection
    let sessionID: String
    let onSubmitted: () async -> Void
    var body: some View {
        Group {
            if let request = message.userInput, request.schemaVersion == 1 {
                ConversationInlineUserInput(request: request, status: message.status,
                    respond: { answers, action in
                        let api = ClientSessionAPI(transport: try await connection.transport())
                        let response = try await api.respondToUserInput(
                            sessionId: sessionID, itemId: message.id, answers: answers, action: action)
                        guard ["submitted", "cancelled"].contains(response.status) else {
                            throw NSError(domain: "CorptieUserInput", code: 1,
                                userInfo: [NSLocalizedDescriptionKey: "提交尚未确认，请等待同步。"])
                        }
                    }, afterSubmit: onSubmitted)
                    .id(message.id)
            } else {
                VStack(alignment: .leading, spacing: 8) {
                Text(ConversationMessageDisplayText.resolve(text: message.text,
                    presentationText: message.presentationText, title: message.title, type: message.type))
                    .font(.subheadline)
                Text("当前客户端无法处理这种问题，请更新客户端。")
                    .font(.caption).foregroundStyle(.secondary)
                }
            }
        }
        .frame(maxWidth: 560, alignment: .leading)
        .padding(14)
        .conversationInputCardSurface()
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}



private struct PadExecutionPlanTimelineCard: View {
    let plan: ConversationExecutionPlan
    let laneWidth: CGFloat
    let canEdit: Bool
    let openAssignment: (ConversationExecutionPlan.Assignment) -> Void
    var submit: ((ExecutionChecklistCommand) async throws -> Void)? = nil

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let submit, plan.isExecutionChecklist {
                TaskExecutionChecklist(plan: plan, width: laneWidth > 0 ? min(532, laneWidth - 28) : 532,
                    canEdit: canEdit && plan.continuation != nil, openAssignment: openAssignment, submit: submit)
            } else if plan.steps.count > 12 {
                ScrollView {
                    ExecutionPlanChecklist(plan: plan)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .frame(maxHeight: 300)
            } else {
                ExecutionPlanChecklist(plan: plan)
            }
        }
        .padding(14)
        .frame(maxWidth: laneWidth > 0 ? min(560, laneWidth) : 560, alignment: .leading)
        .modifier(ConversationContentSurface(cornerRadius: 14, tint: .secondary, tintOpacity: 0.06))
    }
}

struct MobileMessageBubble: View {
    let message: ClientMessage
    let openHandlerSession: (String) -> Void
    var timelineEntryID: String? = nil
    var progressNoteSize: CGFloat? = nil
    private var progressNote: Bool { progressNoteSize != nil }
    @State private var decisionTarget: ConflictProcessingTarget?
    var replyQuestion: String? = nil
    var locateReply: (() -> Void)? = nil
    var groupedMessages: [ClientMessage] = []
    var deliveryState: String? = nil
    var resend: (() -> Void)? = nil
    let canFork: Bool
    @State private var forkSelection: SessionForkSelection?
    let laneWidth: CGFloat
    let connection: PadConnection
    let sessionID: String
    let resourceSessionID: String
    let images: PadMessageImageStore
    let openAttachment: (ClientMessageImage) -> Void
    let canSendSuggestedReply: Bool
    let sendSuggestedReply: (String) -> Void
    var delete: (() -> Void)? = nil
    var cancelQueued: (() -> Void)? = nil
    @State private var selectedResource: ConversationLocalResource?
    @State private var selectedGallery: MobileImageGalleryPreview?
    @State private var linkFailed = false
    @Environment(\.padMessageRendering) private var rendering
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var messageBody = PadMessageBody()
    @Environment(\.padTailReader) private var tailReader
    @State private var selectingProse = false

    private struct RenderKey: Equatable {
        let request: ConversationMessageRenderer.Request
        let lane: CGFloat
        let geometry: [MessageImageGeometry?]
        let fullLane, suggestions, handlers, voice: Bool
        let streamingRow: String?
    }

    private var localResources: [ConversationLocalResource] {
        ConversationLocalResourceCache.shared.resources(messageID: message.id, text: rawDisplayText)
    }

    private func openMessageLink(_ url: URL) {
        if let focus = ClientResourceFocus(artifactLink: url) {
            connection.openResource(focus)
        } else if let resource = ConversationLocalResource(url: url) {
            selectedResource = resource
        } else if ["https", "http"].contains(url.scheme?.lowercased() ?? "") {
            UIApplication.shared.open(url) { success in if !success { linkFailed = true } }
        } else { linkFailed = true }
    }

    private var fromUser: Bool { message.presentationKind == .userMessage }
    private let messageSkin = ConversationSkin.defaultSessionSkin
    private var rawDisplayText: String {
        if message.interaction != nil && message.text.isEmpty { return "" }
        return ConversationMessageDisplayText.resolve(text: message.text,
            presentationText: message.presentationText, title: message.title, type: message.type,
            hasImages: !message.images.isEmpty)
    }
    private var imageReferences: [ConversationMessageImageReference] {
        ConversationMessageImageReferenceCache.shared.references(messageID: message.id, text: rawDisplayText)
    }
    private var displayText: String {
        return MessageImageGalleryLayout.bodyText(ConversationMessageImageReference.removing(imageReferences, from: rawDisplayText),
            hasImages: !message.images.isEmpty)
    }
    private var attachments: [ClientMessageImage] {
        groupedMessages.isEmpty ? message.images : groupedMessages.flatMap(\.images)
    }
    private var galleryResources: [ConversationMessageImageReference] {
        var seen = Set<String>()
        return imageReferences.filter { seen.insert($0.id).inserted }
    }
    private var suggestedReplies: [ClientApprovalOption] {
        guard message.type == "agentMessage", message.status != "selected" else { return [] }
        return message.options ?? []
    }
    private var messageStatus: UserMessageStatusPresentation? {
        guard fromUser else { return nil }
        if resend != nil {
            return UserMessageStatusPresentation(authoritativeStatus: nil, legacyStatus: nil, localDeliveryState: deliveryState)
        }
        return UserMessageStatusPresentation(
            authoritativeStatus: message.userMessageStatus,
            legacyStatus: message.status,
            localDeliveryState: deliveryState,
            queuePosition: message.queuePosition,
            processingError: message.processingError, executionBlock: message.executionBlock
        )
    }
    private var usesFullLane: Bool {
        !fromUser && message.messageOrigin != "scheduled_task" && messageSkin.surface(for: .assistant) == .plain
    }

    private func resolvedCardWidth(_ content: ConversationMessageRenderer.Content?,
                                   geometry: [MessageImageGeometry?]) -> CGFloat {
        if progressNote {
            return PadTimelineLayoutMetrics.noteWidth(lane: laneWidth) + MessageBubbleWidthPolicy.horizontalPadding
        }
        let bodyWidth = message.interaction == nil && content?.fullWidth == false ? content?.naturalWidth ?? 0 : MessageBubbleWidthPolicy.fullWidthBody
        let minimum: CGFloat = fromUser && message.messageHandlers?.isEmpty == false ? 260
            : message.audio != nil ? ConversationVoicePlayback.minimumWidth : 0
        let availableLane = laneWidth > 0 ? laneWidth : MessageBubbleWidthPolicy.maximumWidth
        if usesFullLane { return PadMessageLayout.fullLaneCardWidth(availableLane) }
        if !geometry.isEmpty {
            return MessageImageGalleryLayout.cardWidth(
                bodyWidth: max(minimum, bodyWidth),
                geometries: geometry, laneWidth: availableLane)
        }
        return MessageBubbleWidthPolicy.cardWidth(
            bodyWidth: max(minimum, bodyWidth),
            hasAttachments: !suggestedReplies.isEmpty,
            laneWidth: availableLane)
    }

    var body: some View {
        let timestamp = ConversationTimestampText.messageLabel(createdAt: message.createdAt)
        let audio = fromUser && message.withdrawn != true ? message.audio : nil
        let displayText = self.displayText
        let request = ConversationMessageRenderer.Request(sessionID: resourceSessionID, messageID: message.id,
            text: displayText, style: fromUser ? .user : .agent,
            typography: progressNoteSize.map { .commentary(bodySize: $0) } ?? PadPhoneTypography.message(fromUser ? .user : .assistant,
                isPhone: UIDevice.current.userInterfaceIdiom == .phone, size: dynamicTypeSize))
        let ready = messageBody.visible(for: request, worker: rendering.worker)
        let blocks = ready?.fragments ?? []
        let resourceLinks = localResources.filter { !$0.isImage }.prefix(8)
        let stream = timelineEntryID != nil && !selectingProse && message.type == "agentMessage"
            && message.presentationRole == "final_answer" && message.withdrawn != true
            && message.messageOrigin != "scheduled_task" && message.replyAssociation == nil && resourceLinks.isEmpty
            && PadMessageBody.isStreaming(turnStatus: message.turnStatus, status: message.status)
        let key = RenderKey(request: request, lane: laneWidth, geometry: imageGeometries, fullLane: usesFullLane,
                            suggestions: !suggestedReplies.isEmpty, handlers: message.messageHandlers?.isEmpty == false,
                            voice: message.audio != nil, streamingRow: stream ? timelineEntryID : nil)
        let cardWidth = resolvedCardWidth(ready?.content, geometry: key.geometry)
        let copyText = ConversationMessageDisplayText.copyText(
            type: message.type, authoritativeText: message.text,
            presentationText: message.presentationText, displayedText: displayText)
        VStack(spacing: 0) {
            HStack(alignment: .bottom, spacing: 0) {
            if fromUser { Spacer(minLength: 0) }
            VStack(alignment: fromUser ? .trailing : .leading, spacing: 5) {
                ConversationOrdinaryMessageCard(id: message.id, fromUser: fromUser,
                    commentary: ConversationPresentationKind.isCommentary(type: message.type, presentationRole: message.presentationRole),
                    width: cardWidth, status: messageStatus, resend: resend,
                    surface: !fromUser && message.messageOrigin == "scheduled_task" ? .interaction : nil,
                    topInset: progressNote ? 0 : MessageCardMetrics.contentInset,
                    bottomInset: progressNote ? 0 : MessageCardMetrics.contentInset,
                    menu: MessageTextCardMenuConfiguration(
                        timestampTitle: timestamp.isEmpty ? nil : "时间：\(timestamp)",
                        copyTitle: "复制消息", selectTextTitle: "选择文本",
                        canCopy: !copyText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                        delete: fromUser ? delete : nil, cancelQueued: fromUser ? cancelQueued : nil,
                        cancelTitle: message.receiptWaitOperationId == nil ? "取消排队" : "结束等待",
                        fork: canFork && ClientSessionForkAPI.isForkPoint(type: message.type,
                            role: message.presentationRole, turnStatus: message.turnStatus) ? {
                                forkSelection = SessionForkSelection(sessionID: sessionID, itemID: message.id)
                            } : nil),
                    source: message.messageOrigin == "scheduled_task" ? ConversationEventText(languageCode: Bundle.main.preferredLocalizations.first ?? "en").messageSource(name: message.automationName) : nil,
                    copy: { UIPasteboard.general.string = copyText }) {
                    if message.presentationKind == .agentMessage, let reply = message.replyAssociation {
                        ConversationMessageReplySummary(reply: reply, question: replyQuestion, locate: locateReply)
                    }
                } images: {
                    if fromUser, attachments.isEmpty, message.id.hasPrefix("client:"),
                       let device = connection.deviceID {
                        ForEach(Array(pendingPreviews(device: device).enumerated()), id: \.offset) { _, preview in
                            Image(uiImage: preview).resizable().scaledToFit().frame(maxHeight: 180)
                        }
                    }
                    if !key.geometry.isEmpty {
                        let width = cardWidth - MessageBubbleWidthPolicy.horizontalPadding
                        attachmentStrip(layout: ready?.gallery(matching: key.geometry, width: width)
                            ?? MessageImageGalleryLayout.layout(geometries: key.geometry, width: width))
                    }
                } prose: { isTextSelectionEnabled in
                    if let audio {
                        let scope = connection.automationNotificationScope
                        ConversationVoiceAttachments(sessionID: sessionID, clips: audio) { index, clip in
                            guard connection.automationNotificationScope == scope else { throw CancellationError() }
                            let api = ClientSessionAPI(transport: try await connection.transport())
                            let data = try await api.voice(sessionId: resourceSessionID, itemId: message.id, index: index, attachment: clip)
                            guard connection.automationNotificationScope == scope else { throw CancellationError() }
                            return data
                        }
                        .id([resourceSessionID, message.id, connection.serverID, connection.deviceID ?? ""])
                    }
                    if ready == nil && !displayText.isEmpty {
                        // A first visit can miss the cache. Let the system wrap
                        // the placeholder at the real width instead of squeezing
                        // a whole reply into one line during a fling.
                        Text(verbatim: displayText)
                            .font(.system(size: request.typography.bodySize(for: request.style)))
                            .lineSpacing(request.typography.lineSpacing)
                            .fixedSize(horizontal: false, vertical: true)
                            .redacted(reason: .placeholder)
                            .accessibilityHidden(true)
                    }
                    ForEach(blocks) { fragment in
                        let boundary = fragment.boundary
                        switch fragment.block.content {
                        case .markdown(let text):
                            // Whitespace-only fragments around a table/image
                            // must not create a zero-height child plus a
                            // VStack gap at the edge of the painted card.
                            if text.contains(where: { !$0.isWhitespace }) {
                                PadMessageText(text: text, fromUser: fromUser,
                                    isTextSelectionEnabled: isTextSelectionEnabled, openLink: openMessageLink,
                                    boundary: boundary, animatedMessageID: fromUser ? nil : message.id,
                                    completedProse: blocks.count == 1 && usesFullLane &&
                                        message.type == "agentMessage" && message.presentationRole == "final_answer" &&
                                        (message.turnStatus == "complete" || message.turnStatus == "completed") &&
                                        message.audio == nil && message.replyAssociation == nil && message.interaction == nil &&
                                        message.messageHandlers?.isEmpty != false && message.options?.isEmpty != false &&
                                        resourceLinks.isEmpty && attachments.isEmpty && imageReferences.isEmpty,
                                    prepared: fragment, preparedWidth: ready?.width)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                            }
                        case .chart(let spec, _):
                            ConversationChartView(spec: spec, plot: fragment.plot)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        case .table(let table):
                            if let layout = fragment.table {
                                ConversationMarkdownTableView(table: table, layout: layout,
                                    viewportWidth: max(20, cardWidth - MessageBubbleWidthPolicy.horizontalPadding),
                                    allowsSelection: isTextSelectionEnabled.wrappedValue,
                                    openLink: openMessageLink,
                                    selectText: { isTextSelectionEnabled.wrappedValue = true })
                            }
                        case .invalidChart(let original, let reason):
                            VStack(alignment: .leading, spacing: 4) {
                                Text(reason).font(.caption2).foregroundStyle(.secondary)
                                PadMessageText(text: original, fromUser: false,
                                    isTextSelectionEnabled: isTextSelectionEnabled, boundary: boundary,
                                    prepared: fragment, preparedWidth: ready?.width)
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                        }
                    }
                    .onChange(of: isTextSelectionEnabled.wrappedValue) { _, selecting in
                        guard let timelineEntryID else { return }
                        selectingProse = selecting
                        if selecting, rendering.motion?.heldTail == timelineEntryID {
                            rendering.motion?.setHeldTail(nil)
                        }
                    }
                    if let card = message.interaction {
                        ConversationInteractionCard(messageID: message.id, definition: card,
                            resized: { [rendering] in rendering.willUpdate() }) {
                            let scope = connection.automationNotificationScope
                            let client = await connection.sessionSyncClient()
                            guard scope == connection.automationNotificationScope else { throw CancellationError() }
                            return InteractionEndpoint(client:client,sessionID:sessionID,scope:scope)
                        }
                        .frame(width:max(20,cardWidth - MessageBubbleWidthPolicy.horizontalPadding))
                        .id(sessionID + message.id + card.definitionKey)
                    }
                } handlers: {
                    if let handlers = message.messageHandlers, !handlers.isEmpty {
                        MessageHandlerControl(handlers: handlers) { handler in
                            guard let id = handler.sessionId else { return }
                            if let job = handler.decisionJobId {
                                decisionTarget = .init(sessionID: id, messageID: handler.decisionMessageId,
                                    title: handler.title, reason: handler.reason ?? "", jobID: job)
                            } else { openHandlerSession(id) }
                        }
                        .sheet(item: $decisionTarget) { PadConflictProcessingPanel(target: $0, connection: connection) }
                    }
                } resources: {
                    ForEach(resourceLinks) { resource in
                        Button { selectedResource = resource } label: {
                            HStack {
                                Label(resource.fileName, systemImage: resource.isImage ? "photo" : "doc")
                                .font(.caption).lineLimit(1)
                                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                            }
                        }
                        .buttonStyle(.corptieInline).foregroundStyle(.tint)
                        .onAppear {
                            if resource.isImage {
                                images.ensure(sessionID: resourceSessionID, managedPath: resource.path,
                                    connection: connection, itemID: message.id)
                            }
                        }
                    }
                } actions: {
                    if !suggestedReplies.isEmpty {
                        ConversationMessageActions(suggestedReplies, label: \.label,
                            identifier: { "message-suggested-reply-" + $0.id }) { option in
                                sendSuggestedReply(option.label)
                            }
                            .frame(minHeight: 44)
                            .disabled(!canSendSuggestedReply)
                    }
                }
                    .environment(\.conversationSkin, messageSkin)
            }
            if !fromUser { Spacer(minLength: 0) }
            }
        }
        .padding(.leading, progressNote
            ? PadTimelineLayoutMetrics.processInset + ProcessTimelineGuide.indent - MessageCardMetrics.contentInset : 0)
        .frame(minWidth: progressNote ? 0 : nil, maxWidth: .infinity, alignment: progressNote ? .leading : .center)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("conversation-message")
        .task(id: key) {
            if let ready, ready.content.request == request,
               ready.gallery(matching: key.geometry, width: cardWidth - MessageBubbleWidthPolicy.horizontalPadding) != nil {
                return
            }
            // visible(for:) has already checked the prefix and typography.
            // Only an existing, strictly growing plain reply can wait here.
            let holding: String?
            if let id = key.streamingRow, let ready, blocks.count == 1, blocks.first?.text != nil,
               ready.width == cardWidth - MessageBubbleWidthPolicy.horizontalPadding,
               request.text.utf8.count > ready.content.request.text.utf8.count,
               key.geometry.isEmpty, !key.suggestions, !key.handlers, !key.voice {
                holding = id
                if let motion = rendering.motion, motion.heldTail == id {
                    await motion.waitUntilIdle(holding: id)
                    guard !Task.isCancelled else { return }
                }
            } else {
                holding = nil
            }
            let reader = tailReader
            reader?.preparingTail += 1
            defer { reader?.finishedPreparingTail() }
            guard let content = try? await rendering.worker.prepare(request), !Task.isCancelled else { return }
            let width = resolvedCardWidth(content, geometry: key.geometry) - MessageBubbleWidthPolicy.horizontalPadding
            guard let result = try? await rendering.worker.layout(content, width: width, images: key.geometry),
                  !Task.isCancelled else { return }
            await messageBody.publish(result, in: rendering, holding: holding)
        }
        .sheet(item: $forkSelection) { selection in
            ConversationForkSheet(selection: selection, localize: PadL10n, load: {
                let api = ClientSessionForkAPI(transport: try await connection.transport(), route: .pairedDevice)
                return try await api.preview($0)
            }) { source, requestID, binding, title in
                let scope = connection.operationScope
                do {
                    let api = ClientSessionForkAPI(transport: try await connection.transport(), route: .pairedDevice)
                    let created = try await api.create(source, requestID: requestID, sourceBindingID: binding,
                        title: title, returning: ClientSessionForkAPI.Created.self)
                    connection.operationNotifications.complete(.init(category: .environment, outcome: .succeeded,
                        name: "Session fork", summary: title, sessionID: created.sessionID), expectedScope: scope)
                } catch {
                    connection.operationNotifications.complete(.init(category: .environment,
                        outcome: OperationNotificationOutcome.errorOutcome(error), name: "Session fork", summary: error.localizedDescription), expectedScope: scope)
                }
            }
        }
        .fullScreenCover(item: $selectedResource) { resource in
            PadMessageResourceViewer(connection: connection, sessionID: resourceSessionID,
                itemID: message.id, resource: resource)
        }
        .fullScreenCover(item: $selectedGallery) { preview in
            MobileImageGalleryViewer(connection: connection, sessionID: resourceSessionID, itemID: message.id, preview: preview, images: images)
        }
        .alert("无法打开链接", isPresented: $linkFailed) {
            Button("好", role: .cancel) { }
        } message: { Text("链接格式不受支持，或当前没有可打开它的应用。") }
    }

    private func resourceThumbnail(_ resource: ConversationMessageImageReference) -> MessageImageThumbnail.State {
        let local = ConversationLocalResource(url: resource.url)
        return switch images.entry(sessionID: resourceSessionID, managedPath: local?.path ?? resource.url.absoluteString,
                           itemID: message.id) {
        case .loaded(let image): .loaded(Image(uiImage: image))
        case .missing: .missing
        case .loading, nil: .loading
        }
    }

    private func attachmentStrip(layout: MessageImageGalleryLayout.Layout) -> some View {
        let count = attachments.count + galleryResources.count
        let frames = layout.frames
        return ZStack(alignment: .topLeading) {
            ForEach(Array(frames.enumerated()), id: \.offset) { index, frame in
                if index < attachments.count {
                    let attachment = attachments[index]
                    Button {
                        showGallery(index: index)
                    } label: {
                        MessageImageThumbnail(state: thumbnailState(attachment), index: index,
                            size: frame.size, fits: true, extraCount: index == 3 ? max(0, count - 4) : 0)
                    }.buttonStyle(.corptieContainer)
                        .offset(x: frame.minX, y: frame.minY)
                        .accessibilityIdentifier("message-attachment-\(index)")
                        .onAppear { images.ensure(sessionID: resourceSessionID, managedPath: attachment.managedPath, connection: connection, pin: attachment.pin, localPreview: localPreview(attachment)) }
                } else {
                    let resource = galleryResources[index - attachments.count]
                    let local = ConversationLocalResource(url: resource.url)
                    let path = local?.path ?? resource.url.absoluteString
                    Button {
                        showGallery(index: index)
                    } label: {
                        MessageImageThumbnail(state: resourceThumbnail(resource), index: index,
                            size: frame.size, fits: true, extraCount: index == 3 ? max(0, count - 4) : 0)
                    }.buttonStyle(.corptieContainer).offset(x: frame.minX, y: frame.minY)
                        .onAppear { images.ensure(sessionID: resourceSessionID, managedPath: path, connection: connection, itemID: message.id) }
                }
            }
        }
        .frame(width: frames.map(\.maxX).max() ?? 0, height: frames.map(\.maxY).max() ?? 0, alignment: .topLeading)
    }

    private var imageGeometries: [MessageImageGeometry?] {
        attachments.map { images.geometry(sessionID: resourceSessionID, managedPath: $0.managedPath, pin: $0.pin) ?? $0.geometry }
            + galleryResources.map { resource in
                let local = ConversationLocalResource(url: resource.url)
                return images.geometry(sessionID: resourceSessionID, managedPath: local?.path ?? resource.url.absoluteString,
                    itemID: message.id)
            }
    }

    private func outgoingPreview(device: String, messageID: String, index: Int) -> UIImage? {
        PadOutgoingPreviews.get(PadOutgoingPreviews.key(server: connection.serverID, device: device,
            session: sessionID, message: messageID, index: index))
    }

    private func pendingPreviews(device: String) -> [UIImage] {
        var previews: [UIImage] = []
        while let next = outgoingPreview(device: device, messageID: message.id, index: previews.count) {
            previews.append(next)
        }
        return previews
    }

    private func localPreview(_ attachment: ClientMessageImage) -> UIImage? {
        let sources = groupedMessages.isEmpty ? [message] : groupedMessages
        guard let device = connection.deviceID else { return nil }
        for source in sources where source.type == "userMessage" {
            if let index = source.images.firstIndex(of: attachment) {
                return PadOutgoingPreviews.get(PadOutgoingPreviews.key(server: connection.serverID,
                    device: device, session: sessionID, message: source.id, index: index))
            }
        }
        return nil
    }

    private func thumbnailState(_ attachment: ClientMessageImage) -> MessageImageThumbnail.State {
        if let local = localPreview(attachment) { return .loaded(Image(uiImage: local)) }
        return switch images.entry(sessionID: resourceSessionID, managedPath: attachment.managedPath, pin: attachment.pin) {
        case .loaded(let image): .loaded(Image(uiImage: image))
        case .missing: .missing
        case .loading, nil: .loading
        }
    }

    private func showGallery(index: Int) {
        selectedGallery = .init(items: attachments.map { .managed($0) } + galleryResources.map { .reference($0) }, selected: index)
    }
}

private struct MobileImageGalleryPreview: Identifiable {
    enum Item: Sendable {
        case managed(ClientMessageImage)
        case reference(ConversationMessageImageReference)
        var name: String {
            switch self {
            case .managed(let image): URL(fileURLWithPath: image.fileName ?? image.managedPath).lastPathComponent
            case .reference(let reference): reference.url.lastPathComponent
            }
        }
    }
    let id = UUID()
    let items: [Item]
    let selected: Int
}

/// A stable gallery owner survives rotation; originals and saves share the
/// connection-scoped memory pipeline, with no preview files on disk.
private struct MobileImageGalleryViewer: View {
    let connection: PadConnection
    @Environment(\.dismiss) private var dismiss
    @State private var gallery: PadImageGallerySession
    @State private var pull = GalleryPull()
    @State private var controlsVisible = true
    let images: PadMessageImageStore

    init(connection: PadConnection, sessionID: String, itemID: String, preview: MobileImageGalleryPreview, images: PadMessageImageStore) {
        self.connection = connection
        self.images = images
        let resources = preview.items.map { item -> ClientMessageImageResource in
            switch item {
            case .managed(let image):
                let pin = image.pin
                return .init(sessionID: sessionID, sourceItemID: pin == nil ? "" : itemID,
                             source: .managed(path: image.managedPath), pin: pin)
            case .reference(let ref):
                return PadMessageImageStore.resource(sessionID: sessionID,
                    path: ConversationLocalResource(url: ref.url)?.path ?? ref.url.absoluteString, itemID: itemID)
            }
        }
        _gallery = State(initialValue: PadImageGallerySession(resources: resources, selected: preview.selected,
            preview: { images.preview(for: resources[$0]) }))
    }

    var body: some View {
        let show = controlsVisible && !pull.active
        VStack(spacing: 0) {
            HStack {
                Spacer()
                Button("完成") { dismiss() }.buttonStyle(.corptieInline)
                    .frame(minWidth: 44, minHeight: 44)
            }
            .overlay {
                if gallery.resources.count > 1 {
                    Text("\(gallery.selection + 1) / \(gallery.resources.count)")
                        .font(.headline.monospacedDigit())
                }
            }
            .padding(.horizontal)
            .opacity(show ? 1 : 0).allowsHitTesting(show).accessibilityHidden(!show)

            PadImagePager(gallery: gallery, pull: pull, toggleControls: { controlsVisible.toggle() },
                          dismiss: { dismiss() })
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .accessibilityIdentifier("attachment-gallery-pages")

            VStack(spacing: 6) {
                if let failure = gallery.failure {
                    Text(failure).font(.caption).foregroundStyle(.secondary)
                }
                if gallery.loading { GalleryDownloadStatus(gallery: gallery) }
                HStack {
                    if gallery.resources.count > 1 {
                        Button { gallery.move(by: -1) } label: {
                            Image(systemName: "chevron.left").frame(width: 44, height: 44)
                        }
                        .disabled(gallery.selection == 0)
                        .accessibilityLabel("上一张")
                        Spacer()
                    }
                    Button(gallery.canSave ? PadL10n("原图已加载") : (gallery.failure == nil ? PadL10n("加载原图") : PadL10n("重试原图"))) {
                        gallery.requestOriginal(connection: connection)
                    }
                    .frame(minHeight: 44)
                    .disabled(gallery.loading || gallery.canSave)
                    .accessibilityIdentifier("load-original-image")
                    Spacer()
                    Button { Task { await gallery.save() } } label: {
                        Image(systemName: "square.and.arrow.down").frame(width: 44, height: 44)
                    }
                    .disabled(!gallery.canSave || gallery.saving)
                    .accessibilityLabel("保存原图到相册")
                    if gallery.resources.count > 1 {
                        Spacer()
                        Button { gallery.move(by: 1) } label: {
                            Image(systemName: "chevron.right").frame(width: 44, height: 44)
                        }
                        .disabled(gallery.selection == gallery.resources.count - 1)
                        .accessibilityLabel("下一张")
                    }
                }
                .buttonStyle(.corptieInline)
                .frame(maxWidth: gallery.resources.count > 1 ? 440 : 200)
            }
            .padding(.horizontal)
            .opacity(show ? 1 : 0).allowsHitTesting(show).accessibilityHidden(!show)
        }
        .background { GalleryBackdrop(pull: pull) }
        .presentationBackground(.clear)
        .onChange(of: gallery.selection, initial: true) {
            gallery.preparePreviews(in: images, connection: connection)
        }
        .accessibilityAction(.escape) { dismiss() }
        .onDisappear { gallery.cancel() }
        .onChange(of: connection.messageImageOwnerID) { _, _ in gallery.cancel(); dismiss() }
        .alert("保存图片", isPresented: Binding(get: { gallery.saveMessage != nil }, set: { if !$0 { gallery.saveMessage = nil } })) {
            Button("好") { gallery.saveMessage = nil }
        } message: { Text(gallery.saveMessage ?? "") }
        .accessibilityIdentifier("attachment-gallery-viewer")
    }
}

private struct GalleryDownloadStatus: View {
    let gallery: PadImageGallerySession
    var body: some View {
        if let fraction = gallery.progress?.fraction {
            ProgressView(value: fraction)
            Text(fraction, format: .percent.precision(.fractionLength(0))).monospacedDigit()
        } else {
            ProgressView(gallery.decoding ? PadL10n("正在打开原图…") : PadL10n("正在加载原图…"))
        }
    }
}

private struct GalleryBackdrop: View {
    let pull: GalleryPull
    var body: some View {
        Color(uiColor: .systemBackground).ignoresSafeArea().opacity(1 - 0.86 * pull.progress)
    }
}

/// Single attachments use the same on-demand viewer as the message strip.
struct PadAttachmentViewer: View {
    let connection: PadConnection
    let preview: PadAttachmentPreview
    let images: PadMessageImageStore
    var body: some View {
        MobileImageGalleryViewer(connection: connection, sessionID: preview.sessionID, itemID: "",
            preview: .init(items: [.managed(preview.image)], selected: 0), images: images)
            .accessibilityIdentifier("attachment-viewer")
    }
}

#Preview { PairingView(connection: PadConnection()) }
