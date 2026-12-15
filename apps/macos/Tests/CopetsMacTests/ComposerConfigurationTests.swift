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
        let steps = ReasoningSliderSteps(levels: ["low", "high", "max"], current: "high", allowsDefault: false)
        var edit = ReasoningSliderEdit()
        XCTAssertEqual(edit.displayed(in: steps), 1)
        edit.begin(steps)
        for position in [0, 1, 2, 1, 2] {
            XCTAssertNil(edit.move(to: position, in: steps))
            XCTAssertEqual(edit.displayed(in: steps), position)
        }
        XCTAssertEqual(edit.end(steps), 2)
        XCTAssertNil(edit.end(steps))
        XCTAssertEqual(edit.displayed(in: steps), 1, "Show the confirmed value until the provider responds")
        XCTAssertEqual(edit.move(to: 0, in: steps), 0)
        XCTAssertNil(edit.move(to: 1, in: steps))
        XCTAssertNil(edit.move(to: 3, in: steps))
        edit.begin(steps)
        XCTAssertNil(edit.move(to: 0, in: steps))
        XCTAssertNil(edit.move(to: 1, in: steps))
        XCTAssertNil(edit.end(steps))
    }

    func testReasoningSliderHandlesDraftDefaultAndChangedCatalog() {
        let draft = ReasoningSliderSteps(levels: ["medium", "max"], current: "max", allowsDefault: true)
        XCTAssertEqual(draft.values, [nil, "medium", "max"])
        XCTAssertEqual(draft.selected, 2)
        var edit = ReasoningSliderEdit()
        edit.begin(draft)
        XCTAssertNil(edit.move(to: 0, in: draft))
        XCTAssertEqual(edit.end(draft), 0)
        let single = ReasoningSliderSteps(levels: ["high"], current: "high", allowsDefault: false)
        XCTAssertEqual(single.values, ["high"])
        edit.begin(draft)
        XCTAssertNil(edit.move(to: 1, in: draft))
        XCTAssertEqual(edit.displayed(in: single), 0)
        XCTAssertNil(edit.end(single))
        let stale = ReasoningSliderSteps(levels: ["high"], current: "other", allowsDefault: false)
        XCTAssertEqual(stale.values, ["other", "high"])
        XCTAssertNil(edit.move(to: 0, in: stale))
        XCTAssertEqual(edit.move(to: 1, in: stale), 1)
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
                            current: level, label: { ComposerModelLabel.reasoningTitle($0 ?? "") }) { _ in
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
            ConversationReasoningSlider("Reasoning", levels: ["low", "high"], current: "low",
                label: { $0 ?? "" }) { requests.append($0 ?? "default") }
        }.frame(width: 216).environment(\.accessibilityEnabled, true))
        let window = NSWindow(contentRect: NSRect(x: -10000, y: -10000, width: 216, height: 64),
                              styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        window.orderBack(nil)
        defer { window.contentView = nil; window.close() }
        host.layoutSubtreeIfNeeded()
        try await Task.sleep(for: .milliseconds(60))
        func find(_ id: String, in node: NSObject) -> AnyObject? {
            if node.responds(to: #selector(NSAccessibilityProtocol.accessibilityIdentifier)),
               node.value(forKey: "accessibilityIdentifier") as? String == id { return node }
            guard node.responds(to: #selector(NSAccessibilityProtocol.accessibilityChildren)) else { return nil }
            for child in node.value(forKey: "accessibilityChildren") as? [NSObject] ?? [] {
                if let match = find(id, in: child) { return match }
            }
            return nil
        }
        let bolt = try XCTUnwrap(find("composer-fast-mode", in: host))
        XCTAssertTrue(bolt.accessibilityPerformPress?() == true)
        XCTAssertEqual(requests, ["priority"])
        let slider = try XCTUnwrap(find("composer-reasoning-slider", in: host))
        XCTAssertTrue(slider.accessibilityPerformIncrement?() == true)
        XCTAssertEqual(requests, ["priority", "high"])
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
