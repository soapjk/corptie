import SwiftUI
import XCTest
import AppKit
import CorptieClientCore
@testable import CorptieMac

final class SessionListRowStyleTests: XCTestCase {
    @MainActor
    func testRunningTurnDoesNotTakeTitleSpaceForStatusTextOrElapsedTime() throws {
        let turn = try JSONDecoder().decode(ConversationExecutionTurn.self, from: Data(
            #"{"turnId":"turn","bindingId":"binding","status":"running","startedAt":"2026-01-01T00:00:00Z"}"#.utf8))
        func rowWidth(_ status: TaskStatus, unread: Bool) -> CGFloat {
            let session = TaskSession(id: "session:status-width", title: "徒步路线规划与离线地图多设备同步", agent: "Fixture",
                roleId: nil, sessionKind: .projectChat, status: status,
                executionTurn: status == .running ? turn : nil,
                progress: 0, summary: "", suggestedOptions: nil, suggestedPrompt: nil,
                activityStatus: nil, updatedAt: "", accent: .cyan, archived: false, pinned: false,
                sortOrder: 0, capabilities: nil, external: nil)
            let row = ConsoleSessionListItem(showsHoverFeedback: false, title: session.title,
                session: session, isUnread: unread, isActive: false, onOpen: {})
            let size = NSHostingView(rootView: row.fixedSize()).fittingSize
            XCTAssertEqual(size.height, 44, accuracy: 0.5)
            return size.width
        }
        let idleWidth = rowWidth(.complete, unread: false)
        let unreadWidth = rowWidth(.complete, unread: true)
        XCTAssertEqual(unreadWidth, idleWidth, accuracy: 0.5)
        XCTAssertEqual(rowWidth(.running, unread: false), idleWidth, accuracy: 0.5)
        XCTAssertEqual(rowWidth(.running, unread: true), unreadWidth, accuracy: 0.5)
    }

    @MainActor
    func testOutlineSurfaceContainsTheActualTitleButtonAndStatusAtEveryWidth() throws {
        for title in ["短标题", "消息列表 UI 持续优化", String(repeating: "很长的会话标题 ", count: 20)] {
            for selected in [false, true] {
                let buttonBounds = NSView(), surfaceBounds = NSView()
                let task = CorptieTask(id: "task:row", projectId: "project:row", title: title,
                      priority: "medium", lifecycleState: "in_progress",
                    mainRoleId: "role:row", currentSessionId: nil, executionStatus: "running",
                    acceptanceAssessment: nil, completionSuggestion: nil,
                    createdAt: "2026-11-03T00:00:00Z", updatedAt: "2026-11-03T00:00:00Z")
                let session = TaskSession(id: "session:row", title: title, agent: "Fixture", roleId: nil, sessionKind: .worker,
                    status: .running, progress: 0, summary: "", suggestedOptions: nil, suggestedPrompt: nil,
                    activityStatus: nil, updatedAt: "", accent: .cyan, archived: false, pinned: false,
                    sortOrder: 0, capabilities: nil, external: nil)
                let host = NSHostingView(rootView:
                    ConsoleObservedSessionItem(row: SessionRowModel(session: session), title: title,
                        task: task, showsHoverFeedback: false, inProjectOutline: true,
                        isSelected: selected, isActive: false, onOpen: {})
                        .background(RowBoundsProbe(view: buttonBounds))
                        .consoleOutlineRowSurface(isSelected: selected, nativeRowHeight: ConsoleSessionItemLayout.groupedTask.height)
                        .background(RowBoundsProbe(view: surfaceBounds)))
                let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 300, height: ConsoleSessionItemLayout.groupedTask.height),
                    styleMask: [.borderless], backing: .buffered, defer: false)
                window.isReleasedWhenClosed = false
                window.contentView = host
                defer { window.contentView = nil; window.close() }
                for width: CGFloat in [160, 220, 300, 520] {
                    window.setContentSize(NSSize(width: width, height: ConsoleSessionItemLayout.groupedTask.height))
                    host.layoutSubtreeIfNeeded()
                    let surface = surfaceBounds.convert(surfaceBounds.bounds, to: host)
                    let button = buttonBounds.convert(buttonBounds.bounds, to: host)
                    XCTAssertEqual(surface.width, width, accuracy: 0.5)
                    XCTAssertEqual(surface.height, ConsoleSessionItemLayout.groupedTask.height, accuracy: 0.5)
                    let ring = try XCTUnwrap(runningRing(in: host))
                    let ringFrame = ring.convert(ring.bounds, to: host)
                    // The outline inset is inside the button, before the title's own padding.
                    let titleX = button.minX + ConsoleSessionItemLayout.compactLeadingInset
                        + ConsoleSessionItemLayout.titleLeadingInset
                    XCTAssertEqual(ringFrame.minX, titleX,
                        accuracy: 0.5, "The running indicator stays at the start of the second line")
                    let ringY = ringFrame.midY
                    XCTAssertGreaterThan(host.isFlipped ? ringY - surface.midY : surface.midY - ringY, 5)
                    XCTAssertGreaterThan(button.width, 0)
                    XCTAssertTrue(surface.divided(atDistance: 8, from: .minXEdge).remainder.contains(button),
                        "Title/button and status must fit inside the background: \(button) in \(surface)")
                    let background = surface.divided(atDistance: 8, from: .minXEdge).remainder
                    XCTAssertGreaterThanOrEqual(button.minX - background.minX, 7.5,
                        "The title needs visible breathing room inside the left edge")
                    XCTAssertGreaterThanOrEqual(background.maxX - button.maxX, 3.5,
                        "The status needs visible breathing room inside the right edge")
                }
            }
        }
    }

