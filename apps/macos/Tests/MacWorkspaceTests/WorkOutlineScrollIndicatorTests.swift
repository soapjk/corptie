import AppKit
import SwiftUI
import Testing
@testable import CorptieMac

@MainActor struct ProjectOutlineScrollIndicatorTests {
    @Test func tabPanesShareTheTimelineIndicatorAndKeepNestedScrollingIndependent() {
        let root = NSView()
        let list = NSScrollView()
        list.hasVerticalScroller = true
        list.documentView = NSView()
        root.addSubview(list)
        let nested = NSScrollView()
        nested.hasVerticalScroller = true
        list.documentView?.addSubview(nested)
        let timeline = NSScrollView()
        timeline.hasVerticalScroller = true
        let intent = TimelineIntentScroller()
        timeline.verticalScroller = intent
        root.addSubview(timeline)

        MainTabScrollIndicators.configure(in: root)
        let installed = list.verticalScroller
        MainTabScrollIndicators.configure(in: root)
        #expect(list.verticalScroller === installed)
        #expect(installed is ProjectOutlineThinScroller)
        #expect(list.scrollerStyle == .overlay && list.autohidesScrollers)
        #expect(timeline.verticalScroller === intent)
        #expect(!(nested.verticalScroller is ProjectOutlineThinScroller))
    }

    @Test func outlineDisclosureKeepsItsScrollerStyleAcrossLayoutPasses() {
        for style in [NSScroller.Style.legacy, .overlay] {
            let scroll = NSScrollView()
            scroll.documentView = NSOutlineView()
            scroll.hasVerticalScroller = true
            scroll.scrollerStyle = style

            MainTabScrollIndicators.configure(in: scroll)
            let installed = scroll.verticalScroller
            #expect(scroll.scrollerStyle == style)
            #expect(installed is ProjectOutlineThinScroller)
            MainTabScrollIndicators.configure(in: scroll)
            #expect(scroll.scrollerStyle == style)
            #expect(scroll.verticalScroller === installed)
        }
    }

    @Test func attachedOutlineRestoresOverlayOutsideDisclosureLayout() async throws {
        _ = NSApplication.shared
        let window = NSWindow(contentRect: .init(x: 0, y: 0, width: 300, height: 200),
                              styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        defer { window.contentView = nil; window.close() }
        let scroll = NSScrollView()
        scroll.documentView = NSOutlineView()
        scroll.hasVerticalScroller = true
        window.contentView = scroll
        scroll.scrollerStyle = .legacy
        MainTabScrollIndicators.configure(in: scroll, isSidebar: true)
        let thumb = try #require(scroll.verticalScroller as? ProjectOutlineThinScroller)
        #expect(scroll.scrollerStyle == .legacy)
        thumb.controlSize = .regular
        MainTabScrollIndicators.configure(in: scroll, isSidebar: true)
        await withCheckedContinuation { continuation in
            DispatchQueue.main.async { continuation.resume() }
        }
        #expect(scroll.scrollerStyle == .overlay)
        #expect(thumb.controlSize == .small)
        #expect(scroll.verticalScroller === thumb)
    }

    @Test func swiftUIListAndScrollViewInstallTheSharedThumb() {
        let host = MainTabHostingView(rootView: HStack {
            List(0..<50, id: \.self) { Text(String($0)) }
            ScrollView { VStack { ForEach(0..<50, id: \.self) { Text(String($0)) } } }
        })
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 400, height: 200),
                              styleMask: [.borderless], backing: .buffered, defer: false)
        window.contentView = host
        host.layoutSubtreeIfNeeded()
        func styledPanes(_ view: NSView) -> Int {
            if let scroll = view as? NSScrollView {
                return scroll.verticalScroller is ProjectOutlineThinScroller ? 1 : 0
            }
            return view.subviews.reduce(0) { $0 + styledPanes($1) }
        }
        #expect(styledPanes(host) == 2)
    }

    @Test func projectThumbUsesNativeSmallControlMetrics() {
        let thumb = ProjectOutlineThinScroller()
        #expect(thumb.controlSize == .small)
        for style in [NSScroller.Style.overlay, .legacy] {
            #expect(ProjectOutlineThinScroller.scrollerWidth(for: .small, scrollerStyle: style)
                == NSScroller.scrollerWidth(for: .small, scrollerStyle: style))
        }
    }
}
