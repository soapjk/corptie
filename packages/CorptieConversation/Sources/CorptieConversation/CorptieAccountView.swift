import CorptieClientCore
import SwiftUI

private struct AccountAvatar: View {
    let profile: CloudAccountProfile?
    let image: CGImage?
    let size: CGFloat

    var body: some View {
        Group {
            if let profile {
                if let image {
                    Image(decorative: image, scale: 1).resizable().scaledToFill()
                } else {
                    ObjectiveAvatarView(objectiveID: profile.id, name: profile.name ?? "Corptie",
                                        size: size, style: .projectCircle)
                }
            } else {
                Image(systemName: "person.crop.circle.fill")
                    .resizable().scaledToFit().foregroundStyle(.secondary)
            }
        }
        .frame(width: size, height: size)
        .clipShape(Circle())
        .accessibilityHidden(true)
    }
}

/// The caller owns the hit target, navigation action and selection styling.
@MainActor
public struct AccountIdentityLabel: View {
    public enum Style: Sendable {
        case phoneWorkbench, desktopWorkbench, settings

        var avatarSize: CGFloat {
            switch self {
            case .phoneWorkbench: 44
            case .desktopWorkbench: 32
            case .settings: 34
            }
        }
    }

    private let signedIn: Bool
    private let style: Style
    private let needsLogin: Bool
    @ObservedObject private var store = AccountProfileStore.shared

    public init(signedIn: Bool, style: Style, needsLogin: Bool = false) {
        self.signedIn = signedIn
        self.style = style
        self.needsLogin = needsLogin
    }

    private var profile: CloudAccountProfile? { signedIn && !needsLogin ? store.profile : nil }
    private var name: String {
        if needsLogin || (signedIn && store.phase == .needsLogin) { return "请重新登录" }
        guard signedIn else { return "登录账号" }
        if let value = profile?.name, !value.isEmpty { return value }
        return "我的账号"
    }

    static func displayEmail(_ value: String?) -> String? {
        guard let email = value?.trimmingCharacters(in: .whitespacesAndNewlines),
              let at = email.firstIndex(of: "@"), at != email.startIndex,
              email.index(after: at) != email.endIndex, at == email.lastIndex(of: "@"),
              !email.contains(where: \.isWhitespace) else { return nil }
        return email
    }

    public var body: some View {
        label
            .lineLimit(1).truncationMode(.tail)
            .accessibilityElement(children: .combine)
    }

    @ViewBuilder private var label: some View {
        let avatar = AccountAvatar(profile: profile, image: store.avatar, size: style.avatarSize)
            .fixedSize().layoutPriority(1)
        switch style {
        case .phoneWorkbench, .settings:
            HStack(spacing: 10) {
                avatar
                if style == .phoneWorkbench {
                    Text(name)
                } else {
                    Text(name).font(.body.weight(.medium))
                }
            }
        case .desktopWorkbench:
            let email = store.phase == .needsLogin ? nil : Self.displayEmail(profile?.email)
            let displayName = name.trimmingCharacters(in: .whitespacesAndNewlines)
            let title = displayName.isEmpty || Self.displayEmail(displayName) != nil ? "我的账号" : displayName
            ControlHover { hovered in
                HStack(spacing: 10) {
                    avatar.overlay {
                        Circle().fill(.black.opacity(hovered ? 0.12 : 0)).allowsHitTesting(false)
                    }
                    VStack(alignment: .leading, spacing: 1) {
                        HStack(spacing: 4) {
                            Text(title)
                                .font(.system(size: email == nil ? 16 : 14.5, weight: .semibold))
                            Image(systemName: "chevron.forward")
                                .font(.system(size: 10, weight: .semibold))
                                .foregroundStyle(.secondary)
                                .opacity(hovered ? 1 : 0)
                                .accessibilityHidden(true)
                        }
                        if let email {
                            Text(verbatim: email)
                                .font(.system(size: 12))
                                .foregroundStyle(.secondary)
                                .truncationMode(.middle)
                        }
                    }
                }
                .contentShape(Rectangle())
            }
        }
    }
}

@MainActor
public struct CorptieAccountView: View {
    private let signedIn: Bool
    private let busy: Bool
    private let devices: [CloudDevice]
    private let currentDeviceID: UUID?
    private let connectedDeviceID: UUID?
    private let signIn: @MainActor () -> Void
    private let signOut: @MainActor () -> Void
    private let manageDevices: @MainActor () -> Void
    private let notice: String?
    private let retry: (() -> Void)?
    @ObservedObject private var store = AccountProfileStore.shared
    @State private var editing = false
    @State private var confirmingSignOut = false

    public init(signedIn: Bool, busy: Bool, devices: [CloudDevice],
                currentDeviceID: UUID?, connectedDeviceID: UUID?,
                signIn: @escaping @MainActor () -> Void, signOut: @escaping @MainActor () -> Void,
                manageDevices: @escaping @MainActor () -> Void,
                notice: String? = nil, retry: (() -> Void)? = nil) {
        self.signedIn = signedIn
        self.busy = busy
        self.devices = devices
        self.currentDeviceID = currentDeviceID
        self.connectedDeviceID = connectedDeviceID
        self.signIn = signIn
        self.signOut = signOut
        self.manageDevices = manageDevices
        self.notice = notice
        self.retry = retry
    }

    private var requiresLogin: Bool { !signedIn || store.phase == .needsLogin }
    private var profile: CloudAccountProfile? { requiresLogin ? nil : store.profile }

