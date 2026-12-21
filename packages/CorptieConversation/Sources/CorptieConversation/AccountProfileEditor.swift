import CorptieClientCore
import SwiftUI
import WebKit
import ImageIO
import UniformTypeIdentifiers
#if os(iOS)
import PhotosUI
#endif

/// Profile changes require a fresh interactive website session. The browser owns that
/// short-lived session. Neither OAuth tokens nor browser cookies cross the bridge.
@MainActor
private final class AccountEditAuthorization: NSObject, ObservableObject, WKNavigationDelegate {
    enum Stage { case signingIn, ready, failed }
    @Published private(set) var stage: Stage = .signingIn
    private let endpoint: BackendEndpoint
    private var browser: WKWebView?

    init(endpoint: BackendEndpoint) {
        self.endpoint = endpoint
    }

    func begin() -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        let view = WKWebView(frame: .zero, configuration: configuration)
        view.navigationDelegate = self
        browser = view
        view.load(URLRequest(url: endpoint.baseURL.appending(path: "auth/sign-in")))
        return view
    }

    func close() {
        browser?.navigationDelegate = nil
        browser?.stopLoading()
        browser = nil
        stage = .signingIn
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction) async -> WKNavigationActionPolicy {
        guard browser === webView, navigationAction.targetFrame?.isMainFrame == true,
              let url = navigationAction.request.url, endpoint.contains(url),
              url.path == "/account" || url.path.hasPrefix("/auth/") else { return .cancel }
        return .allow
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard webView === browser, let url = webView.url, endpoint.contains(url), url.path == "/account" else { return }
        stage = .ready
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        if webView === browser, (error as? URLError)?.code != .cancelled { stage = .failed }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        if webView === browser, (error as? URLError)?.code != .cancelled { stage = .failed }
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        if webView === browser { stage = .failed }
    }

    func write(_ edit: AccountProfileEdit) async throws -> String? {
        guard stage == .ready, let browser, let page = browser.url,
              endpoint.contains(page), page.path == "/account" else { throw AccountEditError.signInFailed }

        // Pass data as structured arguments, never as source. Bind the website
        // subject to the authenticated app subject before sending any change.
        let script = """
        if (location.origin !== new URL(base).origin || location.pathname !== '/account') return 'signIn';
        const options = { credentials: 'same-origin', cache: 'no-store', redirect: 'error' };
        try {
            const session = await fetch('/api/auth/get-session', options);
            if (!session.ok) return 'signIn';
            const { user } = await session.json();
            if (!user || user.id !== subject) return 'differentAccount';
        } catch { return 'signIn'; }
        const body = { subject, name: displayName };
        if (changesPicture) body.picture = picture || null;
        const result = await fetch('/v1/account', {
            ...options, method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body)
        });
        if (result.status === 401 || result.status === 403) return 'signIn';
        if (result.status === 404) return 'upgrade';
        if (result.status >= 400 && result.status < 500) return 'rejected';
        if (!result.ok) return 'unconfirmed';
        const saved = await result.json();
        if (saved.sub !== subject || saved.name !== displayName) return 'unconfirmed';
        return 'saved:' + (saved.picture || '');
        """
        let arguments: [String: Any] = [
            "base": endpoint.baseURL.absoluteString, "subject": edit.subject,
            "displayName": edit.name, "changesPicture": edit.changesPicture, "picture": edit.picture ?? ""
        ]
        return try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<String?, Error>) in
            browser.callAsyncJavaScript(script, arguments: arguments, in: nil, in: .defaultClient) { result in
                switch (try? result.get()) as? String {
                case let reply? where reply.hasPrefix("saved:"): continuation.resume(returning: String(reply.dropFirst(6)))
                case "upgrade": continuation.resume(throwing: AccountEditError.upgrade)
                case "differentAccount": continuation.resume(throwing: AccountEditError.accountChanged)
                case "signIn": continuation.resume(throwing: AccountEditError.signInFailed)
                case "rejected": continuation.resume(throwing: AccountEditError.rejected)
                default: continuation.resume(throwing: AccountEditError.unconfirmed)
                }
            }
        }
    }
}

#if os(macOS)
private struct AccountSignInBrowser: NSViewRepresentable {
    let authorization: AccountEditAuthorization
    func makeNSView(context: Context) -> WKWebView { authorization.begin() }
    func updateNSView(_ view: WKWebView, context: Context) {}
}
#else
private struct AccountSignInBrowser: UIViewRepresentable {
    let authorization: AccountEditAuthorization
    func makeUIView(context: Context) -> WKWebView { authorization.begin() }
    func updateUIView(_ view: WKWebView, context: Context) {}
}
#endif

struct AccountProfileEditor: View {
    @Environment(\.conversationStrings) private var strings
    @Environment(\.dismiss) private var dismiss
    @ObservedObject private var store: AccountProfileStore
    @StateObject private var authorization: AccountEditAuthorization
    private let profile: CloudAccountProfile
    private let generation: UUID
    @State private var name: String
    @State private var picture: String
    @State private var change: AccountProfileEdit?
    @State private var feedback: String?
    @State private var preview: CGImage?
    @State private var processing = false
    #if os(iOS)
    @State private var photo: PhotosPickerItem?
    #else
    @State private var choosing = false
    #endif

