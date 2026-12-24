import Foundation
import Testing
@testable import CorptieMobileState

@Suite struct PadNativeTimelineGeometryTests {
    private func geometry(offset: CGFloat, height: CGFloat = 600, content: CGFloat = 2000,
                          top: CGFloat = 0, bottom: CGFloat = 0) -> PadNativeTimelineGeometry {
        .init(contentHeight: content, viewportHeight: height, topInset: top, bottomInset: bottom, offset: offset)
    }
    @Test func bottomOffsetIsInsufficientWithoutARealMessageInTheReadingArea() {
        let sample = geometry(offset: 15_400, height: 680, content: 16_000, top: 44, bottom: 80)
        #expect(sample.isAtBottom)
        let viewport = CGRect(x: 0, y: 44, width: 393, height: 556)
        for frame in [CGRect.zero, .null, .infinite,
                      CGRect(x: 10, y: -1100, width: 370, height: 1144),
                      CGRect(x: 10, y: 600, width: 370, height: 120),
                      CGRect(x: 10, y: 20, width: 370, height: 0)] {
            #expect(!PadTimelineVisibilityRecovery.isVisible(frame, in: viewport))
        }
        // A single tall reply can cover the screen with both edges outside it.
        let long = CGRect(x: 10, y: -8500, width: 370, height: 10_000)
        #expect(PadTimelineVisibilityRecovery.isVisible(long, in: viewport))
        #expect(PadTimelineVisibilityRecovery.isVisible(CGRect(x: 10, y: 590, width: 370, height: 90), in: viewport))
    }

    @Test func heldReadingExtentOnlyReleasesImmediatelyWhenAllContentIsAboveTheViewport() {
        let sample = geometry(offset: 1800, height: 710, content: 2400, top: 50, bottom: 110)
        #expect(sample.readingExtentHidesContent(naturalHeight: 0))
        #expect(sample.readingExtentHidesContent(naturalHeight: 1850))
        #expect(!sample.readingExtentHidesContent(naturalHeight: 2230))
        #expect(!sample.readingExtentHidesContent(naturalHeight: .nan))
        #expect(!geometry(offset: 1800, height: 0).readingExtentHidesContent(naturalHeight: 1800))
    }

    @MainActor @Test func continuousStreamCoalescesAndBoundsRecoveryUntilRowsReturn() async {
        let recovery = PadTimelineVisibilityRecovery()
        var repairs: [PadTimelineVisibilityRecovery.Attempt] = []
        let first = recovery.schedule { repairs.append($0); return true }
        for _ in 0..<1000 {
            let other = recovery.schedule { _ in Issue.record("Duplicate recovery"); return true }
            #expect(other == first)
        }
        await first.value
        #expect(repairs == [.restore, .retry])
        await recovery.schedule { repairs.append($0); return true }.value
        #expect(repairs.count == 2)
        recovery.reset()
        await recovery.schedule { repairs.append($0); return false }.value
        #expect(repairs == [.restore, .retry, .restore])
    }

    @MainActor @Test func transientLayoutAndInterruptedRecoveryDoNotReposition() async {
        let recovery = PadTimelineVisibilityRecovery()
        var visible = false
        var repairs = 0
        let transient = recovery.schedule { _ in
            guard !visible else { return false }
            repairs += 1
            return true
        }
        visible = true
        await transient.value
        #expect(repairs == 0)
        let obsolete = recovery.schedule { _ in repairs += 1; return true }
        recovery.reset()
        await obsolete.value
        #expect(repairs == 0)
        let interrupted = recovery.schedule { _ in
            repairs += 1
            recovery.reset()
            return true
        }
        await interrupted.value
        #expect(repairs == 1)
    }

    @Test func bottomBounceNeverMeansHistory() {
        for offset in stride(from: 1400.0, through: 1600, by: 1) {
            let value = geometry(offset: offset)
            #expect(value.isAtBottom)
            #expect(value.remaining == 0)
            #expect(!value.showsJump(hasMessages: true, keyboardVisible: false, keyboardChanging: false))
        }
        #expect(!geometry(offset: 1399).isAtBottom)
        #expect(geometry(offset: 1399).showsJump(hasMessages: true, keyboardVisible: false, keyboardChanging: false))
    }
    @Test func keyboardAlwaysSuppressesJumpButDoesNotChangeGeometry() {
        let history = geometry(offset: 500)
        #expect(!history.isAtBottom)
        for changing in [false, true] {
            #expect(!history.showsJump(hasMessages: true, keyboardVisible: true, keyboardChanging: changing))
        }
        #expect(!history.showsJump(hasMessages: true, keyboardVisible: false, keyboardChanging: true))
        #expect(history.showsJump(hasMessages: true, keyboardVisible: false, keyboardChanging: false))
    }
    @Test func consumedChildSafeAreaIsNotAKeyboard() {
        // The resting 34pt guide can coexist with zero child safe-area insets.
        // A resting guide is irrelevant. Only actual keyboard screen frames
        // from system notifications, converted into the window, are used.
        let bounds = CGRect(x: 0, y: 0, width: 393, height: 852)
        #expect(!PadNativeTimelineGeometry.keyboardIntersectsWindow(
            frame: CGRect(x: 0, y: 852, width: 393, height: 332), bounds: bounds))
        #expect(PadNativeTimelineGeometry.keyboardIntersectsWindow(
            frame: CGRect(x: 0, y: 520, width: 393, height: 332), bounds: bounds))
        #expect(PadNativeTimelineGeometry.keyboardIntersectsWindow(
            frame: CGRect(x: 100, y: 400, width: 200, height: 200), bounds: bounds))
    }
    @Test func overlayInsetsPreserveTheNativeScrollableBottom() {
        let overlay = geometry(offset: 1540, height: 852, content: 2200, top: 60, bottom: 192)
        #expect(overlay.isAtBottom)
        #expect(overlay.maximum == 1540)
        #expect(geometry(offset: 1538, height: 852, content: 2200, top: 60, bottom: 192)
            .showsJump(hasMessages: true, keyboardVisible: false, keyboardChanging: false))
    }
    @Test func fullScreenDrawingKeepsReadingBottomAboveChromeAndKeyboard() {
        let resting = geometry(offset: 1552, height: 852, content: 2300, top: 100, bottom: 104)
        #expect(resting.isAtBottom)
        #expect(resting.maximum == 1552)
        let keyboard = geometry(offset: 1850, height: 852, content: 2300, top: 100, bottom: 402)
        #expect(keyboard.isAtBottom)
    }
    @Test func shortEmptyAndInsetContentHaveNativeBounds() {
        #expect(geometry(offset: 0, content: 200).isAtBottom)
        #expect(geometry(offset: 30, content: 200).isAtBottom)
        #expect(geometry(offset: -20, content: 200, top: 20).isAtBottom)
        #expect(geometry(offset: 1430, top: 20, bottom: 30).isAtBottom)
        #expect(!geometry(offset: 1400, top: 20, bottom: 30).isAtBottom)
        #expect(!geometry(offset: 0, height: 0).showsJump(hasMessages: true, keyboardVisible: false, keyboardChanging: false))
        #expect(!geometry(offset: 0).showsJump(hasMessages: false, keyboardVisible: false, keyboardChanging: false))
    }
    @Test func keyboardAndComposerResizeTargetIsRecomputedWithoutStalePadding() {
        for height in stride(from: 300.0, through: 700, by: 1) {
            let value = geometry(offset: 2000 - height, height: height)
            #expect(value.isAtBottom)
            let expected: CGFloat = 2000 - height
            #expect(value.maximum == expected)
        }
    }
}
