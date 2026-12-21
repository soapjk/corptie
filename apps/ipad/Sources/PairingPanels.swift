#if os(iOS)
import SwiftUI
import CorptieConversation
import CorptieClientCore

extension View {
    func pairingSurface(primary: Bool, radius: CGFloat = 11) -> some View {
        let shape = RoundedRectangle(cornerRadius: radius, style: .continuous)
        return self
            .foregroundStyle(primary ? Color(uiColor: .systemBackground) : .primary)
            .background(Color.primary.opacity(primary ? 0.92 : 0.045), in: shape)
            .overlay { if !primary { shape.strokeBorder(.primary.opacity(0.10)) } }
            .contentShape(shape)
    }
}

struct PairingAction: View {
    let title: LocalizedStringKey
    var icon: String?
    var primary = false
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 9) {
                if let icon { Image(systemName: icon) }
                Text(title)
            }
            .font(.headline)
            .padding(.horizontal, 12).padding(.vertical, 8)
            .frame(maxWidth: .infinity, minHeight: 52)
            .pairingSurface(primary: primary)
        }
        .buttonStyle(.corptieContainer)
    }
}

struct PairingCloseButton: View {
    let action: () -> Void
    var body: some View {
        Button(action: action) {
            Image(systemName: "xmark").font(.subheadline.weight(.medium))
                .frame(width: 34, height: 34).background(.primary.opacity(0.06), in: Circle())
                .frame(width: 44, height: 44).contentShape(Rectangle())
        }
        .buttonStyle(.corptieShaped).accessibilityLabel("关闭")
        .accessibilityIdentifier("pairing.close")
    }
}

private struct PairingSheetTitle: View {
    let text: LocalizedStringKey
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        HStack {
            Text(text).font(.title2.bold()).accessibilityAddTraits(.isHeader)
            Spacer()
            PairingCloseButton { dismiss() }
        }
    }
}

struct PairingHelp: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 23) {
                PairingSheetTitle(text: "连接帮助")
                instruction("使用 Corptie Cloud", icon: "icloud",
                            detail: "在 Mac 上登录并开启远程连接。在这里登录同一账号，选择这台 Mac。")
                instruction("通过局域网配对", icon: "qrcode.viewfinder",
                            detail: "让两台设备接入同一局域网。打开 Mac 上的「设备接入」，扫码并在 Mac 上批准配对。")
                PairingAction(title: "知道了", primary: true) { dismiss() }
            }
            .padding(26)
        }
        .scrollBounceBehavior(.basedOnSize)
        .presentationDetents(typeSize.isAccessibilitySize ? [.large] : [.height(420), .large])
    }

    private func instruction(_ title: LocalizedStringKey, icon: String, detail: LocalizedStringKey) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Label(title, systemImage: icon).font(.headline)
            Text(detail).font(.subheadline).foregroundStyle(.secondary).lineSpacing(4).padding(.leading, 30)
        }
    }
}

/// One sheet owns the scanner, manual draft and approval. Switching modes tears down the camera.
struct PairingLANView: View {
    enum Page { case scanner, manual, approval }
    let connection: PadConnection
    @State private var page: Page
    @State private var form = PadManualPairing()
    @State private var requesting = false
    @State private var error = ""
    @State private var retry = 0
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var typeSize
    @FocusState private var focus: Field?
    private enum Field { case address, server, pairing, secret }

    init(connection: PadConnection, start: Page) {
        self.connection = connection
        _page = State(initialValue: connection.claim == nil ? start : .approval)
    }

    private var detents: Set<PresentationDetent> {
        if typeSize.isAccessibilitySize { return [.large] }
        switch page {
        case .scanner: return [.large]
        case .manual: return [.height(650), .large]
        case .approval: return [.height(error.isEmpty ? 380 : 480), .large]
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            switch page {
            case .scanner:
                PairingScannerView(onScan: scan) {
                    error = ""
                    page = .manual
                }
            case .manual: manual
            case .approval: approval
            }
        }
        .presentationDetents(detents)
        .interactiveDismissDisabled(requesting || connection.claim != nil)
        .onChange(of: connection.connected) { _, connected in
            if connected { dismiss() }
        }
        .task(id: requesting) {
            guard requesting else { return }
            await connection.requestPairing()
            requesting = false
            guard connection.claim != nil else {
                error = connection.notice
                return
            }
            form.secret = ""
            page = .approval
        }
        .task(id: connection.claim.map { "\($0.pairingId):\(retry)" }) {
            guard connection.claim != nil else { return }
            await connection.waitForApproval()
            if !Task.isCancelled && !connection.connected { error = connection.notice }
        }
        .onChange(of: connection.claim?.pairingId) { old, new in
            if old != nil && new == nil && !connection.connected { error = connection.notice }
        }
        .onDisappear {
            if !connection.connected && !requesting && connection.claim == nil { connection.cancelPairing() }
        }
    }

