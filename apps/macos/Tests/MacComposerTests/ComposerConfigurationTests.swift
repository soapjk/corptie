import AppKit
import CorptieClientCore
@testable import CorptieConversation
import SwiftUI
import XCTest
@testable import CorptieMac

@MainActor
final class ComposerConfigurationTests: XCTestCase {
    func testWheelStartsAtDraftDefaultPreservingModelFastModeAndPermissions() throws {
        let catalog = ClientProviderModels(currentModel: "m", currentReasoningLevel: "medium", catalog: [
            .init(id: "m", name: "Model", description: nil, defaultReasoningLevel: "low",
                  reasoningLevels: ["low", "medium", "high", "max"], serviceTiers: nil)
        ])
        var draft = SessionModelSelection(providerId: "engine", serviceTier: "priority")
        var writes = 0
        func control(locked: Bool = false, supports: Bool = true, busy: Bool = false)
            -> ConversationCreationComposer<EmptyView, EmptyView> {
            let provider = ClientCatalogProvider(workspaceProvider: "engine", name: "Engine", available: true,
                                                 models: true, reasoning: supports)
            return ConversationCreationComposer(destinationID: 0, locked: locked, providers: [provider],
                selection: draft, catalog: catalog, permission: nil, selectPermission: { _ in },
                load: { _, _ in XCTFail("Unexpected catalog request"); throw CancellationError() },
                select: { choice, _ in draft = choice; writes += 1 }, attachments: .init(chooseFiles: {}),
                canSend: true, busy: busy, submit: {}) { EmptyView() } usage: { EmptyView() }
        }
        XCTAssertEqual(control().reasoningControl.level, "medium")
        XCTAssertEqual(control().reasoningControl.labels, ["L", "M", "H", "MAX"])
        for direction in [1, 1, 1, -1] {
            let step = try XCTUnwrap(control().reasoningControl.step)
            step(direction)
        }
        XCTAssertEqual(writes, 3)
        XCTAssertEqual(draft, .init(providerId: "engine", reasoningLevel: "high", serviceTier: "priority"))
        XCTAssertNil(control(locked: true).reasoningControl.step)
        XCTAssertNil(control(supports: false).reasoningControl.step)
        XCTAssertNil(control(busy: true).reasoningControl.step)
        XCTAssertNil(ReasoningSliderSteps(levels: ["high"], current: nil).stepped(by: -1))
        XCTAssertNil(ReasoningSliderSteps(levels: [], current: nil).stepped(by: 1))
    }

    func testWheelIgnoresHorizontalAndModifiedEventsAndAccumulatesPreciseDeltas() throws {
        _ = NSApplication.shared
        let view = ReasoningWheelView()
        var moves: [Int] = []
        view.step = { moves.append($0) }
        func tick(_ y: Int32, x: Int32 = 0, flags: CGEventFlags = []) throws -> Bool {
            let event = try XCTUnwrap(CGEvent(scrollWheelEvent2Source: nil, units: .line,
                wheelCount: 2, wheel1: y, wheel2: x, wheel3: 0))
            event.flags = flags
            return view.handleWheel(try XCTUnwrap(NSEvent(cgEvent: event)))
        }
        XCTAssertTrue(try tick(1))
        XCTAssertTrue(try tick(-3))
        XCTAssertFalse(try tick(0, x: 1))
        XCTAssertFalse(try tick(1, flags: .maskCommand))
        XCTAssertEqual(moves, [-1, 1])
        var delta = ReasoningWheelDelta()
        XCTAssertNil(delta.step(y: 15, precise: true, time: 0))
        XCTAssertNil(delta.step(y: -12, precise: true, time: 0.05))
        XCTAssertEqual(delta.step(y: -12, precise: true, time: 0.06), 1)
        XCTAssertNil(delta.step(y: 18, precise: true, time: 0.07))
        XCTAssertNil(delta.step(y: 10, precise: true, time: 1))
        XCTAssertEqual(delta.step(y: 14, precise: true, time: 1.05), -1)
    }

