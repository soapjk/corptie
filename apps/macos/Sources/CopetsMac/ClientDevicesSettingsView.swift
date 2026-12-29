import SwiftUI
import CorptieClientCore
import CorptieConversation

struct ClientDeviceInventory: Decodable {
    let state: String?
    let address: String?
    let errorCode: String?
    enum PairingAction { case enable, invite, troubleshoot, unavailable }
    var pairingAction: PairingAction {
        switch state {
        case "disabled": .enable
        case "ready", nil: .invite // Legacy manually configured listener.
        case "error": .troubleshoot
        default: .unavailable
        }
    }
    struct Device: Decodable, Identifiable {
        var deviceIcon: DeviceIcon? = nil
        let id: String
        let name: String
        let revoked: Bool
        let activeRoute: String?
        let deviceKey: String?
        var cloudDeviceId: UUID? = nil
        var remoteAccess: Bool? = nil
        var workspaceFiles: Bool? = nil
        let createdAt: Double?
        let authSource: String
        var connectionRoutes: [DeviceConnectionRoute] {
            var routes: [DeviceConnectionRoute] = []
            if authSource == "local_pairing" { routes.append(.lan) }
            if authSource == "cloud_account" { routes.append(.cloud) }
            if let activeRoute, let active = DeviceConnectionRoute(rawValue: activeRoute) { routes.append(active) }
            return routes
        }
    }
    struct DeviceGroup: Identifiable {
        let id: String
        var routes: [Device]
        var name: String { routes.first(where: { $0.name != "Corptie Mobile" })?.name ?? routes[0].name }

        func icon(in registrations: [UUID: CloudDevice]) -> DeviceIcon? {
            var paired: DeviceIcon?
            var linked: DeviceIcon?
            var account: DeviceIcon?
            for route in routes {
                if route.authSource == "local_pairing" {
                    paired = DeviceIcon.preferred(paired, over: route.deviceIcon)
                } else if route.authSource == "cloud_account" {
                    linked = DeviceIcon.preferred(linked, over: route.deviceIcon)
                    let registration = route.cloudDeviceId.flatMap { registrations[$0] }
                    account = DeviceIcon.preferred(account, over: registration?.displayIcon ?? .mobile)
                }
            }
            return DeviceIcon.preferred(DeviceIcon.preferred(paired, over: linked), over: account)
        }
    }
    var pairedDevices: [DeviceGroup] {
        var groups = [DeviceGroup]()
        for device in devices where !device.revoked {
            let key = device.deviceKey ?? device.id
            if let index = groups.firstIndex(where: { $0.id == key }) { groups[index].routes.append(device) }
            else { groups.append(DeviceGroup(id: key, routes: [device])) }
        }
        return groups
    }
    struct Pending: Decodable, Identifiable {
        let pairingId: String
        let name: String
        var id: String { pairingId }
    }
    let devices: [Device]
    struct HostShare: Decodable {
        var connectionId: String? = nil
        let hostId: String
        let deviceId: String
        let name: String
    }
    struct IncomingGrant: Decodable {
        let gatewayId: String
        let deviceId: String
        let deviceName: String?
        let gatewayName: String?
        let scope: String?
        var id: String { gatewayId + deviceId }
    }
    let incomingHostGrants: [IncomingGrant]?
    let hostShares: [HostShare]?
    let pending: [Pending]
}

struct ClientDeviceInvite: Decodable, Identifiable {
    var id: String { pairingId }
    let address: String?
    let certificate: String?
    let pairingId: String
    let pairingSecret: String
    let expiresAt: Double
    let serverId: String
}

enum LocalDeviceAdminClient {
    static func adminToken(dataRoot: String) async throws -> String {
        let secretURL = URL(fileURLWithPath: dataRoot, isDirectory: true)
            .appendingPathComponent("client-devices/admin-token")
        let value = try await Task.detached {
            try String(contentsOf: secretURL, encoding: .utf8)
        }.value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !value.isEmpty else { throw ClientConnectionError.invalidResponse }
        return value
    }

