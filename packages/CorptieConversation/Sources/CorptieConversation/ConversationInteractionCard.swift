import SwiftUI
import WebKit
import CorptieClientCore

public struct ConversationInteractionCard: View {
    let messageID: String
    let definition: MessageInteraction
    let endpoint: @MainActor () async throws -> InteractionEndpoint
    let resized: () -> Void
    @State private var height: CGFloat = 160
    @State private var failed = false
    @Environment(\.colorScheme) private var scheme
    @ScaledMetric private var fontSize: CGFloat = 15

    public init(messageID: String, definition: MessageInteraction, resized: @escaping () -> Void = {},
                endpoint: @escaping @MainActor () async throws -> InteractionEndpoint) {
        self.messageID = messageID
        self.definition = definition
        self.resized = resized
        self.endpoint = endpoint
    }

    public var body: some View {
        if failed {
            VStack(alignment: .leading, spacing: 6) {
                Text(definition.spec["title"].text ?? "记录").fontWeight(.semibold)
                ForEach(definition.spec["items"].items.indices, id:\.self) { index in
                    let item = definition.spec["items"].items[index]
                    Text((item["name"].text ?? "") + "　" + String(Int(item["target"].number ?? 0)) + (definition.spec["unit"].text ?? ""))
                }
                Text("无法载入记录控件").foregroundStyle(.secondary)
            }
        } else {
            InteractionSurface(card:self, dark:scheme == .dark, size:fontSize)
                .frame(maxWidth:.infinity).frame(height:height)
                .id(messageID + definition.definitionKey + (definition.spec["presentation"].text ?? ""))
        }
    }
    fileprivate func measure(_ next: CGFloat) {
        guard next > 0, next <= 32_768, height != next else { return }
        height = next
        resized()
    }
    fileprivate func fail() { failed = true; resized() }
}

extension ConversationInteractionCard {
    static let page: String? = {
        guard let bundle = ConversationDetailWebRegistry.resourceBundle,
              let lit = bundle.url(forResource:"lit",withExtension:"mjs",subdirectory:"InteractionWeb"),
              let card = bundle.url(forResource:"card",withExtension:"mjs",subdirectory:"InteractionWeb"),
              let library = try? Data(contentsOf:lit),
              let source = try? String(contentsOf:card,encoding:.utf8) else { return nil }
        let module = source.replacingOccurrences(of:"'./lit.mjs'",with:"'data:text/javascript;base64,"+library.base64EncodedString()+"'")
        let nonce = UUID().uuidString
        return """
        <!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-\(nonce)' data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
        <style>body{margin:0;font-family:system-ui;color:CanvasText}#card{display:block}</style>
        <div id="card"></div>
        <script type="module" nonce="\(nonce)">
        \(module)
        const host = window.webkit.messageHandlers.recordCard
        const target = document.getElementById('card'), pending = new Map()
        let seq = 0
        window.complete = (id,body,failed) => {
          const pair = pending.get(id)
          if (pair) { pending.delete(id); pair[failed?1:0](JSON.parse(body)) }
        }
        window.bindCard = spec => {
          window.record = mountInteraction(target,JSON.parse(spec),event=>new Promise((resolve,reject)=>{
            pending.set(++seq,[resolve,reject]);host.postMessage({id:seq,event})
          }))
          let height = 0
          new ResizeObserver(([entry])=>{
            const next = Math.ceil(entry.contentRect.height)
            if(next && height!==next) { height=next;host.postMessage({height}) }
          }).observe(target)
        }
        host.postMessage({ready:true})
        </script>
        """
    }()

}

@MainActor
private final class CardBridge: NSObject, WKScriptMessageHandler, WKNavigationDelegate {
    let card: ConversationInteractionCard
    weak var web: WKWebView?
    var endpoint: InteractionEndpoint?
    var observation: Task<Void,Never>?
    var dark = false
    var size: CGFloat = 15
    var ready = false
    init(_ card: ConversationInteractionCard) { self.card = card }

