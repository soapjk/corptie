import SwiftUI
import CorptieClientCore

public enum DeviceConnectionRoute: String, CaseIterable, Sendable {
    case ssh, cloud, lan, relay

    public var name: String {
        switch self {
        case .relay: "经主机转接"
        case .ssh: "SSH"
        case .cloud: "Cloud"
        case .lan: "局域网"
        }
    }

    var tint: Color {
        switch self {
        case .relay: .purple
        case .ssh: .indigo
        case .cloud: .blue
        case .lan: .teal
        }
    }

    var icon: String {
        switch self {
        case .relay: "point.3.connected.trianglepath.dotted"
        case .ssh: "terminal"
        case .cloud: "icloud"
        case .lan: "network"
        }
    }

    @MainActor public var indicator: some View {
        Image(systemName: icon).font(.callout).foregroundStyle(tint).fixedSize()
            .accessibilityLabel(Text(label, bundle: .module)).help(Text(label, bundle: .module))
    }

    var label: LocalizedStringKey {
        switch self {
        case .relay: "经主机转接"
        case .ssh: "SSH"
        case .cloud: "Corptie Cloud"
        case .lan: "局域网"
        }
    }
}

public enum DeviceConnectionState: Sendable {
    case online, offline, connecting

    var tint: Color {
        switch self {
        case .online: .green
        case .offline: .orange
        case .connecting: .blue
        }
    }

    var symbol: String {
        switch self {
        case .online: "checkmark.circle.fill"
        case .offline: "wifi.slash"
        case .connecting: "arrow.triangle.2.circlepath"
        }
    }

    @MainActor public var indicator: some View {
        Image(systemName: symbol).foregroundStyle(tint)
            .accessibilityLabel(Text(label, bundle: .module)).help(Text(label, bundle: .module))
    }

    var label: LocalizedStringKey {
        switch self {
        case .online: "已连接"
        case .offline: "连接已离线"
        case .connecting: "正在连接"
        }
    }
}

/// Route icons describe known paths. The status separately describes connectivity.
public struct ConnectedDeviceRow<Actions: View>: View {
    private let badge: DeviceBadge?
    private let name: String
    private let status: String
    private let state: DeviceConnectionState?
    private let routes: [DeviceConnectionRoute]
    private let actions: Actions
    private let connect: (() -> Void)?
    private let hasActions: Bool
    private let statusBadge: String?
    private let direction: DeviceAccessDirection?

    public init(_ name: String, status: String, badge: DeviceBadge? = nil, route: DeviceConnectionRoute? = nil,
                state: DeviceConnectionState? = nil, hasActions: Bool = true, statusBadge: String? = nil, direction: DeviceAccessDirection? = nil, connect: (() -> Void)? = nil, @ViewBuilder actions: () -> Actions) {
        self.init(name, status: status, badge: badge, routes: route.map { [$0] } ?? [], state: state, hasActions: hasActions, statusBadge: statusBadge, direction: direction, connect: connect, actions: actions)
    }

    public init(_ name: String, status: String, badge: DeviceBadge? = nil, routes: [DeviceConnectionRoute],
                state: DeviceConnectionState? = nil, hasActions: Bool = true, statusBadge: String? = nil, direction: DeviceAccessDirection? = nil, connect: (() -> Void)? = nil, @ViewBuilder actions: () -> Actions) {
        self.direction = direction
        self.badge = badge
        self.name = name
        self.status = status
        self.state = state
        self.routes = DeviceConnectionRoute.allCases.filter(routes.contains)
        self.hasActions = hasActions
        self.statusBadge = statusBadge
        self.connect = connect
        self.actions = actions()
    }

    private var identity: some View {
        HStack(spacing: 6) {
            badge
            if let connect {
                Button(action: connect) { Text(name).lineLimit(1).truncationMode(.middle) }
                    .buttonStyle(.corptieInline)
                    .accessibilityLabel(Text("连接 \(name)", bundle: .module))
            } else {
                Text(name).lineLimit(1).truncationMode(.middle)
            }
            if let direction { DeviceAccessIndicator(direction, name: name) }
            if let badge = statusBadge {
                Text(badge).font(.caption).foregroundStyle(.secondary).fixedSize()
                    .padding(.horizontal, 6).padding(.vertical, 2)
                    .background(.quaternary, in: RoundedRectangle(cornerRadius: 5))
            }
            ForEach(routes, id: \.rawValue) { route in
                route.indicator
            }
        }
    }

    private var detail: some View {
        HStack(spacing: 4) {
            if let state {
                state.indicator
            }
            Text(status)
        }.font(.caption).foregroundStyle(.secondary)
            .accessibilityElement(children: .combine)
    }

    public var body: some View {
        HStack {
            ViewThatFits(in: .horizontal) {
                HStack {
                    identity.fixedSize(horizontal: true, vertical: false)
                    Spacer(minLength: 8)
                    detail.fixedSize(horizontal: true, vertical: false)
                }
                VStack(alignment: .leading, spacing: 4) {
                    identity
                    detail
                }.frame(maxWidth: .infinity, alignment: .leading)
            }
            if hasActions {
                Menu { actions } label: { Image(systemName: "ellipsis.circle") }.corptieIconMenuStyle()
                    .menuIndicator(.hidden)
                    .accessibilityLabel(Text("管理设备 \(name)", bundle: .module))
            }
        }
    }
}

/// Names are presentation only. Distinct devices can have the same name.
struct AccountDeviceEntry: Identifiable, Sendable {
    let device: CloudDevice
    let duplicateName: Bool
    var id: UUID { device.id }
    var name: String { duplicateName ? device.displayName + " · " + String(id.uuidString.prefix(8)) : device.displayName }
}