    @MainActor
    func testProjectDiscussionHighlightedPaddingSelectsExactlyOnce() throws {
        _ = NSApplication.shared
        var count = 0
        let host = NSHostingView(rootView: ConsoleSessionListItem(inProjectOutline: true, title: "项目讨论",
            isUnread: false, isActive: true, onOpen: { count += 1 }))
        let height = ConsoleSessionItemLayout.projectDiscussion.height
        let window = NSWindow(contentRect: .init(x: -10000, y: 0, width: 240, height: height),
            styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        window.orderBack(nil)
        defer { window.orderOut(nil); window.contentView = nil }
        host.layoutSubtreeIfNeeded()
        for (index, point) in [NSPoint(x: 80, y: 3), NSPoint(x: 12, y: 14),
                               NSPoint(x: 236, y: height - 14), NSPoint(x: 80, y: height - 3)].enumerated() {
            for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
                let event = try XCTUnwrap(NSEvent.mouseEvent(with: type, location: point, modifierFlags: [],
                    timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                    context: nil, eventNumber: index, clickCount: 1, pressure: type == .leftMouseDown ? 1 : 0))
                window.sendEvent(event)
                RunLoop.main.run(until: Date().addingTimeInterval(0.03))
                XCTAssertEqual(count, index + 1)
            }
        }
    }

    @MainActor
    private func runningRing(in view: NSView) -> NSView? {
        if NSStringFromClass(type(of: view)).hasSuffix(".TaskRunningRingView") { return view }
        return view.subviews.lazy.compactMap { self.runningRing(in: $0) }.first
    }

    @MainActor
    func testIntrinsicHeightRowSurfaceKeepsTheSameHighlightInsets() throws {
        for selected in [false, true] {
            let contentBounds = NSView(), surfaceBounds = NSView()
            let row = HStack(spacing: 9) {
                VStack(alignment: .leading, spacing: 3) {
                    Text("消息列表 UI 持续优化").font(.system(size: 13)).lineLimit(1)
                    Text("Corptie").font(.system(size: 11)).foregroundStyle(.secondary).lineLimit(1)
                }
                Spacer(minLength: 0)
                Circle().fill(Color.accentColor).frame(width: 8, height: 8)
            }
            .padding(.vertical, 4)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(RowBoundsProbe(view: contentBounds))
            .consoleOutlineRowSurface(isSelected: selected, fixesHeightToNativeRow: false)
            .background(RowBoundsProbe(view: surfaceBounds))

            let host = NSHostingView(rootView: row)
            let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 300, height: 30),
                styleMask: [.borderless], backing: .buffered, defer: false)
            window.isReleasedWhenClosed = false
            window.contentView = host
            defer { window.contentView = nil; window.close() }
            for width: CGFloat in [160, 220, 300, 520] {
                window.setContentSize(NSSize(width: width, height: 30))
                host.layoutSubtreeIfNeeded()
                let surface = surfaceBounds.convert(surfaceBounds.bounds, to: host)
                let content = contentBounds.convert(contentBounds.bounds, to: host)
                XCTAssertEqual(surface.width, width, accuracy: 0.5)
                XCTAssertGreaterThan(surface.height, 30,
                    "A project-subtitle row must not be clipped to the native outline height")
                let background = surface.divided(atDistance: 8, from: .minXEdge).remainder
                XCTAssertTrue(background.contains(content),
                    "Highlight must cover the title and the status indicator: \(content) in \(background)")
                XCTAssertGreaterThanOrEqual(content.minX - background.minX, 7.5)
                XCTAssertGreaterThanOrEqual(background.maxX - content.maxX, 3.5)
            }
        }
    }

    func testLongCorptieTaskSessionTitleUsesCompactListProjection() {
        let title = "完善 Session 规划列表折叠、Tab 分组和多轮样式微调"
        let displayTitle = SessionListTitlePolicy.displayTitle(title, isCorptieTaskSession: true)

        XCTAssertTrue(displayTitle.hasSuffix("…"))
        XCTAssertLessThan(displayTitle.count, title.count)
        XCTAssertLessThanOrEqual(
            SessionListTitlePolicy.visualWidth(of: displayTitle),
            SessionListTitlePolicy.maximumVisualWidth
        )
    }

    func testShortCorptieTaskSessionTitleRemainsUnchanged() {
        XCTAssertEqual(
            SessionListTitlePolicy.displayTitle(
                "优化 Session 列表行样式",
                isCorptieTaskSession: true
            ),
            "优化 Session 列表行样式"
        )
    }

    func testNonCorptieTaskSessionTitleIsNeverContentCompacted() {
        let title = "A deliberately long Assistant Session title that must remain intact"
        XCTAssertEqual(
            SessionListTitlePolicy.displayTitle(title, isCorptieTaskSession: false),
            title
        )
    }
}

private struct RowBoundsProbe: NSViewRepresentable {
    let view: NSView
    func makeNSView(context: Context) -> NSView { view }
    func updateNSView(_ nsView: NSView, context: Context) {}
}