    func testReasoningStripReservesOnlyTwoCharactersAndExpandsForCurrentLabel() {
        let labels = ["低", "中", "高", "极高", "Extra High"]
        func indicator(_ i: Int) -> some View {
            ComposerReasoningIndicator(value: labels[i], labels: labels, height: 18, fontSize: 13.5)
                .font(.system(size: 13.5, weight: .medium, design: .rounded))
        }
        let host = NSHostingView(rootView: indicator(0))
        let size = host.fittingSize
        XCTAssertEqual(size.height, 18, accuracy: 1)
        XCTAssertEqual(size.width, 27, accuracy: 1)
        host.rootView = indicator(4)
        let expanded = host.fittingSize
        XCTAssertGreaterThan(expanded.width, size.width + 15)
        XCTAssertEqual(expanded.height, size.height)
        XCTAssertNil(ReasoningMotion.animation(reduceMotion: true))
        XCTAssertNotNil(ReasoningMotion.animation(reduceMotion: false))
        let start = ProcessInfo.processInfo.systemUptime
        for i in 0..<120 {
            let index = [1, 2, 3, 4, 2, 0][i % 6]
            host.rootView = indicator(index)
            XCTAssertEqual(host.fittingSize, index == 4 ? expanded : size)
        }
        let elapsed = ProcessInfo.processInfo.systemUptime - start
        print("REASONING_STRIP mean_layout_ms=\(elapsed * 1000 / 120)")
        XCTAssertLessThan(elapsed, 2)
    }

    private struct ToolbarAnchor: NSViewRepresentable {
        let view: NSView
        func makeNSView(context: Context) -> NSView { view }
        func updateNSView(_ nsView: NSView, context: Context) {}
        func sizeThatFits(_ proposal: ProposedViewSize, nsView: NSView, context: Context) -> CGSize? {
            guard let width = proposal.width, width.isFinite,
                  let height = proposal.height, height.isFinite else { return nil }
            return CGSize(width: width, height: height)
        }
    }