    static func request(dataRoot: String, action: String? = nil, body: [String: Any]? = nil,
                        approved: Bool? = nil) async throws -> Data {
        let (transport, request) = try await preparedRequest(dataRoot: dataRoot, action: action, body: body, approved: approved)
        let (data, _) = try await transport.data(for: request)
        return data
    }

    static func preparedRequest(dataRoot: String, action: String?, body: [String: Any]?,
                                approved: Bool? = nil) async throws -> (BackendTransport, URLRequest) {
        let endpoint = await CorptieAppEnvironment.backendEndpoint
        guard endpoint.isLoopback else { throw ClientConnectionError.outsideEndpoint }
        let secret: String?
        do {
            secret = try await adminToken(dataRoot: dataRoot)
        } catch {
            guard action == nil else { throw error }
            secret = nil // Only the unavailable/preview status is public on loopback.
        }
        let transport = try BackendTransport(endpoint: endpoint, bearerToken: secret)
        var request = try endpoint.request(path: ["internal", "client-devices"] + (action.map { [$0] } ?? []))
        if action != nil {
            request.httpMethod = "POST"
            request.setValue("desktop", forHTTPHeaderField: "X-Corptie-Local-Client")
            if action == "backend-start" {
                request.timeoutInterval = 165
            } else if action?.hasPrefix("backend-") == true || action == "connected-host" {
                request.timeoutInterval = 90
            }
            var value: [String: Any] = body ?? [:]
            if let approved { value["approved"] = approved }
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONSerialization.data(withJSONObject: value)
        }
        return (transport, request)
    }
}

/// Local management only; never enables a listener implicitly or stores credentials in preferences.
struct ClientDevicesSettingsView: View {
    @ObservedObject private var backendClient = BackendClient.shared
    @ObservedObject private var settingsState = BackendClient.shared.settingsController
    @State private var showHostSetup = false
    @State private var selectedSSHConnection: String?
    @State private var confirmReset = false
    @State private var inventory: ClientDeviceInventory?
    @State private var invite: ClientDeviceInvite?
    @State private var busy = false
    @State private var operationRevision = 0
    @State private var message: String?
    @State private var confirmation: Action?
    @StateObject private var cloud = CloudRemoteAccessController.shared
    @ObservedObject private var accountProfile = AccountProfileStore.shared
    @State private var cloudRevocation: CloudDevice?
    private struct Action: Identifiable {
        let id: String
        let name: String
        let revoke: Bool
    }

    private enum Destination: Hashable {
        case pending(String)
    }
    @State private var destination: Destination?
    @State private var hosts: [SSHConnectionResource] = []
    @State private var hostError: String?

    var body: some View {
        ScrollViewReader { proxy in
            deviceForm
                .onChange(of: destination) { _, target in
                    guard let target else { return }
                    proxy.scrollTo(target, anchor: .center)
                    destination = nil
                }
        }
        .deviceAccessCards()
        .sheet(item: $invite) { current in
            pairingSheet(current)
        }
        .sheet(isPresented: $showHostSetup, onDismiss: {
            Task {
                await loadHosts()
                await AppStateStore.shared.deviceProjects.discover(loadProjects: false)
            }
        }) {
            SSHWorkspaceSetupView(workspaceId: .constant(nil), hostSetup: true, initialConnection: selectedSSHConnection)
        }
    }

