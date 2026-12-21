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
        var deviceIcon: DeviceIcon? = nil
        let hostId: String
        let deviceId: String
        let name: String
    }
    struct IncomingGrant: Decodable {
        let gatewayId: String
        let deviceId: String
        let expires: Double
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
            if action?.hasPrefix("backend-") == true {
                request.setValue("desktop", forHTTPHeaderField: "X-Corptie-Local-Client")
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
    @State private var inventory: ClientDeviceInventory? {
        didSet {
            for host in inventory?.hostShares ?? [] {
                SSHDeviceIcons.shared.update(host.deviceIcon, connectionID: host.connectionId)
            }
        }
    }
    @State private var invite: ClientDeviceInvite?
    @State private var busy = false
    @State private var message: String?
    @State private var confirmation: Action?
    @StateObject private var cloud = CloudRemoteAccessController.shared
    @ObservedObject private var accountProfile = AccountProfileStore.shared
    @State private var cloudRevocation: CloudDevice?
    @State private var deletion: ClientDeviceInventory.Device?
    private struct Action: Identifiable {
        let id: String
        let name: String
        let revoke: Bool
    }

    @State private var showSharing = false
    private enum Destination: Hashable {
        case cloud, lan, pending(String)
    }
    @State private var destination: Destination?
    @State private var hosts: [SSHConnectionResource] = []
    private struct ShareTarget: Identifiable {
        let device: ClientDeviceInventory.Device
        let host: SSHConnectionResource
        var id: String { device.id + host.id }
    }
    @State private var shareTarget: ShareTarget?
    @State private var workspaceAccess = true
    @State private var hostCode = ""
    @State private var localReadInvite: String?
    @State private var hostError: String?
    @State private var showRegistrations = false
    @State private var showAdd = false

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
                HStack {
                    ConnectedDeviceRow(Host.current().localizedName ?? "Mac", status: L10n("本机"),
                        badge: DeviceBadge(id: "local", icon: .local), hasActions: false) { EmptyView() }
                    Button(L10n("本机共享")) { showSharing = true; destination = .lan }
                        .buttonStyle(.corptieAction)
                }
                ForEach(groups) { group in
                    let route = group.routes.compactMap { $0.activeRoute.flatMap(DeviceConnectionRoute.init(rawValue:)) }.first
                    let status = route == nil ? L10n("已授权") : L10n("正在访问本机")
                    let sameName = (names[group.name]?.count ?? 0) > 1
                    let detail = sameName ? status + " · " + String(group.id.prefix(8)) : status
                    ConnectedDeviceRow(group.name, status: detail,
                                       badge: DeviceBadge(id: group.id, icon: group.routes.lazy.compactMap(\.deviceIcon).first ?? .computer),
                                       routes: route.map { [$0] } ?? group.routes.flatMap(\.connectionRoutes),
                                       state: route == nil ? nil : .online, direction: .incoming) {
                        if group.routes.count == 1 {
                            deviceActions(group.routes[0])
                        } else {
                            ForEach(group.routes, id: \.id) { device in
                                Menu((device.authSource == "cloud_account" ? "Cloud" : L10n("局域网配对")) + " · " + String(device.id.prefix(8))) {
                                    deviceActions(device)
                                }
                            }
                        }
                    }
                }
                ForEach(hosts) { host in
                    SavedSSHDeviceRow(host: host, mutual: hasReverseGrant(host)) {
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
                if inventory == nil, let message { Text(message).foregroundStyle(.secondary) }
                if showAdd { additionButtons }
            } header: {
                HStack {
                    Text(L10n("我的设备"))
                    Spacer()
                    Button { showAdd.toggle() } label: {
                        Label(showAdd ? L10n("收起") : L10n("添加设备"), systemImage: showAdd ? "chevron.up" : "plus")
                    }.buttonStyle(.corptieAction)
                }
            }
            .sheet(item: $shareTarget) { target in
                VStack(alignment: .leading, spacing: 12) {
                    Text(L10nFormat("允许 %@ 通过本机访问 %@", target.device.name, target.host.label))
                    CorptiePicker(L10n("访问权限"), selection: $workspaceAccess) {
                        Text(L10n("项目与会话")).tag(true)
                        Text(L10n("只读")).tag(false)
                    }
                    if workspaceAccess {
                        Text(L10n("允许此设备在目标主机浏览目录、创建项目、操作会话及发送消息。使用已保存的 SSH 身份授权。"))
                            .font(.caption).foregroundStyle(.secondary)
                    } else {
                        SecureField(L10n("目标主机签发的只读授权码"), text: $hostCode)
                    }
                    HStack {
                        Button(L10n("取消")) { shareTarget = nil; hostCode = "" }.buttonStyle(.corptieInline)
                        Button(L10n("授权")) {
                            let code = workspaceAccess ? nil : hostCode.trimmingCharacters(in: .whitespacesAndNewlines)
                            shareTarget = nil
                            hostCode = ""
                            Task { await updateShare(target, code: code) }
                        }.buttonStyle(.corptieAction).disabled(!workspaceAccess && hostCode.isEmpty)
                    }
                }.padding().frame(minWidth: 340)
            }
            .task { await loadHosts() }
            DisclosureGroup(L10n("本机共享"), isExpanded: $showSharing) {
                Button(L10n("生成本机只读转接授权码")) {
                    Task {
                        await perform { root in
                            struct Invite: Decodable { let code: String }
                            let data = try await LocalDeviceAdminClient.request(dataRoot: root, action: "host-read-invite")
                            localReadInvite = try JSONDecoder().decode(Invite.self, from: data).code
                        }
                    }
                }
                .corptieFormRow()
                ForEach(inventory?.incomingHostGrants ?? [], id: \.id) { grant in
                    LabeledContent(L10n("已授权的转接设备")) {
                        VStack(alignment: .trailing) {
                            Text(grant.deviceName ?? grant.deviceId).font(.caption).textSelection(.enabled)
                            Text((grant.scope == "workspace" ? "项目与会话" : "只读") + " · 经由 " + (grant.gatewayName ?? grant.gatewayId)).font(.caption).foregroundStyle(.secondary)
                            Button(L10n("撤销访问"), role: .destructive) {
                                Task {
                                    await perform { root in
                                        _ = try await LocalDeviceAdminClient.request(dataRoot: root, action: "revoke-incoming-host",
                                            body: ["deviceId": grant.deviceId, "gatewayId": grant.gatewayId])
                                        inventory = try JSONDecoder().decode(ClientDeviceInventory.self,
                                            from: await LocalDeviceAdminClient.request(dataRoot: root))
                                    }
                                }
                            }
                            .buttonStyle(.corptieAction)
                        }
                    }
                }
                if let localReadInvite {
                    Text(localReadInvite).textSelection(.enabled)
                    Button(L10n("隐藏授权码")) { self.localReadInvite = nil }.corptieFormRow()
                }
                Section(L10n("通过互联网访问这台 Mac")) {
                    if cloud.signedIn {
                        Toggle(L10n("通过 Corptie Cloud 共享"), isOn: Binding(
                            get: { cloud.enabled }, set: { cloud.setEnabled($0) }
                        )).disabled(cloud.busy || cloud.restoring)
                            .id(Destination.cloud)
                        Text(cloud.status).font(.caption).foregroundStyle(.secondary)
                    } else {
                        Button(L10n("前往我的账号")) { AppTabRouter.shared.openAccount() }
                            .corptieFormRow()
                            .disabled(cloud.busy || cloud.restoring)
                    }
                }
                localSharing.disabled(busy)
                ProjectDirectorySettingsSection(chooseLocalDirectories: { LocalDirectoryPicker.choose(multiple: true) }) {
                    try await ClientSessionAPI(transport: DesktopSessionSync.authenticatedTransport())
                }
            }
            if cloud.signedIn {
                DisclosureGroup(L10n("账号登记与管理"), isExpanded: $showRegistrations) {
                    cloudDevices
                }
            }
            MacCredentialMigrationSection()
        }
        .formStyle(.grouped)
        .task(id: backendClient.settings?.dataRoot) {
            await refresh()
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(5)) } catch { return }
                guard !busy, invite == nil, let root = backendClient.settings?.dataRoot else { continue }
                if let data = try? await LocalDeviceAdminClient.request(dataRoot: root),
                   !Task.isCancelled, !busy, invite == nil,
                   let latest = try? JSONDecoder().decode(ClientDeviceInventory.self, from: data) {
                    inventory = latest
                }
            }
        }
        .task { await cloud.restore() }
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
        .alert(L10n("删除已撤销的设备？"), isPresented: Binding(
            get: { deletion != nil }, set: { if !$0 { deletion = nil } }
        )) {
            Button(L10n("取消"), role: .cancel) { deletion = nil }
            Button(L10n("删除"), role: .destructive) {
                guard let device = deletion else { return }
                deletion = nil
                Task { await deleteRevokedDevice(device.id) }
            }
        } message: {
            Text("\(deletion?.name ?? "")\n\(deletion?.id ?? "")\n仅删除本机已撤销的配对记录，不会恢复访问权限，也不会删除会话或消息。此操作不可撤销；再次接入需要重新授权。")
        }
    }

    private func hasReverseGrant(_ host: SSHConnectionResource) -> Bool {
        guard let target = inventory?.hostShares?.first(where: { $0.connectionId == host.id }) else { return false }
        return inventory?.incomingHostGrants?.contains {
            $0.gatewayId == target.hostId && $0.expires > Date().timeIntervalSince1970 * 1000
        } == true
    }

    private var additionButtons: some View {
        let action = inventory?.pairingAction ?? .unavailable
        let detail: String = switch action {
        case .enable: L10n("开启接入并显示二维码")
        case .invite: L10n("显示二维码供移动端扫描")
        case .troubleshoot: L10n("查看接入问题")
        case .unavailable:
            inventory?.state == "preview" ? L10n("只读预览，无法接入") :
                (message == nil ? L10n("正在准备设备接入…") : L10n("设备接入暂不可用"))
        }
        let cloudDetail = if cloud.restoring {
            L10n("正在恢复账号…")
        } else if !cloud.signedIn {
            L10n("先登录 Corptie Cloud")
        } else {
            cloud.enabled ? L10n("管理这台 Mac 的共享") : L10n("让同账号设备访问本机")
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
                case .troubleshoot:
                    showSharing = true
                    destination = .lan
                case .unavailable: break
                }
            },
            .init(.cloud, title: L10n("Cloud 共享"), detail: cloudDetail,
                  enabled: !cloud.busy && !cloud.restoring) {
                if cloud.signedIn {
                    showSharing = true
                    destination = .cloud
                } else {
                    AppTabRouter.shared.openAccount()
                }
            }
        ])
    }

    @ViewBuilder private func deviceActions(_ item: ClientDeviceInventory.Device) -> some View {
        if let createdAt = item.createdAt {
            Text("首次配对 " + Date(timeIntervalSince1970: createdAt / 1000).formatted(date: .abbreviated, time: .shortened))
        }
        if !hosts.isEmpty {
            Menu(L10n("管理访问")) {
                ForEach(hosts) { host in
                    Button(host.label) {
                        hostCode = ""
                        workspaceAccess = true
                        shareTarget = ShareTarget(device: item, host: host)
                    }
                }
            }
        }
        ForEach((inventory?.hostShares ?? []).filter { $0.deviceId == item.id }, id: \.hostId) { share in
            Button(L10nFormat("停止共享 %@", share.name)) {
                Task { await stopSharing(share) }
            }
        }
        Button(L10n("撤销本机访问…"), role: .destructive) {
            confirmation = Action(id: item.id, name: item.name, revoke: true)
        }
    }

    private func updateShare(_ target: ShareTarget, code: String?) async {
        await perform { root in
            var body = ["deviceId": target.device.id, "connectionId": target.host.id]
            if let code { body["code"] = code } else { body["scope"] = "workspace" }
            _ = try await LocalDeviceAdminClient.request(dataRoot: root, action: "share-host", body: body)
            inventory = try JSONDecoder().decode(ClientDeviceInventory.self, from: await LocalDeviceAdminClient.request(dataRoot: root))
        }
    }

    private func stopSharing(_ share: ClientDeviceInventory.HostShare) async {
        await perform { root in
            struct Result: Decodable { let targetConfirmed: Bool }
            let data = try await LocalDeviceAdminClient.request(dataRoot: root, action: "unshare-host",
                body: ["deviceId": share.deviceId, "hostId": share.hostId])
            let confirmed = try JSONDecoder().decode(Result.self, from: data).targetConfirmed
            hostError = confirmed ? nil : "本机已停止共享，目标主机尚未确认撤销。"
            inventory = try JSONDecoder().decode(ClientDeviceInventory.self, from: await LocalDeviceAdminClient.request(dataRoot: root))
        }
    }

    private func loadHosts() async {
        do {
            hosts = try await SSHWorkspaceHTTPClient().listConnections().connections
            hostError = nil
        } catch { hostError = error.localizedDescription }
    }

    private var cloudDevices: some View {
        let directory = cloud.accountDeviceDirectory
        return Section {
            if accountProfile.requiresProfileLogin || cloud.needsLogin {
                Button(L10n("登录已失效，前往我的账号")) { AppTabRouter.shared.openAccount() }.corptieFormRow()
            } else {
                HStack {
                    if let message = cloud.accountDirectory.message(hasRecords: directory.registrationCount > 0) {
                        Text(message).font(.callout).foregroundStyle(.secondary)
                    }
                    if cloud.accountDirectory == .registrationRequiresLogin {
                        Button(L10n("重新登录")) { AppTabRouter.shared.openAccount() }.buttonStyle(.corptieAction)
                    }
                    Spacer()
                    if cloud.busy || cloud.restoring { ProgressView().controlSize(.small) }
                    Button(L10n("刷新设备")) { Task { await cloud.refreshDeviceDirectory() } }
                        .buttonStyle(.corptieAction)
                        .disabled(cloud.busy || cloud.restoring)
                }
                CloudDeviceRows(directory) { device, duplicate in
                    CloudDeviceRow(device: device, isCurrentDevice: device.id == cloud.currentDeviceID,
                        hasDuplicateName: duplicate, busy: cloud.busy || cloud.restoring,
                        remove: { cloudRevocation = device })
                }
            }
        } header: {
            HStack {
                Text(L10n("账号设备"))
                if !accountProfile.requiresProfileLogin && !cloud.needsLogin &&
                    (directory.registrationCount > 0 || cloud.accountDirectory == .ready) {
                    Text("\(directory.registrationCount) 条登记").foregroundStyle(.secondary)
                }
            }
        }
    }

    @ViewBuilder private var localSharing: some View {
        Section(L10n("局域网配对")) {
            Text(L10n("让同一局域网内的设备访问这台 Mac。扫码申请并经你批准后，设备即可使用客户端提供的全部功能。"))
                .font(.callout).foregroundStyle(.secondary)
            Text(statusText).font(.callout).id(Destination.lan)
            HStack {
                if inventory?.state == "disabled" || inventory?.state == "error" {
                    Button(inventory?.state == "error" ? L10n("重试开启") : L10n("开启设备接入")) { Task { await configure("enable") } }
                        .buttonStyle(.corptiePrimary)
                } else if inventory?.state == "ready" || (inventory != nil && inventory?.state == nil) {
                    Button(L10n("配对新设备")) { Task { await generateInvite() } }.buttonStyle(.corptieAction)
                    if inventory?.state == "ready" {
                        Button(L10n("关闭接入")) { Task { await configure("disable") } }
                            .buttonStyle(.corptieAction)
                    }
                }
                Button(L10n("刷新")) { Task { await refresh() } }.buttonStyle(.corptieAction)
                if busy { ProgressView().controlSize(.small) }
            }
            if let message { Text(message).font(.callout).foregroundStyle(.secondary) }
            if inventory?.state == "error", ["NETWORK_CHANGED", "CERTIFICATE_EXPIRED"].contains(inventory?.errorCode ?? "") {
                Button(L10n("重新配置连接…")) { confirmReset = true }.corptieFormRow()
            }
        }
        if let inventory {
            let revoked = inventory.devices.filter(\.revoked)
            if !revoked.isEmpty {
                DisclosureGroup(L10n("已撤销的设备")) {
                    ForEach(revoked) { item in
                    ConnectedDeviceRow(item.name, status: "已撤销",
                                       badge: DeviceBadge(id: item.deviceKey ?? item.id, icon: item.deviceIcon ?? .computer),
                                       routes: item.connectionRoutes) {
                            Button(L10n("删除记录…"), role: .destructive) { deletion = item }
                        }
                    }
                }
            }
        }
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
        busy = true
        defer { busy = false }
        do { try await operation(root); message = nil }
        catch {
            inventory = nil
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
        await refresh()
        if action != "disable", inventory?.state == "ready" { await generateInvite() }
        if inventory?.state == "error" {
            showSharing = true
            destination = .lan
        }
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
    private func deleteRevokedDevice(_ id: String) async {
        await perform { root in
            _ = try await LocalDeviceAdminClient.request(dataRoot: root, action: "delete", body: ["deviceId": id])
            inventory = try JSONDecoder().decode(ClientDeviceInventory.self,
                from: await LocalDeviceAdminClient.request(dataRoot: root))
        }
    }
}

private struct SavedSSHDeviceRow: View {
    let host: SSHConnectionResource
    let mutual: Bool
    let manage: () -> Void
    @ObservedObject private var directory = AppStateStore.shared.deviceProjects
    @State private var details = false
    @State private var testing: Task<Void, Never>?
    @State private var lastTest: String?

    private var page: DesktopProjectDirectory.Page? { directory.pages[host.id] }

    var body: some View {
        let status = directory.sshStatus(host)
        let connected = status.state == .online
        let connecting = status.state == .connecting
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                ConnectedDeviceRow(host.label, status: status.text,
                    badge: DeviceBadge(id: host.id, icon: SSHDeviceIcons.shared.icon(for: host.id)),
                    route: .ssh, state: status.state,
                    direction: mutual ? .mutual : .outgoing) {
                    Button(L10n("设备详情")) { details.toggle() }
                    Button(L10n("管理 SSH 连接…"), action: manage)
                    if !connected && !connecting && directory.intent(host) == .automatic {
                        Button(L10n("停止自动连接")) { directory.disconnect(host) }
                    }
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
                if let reason = page?.error ?? directory.discoveryError {
                    Text(reason).font(.caption).foregroundStyle(.secondary)
                }
                HStack {
                    Text(lastTest ?? L10n("尚未测试")).font(.caption).foregroundStyle(.secondary)
                    Spacer()
                    Button(L10n("测试连接")) { test() }
                        .buttonStyle(.corptieAction).disabled(testing != nil)
                        .accessibilityLabel(L10nFormat("测试与 %@ 的连接", host.label))
                }
                BackendUpgradeControls(host: host)
            }
        }
        .onDisappear { testing?.cancel(); testing = nil }
    }

    private func test() {
        guard testing == nil else { return }
        testing = Task { @MainActor in
            let result: String
            do { result = try await SSHWorkspaceHTTPClient().checkHost(host.id) }
            catch { result = error.localizedDescription }
            guard !Task.isCancelled else { return }
            lastTest = L10n("上次测试") + " · " + Date.now.formatted(date: .abbreviated, time: .shortened) + " · " + result
            testing = nil
        }
    }
}
