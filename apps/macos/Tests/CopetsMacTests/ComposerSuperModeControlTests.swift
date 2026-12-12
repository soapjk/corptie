import AppKit
import QuartzCore
import SwiftUI
import XCTest
@testable import CorptieConversation
@testable import CorptieMac

@MainActor
final class ComposerSuperModeControlTests: XCTestCase {
    func testBothTargetsWaitForReceiptAndYieldToSessionUpdates() {
        for enabled in [false, true] {
            var change = ComposerSuperModeChange()
            XCTAssertEqual(change.showsEnabledStyle(enabled: enabled), enabled)
            XCTAssertFalse(change.begin(!enabled, available: false))
            XCTAssertTrue(change.begin(!enabled, available: true))
            XCTAssertFalse(change.begin(enabled, available: true))
            XCTAssertEqual(change.pending, !enabled)
            XCTAssertTrue(change.isWaiting)
            // Even a Session update preceding the response must leave the control grey.
            XCTAssertFalse(change.showsEnabledStyle(enabled: enabled))
            XCTAssertFalse(change.showsEnabledStyle(enabled: !enabled))
            change.finish(failure: nil)
            XCTAssertFalse(change.isWaiting)
            change.synchronize(with: enabled)
            XCTAssertEqual(change.showsEnabledStyle(enabled: enabled), !enabled)
            change.synchronize(with: !enabled)
            XCTAssertNil(change.receipt)
            XCTAssertEqual(change.showsEnabledStyle(enabled: enabled), enabled)

            XCTAssertTrue(change.begin(!enabled, available: true))
            change.finish(failure: "refused")
            XCTAssertFalse(change.isWaiting)
            XCTAssertEqual(change.failure, "refused")
            XCTAssertEqual(change.showsEnabledStyle(enabled: enabled), enabled)
            XCTAssertTrue(change.begin(!enabled, available: true))
            XCTAssertNil(change.failure)
            change.finish(failure: nil)
            // A quick second click can reverse a successful command before page refresh.
            XCTAssertTrue(change.begin(enabled, available: true))
            change.finish(failure: "offline")
            XCTAssertEqual(change.isOn(enabled: enabled), !enabled)
        }
    }

    @MainActor private final class Requests {
        var values: [Bool] = []
        var held: [String: CheckedContinuation<String?, Never>] = [:]
        var immediate = false

        func set(_ value: Bool, owner: String) async -> String? {
            values.append(value)
            if immediate { return nil }
            guard held[owner] == nil else { return "duplicate request" }
            return await withCheckedContinuation { held[owner] = $0 }
        }

        func finish(_ owner: String, failure: String? = nil) {
            held.removeValue(forKey: owner)?.resume(returning: failure)
        }
    }

    private final class Host<Content: View>: NSHostingView<Content> {
        var layouts = 0
        override func layout() {
            layouts += 1
            super.layout()
        }
    }

    private func content(_ requests: Requests, owner: String = "a", enabled: Bool = false,
                         compact: Bool = false, active: Bool = true) -> some View {
        ComposerSuperModeControl(ownerID: owner, enabled: enabled, compact: compact,
                                 available: active, isActive: active, setMode: requests.set)
            .id(owner)
            .fixedSize()
    }

    // A background XCTest process can have every window occluded. Control just
    // that input, retaining real window attachment, events and CA playback.
    private final class SweepWindow: NSWindow {
        var reportedOcclusion: NSWindow.OcclusionState = .visible {
            didSet { NotificationCenter.default.post(name: NSWindow.didChangeOcclusionStateNotification, object: self) }
        }
        override var occlusionState: NSWindow.OcclusionState { reportedOcclusion }
    }

