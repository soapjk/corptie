import AppKit
import Testing
@testable import CorptieMac

@MainActor struct ProjectOutlineScrollIndicatorTests {
    @Test func projectThumbUsesNativeSmallControlMetrics() {
        let thumb = ProjectOutlineThinScroller()
        #expect(thumb.controlSize == .small)
        for style in [NSScroller.Style.overlay, .legacy] {
            #expect(ProjectOutlineThinScroller.scrollerWidth(for: .small, scrollerStyle: style)
                == NSScroller.scrollerWidth(for: .small, scrollerStyle: style))
        }
    }
}
