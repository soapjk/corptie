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

/// Names organize the display only. Connections, removals and auto-selection
/// always use the individual registration, never a group representative.
struct CloudRegistrationGroup: Identifiable {
    private struct Name: Hashable {
        let kind: CloudDevice.Kind
        let value: String
    }
    let primary: CloudDevice
    let registrations: [CloudDevice]
    var id: UUID { primary.id }

    static func groups(_ devices: [CloudDevice], current: UUID?, connected: UUID?) -> [Self] {
        var seen = Set<UUID>()
        let active = devices.filter { $0.revokedAt == nil && seen.insert($0.id).inserted }
        let byName = Dictionary(grouping: active) { Name(kind: $0.kind, value: $0.displayName) }
        var emitted = Set<Name>()
        return active.compactMap { device in
            let name = Name(kind: device.kind, value: device.displayName)
            guard emitted.insert(name).inserted, let entries = byName[name] else { return nil }
            guard entries.count > 1 else { return Self(primary: device, registrations: entries) }
            let first = entries.first { $0.id == current } ?? entries.first { $0.id == connected } ?? device
            return Self(primary: first, registrations: [first] + entries.filter { $0.id != first.id })
        }
    }

    func status(current: UUID?, connected: UUID?, route: DeviceConnectionRoute? = nil) -> String {
        let active = route.map { "当前连接 · \($0.name)" } ?? "当前连接"
        let state = id == current ? "本机" : (id == connected ? active : nil)
        guard registrations.count > 1 else { return state ?? "已登记" }
        let count = "\(registrations.count) 条同名登记"
        return state.map { "\($0) · \(count)" } ?? count
    }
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

/// Prepared when the owner publishes registrations or changes the verified host.
/// The overview and the full directory use exactly the same groups and ordering.
public struct AccountDeviceDirectory: Sendable {
    let groups: [CloudRegistrationGroup]
    let preview: ArraySlice<CloudRegistrationGroup>
    public let current: UUID?
    public let preferred: UUID?
    public let registrationCount: Int
    public static let empty = prepare([], current: nil, preferred: nil)

    public static func prepare(_ devices: [CloudDevice], current: UUID?, preferred: UUID?) -> Self {
        let source = CloudRegistrationGroup.groups(devices, current: current, connected: preferred)
        var groups: [CloudRegistrationGroup] = []
        groups.reserveCapacity(source.count)
        if let first = source.first(where: { $0.id == current }) { groups.append(first) }
        let target = preferred != current ? source.first(where: { $0.id == preferred }) : nil
        if let target { groups.append(target) }
        var count = 0
        for group in source {
            count += group.registrations.count
            if group.id != current && group.id != preferred { groups.append(group) }
        }
        return Self(groups: groups, preview: groups.prefix(3), current: current,
                    preferred: target?.id, registrationCount: count)
    }

    public func includes(_ host: AccountHostPresentation) -> Bool {
        preferred != nil && preferred == host.registrationID
    }
}

public struct CloudDeviceRows<Row: View>: View {
    private let groups: [CloudRegistrationGroup]
    private let current: UUID?
    private let connected: UUID?
    private let route: DeviceConnectionRoute?
    private let row: (CloudDevice, Bool) -> Row

    public init(_ devices: [CloudDevice], current: UUID? = nil, connected: UUID? = nil,
                @ViewBuilder row: @escaping (CloudDevice, Bool) -> Row) {
        self.groups = CloudRegistrationGroup.groups(devices, current: current, connected: connected)
        self.current = current
        self.connected = connected
        self.route = connected == nil ? nil : .cloud
        self.row = row
    }

    public init(_ directory: AccountDeviceDirectory, host: AccountHostPresentation? = nil,
                @ViewBuilder row: @escaping (CloudDevice, Bool) -> Row) {
        groups = directory.groups
        current = directory.current
        connected = host?.connectedID
        route = host?.route
        self.row = row
    }

    public var body: some View {
        ForEach(groups) { group in
            if group.registrations.count == 1 {
                row(group.primary, false)
            } else {
                DisclosureGroup {
                    ForEach(group.registrations) { device in
                        VStack(alignment: .leading, spacing: 4) {
                            row(device, true)
                            Text("最近登记 \(device.lastSeenAt.formatted(accountDateStyle.hour().minute()))")
                                .font(.caption).foregroundStyle(.secondary)
                        }
                    }
                } label: {
                    ConnectedDeviceRow(group.primary.displayName,
                                       status: group.status(current: current, connected: connected, route: route),
                                       badge: DeviceBadge(device: group.primary, current: group.primary.id == current),
                                       hasActions: false) { EmptyView() }
                }
            }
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
        let name = hasDuplicateName ? device.displayName + " · " + String(device.id.uuidString.prefix(8)) : device.displayName
        let status = isCurrentDevice ? "本机" : (host?.status ?? (isConnected ? "当前连接 · Cloud" : "已登记"))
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
            Text("\(device.displayName)\n注册于 \(device.createdAt.formatted(date: .abbreviated, time: .shortened))\n设备编号 \(device.id.uuidString)\n\n这台设备将失去 Cloud 访问权限，现有远程连接会关闭。不会删除业务数据，也不会移除独立的局域网配对。\(disconnectsCurrentMac ? "\n\n你正在连接这台 Mac；移除后当前连接将断开，需要在 Mac 上重新登录才能再次接入。" : "")")
        }
    }
}
