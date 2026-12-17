import AppKit
import CorptieClientCore
@testable import CorptieConversation
import SwiftUI
import XCTest
@testable import CorptieMac

@MainActor
final class ComposerConfigurationTests: XCTestCase {
    func testFastIsIndependentFromReasoningAndOnlyUsesAdvertisedTiers() {
        XCTAssertNil(ComposerServiceTier.fastID(nil))
        XCTAssertNil(ComposerServiceTier.fastID([.init(id: "ultrafast", name: "Ultra")]))
        XCTAssertEqual(ComposerServiceTier.fastID([.init(id: "priority", name: "Fast")]), "priority")
        XCTAssertFalse(ComposerServiceTier.isFast("default"))
        XCTAssertTrue(ComposerServiceTier.isFast("priority"))
    }
    func testCreationOptionsSurviveNavigationAndRetry() {
        let draft = UnifiedCreationDraft()
        draft.prepare(.init(projectID: "project"))
        draft.permission = .init(sandbox: "read-only", approval: "on-request")
        draft.serviceTier = "priority"
        draft.prompt = "Hello"
        let request = draft.requestID
        draft.prepare(.init())
        XCTAssertTrue(draft.taskMode)
        XCTAssertEqual(draft.permission.sandbox, "read-only")
        XCTAssertEqual(draft.serviceTier, "priority")
        draft.submissionStarted = true
        draft.selectProject(nil)
        XCTAssertEqual(draft.requestID, request)
        XCTAssertEqual(draft.projectID, "project")
        XCTAssertFalse(draft.configurationApplied)
    }

    func testReasoningSliderOnlyCommitsTheFinalStepAndSupportsKeyboardInput() {
        let steps = ReasoningSliderSteps(levels: ["low", "high", "max"], current: "high")
        var edit = ReasoningSliderEdit()
        XCTAssertEqual(edit.displayed(in: steps), 1)
        edit.begin(steps)
        for position in [0, 1, 2, 1, 2] {
            XCTAssertNil(edit.move(to: position, in: steps))
            XCTAssertEqual(edit.displayed(in: steps), position)
        }
        XCTAssertEqual(edit.end(steps), 2)
        XCTAssertNil(edit.end(steps))
        XCTAssertEqual(edit.move(to: 0, in: steps), 0)
        XCTAssertNil(edit.move(to: 1, in: steps))
        XCTAssertNil(edit.move(to: 3, in: steps))
        edit.begin(steps)
        XCTAssertNil(edit.move(to: 0, in: steps))
        XCTAssertNil(edit.move(to: 1, in: steps))
        XCTAssertNil(edit.end(steps))
    }

    func testReasoningFailureDuringAnotherDragKeepsTheThumbUnderThePointer() {
        let levels = ["low", "medium", "high"]
        let pending = ReasoningSliderSteps(levels: levels, current: "high")
        let restored = ReasoningSliderSteps(levels: levels, current: "medium")
        var edit = ReasoningSliderEdit()
        edit.begin(pending)
        XCTAssertNil(edit.move(to: 0, in: pending))
        XCTAssertEqual(edit.displayed(in: restored), 0)
        XCTAssertEqual(edit.end(restored), 0)

        edit.begin(pending)
        XCTAssertNil(edit.end(restored), "A click without movement must not retry the failed submission")
    }

    func testReasoningSliderSelectsTheModelsActualDefaultWithoutAnExtraStop() {
        let levels = ["low", "medium", "high", "max"]
        for (index, preset) in levels.enumerated() {
            let draft = ReasoningSliderSteps(levels: levels, current: nil, defaultLevel: preset)
            XCTAssertEqual(draft.values, levels)
            XCTAssertEqual(draft.selected, index)
        }
        let explicit = ReasoningSliderSteps(levels: levels, current: "max", defaultLevel: "medium")
        XCTAssertEqual(explicit.selected, 3)
        var edit = ReasoningSliderEdit()
        edit.begin(explicit)
        XCTAssertNil(edit.move(to: 1, in: explicit))
        XCTAssertEqual(edit.end(explicit), 1)
    }

