#if os(iOS)
import SwiftUI
import CorptieConversation
import CorptieClientCore

struct PairingView: View {
    let connection: PadConnection
    var showProjects: (() -> Void)?
    var close: (() -> Void)?
    var hosts: PadPairedHosts = .shared
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.colorScheme) private var scheme
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(\.dynamicTypeSize) private var typeSize
    @AppStorage("corptie.mobile.appearance") private var appearance = PadAppearance.system.rawValue
    @ObservedObject private var profile = AccountProfileStore.shared
    @State private var showLogin = false
    @State private var panel: Panel?
    @State private var showList = false
    @State private var selection: PadPairingTarget?

    private enum Panel: String, Identifiable {
        case account, scanner, manual, help
        var id: Self { self }
    }

    private var directory: PadPairingDirectory {
        PadPairingDirectory(signedIn: connection.cloudSignedIn && !profile.requiresProfileLogin,
                            macs: connection.availableCloudHosts, hosts: hosts, last: connection.disconnectedHost)
    }

    private var canRecover: Bool {
        scenePhase == .active && panel == nil && !showLogin && connection.cloudAccountNeedsRecovery
    }

    var body: some View {
        GeometryReader { proxy in
            let wide = PadPairingDirectory.usesSidebar(isPad: UIDevice.current.userInterfaceIdiom == .pad,
                regularWidth: sizeClass == .regular, width: proxy.size.width, accessibilitySize: typeSize.isAccessibilitySize)
            let compact = proxy.size.height < 650
            let directory = self.directory
            Group {
                if wide, let host = directory.selection(selection) {
                    HStack(spacing: 0) {
                        picker(directory, sidebar: true, selected: host.id)
                            .frame(width: min(344, proxy.size.width * 0.37))
                            .background(Color.primary.opacity(0.035).ignoresSafeArea())
                        Divider().ignoresSafeArea()
                        hero(host: host, wide: true, compact: compact)
                    }
                } else {
                    switch directory.page(showList: showList) {
                    case .welcome:
                        welcome(wide: wide, compact: compact)
                    case .empty:
                        hero(host: nil, wide: wide, compact: compact)
                    case .hosts:
                        picker(directory, sidebar: false, selected: nil)
                    case .reconnect(let target):
                        hero(host: directory.host(target), wide: false, compact: compact)
                    }
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .background(LinearGradient(colors: [Color(white: scheme == .dark ? 0.09 : 0.975),
                                             Color(white: scheme == .dark ? 0.065 : 1)],
                                   startPoint: .top, endPoint: UnitPoint(x: 0.5, y: 0.34)).ignoresSafeArea())
        .tint(.primary)
        .preferredColorScheme(PadAppearance(rawValue: appearance)?.scheme)
        .disabled(connection.busy || connection.cloudSignInPreparing)
        .task(id: canRecover) {
            if canRecover { await connection.runCloudAccountRecovery() }
        }
        .fullScreenCover(isPresented: $showLogin) {
            MobileCloudLogin(connection: connection)
        }
        .sheet(item: $panel) { panel in
            switch panel {
            case .account: PairingAccountSheet(connection: connection)
            case .scanner, .manual:
                PairingLANView(connection: connection, start: panel == .scanner ? .scanner : .manual)
            case .help: PairingHelp()
            }
        }
        .onChange(of: connection.cloudCurrentDeviceID) { _, _ in
            selection = nil
            showList = false
        }
        .onChange(of: connection.cloudSignedIn) { _, signedIn in
            if !signedIn && panel == .account { panel = nil }
        }
    }

    private var brand: some View {
        HStack(spacing: 9) {
            CorptieLoginIcon(side: 31).accessibilityHidden(true)
            Text(verbatim: "Corptie").font(.title3.weight(.semibold)).tracking(-0.6)
        }
    }

    private var header: some View {
        HStack(spacing: 8) {
            if let close {
                PairingCloseButton(action: close)
            }
            if let showProjects {
                Button("查看离线项目", action: showProjects).font(.callout)
                    .buttonStyle(.corptieInline)
            } else if directory.signedIn {
                brand
            }
            Spacer()
            if directory.signedIn {
                account(sidebar: false)
            } else {
                help
            }
        }
        .frame(minHeight: 48)
        .padding(.horizontal, 22).padding(.top, 4)
    }

    private var help: some View {
        Button { panel = .help } label: {
            Image(systemName: "questionmark.circle").font(.title3)
                .foregroundStyle(.secondary).frame(width: 44, height: 44)
        }
        .buttonStyle(.corptieCircle).accessibilityLabel("连接帮助")
        .accessibilityIdentifier("pairing.help")
    }

    private func account(sidebar: Bool) -> some View {
        Button { panel = .account } label: {
            HStack {
                AccountIdentityLabel(signedIn: true, style: sidebar ? .desktopWorkbench : .avatar)
                if sidebar {
                    Spacer()
                    Image(systemName: "chevron.forward").font(.caption).foregroundStyle(.secondary)
                }
            }
            .frame(minWidth: 44, minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.corptieContainer)
        .accessibilityLabel("我的账号")
        .accessibilityIdentifier("pairing.account")
    }

    private func welcome(wide: Bool, compact: Bool) -> some View {
        VStack(spacing: 0) {
            header
            ScrollView {
                VStack(spacing: 0) {
                    PairingArtwork(wide: wide, compact: compact)
                    Text("连接 Corptie")
                        .font(.title.weight(.semibold)).tracking(-0.75)
                        .accessibilityAddTraits(.isHeader)
                        .padding(.top, compact ? 18 : 40)
                    Text("随时查看和处理电脑上的任务")
                        .font(.subheadline).foregroundStyle(.secondary).padding(.top, 10)
                    let layout = wide ? AnyLayout(HStackLayout(spacing: 16)) : AnyLayout(VStackLayout(spacing: 14))
                    layout {
                        if connection.cloudAccountState == .storageUnavailable {
                            choice("重试读取账号凭据", subtitle: "请解锁设备后重试", icon: "arrow.clockwise",
                                   primary: true, id: "pairing.retry", action: refresh)
                        } else {
                            choice("登录 Corptie", subtitle: "远程连接同一账号下的 Mac 或 Windows", icon: "icloud",
                                   primary: true, id: "pairing.login") { showLogin = true }
                        }
                        choice("扫码配对", subtitle: "同一局域网内，无需登录", icon: "qrcode.viewfinder",
                               primary: false, id: "pairing.scan") { panel = .scanner }
                    }
                    .frame(maxWidth: wide ? 656 : 370)
                    .padding(.horizontal, 28).padding(.top, compact ? 24 : 46)
                    manual.padding(.top, 20)
                    feedback.padding(.horizontal, 24)
                }
                .frame(maxWidth: .infinity)
                .padding(.top, compact ? 12 : (wide ? 40 : 78))
                .padding(.bottom, 24)
                .multilineTextAlignment(.center)
            }
            .scrollBounceBehavior(.basedOnSize)
        }
    }

    private func choice(_ title: LocalizedStringKey, subtitle: LocalizedStringKey, icon: String,
                        primary: Bool, id: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 14) {
                Image(systemName: icon).font(.title2).frame(width: 28)
                VStack(alignment: .leading, spacing: 5) {
                    Text(title).font(.headline)
                    Text(subtitle).font(.footnote).opacity(0.75)
                }.multilineTextAlignment(.leading)
                Spacer(minLength: 0)
                Image(systemName: "chevron.forward").font(.caption.weight(.semibold)).opacity(0.75)
            }
            .padding(.horizontal, 20).padding(.vertical, 14)
            .frame(maxWidth: .infinity, minHeight: 85)
            .pairingSurface(primary: primary, radius: 14)
        }
        .buttonStyle(.corptieContainer).accessibilityIdentifier(id)
    }

    private func hero(host: PadPairingHost?, wide: Bool, compact: Bool) -> some View {
        VStack(spacing: 0) {
            if wide && host != nil {
                HStack {
                    if let showProjects {
                        Button("查看离线项目", action: showProjects).buttonStyle(.corptieInline)
                    }
                    Spacer()
                    help
                }.padding(.horizontal, 26).padding(.top, 12)
            } else {
                header
            }
            ScrollView {
                VStack(spacing: 0) {
                    let resume = host?.id == connection.disconnectedHost
                    PairingArtwork(icon: host?.icon ?? .macBookPro, wide: wide, compact: compact)
                    Text(host?.name ?? PadL10n("还没有可连接的主机"))
                        .font(.title.weight(.semibold)).tracking(-0.55)
                        .accessibilityAddTraits(.isHeader)
                        .padding(.horizontal, 20).padding(.top, compact ? 16 : 34)
                    if let host {
                        HStack(spacing: 6) {
                            Image(systemName: host.isCloud ? "icloud" : "wifi")
                            Text(host.isCloud ? "Corptie Cloud" : PadL10n("局域网"))
                            Text("·")
                            Text(resume ? PadL10n("已断开") : host.detail)
                        }.font(.subheadline).foregroundStyle(.secondary).padding(.top, 12)
                        if resume {
                            Text(host.detail).font(.footnote).foregroundStyle(.secondary).padding(.top, 5)
                        }
                    } else if connection.canSelectCloudHost {
                        Text("请在 Mac 或 Windows 上登录同一账号并开启远程连接。")
                            .font(.subheadline).foregroundStyle(.secondary).frame(maxWidth: 220).padding(.top, 12)
                    }
                    VStack(spacing: 14) {
                        if let host {
                            PairingAction(title: resume ? "重新连接" : "连接主机", primary: true) { connect(host) }
                                .disabled(host.isCloud && !connection.canSelectCloudHost)
                                .accessibilityIdentifier("pairing.connect")
                            if !wide {
                                PairingAction(title: "选择其他主机", icon: "arrow.left.arrow.right") { showList = true }
                                    .accessibilityIdentifier("pairing.switch")
                            }
                        } else {
                            PairingAction(title: refreshTitle, icon: "arrow.clockwise", primary: true, action: refresh)
                                .accessibilityIdentifier("pairing.refresh")
                            PairingAction(title: "扫码配对主机", icon: "qrcode.viewfinder") { panel = .scanner }
                                .accessibilityIdentifier("pairing.scan")
                        }
                        if !wide || host == nil {
                            if host != nil && shouldOfferCloudAction { cloudAction }
                            feedback
                        }
                    }
                    .frame(maxWidth: wide ? 304 : 370)
                    .padding(.horizontal, 28).padding(.top, compact ? 20 : 42)
                }
                .frame(maxWidth: .infinity)
                .multilineTextAlignment(.center)
                .padding(.top, compact ? 12 : (wide ? 96 : 84)).padding(.bottom, 20)
            }
            .scrollBounceBehavior(.basedOnSize)
            if host == nil { manual.padding(.bottom, 18) }
            else if !wide { scan.padding(.bottom, 18) }
        }
    }

    private func picker(_ directory: PadPairingDirectory, sidebar: Bool, selected: PadPairingTarget?) -> some View {
        VStack(spacing: 0) {
            if !sidebar { header }
            HStack(spacing: 8) {
                if sidebar {
                    if let close { PairingCloseButton(action: close) }
                    brand
                } else {
                    Text("选择主机").font(.title.bold()).accessibilityAddTraits(.isHeader)
                }
                Spacer()
                if directory.signedIn {
                    Button(action: refresh) {
                        Image(systemName: "arrow.clockwise").font(.body.weight(.medium))
                            .foregroundStyle(.secondary).frame(width: 44, height: 44)
                    }
                    .buttonStyle(.corptieCircle).accessibilityLabel(refreshTitle)
                    .accessibilityIdentifier("pairing.refresh")
                }
            }
            .padding(.leading, 26).padding(.trailing, 16).padding(.top, sidebar ? 20 : 26)

            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    if shouldOfferCloudAction { cloudAction }
                    feedback
                    if !directory.macs.isEmpty {
                        route("Corptie Cloud", icon: "icloud")
                        LazyVStack(spacing: 0) {
                            ForEach(directory.macs) { mac in
                                row(.cloud(mac), selected: selected, sidebar: sidebar,
                                    separator: !sidebar && mac.id != directory.macs.first?.id)
                            }
                        }
                        .modifier(PairingGroupStyle(sidebar: sidebar))
                    }
                    if !hosts.addresses.isEmpty {
                        route("局域网", icon: "wifi")
                        let ids = hosts.addresses.keys.sorted()
                        LazyVStack(spacing: 0) {
                            ForEach(ids, id: \.self) { id in
                                if let host = directory.host(.lan(id)) {
                                    row(host, selected: selected, sidebar: sidebar,
                                        separator: !sidebar && id != ids.first)
                                }
                            }
                        }
                        .modifier(PairingGroupStyle(sidebar: sidebar))
                    }
                }
                .padding(.horizontal, sidebar ? 18 : 26).padding(.vertical, 16)
            }
            .scrollBounceBehavior(.basedOnSize)
            VStack(alignment: sidebar ? .leading : .center, spacing: 6) {
                if sidebar {
                    scan
                } else {
                    PairingAction(title: "扫码配对新主机", icon: "qrcode.viewfinder") { panel = .scanner }
                        .accessibilityIdentifier("pairing.scan")
                }
                manual
                if sidebar && directory.signedIn {
                    Divider().padding(.vertical, 8)
                    account(sidebar: true)
                }
            }
            .frame(maxWidth: .infinity, alignment: sidebar ? .leading : .center)
            .padding(.horizontal, 27).padding(.vertical, 12)
        }
    }

    private func route(_ title: LocalizedStringKey, icon: String) -> some View {
        Label(title, systemImage: icon).font(.subheadline.weight(.medium))
            .foregroundStyle(.secondary).accessibilityAddTraits(.isHeader)
            .padding(.leading, 6).padding(.top, 18).padding(.bottom, 11)
    }

    private func row(_ host: PadPairingHost, selected: PadPairingTarget?, sidebar: Bool,
                     separator: Bool) -> some View {
        let isLast = host.id == connection.disconnectedHost
        let active = selected == host.id
        return Button {
            if sidebar { selection = host.id } else { connect(host) }
        } label: {
            HStack(spacing: 12) {
                DeviceBadge.image(for: host.icon).resizable().scaledToFit()
                    .frame(width: 40, height: 40).accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 4) {
                    Text(host.name).font(.body.weight(.semibold)).lineLimit(2)
                    if isLast { Text("上次连接").font(.caption).foregroundStyle(.secondary) }
                    Text(host.detail).font(.footnote).foregroundStyle(.secondary)
                }.multilineTextAlignment(.leading)
                Spacer(minLength: 0)
                if !sidebar && !typeSize.isAccessibilitySize {
                    Text("连接").font(.footnote.weight(.medium))
                        .padding(.horizontal, 14).frame(minHeight: 32)
                        .background(.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 8))
                }
            }
            .padding(.vertical, 10).padding(.horizontal, sidebar ? 10 : 15)
            .frame(maxWidth: .infinity, minHeight: sidebar ? 70 : 78)
            .background(Color.primary.opacity(active ? 0.07 : 0), in: RoundedRectangle(cornerRadius: 11))
            .overlay(alignment: .top) {
                if separator { Divider().padding(.leading, 68).padding(.trailing, 15) }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.corptieRow)
        .disabled(!sidebar && host.isCloud && !connection.canSelectCloudHost)
        .accessibilityAddTraits(active ? .isSelected : [])
        .accessibilityIdentifier(host.accessibilityID)
        .accessibilityHint(sidebar ? "查看主机详情" : "连接主机")
    }

    private var manual: some View {
        Button { panel = .manual } label: {
            Label("手动连接", systemImage: "keyboard")
                .font(.subheadline.weight(.medium)).frame(minHeight: 44)
        }
        .buttonStyle(.corptieInline).foregroundStyle(.secondary)
        .accessibilityIdentifier("pairing.manual")
    }

    private var scan: some View {
        Button { panel = .scanner } label: {
            Label("扫码配对新主机", systemImage: "qrcode.viewfinder")
                .font(.subheadline.weight(.medium)).frame(minHeight: 44)
        }
        .buttonStyle(.corptieInline).accessibilityIdentifier("pairing.scan")
    }

    private var needsLogin: Bool {
        profile.requiresProfileLogin || connection.cloudNeedsLogin ||
            connection.accountDirectory == .registrationRequiresLogin
    }

    private var shouldOfferCloudAction: Bool {
        !directory.signedIn || needsLogin || connection.cloudAccountNeedsRecovery ||
            connection.accountDirectory == .unavailable
    }

    private var refreshTitle: LocalizedStringKey {
        if needsLogin { return "重新登录" }
        if connection.cloudAccountState == .storageUnavailable { return "重试读取账号凭据" }
        if connection.cloudAccountNeedsRecovery { return "重试验证" }
        return connection.cloudSignedIn ? "刷新主机列表" : "登录 Corptie"
    }

    private var cloudAction: some View {
        PairingAction(title: refreshTitle, icon: "icloud", action: refresh)
            .accessibilityIdentifier("pairing.cloudAction")
    }

    private func refresh() {
        if connection.cloudAccountNeedsRecovery {
            Task { await connection.retryCloudRestore() }
        } else if needsLogin || !connection.cloudSignedIn {
            showLogin = true
        } else {
            Task { await connection.refreshCloudDevices(reportSuccess: false) }
        }
    }

    @ViewBuilder private var feedback: some View {
        if connection.busy || connection.cloudSignInPreparing {
            ProgressView().frame(maxWidth: .infinity).padding(.top, 8)
        } else {
            if let notice = accountMessage {
                Text(PadL10n(notice)).font(.footnote).foregroundStyle(.secondary)
                    .padding(.vertical, 6).accessibilityIdentifier("cloud-status")
            }
            if !connection.lanConnectionNotice.isEmpty {
                Text(PadL10n(connection.lanConnectionNotice)).font(.footnote).foregroundStyle(.secondary)
                    .padding(.vertical, 6).accessibilityIdentifier("lan-connection-status")
            }
            if panel == nil && !connection.notice.isEmpty {
                Text(PadL10n(connection.notice)).font(.footnote).foregroundStyle(.secondary)
                    .padding(.vertical, 6).accessibilityIdentifier("pairing-status")
            }
        }
    }

    private var accountMessage: String? {
        if profile.requiresProfileLogin { return "登录已失效，请重新登录" }
        if connection.accountDirectory == .registrationRequiresLogin { return "本机登记冲突，请重新登录。" }
        if connection.cloudAccountNeedsRecovery || connection.cloudNeedsLogin { return connection.cloudAccountStatus }
        if connection.accountDirectory == .unavailable { return "设备列表暂未刷新，请重试。" }
        if let notice = connection.targetNotice { return notice }
        return connection.cloudNotice.isEmpty ? nil : connection.cloudNotice
    }

    private func connect(_ host: PadPairingHost) {
        Task {
            guard !connection.busy, !connection.connected, connection.claim == nil else { return }
            connection.lanConnectionNotice = ""
            connection.notice = ""
            switch host {
            case .cloud(let mac):
                await connection.connectCloud(to: mac)
            case .lan(let id, let address, _):
                guard hosts.addresses[id] == address else { return }
                connection.serverID = id
                connection.address = address
                await connection.reconnect()
            }
        }
    }
}

private extension PadPairingHost {
    var isCloud: Bool {
        if case .cloud = self { return true }
        return false
    }

    var accessibilityID: String {
        switch id {
        case .cloud(let uuid): "pairing.cloud.\(uuid.uuidString)"
        case .lan(let id): "pairing.lan.\(id)"
        }
    }
}

private struct PairingGroupStyle: ViewModifier {
    let sidebar: Bool

    func body(content: Content) -> some View {
        if sidebar { content }
        else {
            content
                .background(.primary.opacity(0.045), in: RoundedRectangle(cornerRadius: 14))
                .overlay(RoundedRectangle(cornerRadius: 14).strokeBorder(.primary.opacity(0.09)))
        }
    }
}

private struct PairingAccountSheet: View {
    let connection: PadConnection
    @Environment(\.dismiss) private var dismiss
    @State private var workspace = PadWorkspace()

    var body: some View {
        NavigationStack {
            PadPhoneAccountPage(connection: connection, workspace: workspace)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("关闭") { dismiss() }.buttonStyle(.corptieInline)
                    }
                }
        }
    }
}
#endif
