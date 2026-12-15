import SwiftUI
import CorptieClientCore
import CorptieConversation

struct ClientDeviceInventory: Decodable {
    let state: String?
    let address: String?
    let errorCode: String?
    struct Device: Decodable, Identifiable {
        let id: String
        let name: String
        let revoked: Bool
        let activeRoute: String?
        let deviceKey: String?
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

struct ClientDeviceInvite: Decodable {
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
    @State private var inventory: ClientDeviceInventory?
    @State private var invite: ClientDeviceInvite?
    @State private var busy = false
    @State private var message: String?
    @State private var confirmation: Action?
    @StateObject private var cloud = CloudRemoteAccessController.shared
    @State private var cloudRevocation: CloudDevice?
    @State private var deletion: ClientDeviceInventory.Device?
    private struct Action: Identifiable {
        let id: String
        let name: String
        let revoke: Bool
    }

    @State private var showSharing = false
    @State private var showAccount = false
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

    var body: some View {
        Form {
            if let inventory, !inventory.pending.isEmpty {
                Section("待批准") {
                    ForEach(inventory.pending) { item in
                        HStack {
                            VStack(alignment: .leading) {
                                Text(item.name)
                                Text(item.pairingId).font(.caption).foregroundStyle(.secondary)
                            }
                            Spacer()
                            Button("拒绝") { Task { await decide(item.pairingId, approved: false) } }
                                .buttonStyle(.corptieAction)
                            Button("批准") { confirmation = Action(id: item.pairingId, name: item.name, revoke: false) }
                                .buttonStyle(.corptieAction)
                        }
                    }
                }
            }
            Section {
                ForEach(inventory?.pairedDevices ?? []) { group in
                    let route = group.routes.compactMap { $0.activeRoute.flatMap(DeviceConnectionRoute.init(rawValue:)) }.first
                    let status = route == nil ? "已离线" : "已连接"
                    let sameName = inventory?.pairedDevices.contains { $0.id != group.id && $0.name == group.name } == true
                    let detail = sameName ? status + " · " + String(group.id.prefix(8)) : status
                    ConnectedDeviceRow(group.name, status: detail, routes: group.routes.flatMap(\.connectionRoutes), state: route == nil ? .offline : .online) {
                        if group.routes.count == 1 {
                            deviceActions(group.routes[0])
                        } else {
                            ForEach(group.routes, id: \.id) { device in
                                Menu((device.authSource == "cloud_account" ? "Cloud" : "局域网配对") + " · " + String(device.id.prefix(8))) {
                                    deviceActions(device)
                                }
                            }
                        }
                    }
                }
                ForEach(hosts) { host in
                    SavedSSHDeviceRow(host: host) {
                        selectedSSHConnection = host.connectionId
                        showHostSetup = true
                    }
                    .id(host.hostIdentity)
                }
                if let inventory, hosts.isEmpty, inventory.devices.allSatisfy(\.revoked) {
                    Text("暂无已配对设备").foregroundStyle(.secondary)
                }
                Menu("连接新设备") {
                    Button("通过 SSH 添加…") { selectedSSHConnection = nil; showHostSetup = true }
                    Button("局域网配对…") {
                        showSharing = true
                        Task {
                            if inventory?.state == "disabled" { await configure("enable") }
                            else if inventory?.state == "ready" { await generateInvite() }
                        }
                    }
                    Button("通过 Cloud 账号连接…") { showAccount = true }
                }
                .corptieMenuStyle()
                .sheet(isPresented: $showHostSetup, onDismiss: { Task { await loadHosts() } }) {
                    SSHWorkspaceSetupView(workspaceId: .constant(nil), hostSetup: true, initialConnection: selectedSSHConnection)
                }
                if let hostError { Text(hostError).foregroundStyle(.secondary) }
                if inventory == nil, let message { Text(message).foregroundStyle(.secondary) }
            } header: { Text("设备") }
            .sheet(item: $shareTarget) { target in
                VStack(alignment: .leading, spacing: 12) {
                    Text("将 " + target.host.label + " 共享给 " + target.device.name)
                    CorptiePicker("访问权限", selection: $workspaceAccess) {
                        Text("项目与会话").tag(true)
                        Text("只读").tag(false)
                    }
                    if workspaceAccess {
                        Text("允许此设备在目标主机浏览目录、创建项目、操作会话及发送消息。使用已保存的 SSH 身份授权。")
                            .font(.caption).foregroundStyle(.secondary)
                    } else {
                        SecureField("目标主机签发的只读授权码", text: $hostCode)
                    }
                    HStack {
                        Button("取消") { shareTarget = nil; hostCode = "" }.buttonStyle(.corptieInline)
                        Button("授权") {
                            let code = workspaceAccess ? nil : hostCode.trimmingCharacters(in: .whitespacesAndNewlines)
                            shareTarget = nil
                            hostCode = ""
                            Task { await updateShare(target, code: code) }
                        }.buttonStyle(.corptieAction).disabled(!workspaceAccess && hostCode.isEmpty)
                    }
                }.padding().frame(minWidth: 340)
            }
            .task { await loadHosts() }
            DisclosureGroup("本机共享", isExpanded: $showSharing) {
                Button("生成本机只读转接授权码") {
                    Task {
                        await perform { root in
                            struct Invite: Decodable { let code: String }
                            let data = try await LocalDeviceAdminClient.request(dataRoot: root, action: "host-read-invite")
                            localReadInvite = try JSONDecoder().decode(Invite.self, from: data).code
                        }
                    }
                }
                .buttonStyle(.corptieAction)
                ForEach(inventory?.incomingHostGrants ?? [], id: \.id) { grant in
                    LabeledContent("已授权的转接设备") {
                        VStack(alignment: .trailing) {
                            Text(grant.deviceName ?? grant.deviceId).font(.caption).textSelection(.enabled)
                            Text((grant.scope == "workspace" ? "项目与会话" : "只读") + " · 经由 " + (grant.gatewayName ?? grant.gatewayId)).font(.caption).foregroundStyle(.secondary)
                            Button("撤销访问", role: .destructive) {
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
                    Button("隐藏授权码") { self.localReadInvite = nil }.buttonStyle(.corptieAction)
                }
                Section("通过互联网访问这台 Mac") {
                    if cloud.signedIn {
                        Toggle("通过 Corptie Cloud 共享", isOn: Binding(
                            get: { cloud.enabled }, set: { cloud.setEnabled($0) }
                        )).disabled(cloud.busy || cloud.restoring)
                        Text(cloud.status).font(.caption).foregroundStyle(.secondary)
                    } else {
                        Button("登录 Corptie Cloud…") { Task { await cloud.signIn() } }
                            .buttonStyle(.corptieAction)
                            .disabled(cloud.busy || cloud.restoring)
                    }
                }
                localSharing.disabled(busy)
                ProjectDirectorySettingsSection(chooseLocalDirectories: { LocalDirectoryPicker.choose(multiple: true) }) {
                    try await ClientSessionAPI(transport: DesktopSessionSync.authenticatedTransport())
                }
            }
            DisclosureGroup("Cloud 账号与设备", isExpanded: $showAccount) {
                cloudAccount
                MacCredentialMigrationSection()
            }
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
            }
        }
        .onDisappear { invite = nil }
        .alert("重新配置设备连接？", isPresented: $confirmReset) {
            Button("取消", role: .cancel) { }
            Button("重新配置", role: .destructive) { Task { await configure("reset") } }
        } message: {
            Text("将更新本机证书并撤销已配对设备。手机和 iPad 需要重新扫码配对；不会删除工作或会话。")
        }
        .alert(confirmation?.revoke == true ? "撤销设备访问？" : "批准设备访问？",
               isPresented: Binding(get: { confirmation != nil }, set: { if !$0 { confirmation = nil } })) {
            if let action = confirmation {
                Button("取消", role: .cancel) { confirmation = nil }
                Button(action.revoke ? "撤销" : "批准") {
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
        .alert("移除 Cloud 设备？", isPresented: Binding(
            get: { cloudRevocation != nil }, set: { if !$0 { cloudRevocation = nil } }
        ), presenting: cloudRevocation) { device in
            Button("取消", role: .cancel) { cloudRevocation = nil }
            Button("移除设备", role: .destructive) {
                cloudRevocation = nil
                Task { await cloud.revoke(device) }
            }
        } message: { device in
            CloudDeviceRemovalMessage(device: device)
        }
        .alert("删除已撤销的设备？", isPresented: Binding(
            get: { deletion != nil }, set: { if !$0 { deletion = nil } }
        )) {
            Button("取消", role: .cancel) { deletion = nil }
            Button("删除", role: .destructive) {
                guard let device = deletion else { return }
                deletion = nil
                Task { await deleteRevokedDevice(device.id) }
            }
        } message: {
            Text("\(deletion?.name ?? "")\n\(deletion?.id ?? "")\n仅删除本机已撤销的配对记录，不会恢复访问权限，也不会删除会话或消息。此操作不可撤销；再次接入需要重新授权。")
        }
    }

    @ViewBuilder private func deviceActions(_ item: ClientDeviceInventory.Device) -> some View {
        if let createdAt = item.createdAt {
            Text("首次配对 " + Date(timeIntervalSince1970: createdAt / 1000).formatted(date: .abbreviated, time: .shortened))
        }
        if !hosts.isEmpty {
            Menu("共享主机…") {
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
            Button("停止共享 " + share.name) {
                Task { await stopSharing(share) }
            }
        }
        Button("撤销本机访问…", role: .destructive) {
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

    @ViewBuilder private var cloudAccount: some View {
        Section {
            Label {
                VStack(alignment: .leading, spacing: 3) {
                    Text(cloud.signedIn ? "已登录 Corptie Cloud" : "尚未登录 Corptie Cloud")
                        .font(.headline)
                    Text(cloud.status)
                        .font(.callout)
                        .foregroundStyle(.secondary)
                }
            } icon: {
                Image(systemName: cloud.connected ? "checkmark.icloud.fill" : "person.crop.circle")
                    .foregroundStyle(cloud.connected ? .green : .secondary)
            }
            .accessibilityElement(children: .combine)
            if cloud.restoring {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text("正在恢复账号…").foregroundStyle(.secondary)
                }
            }
            HStack {
                if cloud.signedIn {
                    Button("刷新设备") { Task { await cloud.refreshDeviceDirectory() } }
                        .buttonStyle(.corptieAction)
                        .disabled(cloud.busy || cloud.restoring)
                    Button("退出账号", role: .destructive) { Task { await cloud.signOut() } }
                        .buttonStyle(.corptieAction)
                } else {
                    Button("登录 Corptie Cloud") { Task { await cloud.signIn() } }
                        .buttonStyle(.corptiePrimary)
                        .disabled(cloud.restoring)
                }
                if cloud.busy { ProgressView().controlSize(.small) }
            }
            if cloud.signedIn {
                let activeDevices = cloud.devices.filter { $0.revokedAt == nil }
                if activeDevices.isEmpty {
                    Text("暂无已注册设备").foregroundStyle(.secondary)
                } else {
                    ForEach(activeDevices) { device in
                        CloudDeviceRow(device: device, isCurrentDevice: device.id == cloud.currentDeviceID,
                            hasDuplicateName: activeDevices.filter {
                                $0.kind == device.kind && $0.displayName == device.displayName
                            }.count > 1,
                            busy: cloud.busy || cloud.restoring, remove: { cloudRevocation = device })
                    }
                }
            }
        } header: {
            Text("Corptie 账号")
        }
    }

    @ViewBuilder private var localSharing: some View {
        Section("局域网配对") {
            Text("让同一局域网内的设备访问这台 Mac。扫码申请并经你批准后，设备即可使用客户端提供的全部功能。")
                .font(.callout).foregroundStyle(.secondary)
            Text(statusText).font(.callout)
            HStack {
                if inventory?.state == "disabled" || inventory?.state == "error" {
                    Button(inventory?.state == "error" ? "重试开启" : "开启设备接入") { Task { await configure("enable") } }
                        .buttonStyle(.corptiePrimary)
                } else if inventory?.state == "ready" || (inventory != nil && inventory?.state == nil) {
                    Button("配对新设备") { Task { await generateInvite() } }.buttonStyle(.corptieAction)
                    if inventory?.state == "ready" {
                        Button("关闭接入") { Task { await configure("disable") } }
                            .buttonStyle(.corptieAction)
                    }
                }
                Button("刷新") { Task { await refresh() } }.buttonStyle(.corptieAction)
                if busy { ProgressView().controlSize(.small) }
            }
            if let message { Text(message).font(.callout).foregroundStyle(.secondary) }
            if inventory?.state == "error", ["NETWORK_CHANGED", "CERTIFICATE_EXPIRED"].contains(inventory?.errorCode ?? "") {
                Button("重新配置连接…") { confirmReset = true }.buttonStyle(.corptieAction)
            }
            if let invite {
                DevicePairingQRCodeView(invite: invite).id(invite.pairingId)
                DisclosureGroup("一次性配对信息（请勿公开分享）") {
                    Text("服务器标识：\(invite.serverId)").textSelection(.enabled)
                    Text("申请 ID：\(invite.pairingId)").textSelection(.enabled)
                    Text("配对密钥：\(invite.pairingSecret)").textSelection(.enabled)
                    Text("有效期至 \(Date(timeIntervalSince1970: invite.expiresAt / 1000).formatted(date: .omitted, time: .standard))")
                    Text("请只扫描你自己的 Mac 显示的二维码，并核对待批准设备。")
                        .foregroundStyle(.secondary)
                }.font(.caption)
            }
        }
        if let inventory {
            let revoked = inventory.devices.filter(\.revoked)
            if !revoked.isEmpty {
                DisclosureGroup("已撤销的设备") {
                    ForEach(revoked) { item in
                        ConnectedDeviceRow(item.name, status: "已撤销", routes: item.connectionRoutes) {
                            Button("删除记录…", role: .destructive) { deletion = item }
                        }
                    }
                }
            }
        }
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
    let manage: () -> Void
    @State private var operation: Task<Void, Never>?
    @State private var status = L10n("已保存 · 未测试")
    @State private var state: DeviceConnectionState?

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                ConnectedDeviceRow(host.label, status: status, route: .ssh, state: state) {
                    Button("管理 SSH 连接…", action: manage)
                }
                Button("测试连接") {
                    guard operation == nil else { return }
                    state = .connecting
                    status = L10n("正在连接")
                    operation = Task { @MainActor in
                        do {
                            let result = try await SSHWorkspaceHTTPClient().checkHost(host.id)
                            guard !Task.isCancelled else { return }
                            status = L10n("上次测试") + " · " + result
                            state = .online
                        } catch {
                            guard !Task.isCancelled else { return }
                            status = error.localizedDescription
                            state = .offline
                        }
                        operation = nil
                    }
                }
                .buttonStyle(.corptieAction)
                .disabled(operation != nil)
                .accessibilityLabel("测试与 \(host.label) 的连接")
            }
            BackendUpgradeControls(host: host)
        }
        .onDisappear {
            if operation != nil {
                operation?.cancel()
                operation = nil
                state = nil
                status = L10n("已保存 · 未测试")
            }
        }
    }
}
