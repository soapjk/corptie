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
        phoneScope: UIDevice.current.userInterfaceIdiom == .phone ? PadPhoneDeviceScope() : nil)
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
    private var otherPairedHostIDs: [String] {
        connection.workspaceDevices.compactMap {
            if case .paired(let id, _) = $0.route { return id }
            return nil
        }
    }
    var body: some Scene {
        WindowGroup {
            Group {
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
                    } else if ProcessInfo.processInfo.environment["CORPTIE_ACCOUNT_UI_TEST"] == "1" {
                        AccountLayoutFixture()
                    } else {
                        Color.clear
                    }
                    #else
                    Color.clear
                    #endif
                } else if connection.connected {
                    PadAppShell(connection: connection)
                } else if !otherPairedHostIDs.isEmpty {
                    PadOfflineProjects(primary: connection, hostIDs: otherPairedHostIDs)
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
        }
    }
}

#if DEBUG && targetEnvironment(simulator)
import CorptieClientSecurity

// Exercise the real account and management pages without a paired device or a live account.
private struct AccountLayoutFixture: View {
    @State private var workspace = PadWorkspace()
    @State private var connection: PadConnection?

    var body: some View {
        NavigationStack {
            if let connection {
                PadPhoneAccountPage(connection: connection, workspace: workspace)
            } else {
                ProgressView().task {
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
                    let value = PadConnection(transportOverride: transport, relayFactory: { _ in throw URLError(.timedOut) },
                        credentials: local, cloudAuthDependencies: .init(load: { _ in credential }, save: { _, _ in },
                        refresh: { tokens, _ in tokens }, deviceClient: client), phoneScope: PadPhoneDeviceScope())
                    value.address = "192.0.2.1"
                    value.serverID = local.serverId
                    value.connected = true
                    workspace.realtimeConnected = true
                    await value.restoreCloudConnection()
                    connection = value
                }
            }
        }
    }
}

private final class AccountFixtureProtocol: URLProtocol, @unchecked Sendable {
    static let localID = UUID()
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
            body = #"{"sub":"fixture","name":"林知夏","email":"zhixia.lin@example.test","email_verified":true,"created_at":"2026-10-04T12:00:00Z"}"#
        } else if request.httpMethod == "POST" {
            body = "{\"device\":\(phone)}"
        } else {
            let macs = (1...999).map { record(UUID(), $0 < 3 ? "Mac mini" : "Studio \($0)") }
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

private struct PadOfflineProjects: View {
    @State private var workspace = PadWorkspace()
    @State private var showDevices = false
    let primary: PadConnection
    let hostIDs: [String]
    @State private var pairing = false
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        NavigationStack {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 12) {
                    if primary.restoringConnection {
                        ProgressView("正在恢复上次连接…")
                    } else {
                        Button("连接设备") { pairing = true }.buttonStyle(.corptieActionRow)
                    }
                    ForEach(hostIDs.filter { primary.includesDevice($0) }, id: \.self) { id in
                        if let address = PadPairedHosts.shared.addresses[id] {
                            PadPairedHostProjects(hostID: id, address: address, query: "", sort: .standard,
                                grouped: true, active: scenePhase == .active, gateway: primary, relayHost: nil)
                                .id([id, address])
                        }
                    }
                }.padding()
            }
            .navigationTitle("项目")
            .safeAreaInset(edge: .bottom, alignment: .trailing) {
                if primary.phoneScope != nil {
                    PadPhoneDeviceButton(connection: primary, workspace: workspace) { showDevices = true }
                        .padding(.horizontal)
                }
            }
            .navigationDestination(isPresented: $showDevices) {
                PadDeviceSettingsView(connection: primary, workspace: workspace) { showDevices = false }
                    .navigationTitle("设备管理")
                    .navigationBarTitleDisplayMode(.inline)
            }
            .sheet(isPresented: $pairing) { PairingView(connection: primary) }
        }
    }
}

struct PairingView: View {
    @Bindable var connection: PadConnection
    @ObservedObject private var profile = AccountProfileStore.shared
    var addingLANHost = false
    var cloudOnly = false
    @Environment(\.dismiss) private var dismiss
    @State private var scanner: Scanner?
    @State private var scannedPayload: String?
    @State private var initialScanFinished = false
    @State private var manualExpanded = false
    @State private var showLogin = false
    @State private var offeredLogin = false
    @State private var cloudRevocation: CloudDevice?
    @Environment(\.scenePhase) private var scenePhase
    private enum Scanner: String, Identifiable { case camera; var id: String { rawValue } }

    var body: some View {
        if addingLANHost && !initialScanFinished {
            // The device page already presented a sheet. Swap its contents instead
            // of stacking a camera sheet on top of a second choice of method.
            PairingScannerView { payload in
                initialScanFinished = true
                consumeScan(payload)
            } onManual: {
                manualExpanded = true
                initialScanFinished = true
            }
        } else {
            pairingForm
        }
    }

