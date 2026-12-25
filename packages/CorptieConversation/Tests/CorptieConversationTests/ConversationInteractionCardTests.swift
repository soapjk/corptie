#if os(macOS)
import AppKit
import Testing
import WebKit
@testable import CorptieConversation

@MainActor
private final class RecordProbe: NSObject, WKScriptMessageHandler {
    var ready = false
    var height = 0
    var requests: [String] = []
    var submitted: Int?

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String:Any], let web = message.webView else { return }
        if body["ready"] as? Bool == true { ready = true; return }
        if let next = body["height"] as? Int { height = next; return }
        guard let event = body["event"] as? [String:Any], let kind = event["kind"] as? String,
              let id = body["id"] as? Int else { return }
        requests.append(kind)
        var reply = "{}"
        if kind == "read" {
            reply = #"{"revision":"0","canEdit":true,"values":{"items":{},"extras":{}}}"#
        } else if kind == "submit" {
            let values = event["values"] as? [String:Any]
            submitted = (values?["items"] as? [String:Int])?["i0"]
            reply = #"{"messageId":"result"}"#
        }
        web.callAsyncJavaScript("window.complete(id,reply,false)",arguments:["id":id,"reply":reply],
                                in:nil,in:.page,completionHandler:nil)
    }
}

struct ConversationInteractionCardTests {
    @MainActor @Test func bundledPageRecordsWithoutLoadingExternalContent() async throws {
        _ = NSApplication.shared
        let probe = RecordProbe()
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.userContentController.add(probe,name:"recordCard")
        let view = WKWebView(frame:NSRect(x:0,y:0,width:375,height:640),configuration:configuration)
        defer { view.stopLoading(); configuration.userContentController.removeScriptMessageHandler(forName:"recordCard") }
        let html = try #require(ConversationInteractionCard.page)
        view.loadHTMLString(html,baseURL:nil)
        for _ in 0..<200 where !probe.ready { try await Task.sleep(for:.milliseconds(50)) }
        try #require(probe.ready)
        let spec = #"{"version":1,"type":"progress","title":"计划","unit":"组","target":3,"items":[{"id":"i0","name":"单杠","target":3}],"extras":[]}"#
        view.callAsyncJavaScript("window.bindCard(spec)",arguments:["spec":spec],in:nil,in:.page,completionHandler:nil)
        for _ in 0..<200 where !probe.requests.contains("read") || probe.height == 0 {
            try await Task.sleep(for:.milliseconds(40))
        }
        try #require(probe.requests == ["local","read"])
        #expect(probe.height > 0)
        view.evaluateJavaScript("""
        const root = document.querySelector('#card').shadowRoot
        const slider = root.querySelector('input')
        slider.value = '2'
        slider.dispatchEvent(new Event('input'))
        slider.dispatchEvent(new Event('change'))
        root.querySelector('.primary').click()
        """, completionHandler:nil)
        for _ in 0..<100 where probe.submitted == nil { try await Task.sleep(for:.milliseconds(40)) }
        #expect(probe.submitted == 2)
        #expect(probe.requests.filter { $0 == "submit" }.count == 1)
        #expect(!probe.requests.contains("save"))
    }
}
#endif