    func make() -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.userContentController.add(self,name:"recordCard")
        let view = WKWebView(frame:.zero,configuration:config)
        web = view
        view.navigationDelegate = self
        view.underPageBackgroundColor = .clear
        #if !os(macOS)
        view.isOpaque = false
        // The transcript owns the safe area. The embedded page fits its DOM height.
        view.scrollView.contentInsetAdjustmentBehavior = .never
        view.scrollView.isScrollEnabled = false
        view.scrollView.bounces = false
        #endif
        if let page = ConversationInteractionCard.page { view.loadHTMLString(page,baseURL:nil) }
        else { Task { card.fail() } }
        return view
    }

    func update(_ dark: Bool, _ size: CGFloat) {
        let changed = dark != self.dark || size != self.size
        self.dark = dark
        self.size = size
        if ready && changed { applyTheme() }
    }

    private func applyTheme() {
        web?.callAsyncJavaScript("document.documentElement.style.colorScheme = theme; document.body.style.fontSize = font+'px'",
            arguments:["theme":dark ? "dark":"light","font":size],in:nil,in:.page,completionHandler:nil)
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.webView === web, message.frameInfo.isMainFrame, let body = message.body as? [String:Any] else { return }
        if let height = body["height"] as? Double { card.measure(ceil(height)); return }
        if body["ready"] as? Bool == true, !ready {
            ready = true
            applyTheme()
            observation = Task { [weak self, card] in
                do {
                    let endpoint = try await card.endpoint()
                    guard !Task.isCancelled else { return }
                    self?.endpoint = endpoint
                    let events = await endpoint.client.observeInteractions(sessionID:endpoint.sessionID,messageID:card.messageID)
                    let spec = String(decoding:try JSONEncoder().encode(card.definition.spec),as:UTF8.self)
                    self?.web?.callAsyncJavaScript("window.bindCard(spec)",arguments:["spec":spec],in:nil,in:.page) { result in
                        if case .failure = result { card.fail() }
                    }
                    for await event in events {
                        guard !Task.isCancelled else { return }
                        if event.text == nil && event["definitionKey"].text != card.definition.definitionKey { continue }
                        let data = String(decoding:try JSONEncoder().encode(event),as:UTF8.self)
                        self?.web?.callAsyncJavaScript("""
                          const e=JSON.parse(value)
                          if(e==='refresh')window.record?.refresh()
                          else if(e==='offline')window.record?.offline()
                          else if(e==='revoked')window.record?.receive({error:'ACCESS_DENIED'})
                          else window.record?.receive(e)
                          """,arguments:["value":data],in:nil,in:.page,completionHandler:nil)
                    }
                } catch { if !Task.isCancelled { card.fail() } }
            }
            return
        }
        guard let endpoint, let id = body["id"] as? Int, let object = body["event"] as? [String:Any],
              let data = try? JSONSerialization.data(withJSONObject:object), data.count <= 32768,
              let event = try? JSONDecoder().decode(ClientInspectorValue.self,from:data) else { return }
        Task { [weak self,card] in
            var failed = false
            let response: ClientInspectorValue
            do { response = try await endpoint.request(messageID:card.messageID, definitionKey:card.definition.definitionKey,input:event) }
            catch let error as SessionSyncFailure {
                failed = true
                response = .object(["code":.string(error.code),"message":.string(error.message),
                    "rejected":.bool(!["COMMAND_OUTCOME_UNCERTAIN","STORE_UNAVAILABLE","RECEIPT_PENDING"].contains(error.code))])
            } catch {
                failed = true
                response = .object(["code":.string("OFFLINE"),"message":.string(error.localizedDescription)])
            }
            guard let data = try? JSONEncoder().encode(response) else { return }
            self?.web?.callAsyncJavaScript("window.complete(id,body,failed)",
                arguments:["id":id,"body":String(decoding:data,as:UTF8.self),"failed":failed],in:nil,in:.page,completionHandler:nil)
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        action.targetFrame?.isMainFrame == true && action.request.url?.absoluteString == "about:blank" ? .allow : .cancel
    }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        observation?.cancel()
        ready = false
        if let page = ConversationInteractionCard.page { webView.loadHTMLString(page,baseURL:nil) }
    }
    func dismantle(_ view: WKWebView) {
        observation?.cancel()
        view.callAsyncJavaScript("window.record?.dispose()",arguments:[:],in:nil,in:.page) { [weak self] _ in
            view.configuration.userContentController.removeScriptMessageHandler(forName:"recordCard")
            view.stopLoading()
            self?.web = nil
        }
    }
}

#if os(macOS)
private struct InteractionSurface: NSViewRepresentable {
    let card: ConversationInteractionCard
    let dark: Bool
    let size: CGFloat
    func makeCoordinator() -> CardBridge { CardBridge(card) }
    func makeNSView(context: Context) -> WKWebView { context.coordinator.make() }
    func updateNSView(_ view: WKWebView, context: Context) { context.coordinator.update(dark,size) }
    static func dismantleNSView(_ view: WKWebView, coordinator: CardBridge) { coordinator.dismantle(view) }
}
#else
private struct InteractionSurface: UIViewRepresentable {
    let card: ConversationInteractionCard
    let dark: Bool
    let size: CGFloat
    func makeCoordinator() -> CardBridge { CardBridge(card) }
    func makeUIView(context: Context) -> WKWebView { context.coordinator.make() }
    func updateUIView(_ view: WKWebView, context: Context) { context.coordinator.update(dark,size) }
    static func dismantleUIView(_ view: WKWebView, coordinator: CardBridge) { coordinator.dismantle(view) }
}
#endif