    private var pairingForm: some View {
        NavigationStack {
            Form {
                Section {
                    HStack(spacing: 16) {
                        CorptieBrandLogo()
                            .frame(width: 64, height: 64)
                            .accessibilityHidden(true)
                        VStack(alignment: .leading, spacing: 4) {
                            Text("Corptie").font(.title2.weight(.semibold))
                            Text("连接你的主机，随时与 Agent 协作。")
                                .font(.footnote).foregroundStyle(.secondary)
                        }
                    }
                    .padding(.vertical, 8)
                }
                if !addingLANHost {
                    Section("Corptie Cloud") {
                        if connection.cloudSignedIn && !profile.requiresProfileLogin {
                            let macs = connection.availableCloudMacs
                            if connection.accountDirectory == .registrationRequiresLogin {
                                Text("本机登记冲突，请重新登录。").foregroundStyle(.secondary)
                                Button("重新登录") { showLogin = true }
                                    .corptieFormRow().disabled(connection.cloudSignInPreparing || connection.busy)
                            } else if connection.cloudAccountNeedsRecovery {
                                Text(connection.cloudAccountStatus).foregroundStyle(.secondary)
                            } else if connection.accountDirectory == .unavailable {
                                Text("设备列表暂未刷新，请重试。").foregroundStyle(.secondary)
                            } else if let message = connection.targetNotice {
                                Text(message).foregroundStyle(.secondary)
                            }
                            if macs.isEmpty && connection.canSelectCloudMac {
                                ContentUnavailableView {
                                    Label("没有可连接的 Mac", systemImage: "desktopcomputer.trianglebadge.exclamationmark")
                                } description: {
                                    Text("请在 Mac 上登录同一账号并开启远程连接。")
                                }
                            } else {
                                CloudDeviceRows(macs) { mac, duplicate in
                                    CloudDeviceRow(device: mac, isCurrentDevice: false,
                                        hasDuplicateName: duplicate, busy: connection.busy,
                                        connect: connection.canSelectCloudMac ? { Task { await connection.connectCloud(to: mac) } } : nil,
                                        remove: { cloudRevocation = mac })
                                }
                            }
                            if connection.cloudAccountNeedsRecovery {
                                if connection.cloudAccountState != .restoring {
                                    Button("重试验证") { Task { await connection.retryCloudRestore() } }
                                        .corptieFormRow().disabled(connection.busy)
                                }
                            } else {
                                Button("刷新设备列表", systemImage: "arrow.clockwise") {
                                    Task { await connection.refreshCloudDevices() }
                                }.corptieFormRow().disabled(connection.busy)
                            }
                            let mobileDevices = connection.cloudDevices.filter { $0.kind == .mobile && $0.revokedAt == nil }
                            if !mobileDevices.isEmpty {
                                CloudDeviceRows(mobileDevices, current: connection.cloudCurrentDeviceID) { device, duplicate in
                                    CloudDeviceRow(device: device,
                                        isCurrentDevice: device.id == connection.cloudCurrentDeviceID,
                                        hasDuplicateName: duplicate,
                                        busy: connection.busy, remove: { cloudRevocation = device })
                                }
                            }
                            Button("退出 Cloud 账号", role: .destructive) {
                                Task { await connection.signOutCloud() }
                            }
                            .corptieFormRow()
                        } else if connection.cloudAccountState == .storageUnavailable {
                            Text(connection.cloudAccountStatus)
                            Button("重试读取账号凭据", systemImage: "arrow.clockwise") {
                                Task { await connection.retryCloudRestore() }
                            }
                            .corptieFormRow()
                        } else {
                            if profile.requiresProfileLogin {
                                Text("登录已失效，请重新登录")
                            } else if connection.cloudAccountState == .reauthenticationRequired {
                                Text(connection.cloudAccountStatus)
                            }
                            Button("登录 Corptie Cloud", systemImage: "person.crop.circle") { showLogin = true }
                                .corptieFormRow().fontWeight(.semibold)
                                .disabled(connection.cloudSignInPreparing)
                            Text("登录后可在外网连接同账号下的 Mac。账号凭据保存在系统钥匙串，通信内容端到端加密。")
                                .font(.footnote).foregroundStyle(.secondary)
                        }
                        if connection.busy { ProgressView("正在处理 Cloud 登录或连接…") }
                        if connection.cloudSignInPreparing { ProgressView("正在检查登录服务…") }
                        if !connection.cloudNotice.isEmpty {
                            Text(connection.cloudNotice)
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                                .accessibilityIdentifier("cloud-status")
                        }
                    }
                }
                if !cloudOnly {
                    if connection.automaticallyRecovering {
                        Button("停止自动连接") { connection.disconnect() }.corptieFormRow()
                    } else if connection.manuallyDisconnected {
                        Text("已手动断开").foregroundStyle(.secondary)
                    }
                    Section {
                        Button("扫码配对主机", systemImage: "qrcode.viewfinder") { scanner = .camera }
                            .corptieFormRow()
                            .disabled(connection.claim != nil)
                        Text("扫描目标主机提供的配对二维码，再在该主机上批准。")
                            .font(.footnote).foregroundStyle(.secondary)
                        if connection.claim == nil, !connection.pairingID.isEmpty, !connection.secret.isEmpty {
                            Button("重试申请配对") { Task { await connection.requestPairing() } }
                                .corptieFormRow()
                                .accessibilityIdentifier("pairing-retry-request")
                        }
                        if connection.busy { ProgressView("正在连接主机…") }
                        if !connection.notice.isEmpty {
                            Text(connection.notice)
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                                .accessibilityIdentifier("pairing-status")
                        }
                    }
                    if !addingLANHost, !PadPairedHosts.shared.addresses.isEmpty {
                        Section("已配对主机") {
                            ForEach(PadPairedHosts.shared.addresses.keys.sorted(), id: \.self) { id in
                                if let address = PadPairedHosts.shared.addresses[id] {
                                    let connect: () -> Void = {
                                        connection.address = address
                                        connection.serverID = id
                                        Task { await connection.reconnect() }
                                    }
                                    let offline = connection.serverID == id && connection.lanRouteUnreachable
                                    ConnectedDeviceRow(address, status: offline ? "已离线" : "已配对",
                                                       badge: DeviceBadge(id: PadWorkspaceDevice.key(id), icon: PadPairedHosts.shared.icon(for: id) ?? .computer),
                                                       route: .lan,
                                                       state: offline ? .offline : nil, connect: connect) {
                                        Button("连接", action: connect)
                                    }
                                }
                            }
                        }.disabled(connection.claim != nil || connection.busy)
                    }
                    if connection.lanConnecting || !connection.lanConnectionNotice.isEmpty {
                        Section {
                            if connection.lanConnecting { ProgressView("正在恢复局域网连接…") }
                            if !connection.lanConnectionNotice.isEmpty {
                                Text(connection.lanConnectionNotice).font(.footnote)
                                    .foregroundStyle(.secondary)
                                    .accessibilityIdentifier("lan-connection-status")
                            }
                        }
                    }
                    DisclosureGroup("手动连接（高级）", isExpanded: $manualExpanded) {
                        TextField("HTTPS 地址（含端口）", text: $connection.address)
                            .keyboardType(.URL)
                            .disabled(connection.claim != nil)
                        TextField("Server ID（来自目标主机）", text: $connection.serverID)
                            .disabled(connection.claim != nil)
                        TextField("Pairing ID", text: $connection.pairingID)
                            .disabled(connection.claim != nil)
                        SecureField("配对密钥", text: $connection.secret)
                            .disabled(connection.claim != nil)
                        if connection.claim != nil {
                            Button("重试完成配对") { Task { await connection.finishPairing() } }
                                .corptieFormRow()
                            Button("重新填写配对信息") { connection.claim = nil }.corptieFormRow()
                        } else {
                            Button("请求配对") { Task { await connection.requestPairing() } }
                                .corptieFormRow()
                                .disabled(connection.pairingID.isEmpty || connection.secret.isEmpty)
                        }
                    }
                    if connection.claim != nil {
                        Section {
                            Text("等待主机批准，批准后将自动连接。")
                            Button("重试连接") { Task { await connection.finishPairing() } }
                                .corptieFormRow()
                            Button("取消配对") { connection.claim = nil }.corptieFormRow()
                        }
                    }
                    Section {
                        Text("扫码会验证主机证书。请允许 Corptie 访问局域网。")
                            .font(.footnote).foregroundStyle(.secondary)
                    }
                }
            }
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .disabled(connection.busy)
            .navigationTitle(addingLANHost ? PadL10n("添加局域网主机") : (cloudOnly ? PadL10n("登录 Corptie Cloud") : PadL10n("连接 Corptie")))
            .toolbar {
                if addingLANHost || cloudOnly { ToolbarItem(placement: .cancellationAction) { Button("关闭") { dismiss() }.buttonStyle(.corptieInline) } }
            }
            .onChange(of: connection.connected) { _, connected in
                if addingLANHost, connected { dismiss() }
            }
            .task(id: connection.claim?.pairingId) { await connection.waitForApproval() }
            .task(id: "\(scenePhase)-\(connection.cloudAccountNeedsRecovery)") {
                if !addingLANHost, scenePhase == .active { await connection.runCloudAccountRecovery() }
            }
            .onAppear {
                guard !offeredLogin, !addingLANHost else { return }
                offeredLogin = true
                if connection.cloudAccountState == .signedOut && connection.claim == nil &&
                    (cloudOnly || (connection.address.isEmpty && PadPairedHosts.shared.addresses.isEmpty)) {
                    showLogin = true
                }
            }
            .fullScreenCover(isPresented: $showLogin) {
                MobileCloudLogin(connection: connection)
            }
            .sheet(item: $scanner, onDismiss: {
                guard let payload = scannedPayload else { return }
                scannedPayload = nil
                consumeScan(payload)
            }) { _ in
                PairingScannerView { payload in
                    scannedPayload = payload
                    scanner = nil
                } onManual: {
                    manualExpanded = true
                    scanner = nil
                }
            }
            .alert("移除 Cloud 设备？", isPresented: Binding(
                get: { cloudRevocation != nil }, set: { if !$0 { cloudRevocation = nil } }
            ), presenting: cloudRevocation) { device in
                Button("取消", role: .cancel) { cloudRevocation = nil }
                Button("移除设备", role: .destructive) {
                    cloudRevocation = nil
                    Task { await connection.revokeCloudDevice(device) }
                }
            } message: { device in
                CloudDeviceRemovalMessage(device: device,
                    disconnectsCurrentMac: device.id == connection.connectedCloudMacID)
            }
        }
    }