    init(store: AccountProfileStore, profile: CloudAccountProfile, endpoint: BackendEndpoint) {
        self.store = store
        self.profile = profile
        generation = store.generation
        _name = State(initialValue: profile.name ?? "")
        _picture = State(initialValue: profile.picture ?? "")
        _authorization = StateObject(wrappedValue: AccountEditAuthorization(endpoint: endpoint))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack {
                Text("编辑资料", bundle: .module).font(.headline)
                Spacer()
                Button(strings("取消")) { dismiss() }.buttonStyle(.corptieInline)
                    .keyboardShortcut(.cancelAction).disabled(store.busy)
            }
            if let change {
                switch authorization.stage {
                case .signingIn:
                    Text("请在 Cloud 登录页验证当前账号。验证后仍需确认保存。", bundle: .module)
                        .font(.callout).foregroundStyle(.secondary)
                case .failed:
                    Text("无法打开 Cloud 验证页，请检查网络后重试。", bundle: .module)
                case .ready:
                    avatar
                    Text("将显示名设为「\(change.name)」").font(.headline).lineLimit(3)
                    Text("确认后将更新同一账号下各设备的资料。", bundle: .module).font(.callout).foregroundStyle(.secondary)
                }
                // Keep the verified page mounted until the confirmed write finishes.
                AccountSignInBrowser(authorization: authorization)
                    .frame(height: authorization.stage == .signingIn ? nil : 0)
                    .clipped()
                    .disabled(authorization.stage != .signingIn)
                    .accessibilityHidden(authorization.stage != .signingIn)
            } else {
                ScrollView {
                    VStack(alignment: .leading, spacing: 12) {
                        HStack(spacing: 12) {
                            avatar
                            #if os(iOS)
                            PhotosPicker(selection: $photo, matching: .images) { Text("更换头像", bundle: .module) }
                                .buttonStyle(.corptieAction)
                            #else
                            Button(strings("更换头像…")) { choosing = true }.buttonStyle(.corptieAction)
                            #endif
                            Button(strings("使用默认头像")) {
                                preview = nil
                                picture = ""
                                feedback = nil
                            }.buttonStyle(.corptieInline).disabled(picture.isEmpty)
                        }
                        .disabled(processing)
                        if processing { ProgressView(strings("正在处理图片…")) }
                        Text("显示名", bundle: .module).font(.subheadline)
                        TextField(strings("显示名"), text: $name).corptieTextField()
                        Text("显示名限 1 到 100 个字符。确认保存时只上传裁剪后的头像。", bundle: .module)
                            .font(.caption).foregroundStyle(.secondary)
                        Text("请在 Cloud 验证同一账号，然后确认保存。", bundle: .module)
                            .font(.callout).foregroundStyle(.secondary)
                    }.frame(maxWidth: .infinity, alignment: .leading)
                }
            }
            if let feedback { Text(feedback).font(.callout).foregroundStyle(.secondary) }
            Spacer(minLength: 0)
            HStack {
                if let change {
                    Button(strings("返回编辑")) {
                        authorization.close()
                        self.change = nil
                        feedback = nil
                    }.buttonStyle(.corptieAction).disabled(store.busy)
                    Spacer()
                    if store.busy { ProgressView().controlSize(.small) }
                    Button(strings("保存")) { save(change) }.buttonStyle(.corptiePrimary)
                        .disabled(authorization.stage != .ready || store.phase != .ready)
                } else {
                    Spacer()
                    Button(strings("验证账号")) {
                        do {
                            change = try AccountProfileEdit(profile: profile, name: name, picture: picture)
                            feedback = nil
                        } catch { feedback = error.localizedDescription }
                    }
                    .buttonStyle(.corptiePrimary)
                    .disabled(processing || (name == (profile.name ?? "") && picture == (profile.picture ?? "")))
                }
            }
        }
        .padding(20)
        #if os(macOS)
        .frame(width: 460, height: change != nil && authorization.stage == .signingIn ? 560 : 390)
        #endif
        #if os(iOS)
        .onChange(of: photo) { _, item in
            guard let item else { return }
            preparePicture {
                guard let data = try await item.loadTransferable(type: Data.self) else { throw AccountEditError.invalidPicture }
                return try ClientImageProcessor.jpegData(from: data, avatar: true)
            }
            photo = nil
        }
        #else
        .fileImporter(isPresented: $choosing, allowedContentTypes: [.image]) { selection in
            switch selection {
            case .success(let url): preparePicture { try ClientImageProcessor.jpegData(from: url, avatar: true) }
            case .failure(let error):
                if (error as? CocoaError)?.code != .userCancelled { feedback = AccountEditError.invalidPicture.localizedDescription }
            }
        }
        #endif
        .interactiveDismissDisabled(store.busy)
        .onDisappear { authorization.close() }
    }

    private var avatar: some View {
        AccountAvatar(profile: profile, image: picture.isEmpty ? nil : preview ?? store.avatar, size: 64)
    }

    private func preparePicture(_ process: @escaping @Sendable () async throws -> Data) {
        guard !processing else { return }
        processing = true
        feedback = nil
        Task {
            defer { processing = false }
            do {
                let result = try await Task.detached(priority: .userInitiated) { () throws -> (String, CGImage) in
                    let data = try await process()
                    guard data.count <= 45_000, let source = CGImageSourceCreateWithData(data as CFData, nil),
                          let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else { throw AccountEditError.invalidPicture }
                    return (CloudAccountProfile.jpegPrefix + data.base64EncodedString(), image)
                }.value
                guard store.generation == generation else { return }
                (picture, preview) = result
            } catch {
                feedback = AccountEditError.invalidPicture.localizedDescription
            }
        }
    }

    private func save(_ edit: AccountProfileEdit) {
        Task {
            guard store.phase == .ready, change == edit else { return }
            do {
                try await store.save(edit, generation: generation) { try await authorization.write(edit) }
                dismiss()
            } catch is CancellationError {
                dismiss()
            } catch {
                feedback = error.localizedDescription
                authorization.close()
                change = nil
                if store.phase != .ready { dismiss() }
            }
        }
    }
}
