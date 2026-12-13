import SwiftUI
import XCTest
import CorptieClientCore
@testable import CorptieConversation

private actor PickerHost {
    var paths: [String] = []

    func reply(_ request: URLRequest) throws -> (Data, HTTPURLResponse) {
        let url = try XCTUnwrap(request.url)
        paths.append(url.path)
        var response: [String: Any] = ["schemaVersion": 1]
        switch url.path {
        case "/client/v1/projects":
            let query = try XCTUnwrap(URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems)
            XCTAssertEqual(query.first { $0.name == "limit" }?.value, "50")
            let cursor = query.first { $0.name == "cursor" }?.value
            if let cursor { XCTAssertEqual(cursor, "next") } else { response["nextCursor"] = "next" }
            response["hasMore"] = cursor == nil
            response["items"] = [["id": cursor == nil ? "first" : "p", "name": "Same", "status": "active", "updatedAt": "now"]]
        case "/client/v1/projects/create":
            XCTAssertEqual(request.httpMethod, "POST")
            let body = try XCTUnwrap(JSONSerialization.jsonObject(with: XCTUnwrap(request.httpBody)) as? [String: Any])
            XCTAssertEqual(body["directoryPath"] as? String, "/remote/demo")
            XCTAssertEqual(body["contributorAgentIds"] as? [String], ["role"])
            response["requestId"] = body["requestId"]
            response["kind"] = "project_create"
            response["status"] = "completed"
            response["sessionId"] = ""
            response["updatedAt"] = "now"
            response["entityResult"] = ["projectId": "p", "name": "Same"]
        case "/client/v1/projects/p/discussion":
            if request.httpMethod == "GET" {
                response["project"] = ["id": "p", "name": "Same"]
                response["agents"] = [["id": "role", "name": "Role"]]
                response["providers"] = [["id": "provider", "name": "Provider", "available": true]]
            } else {
                XCTAssertEqual(request.httpMethod, "POST")
                let body = try JSONDecoder().decode([String: String].self, from: XCTUnwrap(request.httpBody))
                XCTAssertEqual(body["agentId"], "role")
                XCTAssertEqual(body["providerId"], "provider")
                response["kind"] = "open_project_discussion"
                response["requestId"] = body["requestId"]
                response["status"] = "completed"
                response["discussionResult"] = ["projectId": body["requestId"] == "mismatch" ? "other" : "p", "sessionId": "source"]
            }
        case "/client/v1/sessions/source/composer", "/sessions/source/reasoning":
            XCTAssertEqual(request.httpMethod, "POST")
            let body = try JSONDecoder().decode([String: String].self, from: XCTUnwrap(request.httpBody))
            let level = try XCTUnwrap(body["reasoningLevel"])
            if level == "unsupported" { throw URLError(.badServerResponse) }
            response["sessionId"] = "source"
            response["currentModel"] = "model"
            response["currentReasoningLevel"] = level
            response["models"] = [["id": "model", "name": "Model", "reasoningLevels": ["low", "high"]]]
            response["switchModel"] = ["available": true]
            response["switchReasoning"] = ["available": true]
        default: throw ClientConnectionError.invalidResponse
        }
        return (try JSONSerialization.data(withJSONObject: response),
                try XCTUnwrap(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)))
    }

    nonisolated func route() throws -> BackendTransport {
        BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!),
            data: { try await self.reply($0) }, bytes: { _ in throw ClientConnectionError.invalidResponse })
    }
}

@MainActor
final class ProjectPickerIntegrationTests: XCTestCase {
    func testCreatedProjectResolvesWithoutInventoryScan() async throws {
        let host = PickerHost()
        let api = ClientSessionAPI(transport: try host.route())
        let receipt = try await api.createProject(.init(requestId: "create-1", name: "Same", description: "",
            contributorRoleIds: ["role"], directoryPath: "/remote/demo"))
        let options = try await api.projectDiscussionOptions(projectId: XCTUnwrap(receipt.entityResult?.projectId))
        XCTAssertEqual(options.roles.first?.id, "role")
        let paths = await host.paths
        XCTAssertEqual(paths, ["/client/v1/projects/create", "/client/v1/projects/p/discussion"])
    }

    func testPagingAndProjectSourceStayOnSelectedHost() async throws {
        let host = PickerHost()
        let pages = DeviceProjectPages<BackendTransport>()
        let route = try host.route()
        for _ in 0..<3 {
            await pages.load { previous, cursor in
                if let previous { XCTAssertTrue(previous === route) }
                return (route, try await ClientInventory(transport: route).projects(cursor: cursor))
            }
        }
        XCTAssertEqual(pages.items.map(\.id), ["first", "p"])
        let api = ClientSessionAPI(transport: try XCTUnwrap(pages.route))
        let options = try await api.projectDiscussionOptions(projectId: "p")
        let source = try await api.openProjectDiscussion(projectId: "p", requestId: "request-1",
            roleId: XCTUnwrap(options.roles.first?.id), providerId: XCTUnwrap(options.providers.first?.id))
        XCTAssertEqual(source, "source")
        let paths = await host.paths
        XCTAssertEqual(paths, ["/client/v1/projects", "/client/v1/projects",
                               "/client/v1/projects/p/discussion", "/client/v1/projects/p/discussion"])
        do {
            _ = try await api.openProjectDiscussion(projectId: "p", requestId: "mismatch", roleId: "role", providerId: "provider")
            XCTFail("Wrong project accepted")
        } catch ClientConnectionError.invalidResponse {}
    }

