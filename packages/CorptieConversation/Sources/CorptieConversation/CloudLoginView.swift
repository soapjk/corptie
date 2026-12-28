import SwiftUI
import CorptieClientCore

struct CloudLoginForm {
    enum Mode { case login, register, recover, resend }
    var mode = Mode.login
    var name = ""
    var email = ""
    var password = ""
    var visible = false
    var sent = false
    var registrationClosed = false
    var error: String?

    var address: String { email.trimmingCharacters(in: .whitespacesAndNewlines) }
    var displayName: String { name.trimmingCharacters(in: .whitespacesAndNewlines) }

    mutating func change(to next: Mode, sent: Bool = false) {
        mode = next
        password = ""
        visible = false
        self.sent = sent
        error = nil
    }

    var validationError: String? {
        if mode == .register && (displayName.isEmpty || displayName.utf16.count > 100) {
            return "请输入 1 到 100 个字符的显示名。"
        }
        let parts = address.split(separator: "@", omittingEmptySubsequences: false)
        guard address.utf16.count <= 320, parts.count == 2, parts.allSatisfy({ !$0.isEmpty }),
              !address.contains(where: \.isWhitespace) else { return CloudEmailError.invalidEmail.errorDescription }
        if mode == .login || mode == .register {
            if password.isEmpty { return "请输入密码。" }
            if password.utf16.count > 128 || (mode == .register && password.utf16.count < 8) {
                return CloudEmailError.invalidPassword.errorDescription
            }
        }
        return nil
    }

    mutating func handle(_ failure: CloudEmailError) {
        if failure == .unverified {
            change(to: .resend)
            return
        }
        if failure == .registrationClosed {
            registrationClosed = true
            change(to: .login)
        }
        if failure == .invalidCredentials { password = "" }
        error = failure.errorDescription
    }

    var title: String {
        if sent { return "请查收邮件" }
        switch mode {
        case .login: return "登录 Corptie"
        case .register: return "创建账号"
        case .recover: return "找回密码"
        case .resend: return "验证邮箱"
        }
    }

    var subtitle: String {
        switch mode {
        case .login:
            #if os(macOS)
            return "管理你的账号和设备"
            #else
            return "远程连接你的 Mac，继续处理任务"
            #endif
        case .register: return "注册后需验证邮箱"
        case .recover: return sent ? "如果该邮箱已注册，你会收到密码重置链接。" : "输入账号邮箱，获取密码重置链接"
        case .resend: return sent ? "请打开邮件中的验证链接，然后返回登录。" : "请先验证邮箱，再登录。"
        }
    }

    var action: String {
        switch mode {
        case .login: "登录"
        case .register: "创建账号"
        case .recover: "发送重置邮件"
        case .resend: "重新发送验证邮件"
        }
    }
}

/// The host installs the credential and handles device registration. Passwords
/// stay in this transient form and its request, never in shared account state.
public struct CloudLoginView: View {
    private let configuration: @MainActor () throws -> CloudOAuthConfiguration
    private let signIn: @MainActor (String, String) async throws -> Void
    private let close: @MainActor () -> Void
    private let pair: (@MainActor () -> Void)?
    private let busyChanged: @MainActor (Bool) -> Void
    private let icon: Image?
    private let recoveryOnly: Bool

    public init(icon: Image? = nil, recoveryEmail: String? = nil,
                configuration: @escaping @MainActor () throws -> CloudOAuthConfiguration,
                signIn: @escaping @MainActor (String, String) async throws -> Void,
                close: @escaping @MainActor () -> Void, pair: (@MainActor () -> Void)? = nil,
                busyChanged: @escaping @MainActor (Bool) -> Void = { _ in }) {
        self.icon = icon
        self.recoveryOnly = recoveryEmail != nil
        _form = State(initialValue: CloudLoginForm(mode: recoveryEmail == nil ? .login : .recover,
                                                  email: recoveryEmail ?? ""))
        self.configuration = configuration
        self.signIn = signIn
        self.close = close
        self.pair = pair
        self.busyChanged = busyChanged
    }