    public var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 24) {
                identity
                if let notice, !notice.isEmpty {
                    Text(notice).font(.callout).foregroundStyle(.secondary).textSelection(.enabled)
                }
                if let retry {
                    Button("重试恢复", action: retry).buttonStyle(.corptieAction).disabled(busy)
                }
                if requiresLogin {
                    Button(signedIn ? "重新登录" : "登录 Corptie Cloud", action: signIn)
                        .buttonStyle(.corptiePrimary).disabled(busy)
                } else {
                    profileActions
                }
                Divider()
                deviceOverview
                if signedIn {
                    Divider()
                    Button("退出账号", role: .destructive) { confirmingSignOut = true }
                        .buttonStyle(.corptieDestructive)
                        .disabled(busy || store.phase == .saving)
                        .confirmationDialog("退出当前 Corptie 账号？", isPresented: $confirmingSignOut,
                                            titleVisibility: .visible) {
                            Button("退出账号", role: .destructive, action: signOut)
                            Button("取消", role: .cancel) {}
                        } message: {
                            Text("此设备将退出 Cloud 登录，使用该账号的远程连接会中断。独立的局域网配对将保留。")
                        }
                }
            }
            .frame(maxWidth: 640, alignment: .leading)
            .padding(20)
            .frame(maxWidth: .infinity, alignment: .center)
        }
        .sheet(isPresented: $editing) {
            if let profile, let endpoint = store.accountEndpoint {
                AccountProfileEditor(store: store, profile: profile, endpoint: endpoint)
            }
        }
        .onChange(of: store.generation) { _, _ in
            editing = false
            confirmingSignOut = false
        }
        .onChange(of: signedIn) { _, _ in
            editing = false
            confirmingSignOut = false
        }
    }

    private var identity: some View {
        HStack(spacing: 14) {
            AccountAvatar(profile: profile, image: store.avatar, size: 56)
            VStack(alignment: .leading, spacing: 4) {
                if let profile {
                    Text(profile.name?.isEmpty == false ? profile.name ?? "" : "我的账号")
                        .font(.title2.weight(.semibold)).lineLimit(2).textSelection(.enabled)
                    if let email = profile.email, !email.isEmpty {
                        Text(email).font(.callout).foregroundStyle(.secondary).textSelection(.enabled)
                        if profile.emailVerified == false {
                            Text("邮箱尚未验证").font(.caption).foregroundStyle(.secondary)
                        }
                    }
                } else {
                    Text(signedIn && requiresLogin ? "登录已失效" : "Corptie Cloud")
                        .font(.title2.weight(.semibold))
                    if !signedIn && notice == nil {
                        Text("登录后可查看账号资料和已登记的设备。")
                            .foregroundStyle(.secondary).font(.callout)
                    }
                }
            }
            Spacer(minLength: 0)
            if busy || store.busy { ProgressView().controlSize(.small).accessibilityLabel("正在更新账号") }
        }
    }

    @ViewBuilder private var profileActions: some View {
        if let message = profileNotice {
            Text(message).font(.callout).foregroundStyle(.secondary)
        }
        HStack(spacing: 12) {
            if profile != nil {
                Button("编辑资料") { editing = true }.buttonStyle(.corptieAction)
                    .disabled(store.phase != .ready)
            }
            if store.accountEndpoint != nil {
                Button("刷新资料", systemImage: "arrow.clockwise") { store.refresh() }
                    .buttonStyle(.corptieInline)
            }
        }
        .disabled(busy || store.busy)
    }

    private var profileNotice: String? {
        switch store.phase {
        case .offline: "暂时无法连接 Cloud。恢复网络后可刷新资料。"
        case .restricted: "当前授权不允许读取账号资料。"
        case .unavailable: "暂时无法加载账号资料，请稍后刷新。"
        case .unconfirmed: AccountEditError.unconfirmed.errorDescription
        case .signedOut: notice == nil && !busy ? "正在等待 Cloud 恢复登录。" : nil
        case .ready, .saving, .loading, .needsLogin: nil
        }
    }

    private var deviceOverview: some View {
        let active = requiresLogin ? [] : devices.filter { $0.revokedAt == nil }
        let preview = Self.preview(active, current: currentDeviceID, connected: connectedDeviceID)
        return VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("账号设备").font(.headline)
                if !active.isEmpty { Text("\(active.count)").foregroundStyle(.secondary) }
                Spacer()
                Button("管理设备", action: manageDevices).buttonStyle(.corptieLink)
            }
            if requiresLogin {
                Text(connectedDeviceID == nil ? "无需登录也可管理局域网配对。" : "正在使用独立的设备连接，登录后可查看 Cloud 设备。")
                    .font(.callout).foregroundStyle(.secondary)
            } else if active.isEmpty {
                Text("暂未列出 Cloud 设备，可在设备管理中刷新。").font(.callout).foregroundStyle(.secondary)
            } else {
                ForEach(preview) { device in
                    let duplicate = active.contains {
                        $0.id != device.id && $0.displayName == device.displayName
                    }
                    let name = duplicate ? device.displayName + " · " + String(device.id.uuidString.prefix(8)) : device.displayName
                    ConnectedDeviceRow(name, status: device.id == currentDeviceID ? "本机" :
                        (device.id == connectedDeviceID ? "当前连接" : "已登记"),
                        badge: DeviceBadge(device: device, current: device.id == currentDeviceID), route: .cloud,
                        hasActions: false) { EmptyView() }
                }
            }
        }
    }

    static func preview(_ active: [CloudDevice], current: UUID?, connected: UUID?) -> [CloudDevice] {
        var rows: [CloudDevice] = []
        for id in [current, connected].compactMap({ $0 }) where !rows.contains(where: { $0.id == id }) {
            if let device = active.first(where: { $0.id == id }) { rows.append(device) }
        }
        for device in active where device.id != current && device.id != connected {
            rows.append(device)
            if rows.count == 3 { break }
        }
        return rows
    }
}