    func testReasoningSliderHandlesChangedCatalogAndMissingSelections() {
        let draft = ReasoningSliderSteps(levels: ["low", "medium", "high"], current: nil, defaultLevel: "medium")
        var edit = ReasoningSliderEdit()
        edit.begin(draft)
        XCTAssertNil(edit.move(to: 2, in: draft))
        let single = ReasoningSliderSteps(levels: ["high"], current: nil, defaultLevel: "high")
        XCTAssertEqual(single.values, ["high"])
        XCTAssertEqual(edit.displayed(in: single), 0)
        XCTAssertNil(edit.end(single))
        let stale = ReasoningSliderSteps(levels: ["low", "high"], current: "other", defaultLevel: "high")
        XCTAssertEqual(stale.values, ["low", "high"])
        XCTAssertEqual(stale.selected, 1)
        XCTAssertEqual(edit.move(to: 0, in: stale), 0)
        XCTAssertEqual(ReasoningSliderSteps(levels: ["low", "medium"], current: "").selected, 1)
        XCTAssertEqual(ReasoningSliderSteps(levels: ["low", "high"], current: nil).selected, 0)
        XCTAssertTrue(ReasoningSliderSteps(levels: [], current: nil).values.isEmpty)
    }

    func testModelControlsFitWithoutResizingOnSelection() throws {
        for scheme in [ColorScheme.light, .dark] {
            for title in ["Reasoning", "推理强度"] {
                func size(_ tier: String, _ level: String) throws -> CGSize {
                    let mode = try XCTUnwrap(ComposerServiceTier(tiers: [.init(id: "priority", name: "Fast")],
                        current: tier, available: true))
                    let control = HStack(alignment: .bottom, spacing: 8) {
                        ConversationFastModeToggle(mode: mode, hint: "Fast") { _ in XCTFail("Unexpected tier change") }
                        ConversationReasoningSlider(title, levels: ["low", "xhigh", "max", "long provider-specific level"],
                            current: level, label: ComposerModelLabel.reasoningTitle) { _ in
                            XCTFail("Unexpected reasoning change")
                        }
                    }
                    .frame(width: 216).environment(\.colorScheme, scheme)
                    return NSHostingView(rootView: control).fittingSize
                }
                let normal = try size("default", "low")
                XCTAssertEqual(try size("priority", "xhigh"), normal)
                XCTAssertEqual(try size("priority", "long provider-specific level"), normal)
                XCTAssertGreaterThan(normal.height, 0)
                XCTAssertLessThan(normal.height, 55)
            }
        }
    }