    func testModelAndReasoningKeepTheSplitViewEditorAndToolbarAnchored() async throws {
        _ = NSApplication.shared
        let transcript = NSView(), editor = NSView(), trigger = NSView()
        let mode = NSView(), permission = NSView(), voice = NSView(), send = NSView()
        let usage = try JSONDecoder().decode(SessionUsageResponse.self, from: Data(
            #"{"account":{"available":true,"provider":"fixture","rateLimits":{"primary":{"usedPercent":18}}},"context":{"usedTokens":368,"contextWindow":1000}}"#.utf8))
        func detail(_ name: String, level: String, busy: Bool = false, fast: Bool = false) -> some View {
            VStack(spacing: 0) {
                Color.clear.background(ToolbarAnchor(view: transcript))
                SessionComposerLayout {
                    Color.clear.frame(height: 44).background(ToolbarAnchor(view: editor))
                } toolbar: {
                    SessionComposerToolbar {
                        ToolbarAnchor(view: mode).frame(width: 24, height: 24)
                        ToolbarAnchor(view: permission).frame(width: 24, height: 24)
                        ConversationModelButton(logo: nil, model: name, reasoning: level,
                            serviceTier: fast ? "fast" : nil, busy: busy, maxWidth: ComposerModelWidthPolicy.toolbarWidth,
                            reasoningLabels: ["高", "极高", "max", "Extra High"]) { EmptyView() }
                            .background(ToolbarAnchor(view: trigger))
                    } usage: {
                        ChatUsageBar(sessionID: "fixture", usage: busy || level.isEmpty ? nil : usage,
                                     loadState: busy ? .loading : .ready, inline: true)
                    } voice: {
                        ToolbarAnchor(view: voice).frame(width: 24, height: 24)
                    } action: {
                        ToolbarAnchor(view: send).frame(width: 28, height: 28)
                    }
                }
            }
        }
        let suite = "ComposerConfigurationTests.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let initial = detail("6.3 Astra", level: "max")
        let controller = ConsoleSplitController(mode: .projectOutline, sidebar: Color.clear,
            detail: initial, defaults: defaults)
        let window = NSWindow(contentRect: .init(x: -10000, y: -10000, width: 1100, height: 620),
                              styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentViewController = controller
        window.setContentSize(NSSize(width: 1100, height: 620))
        window.orderBack(nil)
        defer { window.contentViewController = nil; window.close() }
        let sidebar = try XCTUnwrap(controller.splitViewItems.first?.viewController.view)
        func frames() throws -> [NSRect] {
            controller.view.layoutSubtreeIfNeeded()
            window.displayIfNeeded()
            return try [sidebar, transcript, editor, mode, permission, trigger, voice, send].enumerated().map { index, view in
                let owner = try XCTUnwrap(view.window)
                XCTAssertTrue(owner === window)
                XCTAssertFalse(view.bounds.isEmpty, "Empty region \(index) in \(window.frame): \(view.frame)")
                return view.convert(view.bounds, to: nil)
            }
        }
        try await Task.sleep(for: .milliseconds(60))
        let expected = try frames()
        XCTAssertEqual(trigger.bounds.width, ComposerModelWidthPolicy.toolbarWidth, accuracy: 0.5)
        // Keep animations enabled and sample both during and after the label transition.
        let long = String(repeating: "Long model ", count: 8)
        for next in [detail("6.3 Astra", level: "高"), detail("6.3 Astra", level: "Extra High"),
                     detail("6.3 Astra", level: "max", busy: true), detail(long, level: "极高", fast: true),
                     detail(long, level: "Extra High"), detail("A", level: ""), initial] {
            controller.update(mode: .projectOutline, isActive: true, sidebar: Color.clear, detail: next)
            XCTAssertEqual(try frames(), expected)
            try await Task.sleep(for: .milliseconds(60))
            XCTAssertEqual(try frames(), expected)
            try await Task.sleep(for: .milliseconds(130))
            XCTAssertEqual(try frames(), expected)
        }
    }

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
        XCTAssertNil(draft.submission)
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

    func testModelControlsUseVioletOnlyWhenAvailable() async throws {
        _ = NSApplication.shared
        for scheme in [ColorScheme.light, .dark] {
            let fast = try XCTUnwrap(ComposerServiceTier(tiers: [.init(id: "fast", name: "Fast")],
                                                        current: "fast", available: true))
            let standard = try XCTUnwrap(ComposerServiceTier(tiers: [.init(id: "fast", name: "Fast")],
                                                            current: "default", available: true))
            let options = HStack(alignment: .bottom, spacing: 8) {
                ConversationFastModeToggle(mode: standard, hint: "Fast") { _ in }
                ConversationFastModeToggle(mode: fast, hint: "Fast") { _ in }
                ConversationReasoningSlider("Reasoning", levels: ["low", "medium", "high"],
                                            current: "medium", label: { $0 }) { _ in }
            }.frame(width: 260, height: 56)
            let controls = VStack(spacing: 0) {
                options
                options.disabled(true)
                HStack(spacing: 0) {
                    ConversationModelButton(logo: nil, model: "Model", reasoning: "H", serviceTier: "fast",
                                            maxWidth: 130) { EmptyView() }.frame(width: 130)
                    ComposerModelMenuLabel(modelLabel: "Model", reasoningShortLabel: "H", isBusy: false,
                                           maxWidth: 130, showsSurface: false, isFast: true).frame(width: 130)
                }.frame(height: 56)
            }
            let host = NSHostingView(rootView: controls.background(scheme == .light ? Color.white : Color.black)
                .environment(\.colorScheme, scheme).environment(\.appearsActive, true))
            let window = NSWindow(contentRect: NSRect(x: -10000, y: -10000, width: 260, height: 168),
                                  styleMask: .borderless, backing: .buffered, defer: false)
            window.isReleasedWhenClosed = false
            window.contentView = host
            defer { window.contentView = nil; window.close() }
            window.orderBack(nil)
            try await Task.sleep(for: .milliseconds(60))
            host.layoutSubtreeIfNeeded()
            let capture = try XCTUnwrap(host.bitmapImageRepForCachingDisplay(in: host.bounds))
            host.cacheDisplay(in: host.bounds, to: capture)
            let bitmap = try XCTUnwrap(capture.converting(to: .sRGB, renderingIntent: .default))
            if let path = ProcessInfo.processInfo.environment["CORPTIE_CONTROL_PREVIEW_DIR"] {
                let bytes = try XCTUnwrap(bitmap.representation(using: .png, properties: [:]))
                try bytes.write(to: URL(fileURLWithPath: path).appendingPathComponent("model-\(scheme).png"))
            }
            func hasViolet(_ row: Int, _ columns: Range<Int>) -> Bool {
                let scale = bitmap.pixelsWide / 260
                for y in (row * 56 * scale)..<((row + 1) * 56 * scale) {
                    for x in (columns.lowerBound * scale)..<(columns.upperBound * scale) {
                        guard let pixel = bitmap.colorAt(x: x, y: y) else { continue }
                        if pixel.blueComponent > pixel.redComponent + 0.15,
                           pixel.redComponent > pixel.greenComponent + 0.04 { return true }
                    }
                }
                return false
            }
            XCTAssertTrue(hasViolet(0, 0..<26), "Fast off")
            XCTAssertTrue(hasViolet(0, 34..<60), "Fast on")
            XCTAssertTrue(hasViolet(0, 75..<145), "Filled track")
            XCTAssertFalse(hasViolet(0, 200..<260), "Unfilled track")
            XCTAssertFalse(hasViolet(1, 0..<260), "Disabled controls")
            XCTAssertTrue(hasViolet(2, 0..<130), "Regular model button")
            XCTAssertTrue(hasViolet(2, 130..<260), "Compact model label")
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

    func testApprovalPressUsesExactOptionAndHandlesRetryAndExpiry() async throws {
        _ = NSApplication.shared
        let options = ["once", "always", "deny"].map {
            ClientApprovalOption(id: $0, label: $0 == "deny" ? "No" : "Yes", role: nil, selected: false)
        }
        var requests: [String] = []
        let host = NSHostingView(rootView: ConversationInlineApproval(
            title: "Permission", text: "Read file", status: "pending", options: options
        ) { option in
            requests.append(option)
            if requests.count == 1 { throw URLError(.notConnectedToInternet) }
            throw ClientServiceFailure(statusCode: 409, code: "APPROVAL_NOT_PENDING")
        }.frame(width: 300).environment(\.accessibilityEnabled, true))
        let window = NSWindow(contentRect: NSRect(x: -10000, y: -10000, width: 300, height: 400),
                              styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        window.orderBack(nil)
        defer { window.contentView = nil; window.close() }
        host.layoutSubtreeIfNeeded()
        try await Task.sleep(for: .milliseconds(60))
        let first = try XCTUnwrap(find("approval-option-always", in: host))
        XCTAssertTrue(first.accessibilityPerformPress?() == true)
        try await Task.sleep(for: .milliseconds(60))
        XCTAssertEqual(requests, ["always"])
        let retry = try XCTUnwrap(find("approval-option-once", in: host))
        XCTAssertTrue(retry.accessibilityPerformPress?() == true)
        try await Task.sleep(for: .milliseconds(60))
        XCTAssertEqual(requests, ["always", "once"])
        XCTAssertNil(find("approval-option-deny", in: host))
        XCTAssertNil(find("approval-option-once", in: host))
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
            let fields = try XCTUnwrap(JSONSerialization.jsonObject(with: XCTUnwrap(request.httpBody)) as? [String: Any])
            XCTAssertEqual(fields["expectedRoutingVersion"] as? Int, 2)
            let level = try XCTUnwrap(fields["reasoningLevel"] as? String)
            XCTAssertNil(response, "Do not send overlapping writes")
            writes.append(level)
            let accepted = await withCheckedContinuation { response = $0 }
            guard accepted else { throw ClientConnectionError.invalidResponse }
            let body = """
            {"schemaVersion":1,"sessionId":"session:slider","providerId":"engine","currentModel":"m","routingVersion":2,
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
        _ = try store.deviceProjects.insert(project)
        var session = TaskSession.workspace(try XCTUnwrap(route.workspaceScope), owner: "logical:slider",
            project: "p", title: "Slider", role: nil, updated: "now", status: "running")
        let capabilities = """
        {"schemaVersion":1,"sessionId":"session:slider","providerId":"engine","currentModel":"m","currentReasoningLevel":"medium",
         "routingVersion":2,"workspace":{"providers":[{"id":"engine","name":"Engine","available":true,
          "capabilities":["configuration.reasoning.switch","configuration.model.list","configuration.serviceTier.switch"]}],
          "switchProvider":{"available":false}},
         "readMessages":true,"send":{"available":true},"stop":{"available":true},"switchReasoning":{"available":true},
         "switchServiceTier":{"available":true},"currentServiceTier":"default"}
        """
        session.applyWorkspaceCapabilities(try JSONDecoder().decode(ClientSessionCapabilities.self, from: Data(capabilities.utf8)))
        store.deviceProjects.accept(session)
        client.sessionSelectionController.select(session.id)
        let catalog = ProviderCatalogStore(baseURL: url, publishError: { XCTFail($0 ?? "Unexpected catalog failure") })
        catalog.bind(project, session: session)
        let model = CodexModel(id: "m", name: "Model", description: nil, defaultReasoningLevel: "medium",
                               reasoningLevels: ["low", "medium", "high"], serviceTiers: [.init(id: "priority", name: "Fast")])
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
        let fast = try XCTUnwrap(find("composer-fast-mode", in: host))
        XCTAssertEqual(fast.isAccessibilityEnabled?(), true, "A running turn accepts Fast for the next turn")
        func settle(line: UInt = #line, until ready: () -> Bool) async throws {
            let start = ContinuousClock.now
            let deadline = start + .seconds(2)
            while !ready(), ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(10)) }
            print("Composer response at line \(line) took \(start.duration(to: .now)), writes \(server.writes)")
            XCTAssertTrue(ready(), "Observed requests \(server.writes)", line: line)
            if host.window != nil { host.displayIfNeeded() }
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

        // With the card closed the button uses the same queue and the latest confirmed level.
        window.contentView = nil
        client.markBackendConnectedFromSessionStream()
        client.modelCatalog.acceptModels(.init(currentModel: "m", currentReasoningLevel: "medium", catalog: [model]),
                                         for: "engine")
        let button = SessionModelMenuSurface(models: [model], defaultModelID: "m", defaultReasoningLevel: "medium",
            loadingModels: false, switchingModel: false, switchingReasoning: false, backendClient: client,
            maxWidth: 190, session: session)
        button.wheel(-1)
        XCTAssertEqual(client.composerReasoningLevel(session, modelID: "m"), "medium")
        button.wheel(-1)
        XCTAssertEqual(client.composerReasoningLevel(session, modelID: "m"), "low")
        try await settle { server.writes.last == "low" }
        server.finish(success: true)
        try await settle { client.composerReasoningChanges.isEmpty }
        XCTAssertEqual(client.composerReasoningLevel(session, modelID: "m"), "low")
        XCTAssertEqual(server.writes, ["high", "medium", "low"])
    }

    func testPendingModelHighlightDoesNotMoveConfirmedCheckmark() {
        let old = ConversationModelRow("A", selected: true, highlighted: false) {}
        let pending = ConversationModelRow("B", selected: false, highlighted: true) {}
        XCTAssertTrue(old.selected && !old.highlighted)
        XCTAssertTrue(pending.highlighted && !pending.selected)
        func rowSize(selected: Bool, highlighted: Bool) -> CGSize {
            NSHostingView(rootView: ConversationModelRow("A long model name with a two-line label",
                selected: selected, highlighted: highlighted) {}.frame(width: 156)).fittingSize
        }
        let idle = rowSize(selected: false, highlighted: false)
        XCTAssertEqual(idle, rowSize(selected: false, highlighted: true))
        XCTAssertEqual(idle, rowSize(selected: true, highlighted: true))
        XCTAssertEqual(idle, rowSize(selected: true, highlighted: false))
    }

    func testCardOpensAtFullSizeFromTheActualButtonSide() throws {
        let screen = CGRect(x: 0, y: 0, width: 800, height: 600)
        let size = CGSize(width: 260, height: 120)
        for y: CGFloat in [10, 550] {
            let anchor = CGRect(x: 746, y: y, width: 40, height: 28)
            // Ask for the side that doesn't fit, with horizontal clamping too.
            let frame = CardPlacement.frame(size: size, anchor: anchor, area: screen, above: y > 300)
            let offset = CardMotion.offset(frame: frame, anchor: anchor)
            XCTAssertEqual(offset, y < 300 ? -3 : 3)
            XCTAssertEqual(frame.size, size)
            XCTAssertEqual(frame.maxX, screen.maxX - 6)
            let start = frame.offsetBy(dx: 0, dy: offset)
            XCTAssertEqual(y < 300 ? start.minY - anchor.maxY : anchor.minY - start.maxY, 2)
            XCTAssertEqual(y < 300 ? frame.minY - anchor.maxY : anchor.minY - frame.maxY, 5)

            let opening = CardMotion.animation(opening: true, suggestion: false, offset: offset)
            let steps = try XCTUnwrap(opening.animations as? [CABasicAnimation])
            XCTAssertEqual(steps.map { $0.keyPath }, ["position.y", "opacity"])
            XCTAssertTrue(steps[0].isAdditive)
            XCTAssertEqual((steps[0].fromValue as? NSNumber)?.doubleValue, Double(offset))
            XCTAssertEqual((steps[0].toValue as? NSNumber)?.doubleValue, 0)
            XCTAssertEqual(opening.duration, 0.15, accuracy: 0.001)
            XCTAssertEqual(steps[1].duration, 0.11, accuracy: 0.001)
            XCTAssertEqual(steps[1].beginTime, 0)
        }
    }

    func testCardReversalUsesDisplayedPositionAndSuggestionsOnlyFade() throws {
        let suggestion = CardMotion.animation(opening: true, suggestion: true, offset: 3)
        XCTAssertEqual(suggestion.duration, 0.08, accuracy: 0.001)
        XCTAssertEqual(suggestion.animations?.count, 1)
        XCTAssertEqual((suggestion.animations?.first as? CABasicAnimation)?.keyPath, "opacity")
        let reverse = CardMotion.animation(opening: false, suggestion: false, offset: -3, from: (-1.5, 0.8))
        XCTAssertEqual(reverse.duration, 0.072, accuracy: 0.001)
        let slide = try XCTUnwrap(reverse.animations?.first as? CABasicAnimation)
        XCTAssertEqual(slide.duration, 0.045, accuracy: 0.001)
        XCTAssertEqual((slide.fromValue as? NSNumber)?.doubleValue, -1.5)
        XCTAssertEqual((slide.toValue as? NSNumber)?.doubleValue, -3)
        let reopen = CardMotion.animation(opening: true, suggestion: false, offset: 3, from: (1.5, 0.5))
        XCTAssertEqual(reopen.duration, 0.075, accuracy: 0.001)
        XCTAssertEqual(CardMotion.animation(opening: false, suggestion: false, offset: -3).duration, 0.09)
        XCTAssertEqual(CardMotion.offset(frame: .zero, anchor: .zero), 0)
    }

    func testCardReversesWithoutReplayingOnRefreshOrClosingNewPanel() async throws {
        _ = NSApplication.shared
        let owner = NSWindow(contentRect: CGRect(x: 100, y: 320, width: 420, height: 180),
                             styleMask: [.titled], backing: .buffered, defer: false)
        owner.isReleasedWhenClosed = false
        let anchor = try XCTUnwrap(owner.contentView)
        owner.orderBack(nil)
        defer { owner.close() }
        let panel = ConversationCardPanel()
        var dismissed = 0
        let content = Text("Model").frame(width: 260, height: 120)
        panel.show(content, at: anchor) { dismissed += 1 }
        let original = try XCTUnwrap(panel.contentView)
        let card = try XCTUnwrap(original.subviews.first)
        XCTAssertFalse(original.isFlipped)
        XCTAssertEqual(card.frame.size, CGSize(width: 260, height: 120))
        let frame = panel.frame
        if !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
            XCTAssertEqual(frame.size, CGSize(width: 260, height: 123))
            let group = try XCTUnwrap(card.layer?.animation(forKey: CardMotion.key) as? CAAnimationGroup)
            let motion = try XCTUnwrap(group.animations?.first as? CABasicAnimation)
            let offset = CGFloat(try XCTUnwrap(motion.fromValue as? NSNumber).doubleValue)
            XCTAssertTrue(original.bounds.contains(card.frame.offsetBy(dx: 0, dy: offset)))
            XCTAssertTrue(original.bounds.contains(card.frame))
            XCTAssertEqual(card.layer?.transform.m11, 1)
            XCTAssertEqual(card.layer?.transform.m22, 1)
        }
        card.layer?.removeAnimation(forKey: CardMotion.key)
        panel.show(content, at: anchor) { dismissed += 1 }
        XCTAssertTrue(original === panel.contentView)
        XCTAssertEqual(panel.frame, frame)
        XCTAssertNil(card.layer?.animation(forKey: CardMotion.key))
        panel.close()
        XCTAssertNil(panel.parent)
        XCTAssertEqual(dismissed, 1)
        let reopened = ConversationCardPanel()
        reopened.show(content, at: anchor) { dismissed += 1 }
        XCTAssertNil(panel.contentView)
        XCTAssertEqual(reopened.frame, frame)
        try await Task.sleep(for: .milliseconds(265))
        XCTAssertTrue(reopened.parent === owner)
        XCTAssertEqual(dismissed, 1)
        reopened.reduceMotion = true
        reopened.show(content, at: anchor) { dismissed += 1 }
        XCTAssertEqual(reopened.frame.size, CGSize(width: 260, height: 120))
        XCTAssertNil(reopened.contentView?.subviews.first?.layer?.animation(forKey: CardMotion.key))
        reopened.close()
        XCTAssertNil(reopened.contentView)
        XCTAssertEqual(dismissed, 2)
    }

    func testTransitionReleasesSnapshotAndRevealsDestination() async throws {
        let root = NSView(frame: .init(x: 0, y: 0, width: 800, height: 600))
        let source = NSView(frame: .init(x: 100, y: 300, width: 600, height: 160))
        let destination = NSView(frame: .init(x: 50, y: 10, width: 700, height: 80))
        root.addSubview(source); root.addSubview(destination)
        let window = NSWindow(contentRect: root.bounds, styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false; window.contentView = root
        window.orderBack(nil)
        defer { window.contentView = nil; window.close() }
        let transition = ComposerCreationTransition()
        transition.source = source
        transition.canvas = root
        transition.begin(sessionID: "s")
        if !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
            XCTAssertEqual(transition.concealedSessionID, "s")
            XCTAssertEqual(root.subviews.count, 3)
            let shell = try XCTUnwrap(root.subviews.last as? NSImageView)
            XCTAssertNil(shell.image, "The editor contents must not be stretched or duplicated")
            transition.destinationReady(destination, sessionID: "unrelated")
            transition.cancel(sessionID: "unrelated")
            XCTAssertEqual(transition.concealedSessionID, "s")
            transition.destinationReady(destination, sessionID: "s")
            try await Task.sleep(for: .milliseconds(60))
            XCTAssertEqual(shell.frame, destination.frame)
            XCTAssertEqual(try XCTUnwrap(shell.layer?.animation(forKey: "position")?.duration), 0.48, accuracy: 0.001)
            XCTAssertNotNil(shell.layer?.animation(forKey: "bounds.size"))
            XCTAssertNil(shell.layer?.animation(forKey: "transform"))
            try await Task.sleep(for: .milliseconds(510))
            XCTAssertNil(transition.concealedSessionID)
            XCTAssertEqual(root.subviews.count, 2)

            transition.begin(sessionID: "quick")
            let quick = try XCTUnwrap(root.subviews.last as? NSImageView)
            transition.destinationReady(destination, sessionID: "quick")
            try await Task.sleep(for: .milliseconds(40))
            transition.complete(requestID: "stale", sessionID: "other")
            XCTAssertEqual(transition.concealedSessionID, "quick")
            transition.complete(requestID: "quick", sessionID: "real")
            transition.cancel(sessionID: "quick")
            XCTAssertTrue(transition.revealing)
            XCTAssertEqual(transition.concealedSessionID, "real")
            XCTAssertEqual(try XCTUnwrap(quick.layer?.animation(forKey: "position")?.duration), 0.09, accuracy: 0.001)
            try await Task.sleep(for: .milliseconds(170))
        }
        XCTAssertNil(transition.concealedSessionID)
        XCTAssertEqual(root.subviews.count, 2)
        transition.begin(sessionID: "next")
        transition.destinationReady(destination, sessionID: "next")
        transition.cancel(sessionID: "next")
        await Task.yield()
        XCTAssertNil(transition.concealedSessionID)
        XCTAssertEqual(root.subviews.count, 2)
        window.orderOut(nil)
        transition.begin(sessionID: "hidden")
        XCTAssertNil(transition.concealedSessionID)
        XCTAssertEqual(root.subviews.count, 2)
    }
}