    private var deviceForm: some View {
        Form {
            let groups = inventory?.pairedDevices ?? []
            let names = Dictionary(grouping: groups, by: \.name)
            if let inventory, !inventory.pending.isEmpty {
                Section(L10n("待批准")) {
                    ForEach(inventory.pending) { item in
                        HStack {
                            VStack(alignment: .leading) {
                                Text(item.name)
                                Text(item.pairingId).font(.caption).foregroundStyle(.secondary)
                            }
                            Spacer()
                            Button(L10n("拒绝")) { Task { await decide(item.pairingId, approved: false) } }
                                .buttonStyle(.corptieAction)
                            Button(L10n("批准")) { confirmation = Action(id: item.pairingId, name: item.name, revoke: false) }
                                .buttonStyle(.corptieAction)
                        }
                        .id(Destination.pending(item.pairingId))
                    }
                }
            }
            Section {
                ConnectedDeviceRow(Host.current().localizedName ?? "Mac", status: L10n("本机"),
                    badge: DeviceBadge(id: "local", icon: .local), hasActions: false) { EmptyView() }
                ForEach(groups) { group in
                    peerRow(group, sameName: (names[group.name]?.count ?? 0) > 1)
                }
                ForEach(inventory?.incomingHostGrants ?? [], id: \.id) { grant in
                    ConnectedDeviceRow(grant.deviceName ?? grant.deviceId,
                        status: L10nFormat("经由 %@", grant.gatewayName ?? grant.gatewayId),
                        route: .relay, direction: .incoming) {
                        Button(L10n("撤销访问"), role: .destructive) {
                            Task { await revokeIncoming(grant) }
                        }
                    }
                }
                ForEach(hosts) { host in
                    SavedSSHDeviceRow(host: host, mutual: hasReverseGrant(host), directory: AppStateStore.shared.deviceProjects) {
                        selectedSSHConnection = host.connectionId
                        showHostSetup = true
                    }
                    .id(host.hostIdentity)
                }
                if cloud.signedIn && !accountProfile.requiresProfileLogin && !cloud.needsLogin {
                    let paired = Set(groups.flatMap { $0.routes.compactMap(\.cloudDeviceId) })
                    let others = cloud.devices.filter { $0.id != cloud.currentDeviceID && $0.revokedAt == nil && !paired.contains($0.id) }
                    CloudDeviceRows(others) { device, duplicate in
                        CloudDeviceRow(device: device, isCurrentDevice: false, hasDuplicateName: duplicate,
                                       busy: cloud.busy || cloud.restoring, remove: { cloudRevocation = device })
                    }
                }
                if let hostError { Text(hostError).foregroundStyle(.secondary) }
                additionButtons
                if let message { Text(message).font(.callout).foregroundStyle(.secondary) }
                if inventory?.state == "error" {
                    Text(statusText).font(.callout).foregroundStyle(.secondary)
                    if ["NETWORK_CHANGED", "CERTIFICATE_EXPIRED"].contains(inventory?.errorCode ?? "") {
                        Button(L10n("重新配置连接…")) { confirmReset = true }.corptieFormRow()
                    }
                }
                if cloud.signedIn, cloud.accountDirectory != .ready, let notice = cloud.accountDirectory.message(hasRecords: !cloud.devices.isEmpty) {
                    Text(notice).font(.callout).foregroundStyle(.secondary)
                }
            } header: {
                HStack {
                    Text(L10n("我的设备"))
                    Spacer()
                    Button {
                        Task {
                            await refresh()
                            await loadHosts()
                            if cloud.enabled { await cloud.refreshDeviceDirectory() }
                            else { await cloud.loadAccountDevicesIfNeeded(force: true) }
                        }
                    } label: { Image(systemName: "arrow.clockwise") }
                    .buttonStyle(.corptieInline).help(L10n("刷新设备"))
                    .accessibilityLabel(L10n("刷新设备")).disabled(busy || cloud.busy || cloud.restoring)
                }
            } footer: {
                if !groups.isEmpty {
                    Text(L10n("开启“操作其他设备”后，该设备可按这台 Mac 的权限读写当前和以后连接的远程主机，直到你关闭开关。"))
                        .font(.caption).foregroundStyle(.secondary)
                }
            }
            .task { await loadHosts() }
            ProjectDirectorySettingsSection(chooseLocalDirectories: { LocalDirectoryPicker.choose(multiple: true) }) {
                try await ClientSessionAPI(transport: DesktopSessionSync.authenticatedTransport())
            }
            MacCredentialMigrationSection()
        }
        .formStyle(.grouped)
        .task(id: backendClient.settings?.dataRoot) {
            await refresh()
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(5)) } catch { return }
                guard !busy, invite == nil, let root = backendClient.settings?.dataRoot else { continue }
                let revision = operationRevision
                if let data = try? await LocalDeviceAdminClient.request(dataRoot: root),
                   revision == operationRevision,
                   !Task.isCancelled, !busy, invite == nil,
                   let latest = try? JSONDecoder().decode(ClientDeviceInventory.self, from: data) {
                    inventory = latest
                }
            }
        }
        .task { await cloud.restore(); await cloud.loadAccountDevicesIfNeeded() }
        .task(id: invite?.pairingId) {
            guard let invite else { return }
            while !Task.isCancelled && Date().timeIntervalSince1970 * 1000 < invite.expiresAt {
                do { try await Task.sleep(for: .seconds(2)) } catch { return }
                await refresh()
                guard !Task.isCancelled, self.invite?.id == invite.id else { return }
                if inventory?.pending.contains(where: { $0.pairingId == invite.id }) == true {
                    // Keep approval in the existing, explicitly confirmed management row.
                    self.invite = nil
                    destination = .pending(invite.id)
                    return
                }
            }
        }
        .onDisappear { invite = nil }
        .alert(L10n("重新配置设备连接？"), isPresented: $confirmReset) {
            Button(L10n("取消"), role: .cancel) { }
            Button(L10n("重新配置"), role: .destructive) { Task { await configure("reset") } }
        } message: {
            Text(L10n("将更新本机证书并撤销已配对设备。手机和 iPad 需要重新扫码配对；不会删除工作或会话。"))
        }
        .alert(confirmation?.revoke == true ? L10n("撤销设备访问？") : L10n("批准设备访问？"),
               isPresented: Binding(get: { confirmation != nil }, set: { if !$0 { confirmation = nil } })) {
            if let action = confirmation {
                Button(L10n("取消"), role: .cancel) { confirmation = nil }
                Button(action.revoke ? L10n("撤销") : L10n("批准")) {
                    confirmation = nil
                    Task {
                        if action.revoke { await revoke(action.id) }
                        else { await decide(action.id, approved: true) }
                    }
                }
            }
        } message: {
            Text("\(confirmation?.name ?? "")\n\(confirmation?.id ?? "")\n" +
                 (confirmation?.revoke == true ? "设备将失去访问权限，现有连接也会关闭。" : "仅批准你正在配对的设备。批准后，该设备可以使用客户端提供的全部功能。"))
        }
        .alert(L10n("移除 Cloud 设备？"), isPresented: Binding(
            get: { cloudRevocation != nil }, set: { if !$0 { cloudRevocation = nil } }
        ), presenting: cloudRevocation) { device in
            Button(L10n("取消"), role: .cancel) { cloudRevocation = nil }
            Button(L10n("移除设备"), role: .destructive) {
                cloudRevocation = nil
                Task { await cloud.revoke(device) }
            }
        } message: { device in
            CloudDeviceRemovalMessage(device: device)
        }
    }

    private func peerRow(_ group: ClientDeviceInventory.DeviceGroup, sameName: Bool) -> some View {
        PairedDeviceRow(group: group, sameName: sameName, icon: group.icon(in: cloud.activeMobileDevices),
                        busy: busy, setRemoteAccess: { enabled in
            Task { await setDeviceAccess(action: "remote-access", deviceID: group.routes[0].id, enabled: enabled) }
        }) {
            ForEach(group.routes) { item in
                Toggle(item.authSource == "cloud_account" ? L10n("允许通过 Cloud 读取所有任务会话的工作区文件") :
                    L10n("允许通过局域网读取所有任务会话的工作区文件"), isOn: Binding(
                    get: { item.workspaceFiles == true },
                    set: { enabled in Task { await setDeviceAccess(action: "workspace-files", deviceID: item.id, enabled: enabled) } }
                )).disabled(busy)
                if let id = item.cloudDeviceId, let device = cloud.activeMobileDevices[id] {
                    Button(L10n("移除账号设备…"), role: .destructive) { cloudRevocation = device }
                        .disabled(cloud.busy || cloud.restoring)
                } else {
                    Button(item.authSource == "cloud_account" ? L10n("撤销 Cloud 访问…") : L10n("撤销局域网访问…"),
                           role: .destructive) {
                        confirmation = Action(id: item.id, name: item.name, revoke: true)
                    }
                }
            }
        }
    }

    private func setDeviceAccess(action: String, deviceID: String, enabled: Bool) async {
        await perform { root in
            let data = try await LocalDeviceAdminClient.request(dataRoot: root, action: action,
                body: ["deviceId": deviceID, "enabled": enabled])
            inventory = try JSONDecoder().decode(ClientDeviceInventory.self, from: data)
        }
    }

    private func revokeIncoming(_ grant: ClientDeviceInventory.IncomingGrant) async {
        await perform { root in
            _ = try await LocalDeviceAdminClient.request(dataRoot: root, action: "revoke-incoming-host",
                body: ["deviceId": grant.deviceId, "gatewayId": grant.gatewayId])
            inventory = try JSONDecoder().decode(ClientDeviceInventory.self, from: await LocalDeviceAdminClient.request(dataRoot: root))
        }
    }

    private func hasReverseGrant(_ host: SSHConnectionResource) -> Bool {
        guard let target = inventory?.hostShares?.first(where: { $0.connectionId == host.id }) else { return false }
        return inventory?.incomingHostGrants?.contains {
            $0.gatewayId == target.hostId
        } == true
    }

    private var additionButtons: some View {
        let action = inventory?.pairingAction ?? .unavailable
        let detail: String = switch action {
        case .enable: L10n("开启接入并显示二维码")
        case .invite: L10n("显示二维码供移动端扫描")
        case .troubleshoot: L10n("重试开启")
        case .unavailable:
            inventory?.state == "preview" ? L10n("只读预览，无法接入") :
                (message == nil ? L10n("正在准备设备接入…") : L10n("设备接入暂不可用"))
        }
        let canShare = cloud.signedIn && !cloud.needsLogin && !accountProfile.requiresProfileLogin
            && cloud.accountDirectory != .registrationRequiresLogin
        let cloudDetail = if cloud.restoring {
            L10n("正在恢复账号…")
        } else if !canShare {
            L10n("先登录 Corptie Cloud")
        } else {
            cloud.enabled ? (cloud.connected ? L10n("远程连接在线") : cloud.status) : L10n("让同账号设备访问本机")
        }
        return DeviceAdditionButtons([
            .init(.ssh, title: L10n("添加 SSH 主机"), detail: L10n("输入命令或选择 Host")) {
                selectedSSHConnection = nil
                showHostSetup = true
            },
            .init(.lan, title: L10n("局域网配对"), detail: detail, enabled: !busy && action != .unavailable) {
                switch action {
                case .enable: Task { await configure("enable") }
                case .invite: Task { await generateInvite() }
                case .troubleshoot: Task { await configure("enable") }
                case .unavailable: break
                }
            },
            .init(.cloud, title: L10n("Cloud 共享"), detail: cloudDetail,
                  enabled: !cloud.busy && !cloud.restoring,
                  isOn: canShare ? Binding(get: { cloud.enabled }, set: { cloud.setEnabled($0) }) : nil) {
                AppTabRouter.shared.openAccount()
            }
        ])
    }

    private func loadHosts() async {
        do {
            hosts = try await SSHWorkspaceHTTPClient().listConnections().connections
            hostError = nil
        } catch { hostError = error.localizedDescription }
    }

    private func pairingSheet(_ invite: ClientDeviceInvite) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(L10n("局域网配对")).font(.title3.bold())
            ScrollView {
                DevicePairingQRCodeView(invite: invite).id(invite.pairingId)
                DisclosureGroup(L10n("一次性配对信息（请勿公开分享）")) {
                    Text("服务器标识：\(invite.serverId)").textSelection(.enabled)
                    Text("申请 ID：\(invite.pairingId)").textSelection(.enabled)
                    Text("配对密钥：\(invite.pairingSecret)").textSelection(.enabled)
                    Text("有效期至 \(Date(timeIntervalSince1970: invite.expiresAt / 1000).formatted(date: .omitted, time: .standard))")
                    Text(L10n("请只扫描你自己的 Mac 显示的二维码，并核对待批准设备。"))
                        .foregroundStyle(.secondary)
                }.font(.caption)
            }
            HStack {
                if inventory?.state == "ready" {
                    Button(L10n("关闭局域网接入")) {
                        self.invite = nil
                        Task { await configure("disable") }
                    }.buttonStyle(.corptieAction).disabled(busy)
                }
                Spacer()
                Button(L10n("Done")) { self.invite = nil }
                    .buttonStyle(.corptieAction)
                    .keyboardShortcut(.cancelAction)
            }
        }
        .padding(20)
        .frame(width: 430, height: 550)
    }

    private func perform(_ operation: (String) async throws -> Void) async {
        guard !busy else { return }
        guard let root = backendClient.settings?.dataRoot, !root.isEmpty else {
            message = "等待后端设置加载。"; return
        }
        operationRevision += 1
        busy = true
        defer { busy = false }
        do { try await operation(root); message = nil }
        catch {
            invite = nil
            if (error as NSError).code == NSFileReadNoSuchFileError {
                message = "设备管理尚未就绪。请稍后刷新；只读预览模式不提供设备接入。"
            } else {
                message = "操作未完成，请刷新后重试。若持续失败，请检查后端是否在线。"
            }
        }
    }
    private func refresh() async {
        await perform { root in
            inventory = try JSONDecoder().decode(ClientDeviceInventory.self,
                from: await LocalDeviceAdminClient.request(dataRoot: root))
        }
    }
    private var statusText: String {
        switch inventory?.state {
        case "disabled": return "尚未开启 · 无需手动配置证书"
        case "starting": return "正在准备安全连接…"
        case "initializing": return "后端正在准备设备管理，请稍后刷新。"
        case "preview": return "只读预览模式 · 设备接入已禁用，不会开启局域网监听。"
        case "ready": return inventory?.pending.isEmpty == false ? "等待批准设备" : "已开启 · 可以扫码配对"
        case "error":
            switch inventory?.errorCode {
            case "LOCAL_NETWORK_UNAVAILABLE": return "未找到局域网连接，请连接 Wi-Fi 或以太网后重试。"
            case "NETWORK_CHANGED": return "网络地址已变化，请恢复原网络或重新配置连接。"
            case "CERTIFICATE_EXPIRED": return "设备接入证书已过期，需要更新后重新配对。"
            case "EADDRINUSE": return "接入端口已被占用，请点击重试开启以选择可用端口。"
            default: return "接入服务启动失败，请重试。"
            }
        default: return inventory == nil ? "正在读取设备接入状态…" : "已开启（手动配置）"
        }
    }
    private func configure(_ action: String) async {
        invite = nil
        await perform { root in
            inventory = try JSONDecoder().decode(ClientDeviceInventory.self,
                from: await LocalDeviceAdminClient.request(dataRoot: root, action: action))
        }
        if message != nil {
            // An unsuccessful enable can leave a recoverable TLS or network error.
            if let root = backendClient.settings?.dataRoot,
               let data = try? await LocalDeviceAdminClient.request(dataRoot: root),
               let latest = try? JSONDecoder().decode(ClientDeviceInventory.self, from: data) {
                inventory = latest
            }
            return
        }
        if action != "disable", inventory?.state == "ready" { await generateInvite() }
    }
    private func generateInvite() async {
        await perform { root in
            invite = try JSONDecoder().decode(ClientDeviceInvite.self,
                from: await LocalDeviceAdminClient.request(dataRoot: root, action: "invite"))
        }
    }
    private func decide(_ id: String, approved: Bool) async {
        await perform { root in
            _ = try await LocalDeviceAdminClient.request(dataRoot: root, action: "approve", body: ["pairingId": id], approved: approved)
            inventory = try JSONDecoder().decode(ClientDeviceInventory.self, from: await LocalDeviceAdminClient.request(dataRoot: root))
        }
    }
    private func revoke(_ id: String) async {
        await perform { root in
            _ = try await LocalDeviceAdminClient.request(dataRoot: root, action: "revoke", body: ["deviceId": id])
            inventory = try JSONDecoder().decode(ClientDeviceInventory.self, from: await LocalDeviceAdminClient.request(dataRoot: root))
        }
    }
}

