import SwiftUI
import CorptieClientCore

public enum DeviceConnectionRoute: String {
    case ssh, cloud, lan, relay

    var icon: String {
        switch self {
        case .relay: "point.3.connected.trianglepath.dotted"
        case .ssh: "terminal"
        case .cloud: "icloud"
        case .lan: "network"
        }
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

/// The caller supplies only verified active routes and actions supported by its transport.
public struct ConnectedDeviceRow<Actions: View>: View {
    private let name: String
    private let status: String
    private let route: DeviceConnectionRoute?
    private let actions: Actions
    private let connect: (() -> Void)?
    private let hasActions: Bool

    public init(_ name: String, status: String, route: DeviceConnectionRoute? = nil,
                hasActions: Bool = true, connect: (() -> Void)? = nil, @ViewBuilder actions: () -> Actions) {
        self.name = name
        self.status = status
        self.route = route
        self.hasActions = hasActions
        self.connect = connect
        self.actions = actions()
    }

    public var body: some View {
        HStack {
            if let connect {
                Button(action: connect) { Text(name).lineLimit(1) }
                    .buttonStyle(.plain)
                    .accessibilityLabel("连接 \(name)")
            } else {
                Text(name).lineLimit(1)
            }
            if let route {
                Image(systemName: route.icon).font(.caption).foregroundStyle(.secondary)
                    .accessibilityLabel(Text(route.label)).help(Text(route.label))
            }
            Spacer(minLength: 8)
            Text(status).font(.caption).foregroundStyle(.secondary)
            if hasActions {
                Menu { actions } label: { Image(systemName: "ellipsis.circle") }
                    .menuIndicator(.hidden)
                    .accessibilityLabel("管理设备 \(name)")
            }
        }
    }
}

public struct CloudDeviceRow: View {
    private let device: CloudDevice
    private let isCurrentDevice: Bool
    private let isConnected: Bool
    private let hasDuplicateName: Bool
    private let busy: Bool
    private let connect: (() -> Void)?
    private let remove: () -> Void

    public init(device: CloudDevice, isCurrentDevice: Bool, isConnected: Bool = false,
                hasDuplicateName: Bool, busy: Bool, connect: (() -> Void)? = nil,
                remove: @escaping () -> Void) {
        self.device = device
        self.isCurrentDevice = isCurrentDevice
        self.isConnected = isConnected
        self.hasDuplicateName = hasDuplicateName
        self.busy = busy
        self.connect = connect
        self.remove = remove
    }

    public var body: some View {
        let name = hasDuplicateName ? device.displayName + " · " + String(device.id.uuidString.prefix(8)) : device.displayName
        ConnectedDeviceRow(String(name), status: isCurrentDevice ? "本机" : (isConnected ? "已连接" : "已注册"),
                           route: isConnected ? .cloud : nil, hasActions: !isCurrentDevice,
                           connect: isCurrentDevice || isConnected ? nil : connect) {
            if let connect, !isConnected { Button("连接", action: connect) }
            Button("移除账号设备…", role: .destructive, action: remove)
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
            Text("\(device.displayName)\n注册于 \(device.createdAt.formatted(date: .abbreviated, time: .shortened))\n设备编号 \(device.id.uuidString)\n\n这台设备将失去 Cloud 访问权限，现有远程连接会关闭。不会删除业务数据，也不会移除独立的局域网配对。\(disconnectsCurrentMac ? "\n\n你正在连接这台 Mac；移除后当前连接将断开，需要在 Mac 上重新登录才能再次接入。" : "")\n\n此操作需要最近重新验证账号。")
        }
    }
}