    private func window(for host: NSView) -> SweepWindow {
        _ = NSApplication.shared
        let window = SweepWindow(contentRect: .init(x: 100, y: 100, width: 160, height: 36),
                                 styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.animationBehavior = .none
        window.contentView = host
        window.orderFrontRegardless()
        window.reportedOcclusion = .visible
        return window
    }

    private func settle(_ window: NSWindow) async throws {
        try await Task.sleep(for: .milliseconds(60))
        window.contentView?.layoutSubtreeIfNeeded()
        window.displayIfNeeded()
    }

    private func click(_ window: NSWindow, offset: CGFloat = 0) throws {
        let host = try XCTUnwrap(window.contentView)
        let point = host.convert(NSPoint(x: host.bounds.midX + offset, y: host.bounds.midY), to: nil)
        for (index, type) in [NSEvent.EventType.leftMouseDown, .leftMouseUp].enumerated() {
            let event = try XCTUnwrap(NSEvent.mouseEvent(with: type, location: point, modifierFlags: [],
                timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                context: nil, eventNumber: index, clickCount: 1, pressure: index == 0 ? 1 : 0))
            window.sendEvent(event)
        }
    }

    private func sweep(in view: NSView) -> ActivitySweepLayerView? {
        if let sweep = view as? ActivitySweepLayerView { return sweep }
        return view.subviews.lazy.compactMap { self.sweep(in: $0) }.first
    }

    func testWindowWaitsInBothDirectionsWithoutRelayoutOrExtraRequests() async throws {
        let requests = Requests()
        let host = Host(rootView: content(requests))
        let window = window(for: host)
        defer { requests.finish("a"); window.contentView = nil; window.close() }
        window.appearance = NSAppearance(named: .aqua)
        try await settle(window)
        let full = host.fittingSize
        XCTAssertNil(sweep(in: host))
        try click(window, offset: full.width / 2 - 3)
        try await settle(window)
        XCTAssertEqual(requests.values, [true])
        let first = try XCTUnwrap(sweep(in: host))
        XCTAssertEqual(first.bounds.size, full)
        XCTAssertNil(first.hitTest(.zero))
        try click(window)
        try await settle(window)
        XCTAssertEqual(requests.values, [true])
        let before = host.layouts
        try await Task.sleep(for: .milliseconds(1200))
        XCTAssertTrue(first === sweep(in: host))
        XCTAssertLessThanOrEqual(host.layouts - before, 2, "CA must not drive host layout each frame")
        print("Super Mode full=\(full), 1.2s waiting host layouts=\(host.layouts - before)")
        if !first.reduceMotion { try assertSingleSweep(first) }

        requests.finish("a")
        try await settle(window)
        XCTAssertNil(sweep(in: host))
        XCTAssertEqual(host.fittingSize, full)
        XCTAssertTrue(first.layer?.sublayers?.first?.animationKeys()?.isEmpty ?? true)
        // The backing Session still says off. The next click must request off.
        try click(window)
        try await settle(window)
        XCTAssertEqual(requests.values, [true, false])
        XCTAssertNotNil(sweep(in: host))
        window.appearance = NSAppearance(named: .darkAqua)
        host.rootView = content(requests, enabled: true, compact: true)
        try await settle(window)
        let compact = try XCTUnwrap(sweep(in: host))
        XCTAssertEqual(compact.bounds.width, 22, accuracy: 0.5)
        XCTAssertEqual(compact.bounds.height, full.height, accuracy: 0.5)
        if !compact.reduceMotion { try assertSingleSweep(compact) }
        host.rootView = content(requests, enabled: true, compact: true, active: false)
        try await settle(window)
        XCTAssertNil(sweep(in: host))
        host.rootView = content(requests, enabled: true, compact: true)
        try await settle(window)
        XCTAssertNotNil(sweep(in: host))
        requests.finish("a", failure: "offline")
        try await settle(window)
        XCTAssertNil(sweep(in: host))
        XCTAssertTrue(window.childWindows?.contains { $0 is ConversationCardPanel } == true)
    }

    func testLateFailureCannotAffectAnotherOwnerAndFastRepliesDoNotHoldTheButton() async throws {
        let requests = Requests()
        let host = Host(rootView: content(requests))
        let window = window(for: host)
        defer { requests.finish("a"); window.contentView = nil; window.close() }
        try await settle(window)
        try click(window)
        try await settle(window)
        XCTAssertNotNil(requests.held["a"])
        host.rootView = content(requests, owner: "b", enabled: true, compact: true)
        try await settle(window)
        XCTAssertNil(sweep(in: host))
        requests.finish("a", failure: "old owner")
        requests.immediate = true
        for _ in 0..<2 {
            try click(window)
            try await settle(window)
            XCTAssertNil(sweep(in: host))
            XCTAssertFalse(window.childWindows?.contains { $0 is ConversationCardPanel } == true)
        }
        XCTAssertEqual(requests.values, [true, false, true])
    }

    private func assertSingleSweep(_ view: ActivitySweepLayerView) throws {
        let layer = try XCTUnwrap(view.layer)
        XCTAssertTrue(layer.masksToBounds)
        let bands = try XCTUnwrap(layer.sublayers?.compactMap { $0 as? CAGradientLayer })
        XCTAssertEqual(bands.count, 1)
        let band = try XCTUnwrap(bands.first)
        XCTAssertLessThan(band.bounds.width, view.bounds.width / 2)
        let stops = try XCTUnwrap(band.colors as? [CGColor])
        XCTAssertEqual(stops.count, 7)
        XCTAssertEqual(stops.first?.alpha, 0)
        XCTAssertEqual(stops.last?.alpha, 0)
        XCTAssertTrue(stops.dropFirst().dropLast().allSatisfy { $0.alpha == 1 })
        let keys = try XCTUnwrap(band.animationKeys())
        XCTAssertEqual(keys.count, 1)
        let move = try XCTUnwrap(band.animation(forKey: keys[0]) as? CABasicAnimation)
        XCTAssertEqual(move.keyPath, "transform.translation.x")
        XCTAssertEqual(move.repeatCount, .infinity)
        XCTAssertFalse(move.autoreverses)
        XCTAssertEqual(band.frame.maxX, 0, accuracy: 0.1)
        let distance = try XCTUnwrap(move.toValue as? NSNumber)
        XCTAssertEqual(band.frame.minX + CGFloat(distance.doubleValue), view.bounds.width, accuracy: 0.1)
    }

    func testSweepStopsWhenHiddenDetachedOrMotionReduced() async throws {
        let view = ActivitySweepLayerView(reduceMotion: false)
        view.frame = .init(x: 0, y: 0, width: 92, height: 22)
        let container = NSView(frame: view.frame)
        container.addSubview(view)
        let window = window(for: container)
        defer { window.contentView = nil; window.close() }
        try await settle(window)
        XCTAssertTrue(view.hasVisibleWindow)
        let band = try XCTUnwrap(view.layer?.sublayers?.first as? CAGradientLayer)
        let sizes: [(NSAppearance.Name, CGFloat)] = [(.aqua, 92), (.darkAqua, 22)]
        for (appearance, width) in sizes {
            window.appearance = NSAppearance(named: appearance)
            view.setFrameSize(.init(width: width, height: 22))
            try await settle(window)
            try assertSingleSweep(view)
            view.reduceMotion = true
            XCTAssertTrue(band.animationKeys()?.isEmpty ?? true)
            XCTAssertEqual(band.frame.midX, view.bounds.midX, accuracy: 0.1)
            XCTAssertGreaterThan(band.opacity, 0)
            view.reduceMotion = false
            try assertSingleSweep(view)
            try await settle(window)
            let start = try XCTUnwrap(band.presentation()).frame.midX
            try await settle(window)
            let end = try XCTUnwrap(band.presentation()).frame.midX
            XCTAssertGreaterThan(end, start)
            print("Super Mode \(appearance) width=\(width), band=\(band.bounds.width), x=\(start) → \(end)")
        }
        container.isHidden = true
        XCTAssertTrue(band.animationKeys()?.isEmpty ?? true)
        container.isHidden = false
        try await settle(window)
        try assertSingleSweep(view)
        window.reportedOcclusion = []
        XCTAssertTrue(band.animationKeys()?.isEmpty ?? true)
        window.reportedOcclusion = .visible
        try assertSingleSweep(view)
        view.removeFromSuperview()
        XCTAssertTrue(band.animationKeys()?.isEmpty ?? true)
    }
}