    private enum Field { case name, email, password }
    @Environment(\.colorScheme) private var scheme
    @FocusState private var focus: Field?
    @State private var form: CloudLoginForm
    @State private var request: Task<Void, Never>?
    private var busy: Bool { request != nil }
    private var dark: Bool { scheme == .dark }
    #if os(macOS)
    private let desktop = true
    #else
    private let desktop = false
    #endif
    private var registering: Bool { form.mode == .register }
    private var fieldHeight: CGFloat { desktop ? 44 : 52 }
    private var radius: CGFloat { desktop ? 8 : 11 }
    private var textSize: CGFloat { desktop ? 14 : 15 }

    public var body: some View {
        GeometryReader { proxy in
            let wide = !desktop && proxy.size.width >= 640
            let compact = registering || (!desktop && proxy.size.height < 640)
            ScrollView {
                VStack(spacing: 0) {
                    LoginHeading(icon: icon, title: form.title, subtitle: form.subtitle,
                                 desktop: desktop, wide: wide, compact: compact)
                        .padding(.top, desktop ? (compact ? 33 : 51) : (compact ? 50 : (wide ? 88 : 74)))
                    fields
                        .frame(maxWidth: desktop ? 340 : 370)
                        .padding(.horizontal, desktop ? 20 : 28)
                        .padding(.top, desktop ? (compact ? 12 : 33) : (compact ? 22 : (wide ? 38 : 43)))
                    if let pair, form.mode == .login, !recoveryOnly {
                        Spacer(minLength: 28)
                        Button(action: pair) {
                            Label("扫码配对主机", systemImage: "qrcode.viewfinder")
                                .font(.callout.weight(.medium))
                                .frame(minHeight: 44)
                        }
                        .buttonStyle(.corptieInline)
                        .foregroundStyle(.secondary)
                        .accessibilityIdentifier("login.pair")
                    }
                }
                .padding(.bottom, desktop ? 16 : 24)
                .frame(maxWidth: .infinity, minHeight: proxy.size.height, alignment: .top)
                .disabled(busy)
            }
            .scrollBounceBehavior(.basedOnSize)
            #if os(iOS)
            .scrollDismissesKeyboard(.interactively)
            .overlay(alignment: .topLeading) {
                Button {
                    if recoveryOnly || form.mode == .login { close() } else { change(.login) }
                } label: {
                    Image(systemName: "chevron.left")
                        .font(.system(size: 17, weight: .semibold))
                        .frame(width: 38, height: 38)
                        .background(.primary.opacity(0.06), in: Circle())
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.corptieShaped)
                .accessibilityLabel("返回")
                .disabled(busy)
                .padding(.leading, wide ? 25 : 17)
                .padding(.top, wide ? 12 : 4)
            }
            #endif
        }
        .background(LinearGradient(colors: [
            Color(white: dark ? (desktop ? 0.125 : 0.09) : 0.975),
            Color(white: dark ? (desktop ? 0.10 : 0.065) : 1)
        ], startPoint: .top, endPoint: UnitPoint(x: 0.5, y: 0.28)).ignoresSafeArea())
        .interactiveDismissDisabled(busy)
        .onDisappear { request?.cancel() }
    }

