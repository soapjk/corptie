#if os(macOS)
import SwiftUI
import WebKit

/// One web view per selected, immutable version. Its only resource is supplied
/// from memory, with the sandbox active before any author markup is parsed.
struct ResourceHTMLPreview: NSViewRepresentable {
    let html: String
    let failed: () -> Void

    func makeCoordinator() -> Coordinator { Coordinator(html: html, failed: failed) }

    func makeNSView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.setURLSchemeHandler(context.coordinator, forURLScheme: "corptie-preview")
        let view = WKWebView(frame: .zero, configuration: configuration)
        view.navigationDelegate = context.coordinator
        view.uiDelegate = context.coordinator
        view.load(URLRequest(url: Coordinator.document))
        return view
    }

    func updateNSView(_ view: WKWebView, context: Context) {}

    static func dismantleNSView(_ view: WKWebView, coordinator: Coordinator) {
        view.navigationDelegate = nil
        view.uiDelegate = nil
        view.stopLoading()
    }

    @MainActor final class Coordinator: NSObject, WKURLSchemeHandler, WKNavigationDelegate, WKUIDelegate {
        static let document = URL(string: "corptie-preview://document/")!
        private let html: String
        private let failed: () -> Void

        init(html: String, failed: @escaping () -> Void) {
            self.html = html
            self.failed = failed
        }

        func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
            guard task.request.url == Self.document,
                  let response = HTTPURLResponse(url: Self.document, statusCode: 200, httpVersion: nil,
                      headerFields: [
                        "Content-Type": "text/html; charset=utf-8",
                        "Cache-Control": "no-store",
                        "Content-Security-Policy": "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; base-uri 'none'; form-action 'none'"
                      ]) else {
                task.didFailWithError(URLError(.unsupportedURL))
                return
            }
            task.didReceive(response)
            task.didReceive(Data(html.utf8))
            task.didFinish()
        }

        func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {}

        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
            guard action.targetFrame?.isMainFrame == true, !action.shouldPerformDownload,
                  let url = action.request.url,
                  url == Self.document || url.absoluteString.hasPrefix(Self.document.absoluteString + "#")
            else { return .cancel }
            return .allow
        }

        func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                     initiatedByFrame frame: WKFrameInfo) async -> [URL]? { nil }

        func webView(_ webView: WKWebView, decideMediaCapturePermissionsFor origin: WKSecurityOrigin,
                     initiatedBy frame: WKFrameInfo, type: WKMediaCaptureType) async -> WKPermissionDecision { .deny }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { failed() }
        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { failed() }
        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { failed() }
    }
}
#endif