    private var manual: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                VStack(alignment: .leading, spacing: 6) {
                    PairingSheetTitle(text: "手动连接")
                    Text("在 Mac 的「设备接入」中查看配对信息。")
                        .font(.subheadline).foregroundStyle(.secondary)
                }
                field("主机地址", focus: .address) {
                    TextField("https://192.168.1.36:8443", text: $form.address)
                        .keyboardType(.URL).submitLabel(.next).onSubmit { focus = .server }
                }
                field("服务器 ID", focus: .server) {
                    TextField("输入 Server ID", text: $form.serverID)
                        .submitLabel(.next).onSubmit { focus = .pairing }
                }
                field("配对 ID", focus: .pairing) {
                    TextField("输入 Pairing ID", text: $form.pairingID)
                        .submitLabel(.next).onSubmit { focus = .secret }
                }
                field("配对密钥", focus: .secret) {
                    SecureField("输入配对密钥", text: $form.secret)
                        .submitLabel(.go).onSubmit(submit)
                }
                failure
                PairingAction(title: requesting ? "正在申请配对…" : "请求配对", primary: true, action: submit)
                    .disabled(!form.isComplete).accessibilityIdentifier("pairing.submit")
                Button { rescan() } label: {
                    Label("改用扫码配对", systemImage: "qrcode.viewfinder")
                        .font(.subheadline.weight(.medium))
                        .frame(maxWidth: .infinity, minHeight: 44)
                }
                .buttonStyle(.corptieInline).foregroundStyle(.secondary)
                .accessibilityIdentifier("pairing.rescan")
            }
            .padding(26)
            .textFieldStyle(.plain)
            .textInputAutocapitalization(.never).autocorrectionDisabled()
            .disabled(requesting)
        }
        .scrollBounceBehavior(.basedOnSize)
        .scrollDismissesKeyboard(.interactively)
    }

    private func field(_ title: LocalizedStringKey, focus id: Field, @ViewBuilder input: () -> some View) -> some View {
        VStack(alignment: .leading, spacing: 7) {
            Text(title).font(.subheadline.weight(.medium))
            HStack(spacing: 9) {
                if id == .secret { Image(systemName: "lock").foregroundStyle(.secondary) }
                input().focused($focus, equals: id).accessibilityLabel(title)
            }
            .padding(.horizontal, 14).frame(minHeight: 48)
            .corptieFieldBackground(cornerRadius: 10)
        }
    }

    @ViewBuilder private var failure: some View {
        if !error.isEmpty {
            Text(PadL10n(error)).font(.subheadline).foregroundStyle(.red)
                .accessibilityIdentifier("pairing-status")
        }
    }

    private var approval: some View {
        ScrollView {
            VStack(spacing: 16) {
                DeviceBadge.image(for: .imac).resizable().scaledToFit()
                    .frame(width: 90, height: 90)
                    .overlay(alignment: .bottomTrailing) {
                        Image(systemName: error.isEmpty ? "clock" : "exclamationmark.circle").font(.title3)
                            .padding(4).background(.background, in: Circle())
                    }
                    .accessibilityHidden(true)
                Text(PadL10n(requesting ? "正在申请配对…" : (error.isEmpty ? "等待主机批准" : "配对未完成")))
                    .font(.title2.weight(.semibold)).accessibilityAddTraits(.isHeader)
                if connection.claim != nil || requesting || !connection.secret.isEmpty {
                    Label(PadPairingHost.authority(connection.address), systemImage: "wifi")
                        .font(.subheadline).foregroundStyle(.secondary)
                }
                if error.isEmpty {
                    if requesting { ProgressView() }
                    else {
                        Text("请在 Mac 上批准这台设备的配对请求。批准后会自动连接。")
                            .font(.subheadline).foregroundStyle(.secondary).lineSpacing(4)
                    }
                } else {
                    failure
                    if connection.claim != nil {
                        PairingAction(title: "重试连接", primary: true) {
                            error = ""
                            connection.notice = ""
                            retry += 1
                        }
                    } else if !connection.secret.isEmpty {
                        PairingAction(title: "重试申请配对", primary: true) {
                            error = ""
                            requesting = true
                        }.accessibilityIdentifier("pairing-retry-request")
                    } else {
                        PairingAction(title: "重新扫码", primary: true, action: rescan)
                    }
                }
                PairingAction(title: "取消配对") {
                    connection.cancelPairing()
                    dismiss()
                }.disabled(requesting || connection.busy).accessibilityIdentifier("pairing.cancel")
            }
            .multilineTextAlignment(.center).padding(28)
        }
        .scrollBounceBehavior(.basedOnSize)
    }

    private func submit() {
        guard form.isComplete, !requesting else { return }
        focus = nil
        do {
            try connection.applyManualPairing(form)
            error = ""
            requesting = true
        } catch {
            self.error = "请检查 HTTPS 主机地址和配对信息。"
        }
    }

    private func rescan() {
        connection.cancelPairing()
        error = ""
        form.secret = ""
        page = .scanner
    }

    private func scan(_ payload: String) {
        guard page == .scanner else { return }
        page = .approval
        do {
            try connection.applyPairingCode(payload)
            requesting = true
        } catch DevicePairingCode.CodeError.expired {
            error = "配对二维码已过期，请在目标主机上重新生成。"
        } catch {
            self.error = "不是有效的 Corptie 配对二维码，请扫描目标主机的配对二维码。"
        }
    }
}
#endif