    func testReasoningTransportRoundTripAndNoFailureRetry() async throws {
        let host = PickerHost()
        let route = try host.route()
        let api = ClientSessionAPI(transport: route)
        for level in ["low", "high"] {
            let mobile = try await api.composer(sessionId: "source", update: ["reasoningLevel": level])
            XCTAssertEqual(mobile.currentReasoningLevel, level)
            XCTAssertTrue(mobile.models[0].reasoningLevels.contains(level))
            let desktop: ClientComposerConfiguration = try await ClientHostSessionSetting.reasoning(level).apply(to: "source", using: route)
            XCTAssertEqual(desktop.currentReasoningLevel, level)
        }
        do {
            _ = try await api.composer(sessionId: "source", update: ["reasoningLevel": "unsupported"])
            XCTFail("Expected failure")
        } catch { XCTAssertNotNil(error as? URLError) }
        let paths = await host.paths
        XCTAssertEqual(paths.count, 5)
    }

    #if os(macOS)
    func testCardBoundsAndRepeatedUpdatesReleaseContent() async throws {
        _ = NSApplication.shared
        let area = CGRect(x: -900, y: 70, width: 820, height: 520)
        for x in [area.minX, area.maxX] {
            for y in [area.minY, area.maxY] {
                for above in [false, true] {
                    let frame = CardPlacement.frame(size: CGSize(width: 960, height: 240),
                        anchor: CGRect(x: x, y: y, width: 1, height: 1), area: area, above: above)
                    XCTAssertTrue(area.insetBy(dx: 6, dy: 6).contains(frame))
                }
            }
        }
        let owner = NSWindow(contentRect: CGRect(x: 50, y: 50, width: 400, height: 300),
                             styleMask: [.titled], backing: .buffered, defer: false)
        owner.isReleasedWhenClosed = false
        defer { owner.close() }
        let anchor = try XCTUnwrap(owner.contentView)
        let panel = ConversationCardPanel()
        var closes = 0
        let duration = ContinuousClock().measure {
            for _ in 0..<50 {
                panel.show(Text("Project").frame(width: 240, height: 120), at: anchor, point: .center) { closes += 1 }
            }
        }
        print("50 card updates: \(duration)")
        XCTAssertEqual(owner.childWindows?.count, 1)
        NotificationCenter.default.post(name: NSApplication.didResignActiveNotification, object: nil)
        panel.close()
        XCTAssertEqual(closes, 1)
        XCTAssertNil(panel.parent)
        XCTAssertNil(panel.contentView)
    }
    #endif
}

#if os(macOS)
@MainActor @Observable private final class PickerInteractionState {
    var shown = false
    var selected = 0
    var search = ""
    var refreshed = 0
}

private struct PickerInteractionHost: View {
    @Bindable var state: PickerInteractionState
    let width: CGFloat

    var body: some View {
        Button("Open picker") { state.shown = true }
            .conversationCard(isPresented: $state.shown) {
                ConversationModelPicker(search: $state.search, searchTitle: "Search", refreshTitle: "Reload models",
                                        refresh: { state.refreshed += 1 }) {
                    Text("Provider")
                } models: {
                    ForEach(0..<500, id: \.self) { index in
                        ConversationModelRow("Model \(index)", selected: state.selected == index) {
                            state.selected = index
                            state.shown = false
                        }
                    }
                } options: { Text("Reasoning") }
                .frame(width: width, height: 285)
            }
    }
}