struct PairedDeviceRow<Actions: View>: View {
    let group: ClientDeviceInventory.DeviceGroup
    let sameName: Bool
    let icon: DeviceIcon?
    let busy: Bool
    let setRemoteAccess: @MainActor (Bool) -> Void
    @ViewBuilder let actions: () -> Actions

    var body: some View {
        let active = group.routes.contains { $0.activeRoute != nil }
        let status = active ? L10n("正在访问本机") : L10n("已授权")
        let detail = sameName ? status + " · " + String(group.id.prefix(8)) : status
        let device = ConnectedDeviceRow(group.name, status: detail,
            badge: DeviceBadge(id: group.id, icon: icon), routes: group.routes.flatMap(\.connectionRoutes),
            state: active ? .online : nil, direction: .incoming, actions: actions)
        let access = accessControl

        ViewThatFits(in: .horizontal) {
            HStack(spacing: 12) {
                device
                access
            }
            VStack(alignment: .trailing, spacing: 6) {
                device
                access
            }
        }
    }

    private var accessControl: some View {
        let title = L10n("操作其他设备")
        // A grouped Form reserves row-wide spacing between a Toggle's label and switch.
        return HStack(spacing: 6) {
            Text(title).accessibilityHidden(true)
            Toggle(title, isOn: Binding(
                get: { group.routes.contains { $0.remoteAccess == true } },
                set: setRemoteAccess
            ))
            .labelsHidden().toggleStyle(.switch).controlSize(.small)
            .accessibilityLabel(L10nFormat("允许 %@ 操作其他设备", group.name))
        }
        .fixedSize()
        .disabled(busy)
    }
}

