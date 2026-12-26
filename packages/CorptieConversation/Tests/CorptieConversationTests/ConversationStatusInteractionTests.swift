@testable import CorptieClientCore
import SwiftUI
import Testing
#if os(macOS)
import AppKit
#endif
@testable import CorptieConversation

#if os(macOS)
// SwiftUI can vend elements that implement AppKit's selectors without
// declaring conformance to the full NSAccessibilityProtocol.
@MainActor struct ConversationTestControl {
    let element: NSObject

    func attribute(_ selector: Selector) -> AnyObject? {
        guard element.responds(to: selector) else { return nil }
        return element.perform(selector)?.takeUnretainedValue()
    }

    var role: NSAccessibility.Role? {
        (attribute(#selector(NSAccessibilityProtocol.accessibilityRole)) as? String)
            .map(NSAccessibility.Role.init(rawValue:))
    }

    var text: String {
        [#selector(NSAccessibilityProtocol.accessibilityLabel), #selector(NSAccessibilityProtocol.accessibilityTitle),
         #selector(NSAccessibilityProtocol.accessibilityValue)].compactMap { attribute($0) as? String }.joined(separator: " ")
    }

    var help: String? { attribute(#selector(NSAccessibilityProtocol.accessibilityHelp)) as? String }
    var identifier: String? { attribute(#selector(NSAccessibilityProtocol.accessibilityIdentifier)) as? String }
}

@MainActor func conversationTestControls(_ node: NSObject) -> [ConversationTestControl] {
    let control = ConversationTestControl(element: node)
    if control.role == .button || control.role == .staticText { return [control] }
    let children = control.attribute(#selector(NSAccessibilityProtocol.accessibilityChildren)) as? [NSObject] ?? []
    return children.flatMap { conversationTestControls($0) }
}
#endif

@MainActor @Suite(.serialized)
struct ConversationStatusInteractionTests {
    private func status(_ state: SessionExecutionState?, _ activity: String?,
                        ready: Bool = true) -> ConversationHeaderStatusRow {
        ConversationHeaderStatusRow(isReady: ready, readinessTitle: "未就绪", readinessMessage: "请重新连接",
            readinessCode: nil, executionState: state, activity: activity)
    }

    @Test func onlyFailuresAndBlockedTurnsOfferAdditionalInformation() {
        for state: SessionExecutionState? in [nil, .running, .complete, .cancelled] {
            #expect(status(state, "正在同步").executionDetail == nil)
        }
        for state in [SessionExecutionState.failed, .blocked] {
            let title = ConversationHeaderStatusRow.compactStatus(for: state)
            for activity: String? in [nil, "", " \n\t", " \(title) ", title + "。", state.label, state.rawValue] {
                #expect(status(state, activity).executionDetail == nil)
            }
        }
        #expect(status(.blocked, "\n 等待用户输入 ").executionDetail == "等待用户输入")
        #expect(status(.failed, "已失败：连接超时").executionDetail == "已失败：连接超时")
    }

    private func handler(_ title: String = "影子会话", session: String? = nil,
                         reason: String? = nil, decision: Bool = false) throws -> MessageHandler {
        var fields = ["id": title == "影子会话" ? "shadow" : title, "title": title, "state": "running"]
        fields["sessionId"] = session
        fields["reason"] = reason
        if decision {
            fields["phase"] = "conflict_resolution"
            fields["state"] = "waiting_input"
            fields["decisionMessageId"] = "message:1"
            fields["decisionJobId"] = "job:1"
        }
        return try JSONDecoder().decode(MessageHandler.self, from: JSONSerialization.data(withJSONObject: fields))
    }

    @Test func handlersRejectBlankDestinationsAndDuplicateReasons() throws {
        for id: String? in [nil, "", " \t\n", "　"] {
            #expect(try !handler(session: id).canOpenSession)
        }
        for reason: String? in [nil, "", "\n ", " 影子会话", "协调中\n", "影子会话 · 协调中", "影子会话\n协调中", "running"] {
            #expect(try handler(reason: reason).detailReason == nil)
        }
        #expect(try handler("子任务", reason: "执行中").detailReason == nil)
        #expect(try handler("子任务", reason: "子任务：执行中").detailReason == nil)
        #expect(try handler(reason: " 协调中，等待工作区 \n").detailReason == "协调中，等待工作区")
    }

    #if os(macOS)
    // SwiftPM's host has no assistive technology client requesting the tree.
    private func accessibleStatus(_ state: SessionExecutionState?, _ activity: String?,
                                  ready: Bool = true) -> some View {
        status(state, activity, ready: ready)
            .environment(\.accessibilityEnabled, true)
    }

    private func mount(_ view: NSView) -> NSWindow {
        _ = NSApplication.shared
        let window = NSWindow(contentRect: .init(x: 100, y: 200, width: 200, height: 36),
                              styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = view
        window.makeKeyAndOrderFront(nil)
        return window
    }

    private func controls(_ node: NSObject) -> [ConversationTestControl] {
        conversationTestControls(node)
    }

    private func scroll(_ view: NSView) -> NSScrollView? {
        if let area = view as? NSScrollView, area.bounds.height > 12 { return area }
        for child in view.subviews { if let area = scroll(child) { return area } }
        return nil
    }

    private func settle(_ view: NSView) async throws {
        view.layoutSubtreeIfNeeded()
        _ = view.accessibilityChildrenInNavigationOrder()
        try await Task.sleep(for: .milliseconds(60))
        view.layoutSubtreeIfNeeded()
    }

    @MainActor private final class QueueFixture {
        var ids = ["B", "C"]
        var paused = false
        var generation = 0
        var reads = 0
        var revision = 2
        var summary: ClientMessageQueueSummary {
            .init(schemaVersion: 1, revision: revision, generation: generation, count: ids.count, paused: paused)
        }

        func handle(_ request: URLRequest) throws -> (Data, HTTPURLResponse) {
            let url = try #require(request.url)
            #expect(url.path.hasPrefix("/client/v1/sessions/fixture/"))
            var body: [String: Any]
            switch (request.httpMethod, url.lastPathComponent) {
            case ("GET", "message-queue"):
                reads += 1
                body = ["schemaVersion": 1, "revision": revision, "generation": generation, "paused": paused,
                        "count": ids.count, "items": ids.map { ["operationId": $0, "text": "preview-\($0)",
                            "createdAt": "now", "imageCount": 0] as [String: Any] }]
            case ("POST", "message-queue"):
                let control = try JSONDecoder().decode(ClientInspectorValue.self, from: #require(request.httpBody))
                #expect(control["generation"] == .number(Double(generation)))
                #expect(control["paused"] == .bool(!paused))
                paused.toggle()
                revision += 1
                generation += 1
                body = ["schemaVersion": 1, "revision": revision, "generation": generation, "paused": paused, "count": ids.count]
            case ("POST", "cancel-queued-message"):
                let cancel = try JSONDecoder().decode([String: String].self, from: #require(request.httpBody))
                try #require(!ids.isEmpty && cancel["operationId"] == ids.first)
                ids.removeFirst()
                revision += 1
                body = ["schemaVersion": 1, "status": "cancelled"]
            default: throw ClientConnectionError.invalidResponse
            }
            let response = try #require(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil,
                headerFields: ["Content-Type": "application/json"]))
            return (try JSONSerialization.data(withJSONObject: body), response)
        }
    }

    @Test func shortcutAnimationTracksMembershipNotBadges() {
        func tools(_ badge: String?, children: Int = 0, notices: Int = 0, quick: Bool = true, schedules: Int = 0) -> [ConversationShortcut] {
            ConversationShortcutBar(checklistBadge: badge, childCount: children, runningChildren: children > 0,
                noticeCount: notices, showsQuickMessages: quick, scheduledTaskCount: schedules, quickMessages: { _ in EmptyView() },
                panel: { _, _ in EmptyView() }).visibleShortcuts
        }
        #expect(tools(nil, quick: false).isEmpty)
        #expect(tools(nil, quick: false, schedules: 1) == [.schedules])
        #expect(tools(nil, schedules: 1) == tools(nil, schedules: 30))
        #expect(tools("1/2", children: 1, notices: 2, schedules: 3) == [.checklist, .children, .schedules, .quick, .notices])
        #expect(tools("") == [.checklist, .quick])
        #expect(tools("1/4", children: 1) == [.checklist, .children, .quick])
        #expect(tools("1/4", children: 1) == tools("2/4", children: 2))
        #expect(tools("2/4", notices: 1) == [.checklist, .quick, .notices])
        #expect(ConversationShortcut.changeAnimation(reduceMotion: false) != nil)
        #expect(ConversationShortcut.changeAnimation(reduceMotion: true) == nil)
    }

    @Test func errorShortcutOnlyClearsTheDisplayedOccurrencesAndClosesWhenEmpty() async throws {
        _ = NSApplication.shared
        let name = "conversation-errors-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: name))
        defer { defaults.removePersistentDomain(forName: name) }
        let errors = (1...3).map { ConversationErrorRecord(localMessage: "private error \($0)") }
        func bar(_ records: [ConversationErrorRecord], session: String = "a") -> some View {
            ConversationShortcutBar(checklistBadge: nil, childCount: 0, runningChildren: false,
                noticeCount: 0, showsQuickMessages: false,
                errors: ConversationErrorList(records: records, host: "test", sessionID: session, defaults: defaults),
                quickMessages: { _ in EmptyView() }, panel: { _, _ in EmptyView() })
                .id(session)
                .frame(width: 320, height: 400, alignment: .bottomLeading)
                .environment(\.locale, Locale(identifier: "zh-Hans"))
                .environment(\.accessibilityEnabled, true)
                .transaction { $0.disablesAnimations = true }
        }
        let host = NSHostingView(rootView: bar(errors))
        let window = NSWindow(contentRect: .init(x: 0, y: 0, width: 320, height: 400),
                              styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.alphaValue = 0
        window.contentView = host
        window.orderBack(nil)
        defer { window.contentView = nil; window.close() }
        let key = ConversationErrorRecord.dismissalKey(host: "test", sessionID: "a")
        let shortcut = "conversation-errors-shortcut"
        func press(_ id: String) async throws {
            let button: AnyObject = try #require(controls(host).first { $0.identifier == id }?.element)
            try #require(button.accessibilityPerformPress?() == true)
            try await settle(host)
        }
        try await settle(host)
        #expect(controls(host).first { $0.identifier == shortcut }?.text.contains("3") == true)
        try await press(shortcut)
        let clear = try #require(controls(host).first { $0.identifier == "conversation-errors-clear-all" })
        #expect(clear.role == .button)
        #expect(clear.text.contains("全部清除"))
        #expect(clear.help == "全部清除")
        try await press(shortcut)
        #expect(defaults.string(forKey: key) == nil, "Closing must not clear")
        try await press(shortcut)
        let area = try #require(scroll(host))
        let document = try #require(area.documentView)
        let bounds = area.documentVisibleRect
        #expect(bounds.height <= 260)
        // The lazy document is outside the host's AX subtree. Exercise the
        // first card's actual clear button through a local mouse event.
        try click(document, in: window, point: .init(x: bounds.maxX - 26,
            y: document.isFlipped ? bounds.minY + 22 : bounds.maxY - 22))
        try await settle(host)
        #expect(defaults.string(forKey: key) == errors[0].dismissalID)
        #expect(controls(host).first { $0.identifier == shortcut }?.text.contains("2") == true)
        try await press("conversation-errors-clear-all")
        #expect(!controls(host).contains { $0.identifier == shortcut })
        #expect(scroll(host) == nil)
        #expect(defaults.string(forKey: key)?.contains("private") == false)
        host.rootView = bar(errors, session: "b")
        try await settle(host)
        #expect(controls(host).first { $0.identifier == shortcut }?.text.contains("3") == true)
        host.rootView = bar(errors)
        try await settle(host)
        #expect(!controls(host).contains { $0.identifier == shortcut })
        host.rootView = bar([ConversationErrorRecord(localMessage: "private error 1")] + errors)
        try await settle(host)
        #expect(controls(host).first { $0.identifier == shortcut }?.text.contains("1") == true)
        #expect(scroll(host) == nil, "New errors must not auto-open the panel")
    }

    @Test func scheduledTaskQueryRequiresAnActiveTaskInTheExactSession() async throws {
        let endpoint = try BackendEndpoint(URL(string: "http://127.0.0.1:4311")!)
        let api = ClientControlAPI(transport: BackendTransport(endpoint: endpoint, data: { request in
            let url = try #require(request.url)
            #expect(url.path == "/client/v1/control/automations")
            let query = try #require(URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems)
            #expect(query.first { $0.name == "activeForLogicalSession" }?.value == "logical:one")
            let cursor = query.first { $0.name == "cursor" }?.value
            let taskOwner = cursor == "other" ? "logical:two" : "logical:one"
            let status = cursor == "ended" ? "completed" : "active"
            let body = """
            {"schemaVersion":1,"items":[{"id":"scheduled:1","logicalSessionId":"\(taskOwner)",
             "status":"\(status)","name":"Task"}],"hasMore":false}
            """
            return (Data(body.utf8), try #require(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)))
        }, bytes: { _ in throw CancellationError() }))
        let page = try await api.activeAutomations(logicalSessionID: "logical:one")
        #expect(page.items.map(\.id) == ["scheduled:1"])
        for cursor in ["other", "ended"] {
            await #expect(throws: ClientConnectionError.invalidResponse) {
                try await api.activeAutomations(logicalSessionID: "logical:one", cursor: cursor)
            }
        }
    }

    @Test func scheduledTaskShortcutLoadsOnDemandAndDropsThePanelWhenTheLastTaskEnds() async throws {
        let endpoint = try BackendEndpoint(URL(string: "http://127.0.0.1:4311")!)
        let api = ClientControlAPI(transport: BackendTransport(endpoint: endpoint, data: { request in
            let url = try #require(request.url)
            let body = """
            {"schemaVersion":1,"items":[{"id":"scheduled:1","logicalSessionId":"logical:one",
             "status":"active","name":"A long task title that wraps in a narrow conversation"}],"hasMore":false}
            """
            return (Data(body.utf8), try #require(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)))
        }, bytes: { _ in throw CancellationError() }))
        var reads = 0
        var opened: String?
        func bar(_ count: Int) -> some View {
            ConversationShortcutBar(checklistBadge: nil, childCount: 0, runningChildren: false,
                noticeCount: 0, showsQuickMessages: false, scheduledTaskCount: count,
                quickMessages: { _ in EmptyView() }) { _, close in
                    ConversationScheduledTasks(logicalSessionID: "logical:one", count: count, connected: true,
                        api: { reads += 1; return api }) { item in close(); opened = item.id }
                }
                .frame(width: 320, height: 320, alignment: .bottomLeading)
                .environment(\.layoutDirection, .leftToRight).environment(\.accessibilityEnabled, true)
                .transaction { $0.disablesAnimations = true }
        }
        _ = NSApplication.shared
        let host = NSHostingView(rootView: bar(1))
        let window = NSWindow(contentRect: .init(x: 0, y: 0, width: 320, height: 320),
                              styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.alphaValue = 0
        window.contentView = host
        window.orderBack(nil)
        defer { window.contentView = nil; window.close() }
        func expand() async throws {
            let pill: AnyObject = try #require(controls(host).first { $0.identifier == "scheduled-tasks-shortcut" }?.element)
            try #require(pill.accessibilityPerformPress?() == true)
            try await settle(host)
        }
        try await settle(host)
        #expect(reads == 0)
        try await expand()
        #expect(reads == 1)
        let area = try #require(scroll(host))
        let document = try #require(area.documentView)
        let bounds = area.documentVisibleRect
        // The first row is top-aligned even when the viewport is taller than its contents.
        let offset = min(12, bounds.height / 2)
        try click(document, in: window, point: .init(x: 24,
            y: document.isFlipped ? bounds.minY + offset : bounds.maxY - offset))
        try await settle(host)
        #expect(opened == "scheduled:1")
        #expect(scroll(host) == nil)
        try await expand()
        host.rootView = bar(0)
        try await settle(host)
        host.rootView = bar(1)
        try await settle(host)
        #expect(scroll(host) == nil)
        #expect(reads == 2)
    }

    @Test func subtaskShortcutKeepsProgressReachableWithAndWithoutTheTaskIndex() async throws {
        let json = """
        {"version":1,"batchId":"b","parentSessionId":"parent","revision":1,"updatedAt":"",
         "counts":{"waiting_input":1},"total":1,"hasMore":false,"focus":"","decision":"",
         "items":[{"assignmentId":"a","title":"Pending task","state":"waiting_input",
                   "summary":"","reason":"","sessionId":"child","updatedAt":""}]}
        """
        let batch = try JSONDecoder().decode(ClientCoordinationProgress.self, from: Data(json.utf8))
        let progress = try #require(ConversationChildProgress(activeBatches: [batch], owner: "parent",
            api: { throw CancellationError() }, openArtifact: { _ in }, openSession: { _ in }))
        func bar(_ count: Int, _ progress: ConversationChildProgress?) -> some View {
            ConversationShortcutBar(checklistBadge: nil, childCount: count, runningChildren: false,
                noticeCount: 0, showsQuickMessages: false, childProgress: progress,
                quickMessages: { _ in EmptyView() }, panel: { _, _ in Text("Child list") })
                .frame(width: 340, height: 180, alignment: .bottomLeading)
                .environment(\.layoutDirection, .leftToRight).environment(\.accessibilityEnabled, true)
        }
        let host = NSHostingView(rootView: bar(4, progress))
        let window = mount(host)
        window.setContentSize(.init(width: 340, height: 180))
        defer { window.contentView = nil; window.close() }
        // Hit the same shortcut before and after the task index disappears.
        func clickShortcut() async throws {
            try click(host, in: window, point: .init(x: 24, y: host.isFlipped ? host.bounds.maxY - 17 : 17))
            try await settle(host)
        }
        try await settle(host)
        #expect(card(window) == nil)
        #expect(!controls(host).contains { $0.identifier == "subtasks-progress" })
        try await clickShortcut()
        #expect(controls(host).contains { $0.text.contains("Child list") })
        let buttons = controls(host).filter { $0.identifier == "subtasks-progress" }
        try #require(buttons.count == 1)
        let button: AnyObject = buttons[0].element
        try #require(button.accessibilityPerformPress?() == true)
        try await settle(host)
        #expect(card(window) != nil)
        host.rootView = bar(4, nil)
        try await settle(host)
        #expect(card(window) == nil)
        #expect(controls(host).contains { $0.text.contains("Child list") })
        #expect(!controls(host).contains { $0.identifier == "subtasks-progress" })
        host.rootView = bar(0, progress)
        try await settle(host)
        #expect(!controls(host).contains { $0.text.contains("Child list") })
        try await clickShortcut()
        #expect(card(window) != nil)
        host.rootView = bar(0, nil)
        try await settle(host)
        #expect(card(window) == nil)
    }

    @Test(arguments: [ColorScheme.light, .dark], [CGFloat(240), 760])
    func quickMessagesKeepIndividualShadowsOnTheSolidPanel(scheme: ColorScheme, width: CGFloat) async throws {
        _ = NSApplication.shared
        let texts = ["汇报现状", "继续", "开始开发", "上线", "?", "给我一个完整方案", "现在呢", "现在再试一次"]
        let items = texts.map { ClientQuickMessage(id: $0, text: $0, scope: "task", count: 1) }
        var sent: [String] = []
        let bar = ConversationShortcutBar(checklistBadge: nil, childCount: 0, runningChildren: false,
            noticeCount: 0, showsQuickMessages: true, quickMessages: { panel in
                panel.messages(items: items, enabled: true) { sent.append($0) }
            }, panel: { _, _ in EmptyView() })
        let host = NSHostingView(rootView: bar.frame(width: width, height: 320, alignment: .bottomLeading)
            .padding(12).background(scheme == .light ? Color.white : Color(white: 0.1))
            .environment(\.colorScheme, scheme).environment(\.layoutDirection, .leftToRight)
            .environment(\.accessibilityEnabled, true))
        let window = NSWindow(contentRect: .init(origin: .init(x: -10000, y: -10000), size: host.fittingSize),
                              styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        window.orderBack(nil)
        defer { window.contentView = nil; window.close() }
        try await settle(host)
        let shortcut: AnyObject = try #require(controls(host).first { $0.role == .button }?.element)
        try #require(shortcut.accessibilityPerformPress?() == true)
        try await settle(host)

        let area = try #require(scroll(host))
        let frame = host.convert(area.bounds, from: area)
        window.displayIfNeeded()
        let topInset: CGFloat = 14 + 12
        let top = (host.isFlipped ? frame.minY : host.bounds.maxY - frame.maxY) - topInset
        let panel = NSRect(x: 0, y: host.isFlipped ? top : 0, width: host.bounds.width, height: host.bounds.height - top)
        let image = try #require(host.bitmapImageRepForCachingDisplay(in: panel))
        host.cacheDisplay(in: panel, to: image)
        let scale = CGFloat(image.pixelsWide) / panel.width
        if let path = ProcessInfo.processInfo.environment["CORPTIE_CONTROL_PREVIEW_DIR"] {
            let data = try #require(image.representation(using: .png, properties: [:]))
            try data.write(to: URL(fileURLWithPath: path).appendingPathComponent("quick-\(scheme)-\(Int(width)).png"))
        }
        // Scan below each 24 pt row, clear of the text. Each separate shadow must
        // lead to exactly one clickable message, even when the layout wraps.
        var hits: [NSPoint] = []
        for offset in stride(from: CGFloat(3 + 12), to: frame.height, by: 24 + 8) {
            let y = host.isFlipped ? frame.minY + offset : frame.maxY - offset
            let pixelY = Int((topInset + offset + 13) * scale)
            var inShadow = false
            for x in Int(frame.minX * scale)..<Int(frame.maxX * scale) {
                let pixel = image.colorAt(x: x, y: pixelY)
                let shaded = try #require(pixel?.usingColorSpace(.sRGB)).redComponent < 0.98
                if shaded && !inShadow {
                    hits.append(NSPoint(x: CGFloat(x) / scale, y: y))
                }
                inShadow = shaded
            }
        }
        try #require(hits.count == texts.count, "Shadow positions in \(frame): \(hits)")
        for point in hits { try click(host, in: window, point: point) }
        #expect(sent == texts)
    }

    @Test func shortcutShadowStaysFixedThroughPressAndSelection() async throws {
        let bar = ConversationShortcutBar(checklistBadge: "1/4", childCount: 0, runningChildren: false,
            noticeCount: 0, showsQuickMessages: true, quickMessages: { _ in EmptyView() },
            panel: { _, _ in Text("Checklist item") })
        let host = NSHostingView(rootView: bar.frame(width: 320, height: 160, alignment: .bottomLeading)
            .padding(.horizontal, 16).background(Color(white: 0.8))
            .environment(\.layoutDirection, .leftToRight).environment(\.accessibilityEnabled, true))
        let window = mount(host)
        window.setContentSize(host.fittingSize)
        defer { window.contentView = nil; window.close() }
        try await settle(host)

        // Sample the canvas, shadow and white padding along the first pill's centerline.
        let y = host.isFlipped ? host.bounds.maxY - 17 : 17
        let band = NSRect(x: 0, y: y - 4, width: 24, height: 8)
        func surface() throws -> [CGFloat] {
            let bitmap = try #require(host.bitmapImageRepForCachingDisplay(in: band))
            host.cacheDisplay(in: band, to: bitmap)
            let scale = CGFloat(bitmap.pixelsWide) / band.width
            return try [4, 15, 22].map { x in
                let pixel = bitmap.colorAt(x: Int(CGFloat(x) * scale), y: bitmap.pixelsHigh / 2)
                return try #require(pixel?.usingColorSpace(.deviceRGB)).redComponent
            }
        }
        let initial = try surface()
        try #require(initial[1] < initial[0] && initial[0] < initial[2])
        let location = host.convert(NSPoint(x: 22, y: y), to: nil)
        for open in [true, false] {
            for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
                try sendMouseEvent(type, in: window, at: location)
                try await settle(host)
                #expect(try surface() == initial)
            }
            #expect(controls(host).contains { $0.text.contains("Checklist item") } == open)
        }
    }

    @Test func rapidQueueTransitionsKeepTheChecklistOpenAndClickable() async throws {
        let queue = ClientMessageQueueState(sessionID: "shortcuts")
        let bar = ConversationShortcutBar(checklistBadge: "1/4", childCount: 0, runningChildren: false,
            noticeCount: 0, showsQuickMessages: true, messageQueue: ConversationMessageQueue(state: queue) {
                Issue.record("Animating a queue shortcut must not load the queue")
                throw CancellationError()
            }, quickMessages: { _ in EmptyView() }, panel: { _, _ in Text("Step") })
        let host = NSHostingView(rootView: bar.frame(width: 540, height: 180, alignment: .bottomLeading)
            .environment(\.layoutDirection, .leftToRight).environment(\.accessibilityEnabled, true))
        let window = mount(host)
        window.setContentSize(.init(width: 540, height: 180))
        defer { window.contentView = nil; window.close() }
        try await settle(host)
        let firstButton = NSPoint(x: 24, y: host.isFlipped ? host.bounds.maxY - 17 : 17)
        try click(host, in: window, point: firstButton)
        try await settle(host)
        func checklistOpen() -> Bool { controls(host).contains { $0.text.contains("Step") } }
        try #require(checklistOpen())
        func layerCount(_ layer: CALayer) -> Int {
            (layer.sublayers ?? []).reduce(1) { $0 + layerCount($1) }
        }
        let root = try #require(host.layer)
        let initialLayers = layerCount(root)
        // Reverse the transition before it finishes. No outgoing button should remain after settling.
        for revision in 1...8 {
            let visible = !revision.isMultiple(of: 2)
            queue.accept(.init(schemaVersion: 1, revision: revision, generation: revision,
                               count: visible ? 1 : 0, paused: false))
            try await settle(host)
            #expect(bar.visibleShortcuts == (visible ? [.queue, .checklist, .quick] : [.checklist, .quick]))
            #expect(checklistOpen())
        }
        try await Task.sleep(for: .milliseconds(250))
        try await settle(host)
        #expect(layerCount(root) == initialLayers)
        try click(host, in: window, point: firstButton)
        try await settle(host)
        #expect(!checklistOpen())
    }

    @Test func pausedShortcutAndComposerResumeWithoutOpeningOrReadingTheQueue() async throws {
        let service = QueueFixture()
        service.paused = true
        service.generation = 1
        let state = ClientMessageQueueState(sessionID: "fixture")
        var update = SessionViewUpdate(sessionID: state.sessionID)
        update.status = .live
        update.messageQueue = service.summary
        state.receive(update)
        let client = ClientSessionAPI(transport: BackendTransport(
            endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1:4311")!),
            data: { try await service.handle($0) }, bytes: { _ in throw CancellationError() }))
        let bar = ConversationShortcutBar(checklistBadge: nil, childCount: 0, runningChildren: false,
            noticeCount: 0, showsQuickMessages: false, messageQueue: ConversationMessageQueue(state: state) { client },
            quickMessages: { _ in EmptyView() }, panel: { _, _ in EmptyView() })
        var submissions = 0
        func content(empty: Bool) -> some View {
            HStack {
                bar
                ComposerSendControl(disabled: false, busy: false, draftIsEmpty: empty,
                    queue: state, queueAPI: { client }) { submissions += 1 }
            }
            .frame(width: 280, height: 44)
            .environment(\.accessibilityEnabled, true)
        }
        let host = NSHostingView(rootView: content(empty: false))
        let window = mount(host)
        defer { window.contentView = nil; window.close() }
        window.setContentSize(.init(width: 280, height: 44))
        func button(_ id: String) throws -> ConversationTestControl {
            try #require(controls(host).first { $0.identifier == id })
        }
        try await settle(host)
        let pill = try button("message-queue-shortcut").text
        #expect((pill.contains("已暂停") || pill.contains("paused")) && pill.contains("2"))
        let send = try button("conversation-composer-send")
        #expect(send.text.contains("发送") || send.text.contains("Send"))
        try #require((send.element as AnyObject).accessibilityPerformPress?() == true)
        try await settle(host)
        #expect(submissions == 1 && service.paused && service.reads == 0)
        service.ids = []
        service.revision += 1
        state.accept(service.summary)
        host.rootView = content(empty: true)
        try await settle(host)
        let emptyPill = try button("message-queue-shortcut").text
        #expect(!emptyPill.contains("0") && !emptyPill.contains("2"))
        let resume = try button("conversation-composer-send")
        #expect(resume.text.contains("继续队列") || resume.text.contains("Resume queue"))
        try #require((resume.element as AnyObject).accessibilityPerformPress?() == true)
        try await settle(host)
        #expect(submissions == 1 && !service.paused && service.reads == 0)
        #expect(state.summary == service.summary && bar.visibleShortcuts.isEmpty)
    }

    @Test func queueShortcutLoadsOnlyWhenExpandedAndCanResumeAfterLastCancellation() async throws {
        let service = QueueFixture()
        let state = ClientMessageQueueState(sessionID: "fixture")
        var update = SessionViewUpdate(sessionID: state.sessionID)
        update.status = .live
        update.messageQueue = service.summary
        state.receive(update)
        let endpoint = try BackendEndpoint(URL(string: "http://127.0.0.1:4311")!)
        let client = ClientSessionAPI(transport: BackendTransport(endpoint: endpoint,
            data: { try await service.handle($0) }, bytes: { _ in throw CancellationError() }))
        let bar = ConversationShortcutBar(checklistBadge: nil, childCount: 0, runningChildren: false,
            noticeCount: 0, showsQuickMessages: false, messageQueue: ConversationMessageQueue(state: state) { client },
            quickMessages: { _ in EmptyView() }, panel: { _, _ in EmptyView() })
        let host = NSHostingView(rootView: bar.frame(width: 320, height: 390, alignment: .bottomLeading)
            .environment(\.accessibilityEnabled, true))
        let window = mount(host)
        window.setContentSize(.init(width: 320, height: 390))
        defer { window.contentView = nil; window.close() }
        func scrolls(_ view: NSView) -> [NSScrollView] {
            (view as? NSScrollView).map { [$0] } ?? view.subviews.flatMap { scrolls($0) }
        }
        // A cancellation mutates the fixture before the client receives the refreshed queue.
        // Wait for that revision before pressing the next control, even if the pill stays visible.
        func waitForQueue(revision: Int, reads: Int) async throws {
            let deadline = ContinuousClock.now.advanced(by: .seconds(3))
            repeat {
                try await settle(host)
            } while (state.summary?.revision != revision || service.reads < reads) && ContinuousClock.now < deadline
            try #require(state.summary?.revision == revision)
            #expect(state.summary == service.summary)
            #expect(service.reads == reads)
        }
        func toggle() async throws {
            let revision = service.revision + 1
            let reads = service.reads + (service.ids.isEmpty ? 0 : 1)
            let buttons = controls(host).filter { $0.identifier == "message-queue-toggle" }
            try #require(buttons.count == 1)
            let button: AnyObject = buttons[0].element
            try #require(button.accessibilityPerformPress?() == true)
            try await waitForQueue(revision: revision, reads: reads)
        }
        // ScrollView's lazy document isn't in the SwiftPM host's AX tree.
        // Use a local mouse event in its visible first row. The handler
        // must cancel B first and then C when it moves into that position.
        func cancelFirst() async throws {
            let areas = scrolls(host)
            let area = try #require(areas.first { $0.bounds.width < 315 && $0.bounds.height > 15 },
                "Queue viewport missing: \(areas.map(\.bounds))")
            let document = try #require(area.documentView)
            let bounds = area.documentVisibleRect
            try #require(bounds.height >= CGFloat(service.ids.count * 20) && bounds.height <= 220)
            let point = NSPoint(x: bounds.maxX - 32, y: document.isFlipped ? bounds.minY + 17 : bounds.maxY - 17)
            let revision = service.revision + 1
            let reads = service.reads + 1
            try click(document, in: window, point: point)
            try await waitForQueue(revision: revision, reads: reads)
        }
        try await settle(host)
        #expect(service.reads == 0)
        #expect(!controls(host).contains { $0.identifier == "message-queue-toggle" })
        let collapsedAreas = scrolls(host).count
        // Click the only pill in the 26 pt strip above its 4 pt bottom inset.
        try click(host, in: window, point: .init(x: 24, y: host.isFlipped ? host.bounds.maxY - 17 : 17))
        try await waitForQueue(revision: service.revision, reads: 1)
        #expect(scrolls(host).count == collapsedAreas + 1)
        try await toggle()
        #expect(state.summary?.paused == true && service.paused)
        try await cancelFirst()
        #expect(service.ids == ["C"] && state.summary?.count == 1)
        try await cancelFirst()
        #expect(service.ids.isEmpty && state.summary?.isVisible == true)
        #expect(service.reads == 4)
        try await toggle()
        #expect(state.summary?.isVisible == false && !service.paused)
        #expect(!controls(host).contains { $0.identifier == "message-queue-toggle" })
        #expect(scrolls(host).count == collapsedAreas)
        #expect(service.reads == 4)
    }

    private func card(_ owner: NSWindow) -> ConversationCardPanel? {
        owner.childWindows?.compactMap { $0 as? ConversationCardPanel }.first
    }

    private func handlerDocument(in owner: NSWindow) async throws -> NSView {
        let root = try #require(card(owner)?.contentView)
        try await settle(root)
        let scroll = try #require(root.accessibilityChildren()?.compactMap { $0 as? NSScrollView }.first)
        let document = try #require(scroll.documentView)
        // The multiline reason must occupy real, scrollable space in both cards.
        #expect(document.bounds.height > scroll.contentView.bounds.height)
        return document
    }

    private func click(_ view: NSView, in window: NSWindow, point: NSPoint? = nil) throws {
        let location = view.convert(point ?? NSPoint(x: view.bounds.midX, y: view.bounds.midY), to: nil)
        try sendMouseEvent(.leftMouseDown, in: window, at: location)
        try sendMouseEvent(.leftMouseUp, in: window, at: location)
    }

    private func sendMouseEvent(_ type: NSEvent.EventType, in window: NSWindow, at location: NSPoint) throws {
        let event = try #require(NSEvent.mouseEvent(with: type, location: location, modifierFlags: [],
            timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
            context: nil, eventNumber: 0, clickCount: 1, pressure: type == .leftMouseDown ? 1 : 0))
        window.sendEvent(event)
    }

    @MainActor private final class Microphone: VoiceClipDevice {
        var permission: CheckedContinuation<Bool, Never>?
        var starts = 0
        var recording: UUID?
        var seconds: TimeInterval = 0
        var paused = false
        var reads = 0
        var failResume = false
        var finishes: [Bool] = []

        func requestAccess() async throws {
            let allowed = await withCheckedContinuation { permission = $0 }
            guard allowed else { throw VoiceCaptureError.permission }
        }

        func answer(_ allowed: Bool) {
            permission?.resume(returning: allowed)
            permission = nil
        }

        func start(_ id: UUID) async throws {
            starts += 1
            recording = id
        }

        func meter(_ id: UUID) async -> VoiceMeter? {
            reads += 1
            guard recording == id, !paused else { return nil }
            return VoiceMeter(level: 0.6, seconds: seconds)
        }

        func pause(_ id: UUID) async throws -> TimeInterval? {
            #expect(recording == id && !paused)
            guard seconds < Double(ClientVoiceClip.maximumSeconds) else { return nil }
            paused = true
            return seconds
        }

        func resume(_ id: UUID) async throws {
            #expect(recording == id && paused)
            if failResume { throw VoiceCaptureError.interrupted }
            paused = false
        }

        func finish(_ id: UUID, model: String, automatic: Bool) async throws -> ClientVoiceClip {
            #expect(recording == id)
            finishes.append(automatic)
            recording = nil
            paused = false
            return try #require(ClientVoiceClip(pcm16: Data(count: 12_000), model: model))
        }

        func cancel(_ id: UUID) async {
            if recording == id { recording = nil; paused = false }
        }
    }

    private struct VoiceComposer: View {
        let draft: ComposerVoiceDraft
        let compact: Bool
        let available: Bool
        let model: String?

        var body: some View {
            SessionComposerLayout {
                ComposerVoiceEditor(draft: draft) { Text("Unsent caption").accessibilityIdentifier("voice-caption") }
                    .padding(.leading, 10)
                    .padding(.trailing, draft.hasRecording ? ComposerShellMetrics.toolbarInset : 10)
            } toolbar: {
                SessionComposerToolbar(compact: compact) {
                    Text("max").frame(height: 30)
                } usage: { EmptyView() } voice: {
                    ComposerVoiceControl(draft: draft, available: available, model: { model })
                } action: {
                    ComposerSendControl(disabled: draft.busy, busy: false) {}
                }
            }
            .environment(\.composerRecordingGrid, draft.hasRecording)
        }
    }

    private func voice(_ draft: ComposerVoiceDraft, available: Bool = true, model: String? = "fixture",
                       width: CGFloat = 440) -> some View {
        VStack {
            ScrollView {
                LazyVStack {
                    ForEach(0..<1200, id: \.self) { i in
                        Text("Message \(i) · A proposed change to the implementation with a second line.")
                    }
                }
            }.frame(height: 100).accessibilityHidden(true)
            HStack { ComposerVoiceChips(draft: draft) }
            VoiceComposer(draft: draft, compact: width < ComposerToolbarDensity.collapseBelow,
                          available: available, model: model)
        }
        .frame(width: width, height: 300)
        .environment(\.accessibilityEnabled, true)
    }

    private func checkVoiceGrid(_ host: NSView, paused: Bool) throws {
        let buttons = controls(host)
        func bounds(_ id: String) throws -> NSRect {
            let button = try #require(buttons.first { $0.identifier == id && $0.role == .button })
            return try #require((button.element as AnyObject).accessibilityFrame?())
        }
        let toggle = try bounds(paused ? "voice-resume" : "voice-pause")
        let cancel = try bounds("voice-cancel")
        let stop = try bounds("voice-stop")
        let send = try bounds("conversation-composer-send")
        #expect(toggle.size == CGSize(width: 28, height: 28))
        #expect(cancel == toggle.offsetBy(dx: 32, dy: 0))
        #expect(stop == toggle.offsetBy(dx: 0, dy: -32))
        #expect(send == stop.offsetBy(dx: 32, dy: 0))
    }

    private func clickVoiceButton(_ name: String, owner: NSWindow) async throws {
        let root = try #require(owner.contentView)
        try await settle(root)
        let elements = controls(root)
        let button = try #require(elements.first { $0.identifier == name && $0.role == .button },
                                  "Missing \(name) in \(elements.compactMap(\.identifier))")
        let frame = try #require((button.element as AnyObject).accessibilityFrame?())
        let rect = root.convert(owner.convertFromScreen(frame), from: nil)
        #expect(root.bounds.contains(rect))
        let start = ContinuousClock.now
        try click(root, in: owner, point: NSPoint(x: rect.midX, y: rect.midY))
        root.layoutSubtreeIfNeeded()
        root.displayIfNeeded()
        print("Voice event through AppKit display callback", name, start.duration(to: .now))
        try await settle(root)
    }

    private func mountVoice(_ view: NSView) -> NSWindow {
        let window = mount(view)
        window.setContentSize(view.fittingSize)
        return window
    }

    @Test func voiceInlineSurvivesPermissionAndAddsTwoClipsWithoutSending() async throws {
        let mic = Microphone()
        let draft = ComposerVoiceDraft(device: mic)
        let host = NSHostingView(rootView: voice(draft))
        let window = mountVoice(host)
        defer { mic.answer(false); window.contentView = nil; window.close() }
        #expect(mic.permission == nil)
        for count in 1...2 {
            try await clickVoiceButton("conversation-composer-voice", owner: window)
            try #require(mic.permission != nil)
            NotificationCenter.default.post(name: NSApplication.didResignActiveNotification, object: NSApplication.shared)
            #expect(card(window) == nil)
            mic.answer(true)
            try await Task.sleep(for: .milliseconds(720))
            #expect(mic.starts == count)
            #expect(draft.levels.count > 1)
            #expect(draft.busy)
            try await clickVoiceButton("voice-stop", owner: window)
            #expect(mic.recording == nil)
            #expect(mic.finishes == Array(repeating: false, count: count))
            #expect(draft.entries.count == count)
            #expect(!draft.busy)
            #expect(controls(host).contains { $0.identifier == "voice-caption" })
            #expect(controls(host).filter { $0.identifier == "composer-voice-preview" }.count == count)
        }
        let initial = try #require(draft.entries.first?.id)
        try await clickVoiceButton("composer-voice-remove", owner: window)
        #expect(draft.entries.count == 1)
        #expect(draft.entries.first?.id != initial)
        #expect(card(window) == nil)
    }

    @Test(arguments: [ColorScheme.light, .dark])
    func voiceInlinePausesAndResumesOneClipAndCanStopWhilePaused(_ scheme: ColorScheme) async throws {
        let mic = Microphone()
        let draft = ComposerVoiceDraft(device: mic)
        let host = NSHostingView(rootView: voice(draft, width: scheme == .dark ? 220 : 640)
            .environment(\.colorScheme, scheme))
        let window = mountVoice(host)
        defer { mic.answer(false); draft.cancel(); window.contentView = nil; window.close() }
        try await clickVoiceButton("conversation-composer-voice", owner: window)
        mic.seconds = 8.75
        mic.answer(true)
        try await settle(host)
        let id = try #require(mic.recording)
        try checkVoiceGrid(host, paused: false)
        try await clickVoiceButton("voice-pause", owner: window)
        try checkVoiceGrid(host, paused: true)
        #expect(mic.paused && draft.phase == .paused && draft.busy)
        #expect(!draft.canSubmit(text: "", imageCount: 0, imageBytes: 0, currentModel: "fixture"))
        let levels = draft.levels
        let reads = mic.reads
        try await Task.sleep(for: .milliseconds(180))
        #expect(mic.reads == reads && draft.levels == levels && draft.elapsed == 8)
        #expect(controls(host).contains { $0.identifier == "voice-resume" && !$0.text.isEmpty })
        try await clickVoiceButton("voice-resume", owner: window)
        try checkVoiceGrid(host, paused: false)
        #expect(mic.recording == id && mic.starts == 1 && !mic.paused)
        mic.seconds = 9.25
        try await Task.sleep(for: .milliseconds(160))
        #expect(draft.elapsed == 9 && draft.levels.count > levels.count)
        try await clickVoiceButton("voice-pause", owner: window)
        try await clickVoiceButton("voice-stop", owner: window)
        #expect(mic.finishes == [false] && mic.recording == nil)
        #expect(!draft.busy && draft.entries.count == 1 && draft.elapsed == 0)
    }

    @Test func voiceInlineIgnoresRepeatedTransitionsAndHandlesTheRecordingLimit() async throws {
        let mic = Microphone()
        let draft = ComposerVoiceDraft(device: mic)
        let host = NSHostingView(rootView: voice(draft))
        let window = mountVoice(host)
        defer { mic.answer(false); draft.cancel(); window.contentView = nil; window.close() }
        try await clickVoiceButton("conversation-composer-voice", owner: window)
        mic.answer(true)
        try await settle(host)
        for expected in [ComposerVoiceDraft.Phase.paused, .recording] {
            draft.togglePause()
            draft.togglePause()
            draft.finish()
            try await settle(host)
            #expect(draft.phase == expected && mic.finishes.isEmpty)
        }
        mic.seconds = Double(ClientVoiceClip.maximumSeconds)
        draft.togglePause()
        try await settle(host)
        #expect(mic.finishes == [true] && draft.entries.count == 1)
        #expect(!draft.busy && draft.failure == nil)
    }

    @Test func voiceInlineReleasesPausedDeviceOnDeactivationOrResumeFailure() async throws {
        for failResume in [false, true] {
            let mic = Microphone()
            let draft = ComposerVoiceDraft(device: mic)
            let host = NSHostingView(rootView: voice(draft))
            let window = mountVoice(host)
            defer { mic.answer(false); draft.cancel(); window.contentView = nil; window.close() }
            try await clickVoiceButton("conversation-composer-voice", owner: window)
            mic.answer(true)
            try await clickVoiceButton("voice-pause", owner: window)
            try #require(mic.paused)
            if failResume {
                mic.failResume = true
                try await clickVoiceButton("voice-resume", owner: window)
            } else {
                NotificationCenter.default.post(name: NSApplication.didResignActiveNotification, object: NSApplication.shared)
                try await settle(host)
            }
            #expect(mic.recording == nil && mic.finishes.isEmpty)
            #expect(!draft.busy && draft.isEmpty)
            #expect((draft.failure != nil) == failResume)
        }
    }

    @Test func voiceInlineKeepsDenialAndUnsupportedModelReadable() async throws {
        for model: String? in [nil, "fixture"] {
            let mic = Microphone()
            let draft = ComposerVoiceDraft(device: mic)
            let host = NSHostingView(rootView: voice(draft, model: model))
            let window = mountVoice(host)
            defer { mic.answer(false); window.contentView = nil; window.close() }
            try await clickVoiceButton("conversation-composer-voice", owner: window)
            #expect((mic.permission != nil) == (model != nil))
            mic.answer(false)
            try await settle(host)
            #expect(controls(host).contains { $0.identifier == "voice-failure" && !$0.text.isEmpty })
            #expect(mic.starts == 0)
            try await clickVoiceButton("voice-cancel", owner: window)
            #expect(draft.failure == nil)
            #expect(card(window) == nil)
        }
    }

    @Test func voiceInlineCancelsLatePermissionAndStopsOnDeactivation() async throws {
        let mic = Microphone()
        let draft = ComposerVoiceDraft(device: mic)
        let host = NSHostingView(rootView: voice(draft))
        let window = mountVoice(host)
        defer { mic.answer(false); window.contentView = nil; window.close() }
        try await clickVoiceButton("conversation-composer-voice", owner: window)
        try #require(mic.permission != nil)
        try await clickVoiceButton("voice-cancel", owner: window)
        mic.answer(true)
        try await settle(host)
        #expect(mic.starts == 0)
        try await clickVoiceButton("conversation-composer-voice", owner: window)
        mic.answer(true)
        try await settle(host)
        try #require(mic.recording != nil)
        NotificationCenter.default.post(name: NSApplication.didResignActiveNotification, object: NSApplication.shared)
        try await settle(host)
        #expect(mic.recording == nil)
        #expect(draft.isEmpty && !draft.busy)
    }

    @Test func voiceInlineShowsInterruptionWhenSendingBecomesUnavailable() async throws {
        let mic = Microphone()
        let draft = ComposerVoiceDraft(device: mic)
        let host = NSHostingView(rootView: voice(draft))
        let window = mountVoice(host)
        defer { mic.answer(false); window.contentView = nil; window.close() }
        try await clickVoiceButton("conversation-composer-voice", owner: window)
        try #require(mic.permission != nil)
        host.rootView = voice(draft, available: false)
        try await settle(host)
        mic.answer(true)
        try await settle(host)
        #expect(controls(host).contains { $0.identifier == "voice-failure" })
        #expect(mic.starts == 0)
    }

    @Test func headerStatusStaysReadableAndDropsItsCardOnRecovery() async throws {
        let host = NSHostingView(rootView: accessibleStatus(.running, "正在同步"))
        let window = mount(host)
        defer { window.contentView = nil; window.close() }
        try await settle(host)
        let statusWidth = host.fittingSize.width
        #expect(host.fittingSize.height == 18)
        let label = controls(host).first
        #expect(label?.role == .staticText, "Status elements: \(String(describing: host.accessibilityChildren()))")
        #expect(label?.text.contains("执行中") == true)
        #expect(label?.help?.isEmpty != false)
        #expect(controls(host).allSatisfy { $0.role != .button })
        try click(host, in: window)
        try await settle(host)
        #expect(card(window) == nil)

        host.rootView = accessibleStatus(.blocked, "请确认工作区")
        try await settle(host)
        #expect(controls(host).first?.role == .button)
        try click(host, in: window)
        try await settle(host)
        #expect(card(window) != nil)
        host.rootView = accessibleStatus(.blocked, "待处理")
        try await settle(host)
        #expect(card(window) == nil)
        #expect(controls(host).first?.role == .staticText)
        host.rootView = accessibleStatus(.failed, "连接失败")
        try await settle(host)
        #expect(card(window) == nil)
        #expect(host.fittingSize.height == 18)
        try click(host, in: window)
        try await settle(host)
        #expect(card(window) != nil)
        host.rootView = accessibleStatus(.running, nil, ready: false)
        try await settle(host)
        #expect(card(window) == nil)
        #expect(host.fittingSize.width > statusWidth)
        let readiness = controls(host).filter { $0.role == .button }
        #expect(readiness.count == 1)
        #expect(readiness.first?.identifier == "conversation-readiness")
    }

    @Test func handlerCardClosesWhenOnlyStatusRemainsAndDirectActionsBypassIt() async throws {
        var opened: [MessageHandler] = []
        func row(_ handlers: [MessageHandler]) -> some View {
            MessageHandlerControl(handlers: handlers) { opened.append($0) }
                .environment(\.accessibilityEnabled, true)
        }
        let shadow = try handler(session: "\t", reason: "影子会话 · 协调中")
        let reason = (1...14).map { "工作区 \($0) 正忙" }.joined(separator: "\n")
        let detail = try handler(reason: reason)
        let child = try handler("子任务", session: "child", reason: reason)
        let decision = try handler("冲突处理", session: "decision", reason: "请选择合并结果", decision: true)
        let host = NSHostingView(rootView: row([]))
        let window = mount(host)
        defer { window.contentView = nil; window.close() }
        try await settle(host)
        #expect(controls(host).isEmpty)

        func press(_ handlers: [MessageHandler]) async throws {
            host.rootView = row(handlers)
            try await settle(host)
            #expect(controls(host).first?.role == .button, "Handler elements: \(String(describing: host.accessibilityChildren()))")
            try click(host, in: window)
            try await settle(host)
        }
        try await press([detail])
        _ = try await handlerDocument(in: window)
        host.rootView = row([shadow])
        try await settle(host)
        #expect(card(window) == nil)
        let label = controls(host).first
        #expect(label?.role == .staticText)
        #expect(label?.text.contains("影子会话") == true)
        #expect(label?.text.contains("协调中") == true)
        #expect(label?.help?.isEmpty != false)
        #expect(controls(host).allSatisfy { $0.role != .button })
        try click(host, in: window)
        try await settle(host)
        #expect(card(window) == nil)
        let height = host.fittingSize.height
        try await press([child])
        #expect(host.fittingSize.height == height)
        try await press([decision])
        #expect(card(window) == nil)
        #expect(opened == [child, decision])

        func clickFirstTitle() async throws {
            let document = try await handlerDocument(in: window)
            let panel = try #require(document.window)
            let y = document.isFlipped ? document.bounds.minY + 26 : document.bounds.maxY - 26
            try click(document, in: panel, point: NSPoint(x: 32, y: y))
            try await settle(host)
        }

        try await press([shadow, child, decision])
        try await clickFirstTitle()
        #expect(card(window) != nil)
        #expect(opened == [child, decision])
        host.rootView = row([shadow])
        try await settle(host)
        #expect(card(window) == nil)
        try await press([decision, shadow, child])
        try await clickFirstTitle()
        #expect(card(window) == nil)
        #expect(opened == [child, decision, decision])
    }
    #endif
}