    private var fields: some View {
        VStack(spacing: 0) {
            if form.sent {
                Text(form.address).textSelection(.enabled).multilineTextAlignment(.center)
            } else {
                VStack(spacing: desktop ? (registering ? 12 : 21) : 23) {
                    if registering {
                        input(.name, "显示名", "person") {
                            TextField("请输入显示名", text: $form.name)
                                #if os(iOS)
                                .textContentType(.name)
                                #endif
                                .submitLabel(.next)
                                .onSubmit { focus = .email }
                        }
                    }
                    input(.email, "邮箱", "envelope") {
                        TextField("请输入邮箱地址", text: $form.email)
                            .textContentType(.username)
                            #if os(iOS)
                            .keyboardType(.emailAddress)
                            .textInputAutocapitalization(.never)
                            #endif
                            .submitLabel(form.mode == .login || registering ? .next : .send)
                            .onSubmit {
                                if form.mode == .login || registering { focus = .password } else { submit() }
                            }
                    }
                    if form.mode == .login || registering {
                        input(.password, "密码", "lock") {
                            let prompt = registering ? "至少 8 个字符" : "请输入密码"
                            Group {
                                if form.visible {
                                    TextField(prompt, text: $form.password)
                                        #if os(iOS)
                                        .textInputAutocapitalization(.never)
                                        #endif
                                } else {
                                    SecureField(prompt, text: $form.password)
                                }
                            }
                            .textContentType(registering ? .newPassword : .password)
                            .submitLabel(.go)
                            .onSubmit(submit)
                        }
                    }
                }
                if let error = form.error {
                    Text(error).font(.callout).foregroundStyle(.red)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.top, 10).accessibilityIdentifier("login.error")
                }
                Button(action: submit) {
                    Text(busy ? "正在处理…" : form.action)
                        .font(.system(size: desktop ? 15 : 17, weight: .semibold))
                        .foregroundStyle(dark ? Color.black : Color.white)
                        .frame(maxWidth: .infinity, minHeight: fieldHeight)
                        .background(Color(white: dark ? 0.95 : 0.105), in: RoundedRectangle(cornerRadius: radius))
                        .contentShape(Rectangle())
                }
                .buttonStyle(.corptieShaped)
                .accessibilityIdentifier("login.submit")
                .padding(.top, form.error != nil || (desktop && registering) ? 12 : (desktop ? 27 : 30))
            }
            if recoveryOnly {
                Button(form.sent ? "完成" : "取消", action: close)
                    .buttonStyle(.corptieInline)
                    .frame(minHeight: desktop ? 24 : 44)
                    .padding(.top, 16)
            } else if form.mode != .login || !form.registrationClosed {
                HStack(spacing: 4) {
                    if form.mode == .login { Text("还没有账号？").foregroundStyle(.secondary) }
                    Button {
                        change(form.mode == .login ? .register : .login)
                    } label: {
                        Text(form.mode == .login ? "创建账号" : "返回登录")
                            .fontWeight(.medium)
                            .frame(minHeight: desktop ? 24 : 44)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.corptieInline)
                }
                .padding(.top, desktop ? (registering ? 10 : 21) : 14)
            }
        }
        .font(.system(size: textSize))
    }

    private func input<Content: View>(_ field: Field, _ title: String, _ symbol: String,
                                     @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: desktop ? 8 : 9) {
            HStack {
                Text(title).fontWeight(.medium).accessibilityHidden(true)
                Spacer()
                if field == .password && form.mode == .login {
                    Button {
                        change(.recover)
                    } label: {
                        Text("忘记密码？")
                            .font(.system(size: desktop ? 13 : 15))
                            .frame(minHeight: desktop ? 21 : 44)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.corptieInline)
                    .foregroundStyle(.secondary)
                    .padding(.vertical, desktop ? 0 : -11)
                }
            }
            .frame(minHeight: desktop ? 21 : 22)
            HStack(spacing: desktop ? 10 : 12) {
                Image(systemName: symbol).frame(width: desktop ? 17 : 20)
                    .foregroundStyle(.secondary).accessibilityHidden(true)
                content()
                    .textFieldStyle(.plain)
                    .font(.system(size: desktop ? 14 : 16))
                    .autocorrectionDisabled()
                    .focused($focus, equals: field)
                    .accessibilityLabel(Text(title))
                if field == .password {
                    Button {
                        form.visible.toggle()
                        focus = .password
                    } label: {
                        Image(systemName: form.visible ? "eye.slash" : "eye")
                            .foregroundStyle(.secondary)
                            .frame(width: desktop ? 32 : 44, height: desktop ? 32 : 44)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.corptieInline)
                    .padding(.trailing, desktop ? -7 : -11)
                    .accessibilityLabel(form.visible ? "隐藏密码" : "显示密码")
                }
            }
            .padding(.horizontal, desktop ? 13 : 15)
            .frame(minHeight: fieldHeight)
            .background(Color.primary.opacity(focus == field ? 0.085 : (dark ? 0.055 : 0.035)),
                        in: RoundedRectangle(cornerRadius: radius))
            .overlay(RoundedRectangle(cornerRadius: radius).strokeBorder(.primary.opacity(0.10), lineWidth: 1)
                .allowsHitTesting(false))
        }
    }

    private func change(_ next: CloudLoginForm.Mode) {
        focus = nil
        form.change(to: next)
    }

    private func submit() {
        guard !busy, !form.sent else { return }
        form.error = form.validationError
        guard form.error == nil else { return }
        focus = nil
        form.visible = false
        busyChanged(true)
        request = Task { @MainActor in
            defer { request = nil; busyChanged(false) }
            do {
                switch form.mode {
                case .login:
                    try await signIn(form.address, form.password)
                    form.password = ""
                    if !Task.isCancelled { close() }
                case .register:
                    try await CloudOAuthTokenClient(configuration: configuration())
                        .createAccount(name: form.displayName, email: form.address, password: form.password)
                    form.change(to: .resend, sent: true)
                case .recover:
                    try await CloudOAuthTokenClient(configuration: configuration()).requestPasswordReset(email: form.address)
                    form.change(to: .recover, sent: true)
                case .resend:
                    try await CloudOAuthTokenClient(configuration: configuration()).resendVerification(email: form.address)
                    form.change(to: .resend, sent: true)
                }
            } catch is CancellationError {
                return
            } catch let update as ClientUpdateRequired {
                form.error = update.message
            } catch let error as CloudEmailError {
                form.handle(error)
            } catch is URLError {
                form.error = "暂时无法连接，请检查网络后重试。"
            } catch {
                form.error = "未能完成账号操作，请稍后重试。"
            }
        }
    }
}