    func testFastAndReasoningAccessibilityActionsAreIndependent() async throws {
        _ = NSApplication.shared
        let mode = try XCTUnwrap(ComposerServiceTier(tiers: [.init(id: "priority", name: "Fast")],
            current: "default", available: true))
        var requests: [String] = []
        let host = NSHostingView(rootView: HStack(alignment: .bottom, spacing: 8) {
            ConversationFastModeToggle(mode: mode, hint: "Fast") { requests.append($0) }
            ConversationReasoningSlider("Reasoning", levels: ["low", "medium", "high"], current: nil,
                defaultLevel: "medium", label: { $0 }) { requests.append($0) }
        }.frame(width: 216).environment(\.accessibilityEnabled, true))
        let window = NSWindow(contentRect: NSRect(x: -10000, y: -10000, width: 216, height: 64),
                              styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        window.orderBack(nil)
        defer { window.contentView = nil; window.close() }
        host.layoutSubtreeIfNeeded()
        try await Task.sleep(for: .milliseconds(60))
        let bolt = try XCTUnwrap(find("composer-fast-mode", in: host))
        XCTAssertTrue(bolt.accessibilityPerformPress?() == true)
        XCTAssertEqual(requests, ["priority"])
        let slider = try XCTUnwrap(find("composer-reasoning-slider", in: host))
        XCTAssertTrue(slider.accessibilityPerformIncrement?() == true)
        XCTAssertEqual(requests, ["priority", "high"])
        XCTAssertTrue(slider.accessibilityPerformDecrement?() == true)
        XCTAssertEqual(requests, ["priority", "high", "low"])

        try dragToHighestLevel(slider, in: window, host: host)
        try await Task.sleep(for: .milliseconds(60))
        XCTAssertEqual(requests, ["priority", "high", "low", "high"])
    }

    private func find(_ id: String, in node: NSObject) -> AnyObject? {
        if node.responds(to: #selector(NSAccessibilityProtocol.accessibilityIdentifier)),
           node.value(forKey: "accessibilityIdentifier") as? String == id { return node }
        guard node.responds(to: #selector(NSAccessibilityProtocol.accessibilityChildren)) else { return nil }
        for child in node.value(forKey: "accessibilityChildren") as? [NSObject] ?? [] {
            if let match = find(id, in: child) { return match }
        }
        return nil
    }

    // Exercise the real slider's tracking loop without moving the system pointer.
    private func dragToHighestLevel(_ slider: AnyObject, in window: NSWindow, host: NSView) throws {
        let frame = window.convertFromScreen(try XCTUnwrap(slider.accessibilityFrame?()))
        XCTAssertGreaterThan(frame.width, 50)
        func event(_ type: NSEvent.EventType, x: CGFloat) throws -> NSEvent {
            try XCTUnwrap(NSEvent.mouseEvent(with: type, location: .init(x: x, y: frame.midY),
                modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                context: nil, eventNumber: 1, clickCount: 1, pressure: type == .leftMouseUp ? 0 : 1))
        }
        let down = try event(.leftMouseDown, x: frame.midX)
        XCTAssertTrue(host.bounds.contains(host.convert(down.locationInWindow, from: nil)), "\(frame)")
        NSApp.postEvent(try event(.leftMouseUp, x: frame.maxX - 6), atStart: true)
        for step in (1...8).reversed() {
            let x = frame.midX + (frame.width / 2 - 6) * CGFloat(step) / 8
            NSApp.postEvent(try event(.leftMouseDragged, x: x), atStart: true)
        }
        let start = ProcessInfo.processInfo.systemUptime
        window.sendEvent(down)
        // SwiftUI may return from mouseDown before processing the drag. XCTest
        // has no application event loop to deliver the remaining window events.
        while let next = window.nextEvent(matching: [.leftMouseDragged, .leftMouseUp],
                                           until: .distantPast, inMode: .default, dequeue: true) {
            window.sendEvent(next)
            if next.type == .leftMouseUp { break }
        }
        window.displayIfNeeded()
        let dispatchMS = (ProcessInfo.processInfo.systemUptime - start) * 1000
        print("Reasoning slider drag dispatch and displayIfNeeded ms=\(dispatchMS)")
    }

    @MainActor private final class DelayedComposer {
        private(set) var writes: [String] = []
        private var response: CheckedContinuation<Bool, Never>?

        func finish(success: Bool) {
            response?.resume(returning: success)
            response = nil
        }

        func reply(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
            let url = try XCTUnwrap(request.url)
            XCTAssertTrue(url.path.hasSuffix("/sessions/logical:slider/composer"))
            XCTAssertEqual(request.httpMethod, "POST")
            let fields = try JSONDecoder().decode([String: String].self, from: XCTUnwrap(request.httpBody))
            let level = try XCTUnwrap(fields["reasoningLevel"])
            XCTAssertNil(response, "Do not send overlapping writes")
            writes.append(level)
            let accepted = await withCheckedContinuation { response = $0 }
            guard accepted else { throw ClientConnectionError.invalidResponse }
            let body = """
            {"schemaVersion":1,"sessionId":"session:slider","providerId":"engine","currentModel":"m",
             "currentReasoningLevel":"\(level)","models":[],"switchModel":{"available":true},"switchReasoning":{"available":true}}
            """
            return (Data(body.utf8), try XCTUnwrap(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)))
        }
    }

    func testPickerKeepsReleasedLevelEnabledUntilConfirmedAndRestoresLastSuccessOnFailure() async throws {
        _ = NSApplication.shared
        let server = DelayedComposer()
        let url = try XCTUnwrap(URL(string: "http://127.0.0.1"))
        let base = BackendTransport(endpoint: try BackendEndpoint(url),
            data: { try await server.reply($0) }, bytes: { _ in throw ClientConnectionError.invalidResponse })
        let device = ClientSharedHost(hostId: UUID(), name: "Test", scope: "workspace", principalId: UUID())
        let route = try base.workspaceTransport(to: device)
        let project = RemoteProjectTarget(host: .shared(device), transport: route, id: "p", name: "Test")
        let store = AppStateStore()
        let client = BackendClient(appState: store)
        _ = try store.deviceProjects.insert(project, created: true)
        var session = TaskSession.workspace(try XCTUnwrap(route.workspaceScope), owner: "logical:slider",
            task: "task:slider", project: "p", title: "Slider", role: nil, updated: "now", status: "complete")
        let capabilities = """
        {"schemaVersion":1,"sessionId":"session:slider","providerId":"engine","currentModel":"m","currentReasoningLevel":"medium",
         "readMessages":true,"send":{"available":true},"stop":{"available":false},"switchReasoning":{"available":true}}
        """
        session.applyWorkspaceCapabilities(try JSONDecoder().decode(ClientSessionCapabilities.self, from: Data(capabilities.utf8)))
        store.deviceProjects.accept(session)
        client.sessionSelectionController.select(session.id)
        let catalog = ProviderCatalogStore(baseURL: url, publishError: { XCTFail($0 ?? "Unexpected catalog failure") })
        catalog.bind(project, session: session)
        let model = CodexModel(id: "m", name: "Model", description: nil, defaultReasoningLevel: "medium",
                               reasoningLevels: ["low", "medium", "high"], serviceTiers: nil)
        catalog.acceptModels(.init(currentModel: "m", currentReasoningLevel: "medium", catalog: [model]), for: "engine")
        // Deliberately keep the original page snapshot through both responses.
        let host = NSHostingView(rootView: ComposerProviderModelPicker(context: .session(session), activeModels: [model],
            activeModelID: "m", catalog: catalog, backend: client, canAct: { true }).environment(\.accessibilityEnabled, true))
        let window = NSWindow(contentRect: NSRect(x: -10000, y: -10000, width: 363, height: 285),
                              styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        window.orderBack(nil)
        defer { server.finish(success: false); window.contentView = nil; window.close() }
        host.layoutSubtreeIfNeeded()
        try await Task.sleep(for: .milliseconds(60))
        func slider() throws -> AnyObject { try XCTUnwrap(find("composer-reasoning-slider", in: host)) }
        func settle(until ready: () -> Bool) async throws {
            let deadline = ContinuousClock.now + .seconds(2)
            while !ready(), ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(10)) }
            XCTAssertTrue(ready())
            host.displayIfNeeded()
        }
        try dragToHighestLevel(slider(), in: window, host: host)
        try await settle { server.writes == ["high"] }
        XCTAssertEqual(client.selectedSession?.external?.currentReasoningLevel, "medium")
        XCTAssertEqual(client.composerReasoningLevel(session, modelID: "m"), "high")
        XCTAssertEqual(try slider().isAccessibilityEnabled?(), true)
        // A decrement from the released position goes back to Medium, even
        // though the host still reports Medium as the confirmed value.
        XCTAssertTrue(try slider().accessibilityPerformDecrement?() == true)
        XCTAssertEqual(client.composerReasoningLevel(session, modelID: "m"), "medium")
        XCTAssertEqual(server.writes, ["high"])
        server.finish(success: true)
        try await settle { server.writes == ["high", "medium"] }
        XCTAssertEqual(client.selectedSession?.external?.currentReasoningLevel, "high")
        XCTAssertEqual(client.composerReasoningLevel(session, modelID: "m"), "medium")
        XCTAssertEqual(try slider().isAccessibilityEnabled?(), true)
        server.finish(success: false)
        try await settle { client.composerReasoningChanges.isEmpty }
        XCTAssertEqual(client.composerReasoningLevel(session, modelID: "m"), "high")
        XCTAssertEqual(try slider().isAccessibilityEnabled?(), true)
        XCTAssertEqual(server.writes, ["high", "medium"])
    }

    func testTransitionReleasesSnapshotAndRevealsDestination() async throws {
        let root = NSView(frame: .init(x: 0, y: 0, width: 800, height: 600))
        let source = NSView(frame: .init(x: 100, y: 300, width: 600, height: 160))
        let destination = NSView(frame: .init(x: 50, y: 10, width: 700, height: 80))
        root.addSubview(source); root.addSubview(destination)
        let window = NSWindow(contentRect: root.bounds, styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false; window.contentView = root
        defer { window.contentView = nil; window.close() }
        let transition = ComposerCreationTransition()
        transition.source = source
        transition.begin(sessionID: "s")
        if !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
            XCTAssertEqual(transition.concealedSessionID, "s")
            XCTAssertEqual(root.subviews.count, 3)
            transition.destinationReady(destination, sessionID: "s")
            try await Task.sleep(for: .milliseconds(350))
        }
        XCTAssertNil(transition.concealedSessionID)
        XCTAssertEqual(root.subviews.count, 2)
        transition.begin(sessionID: "next")
        transition.cancel(sessionID: "next")
        XCTAssertNil(transition.concealedSessionID)
        XCTAssertEqual(root.subviews.count, 2)
    }
}