/// This describes the committed transport. It never grants access or selects a host.
public struct AccountHostPresentation: Equatable, Sendable {
    public let name: String
    public let registrationID: UUID?
    public let route: DeviceConnectionRoute?
    public let state: DeviceConnectionState

    public init(name: String, registrationID: UUID?, route: DeviceConnectionRoute?, state: DeviceConnectionState) {
        self.name = name
        self.registrationID = registrationID
        self.route = route
        self.state = state
    }

    public var status: String {
        switch state {
        case .connecting: "正在连接"
        case .offline: "正在重连"
        case .online: route.map { "当前连接 · \($0.name)" } ?? "当前主机"
        }
    }

    public var connectedID: UUID? { state == .online && route != nil ? registrationID : nil }
}

/// Compute the preview and the full list together when the directory changes.
public struct AccountDeviceDirectory: Sendable {
    let entries: [AccountDeviceEntry]
    var preview: ArraySlice<AccountDeviceEntry> { entries.prefix(3) }
    public let current: UUID?
    public let preferred: UUID?
    public var deviceCount: Int { entries.count }
    public static let empty = prepare([], current: nil, preferred: nil)

    public static func prepare(_ devices: [CloudDevice], current: UUID?, preferred: UUID?) -> Self {
        var seen = Set<UUID>()
        let active = devices.filter { $0.revokedAt == nil && seen.insert($0.id).inserted }
        let names = Dictionary(grouping: active, by: \.displayName)
        let local = active.first { $0.id == current }
        let target = preferred == current ? nil : active.first { $0.id == preferred }
        let ordered = [local, target].compactMap { $0 } + active.filter { $0.id != current && $0.id != preferred }
        let entries = ordered.map { device in
            AccountDeviceEntry(device: device, duplicateName: (names[device.displayName]?.count ?? 0) > 1)
        }
        return Self(entries: entries, current: current, preferred: target?.id)
    }

    public func includes(_ host: AccountHostPresentation) -> Bool {
        preferred != nil && preferred == host.registrationID
    }
}

public struct CloudDeviceRows<Row: View>: View {
    private let directory: AccountDeviceDirectory
    private let row: (CloudDevice, Bool) -> Row

    public init(_ devices: [CloudDevice], current: UUID? = nil, connected: UUID? = nil,
                @ViewBuilder row: @escaping (CloudDevice, Bool) -> Row) {
        self.directory = .prepare(devices, current: current, preferred: connected)
        self.row = row
    }

    public var body: some View {
        ForEach(directory.entries) { entry in
            row(entry.device, entry.duplicateName)
        }
    }
}

public struct CloudDeviceRow: View {
    @Environment(\.conversationStrings) private var strings
    private let device: CloudDevice
    private let isCurrentDevice: Bool
    private let isConnected: Bool
    private let hasDuplicateName: Bool
    private let host: AccountHostPresentation?
    private let showDetails: (() -> Void)?
    private let disconnect: (() -> Void)?
    private let busy: Bool
    private let connect: (() -> Void)?
    private let remove: () -> Void

    public init(device: CloudDevice, isCurrentDevice: Bool, isConnected: Bool = false,
                hasDuplicateName: Bool, busy: Bool, connect: (() -> Void)? = nil,
                host: AccountHostPresentation? = nil, showDetails: (() -> Void)? = nil,
                disconnect: (() -> Void)? = nil, remove: @escaping () -> Void) {
        self.device = device
        self.isCurrentDevice = isCurrentDevice
        self.host = host?.registrationID == device.id ? host : nil
        self.showDetails = showDetails
        self.disconnect = disconnect
        self.isConnected = isConnected || host?.connectedID == device.id
        self.hasDuplicateName = hasDuplicateName
        self.busy = busy
        self.connect = connect
        self.remove = remove
    }

    public var body: some View {
        let name = AccountDeviceEntry(device: device, duplicateName: hasDuplicateName).name
        let status = isCurrentDevice ? "本机" : (host?.status ?? (isConnected ? "当前连接 · Cloud" : "Cloud"))
        ConnectedDeviceRow(name, status: status, badge: DeviceBadge(device: device, current: isCurrentDevice),
                           state: host?.state ?? (isConnected ? .online : nil),
                           hasActions: !isCurrentDevice, connect: isCurrentDevice || isConnected ? nil : connect) {
            if let showDetails, host != nil { Button(strings("设备详情"), action: showDetails) }
            if let disconnect, host != nil { Button(strings("断开连接"), action: disconnect) }
            if let connect, !isConnected { Button(strings("连接"), action: connect) }
            Button(strings("移除账号设备…"), role: .destructive, action: remove)
        }.disabled(busy)
    }
}

public struct CloudDeviceRemovalMessage: View {
    private let device: CloudDevice?
    private let disconnectsCurrentMac: Bool

    public init(device: CloudDevice?, disconnectsCurrentMac: Bool = false) {
        self.device = device
        self.disconnectsCurrentMac = disconnectsCurrentMac
    }

    public var body: some View {
        if let device {
            Text("\(device.displayName)\n设备编号 \(device.id.uuidString)\n\n这台设备将失去 Cloud 访问权限，现有远程连接会关闭。不会删除业务数据，也不会移除独立的局域网配对。\(disconnectsCurrentMac ? "\n\n你正在连接这台 Mac；移除后当前连接将断开，需要在 Mac 上重新登录才能再次接入。" : "")")
        }
    }
}