#if os(iOS)
public struct CorptieLoginIcon: View {
    private let side: CGFloat
    public init(side: CGFloat) { self.side = side }

    public var body: some View {
        CorptieStartupTie(animated: false)
            .background(LinearGradient(colors: [Color(red: 0.91, green: 0.85, blue: 0.95),
                                                Color(red: 0.69, green: 0.60, blue: 0.79),
                                                Color(red: 0.52, green: 0.44, blue: 0.60)],
                                       startPoint: .topLeading, endPoint: .bottomTrailing),
                        in: RoundedRectangle(cornerRadius: side * 0.22))
            .frame(width: side, height: side)
    }
}
#endif

private struct LoginHeading: View {
    let icon: Image?
    let title: String
    let subtitle: String
    let desktop: Bool
    let wide: Bool
    let compact: Bool

    var body: some View {
        let side: CGFloat = compact ? 56 : (desktop ? 77 : 92)
        VStack(spacing: 0) {
            ZStack {
                #if os(iOS)
                CorptieLoginIcon(side: side * 0.87)
                #else
                icon?.resizable().scaledToFit()
                #endif
            }
            .frame(width: side, height: side)
            .frame(maxWidth: .infinity)
            .background {
                LoginWeave()
                    .stroke(Color.secondary.opacity(0.24), lineWidth: 0.64)
                    .frame(height: wide ? 300 : (desktop ? 166 : 176))
                    .allowsHitTesting(false)
            }
            .accessibilityHidden(true)
            Text(title)
                .font(.system(size: desktop ? 26 : 30, weight: .semibold))
                .tracking(-0.65)
                .padding(.top, compact ? 4 : (desktop ? 13 : 17))
                .accessibilityAddTraits(.isHeader)
            Text(subtitle)
                .font(.system(size: desktop ? 14 : 15))
                .foregroundStyle(.secondary)
                .padding(.horizontal, 24)
                .padding(.top, desktop ? 8 : 10)
        }
        .multilineTextAlignment(.center)
    }
}

public struct LoginWeave: Shape {
    public init() {}
    private static let lines = Path { path in
        for index in 0...18 {
            let t = CGFloat(index) / 18
            path.move(to: CGPoint(x: -8, y: 41 + 80 * t))
            path.addCurve(to: CGPoint(x: 226, y: 81 - 2 * t), control1: CGPoint(x: 66, y: 8 + 112 * t),
                          control2: CGPoint(x: 141, y: 147 - 14 * t))
            path.addCurve(to: CGPoint(x: 464, y: 69 + 17 * t), control1: CGPoint(x: 311, y: 15 + 10 * t),
                          control2: CGPoint(x: 373, y: 27 + 108 * t))
        }
    }

    public func path(in rect: CGRect) -> Path {
        Self.lines.applying(CGAffineTransform(scaleX: rect.width / 454, y: rect.height / 166))
    }
}