extension ProjectPickerIntegrationTests {
    func testPickerAccessibleActionsAndWheel() async throws {
        _ = NSApplication.shared
        let attribute = NSAccessibility.Attribute(rawValue: "AXEnhancedUserInterface")
        let original = NSApp.accessibilityAttributeValue(attribute) as? Bool ?? false
        NSApp.accessibilitySetValue(true, forAttribute: attribute)
        defer { NSApp.accessibilitySetValue(original, forAttribute: attribute) }
        for width: CGFloat in [363, 300] {
            let state = PickerInteractionState()
            let owner = NSWindow(contentRect: CGRect(x: 200, y: 350, width: width, height: 80),
                                 styleMask: [.titled], backing: .buffered, defer: false)
            owner.isReleasedWhenClosed = false
            defer { owner.close() }
            let host = NSHostingView(rootView: PickerInteractionHost(state: state, width: width))
            owner.contentView = host
            owner.makeKeyAndOrderFront(nil)
            host.layoutSubtreeIfNeeded()
            try await Task.sleep(for: .milliseconds(100))
            // SwiftUI accessibility nodes can expose AX attributes without adopting NSAccessibilityProtocol.
            func attribute(_ node: NSObject, _ key: String) -> Any? {
                guard node.responds(to: NSSelectorFromString(key)) else { return nil }
                return node.value(forKey: key)
            }
            func buttons(_ node: NSObject, depth: Int = 0) -> [NSObject] {
                guard depth < 15 else { return [] }
                let role = attribute(node, "accessibilityRole") as? String
                if depth < 4 { print("AX node", type(of: node), role ?? "-", name(node)) }
                if role == NSAccessibility.Role.button.rawValue { return [node] }
                let children = attribute(node, "accessibilityChildren") as? [NSObject] ?? []
                return children.flatMap { buttons($0, depth: depth + 1) }
            }
            func name(_ node: NSObject) -> String {
                for key in ["accessibilityLabel", "accessibilityTitle", "accessibilityValue"] {
                    if let text = attribute(node, key) as? String, !text.isEmpty { return text }
                }
                return ""
            }
            func activate(_ button: NSObject) throws {
                let selector = NSSelectorFromString("accessibilityPerformPress")
                XCTAssertTrue(button.responds(to: selector))
                typealias Press = @convention(c) (AnyObject, Selector) -> Bool
                let action = unsafeBitCast(try XCTUnwrap(button.method(for: selector)), to: Press.self)
                XCTAssertTrue(action(button, selector))
            }
            func press(_ label: String, in window: NSWindow) throws {
                let all = buttons(window)
                let button = try XCTUnwrap(all.first { name($0) == label }, "Missing \(label) in \(all.prefix(10).map { name($0) })")
                try activate(button)
            }
            try press("Open picker", in: owner)
            for _ in 0..<50 where owner.childWindows?.isEmpty != false { try await Task.sleep(for: .milliseconds(20)) }
            let panel = try XCTUnwrap(owner.childWindows?.compactMap { $0 as? ConversationCardPanel }.first)
            try await Task.sleep(for: .milliseconds(150))
            let content = try XCTUnwrap(panel.contentView)
            XCTAssertEqual(panel.frame.width, width)
            try press("Reload models", in: panel)
            try await Task.sleep(for: .milliseconds(60))
            XCTAssertEqual(state.refreshed, 1)
            func scrolls(_ view: NSView) -> [NSScrollView] {
                if let scroll = view as? NSScrollView { return [scroll] }
                return view.subviews.flatMap { scrolls($0) }
            }
            let scroll = try XCTUnwrap(scrolls(content).first { ($0.documentView?.frame.height ?? 0) > 1000 })
            let start = scroll.contentView.bounds.minY
            // Deliver a complete precise gesture inside the list, independent of the
            // real cursor. Direct dispatch keeps these events local to the test.
            let center = scroll.convert(CGPoint(x: scroll.bounds.midX, y: scroll.bounds.midY), to: nil)
            let point = panel.convertPoint(toScreen: center)
            let screenTop = try XCTUnwrap(NSScreen.screens.first).frame.maxY
            func wheel(_ phase: CGScrollPhase, delta: Int32) throws -> NSEvent {
                let cg = try XCTUnwrap(CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 1,
                                               wheel1: delta, wheel2: 0, wheel3: 0))
                cg.location = CGPoint(x: point.x, y: screenTop - point.y)
                cg.setIntegerValueField(.scrollWheelEventScrollPhase, value: Int64(phase.rawValue))
                return try XCTUnwrap(NSEvent(cgEvent: cg))
            }
            var samples = [Double]()
            for step in 0..<20 {
                let event = try wheel(step == 0 ? .began : .changed, delta: -45)
                if step == 0 {
                    XCTAssertEqual(event.phase, .began)
                    XCTAssertLessThan(event.scrollingDeltaY, 0)
                }
                let t = CACurrentMediaTime()
                scroll.scrollWheel(with: event)
                content.layoutSubtreeIfNeeded()
                samples.append((CACurrentMediaTime() - t) * 1000)
                try await Task.sleep(for: .milliseconds(16))
            }
            scroll.scrollWheel(with: try wheel(.ended, delta: 0))
            content.layoutSubtreeIfNeeded()
            let delta = scroll.contentView.bounds.minY - start
            XCTAssertGreaterThan(delta, 100,
                "List \(type(of: scroll)), start \(start), bounds \(scroll.contentView.bounds), document \(scroll.documentVisibleRect), size \(scroll.documentView?.frame.size ?? .zero)")
            print("Picker width=\(width) wheel delta=\(delta) dispatch+layout p95=\(samples.sorted()[18])ms")
            let visible = buttons(panel).first { item in
                guard name(item).hasPrefix("Model "), item.responds(to: NSSelectorFromString("accessibilityFrame")),
                      let frame = item.value(forKey: "accessibilityFrame") as? NSValue else { return false }
                return panel.frame.insetBy(dx: 0, dy: 60).contains(frame.rectValue)
            }
            let row = try XCTUnwrap(visible)
            let index = try XCTUnwrap(Int(name(row).dropFirst(6)))
            XCTAssertGreaterThan(index, 0)
            try activate(row)
            try await Task.sleep(for: .milliseconds(120))
            XCTAssertEqual(state.selected, index)
            XCTAssertFalse(state.shown)
            XCTAssertNil(panel.parent)
        }
    }
}
#endif
