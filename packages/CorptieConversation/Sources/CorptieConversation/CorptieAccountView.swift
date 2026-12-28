import CorptieClientCore
import SwiftUI

struct AccountAvatar: View {
    let profile: CloudAccountProfile?
    let image: CGImage?
    let size: CGFloat
    var draftName: String? = nil

    var body: some View {
        Group {
            if let profile {
                if let image {
                    Image(decorative: image, scale: 1).resizable().scaledToFill()
                } else {
                    ObjectiveAvatarView(objectiveID: profile.id, name: draftName ?? profile.name ?? "Corptie",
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
    @Environment(\.conversationStrings) private var strings
    public enum Style: Sendable {
        case phoneWorkbench, desktopWorkbench, workbench, settings, avatar

        var avatarSize: CGFloat {
            switch self {
            case .phoneWorkbench: 44
            case .desktopWorkbench: 32
            case .workbench: 36
            case .settings: 34
            case .avatar: 36
            }
        }
    }

    private let signedIn: Bool
    private let style: Style
    private let needsLogin: Bool
    private let recovery: CorptieAccountView.Recovery?
    @ObservedObject private var store = AccountProfileStore.shared

    public init(signedIn: Bool, style: Style, needsLogin: Bool = false, recovery: CorptieAccountView.Recovery? = nil) {
        self.signedIn = signedIn
        self.style = style
        self.needsLogin = needsLogin
        self.recovery = recovery
    }

    private var profile: CloudAccountProfile? { signedIn && !needsLogin ? store.profile : nil }
    private var name: String {
        if needsLogin || (signedIn && store.phase == .needsLogin) { return "请重新登录" }
        if let recovery { return strings(recovery.title) }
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
        case .avatar:
            avatar
        case .phoneWorkbench, .settings:
            HStack(spacing: 10) {
                avatar
                if style == .phoneWorkbench {
                    Text(name)
                } else {
                    Text(name).font(.body.weight(.medium))
                }
            }
        case .desktopWorkbench, .workbench:
            let email = store.phase == .needsLogin ? nil : Self.displayEmail(profile?.email)
            let displayName = name.trimmingCharacters(in: .whitespacesAndNewlines)
            let title = displayName.isEmpty || Self.displayEmail(displayName) != nil ? "我的账号" : displayName
            ControlHover { hovered in
                HStack(spacing: 8) {
                    avatar.overlay {
                        Circle().fill(.black.opacity(hovered ? 0.12 : 0)).allowsHitTesting(false)
                    }
                    VStack(alignment: .leading, spacing: 2) {
                        HStack(spacing: 4) {
                            Text(title)
                                .font(.system(size: 15, weight: .semibold))
                            if style == .desktopWorkbench {
                                Image(systemName: "chevron.forward")
                                    .font(.system(size: 10, weight: .semibold))
                                    .foregroundStyle(.secondary)
                                    .opacity(hovered ? 1 : 0)
                                    .accessibilityHidden(true)
                            }
                        }
                        if let email {
                            if style == .workbench, let at = email.firstIndex(of: "@") {
                                HStack(spacing: 0) {
                                    Text(verbatim: String(email[..<at]))
                                    Text(verbatim: String(email[at...])).layoutPriority(1)
                                }
                                .font(.system(size: 12)).foregroundStyle(.secondary)
                                .accessibilityElement(children: .ignore).accessibilityLabel(Text(verbatim: email))
                            } else {
                                Text(verbatim: email)
                                    .font(.system(size: 11.5))
                                    .foregroundStyle(.secondary)
                                    .truncationMode(.middle)
                            }
                        }
                    }
                }
                .contentShape(Rectangle())
            }
        }
    }
}

// The account labels are Chinese even on devices using an English region.
let accountDateStyle = Date.FormatStyle.dateTime.year().month().day()
    .locale(String(localized: "注册时间") == "注册时间" ? Locale(identifier: "zh_CN") : .autoupdatingCurrent)

public enum AccountDirectoryState: Sendable {
    case pending, ready, unavailable, registrationRequiresLogin

    public func message(hasRecords: Bool) -> String? {
        switch self {
        case .pending: hasRecords ? nil : "正在加载设备…"
        case .ready: hasRecords ? nil : "还没有账号设备。"
        case .unavailable: hasRecords ? "设备列表暂未刷新，当前显示上次读取的记录。" : "暂时无法加载设备列表。"
        case .registrationRequiresLogin: "本机登记冲突，请重新登录以恢复远程连接。"
        }
    }
}

@MainActor
public struct CorptieAccountView: View {
    public enum Recovery: Equatable {
        case restoring, interrupted

        var title: String {
            switch self {
            case .restoring: "正在恢复登录…"
            case .interrupted: "账号连接已中断"
            }
        }
    }

    @Environment(\.conversationStrings) private var strings
    private let signedIn: Bool
    private let busy: Bool
    private let directory: AccountDeviceDirectory
    private let host: AccountHostPresentation?
    private let targetNotice: String?
    private let targetNeedsUpdate: Bool
    private let retryTarget: (() -> Void)?
    private let signIn: @MainActor () -> Void
    private let signOut: @MainActor () -> Void
    private let manageDevices: @MainActor () -> Void
    private let notice: String?
    private let retry: (() -> Void)?
    private let refreshDevices: (() -> Void)?
    private let refreshProfile: (() -> Void)?
    private let directoryState: AccountDirectoryState
    private let needsLogin: Bool
    private let recovery: Recovery?
    private let resetPassword: (@MainActor (String) -> Void)?
    @State private var presentingScope = false
    @ObservedObject private var store: AccountProfileStore
    @State private var editing = false
    @State private var confirmingSignOut = false

    public init(signedIn: Bool, busy: Bool, directory: AccountDeviceDirectory,
                host: AccountHostPresentation? = nil, targetNotice: String? = nil, retryTarget: (() -> Void)? = nil, targetNeedsUpdate: Bool = false,
                signIn: @escaping @MainActor () -> Void, signOut: @escaping @MainActor () -> Void,
                manageDevices: @escaping @MainActor () -> Void,
                resetPassword: (@MainActor (String) -> Void)? = nil,
                notice: String? = nil, retry: (() -> Void)? = nil,
                needsLogin: Bool = false, recovery: Recovery? = nil, directoryState: AccountDirectoryState = .ready,
                refreshDevices: (() -> Void)? = nil, refreshProfile: (() -> Void)? = nil,
                store: AccountProfileStore = .shared) {
        self.store = store
        self.needsLogin = needsLogin
        self.recovery = recovery
        self.directoryState = directoryState
        self.refreshDevices = refreshDevices
        self.refreshProfile = refreshProfile
        self.signedIn = signedIn
        self.busy = busy
        self.directory = directory
        self.host = host
        self.targetNotice = targetNotice
        self.targetNeedsUpdate = targetNeedsUpdate
        self.retryTarget = retryTarget
        self.signIn = signIn
        self.signOut = signOut
        self.manageDevices = manageDevices
        self.resetPassword = resetPassword
        self.notice = notice
        self.retry = retry
    }

    var expired: Bool { needsLogin || (signedIn && store.requiresProfileLogin) }
    var accountRecovery: Recovery? {
        guard !expired else { return nil }
        if let recovery { return recovery }
        // A still-valid access token can reach both reads before a gateway
        // outage is detected. Keep isolated failures local to their section.
        if signedIn, host == nil, retry == nil, directoryState == .unavailable, store.isUnavailable,
           store.profile == nil, directory.deviceCount == 0 {
            return .interrupted
        }
        return nil
    }
    private var requiresLogin: Bool { !signedIn || expired }
    private var profile: CloudAccountProfile? { requiresLogin || accountRecovery != nil ? nil : store.profile }

    public var body: some View {
        Form {
            Section {
                if let accountRecovery {
                    recoveryRow(accountRecovery)
                } else {
                    if let profile {
                        identity(profile)
                    } else if retry == nil || expired {
                        loadState
                    }
                    if !expired, let notice, !notice.isEmpty {
                        noticeRow(notice, actionTitle: "重试", action: retry)
                    } else if let message = profileNotice, profile != nil {
                        noticeRow(message)
                    }
                }
            }.listRowBackground(Color.clear)
            if let profile { details(profile) }
            if accountRecovery == nil { deviceOverview }
            if !requiresLogin && accountRecovery == nil {
                Section {
                    Button(strings("退出账号"), role: .destructive) { confirmingSignOut = true }
                        .buttonStyle(.corptieActionRow)
                        .disabled(busy || store.phase == .saving)
                        .confirmationDialog(strings("退出当前 Corptie 账号？"), isPresented: $confirmingSignOut,
                                            titleVisibility: .visible) {
                            Button(strings("退出账号"), role: .destructive, action: signOut)
                            Button(strings("取消"), role: .cancel) {}
                        } message: {
                            Text("此设备将退出 Cloud 登录，使用该账号的远程连接会中断。云端资料和独立的局域网配对会保留。", bundle: .module)
                        }
                }
            }
        }
        .formStyle(.grouped)
        .frame(maxWidth: 720)
        .frame(maxWidth: .infinity)
        .sheet(isPresented: $presentingScope) { AccountScopeSheet() }
        .sheet(isPresented: $editing) {
            if let profile {
                AccountProfileEditor(store: store, profile: profile, refreshProfile: refreshProfile)
            }
        }
        .onChange(of: store.profile?.id) { _, id in
            if id == nil { editing = false }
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

    func retryAccountConnection() {
        if let retry { retry(); return }
        if let refreshProfile { refreshProfile() } else { store.refresh() }
        refreshDevices?()
    }

    @ViewBuilder private func recoveryRow(_ state: Recovery) -> some View {
        switch state {
        case .restoring:
            ProgressView(strings(state.title))
        case .interrupted:
            VStack(alignment: .leading, spacing: 8) {
                Text(strings(state.title)).font(.title3.bold())
                Text(strings("暂时无法连接账号服务，已保留登录信息。")).foregroundStyle(.secondary)
                HStack(spacing: 12) {
                    Button(strings("重试"), action: retryAccountConnection).buttonStyle(.corptiePrimary)
                    Button(strings("重新登录"), action: signIn).buttonStyle(.corptieInline)
                }.disabled(busy || store.busy)
            }.padding(.vertical, 8)
        }
    }

    @ViewBuilder
    private func noticeRow(_ message: String, actionTitle: LocalizedStringKey = "重试", action: (() -> Void)? = nil) -> some View {
        let label = Text(message).font(.callout).foregroundStyle(.secondary)
        if let action {
            let button = Button(action: action) { Text(actionTitle, bundle: .module) }.buttonStyle(.corptieInline)
                .disabled(busy || store.phase == .saving)
            ViewThatFits(in: .horizontal) {
                HStack { label.fixedSize(); Spacer(minLength: 8); button.fixedSize() }
                VStack(alignment: .leading, spacing: 8) { label; button }
            }
        } else {
            label
        }
    }

    private func identity(_ profile: CloudAccountProfile) -> some View {
        HStack(spacing: 14) {
            AccountAvatar(profile: profile, image: store.avatar, size: 68)
            VStack(alignment: .leading, spacing: 4) {
                Text(profile.name?.isEmpty == false ? profile.name ?? "" : strings("我的账号"))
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
            if store.busy { ProgressView().controlSize(.small).accessibilityLabel(Text("正在更新账号", bundle: .module)) }
            else { refreshButton.labelStyle(.iconOnly) }
        }.padding(.vertical, 8)
    }

    @ViewBuilder private func emailLabel(_ email: String, _ profile: CloudAccountProfile) -> some View {
        Text(email).font(.callout).foregroundStyle(.secondary).textSelection(.enabled)
        if let verified = profile.emailVerified {
            Label(verified ? strings("已验证") : strings("尚未验证"), systemImage: verified ? "checkmark.circle.fill" : "exclamationmark.circle")
                .font(.caption).foregroundStyle(verified ? Color.green : .orange)
        }
    }

    private var editButton: some View {
        Button(strings("编辑资料"), systemImage: "pencil") { editing = true }
            .buttonStyle(.corptiePrimary)
            .disabled(busy || store.phase != .ready)
    }

    private var refreshButton: some View {
        Button(strings("刷新资料"), systemImage: "arrow.clockwise") {
            if let refreshProfile { refreshProfile() } else { store.refresh() }
        }.buttonStyle(.corptieInline)
            .disabled(busy || store.busy)
            .help(Text("刷新资料", bundle: .module))
    }

    @ViewBuilder private var loadState: some View {
        if requiresLogin {
            VStack(alignment: .leading, spacing: 8) {
                Text(expired ? strings("登录已失效") : "Corptie Cloud").font(.title3.bold())
                if !expired && notice == nil {
                    Text("登录后可以编辑个人资料，查看已登记的设备。", bundle: .module).foregroundStyle(.secondary)
                }
                Button(expired ? strings("重新登录") : strings("登录 Corptie Cloud"), action: signIn)
                    .buttonStyle(.corptiePrimary).disabled(busy)
            }.padding(.vertical, 8)
        } else if store.busy || (store.phase == .signedOut && busy) {
            ProgressView(strings("正在加载账号资料…"))
        } else if store.phase == .restricted {
            noticeRow(strings("没有读取资料的权限"), actionTitle: "检查授权", action: signIn)
        } else {
            noticeRow(strings("暂时无法加载资料。")) {
                if let refreshProfile { refreshProfile() } else { store.refresh() }
            }
        }
    }

    private var profileNotice: String? {
        switch store.phase {
        case .offline, .unavailable:
            if profile != nil { return strings("刷新失败，当前显示上次读取的资料。请刷新后再编辑。") }
            return strings(store.phase == .offline ? "请检查网络后重试。" : "请稍后重试。")
        case .restricted: return strings("请重新登录并允许读取个人资料。")
        case .unconfirmed: return strings(AccountEditError.unconfirmed.message)
        default: return nil
        }
    }

    private func securityActionRow(title: String, icon: String, value: String,
                                   accessory: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            let label = Label(title, systemImage: icon).foregroundStyle(.primary)
            let trailing = HStack(spacing: 6) {
                Text(value)
                Image(systemName: accessory).font(.caption).foregroundStyle(.secondary).accessibilityHidden(true)
            }
            ViewThatFits(in: .horizontal) {
                HStack { label.fixedSize(); Spacer(minLength: 8); trailing.fixedSize() }
                VStack(alignment: .leading, spacing: 6) { label; trailing }
            }
        }.corptieFormRow()
    }

    private func details(_ profile: CloudAccountProfile) -> some View {
        Section(strings("账号与安全")) {
            securityActionRow(title: strings("云端资料"), icon: "icloud", value: strings("查看保管范围"), accessory: "chevron.right") {
                presentingScope = true
            }.accessibilityIdentifier("account.cloud.scope")
            if let resetPassword, store.accountEndpoint != nil {
                securityActionRow(title: strings("登录密码"), icon: "lock", value: strings("重置密码"), accessory: "chevron.right") {
                    resetPassword(profile.email ?? "")
                }.disabled(busy || store.phase == .offline)
                    .accessibilityIdentifier("account.password.recover")
            }
            if let value = profile.createdAt,
               let date = (try? Date(value, strategy: .iso8601.time(includingFractionalSeconds: true)))
                ?? (try? Date(value, strategy: .iso8601)) {
                LabeledContent {
                    Text(date, format: accountDateStyle).foregroundStyle(.secondary)
                } label: { Label(strings("注册时间"), systemImage: "calendar").foregroundStyle(.primary) }
            }
        }
    }

    private var deviceOverview: some View {
        let visible = requiresLogin ? AccountDeviceDirectory.empty : directory
        let hasRecords = visible.deviceCount > 0
        return Section {
            if let host, !visible.includes(host), !requiresLogin || host.route == .lan {
                ConnectedDeviceRow(host.name, status: host.status, state: host.state, hasActions: false) { EmptyView() }
            }
            if requiresLogin {
                Text("无需登录也可管理独立的局域网配对。", bundle: .module).foregroundStyle(.secondary)
            } else {
                if retry == nil, let message = directoryState.message(hasRecords: hasRecords) {
                    switch directoryState {
                    case .registrationRequiresLogin:
                        noticeRow(message, actionTitle: "重新登录", action: signIn)
                    case .unavailable:
                        noticeRow(message, action: refreshDevices)
                    case .pending:
                        ProgressView(message)
                    case .ready:
                        noticeRow(message)
                    }
                }
                if let targetNotice, targetNeedsUpdate || (directoryState == .ready && retry == nil) {
                    noticeRow(targetNotice, actionTitle: targetNeedsUpdate ? "重新检查" : "重连",
                              action: directoryState == .ready ? retryTarget : refreshDevices)
                }
                ForEach(visible.preview) { entry in
                    let device = entry.device
                    let current = device.id == visible.current
                    let active = host?.registrationID == device.id ? host : nil
                    ConnectedDeviceRow(entry.name, status: current ? strings("本机") : (active?.status ?? "Cloud"),
                        badge: DeviceBadge(device: device, current: current), hasActions: false) {
                        EmptyView()
                    }.padding(.vertical, 4)
                }
            }
        } header: {
            HStack {
                Text(requiresLogin ? strings("设备接入") : strings("账号设备")).font(.headline)
                if !requiresLogin && (directoryState == .ready || hasRecords) {
                    Text("\(visible.deviceCount) 台设备", bundle: .module).foregroundStyle(.secondary)
                }
                Spacer()
                Button(strings("管理设备"), action: manageDevices).buttonStyle(.corptieLink)
                    .accessibilityIdentifier("account.devices.manage")
            }
        } footer: {
            if hasRecords {
                Text(visible.deviceCount > visible.preview.count ? strings("仅显示前 3 台设备。可在“管理设备”中查看全部设备或撤销授权。") : strings("如果设备丢失，可在“管理设备”中撤销授权。"))
            }
        }
    }
}

private struct AccountScopeSheet: View {
    @Environment(\.conversationStrings) private var strings
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            Text("云端保管范围", bundle: .module).font(.title2.bold())
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    entry("person", "个人资料", "显示名和头像。在其他设备登录同一账号时，也会看到这份资料。")
                    Divider()
                    entry("lock", "账号与安全", "账号标识、邮箱、验证状态和注册时间。密码由登录服务单独管理。")
                    Divider()
                    entry("ipad.and.iphone", "设备登记", "设备名称、类型、登记时间及授权记录。你可以在“管理设备”中撤销授权。")
                    Text("项目文件、会话、记忆、模型服务密钥和局域网配对不随账号资料同步。", bundle: .module)
                        .font(.callout).foregroundStyle(.secondary).padding(14)
                        .background(.quaternary, in: RoundedRectangle(cornerRadius: 12))
                }
            }
            HStack {
                Spacer()
                Button(strings("知道了")) { dismiss() }.buttonStyle(.corptiePrimary).keyboardShortcut(.defaultAction)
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
