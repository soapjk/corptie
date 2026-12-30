import SwiftUI
import XCTest
import AppKit
@testable import CorptieClientCore
import CorptieConversation
@testable import CorptieMac

final class SessionListRowStyleTests: XCTestCase {
    @MainActor
    func testDeletionStatusStaysVisibleAfterUndoAndClearsWhenRetained() async throws {
        let cleanup = TaskSessionCleanup(grace: .milliseconds(5))
        let item = try JSONDecoder().decode(TaskSessionCleanupItem.self, from: Data(
            #"{"workerSessionId":"one","logicalSessionId":"one","sessionId":"s","state":"eligible","stamp":"checked"}"#.utf8))
        let (gate, release) = AsyncStream<Void>.makeStream()
        defer { release.finish() }
        let client = TaskSessionCleanupClient { body, _ in
            guard let id = body?.requestId else {
                return .init(requestId: nil, items: [item], next: nil, finished: nil)
            }
            for await _ in gate { break }
            return .init(requestId: id, items: [item.retained("RESOURCE_BUSY")], next: nil, finished: true)
        }
        let probe = NSView()
        let row = ConsoleSessionListItem(title: "已完成的会话", isUnread: false, isActive: false, onOpen: {})
            .taskSessionCleanupRow(cleanup, workerSessionID: item.id, sessionID: item.sessionId, title: "已完成的会话") { status in
                status.background(RowBoundsProbe(view: probe))
            }
        let host = NSHostingView(rootView: row)
        let window = NSWindow(contentRect: .init(x: -10000, y: 0, width: 260, height: 44),
                              styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        defer { window.contentView = nil; window.close() }
        host.layoutSubtreeIfNeeded()
        XCTAssertNil(probe.superview)
        XCTAssertTrue(cleanup.begin(projectId: "p", selected: [item], open: { client }, protected: { _ in [] },
                                    review: { _ in XCTFail("Unexpected risk review"); return false }, completed: { _ in }))
        for _ in 0..<100 where cleanup.notices.first?.phase != .processing {
            try await Task.sleep(for: .milliseconds(5))
        }
        XCTAssertEqual(cleanup.rowState(workerSessionID: item.id, sessionID: item.sessionId), .processing)
        XCTAssertNil(cleanup.undoWindow(workerSessionID: item.id, sessionID: item.sessionId))
        for width: CGFloat in [160, 300] {
            window.setContentSize(.init(width: width, height: 44))
            host.layoutSubtreeIfNeeded()
            XCTAssertTrue(probe.isDescendant(of: host))
            XCTAssertGreaterThan(probe.bounds.width, 0)
            XCTAssertLessThanOrEqual(probe.bounds.width, width)
            XCTAssertEqual(host.fittingSize.height, 44, accuracy: 0.5)
        }
        release.yield(())
        for _ in 0..<100 where cleanup.isPending(item.id) { try await Task.sleep(for: .milliseconds(5)) }
        host.layoutSubtreeIfNeeded()
        XCTAssertFalse(cleanup.isPending(item.id))
        XCTAssertFalse(probe.isDescendant(of: host))
    }

    @MainActor
    func testInlineUndoOnlyTheStatusButtonCancels() throws {
        _ = NSApplication.shared
        let cleanup = TaskSessionCleanup()
        defer { cleanup.cancelUnsent() }
        var opened = 0
        let item = TaskSessionCleanupItem(workerSessionId: "task:one", logicalSessionId: "logical:one",
                                         sessionId: "session:one", title: "清理测试")
        let row = ConsoleSessionListItem(title: "清理测试", isUnread: false, isActive: true, onOpen: { opened += 1 })
            .taskSessionCleanupRow(cleanup, workerSessionID: item.id, sessionID: item.sessionId, title: "清理测试")
            .modifier(ConsoleSessionCardSurface(isSelected: false))
        let host = NSHostingView(rootView: row)
        let window = NSWindow(contentRect: .init(x: -10000, y: 0, width: 260, height: 44),
                              styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        window.orderBack(nil)
        defer { window.orderOut(nil); window.contentView = nil }
        func click(_ x: CGFloat, _ y: CGFloat, number: Int) throws {
            host.layoutSubtreeIfNeeded()
            for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
                let event = try XCTUnwrap(NSEvent.mouseEvent(with: type, location: NSPoint(x: x, y: y), modifierFlags: [],
                    timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                    context: nil, eventNumber: number, clickCount: 1, pressure: type == .leftMouseDown ? 1 : 0))
                window.sendEvent(event)
                RunLoop.main.run(until: Date().addingTimeInterval(0.03))
            }
        }
        XCTAssertTrue(cleanup.begin(projectId: "p", selected: [item], open: {
            try await Task.sleep(for: .seconds(10))
            throw CancellationError()
        }, protected: { _ in [] }, completed: { _ in XCTFail("Cancelled deletion completed") }))
        RunLoop.main.run(until: Date().addingTimeInterval(0.05))
        // Window coordinates start at the bottom. Title, countdown and former overlay are inert.
        for (index, point) in [NSPoint(x: 35, y: 32), NSPoint(x: 92, y: 12), NSPoint(x: 130, y: 22)].enumerated() {
            try click(point.x, point.y, number: index + 1)
            XCTAssertEqual(opened, 0)
            XCTAssertTrue(cleanup.isPending(item.id))
        }
        try click(35, 12, number: 4)
        XCTAssertEqual(opened, 0)
        XCTAssertFalse(cleanup.isPending(item.id))
        try click(35, 32, number: 5)
        XCTAssertEqual(opened, 1)
    }

    @MainActor
    func testInlineUndoKeepsOriginalSessionRowSizeInLightAndDarkMode() async throws {
        let cleanup = TaskSessionCleanup()
        defer { cleanup.cancelUnsent() }
        let item = TaskSessionCleanupItem(workerSessionId: "task:one", logicalSessionId: "logical:one",
                                          sessionId: "session:one", title: "会话快速清理与批量删除优化")
        let today = Calendar.current.startOfDay(for: Date())
        func row(_ id: String, title: String, minute: Int) -> some View {
            let time = today.addingTimeInterval(TimeInterval((21 * 60 + minute) * 60)).ISO8601Format()
            let session = TaskSession(id: "session:" + id, title: title, agent: "Fixture",
                roleId: nil, sessionKind: .worker, workerSessionId: "task:" + id, status: .complete, progress: 1, summary: "",
                suggestedOptions: nil, suggestedPrompt: nil, activityStatus: nil, updatedAt: "", lastMessageAt: time,
                accent: .cyan, archived: false, pinned: false, sortOrder: 0, capabilities: nil, external: nil)
            return ConsoleSessionListItem(showsHoverFeedback: false, title: session.title, session: session,
                isUnread: false, isActive: false, onOpen: { XCTFail("Inactive row opened") })
                .taskSessionCleanupRow(cleanup, workerSessionID: session.workerSessionId, sessionID: session.id,
                                       title: session.title, timestamp: session.lastMessageAt)
        }
        let pending = row("one", title: item.title ?? "", minute: 24)
        XCTAssertTrue(cleanup.begin(projectId: "p", selected: [item], open: {
            try await Task.sleep(for: .seconds(10))
            throw CancellationError()
        }, protected: { _ in [] }, completed: { _ in XCTFail("Unexpected submission") }))
        let window = try XCTUnwrap(cleanup.undoWindow(workerSessionID: item.id, sessionID: item.sessionId))
        let directory = ProcessInfo.processInfo.environment["CORPTIE_UNDO_CAPTURE_DIR"]
        if directory != nil { try await Task.sleep(for: .milliseconds(2100)) }
        for scheme in [ColorScheme.light, .dark] {
            for width in [160.0, 300.0] {
                let content = pending.frame(width: width).background(.background).environment(\.colorScheme, scheme)
                let renderer = ImageRenderer(content: content)
                renderer.scale = 2
                let image = try XCTUnwrap(renderer.nsImage)
                XCTAssertEqual(image.size.width, width, accuracy: 0.5)
                XCTAssertEqual(image.size.height, 44, accuracy: 0.5)
                if let directory {
                    let list = VStack(spacing: 0) {
                        row("above", title: "移动端模型切换", minute: 30).frame(height: 44)
                        pending.frame(height: 44)
                        row("below", title: "桌面通知优化", minute: 18).frame(height: 44)
                    }
                    .frame(width: width)
                    .environment(\.consoleSessionCardHandlesFeedback, true)
                    .background(.background)
                    .environment(\.colorScheme, scheme)
                    .environment(\.locale, Locale(identifier: "zh_Hans_CN"))
                    let capture = ImageRenderer(content: list)
                    capture.scale = 2
                    let bitmap = NSBitmapImageRep(cgImage: try XCTUnwrap(capture.cgImage))
                    let png = try XCTUnwrap(bitmap.representation(using: .png, properties: [:]))
                    try png.write(to: URL(fileURLWithPath: directory).appending(path: "undo-\(Int(width))-\(scheme == .dark ? "dark" : "light").png"))
                }
            }
        }
        cleanup.undo(window)
        XCTAssertFalse(cleanup.isPending(item.id))
    }

    @MainActor
    func testListedProjectLabelOnlyTakesItsContentWidthUpToTheAvailableLimit() {
        let longName = String(repeating: "很长的项目名称", count: 6)
        for branch: String? in [nil, "dev"] {
            let limit: CGFloat = branch == nil ? 76 : 144
            for name in ["Corptie", longName] {
                let title = ClientProjectTitle(name, maintenanceBranch: branch)
                let label = NSHostingController(rootView: ConsoleSessionListItem.projectLabel(title))
                let content = NSHostingController(rootView: ProjectTitleLabel(title).font(.caption).lineLimit(1))
                for width in [limit - 20, CGFloat(320)] {
                    let actual = label.sizeThatFits(in: CGSize(width: width, height: 16))
                    let expected = content.sizeThatFits(in: CGSize(width: min(width, limit), height: 16))
                    XCTAssertEqual(actual.width, expected.width, accuracy: 0.5, title.plainText)
                    if name == "Corptie" && width > limit {
                        XCTAssertLessThan(actual.width, limit, "Short names should give unused space to the reply")
                    }
                }
            }
        }
    }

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
    func testRunningAvatarHaloStaysStatic() throws {
        let host = NSHostingView(rootView: StatusHalo(status: .running).frame(width: 76, height: 76))
        host.frame = CGRect(x: 0, y: 0, width: 76, height: 76)
        host.wantsLayer = true
        host.layoutSubtreeIfNeeded()
        func check(_ layer: CALayer) {
            for key in layer.animationKeys() ?? [] {
                XCTAssertLessThanOrEqual(layer.animation(forKey: key)?.repeatCount ?? 0, 1)
            }
            for child in layer.sublayers ?? [] { check(child) }
        }
        check(try XCTUnwrap(host.layer))
    }

    @MainActor
    func testOutlineSurfaceContainsTheActualTitleButtonAndStatusAtEveryWidth() throws {
        for title in ["短标题", "消息列表 UI 持续优化", String(repeating: "很长的会话标题 ", count: 20)] {
            for selected in [false, true] {
                let buttonBounds = NSView(), surfaceBounds = NSView()
                let task = CorptieWorkerSession(id: "task:row", projectId: "project:row", title: title,
                      lifecycleState: "in_progress",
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
                    XCTAssertFalse(ring.layer?.sublayers?.contains { $0.animation(forKey: "runningRotation") != nil } == true)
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