    private func consumeScan(_ payload: String) {
        do {
            try connection.applyPairingCode(payload)
            Task { await connection.requestPairing() }
        } catch DevicePairingCode.CodeError.expired {
            connection.notice = "配对二维码已过期，请在目标主机上重新生成。"
        } catch {
            connection.notice = "不是有效的 Corptie 配对二维码，请扫描目标主机的配对二维码。"
        }
    }
}

private enum CompactWorkspacePage: Hashable {
    case account
    case conversation(String)
    case detail(String)
}

struct WorkspaceView: View {
    @State private var detailPresentation = ConversationDetailPresentationRepository()
    let connection: PadConnection
    @Bindable var workspace: PadWorkspace
    let compactOpenSessionRequest: Int
    var phoneBar: ((CGFloat) -> PadPhoneBottomBar)? = nil
    let onOpenWorktrees: () -> Void
    let openAutomation: (String, ClientControlItem?) -> Void
    private func onOpenAutomation(_ id: String) { openAutomation(id, nil) }
    private func openScheduledTask(_ item: ClientControlItem) { openAutomation(item.id, item) }
    var navigationGesturesEnabled = true
    var focusedProject: ClientProject?
    @State private var expandedProjectIDs = PadProjectExpansionStore().load()
    @State private var isChatExpanded = PadProjectExpansionStore().loadChat()
    @State private var creatingConversation = false
    @State private var creationProjectID: String?
    @State private var taskCreationRoute: PadTaskCreationRoute?
    @State private var taskCreationStates: [String: PadTaskCreationState] = [:]
    @State private var compactPath: [CompactWorkspacePage] = []
    @State private var projectAvatars = PadProjectAvatarStore()
    @State private var messageImages = PadMessageImageStore()
    @State private var entityRoute: PadEntityRoute?
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let commands = connection.projectCommands()
        GeometryReader { geometry in
            // Preserve the conversation's minimum usable width. Narrower windows
            // present the same pages one at a time instead of squeezing cards.
            if creatingConversation {
                PadConversationCreationPage(primary: connection, primaryWorkspace: workspace, primaryCommands: commands,
                    primaryAvatars: projectAvatars, projectID: $creationProjectID, close: { creatingConversation = false },
                    open: { id in
                        creatingConversation = false
                        openCompactSession(id)
                    })
                    .environment(\.compactCreationControls, geometry.size.width < ComposerToolbarDensity.collapseBelow)
                    .safeAreaInset(edge: .bottom, spacing: 0) { phoneBar?(geometry.safeAreaInsets.bottom) }
            } else if connection.phoneScope == nil, PadWorkspaceLayoutPolicy.showsPersistentOutlineSelection(
                isRegularWidth: horizontalSizeClass == .regular,
                width: geometry.size.width
            ) {
                HStack(spacing: 0) {
                    projectColumn(
                        commands,
                        showsPersistentSelection: true,
                        onOpenSession: { workspace.selection = $0 }
                    )
                        .frame(width: PadWorkspaceLayoutPolicy.outlineWidth)
                        .background(PadNavigationColors.sidebar)
                    Divider()
                    conversationColumn
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                    if let id = workspace.selection {
                        Divider()
                        PadConversationInspector(workspace: workspace, connection: connection, sessionID: id,
                            onOpenAutomation: onOpenAutomation, entityCommands: commands, detailPresentation: detailPresentation)
                            .id(id)
                            .frame(width: PadWorkspaceLayoutPolicy.detailsWidth)
                    }
                }
                .background(Color(uiColor: .systemBackground))
            } else {
                compactWorkspace(commands, bottomSafeArea: geometry.safeAreaInsets.bottom)
            }
        }
        .environment(commands)
        .toolbar(removing: .sidebarToggle)
        // Same trigger set as macOS `markOpenedSessionRead`: open, scene active, new agent output.
        .onChange(of: readAcknowledgementKey, initial: true) {
            workspace.acknowledgeOpenedSession(connection, isActive: scenePhase == .active)
        }
        .overlay(alignment: .topTrailing) { TaskSessionCleanupNotices(cleanup: workspace.cleanup) }
        .onChange(of: scenePhase) { _, phase in
            if phase == .background { workspace.cleanup.cancelUnsent() }
        }
        .onChange(of: connection.connected) { _, online in
            if !online { workspace.cleanup.cancelUnsent() }
        }
        .onChange(of: connection.automationNotificationScope) { _, _ in
            workspace.cleanup.cancelUnsent()
            workspace.cleanupScope = nil
        }
        .sheet(item: $workspace.cleanupScope) { scope in
            TaskSessionCleanupSheet(scope: scope, cleanup: workspace.cleanup,
                open: { try await workspace.cleanupClient(connection) },
                protected: { try workspace.protectedCleanupTasks($0, connection: connection) }) { selected in
                    workspace.beginCleanup(projectId: scope.projectId, items: selected, connection: connection)
                }
        }
        .sheet(item: $taskCreationRoute) { route in
            PadTaskCreationSheet(route: route, connection: connection, workspace: workspace, state: route.state)
        }
        .sheet(item: $entityRoute) { route in
            switch route {
            case .createChat:
                PadCreateChatSheet(connection: connection, commands: commands)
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
            case .deleteTask(let task):
                PadDeleteTaskSheet(connection: connection, commands: commands, task: task) {
                    if let selected = workspace.selection,
                       workspace.sessionsByID[selected]?.taskId == task.id {
                        workspace.selection = nil
                    }
                }
            case .deleteProject(let project):
                PadDeleteProjectSheet(connection: connection, commands: commands, project: project) {
                    expandedProjectIDs.remove(project.id)
                    if let selected = workspace.selection,
                       workspace.sessionsByID[selected]?.projectId == project.id {
                        workspace.selection = nil
                    }
                }
            }
        }
        .onAppear {
            if let focusedProject { expandedProjectIDs.insert(focusedProject.id) }
        }
        .onChange(of: expandedProjectIDs) { _, projectIDs in
            if focusedProject == nil { PadProjectExpansionStore().save(projectIDs) }
        }
        .onChange(of: isChatExpanded) { _, expanded in
            if focusedProject == nil { PadProjectExpansionStore().saveChat(expanded) }
        }
        .task(id: "\(commands.pending?.requestID ?? ""):active=\(scenePhase == .active)") {
            guard scenePhase == .active, let request = commands.pending?.requestID,
                  !workspace.creations.contains(where: { $0.ownsChatRequest(request) }) else { return }
            do { try await Task.sleep(for: .seconds(3)) } catch { return }
            guard !Task.isCancelled, commands.pending != nil else { return }
            await commands.reconcile(connection)
        }
        .onChange(of: workspace.pushedReceiptRevision) {
            if let receipt = workspace.pushedReceipt { commands.acceptPushed(receipt) }
        }
        .onChange(of: workspace.creations.first?.id) { _, _ in
            guard let item = workspace.creations.first, item.connection === connection, item.phase == .creating else { return }
            if let project = item.task?.projectID {
                expandedProjectIDs.insert(project)
            } else {
                isChatExpanded = true
            }
        }
        .onChange(of: commands.outcome) { _, outcome in
            if let outcome, commands.matches(connection) { workspace.acceptSuperMode(outcome, connection: connection) }
            guard !creatingConversation, outcome?.pending.backgroundCreation != true,
                  outcome?.pending.kind == "chat_create", outcome?.status == "completed",
                  let id = outcome?.result?.sessionId else { return }
            isChatExpanded = true
            Task {
                await workspace.inventory(connection)
                guard commands.matches(connection) else { return }
                if horizontalSizeClass == .regular { workspace.selection = id }
                else { openCompactSession(id) }
            }
        }
    }

    private func compactWorkspace(_ commands: PadEntityCommandState, bottomSafeArea: CGFloat) -> some View {
        NavigationStack(path: $compactPath) {
            projectColumn(commands, showsPersistentSelection: false, onOpenSession: openCompactSession)
                .safeAreaInset(edge: .bottom, spacing: 0) { phoneBar?(bottomSafeArea) }
                .toolbar(.hidden, for: .navigationBar)
                // The native horizontal pan cancels only its own touch sequence.
                // Vertical scrolling and the next tap are handled by the scroll view.
                .modifier(CompactPageSwipe(onBack: nil, onOpenDetail: {
                    guard compactPath.isEmpty,
                          let id = workspace.previousMobileTaskSession(connection) else { return }
                    openCompactSession(id)
                }, enabled: navigationGesturesEnabled && compactPath.isEmpty))
                .padWorkspaceNavigationBackground()
                .navigationDestination(for: CompactWorkspacePage.self) { page in
                    switch page {
                    case .account:
                        PadPhoneAccountPage(connection: connection, workspace: workspace)
                            .toolbar(.visible, for: .navigationBar)
                    case .conversation(let id):
                        ConversationView(connection: connection, workspace: workspace, sessionID: id,
                            messageImages: messageImages,
                            onBack: { if compactPath.last == .conversation(id) { compactPath.removeLast() } },
                            onOpenDetail: { if compactPath.last == .conversation(id) { compactPath.append(.detail(id)) } },
                            onOpenWorktrees: onOpenWorktrees,
                            openScheduledTask: openScheduledTask,
                            navigationGesturesEnabled: navigationGesturesEnabled && compactPath.last == .conversation(id))
                            .id(id)
                            .padWorkspaceNavigationBackground()
                            .navigationTransition(conversationTransition)
                    case .detail(let id):
                        PadConversationInspector(workspace: workspace, connection: connection, sessionID: id,
                            onOpenAutomation: onOpenAutomation, entityCommands: commands, detailPresentation: detailPresentation)
                            .safeAreaInset(edge: .top, spacing: 0) { compactDetailHeader }
                            .toolbar(.hidden, for: .navigationBar)
                            .modifier(CompactBackSwipe(enabled: navigationGesturesEnabled && compactPath.last == .detail(id)) {
                                if compactPath.last == .detail(id) { compactPath.removeLast() }
                            })
                            .padWorkspaceNavigationBackground()
                    }
                }
        }
        .accessibilityIdentifier("compact-workspace")
        .onChange(of: [connection.serverID, connection.deviceID ?? ""], initial: true) {
            if UIDevice.current.userInterfaceIdiom == .phone {
                workspace.restoreMobileTask(connection, defaults: .standard)
            }
        }
        .onChange(of: compactPath, initial: true) { _, path in
            if case .conversation(let id) = path.first {
                workspace.rememberOpenedMobileTask(connection, sessionID: id,
                    defaults: UIDevice.current.userInterfaceIdiom == .phone ? .standard : nil)
            }
        }
        .onChange(of: workspace.selection) { _, id in
            guard compactPath.first != .account else { return }
            guard let id else { compactPath = []; return }
            guard compactPath.last != .conversation(id), compactPath.last != .detail(id) else { return }
            showCompactConversation(id)
        }
        .onChange(of: compactOpenSessionRequest) {
            if let id = workspace.selection { showCompactConversation(id) }
        }
    }

    private func openCompactSession(_ id: String) {
        workspace.selection = id
        showCompactConversation(id)
    }

    // Telegram's chat slide follows UIKit's fluid push. Leave the two screens,
    // corner masks, parallax, dimming and swipe reversal on that single timeline.
    private var conversationTransition: AnyNavigationTransition {
        if UIDevice.current.userInterfaceIdiom == .phone && reduceMotion {
            return AnyNavigationTransition(.crossFade)
        }
        return AnyNavigationTransition(.automatic)
    }

    private func showCompactConversation(_ id: String) {
        let page = CompactWorkspacePage.conversation(id)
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

    private func projectColumn(_ commands: PadEntityCommandState,
                            showsPersistentSelection: Bool,
                            onOpenSession: @escaping (String) -> Void) -> some View {
        PadProjectOutline(connection: connection, workspace: workspace, projectAvatars: projectAvatars,
            entityCommands: commands, isActive: scenePhase == .active, expandedProjectIDs: $expandedProjectIDs,
            isChatExpanded: $isChatExpanded, showsPersistentSelection: showsPersistentSelection,
            onOpenSession: onOpenSession,
            openCreation: { showCreation($0) },
            createTask: { project in
                if UIDevice.current.userInterfaceIdiom == .phone,
                   workspace.sessions.contains(where: { $0.projectId == project.id }) {
                    openTaskCreation(project)
                } else {
                    showCreation(project.id)
                }
            }, createChild:{task in
                if let project=workspace.projects.first(where:{$0.id == task.projectId}) {openTaskCreation(project,parent:task)}
            }, onEntityRoute: { route in
                if case .createChat = route { showCreation(nil) } else { entityRoute = route }
            }, focusedProject: focusedProject,
            openAccount: { compactPath.append(.account) },
            otherDevices: focusedProject == nil && !connection.additionalHost
                ? connection.visibleWorkspaceDevices.filter { $0.route != .current } : [])
        .disabled(connection.busy)
        .safeAreaInset(edge: .top, spacing: 0) {
            if !commands.notice.isEmpty, !workspace.creations.contains(where: {
                $0.ownsChatRequest(commands.pending?.requestID ?? "")
            }) {
                HStack(spacing: 8) {
                    Text(commands.notice).font(.caption2).foregroundStyle(.secondary)
                    if commands.pending != nil {
                        Button("核对") { Task { await commands.reconcile(connection) } }
                            .font(.caption2.weight(.semibold))
                            .buttonStyle(.corptieInline)
                            .disabled(commands.checking)
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 4)
                .background(.ultraThinMaterial, in: Capsule())
                .padding(.horizontal, 16)
                .padding(.top, 6)
                .padding(.bottom, 4)
            }
        }
    }

    @ViewBuilder private var conversationColumn: some View {
        if let id = workspace.selection {
            ConversationView(connection: connection, workspace: workspace, sessionID: id,
                messageImages: messageImages,
                onBack: nil, onOpenDetail: nil, onOpenWorktrees: onOpenWorktrees,
                openScheduledTask: openScheduledTask)
                .id(id)
        } else {
            ContentUnavailableView("选择一个 会话", systemImage: "bubble.left.and.text.bubble.right",
                description: Text("消息与状态自动更新。"))
        }
    }

    private struct ReadAcknowledgementKey: Equatable {
        let sessionID: String?
        let lastAgentMessageSequence: Int
        let isActive: Bool
    }

    private var readAcknowledgementKey: ReadAcknowledgementKey {
        let session = workspace.selection.flatMap { workspace.sessionsByID[$0] }
        return ReadAcknowledgementKey(sessionID: workspace.selection,
            lastAgentMessageSequence: session?.lastAgentMessageSequence ?? 0, isActive: scenePhase == .active)
    }

    private func showCreation(_ projectID: String?) {
        creationProjectID = projectID
        workspace.selection = nil
        compactPath = []
        creatingConversation = true
    }

    private func openTaskCreation(_ project: ClientProject, parent: ClientTask? = nil) {
        let candidates = workspace.sessions.filter { $0.projectId == project.id }
        if let existing = taskCreationStates[project.id], existing.matches(connection),
           existing.pending != nil || candidates.contains(where: { $0.id == existing.sourceSessionID }) {
            if existing.pending == nil {existing.selectParent(parent)}
            taskCreationRoute = PadTaskCreationRoute(projectName: project.displayName, state: existing)
            return
        }
        taskCreationStates[project.id]?.flush()
        guard let source = candidates.first(where: { $0.id == workspace.selection })
            ?? candidates.first(where: { $0.sessionKind == "projectChat" }) ?? candidates.first else {
            connection.notice = "此项目尚无来源会话，暂时无法创建会话。请先在 Mac 上建立项目讨论。"
            return
        }
        let state = PadTaskCreationState(projectID: project.id, sourceSessionID: source.id, connection: connection)
        if state.pending == nil {state.selectParent(parent)}
        taskCreationStates[project.id] = state
        taskCreationRoute = PadTaskCreationRoute(projectName: project.displayName, state: state)
    }
}

struct ConversationView: View {
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.colorScheme) private var composerColorScheme
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let connection: PadConnection
    @Bindable var workspace: PadWorkspace
    let sessionID: String
    let messageImages: PadMessageImageStore
    let onBack: (() -> Void)?
    let onOpenDetail: (() -> Void)?
    let onOpenWorktrees: () -> Void
    var openScheduledTask: ((ClientControlItem) -> Void)?
    var navigationGesturesEnabled = true
    // User-authorized iPhone trial. Keep Release and native baseline tests unchanged.
    var standardTimeline = false
    private var usesStandardTimeline: Bool {
        #if DEBUG
        if standardTimeline { return true }
        let environment = ProcessInfo.processInfo.environment
        if environment["CORPTIE_NATIVE_LAYOUT_TESTS"] == "1"
            || environment["CORPTIE_STANDARD_TIMELINE"] == "0" { return false }
        return UIDevice.current.userInterfaceIdiom == .phone
            || environment["CORPTIE_STANDARD_TIMELINE"] == "1"
        #else
        return false
        #endif
    }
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
    @State private var phaseStates: [String: ExecutionPhaseDisclosure] = [:]
    @State private var phaseRevisions: [String: Int] = [:]
    @State private var expandedProcessEntryIDs: Set<String> = []
    @State private var dismissedDeliveryNoticeIDs: Set<String> = []
    @State private var attachmentPreview: PadAttachmentPreview?
    @State private var quickMessageHintRevision = 0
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
                        phoneConversationTitle(title: info.title, session: info.session,
                                               scheduled: info.scheduled, showInfo: onOpenDetail)
                    }
                    ToolbarItem(placement: .topBarTrailing) {
                        phoneConversationActions(title: info.title, showInfo: onOpenDetail)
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
                if workspace.capabilities?.readiness == "not_ready",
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
            PadConversationShortcuts(connection: connection, workspace: workspace, sessionID: sessionID,
                openScheduledTask: openScheduledTask,
                quickMessageDragScope: quickMessageDragScope,
                quickMessageSingleTap: { quickMessageHintRevision &+= 1 }, sendQuickMessage: sendQuickMessage)
                .padding(.horizontal, 12)
        } editor: {
            composer
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("conversation-composer")
                .environment(\.padKeyboardViewport, keyboardViewport)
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
            versions: usesStandardTimeline ? [:] : nativeRowVersions, ready: timelineReady && readingScope == nativeScope,
            savedPosition: readingScope == nativeScope ? savedNativePosition
                : workspace.readingPosition(serverID: nativeScope[0], deviceID: nativeScope[1], sessionID: nativeScope[2]),
            jumpRevision: explicitJumpRevision, keyboard: keyboardViewport, handle: nativeTimeline,
            bottomOverlayHeight: actionsHeight,
            imageStore: messageImages,
            tracksVisibleFrames: false,
            rowAliases: workspace.timelineRowAliases,
            renderSessionID: workspace.detailSession(sessionID)?.logicalSessionId ?? sessionID,
            dynamicTypeSize: dynamicTypeSize,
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
            } else if usesStandardTimeline {
                PadStandardTimeline(input: timeline, contentRevision: workspace.tailDisplayRevision)
            } else {
                timeline
            }
        }
        .onGeometryChange(for: CGSize.self) { $0.size } action: { quickMessageDropViewport.size = $0 }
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
                jumpRevision: explicitJumpRevision,
                onScroll: usesStandardTimeline ? { nativeTimeline.scrollToOffset?($0) } : nil) {
                    nativeTimeline.scrollbarInteraction?($0)
                }
                .frame(width: 24)
            }
        }
        .overlay {
            if workspace.displayEntries.isEmpty && !showsShadowHistoryInline {
                ConversationWelcomeContent(title: workspace.selectedTimelineReady ? "暂无消息" : "正在同步消息…",
                    symbol: workspace.selectedTimelineReady ? "text.bubble" : "arrow.triangle.2.circlepath")
                    .allowsHitTesting(false)
            }
        }
        .modifier(CompactPageSwipe(onBack: onBack, onOpenDetail: onOpenDetail,
                                  enabled: navigationGesturesEnabled))
        .overlay(alignment: .top) {
            PadQuickMessageHintToast(revision: quickMessageHintRevision)
                .padding(.top, 4)
                .allowsHitTesting(false)
        }
        .background(WorkbenchCanvasSurface.color)
        .task(id: [connection.automationNotificationScope, connection.address, sessionID,
                   String(connection.recoveryRevision), String(connection.connected), String(scenePhase == .active)]) {
            guard scenePhase == .active else { return }
            await workspace.observeSessionPage(connection, id: sessionID)
        }
        .task(id: [connection.serverID, connection.deviceID ?? "", sessionID]) {
            await prepareNativeTimeline()
            guard !Task.isCancelled else { return }
        }
        .task(id: workspace.presentationReadKey(connection)) {
            await workspace.loadPresentation(connection)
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
                guard let resolved = workspace.resolveTimelineRowID(old), resolved != old else { continue }
                let state = phaseStates.removeValue(forKey: old)
                let revision = phaseRevisions.removeValue(forKey: old)
                if phaseStates[resolved] == nil {
                    phaseStates[resolved] = state
                    phaseRevisions[resolved] = revision
                }
            }
            expandedProcessEntryIDs = Set(expandedProcessEntryIDs.compactMap {
                workspace.resolveTimelineRowID($0)
            })
        }
        .onChange(of: sessionID) { previous, _ in ConversationVoicePlayback.stop(in: previous) }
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

    private var timelineCoordinateSpace: String {
        "conversation-timeline-\(sessionID)"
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
            PadProcessCard(entryID: entryID,
                           steps: workspace.processRows[entryID]?.steps ?? [], phases: workspace.processRows[entryID]?.phases ?? [], failureDetail: entry.processFailureDetail, presentation: presentation,
                           laneWidth: laneWidth, coordinateSpace: timelineCoordinateSpace,
                           startedAt: presentation.state == .running
                               ? start : nil,
                           canAdvance: PadProcessClockPolicy.canAdvance(
                               isActiveProcess: entryID == workspace.activeProcessEntryID,
                               clientIsOnline: connection.connected,
                               sessionExecutionStatus: workspace.syncExecutionStatus,
                               sceneIsActive: scenePhase == .active),
                           phaseState: phaseStates[entryID], changePhases: { state in
                               phaseStates[entryID] = state
                               phaseRevisions[entryID, default: 0] += 1
                           }, expanded: expandedProcessEntryIDs.contains(entryID),
                           toggle: { toggleProcess(entryID) })
        }
    }

    private func toggleProcess(_ entryID: String) {
        if expandedProcessEntryIDs.contains(entryID) {
            expandedProcessEntryIDs.remove(entryID)
        } else {
            if phaseStates[entryID] == nil {
                phaseStates[entryID] = ExecutionPhaseDisclosure(phases: workspace.processRows[entryID]?.phases ?? [])
            }
            expandedProcessEntryIDs.insert(entryID)
        }
    }

    private var nativeRowVersions: [String: PadNativeTimelineRowVersion] {
        var result: [String: PadNativeTimelineRowVersion] = [
            "__history__": .init(decoration: "\(workspace.isLoadingEarlier):\(workspace.historyRequestCursor ?? "")")
        ]
        let currentTurn = workspace.syncTurn
        for entry in workspace.displayEntries where !dismissedDeliveryNoticeIDs.contains(entry.id) {
            if let group = entry.automationGroup {
                for id in workspace.automationRows.ids[entry.id] ?? [] {
                    guard let row = workspace.automationRows.byID[id]?.row else { continue }
                    if case .record(let index) = row.content {
                        result[id] = .init(messages: [group.items[index]], expanded: row.expanded)
                    } else {
                        result[id] = .init(decoration: "automation-\(row.hashValue)", expanded: row.expanded)
                    }
                }
                continue
            }
            let messages: [ClientMessage]
            let canFork: Bool
            switch entry.kind {
            case .message(let message):
                messages = entry.messageItems
                canFork = workspace.capabilities?.fork?.available == true &&
                    ClientSessionForkAPI.isForkPoint(type: message.type, role: message.presentationRole, turnStatus: message.turnStatus)
            case .process(_, let items):
                messages = items
                canFork = false
            }
            let decoration = messages.map {
                "\(workspace.outgoingStates[$0.id] ?? "")"
                    + ($0.replyAssociation.flatMap { workspace.replyQuestions[$0.replyToMessageId] } ?? "")
            }.joined(separator: "|") + ":\(connection.connected):\(connection.busy):\(scenePhase == .active)"
            result[entry.id] = .init(messages: messages, decoration: decoration + ":phases-\(phaseRevisions[entry.id] ?? 0)",
                expanded: expandedProcessEntryIDs.contains(entry.id) || (messages.first.map {
                    $0.type == "automationEvent" && workspace.automationDisclosures.contains(ConversationAutomationRow.detailKey($0.id))
                } ?? false),
                canRespond: workspace.capabilities?.collaborationConfirmation?.available == true, canFork: canFork,
                executionTurn: ConversationExecutionTurn.resolve(entry, current: currentTurn), failureDetail: entry.processFailureDetail, replyState: entry.processReplyState,
                replyStartedAt: workspace.processReplyBounds[entry.id]?.startedAt,
                replyEndedAt: workspace.processReplyBounds[entry.id]?.endedAt)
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
                    ConversationAutomationDisclosure(row: child.row, laneWidth: width) {
                        workspace.toggleAutomation(id)
                    }
                }
            }
            .id(id)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier(id == (workspace.displayEntries.last.flatMap { workspace.automationRows.ids[$0.id]?.last })
                ? "conversation-latest-entry" : "conversation-entry-\(id)")
        } else if let entry = workspace.displayEntryByID[id] {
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
                                }, openArtifact: { NotificationCenter.default.post(name: .corptieOpenResource, object: $0) }, openSession: { id in
                                    if let target = workspace.sessions.first(where: { $0.id == id || $0.logicalSessionId == id }) { workspace.selection = target.id }
                                })
                            } else if message.presentationKind == .collaborationMessage
                                || message.presentationKind == .collaborationConfirmation {
                                PadCollaborationCard(message: message, connection: connection, sessionID: sessionID,
                                    canRespond: workspace.capabilities?.collaborationConfirmation?.available == true,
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
                                    })
                            } else if message.type == "choice" || message.type == "approval" {
                                PadApprovalCard(message: message, connection: connection, sessionID: sessionID,
                                    onSubmitted: {
                                        let revision = workspace.lastTimelineRevision
                                        await workspace.waitForRealtimeTimelineOrFallback(connection, after: revision)
                                    })
                            } else if (message.type == "executionPlan" || message.type == "plan" || message.type == "executionChecklist"),
                                      let plan = message.executionPlan {
                                PadExecutionPlanTimelineCard(plan: plan, laneWidth: width,
                                    canEdit: workspace.canEditChecklist(plan, in: sessionID),
                                    openAssignment: workspace.openChecklistAssignment, submit: { command in
                                    guard workspace.canEditChecklist(plan, in: sessionID) else { throw ClientConnectionError.invalidResponse }
                                    _ = try await ClientExecutionChecklistAPI(transport: try await connection.transport(), route: .pairedDevice).update(logicalSessionID: plan.logicalSessionId, command: command)
                                })
                            } else {
                                MobileMessageBubble(message: message, openHandlerSession: { workspace.selection = $0 },
                                    replyQuestion: message.replyAssociation.flatMap { workspace.replyQuestions[$0.replyToMessageId] },
                                    locateReply: locateReplyAction(message.replyAssociation), groupedMessages: entry.mediaItems, deliveryState: workspace.outgoingStates[message.id],
                                    resend: workspace.outgoingStates[message.id] == "发送失败" ? {
                                        Task { await workspace.retryFailedMessage(connection, sessionID: sessionID, messageID: message.id) }
                                    } : nil,
                                    canFork: workspace.capabilities?.fork?.available == true,
                                    laneWidth: width, connection: connection, sessionID: sessionID,
                                    resourceSessionID: workspace.detailSession(sessionID)?.logicalSessionId ?? sessionID,
                                    images: messageImages,
                                    openAttachment: { attachmentPreview = PadAttachmentPreview(sessionID: workspace.detailSession(sessionID)?.logicalSessionId ?? sessionID, image: $0) },
                                    canSendSuggestedReply: !connection.busy && workspace.pending == nil
                                        && workspace.capabilities?.send.available == true,
                                    sendSuggestedReply: { text in
                                        Task { await workspace.sendSuggestedReply(connection, sessionID: sessionID, text: text) }
                                    }, delete: workspace.canDeleteUnreceivedMessage(message) ? {
                                        Task { await workspace.deleteUnreceivedMessage(connection,
                                            sessionID: sessionID, messageID: message.id) }
                                    } : nil, cancelQueued: workspace.capabilities?.cancelQueuedMessage == true
                                        && (message.cancellableQueuedMessageTaskID != nil || message.receiptWaitTaskId != nil) ? {
                                        Task { await workspace.cancelQueuedMessage(connection,
                                            sessionID: sessionID, messageID: message.id) }
                                    } : nil)
                            }
                        case .process:
                            processCard(entry: entry, laneWidth: width)
                        }

            }
            .id(entry.id)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier(entry.id == workspace.displayEntries.last(where: { !dismissedDeliveryNoticeIDs.contains($0.id) })?.id
                ? "conversation-latest-entry" : "conversation-entry-\(entry.id)")
        }
    }

    private func persistNativePosition(_ position: PadTimelineReadingPosition, scope: [String]) {
        guard timelineReady, !workspace.isNavigatingHistory, !preserveSavedPosition, readingScope.count == 3, scope == readingScope else { return }
        workspace.saveReadingPosition(position, serverID: readingScope[0],
            deviceID: readingScope[1], sessionID: readingScope[2])
    }

    // A user may start reading cached rows while the initial bookmark is
    // still paging in. The last position they chose now owns this page.
    private func takeTimelineControl() {
        preserveSavedPosition = false
        if !timelineReady {
            savedNativePosition = nil
            timelineReady = true
        }
    }

    private func prepareNativeTimeline() async {
        cancelNativeHistory()
        timelineReady = false
        preserveSavedPosition = false
        let scope = [connection.serverID, connection.deviceID ?? "", sessionID]
        readingScope = scope
        savedNativePosition = workspace.readingPosition(serverID: scope[0],
            deviceID: scope[1], sessionID: scope[2])
        await workspace.waitForRealtimeTimelineOrFallback(connection)
        guard !Task.isCancelled, !timelineReady, readingScope == scope, workspace.selection == sessionID else { return }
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
        let task = workspace.tasks.first(where: { $0.id == session?.taskId })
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
            Button {
                UIPasteboard.general.string = title
                UIAccessibility.post(notification: .announcement, argument: "标题已复制")
            } label: {
                Text(title)
                    .font(.system(size: 16, weight: .semibold))
                    .lineLimit(1)
                    .minimumScaleFactor(0.75)
                    .truncationMode(.tail)
                    .multilineTextAlignment(.leading)
                    .frame(minHeight: 44, alignment: .leading)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.corptieInline)
            .accessibilityLabel("复制标题：\(title)")
            .accessibilityAddTraits(.isHeader)
            .accessibilityIdentifier("conversation-task-title")
            PadThreadMetaView(executionStatus: workspace.syncExecutionStatus, activity: workspace.syncActivity,
                              capabilities: workspace.capabilities,
                              queuePaused: workspace.messageQueue.pausedGeneration != nil)
                .layoutPriority(1)
            Spacer(minLength: 0)
            if scheduled {
                ScheduledWakeIcon(isActive: scenePhase == .active)
                    .accessibilityIdentifier("conversation-task-scheduled-wake")
            }
            if let onOpenDetail {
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

    private func phoneConversationTitle(title: String, session: ClientSession?, scheduled: Bool,
                                        showInfo: @escaping () -> Void) -> some View {
        VStack(spacing: 0) {
            Button(action: showInfo) {
                HStack(spacing: 5) {
                    Text(title).font(PadPhoneTypography.navigationTitle).lineLimit(1)
                        .truncationMode(.tail)
                    if scheduled {
                        ScheduledWakeIcon(isActive: scenePhase == .active)
                            .accessibilityIdentifier("conversation-task-scheduled-wake")
                    }
                }.frame(maxWidth: .infinity)
            }
            .buttonStyle(.corptieInline)
            .accessibilityAddTraits(.isHeader)
            .accessibilityIdentifier("conversation-open-detail")
            .accessibilityHint("打开会话信息")
            .contextMenu { copyTitleButton(title) }
            HStack(spacing: 5) {
                if let id = session?.projectId, let project = workspace.projects.first(where: { $0.id == id }) {
                    Text(project.displayName).lineLimit(1)
                    Text("·")
                }
                PadThreadMetaView(executionStatus: workspace.syncExecutionStatus, activity: workspace.syncActivity,
                                  capabilities: workspace.capabilities,
                                  queuePaused: workspace.messageQueue.pausedGeneration != nil,
                                  statusFont: PadPhoneTypography.navigationSubtitle)
                    .layoutPriority(1)
            }
            .font(PadPhoneTypography.navigationSubtitle).foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity, minHeight: 44)
    }

    private func phoneConversationActions(title: String, showInfo: @escaping () -> Void) -> some View {
        Menu {
            Button("会话信息", systemImage: "info.circle", action: showInfo)
            copyTitleButton(title)
        } label: {
            Image(systemName: "ellipsis").font(.body.weight(.semibold))
                .frame(width: 44, height: 44).background(Color(uiColor: .secondarySystemBackground), in: Circle())
        }
        .corptieIconMenuStyle()
        .accessibilityLabel("会话操作").accessibilityIdentifier("conversation-actions")
    }

    private func copyTitleButton(_ title: String) -> some View {
        Button("复制标题", systemImage: "doc.on.doc") {
            UIPasteboard.general.string = title
            UIAccessibility.post(notification: .announcement, argument: "标题已复制")
        }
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

private struct PadQuickMessageHintToast: View {
    let revision: Int
    @State private var visible = false
    var body: some View {
        Group {
            if visible {
                Text("双击发送快捷消息")
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(Color(uiColor: .systemBackground))
                    .padding(.horizontal, 10).padding(.vertical, 5)
                    .background(Color.primary.opacity(0.88), in: Capsule())
                    .accessibilityIdentifier("quick-message-tap-hint")
            }
        }
        .task(id: revision) {
            guard revision > 0 else { visible = false; return }
            visible = true
            do { try await Task.sleep(for: .seconds(1.5)) } catch { return }
            visible = false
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

private struct PadProcessCard: View {
    let entryID: String
    let steps: [ConversationExecutionStep]
    let phases: [ExecutionPhase]
    let failureDetail: String?
    let presentation: ConversationProcessPresentation
    @Environment(\.locale) private var locale
    private var languageCode: String { locale.identifier }
    let laneWidth: CGFloat
    let coordinateSpace: String
    let startedAt: Date?
    let canAdvance: Bool
    let phaseState: ExecutionPhaseDisclosure?
    let changePhases: (ExecutionPhaseDisclosure) -> Void
    let expanded: Bool
    let toggle: () -> Void
    @State private var locallyPausedAt: Date?
    private var latestPlan: ConversationExecutionPlan? { steps.compactMap(\.plan).last }
    private var state: ConversationProcessState { presentation.state }
    private var summary: String {
        ConversationProcessPresentation(
            state: presentation.state,
            count: presentation.count,
            duration: presentation.duration, subagentCount: presentation.subagentCount
        ).summary(languageCode: languageCode)
    }
    private var progressLabel: String? {
        latestPlan.flatMap { plan in
            plan.completionFraction == nil ? nil
                : "计划 \(plan.steps.filter { $0.status == "completed" }.count)/\(plan.steps.count)"
        }
    }
    private var tint: Color {
        switch state {
        case .sending, .waiting, .confirmingDelivery: .secondary
        case .running: .accentColor
        case .completed: .green
        case .failed: .red
        case .cancelled: .secondary
        }
    }
    var body: some View {
        Group {
            if !steps.isEmpty, canAdvance, state == .running, let startedAt {
                processCard(summary: summary(at: Date(), startedAt: startedAt),
                    liveSummary: { summary(at: $0, startedAt: startedAt) })
            } else {
                processCard(summary: pausedSummary)
            }
        }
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

    private var staticSummary: String {
        ConversationProcessPresentation(state: presentation.state, count: presentation.count,
            duration: presentation.duration, subagentCount: presentation.subagentCount).summary(languageCode: languageCode)
    }

    private var pausedSummary: String {
        guard state == .running, let startedAt, let locallyPausedAt else {
            return staticSummary
        }
        return summary(at: locallyPausedAt, startedAt: startedAt)
    }

    private func summary(at date: Date, startedAt: Date) -> String {
        let duration = ConversationProcessPresentation.durationText(
            startedAt: startedAt, endingAt: date, showSeconds: true, fractionDigits: 0)
            ?? presentation.duration
        return ConversationProcessPresentation(state: presentation.state, count: presentation.count,
            duration: duration, subagentCount: presentation.subagentCount).summary(languageCode: languageCode)
    }

    private func processCard(summary: String, liveSummary: ((Date) -> String)? = nil) -> some View {
        let hasBody = !steps.isEmpty || !(failureDetail ?? "").isEmpty
        return ProcessCardLayout(expanded: expanded && hasBody, laneWidth: laneWidth) {
            ProcessCard(summary: summary, liveSummary: liveSummary,
                        secondary: presentation.currentStepTitle,
                        symbol: state.symbolName, tint: tint, expanded: expanded,
                        progress: latestPlan?.completionFraction,
                        progressLabel: progressLabel,
                        toggle: hasBody ? toggle : nil) {
                ExecutionPhaseList(steps: steps, phases: phases, phaseState: phaseState,
                    languageCode: languageCode, failureDetail: failureDetail, changePhases: changePhases) { step in
                    PadExecutionStepCard(step: step)
                }
            }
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
            if step.isCommentary {
                PadMessageText(text: step.detail ?? step.title, fromUser: false)
            } else {
                PadMessageText(text: "", fromUser: false, steps: [presentation.displayedStep])
            }
        }
    }
}

private struct TimelineDragOnlyScrollbar: UIViewRepresentable {
    let scrollView: UIScrollView?
    let jumpRevision: UInt64
    var onScroll: ((CGFloat) -> Void)? = nil
    let onInteraction: (Bool) -> Void

    func makeUIView(context: Context) -> IndicatorView { IndicatorView() }
    func updateUIView(_ view: IndicatorView, context: Context) {
        view.configure(scrollView: scrollView, jumpRevision: jumpRevision, onScroll: onScroll, onInteraction: onInteraction)
    }
    static func dismantleUIView(_ view: IndicatorView, coordinator: ()) { view.detach() }

    final class IndicatorView: UIView, UIGestureRecognizerDelegate {
        private weak var scrollView: UIScrollView?
        private var observations: [NSKeyValueObservation] = []
        private let thumb = UIView()
        private var onInteraction: ((Bool) -> Void)?
        private var onScroll: ((CGFloat) -> Void)?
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

        func configure(scrollView: UIScrollView?, jumpRevision: UInt64, onScroll: ((CGFloat) -> Void)?, onInteraction: @escaping (Bool) -> Void) {
            self.onInteraction = onInteraction
            self.onScroll = onScroll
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
                if onScroll == nil { scrollView.setContentOffset(scrollView.contentOffset, animated: false) }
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
            guard let scrollView, let dragGeometry else { return }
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
            if let onScroll { onScroll(offset) }
            else if let scrollView {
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
    @State private var submitting = false
    @State private var submitted = false
    @State private var errorText: String?

    private var displayText: String {
        ConversationMessageDisplayText.resolve(text: message.text,
            presentationText: message.presentationText, title: message.title, type: message.type)
    }

    private var requiresAttention: Bool { message.status == "pending" && !submitted }
    private var statusSymbol: String {
        if requiresAttention { return "exclamationmark.circle.fill" }
        if submitted || ["submitted", "dispatching", "unknown"].contains(message.status ?? "") {
            return "clock"
        }
        if ["selected", "completed", "resolved"].contains(message.status ?? "") {
            return "checkmark.circle"
        }
        return "circle.dashed"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 7) {
                Image(systemName: statusSymbol)
                    .foregroundStyle(requiresAttention ? .orange : .secondary)
                    .accessibilityHidden(true)
                Text(message.title ?? "需要你的选择").font(.headline)
            }
            Text(displayText).font(.subheadline).textSelection(.enabled)
            if submitting {
                Text("正在提交，等待确认")
                    .font(.caption).foregroundStyle(.secondary)
            }
            if message.status == "pending" && !submitted, !(message.options ?? []).isEmpty {
                ForEach(message.options ?? []) { option in
                    Button(option.label) { Task { await respond(option) } }.buttonStyle(.corptieActionRow)
                        .disabled(submitting)
                        .accessibilityIdentifier("approval-option-\(option.id)")
                }
            } else {
                Text(statusText)
                    .font(.caption).foregroundStyle(.secondary)
            }
            if let errorText {
                Text(errorText).font(.caption).foregroundStyle(.red)
            }
        }
        .frame(maxWidth: 560, alignment: .leading)
        .padding(14)
        .modifier(ConversationContentSurface(cornerRadius: 14,
            tint: requiresAttention ? .orange : .secondary, tintOpacity: requiresAttention ? 0.105 : 0.055, isMessage: true))
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("conversation-approval")
    }

    private var statusText: String {
        if ["selected", "completed", "resolved"].contains(message.status ?? "") { return "已处理" }
        if submitted || message.status == "submitted" { return "已提交，等待会话更新" }
        switch message.status {
        case "dispatching": return "正在提交，等待确认"
        case "unknown": return "提交结果待同步，请勿重复选择"
        case "pending": return "暂无可用选项"
        default: return "已处理"
        }
    }

    private func respond(_ option: ClientApprovalOption) async {
        guard !submitting, !submitted else { return }
        submitting = true
        errorText = nil
        defer { submitting = false }
        do {
            let api = ClientSessionAPI(transport: try await connection.transport())
            let response = try await api.respondToApproval(sessionId: sessionID, itemId: message.id, optionId: option.id)
            guard response.status == "submitted" else { return }
            submitted = true
            await onSubmitted()
        } catch {
            errorText = PadConnection.explain(error)
        }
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
                        detail("来源会话", presentation?.sourceTaskID)
                        detail("目标会话", presentation?.targetTaskID)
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
        [presentation?.sourceProject, presentation?.targetProject, presentation?.sourceTaskID,
         presentation?.targetTaskID, presentation?.channelID].contains { $0 != nil }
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

    private struct RenderKey: Equatable {
        let request: ConversationMessageRenderer.Request
        let lane: CGFloat
        let geometry: [MessageImageGeometry?]
        let fullLane, suggestions, handlers, voice: Bool
    }

    private var localResources: [ConversationLocalResource] {
        ConversationLocalResourceCache.shared.resources(messageID: message.id, text: rawDisplayText)
    }

    private func openMessageLink(_ url: URL) {
        if let resource = ConversationLocalResource(url: url) {
            selectedResource = resource
        } else if ["https", "http"].contains(url.scheme?.lowercased() ?? "") {
            UIApplication.shared.open(url) { success in if !success { linkFailed = true } }
        } else { linkFailed = true }
    }

    private var fromUser: Bool { message.presentationKind == .userMessage }
    private let messageSkin = ConversationSkin.defaultSessionSkin
    private var rawDisplayText: String {
        ConversationMessageDisplayText.resolve(text: message.text,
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
        let bodyWidth = content?.fullWidth == false ? content?.naturalWidth ?? 0 : MessageBubbleWidthPolicy.fullWidthBody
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
            typography: PadPhoneTypography.message(fromUser ? .user : .assistant,
                isPhone: UIDevice.current.userInterfaceIdiom == .phone, size: dynamicTypeSize))
        let key = RenderKey(request: request, lane: laneWidth, geometry: imageGeometries, fullLane: usesFullLane,
                            suggestions: !suggestedReplies.isEmpty, handlers: message.messageHandlers?.isEmpty == false,
                            voice: message.audio != nil)
        let ready = messageBody.visible(for: request, worker: rendering.worker)
        let blocks = ready?.fragments ?? []
        let resourceLinks = localResources.filter { !$0.isImage }.prefix(8)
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
                    menu: MessageTextCardMenuConfiguration(
                        timestampTitle: timestamp.isEmpty ? nil : "时间：\(timestamp)",
                        copyTitle: "复制消息", selectTextTitle: "选择文本",
                        canCopy: !copyText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                        delete: fromUser ? delete : nil, cancelQueued: fromUser ? cancelQueued : nil,
                        cancelTitle: message.receiptWaitTaskId == nil ? "取消排队" : "结束等待",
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
                                        message.audio == nil && message.replyAssociation == nil &&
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
        .frame(maxWidth: .infinity)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("conversation-message")
        .task(id: key) {
            if let ready, ready.content.request == request,
               ready.gallery(matching: key.geometry, width: cardWidth - MessageBubbleWidthPolicy.horizontalPadding) != nil {
                return
            }
            guard let content = try? await rendering.worker.prepare(request), !Task.isCancelled else { return }
            let width = resolvedCardWidth(content, geometry: key.geometry) - MessageBubbleWidthPolicy.horizontalPadding
            guard let result = try? await rendering.worker.layout(content, width: width, images: key.geometry),
                  !Task.isCancelled else { return }
            await messageBody.publish(result, in: rendering)
        }
        .sheet(item: $forkSelection) { selection in
            ConversationForkSheet(selection: selection, localize: PadL10n, load: {
                let api = ClientSessionForkAPI(transport: try await connection.transport(), route: .pairedDevice)
                return try await api.preview($0)
            }) { source, requestID, binding, title, priority in
                do {
                    let api = ClientSessionForkAPI(transport: try await connection.transport(), route: .pairedDevice)
                    let created = try await api.create(source, requestID: requestID, sourceBindingID: binding,
                        title: title, priority: priority, returning: ClientSessionForkAPI.Created.self)
                    PadOperationNotifications.shared.complete(.init(category: .environment, outcome: .succeeded,
                        name: "Session fork", summary: title, sessionID: created.sessionID))
                } catch {
                    PadOperationNotifications.shared.complete(.init(category: .environment,
                        outcome: OperationNotificationOutcome.errorOutcome(error), name: "Session fork", summary: error.localizedDescription))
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
