import CorptieClientCore
import SwiftUI

struct AccountAvatar: View {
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

public enum AccountDirectoryState: Sendable {
    case pending, ready, unavailable, registrationRequiresLogin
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
    private let refreshDevices: (() -> Void)?
    private let refreshProfile: (() -> Void)?
    private let directoryState: AccountDirectoryState
    private let needsLogin: Bool
    @Environment(\.openURL) private var openURL
    @State private var presentingScope = false
    @ObservedObject private var store: AccountProfileStore
    @State private var editing = false
    @State private var confirmingSignOut = false

    public init(signedIn: Bool, busy: Bool, devices: [CloudDevice],
                currentDeviceID: UUID?, connectedDeviceID: UUID?,
                signIn: @escaping @MainActor () -> Void, signOut: @escaping @MainActor () -> Void,
                manageDevices: @escaping @MainActor () -> Void,
                notice: String? = nil, retry: (() -> Void)? = nil,
                needsLogin: Bool = false, directoryState: AccountDirectoryState = .ready,
                refreshDevices: (() -> Void)? = nil, refreshProfile: (() -> Void)? = nil,
                store: AccountProfileStore = .shared) {
        self.store = store
        self.needsLogin = needsLogin
        self.directoryState = directoryState
        self.refreshDevices = refreshDevices
        self.refreshProfile = refreshProfile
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

    private var expired: Bool { needsLogin || (signedIn && store.phase == .needsLogin) }
    private var requiresLogin: Bool { !signedIn || expired }
    private var profile: CloudAccountProfile? { requiresLogin ? nil : store.profile }

    public var body: some View {
        Form {
            Section {
                if let profile {
                    identity(profile)
                } else {
                    loadState
                }
                if let notice, !notice.isEmpty {
                    Text(notice).font(.callout).foregroundStyle(.secondary).textSelection(.enabled)
                }
                if let retry {
                    Button("重试恢复", action: retry).buttonStyle(.corptieActionRow).disabled(busy)
                }
                if let message = profileNotice, profile != nil {
                    Label(message, systemImage: "exclamationmark.circle").font(.callout)
                        .foregroundStyle(.secondary)
                }
            }.listRowBackground(Color.clear)
            if let profile { details(profile) }
            deviceOverview
            if signedIn {
                Section {
                    Button("退出账号", role: .destructive) { confirmingSignOut = true }
                        .buttonStyle(.corptieActionRow)
                        .disabled(busy || store.phase == .saving)
                        .confirmationDialog("退出当前 Corptie 账号？", isPresented: $confirmingSignOut,
                                            titleVisibility: .visible) {
                            Button("退出账号", role: .destructive, action: signOut)
                            Button("取消", role: .cancel) {}
                        } message: {
                            Text("此设备将退出 Cloud 登录，使用该账号的远程连接会中断。云端资料和独立的局域网配对会保留。")
                        }
                }
            }
        }
        .formStyle(.grouped)
        .frame(maxWidth: 720)
        .frame(maxWidth: .infinity)
        .sheet(isPresented: $presentingScope) { AccountScopeSheet() }
        .sheet(isPresented: $editing) {
            if let profile, let endpoint = store.accountEndpoint {
                AccountProfileEditor(store: store, profile: profile, endpoint: endpoint)
            }
        }
        .onChange(of: store.generation) { _, _ in
            presentingScope = false
            editing = false
            confirmingSignOut = false
        }
        .onChange(of: signedIn) { _, _ in
            presentingScope = false
            editing = false
            confirmingSignOut = false
        }
    }

    private func identity(_ profile: CloudAccountProfile) -> some View {
        HStack(spacing: 14) {
            AccountAvatar(profile: profile, image: store.avatar, size: 68)
            VStack(alignment: .leading, spacing: 4) {
                Text(profile.name?.isEmpty == false ? profile.name ?? "" : "我的账号")
                    .font(.title2.weight(.semibold)).lineLimit(2).textSelection(.enabled)
                if let email = profile.email, !email.isEmpty {
                    ViewThatFits(in: .horizontal) {
                        HStack { emailLabel(email, profile) }.fixedSize(horizontal: true, vertical: false)
                        VStack(alignment: .leading, spacing: 4) { emailLabel(email, profile) }
                    }
                }
                #if os(iOS)
                editButton
                #endif
            }
            Spacer(minLength: 0)
            #if os(macOS)
            editButton
            #endif
            if store.busy { ProgressView().controlSize(.small).accessibilityLabel("正在更新账号") }
            else { refreshButton.labelStyle(.iconOnly) }
        }.padding(.vertical, 8)
    }

    @ViewBuilder private func emailLabel(_ email: String, _ profile: CloudAccountProfile) -> some View {
        Text(email).font(.callout).foregroundStyle(.secondary).textSelection(.enabled)
        if let verified = profile.emailVerified {
            Label(verified ? "已验证" : "尚未验证", systemImage: verified ? "checkmark.circle.fill" : "exclamationmark.circle")
                .font(.caption).foregroundStyle(verified ? Color.green : .orange)
        }
    }

    private var editButton: some View {
        Button("编辑资料", systemImage: "pencil") { editing = true }
            .buttonStyle(.corptiePrimary)
            .disabled(busy || store.phase != .ready)
    }

    private var refreshButton: some View {
        Button("刷新资料", systemImage: "arrow.clockwise") {
            if let refreshProfile { refreshProfile() } else { store.refresh() }
        }.buttonStyle(.corptieInline)
            .disabled(busy || store.busy)
            .help("刷新资料")
    }

    private var loadState: some View {
        VStack(spacing: 10) {
            if requiresLogin {
                Image(systemName: expired ? "lock" : "person.crop.circle").font(.largeTitle).foregroundStyle(.secondary)
                Text(expired ? "登录已失效" : "Corptie Cloud").font(.title3.bold())
                if notice == nil { Text("登录后可以编辑个人资料，查看已登记的设备。").foregroundStyle(.secondary) }
                Button(expired ? "重新登录" : "登录 Corptie Cloud", action: signIn)
                    .fontWeight(.semibold)
                    .buttonStyle(.corptieActionRow).disabled(busy)
            } else if store.busy || (store.phase == .signedOut && busy) {
                ProgressView("正在加载账号资料…")
            } else {
                Image(systemName: "exclamationmark.circle").font(.title).foregroundStyle(.secondary)
                Text(store.phase == .restricted ? "没有读取资料的权限" : "暂时无法加载资料").font(.headline)
                if let message = profileNotice { Text(message).foregroundStyle(.secondary) }
                if store.phase == .restricted {
                    Button("检查授权", action: signIn).buttonStyle(.corptieAction).disabled(busy)
                } else if retry == nil && (store.accountEndpoint != nil || refreshProfile != nil) {
                    Button("重试") {
                        if let refreshProfile { refreshProfile() } else { store.refresh() }
                    }.buttonStyle(.corptiePrimary).disabled(busy)
                }
            }
        }.frame(maxWidth: .infinity).multilineTextAlignment(.center).padding(.vertical, 16)
    }

    private var profileNotice: String? {
        switch store.phase {
        case .offline, .unavailable:
            if profile != nil { return "刷新失败，当前显示上次读取的资料。请刷新后再编辑。" }
            return store.phase == .offline ? "请检查网络后重试。" : "请稍后重试。"
        case .restricted: return "请重新登录并允许读取个人资料。"
        case .unconfirmed: return AccountEditError.unconfirmed.errorDescription
        default: return nil
        }
    }

    private func details(_ profile: CloudAccountProfile) -> some View {
        Section("账号与安全") {
            LabeledContent {
                Button("查看保管范围", systemImage: "chevron.right") { presentingScope = true }
                    .buttonStyle(.corptieInline)
            } label: { Label("云端资料", systemImage: "icloud") }
            if let url = store.accountEndpoint?.baseURL.appending(path: "auth/recover") {
                LabeledContent {
                    Button("重置密码", systemImage: "arrow.up.right") { openURL(url) }
                        .buttonStyle(.corptieInline).disabled(busy || store.phase == .offline)
                } label: { Label("登录密码", systemImage: "lock") }
            }
            if let value = profile.createdAt,
               let date = (try? Date(value, strategy: .iso8601.time(includingFractionalSeconds: true)))
                ?? (try? Date(value, strategy: .iso8601)) {
                LabeledContent {
                    Text(date, format: .dateTime.year().month().day()).foregroundStyle(.secondary)
                } label: { Label("注册时间", systemImage: "calendar") }
            }
        }
    }

    private var deviceOverview: some View {
        let groups = CloudRegistrationGroup.groups(requiresLogin ? [] : devices, current: currentDeviceID, connected: connectedDeviceID)
        let registrationCount = groups.reduce(0) { $0 + $1.registrations.count }
        let preview = Self.preview(groups.map(\.primary), current: currentDeviceID, connected: connectedDeviceID)
        let registrationBlocked = directoryState == .registrationRequiresLogin
        return Section {
            if !requiresLogin && registrationBlocked {
                LabeledContent {
                    Button("重新登录", action: signIn).buttonStyle(.corptieAction)
                        .disabled(busy || store.phase == .saving)
                } label: {
                    Text("本机登记冲突，请重新登录以恢复远程连接。").foregroundStyle(.secondary)
                }
            }
            if requiresLogin {
                Text(connectedDeviceID == nil ? "无需登录也可管理局域网配对。" : "正在使用独立的设备连接，登录后可查看 Cloud 设备。").foregroundStyle(.secondary)
            } else if directoryState == .unavailable {
                HStack {
                    Text("暂时无法加载设备。").foregroundStyle(.secondary)
                    Spacer()
                    if let refreshDevices {
                        Button("重试", action: refreshDevices).buttonStyle(.corptieAction).disabled(busy)
                    }
                }
            } else if directoryState == .pending && groups.isEmpty && retry == nil {
                ProgressView("正在加载设备…")
            } else if directoryState == .pending && groups.isEmpty {
                Text("恢复登录后可查看设备。").foregroundStyle(.secondary)
            } else if groups.isEmpty && !registrationBlocked {
                Text("还没有登记设备。").foregroundStyle(.secondary)
            } else {
                ForEach(preview) { device in
                    let count = groups.first { $0.id == device.id }?.registrations.count ?? 1
                    let duplicate = groups.contains { $0.id != device.id && $0.primary.displayName == device.displayName }
                    let name = device.displayName + (duplicate ? " · " + String(device.id.uuidString.prefix(8)) : "")
                    let badge = device.id == currentDeviceID ? "本机" : (device.id == connectedDeviceID ? "当前连接" : nil)
                    ConnectedDeviceRow(name, status: count > 1 ? "\(count) 条同名登记" :
                        device.createdAt.formatted(date: .abbreviated, time: .omitted) + " 登记",
                        badge: DeviceBadge(device: device, current: device.id == currentDeviceID),
                        hasActions: false, statusBadge: badge) { EmptyView() }
                        .padding(.vertical, 4)
                }
            }
        } header: {
            HStack {
                Text(requiresLogin ? "设备接入" : "账号设备").font(.headline)
                if !requiresLogin && (directoryState == .ready || (registrationBlocked && !groups.isEmpty)) {
                    Text("\(registrationCount) 条登记").foregroundStyle(.secondary)
                }
                Spacer()
                Button("管理设备", action: manageDevices).buttonStyle(.corptieLink)
            }
        } footer: {
            if !groups.isEmpty && (directoryState == .ready || registrationBlocked) {
                Text(groups.count > preview.count ? "仅显示前 3 组。可在“管理设备”中查看全部设备或撤销授权。" : "如果设备丢失，可在“管理设备”中撤销授权。")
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

private struct AccountScopeSheet: View {
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            Text("云端保管范围").font(.title2.bold())
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    entry("person", "个人资料", "显示名和头像。在其他设备登录同一账号时，也会看到这份资料。")
                    Divider()
                    entry("lock", "账号与安全", "账号标识、邮箱、验证状态和注册时间。密码由登录服务单独管理。")
                    Divider()
                    entry("ipad.and.iphone", "设备登记", "设备名称、类型、登记时间及授权记录。你可以在“管理设备”中撤销授权。")
                    Text("项目文件、会话、记忆、模型服务密钥和局域网配对不随账号资料同步。")
                        .font(.callout).foregroundStyle(.secondary).padding(14)
                        .background(.quaternary, in: RoundedRectangle(cornerRadius: 12))
                }
            }
            HStack {
                Spacer()
                Button("知道了") { dismiss() }.buttonStyle(.corptiePrimary).keyboardShortcut(.defaultAction)
            }
        }.padding(24)
        #if os(macOS)
        .frame(width: 440, height: 450)
        #else
        .presentationDetents([.large])
        #endif
    }

    private func entry(_ icon: String, _ title: String, _ description: String) -> some View {
        HStack(alignment: .top, spacing: 14) {
            Image(systemName: icon).frame(width: 24).font(.title3)
            VStack(alignment: .leading, spacing: 5) {
                Text(title).font(.headline)
                Text(description).font(.callout).foregroundStyle(.secondary)
            }
        }
    }
}