struct SavedSSHDeviceRow: View {
    let host: SSHConnectionResource
    let mutual: Bool
    @ObservedObject var directory: DesktopProjectDirectory
    @State var upgrade = BackendUpgradeController()
    let manage: () -> Void
    @State private var details = false
    @State private var testing: Task<Void, Never>?
    @State private var lastTest: String?

    private var page: DesktopProjectDirectory.Page? { directory.pages[host.id] }

    var body: some View {
        let status = directory.sshStatus(host)
        let connected = status.state == .online
        let connecting = status.state == .connecting
        let stopped = upgrade.stopped && !connected
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                ConnectedDeviceRow(host.label, status: stopped ? L10n("后端已停止") : status.text,
                    badge: DeviceBadge(id: host.id, icon: SSHDeviceIcons.shared.icon(for: host)),
                    route: .ssh, state: stopped ? nil : status.state,
                    direction: mutual ? .mutual : .outgoing) {
                    Button(L10n("设备详情")) { details.toggle() }
                    Button(L10n("管理 SSH 连接…"), action: manage)
                    if !connected && !connecting && directory.intent(host) == .automatic {
                        Button(L10n("停止自动连接")) { directory.disconnect(host) }
                    }
                }
                if stopped && upgrade.canStart {
                    Button {
                        details = true
                        upgrade.startBackend(host)
                    } label: {
                        Image(systemName: "play.fill")
                    }
                    .buttonStyle(.corptiePrimary)
                    .accessibilityLabel(L10nFormat("启动 %@ 的后端", host.label))
                    .help(L10n("启动后端"))
                }
                if !upgrade.installing && !upgrade.confirming {
                    HStack(spacing: 6) {
                        Button(L10n("升级后端")) {
                            details = true
                            upgrade.requestUpgrade(host)
                        }
                        .buttonStyle(.corptieAction)
                        .accessibilityIdentifier("backend-upgrade-request")
                        ForceBackendUpgradeButton {
                            details = true
                            upgrade.requestUpgrade(host, policy: .interruptAll)
                        }
                    }
                    .disabled(testing != nil || upgrade.checking)
                }
                if connected || connecting {
                    Button(connected ? L10n("断开连接") : L10n("取消连接")) { directory.disconnect(host) }
                        .buttonStyle(.corptieAction)
                } else {
                    Button(page?.error == nil ? L10n("连接") : L10n("重试")) {
                        Task {
                            if !directory.hosts.contains(where: { $0.hasSameAccess(as: .configured(host)) }) {
                                await directory.discover(loadProjects: false)
                            }
                            await directory.connect(host)
                        }
                    }.buttonStyle(.corptiePrimary)
                }
            }
            if details {
                if !stopped, let reason = page?.error ?? directory.discoveryError {
                    Text(reason).font(.caption).foregroundStyle(.secondary)
                }
                HStack {
                    Text(lastTest ?? L10n("尚未测试")).font(.caption).foregroundStyle(.secondary)
                    Spacer()
                    Button(L10n("测试连接")) { test() }
                        .buttonStyle(.corptieAction)
                        .disabled(testing != nil || upgrade.checking || upgrade.installing || upgrade.confirming)
                        .accessibilityLabel(L10nFormat("测试与 %@ 的连接", host.label))
                }
            }
            if details || upgrade.installing || upgrade.confirming {
                BackendUpgradeControls(host: host, upgrade: upgrade)
            }
        }
        .alert(L10nFormat("强制升级 %@ 的后端？", host.label), isPresented: Binding(
            get: { upgrade.forceConfirmation != nil }, set: { if !$0 { upgrade.forceConfirmation = nil } }
        ), presenting: upgrade.forceConfirmation) { target in
            Button(L10n("取消"), role: .cancel) {}
            Button(L10n("强制升级"), role: .destructive) { upgrade.force(host, target: target) }
        } message: { _ in
            Text(upgrade.version + "\n" + upgrade.forceWarning)
        }
        .onAppear {
            if let active = BackendUpgradeController.active(for: host) { upgrade = active }
            else { upgrade.resume(host) }
        }
        .onChange(of: connected) { _, online in
            if online { upgrade.invalidateStoppedInspection() }
        }
        .onChange(of: upgrade.installing) { _, inProgress in
            if inProgress { lastTest = nil }
        }
        .onDisappear { testing?.cancel(); testing = nil; upgrade.dismissConfirmation() }
    }

    private func test() {
        guard testing == nil else { return }
        upgrade.invalidateStoppedInspection()
        testing = Task { @MainActor in
            let result: String
            do {
                let health = try await SSHWorkspaceHTTPClient().checkHost(host.id)
                guard !Task.isCancelled else { return }
                result = health.message
                if !health.serviceDetected { upgrade.check(host, statusOnly: true) }
            } catch { result = error.localizedDescription }
            guard !Task.isCancelled else { return }
            lastTest = L10n("上次测试") + " · " + Date.now.formatted(date: .abbreviated, time: .shortened) + " · " + result
            testing = nil
        }
    }
}
