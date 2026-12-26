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
        case "/client/v1/projects/git/options":
            XCTAssertEqual(request.httpMethod, "POST")
            let body = try JSONDecoder().decode([String: String].self, from: XCTUnwrap(request.httpBody))
            XCTAssertEqual(body, ["projectId": "first"])
            response["git"] = false
            response["defaultName"] = "Same"
            response["branches"] = []
            response["remoteBranches"] = []
            response["remotes"] = []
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
                response["defaultRoleId"] = "role"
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
        case "/client/v1/sessions/source/composer", "/client/v1/sessions/logical:source/composer":
            XCTAssertEqual(request.httpMethod, "POST")
            let body = try XCTUnwrap(JSONSerialization.jsonObject(with: XCTUnwrap(request.httpBody)) as? [String: Any])
            let level = try XCTUnwrap(body["reasoningLevel"] as? String)
            if url.path.contains("logical:source") {
                XCTAssertEqual(body["expectedRoutingVersion"] as? Int, 1)
                response["providerId"] = "provider"
                response["routingVersion"] = 1
            }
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
            let desktop = try await api.workspaceComposer(owner: "logical:source", sessionID: "source",
                provider: "provider", version: 1, setting: .reasoning(level))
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
    func testFloatingCardHasOpaqueBackingAndClearCorners() throws {
        _ = NSApplication.shared
        let owner = NSWindow(contentRect: CGRect(x: 50, y: 50, width: 400, height: 300),
                             styleMask: [.titled], backing: .buffered, defer: false)
        owner.isReleasedWhenClosed = false
        defer { owner.close() }
        let anchor = try XCTUnwrap(owner.contentView)
        // Leave the entire checklist-sized content clear to sample the card's own backing.
        let content = Color.clear.frame(width: 460, height: 360)
        for (appearance, white) in [(NSAppearance.Name.aqua, false), (.darkAqua, false), (.darkAqua, true)] {
            let panel = ConversationCardPanel()
            defer { panel.close() }
            panel.appearance = try XCTUnwrap(NSAppearance(named: appearance))
            if white { panel.show(content, at: anchor, point: .center, surface: .solidWhite) }
            else { panel.show(content, at: anchor, point: .center) }

            let host = try XCTUnwrap(panel.contentView)
            host.layoutSubtreeIfNeeded()
            let bitmap = try XCTUnwrap(host.bitmapImageRepForCachingDisplay(in: host.bounds))
            host.cacheDisplay(in: host.bounds, to: bitmap)
            let y = bitmap.pixelsHigh / 2
            for x in [2, bitmap.pixelsWide / 2, bitmap.pixelsWide - 3] {
                let fill = try XCTUnwrap(bitmap.colorAt(x: x, y: y)?.usingColorSpace(.sRGB))
                XCTAssertEqual(fill.alphaComponent, 1)
                if white { XCTAssertEqual(fill.redComponent, 1, accuracy: 0.01) }
                else if appearance == .darkAqua { XCTAssertLessThan(fill.redComponent, 0.3) }
                else { XCTAssertGreaterThan(fill.redComponent, 0.8) }
            }
            XCTAssertEqual(try XCTUnwrap(bitmap.colorAt(x: 0, y: 0)).alphaComponent, 0)
        }
    }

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
            .conversationCard(isPresented: $state.shown, surface: .solidWhite) {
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
    private func enableAccessibility() -> () -> Void {
        let attribute = NSAccessibility.Attribute(rawValue: "AXEnhancedUserInterface")
        let original = NSApp.accessibilityAttributeValue(attribute) as? Bool ?? false
        NSApp.accessibilitySetValue(true, forAttribute: attribute)
        return { NSApp.accessibilitySetValue(original, forAttribute: attribute) }
    }

    // SwiftUI accessibility nodes can expose AX attributes without adopting NSAccessibilityProtocol.
    private func attribute(_ node: NSObject, _ key: String) -> Any? {
        guard node.responds(to: NSSelectorFromString(key)) else { return nil }
        return node.value(forKey: key)
    }
    private func buttons(_ node: NSObject, depth: Int = 0) -> [NSObject] {
        guard depth < 15 else { return [] }
        let role = attribute(node, "accessibilityRole") as? String
        if role == NSAccessibility.Role.button.rawValue { return [node] }
        let children = attribute(node, "accessibilityChildren") as? [NSObject] ?? []
        return children.flatMap { buttons($0, depth: depth + 1) }
    }
    private func name(_ node: NSObject) -> String {
        for key in ["accessibilityLabel", "accessibilityTitle", "accessibilityValue"] {
            if let text = attribute(node, key) as? String, !text.isEmpty { return text }
        }
        return ""
    }
    private func activate(_ button: NSObject) throws {
        let selector = NSSelectorFromString("accessibilityPerformPress")
        XCTAssertTrue(button.responds(to: selector))
        typealias Press = @convention(c) (AnyObject, Selector) -> Bool
        let action = unsafeBitCast(try XCTUnwrap(button.method(for: selector)), to: Press.self)
        XCTAssertTrue(action(button, selector))
    }
    private func press(_ label: String, in window: NSWindow) throws {
        let all = buttons(window)
        let button = try XCTUnwrap(all.first { name($0) == label }, "Missing \(label) in \(all.prefix(10).map { name($0) })")
        try activate(button)
    }
    private func scrolls(_ view: NSView) -> [NSScrollView] {
        if let scroll = view as? NSScrollView { return [scroll] }
        return view.subviews.flatMap { scrolls($0) }
    }
    private func frame(_ node: NSObject) throws -> CGRect {
        try XCTUnwrap((attribute(node, "accessibilityFrame") as? NSValue)?.rectValue)
    }

    private func checkUnavailable(_ title: String, issue: String, in picker: NSWindow) throws {
        let controls = conversationTestControls(picker)
        XCTAssertFalse(controls.contains { $0.role == .button && $0.text.contains(title) })
        let note = try XCTUnwrap(controls.first { $0.role == .staticText && $0.text.contains(title) },
                                 "Missing \(title) in \(controls.map(\.text))")
        XCTAssertTrue(note.text.contains(issue), note.text)
        let bounds = picker.convertFromScreen(try frame(note.element))
        for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
            let click = try XCTUnwrap(NSEvent.mouseEvent(with: type, location: .init(x: bounds.midX, y: bounds.midY),
                modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: picker.windowNumber,
                context: nil, eventNumber: 0, clickCount: 1, pressure: type == .leftMouseDown ? 1 : 0))
            picker.sendEvent(click)
        }
    }

    func testCreationDeviceButtonStaysIconOnlyAndNamesAppearInPicker() async throws {
        _ = NSApplication.shared
        let restore = enableAccessibility()
        defer { restore() }
        let local = CreationHostOption(id: "local", device: .init(id: "local", icon: .local, name: "本机"))
        let remote = CreationHostOption(id: "remote", device: .init(id: "remote", icon: .mac,
            name: String(repeating: "Development Mac ", count: 8)))
        let offline = CreationHostOption(id: "offline", device: .init(id: "offline", icon: .mac, name: "Offline"),
                                         issue: "Unavailable")
        var selections: [String] = []
        func destination(_ current: CreationHostOption, compact: Bool) -> some View {
            ConversationCreationDestination(roles: ["Engineer"], id: \.self, name: \.self, selected: "Engineer",
                hosts: [local, remote, offline], hostID: current.id, selectHost: { selections.append($0) },
                select: { _ in XCTFail("Device selection changed the role") }) { _, size in
                    Color.clear.frame(width: size, height: size)
                } project: {
                    CreationProjectButton(ClientProjectTitle("Corptie"), presented: .constant(false))
                }
                .environment(\.compactCreationControls, compact)
        }
        let owner = NSWindow(contentRect: CGRect(x: 80, y: 80, width: 540, height: 44),
                             styleMask: .borderless, backing: .buffered, defer: false)
        owner.isReleasedWhenClosed = false
        let host = NSHostingView(rootView: destination(local, compact: false))
        host.sizingOptions = []
        owner.contentView = host
        defer { owner.close() }
        owner.orderBack(nil)
        for (device, compact) in [(local, false), (remote, true), (remote, false)] {
            owner.setContentSize(CGSize(width: compact ? 288 : 540, height: 44))
            owner.appearance = NSAppearance(named: device.id == local.id ? .aqua : .darkAqua)
            host.rootView = destination(device, compact: compact)
            host.layoutSubtreeIfNeeded()
            try await Task.sleep(for: .milliseconds(80))
            let controls = buttons(owner)
            let button = try XCTUnwrap(controls.first { attribute($0, "accessibilityValue") as? String == device.device.name })
            XCTAssertEqual(name(button), "选择设备")
            XCTAssertNotEqual(attribute(button, "accessibilityHelp") as? String, device.device.name)
            let rect = try frame(button)
            let project = try frame(XCTUnwrap(controls.first { name($0) == "Corptie" }))
            let bot = try frame(XCTUnwrap(controls.first { attribute($0, "accessibilityValue") as? String == "Engineer" }))
            XCTAssertEqual(rect.width, compact ? 44 : 30, accuracy: 1)
            XCTAssertEqual(rect.height, compact ? 44 : 28, accuracy: 1)
            XCTAssertEqual(project.height, rect.height, accuracy: 1)
            XCTAssertEqual(bot.height, rect.height, accuracy: 1)
            XCTAssertEqual(project.minX - rect.maxX, compact ? 6 : 7, accuracy: 1)
            XCTAssertEqual(bot.minX - project.maxX, compact ? 6 : 7, accuracy: 1)
            XCTAssertLessThanOrEqual(bot.maxX, owner.frame.maxX + 1)
            guard !compact else { continue }

            try activate(button)
            try await Task.sleep(for: .milliseconds(100))
            let picker = try XCTUnwrap(owner.childWindows?.first { $0 is ConversationCardPanel })
            let rows = buttons(picker)
            XCTAssertTrue(rows.contains { name($0) == local.device.name })
            XCTAssertTrue(rows.contains { name($0) == remote.device.name })
            try checkUnavailable(offline.device.name, issue: "Unavailable", in: picker)
            XCTAssertTrue(selections.isEmpty)
            XCTAssertTrue(picker.parent === owner)
            if device.id == local.id {
                let escape = try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [],
                    timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: picker.windowNumber,
                    context: nil, characters: "\u{1b}", charactersIgnoringModifiers: "\u{1b}", isARepeat: false, keyCode: 53))
                NSApp.sendEvent(escape)
                XCTAssertTrue(selections.isEmpty)
            } else { try press("本机", in: picker) }
            try await Task.sleep(for: .milliseconds(60))
            XCTAssertNil(picker.parent)
        }
        XCTAssertEqual(selections, [local.id])
    }

    func testCreationBotShowsTheSelectedRoleAndDisablesWhenEmpty() async throws {
        _ = NSApplication.shared
        let restore = enableAccessibility()
        defer { restore() }
        var selections: [String] = []
        func destination(_ roles: [String]) -> some View {
            ConversationCreationDestination(roles: roles, id: \.self, name: \.self, selected: roles.first,
                roleIssue: { $0 == "Locked" ? "Unavailable" : nil },
                select: { selections.append($0) }) { _, size in
                    Color.gray.frame(width: size, height: size)
                } project: {
                    CreationProjectButton(ClientProjectTitle("Corptie"), presented: .constant(false))
                }
        }
        let owner = NSWindow(contentRect: CGRect(x: 80, y: 80, width: 340, height: 44),
                             styleMask: .borderless, backing: .buffered, defer: false)
        owner.isReleasedWhenClosed = false
        let host = NSHostingView(rootView: destination(["Engineer", "Reviewer", "Locked"]))
        host.sizingOptions = []
        owner.contentView = host
        defer { owner.close() }
        owner.orderBack(nil)
        try await Task.sleep(for: .milliseconds(80))
        let bot = try XCTUnwrap(buttons(owner).first { attribute($0, "accessibilityValue") as? String == "Engineer" })
        let botLabel = name(bot)
        try activate(bot)
        try await Task.sleep(for: .milliseconds(100))
        let picker = try XCTUnwrap(owner.childWindows?.first { $0 is ConversationCardPanel })
        try checkUnavailable("Locked", issue: "Unavailable", in: picker)
        XCTAssertTrue(selections.isEmpty)
        XCTAssertTrue(picker.parent === owner)
        try press("Reviewer", in: picker)
        try await Task.sleep(for: .milliseconds(60))
        XCTAssertNil(picker.parent)
        XCTAssertEqual(selections, ["Reviewer"])
        host.rootView = destination([])
        try await Task.sleep(for: .milliseconds(80))
        let empty = try XCTUnwrap(buttons(owner).first { name($0) == botLabel })
        XCTAssertEqual(attribute(empty, "isAccessibilityEnabled") as? Bool, false)
        XCTAssertTrue(owner.childWindows?.isEmpty != false)
    }

    private final class HoverWindow: NSWindow {
        var pointer = NSPoint.zero
        override var mouseLocationOutsideOfEventStream: NSPoint { pointer }
        override var isKeyWindow: Bool { true }
        override var canBecomeKey: Bool { true }
    }

    // NSEvent.enterExitEvent does not associate an NSTrackingArea with synthetic events.
    private final class HoverEvent: NSEvent {
        var area: NSTrackingArea?
        var kind: NSEvent.EventType = .mouseEntered
        var point = NSPoint.zero
        var target: NSWindow?
        var number = 0
        override var trackingArea: NSTrackingArea? { area }
        override var type: NSEvent.EventType { kind }
        override var locationInWindow: NSPoint { point }
        override var window: NSWindow? { target }
        override var windowNumber: Int { number }
        override var timestamp: TimeInterval { ProcessInfo.processInfo.systemUptime }
    }

    func testCreationHoverOnlyFillsTheControlUnderThePointer() async throws {
        _ = NSApplication.shared
        let restore = enableAccessibility()
        defer { restore() }
        let devices = [
            CreationHostOption(id: "a", device: .init(id: "a", icon: .local, name: "本机")),
            CreationHostOption(id: "b", device: .init(id: "b", icon: .mac, name: "Remote"))
        ]
        let row = ConversationCreationDestination(roles: ["Engineer"], id: \.self, name: \.self, selected: "Engineer",
            hosts: devices, hostID: "a", selectHost: { _ in XCTFail() }, select: { _ in XCTFail() }) { _, size in
                Color.gray.frame(width: size, height: size)
            } project: {
                CreationProjectButton(ClientProjectTitle("Corptie"), presented: .constant(false))
            }
        for scheme in [ColorScheme.light, .dark] {
            let owner = HoverWindow(contentRect: CGRect(x: 80, y: 80, width: 400, height: 54),
                                    styleMask: .borderless, backing: .buffered, defer: false)
            owner.isReleasedWhenClosed = false
            owner.acceptsMouseMovedEvents = true
            owner.appearance = NSAppearance(named: scheme == .light ? .aqua : .darkAqua)
            let host = NSHostingView(rootView: row.frame(height: 54)
                .background(scheme == .light ? Color.white : Color.black).environment(\.colorScheme, scheme))
            host.sizingOptions = []
            owner.contentView = host
            defer { owner.close() }
            owner.orderBack(nil)
            try await Task.sleep(for: .milliseconds(80))
            let rects = try buttons(owner).map { owner.convertFromScreen(try frame($0)) }.sorted { $0.minX < $1.minX }
            XCTAssertEqual(rects.count, 3)

            // Feed the hosting view directly without moving the system cursor or activating the app.
            let area = try XCTUnwrap(host.trackingAreas.first { $0.options.contains(.mouseMoved) })
            for (step, target) in ([-1] + Array(rects.indices) + [-1]).enumerated() {
                let x = target < 0 ? host.bounds.maxX - 5 : rects[target].midX
                owner.pointer = NSPoint(x: x, y: host.bounds.midY)
                let event = HoverEvent()
                event.target = owner
                event.number = owner.windowNumber
                event.area = area
                event.point = owner.pointer
                event.kind = step == 0 ? .mouseEntered : .mouseMoved
                if step == 0 { host.mouseEntered(with: event) } else { host.mouseMoved(with: event) }
                try await Task.sleep(for: .milliseconds(80))
                host.layoutSubtreeIfNeeded()
                let frames = try buttons(owner).map { owner.convertFromScreen(try frame($0)) }.sorted { $0.minX < $1.minX }
                XCTAssertEqual(frames, rects)
                let bitmap = try XCTUnwrap(host.bitmapImageRepForCachingDisplay(in: host.bounds))
                host.cacheDisplay(in: host.bounds, to: bitmap)
                let scale = CGFloat(bitmap.pixelsWide) / host.bounds.width
                for (index, rect) in rects.enumerated() {
                    // Sample the padding, away from the glyphs and avatar.
                    let pixel = try XCTUnwrap(bitmap.colorAt(x: Int((rect.minX + 3) * scale),
                        y: bitmap.pixelsHigh / 2)?.usingColorSpace(.sRGB))
                    let fill = scheme == .light ? 1 - pixel.redComponent : pixel.redComponent
                    XCTAssertEqual(fill > 0.025, index == target, "\(scheme), hover \(target), item \(index), fill \(fill)")
                }
            }
            XCTAssertTrue(owner.childWindows?.isEmpty != false)
        }
    }

    func testCompactCreationKeepsLongProjectAndRoleSeparatelyAccessible() async throws {
        _ = NSApplication.shared
        let restore = enableAccessibility()
        defer { restore() }
        let role = String(repeating: "移动端开发工程师", count: 6)
        let project = String(repeating: "Remote Host / Project", count: 5)
        var opened = false
        let view = ConversationCreationDestination(roles: [role], id: \.self, name: \.self, selected: role,
            select: { _ in XCTFail("Opening the project picker changed the role") }) { _, size in
                Color.clear.frame(width: size, height: size)
            } project: {
                CreationProjectButton(ClientProjectTitle(project), presented: Binding(get: { opened }, set: { opened = $0 }))
            }
            .environment(\.compactCreationControls, true)
            .frame(width: 268)
        let owner = NSWindow(contentRect: CGRect(x: 80, y: 80, width: 268, height: 44),
                             styleMask: .borderless, backing: .buffered, defer: false)
        owner.isReleasedWhenClosed = false
        owner.contentView = NSHostingView(rootView: view)
        defer { owner.close() }
        owner.orderBack(nil)
        try await Task.sleep(for: .milliseconds(80))
        let controls = buttons(owner)
        let roleButton = try XCTUnwrap(controls.first { attribute($0, "accessibilityValue") as? String == role })
        let projectButton = try XCTUnwrap(controls.first { name($0) == project })
        let left = try frame(projectButton), right = try frame(roleButton)
        XCTAssertTrue(left.intersection(right).isEmpty)
        for rect in [left, right] {
            XCTAssertGreaterThanOrEqual(rect.width, 44)
            XCTAssertEqual(rect.height, 44, accuracy: 1)
            XCTAssertGreaterThanOrEqual(rect.minX, owner.frame.minX - 1)
            XCTAssertLessThanOrEqual(rect.maxX, owner.frame.maxX + 1)
        }
        try activate(projectButton)
        XCTAssertTrue(opened)
    }

    func testLeadingPickerPlacementFallsBackInsideTheScreen() {
        let screen = CGRect(x: -1000, y: 40, width: 900, height: 700)
        let anchor = CGRect(x: -840, y: 150, width: 94, height: 27)
        let size = CGSize(width: 264, height: 320)
        let above = CardPlacement.frame(size: size, anchor: anchor, area: screen, above: true, alignLeading: true)
        XCTAssertEqual(above.minX, anchor.minX)
        XCTAssertEqual(above.minY, anchor.maxY + 5)
        let edge = anchor.offsetBy(dx: 634, dy: 545)
        let below = CardPlacement.frame(size: size, anchor: edge, area: screen, above: true, alignLeading: true)
        XCTAssertEqual(below.maxX, screen.maxX - 6)
        XCTAssertEqual(below.maxY, edge.minY - 5)
        let centered = CardPlacement.frame(size: size, anchor: anchor, area: screen, above: true)
        XCTAssertEqual(centered.midX, anchor.midX)
    }

    func testProjectPickerSearchKeyboardAndFixedActions() async throws {
        _ = NSApplication.shared
        let restore = enableAccessibility()
        defer { restore() }
        let owner = NSWindow(contentRect: CGRect(x: 180, y: 150, width: 120, height: 28),
                             styleMask: [.titled], backing: .buffered, defer: false)
        owner.isReleasedWhenClosed = false
        owner.makeKeyAndOrderFront(nil)
        let panel = ConversationCardPanel()
        defer { panel.close(); owner.close() }
        let anchor = try XCTUnwrap(owner.contentView)
        let initial = owner.frame
        var events: [String] = []
        let projects = (0..<2500).map { index in
            let title = index == 2498 ? "Needle \(index)" : "Project \(index)"
            return ProjectPickerItem(id: "\(index)", name: title,
                                     maintenanceBranch: index == 2499 ? "release/Needle" : nil)
        }
        let device = DeviceProjectGroup<String>(id: "a", name: "本机", local: projects) { events.append($0) }
        panel.show(ConversationProjectPicker(devices: [device], selectedDevice: "a", selectedProject: nil,
            create: { events.append("create") }, chat: { events.append("chat") }),
            at: anchor, above: true, alignLeading: true)
        try await Task.sleep(for: .milliseconds(150))
        XCTAssertEqual(owner.frame, initial)
        XCTAssertEqual(panel.frame.width, 264, accuracy: 1)
        let content = try XCTUnwrap(panel.contentView)
        let editor = try XCTUnwrap(panel.firstResponder as? NSTextView)
        let scroll = try XCTUnwrap(scrolls(content).first { ($0.documentView?.frame.height ?? 0) > 1000 })
        func footer() throws -> CGRect {
            let button = try XCTUnwrap(buttons(panel).first { name($0) == "新建项目" })
            return try XCTUnwrap((button.value(forKey: "accessibilityFrame") as? NSValue)?.rectValue)
        }
        let bottom = try footer()
        let top = editor.convert(editor.bounds, to: content)
        let start = scroll.contentView.bounds.minY
        var samples: [Double] = []
        for _ in 0..<20 {
            let cg = try XCTUnwrap(CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 1,
                                          wheel1: -40, wheel2: 0, wheel3: 0))
            let event = try XCTUnwrap(NSEvent(cgEvent: cg))
            let time = CACurrentMediaTime()
            scroll.scrollWheel(with: event)
            content.layoutSubtreeIfNeeded()
            samples.append((CACurrentMediaTime() - time) * 1000)
            try await Task.sleep(for: .milliseconds(16))
        }
        print("Project picker wheel dispatch + layout P95 \(samples.sorted()[18]) ms")
        XCTAssertGreaterThan(scroll.contentView.bounds.minY - start, 100)
        XCTAssertEqual(try footer(), bottom)
        XCTAssertEqual(editor.convert(editor.bounds, to: content), top)
        editor.insertText("  NEEDLE ", replacementRange: editor.selectedRange())
        try await Task.sleep(for: .milliseconds(100))
        XCTAssertTrue(buttons(panel).contains { name($0) == "Needle 2498" })
        XCTAssertTrue(buttons(panel).contains { name($0) == "Project 2499 (release/Needle)" })
        for (key, value) in [(125, "\u{f701}"), (125, "\u{f701}"), (36, "\r")] {
            let event = try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero,
                modifierFlags: key == 125 ? [.function, .numericPad] : [], timestamp: ProcessInfo.processInfo.systemUptime,
                windowNumber: panel.windowNumber, context: nil, characters: value, charactersIgnoringModifiers: value,
                isARepeat: false, keyCode: UInt16(key)))
            panel.sendEvent(event)
            try await Task.sleep(for: .milliseconds(40))
        }
        XCTAssertEqual(events, ["2499"])
        try press("新建项目", in: panel)
        try press("不在项目中工作", in: panel)
        XCTAssertEqual(events.suffix(2), ["create", "chat"])
    }

    func testProjectPickerAppearanceAndDeviceExpansion() async throws {
        _ = NSApplication.shared
        let restore = enableAccessibility()
        defer { restore() }
        let owner = NSWindow(contentRect: CGRect(x: 180, y: 150, width: 120, height: 28),
                             styleMask: [.titled], backing: .buffered, defer: false)
        owner.isReleasedWhenClosed = false
        defer { owner.close() }
        owner.makeKeyAndOrderFront(nil)
        let anchor = try XCTUnwrap(owner.contentView)
        for scheme in [ColorScheme.light, .dark] {
            let panel = ConversationCardPanel()
            defer { panel.close() }
            let names = ["corptie", "留学agent项目", "investrace", String(repeating: "long-project-", count: 20)]
            let host = PickerHost()
            var selected = ""
            let primary = DeviceProjectGroup<BackendTransport>(id: "local", name: "本机",
                local: names.map { .init(id: $0, name: $0) }) { selected = $0 }
            let remote = DeviceProjectGroup<BackendTransport>(id: "mac", name: "Mac mini") { route, cursor in
                let transport = try route ?? host.route()
                return (transport, try await ClientInventory(transport: transport).projects(cursor: cursor))
            } choose: { _, item in selected = item.id }
            panel.show(ConversationProjectPicker(devices: [primary, remote], selectedDevice: "local",
                selectedProject: "investrace", create: {}, chat: {}).environment(\.colorScheme, scheme),
                at: anchor, above: true, alignLeading: true)
            try await Task.sleep(for: .milliseconds(120))
            let initial = await host.paths
            XCTAssertTrue(initial.isEmpty)
            XCTAssertEqual(panel.frame.width, 264, accuracy: 1)
            try press("Mac mini", in: panel)
            try await Task.sleep(for: .milliseconds(140))
            let requests = await host.paths
            XCTAssertEqual(requests, ["/client/v1/projects"])
            let content = try XCTUnwrap(panel.contentView)
            content.layoutSubtreeIfNeeded()
            let bitmap = try XCTUnwrap(content.bitmapImageRepForCachingDisplay(in: content.bounds))
            content.cacheDisplay(in: content.bounds, to: bitmap)
            XCTAssertGreaterThanOrEqual(bitmap.pixelsWide, 263)
            // The panel may inherit a different system appearance from the
            // hosted view. Check the actual backing and ink, not just geometry.
            let width = bitmap.pixelsWide, height = bitmap.pixelsHigh
            let backing = try XCTUnwrap(bitmap.colorAt(x: width - 8, y: height / 2)?.usingColorSpace(.sRGB))
            XCTAssertGreaterThan(backing.alphaComponent, 0.98)
            if scheme == .dark { XCTAssertLessThan(backing.redComponent, 0.3) }
            else { XCTAssertGreaterThan(backing.redComponent, 0.8) }
            var contrastPixels = 0
            for y in stride(from: height / 5, to: height * 4 / 5, by: 3) {
                for x in stride(from: width / 7, to: width * 4 / 5, by: 3) {
                    if let ink = bitmap.colorAt(x: x, y: y)?.usingColorSpace(.sRGB),
                       abs(ink.redComponent - backing.redComponent) > 0.5 { contrastPixels += 1 }
                }
            }
            XCTAssertGreaterThan(contrastPixels, 30)
            if let directory = ProcessInfo.processInfo.environment["CORPTIE_UI_EVIDENCE_DIR"] {
                let url = URL(fileURLWithPath: directory, isDirectory: true)
                try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
                try bitmap.representation(using: .png, properties: [:])?.write(
                    to: url.appendingPathComponent("project-picker-\(scheme).png"))
            }
            try press("Same", in: panel)
            XCTAssertEqual(selected, "first")
        }
    }

    func testRemoteSettingsOpenFromCardWithoutSelectingProject() async throws {
        _ = NSApplication.shared
        let restore = enableAccessibility()
        defer { restore() }
        let owner = NSWindow(contentRect: CGRect(x: 180, y: 150, width: 120, height: 28),
                             styleMask: [.titled], backing: .buffered, defer: false)
        owner.isReleasedWhenClosed = false
        owner.makeKeyAndOrderFront(nil)
        let panel = ConversationCardPanel()
        defer {
            if let sheet = panel.attachedSheet { panel.endSheet(sheet) }
            panel.close()
            owner.close()
        }
        let host = PickerHost()
        let remote = DeviceProjectGroup<BackendTransport>(id: "mac", name: "Mac mini",
            gitAPI: { ClientProjectGitAPI(transport: $0) }) { _, cursor in
            let route = try host.route()
            return (route, try await ClientInventory(transport: route).projects(cursor: cursor))
        } choose: { _, _ in XCTFail("Settings must not replace the draft selection") }
        panel.show(ConversationProjectPicker(devices: [remote], selectedDevice: "local", selectedProject: nil,
            create: {}, chat: {}), at: try XCTUnwrap(owner.contentView))
        try await Task.sleep(for: .milliseconds(150))
        try press("Mac mini", in: panel)
        try await Task.sleep(for: .milliseconds(150))
        let before = await host.paths
        XCTAssertEqual(before, ["/client/v1/projects"])
        let settings = try XCTUnwrap(buttons(panel).first {
            attribute($0, "accessibilityIdentifier") as? String == "project.git.settings.first"
        })
        try activate(settings)
        for _ in 0..<50 {
            if await host.paths.count > 1 { break }
            try await Task.sleep(for: .milliseconds(20))
        }
        let paths = await host.paths
        XCTAssertEqual(paths, ["/client/v1/projects", "/client/v1/projects/git/options"])
        let sheet = try XCTUnwrap(panel.attachedSheet)
        NotificationCenter.default.post(name: NSApplication.didResignActiveNotification, object: nil)
        XCTAssertTrue(panel.attachedSheet === sheet)
        XCTAssertTrue(panel.parent === owner)
    }

    func testPickerAccessibleActionsAndWheel() async throws {
        _ = NSApplication.shared
        let restore = enableAccessibility()
        defer { restore() }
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
            try press("Open picker", in: owner)
            for _ in 0..<50 where owner.childWindows?.isEmpty != false { try await Task.sleep(for: .milliseconds(20)) }
            let panel = try XCTUnwrap(owner.childWindows?.compactMap { $0 as? ConversationCardPanel }.first)
            try await Task.sleep(for: .milliseconds(150))
            let content = try XCTUnwrap(panel.contentView)
            XCTAssertEqual(panel.frame.width, width)
            try press("Reload models", in: panel)
            try await Task.sleep(for: .milliseconds(60))
            XCTAssertEqual(state.refreshed, 1)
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
