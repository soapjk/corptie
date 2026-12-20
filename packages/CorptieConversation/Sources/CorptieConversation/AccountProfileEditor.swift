import CorptieClientCore
import SwiftUI
import WebKit

/// Better Auth's update-user requires a website session. The browser owns that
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

    func write(_ edit: AccountProfileEdit) async throws {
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
        const result = await fetch('/api/auth/update-user', {
            ...options, method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: displayName, image: picture || null })
        });
        if (result.status === 401) return 'signIn';
        if (result.status >= 400 && result.status < 500) return 'rejected';
        return result.ok && (await result.json()).status === true ? 'saved' : 'unconfirmed';
        """
        let arguments: [String: Any] = [
            "base": endpoint.baseURL.absoluteString, "subject": edit.subject,
            "displayName": edit.name, "picture": edit.picture ?? ""
        ]
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            browser.callAsyncJavaScript(script, arguments: arguments, in: nil, in: .defaultClient) { result in
                switch (try? result.get()) as? String {
                case "saved": continuation.resume()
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
    @Environment(\.dismiss) private var dismiss
    @ObservedObject private var store: AccountProfileStore
    @StateObject private var authorization: AccountEditAuthorization
    private let profile: CloudAccountProfile
    private let generation: UUID
    @State private var name: String
    @State private var picture: String
    @State private var change: AccountProfileEdit?
    @State private var feedback: String?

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
                Text("编辑资料").font(.headline)
                Spacer()
                Button("取消") { dismiss() }.buttonStyle(.corptieInline)
                    .keyboardShortcut(.cancelAction).disabled(store.busy)
            }
            if let change {
                switch authorization.stage {
                case .signingIn:
                    Text("请在 Cloud 登录页验证当前账号。验证后仍需确认保存。")
                        .font(.callout).foregroundStyle(.secondary)
                case .failed:
                    Text("无法打开 Cloud 验证页，请检查网络后重试。")
                case .ready:
                    Text("将用户名设为「\(change.name)」").font(.headline)
                    Text(change.picture ?? "使用默认头像").lineLimit(3).foregroundStyle(.secondary)
                }
                // Keep the verified page mounted until the confirmed write finishes.
                AccountSignInBrowser(authorization: authorization)
                    .frame(height: authorization.stage == .signingIn ? nil : 0)
                    .clipped()
                    .disabled(authorization.stage != .signingIn)
                    .accessibilityHidden(authorization.stage != .signingIn)
            } else {
                VStack(alignment: .leading, spacing: 6) {
                    Text("用户名").font(.subheadline)
                    TextField("用户名", text: $name).corptieTextField()
                    Text("头像地址").font(.subheadline).padding(.top, 6)
                    TextField("HTTPS 图片地址，留空使用默认头像", text: $picture)
                        .autocorrectionDisabled().corptieTextField()
                    Text("请使用公开图片地址。修改资料需要在 Cloud 登录页验证同一账号。")
                        .font(.caption).foregroundStyle(.secondary)
                }
            }
            if let feedback { Text(feedback).font(.callout).foregroundStyle(.secondary) }
            Spacer(minLength: 0)
            HStack {
                if let change {
                    Button("返回编辑") {
                        authorization.close()
                        self.change = nil
                        feedback = nil
                    }.buttonStyle(.corptieAction).disabled(store.busy)
                    Spacer()
                    if store.busy { ProgressView().controlSize(.small) }
                    Button("保存") { save(change) }.buttonStyle(.corptiePrimary)
                        .disabled(authorization.stage != .ready || store.phase != .ready)
                } else {
                    Spacer()
                    Button("验证账号") {
                        do {
                            change = try AccountProfileEdit(profile: profile, name: name, picture: picture)
                            feedback = nil
                        } catch { feedback = error.localizedDescription }
                    }
                    .buttonStyle(.corptiePrimary)
                    .disabled(name == (profile.name ?? "") && picture == (profile.picture ?? ""))
                }
            }
        }
        .padding(20)
        #if os(macOS)
        .frame(width: 460, height: change != nil && authorization.stage == .signingIn ? 560 : 340)
        #endif
        .interactiveDismissDisabled(store.busy)
        .onDisappear { authorization.close() }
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
