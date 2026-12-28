import AppKit
import Observation
import CorptieConversation
import CorptieClientCore
import SwiftUI
import XCTest
@testable import CorptieMac

@MainActor
final class ConsoleProjectOutlineDisclosureTests: XCTestCase {
    @MainActor private final class BodyCounts {
        var root = 0
    }

    private final class State: ObservableObject {
        @Published var expanded = false
        @Published var showsAll = false
        @Published var taskExpanded = false
        @Published var allowsCollapse = true
        var mounted: Set<String> = []
        var childReads = 0
    }

    private struct NativeSurface: View {
        @ObservedObject var state: State
        let tasks: [CorptieWorkerSession]
        let session: TaskSession
        var nested = false

        var body: some View {
            ConsoleNativeOutline(groups: {
                [ConsoleNativeOutlineGroup(id: "project", header: AnyView(Text("Project")),
                    rows: nested ? Array(tasks.prefix(1)) : (state.showsAll ? tasks : Array(tasks.prefix(5))),
                    isExpanded: state.expanded, allowsCollapse: state.allowsCollapse, showsDisclosureIndicator: false, showsRowDisclosureIndicator: false, expansionChanged: { state.expanded = $0 },
                    rowHeight: { _ in nested ? ConsoleSessionItemLayout.groupedTask.height : 30 },
                    childRows: { task in
                        state.childReads += 1
                        return nested && task.id == tasks.first?.id ? Array(tasks.dropFirst()) : []
                    },
                    rowIsExpanded: { _ in state.taskExpanded },
                    rowExpansionChanged: { _, expanded in state.taskExpanded = expanded },
                    rowIsExpandable: { task in nested && task.id == tasks.first?.id }),
                 ConsoleNativeOutlineGroup(id: "next", header: AnyView(Text("Next Project")), isSection: true)]
            }) { task in
                ConsoleTaskRowContent(task: task,
                    session: session, isSelected: false, isUnread: true, onOpen: {})
                    .modifier(ConsoleSessionCardSurface(isSelected: false))
                    .onAppear { state.mounted.insert(task.id) }
            }
        }
    }

    private struct RefreshProbeRow: Identifiable { let id: String }
    private final class RefreshProbe { var configurations = 0 }

    private func sendMouse(_ type: NSEvent.EventType, in window: NSWindow, at point: CGPoint,
                           flags: NSEvent.ModifierFlags = []) throws {
        let event = try XCTUnwrap(NSEvent.mouseEvent(with: type, location: point,
            modifierFlags: flags, timestamp: ProcessInfo.processInfo.systemUptime,
            windowNumber: window.windowNumber, context: nil, eventNumber: 1, clickCount: 1,
            pressure: type == .leftMouseDown ? 1 : 0))
        // Dequeue through NSApplication so currentEvent includes the button and modifiers.
        NSApp.postEvent(event, atStart: true)
        let queued = try XCTUnwrap(NSApp.nextEvent(matching: .any, until: .distantPast, inMode: .default, dequeue: true))
        XCTAssertEqual(queued.type, type)
        NSApp.sendEvent(queued)
    }

    func testAvatarStaysAtRowEdgeAcrossSessionTypesAndDisclosure() throws {
        _ = NSApplication.shared
        func avatar(in view: NSView) -> NSView? {
            if view is AnimatedAvatarImage.AspectFillAnimatedImageView { return view }
            for child in view.subviews {
                if let found = avatar(in: child) { return found }
            }
            return nil
        }
        for kind in [SessionKind.assistantChat, .projectChat, .worker] {
            for expandedControl in [false, true] where kind == .worker || !expandedControl {
                var opens = 0
                var disclosures = 0
                let session = TaskSession(id: "session:avatar", title: String(repeating: "长标题", count: 30),
                    agent: "Fixture", roleId: "role:avatar", sessionKind: kind, status: .complete,
                    progress: 0, summary: "", replyPreview: String(repeating: "回复", count: 30),
                    suggestedOptions: nil, suggestedPrompt: nil,
                    activityStatus: nil, updatedAt: "", accent: .cyan, archived: false, pinned: false,
                    sortOrder: 0, capabilities: nil, external: nil)
                let row = ConsoleSessionListItem(showsHoverFeedback: false, inProjectOutline: kind == .projectChat,
                    title: session.title, session: session, isSelected: expandedControl, isUnread: kind == .worker,
                    isActive: false, onOpen: { opens += 1 })
                let host = NSHostingView(rootView: Group {
                    if kind == .projectChat { row } else { row.consoleOutlineRowSurface(isSelected: expandedControl) }
                }
                .modifier(ConsoleSessionCardSurface(isSelected: expandedControl))
                .environment(\.consoleTrailingDisclosure, expandedControl ? AnyView(
                    ConsoleRowDisclosureButton(isExpanded: false) { disclosures += 1 }) : nil)
                .environment(\.layoutDirection, .leftToRight))
                let height = ConsoleSessionItemLayout.resolve(kind: kind, showsProject: false).height
                let window = NSWindow(contentRect: .init(x: -10000, y: 0, width: 300, height: height),
                    styleMask: [.borderless], backing: .buffered, defer: false)
                window.isReleasedWhenClosed = false
                window.contentView = host
                window.orderBack(nil)
                defer { window.orderOut(nil); window.contentView = nil }
                for width: CGFloat in [200, 460] {
                    window.setContentSize(.init(width: width, height: height))
                    host.layoutSubtreeIfNeeded()
                    let image = try XCTUnwrap(avatar(in: host))
                    let bounds = image.convert(image.bounds, to: host)
                    XCTAssertEqual(bounds.width, 17, accuracy: 0.5)
                    XCTAssertEqual(width - bounds.maxX, 9, accuracy: 0.5)
                }
                if expandedControl {
                    let image = try XCTUnwrap(avatar(in: host))
                    let frame = image.convert(image.bounds, to: nil)
                    // The 24 pt disclosure sits 4 pt before the trailing avatar.
                    let disclosurePoint = CGPoint(x: frame.minX - 4 - 12, y: frame.midY)
                    let avatarPoint = CGPoint(x: frame.midX, y: frame.midY)
                    for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
                        try sendMouse(type, in: window, at: disclosurePoint)
                        settle(0.03)
                    }
                    XCTAssertEqual(disclosures, 1)
                    XCTAssertEqual(opens, 0)
                    try sendMouse(.leftMouseDown, in: window, at: avatarPoint)
                    settle(0.03)
                    XCTAssertEqual(opens, 1)
                    try sendMouse(.leftMouseUp, in: window, at: avatarPoint)
                    settle(0.03)
                    XCTAssertEqual(opens, 1)
                    XCTAssertEqual(disclosures, 1)
                }
            }
        }
    }

    func testNestedSessionPressSpansTheCardAndLeavesDisclosureIndependent() throws {
        try checkSessionPress(position: ConsoleCardPosition())
        try checkSessionPress(position: ConsoleCardPosition(depth: 2, continuingBranches: 3))
    }

    private func checkSessionPress(position: ConsoleCardPosition) throws {
        _ = NSApplication.shared
        var opens = 0
        var disclosures = 0
        let height = position.isChild ? ConsoleSessionItemLayout.childHeight : ConsoleSessionItemLayout.groupedTask.height
        let host = NSHostingView(rootView:
            ConsoleSessionListItem(showsHoverFeedback: false, title: "Child",
                isUnread: false, isActive: false, onOpen: { opens += 1 })
                .consoleOutlineRowSurface(isSelected: false)
                .modifier(ConsoleSessionCardSurface(isSelected: false))
                // Transparent idle rows inherit the sidebar surface.
                .background(Color.white)
                .environment(\.consoleCardPosition, position)
                .environment(\.consoleTrailingDisclosure, AnyView(
                    ConsoleRowDisclosureButton(isExpanded: false) { disclosures += 1 }))
                .environment(\.colorScheme, .light)
                .environment(\.layoutDirection, .leftToRight))
        let window = NSWindow(contentRect: .init(x: -10_000, y: 0, width: 300, height: height),
            styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        window.orderBack(nil)
        defer { window.orderOut(nil); window.contentView = nil }
        settle(0.05)

        func send(_ type: NSEvent.EventType, _ x: CGFloat, _ y: CGFloat, flags: NSEvent.ModifierFlags = []) throws {
            try sendMouse(type, in: window, at: .init(x: x, y: y), flags: flags)
            settle(0.03)
        }
        func brightnessAtEdges() throws -> [CGFloat] {
            let bitmap = try XCTUnwrap(host.bitmapImageRepForCachingDisplay(in: host.bounds))
            host.cacheDisplay(in: host.bounds, to: bitmap)
            let scale = CGFloat(bitmap.pixelsWide) / host.bounds.width
            return try [Int((position.guideWidth + 3) * scale), bitmap.pixelsWide - 4].map { x in
                try XCTUnwrap(bitmap.colorAt(x: x, y: bitmap.pixelsHigh / 5)?.usingColorSpace(.sRGB)).redComponent
            }
        }

        if position.isChild {
            try send(.leftMouseDown, position.guideWidth - 5, height / 2)
            try send(.leftMouseUp, position.guideWidth - 5, height / 2)
            XCTAssertEqual(opens, 0)
        }
        let idle = try brightnessAtEdges()
        try send(.leftMouseDown, position.guideWidth + 2, height / 2)
        XCTAssertEqual(opens, 1)
        let pressed = try brightnessAtEdges()
        for index in idle.indices { XCTAssertGreaterThan(idle[index] - pressed[index], 0.08) }
        try send(.leftMouseDragged, 28, 22)
        try send(.leftMouseUp, 28, 22)
        XCTAssertEqual(opens, 1)
        XCTAssertEqual(try brightnessAtEdges(), idle)
        try send(.leftMouseDown, 75, 2)
        try send(.leftMouseUp, 75, 2)
        XCTAssertEqual(opens, 2)
        try send(.leftMouseDown, 279, 14)
        try send(.leftMouseUp, 279, 14)
        XCTAssertEqual(disclosures, 1)
        try send(.leftMouseDown, 75, 22, flags: .control)
        try send(.leftMouseDragged, 88, 22)
        try send(.leftMouseUp, 88, 22)
        XCTAssertEqual(opens, 2)
        try send(.rightMouseDown, 75, 22)
        try send(.rightMouseDragged, 88, 22)
        try send(.rightMouseUp, 88, 22)
        XCTAssertEqual(opens, 2)
        // Only parent rows have a separate title line above the chevron.
        let titlePoint: CGPoint = position.isChild ? .init(x: 75, y: 15) : .init(x: 279, y: 35)
        try send(.leftMouseDown, titlePoint.x, titlePoint.y)
        try send(.leftMouseUp, titlePoint.x, titlePoint.y)
        XCTAssertEqual(disclosures, 1)
        XCTAssertEqual(opens, 3)
    }

    func testSelectionLeavesTheWholeBranchAndGapUntouched() throws {
        _ = NSApplication.shared
        let position = ConsoleCardPosition(depth: 1, continuingBranches: 1)
        for scheme in [ColorScheme.light, .dark] {
            func samples(selected: Bool) throws -> [CGFloat] {
                let row = ConsoleSessionListItem(showsHoverFeedback: false, title: String(repeating: "B-IMPACT ", count: 12),
                    isSelected: selected, isUnread: false, isActive: false, onOpen: {})
                    .modifier(ConsoleSessionCardSurface(isSelected: selected))
                    .background(scheme == .light ? Color.white : Color.black)
                    .environment(\.colorScheme, scheme)
                    .environment(\.layoutDirection, .leftToRight)
                    .environment(\.consoleCardPosition, position)
                let host = NSHostingView(rootView: row)
                let window = NSWindow(contentRect: .init(x: -10_000, y: 0, width: 260, height: 30),
                    styleMask: [.borderless], backing: .buffered, defer: false)
                window.isReleasedWhenClosed = false
                window.contentView = host
                defer { window.contentView = nil; window.orderOut(nil) }
                host.layoutSubtreeIfNeeded()
                let bitmap = try XCTUnwrap(host.bitmapImageRepForCachingDisplay(in: host.bounds))
                host.cacheDisplay(in: host.bounds, to: bitmap)
                let scale = CGFloat(bitmap.pixelsWide) / host.bounds.width
                return try (0..<Int(21 * scale)).map {
                    try XCTUnwrap(bitmap.colorAt(x: $0, y: bitmap.pixelsHigh / 2)?.usingColorSpace(.sRGB)).redComponent
                }
            }
            let idle = try samples(selected: false)
            let selected = try samples(selected: true)
            let scale = idle.count / 21
            XCTAssertEqual(Array(idle.prefix(17 * scale)), Array(selected.prefix(17 * scale)))
            XCTAssertTrue(idle[(6 * scale)..<(8 * scale)].contains { abs($0 - idle[0]) > 0.04 }, "Vertical guide")
            XCTAssertTrue(idle[(11 * scale)..<(13 * scale)].contains { abs($0 - idle[0]) > 0.04 }, "Branch")
            XCTAssertEqual(selected[15 * scale], idle[0], accuracy: 0.01)
            XCTAssertGreaterThan(abs(selected[20 * scale] - idle[20 * scale]), 0.05)
        }
    }

    private func childHierarchy(_ states: [String], childCount: Int) throws -> TaskHierarchySummary {
        let pending = states.enumerated().map { index, state in
            #"{"id":"\#(index)","title":"Child","activity":{"phase":"preparation","state":"\#(state)","reason":""}}"#
        }.joined(separator: ",")
        return try JSONDecoder().decode(TaskHierarchySummary.self, from: Data("""
            {"version":1,"rootWorkerSessionId":"root","depth":0,"revision":1,
             "childCount":\(childCount),"completedChildCount":0,"activeChildCount":\(childCount),
             "pendingChildren":[\(pending)],"actions":{"createChild":{"available":true}},
             "acceptance":{"state":"not_applicable"}}
            """.utf8))
    }

    func testPendingChildProgressCountsOnlyActiveCreationsAndPrioritizesBlockers() throws {
        func progress(_ states: [String], childCount: Int = 0) throws -> ConsoleChildProgress? {
            let hierarchy = try childHierarchy(states, childCount: childCount)
            return ConsoleChildProgress(hierarchy: hierarchy, runningChildren: 0, isActive: true)
        }
        XCTAssertNil(try progress([]))
        XCTAssertNil(try progress(["waiting_dependency", "cancelled"]))
        XCTAssertEqual(try progress(["preparing"])?.description, L10nFormat("%lld 项创建中", 1))
        XCTAssertEqual(try progress(["preparing", "preparing", "preparing"])?.description, L10nFormat("%lld 项创建中", 3))
        let blocked = try XCTUnwrap(progress(["preparing", "blocked", "failed"], childCount: 2))
        XCTAssertTrue(blocked.blocked)
        XCTAssertEqual(blocked.accessibilitySummary, L10nFormat("%lld 项受阻", 2))
        XCTAssertEqual(try progress([], childCount: 2)?.description, L10nFormat("子会话 %lld/%lld", 0, 2))
    }

    func testExpandedTaskTracksPendingRowsWithoutReloadingForStatusChanges() throws {
        _ = NSApplication.shared
        func list(_ revision: Int, _ ids: [String]) -> ConsoleNativeOutline<RefreshProbeRow, Text> {
            ConsoleNativeOutline(groups: {
                [ConsoleNativeOutlineGroup(id: "project", header: AnyView(Text("Project")),
                    rows: [RefreshProbeRow(id: "parent")], isExpanded: true,
                    dataRevision: revision, rowHeight: { _ in 44 },
                    childRows: { _ in ids.map { RefreshProbeRow(id: $0) } },
                    rowIsExpanded: { $0.id == "parent" },
                    rowIsExpandable: { $0.id == "parent" && !ids.isEmpty })]
            }) { Text($0.id) }
        }
        let host = NSHostingView(rootView: list(1, ["pending:A"]))
        let window = NSWindow(contentRect: .init(x: -10_000, y: 0, width: 312, height: 250),
            styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        defer { window.contentView = nil; window.orderOut(nil) }
        settle(0.05)
        let outline = try XCTUnwrap(findTable(in: host) as? NSOutlineView)
        XCTAssertEqual(outline.numberOfRows, 3)
        host.rootView = list(2, ["pending:A", "pending:B"])
        settle(0.05)
        XCTAssertEqual(outline.numberOfRows, 4)
        let last = try XCTUnwrap(outline.rowView(atRow: 3, makeIfNecessary: true))
        let lastFrame = outline.rect(ofRow: 3)
        host.rootView = list(3, ["pending:A", "pending:B"])
        settle(0.05)
        XCTAssertTrue(outline.rowView(atRow: 3, makeIfNecessary: true) === last)
        host.rootView = list(4, ["session:A", "pending:B"])
        settle(0.05)
        XCTAssertEqual(outline.rect(ofRow: 3), lastFrame)
        host.rootView = list(5, [])
        settle(0.05)
        XCTAssertEqual(outline.numberOfRows, 2)
    }

    func testBotRowsKeepCreationSeparateFromDisclosureAndShowSessionIdentity() throws {
        _ = NSApplication.shared
        let state = AppStateStore()
        var toggled: [String] = []
        var created: [String] = []
        func bot(_ name: String, avatar: String, titles: [String], expanded: Bool = false,
                 searching: Bool = false, canCreate: Bool = true) -> ConsoleNativeOutlineGroup<ConsoleNativeOutlineEntry> {
            let key = BotChatKey(roleID: name)
            state.hydrate(roles: [Role(roleId: name, name: name, description: "", status: "available",
                systemPrompt: "", capabilities: [], avatarPath: BuiltinRoleAvatarCatalog.reference(for: avatar),
                createdAt: "", updatedAt: "")])
            let rows = titles.map { title in
                SessionRowModel(session: TaskSession(id: title, title: title, agent: "fixture", roleId: name,
                    sessionKind: .assistantChat, status: .complete, progress: 1, summary: "",
                    replyPreview: "已经整理好这次讨论的要点。", suggestedOptions: nil, suggestedPrompt: nil, activityStatus: nil, updatedAt: "",
                    accent: .cyan, archived: false, pinned: false, sortOrder: 0, capabilities: nil, external: nil))
            }
            let header = ConsoleChatSection.header(state: state, key: key, firstID: rows.first?.id, count: rows.count,
                expanded: expanded, canCreate: canCreate, toggle: searching ? nil : { toggled.append(name) },
                create: { created.append($0) })
            return ConsoleChatSection.group(id: key.outlineID, header: AnyView(header), rows: rows,
                showsAll: false, expanded: expanded, expansionChanged: { _ in }, searching: searching)
        }
        let groups: [ConsoleNativeOutlineGroup<ConsoleNativeOutlineEntry>] = [
            .init(id: "assistant", header: AnyView(ConsolePrimarySectionHeading(title: L10n("BOT"))),
                  isSection: true, showsDisclosureIndicator: false),
            bot("长者", avatar: "elderly-man", titles: ["读书笔记"]),
            bot("CorptieAgent 开发工程师", avatar: "ceramic-robot", titles: ["侧栏分组与交互", "悬浮窗标题布局"], expanded: true),
            bot("梁子", avatar: "ink-boy", titles: []),
            bot("Mac mini 运维工程师", avatar: "pixel-robot", titles: ["巡检"], canCreate: false),
            bot("tim", avatar: "cartoon-dog", titles: [], canCreate: false),
            bot("搜索结果", avatar: "anime-girl", titles: ["匹配会话"], expanded: true, searching: true)
        ]
        let host = NSHostingView(rootView: ConsoleNativeOutline(groups: { groups }) { entry in
            if case .session(let row) = entry {
                let selected = row.id == "侧栏分组与交互"
                ConsoleSidebarSessionRow(row: row, isActive: true, isSelected: selected, select: { _ in },
                    menuContent: { _, _ in EmptyView() })
                    .modifier(ConsoleSessionCardSurface(isSelected: selected))
                    .outlineGroupChild()
            }
        }.background(WorkbenchStyle.sidebarColor))
        let window = NSWindow(contentRect: .init(x: -10000, y: 0, width: 318, height: 400),
                              styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        window.orderBack(nil)
        defer { window.orderOut(nil); window.contentView = nil }
        settle(0.1)
        let outline = try XCTUnwrap(findTable(in: host) as? NSOutlineView)
        XCTAssertEqual(outline.numberOfRows, 10)
        func avatars(_ view: NSView) -> [AnimatedAvatarImage.AspectFillAnimatedImageView] {
            if let avatar = view as? AnimatedAvatarImage.AspectFillAnimatedImageView { return [avatar] }
            return view.subviews.flatMap(avatars)
        }
        for (width, appearance) in [(318, NSAppearance.Name.aqua), (220, .darkAqua)] {
            window.appearance = NSAppearance(named: appearance)
            window.setContentSize(.init(width: CGFloat(width), height: 400))
            host.layoutSubtreeIfNeeded()
            settle(0.05)
            let images = avatars(host)
            XCTAssertEqual(images.filter { abs($0.bounds.width - 22) < 0.5 }.count, 6)
            XCTAssertEqual(images.filter { abs($0.bounds.width - 17) < 0.5 }.count, 3)
            XCTAssertTrue(images.allSatisfy { !$0.animates })
            for index in [1, 2, 5, 6, 7, 8] {
                let cell = try XCTUnwrap(outline.view(atColumn: 0, row: index, makeIfNecessary: false))
                let avatar = try XCTUnwrap(avatars(cell).first)
                XCTAssertTrue(outline.frameOfOutlineCell(atRow: index).isEmpty)
                XCTAssertEqual(avatar.convert(avatar.bounds, to: cell).minX, cell.bounds.minX, accuracy: 0.5)
            }
            XCTAssertEqual(outline.rect(ofRow: 2).minY - outline.rect(ofRow: 1).minY, 35, accuracy: 0.5)
            XCTAssertEqual(outline.rect(ofRow: 6).minY - outline.rect(ofRow: 5).minY, 35, accuracy: 0.5)
            if let path = ProcessInfo.processInfo.environment["CORPTIE_BOT_PREVIEW_\(width)"] {
                let bitmap = try XCTUnwrap(host.bitmapImageRepForCachingDisplay(in: host.bounds))
                host.cacheDisplay(in: host.bounds, to: bitmap)
                try XCTUnwrap(bitmap.representation(using: .png, properties: [:])).write(to: URL(fileURLWithPath: path))
            }
        }
        func click(_ index: Int, fromRight: CGFloat? = nil) throws {
            let view = try XCTUnwrap(outline.view(atColumn: 0, row: index, makeIfNecessary: false))
            let x = fromRight.map { view.bounds.maxX - $0 } ?? 45
            let point = view.convert(CGPoint(x: x, y: view.bounds.midY), to: nil)
            for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
                try sendMouse(type, in: window, at: point)
                settle(0.02)
            }
        }
        try click(1)
        try click(2, fromRight: 38) // title
        try click(2, fromRight: 15) // count switches to new chat
        try click(5) // empty, whole row creates
        try click(5, fromRight: 15) // the same single create action covers the glyph
        try click(6, fromRight: 38) // read-only history
        try click(7) // empty, offline
        try click(7, fromRight: 15)
        try click(8) // pinned open while searching
        try click(8, fromRight: 15) // creating is still independent during search
        XCTAssertEqual(toggled, ["长者", "CorptieAgent 开发工程师", "Mac mini 运维工程师"])
        XCTAssertEqual(created, ["CorptieAgent 开发工程师", "梁子", "梁子", "搜索结果"])
    }

    func testPeerChatAndProjectHeadingsHaveTheSameNativeLeadingEdge() throws {
        _ = NSApplication.shared
        let groups: [ConsoleNativeOutlineGroup<RefreshProbeRow>] = [
            .init(id: "assistant", header: AnyView(ConsolePrimarySectionHeading(title: L10n("BOT"))),
                rows: [.init(id: "chat-row")], isExpanded: true, usesSectionStyle: true,
                allowsCollapse: false, showsDisclosureIndicator: false),
            .init(id: "projects-heading", header: AnyView(ConsolePrimarySectionHeading(title: "项目")),
                isSection: true, showsDisclosureIndicator: false)
        ]
        let host = NSHostingView(rootView: ConsoleNativeOutline(groups: { groups }) { Text($0.id) })
        let window = NSWindow(contentRect: .init(x: 0, y: 0, width: 300, height: 300),
            styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        defer { window.contentView = nil; window.orderOut(nil) }
        settle(0.1)
        let outline = try XCTUnwrap(findTable(in: host) as? NSOutlineView)
        XCTAssertEqual(outline.numberOfRows, 3, "Section styling must keep the chat child visible")
        XCTAssertTrue(outline.frameOfOutlineCell(atRow: 0).isEmpty)
        XCTAssertTrue(outline.frameOfOutlineCell(atRow: 2).isEmpty)
        let chat = try XCTUnwrap(outline.view(atColumn: 0, row: 0, makeIfNecessary: true))
        let projects = try XCTUnwrap(outline.view(atColumn: 0, row: 2, makeIfNecessary: true))
        outline.layoutSubtreeIfNeeded()
        XCTAssertEqual(outline.convert(chat.bounds, from: chat).minX,
            outline.convert(projects.bounds, from: projects).minX, accuracy: 0.5)
    }

    func testLayoutOnlyPresentationDoesNotReconfigureProjectRows() throws {
        _ = NSApplication.shared
        let probe = RefreshProbe()
        func root(_ revision: UInt64, showsAll: Bool = false) -> ConsoleNativeOutline<RefreshProbeRow, Text> {
            ConsoleNativeOutline(groups: {
                [ConsoleNativeOutlineGroup(id: "project", header: AnyView(Text("Project")),
                    rows: (showsAll ? ["session", "older"] : ["session"]).map { RefreshProbeRow(id: $0) }, isExpanded: true)]
            }, presentation: .init(entityRevision: revision, sessionRevision: 1, archiveRevision: 1,
                projectionCount: 1, projectionKey: nil, selectedSessionID: nil, selectedWorkerSessionID: nil,
                selectedProjectID: nil, online: true, language: "en", search: "",
                fullyExpandedProjectIDs: showsAll ? ["project"] : [])) { row in
                probe.configurations += 1
                return Text(row.id)
            }
        }
        let host = NSHostingView(rootView: root(1))
        let window = NSWindow(contentRect: .init(x: 0, y: 0, width: 300, height: 400),
            styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        defer { window.contentView = nil; window.orderOut(nil) }
        settle(0.1)
        let outline = try XCTUnwrap(findTable(in: host))
        _ = outline.view(atColumn: 0, row: 1, makeIfNecessary: true)
        let initial = probe.configurations
        XCTAssertGreaterThan(initial, 0)
        window.setContentSize(.init(width: 360, height: 500))
        host.rootView = root(1)
        settle(0.1)
        XCTAssertEqual(probe.configurations, initial)
        host.rootView = root(2)
        settle(0.1)
        XCTAssertGreaterThan(probe.configurations, initial, "Real data publications must still refresh mounted rows")
        host.rootView = root(2, showsAll: true)
        settle(0.1)
        XCTAssertEqual(outline.numberOfRows, 3, "Show more changes must not be mistaken for layout-only updates")
    }

    // The test runner need not be in front for its real outline and layers to play.
    private final class RunningListWindow: NSWindow {
        override var occlusionState: NSWindow.OcclusionState { .visible }
    }

    func testRunningRingsFollowVisibleRowsAcrossSelectionScrollAndCollapse() throws {
        _ = NSApplication.shared
        let rows = (0..<120).map { index in
            SessionRowModel(session: TaskSession(id: "ring-\(index)", title: "Session \(index)", agent: "Fixture",
                roleId: nil, sessionKind: index == 0 ? .worker : .assistantChat, status: .running, progress: 0,
                summary: "", suggestedOptions: nil, suggestedPrompt: nil, activityStatus: nil, updatedAt: "",
                accent: .cyan, archived: false, pinned: false, sortOrder: 0, capabilities: nil, external: nil))
        }
        var parent = motionTasks(count: 1, session: rows[0].session)[0]
        parent.hierarchy = try childHierarchy([], childCount: 1)
        func list(selected: Int, expanded: Bool = true, active: Bool = true) -> some View {
            let status = ConsoleGroupStatusIndicators(isExpanded: expanded, isProcessing: true,
                                                       hasUnread: false, isActive: active)
            let group = ConsoleNativeOutlineGroup(id: "running", header: AnyView(status), rows: rows,
                isExpanded: expanded, rowTrailingDisclosureIndicator: { $0 === rows[0] }, rowHeight: { _ in 44 })
            return ConsoleNativeOutline(groups: { [group] }) { row in
                ConsoleSidebarSessionRow(row: row, runningChildren: row === rows[0] ? 1 : 0,
                    task: row === rows[0] ? parent : nil, isActive: active, isSelected: row === rows[selected],
                    select: { _ in }, menuContent: { _, _ in EmptyView() })
                    .environmentObject(BackendClient.shared)
            }
        }
        let host = NSHostingView(rootView: list(selected: 0))
        host.sizingOptions = []
        let window = RunningListWindow(contentRect: .init(x: 24, y: 80, width: 296, height: 206),
                                       styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.ignoresMouseEvents = true
        window.animationBehavior = .none
        window.orderBack(nil)
        window.contentView = host
        defer { window.orderOut(nil); window.contentView = nil; window.close() }
        settle(0.15)
        let table = try XCTUnwrap(findTable(in: host))
        func rotations(_ view: NSView) -> [CALayer] {
            let local = (view.layer?.sublayers ?? []).filter { $0.animation(forKey: "runningRotation") != nil }
            return local + view.subviews.flatMap { rotations($0) }
        }
        func rings(_ row: Int) throws -> [CALayer] {
            rotations(try XCTUnwrap(table.view(atColumn: 0, row: row, makeIfNecessary: false)))
        }
        XCTAssertEqual(table.numberOfRows, rows.count + 1)
        XCTAssertTrue(window.isVisible)
        XCTAssertFalse(window.isKeyWindow)
        if NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
            XCTAssertTrue(rotations(table).isEmpty)
            return
        }
        XCTAssertEqual(try rings(1).count, 2, "Running parent and child summary")
        let unselected = try XCTUnwrap(rings(2).first)
        for selected in [1, 2, 0] {
            host.rootView = list(selected: selected)
            settle(0.06)
            XCTAssertEqual(try rings(1).count, 2)
            XCTAssertTrue(try rings(2).first === unselected)
            let before = try XCTUnwrap(unselected.presentation()?.transform)
            settle(0.10)
            let after = try XCTUnwrap(unselected.presentation()?.transform)
            XCTAssertGreaterThan(abs(atan2(after.m12, after.m11) - atan2(before.m12, before.m11)), 0.1)
        }
        var scrollCosts = [Double]()
        for index in 6...26 {
            let start = CACurrentMediaTime()
            table.scrollRowToVisible(index)
            window.layoutIfNeeded()
            window.displayIfNeeded()
            CATransaction.flush()
            scrollCosts.append((CACurrentMediaTime() - start) * 1000)
            settle(0.016)
        }
        let median = scrollCosts.sorted()[scrollCosts.count / 2]
        print("Running rings: \(rows.count) rows, scroll + layout median \(median) ms, app active \(NSApp.isActive)")
        for index in [26, 60, 119, 2] {
            table.scrollRowToVisible(index)
            settle(0.08)
            XCTAssertEqual(try rings(index).count, 1)
            XCTAssertLessThanOrEqual(rotations(table).count, table.rows(in: table.visibleRect).length + 1)
        }
        table.scrollRowToVisible(0)
        settle(0.06)
        host.rootView = list(selected: 1, active: false)
        settle(0.06)
        XCTAssertTrue(rotations(table).isEmpty)
        host.rootView = list(selected: 1, expanded: false)
        settle(0.35)
        XCTAssertEqual(table.numberOfRows, 1)
        XCTAssertEqual(try rings(0).count, 1)
        host.rootView = list(selected: 1, expanded: false, active: false)
        settle(0.05)
        XCTAssertTrue(rotations(table).isEmpty)
        host.rootView = list(selected: 1)
        settle(0.35)
        XCTAssertTrue(try rings(0).isEmpty)
        XCTAssertEqual(try rings(1).count, 2)
        var finished = rows[1].session
        finished.executionStatus = "complete"
        rows[1].apply(.init(sessionID: finished.id, changedFields: .status, session: finished))
        settle(0.06)
        XCTAssertTrue(try rings(2).isEmpty)
        XCTAssertEqual(try rings(3).count, 1)
    }

    func testRunningProjectTitlesSurviveNativeOutlineScrollingAndResize() throws {
        _ = NSApplication.shared
        let device = ProjectTitleDevice(id: "remote", icon: .mac, name: "Remote Mac")
        let groups = (0..<80).map { index -> ConsoleNativeOutlineGroup<RefreshProbeRow> in
            let project = Project(maintenanceBranch: "main", maintenanceBranchIsMain: false,
                id: "project:\(index)", workspaceId: "workspace:test", name: "生产流程识别-factory-process-recognition-\(index)",
                description: "", status: "active", profile: "general", tags: [],
                createdAt: "", updatedAt: "")
            let header = ConsoleProjectOutlineHeader(project: project, device: index.isMultiple(of: 2) ? device : nil,
                isExpanded: true, isSelected: false, isWorking: true, hasUnread: false, toggleExpanded: {}, createTask: {})
            return .init(id: project.id, header: AnyView(header.background(Color.white)),
                         showsDisclosureIndicator: false, headerHeight: 35)
        }
        let host = NSHostingView(rootView: ConsoleNativeOutline(groups: { groups }) { Text($0.id) })
        host.sizingOptions = []
        let window = NSWindow(contentRect: .init(x: -10000, y: 0, width: 320, height: 175),
                              styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        window.orderBack(nil)
        defer { window.orderOut(nil); window.contentView = nil; window.close() }
        settle(0.05)
        let outline = try XCTUnwrap(findTable(in: host))
        for (row, width) in [(0, 320), (79, 288), (40, 300), (0, 280)] {
            window.setContentSize(.init(width: CGFloat(width), height: 175))
            host.layoutSubtreeIfNeeded()
            outline.scrollRowToVisible(row)
            settle(0.04)
            let cell = try XCTUnwrap(outline.view(atColumn: 0, row: row, makeIfNecessary: false))
            let image = try XCTUnwrap(cell.bitmapImageRepForCachingDisplay(in: cell.bounds))
            cell.cacheDisplay(in: cell.bounds, to: image)
            let scale = CGFloat(image.pixelsWide) / cell.bounds.width
            let start = ProjectOutlineMetrics.headerIconSize + ProjectOutlineMetrics.headerTitleSpacing
            let ink = (Int((start + 2) * scale)..<Int((start + 46) * scale)).filter { x in
                guard let c = image.colorAt(x: x, y: image.pixelsHigh / 2)?.usingColorSpace(.sRGB) else { return false }
                return max(c.redComponent, c.greenComponent, c.blueComponent) - min(c.redComponent, c.greenComponent, c.blueComponent) > 0.15
            }
            XCTAssertGreaterThan(ink.count, 4, "No colored name in recycled row \(row) at \(width) pt")
        }
    }

    func testRapidDeviceChangesKeepOnlyTheLastSelectionInTheOutline() throws {
        _ = NSApplication.shared
        func root(_ devices: [String]) -> ConsoleNativeOutline<RefreshProbeRow, Text> {
            ConsoleNativeOutline(groups: {
                devices.map { id in
                    ConsoleNativeOutlineGroup(id: id, header: AnyView(Text(id)),
                        rows: [RefreshProbeRow(id: id + "-session")], isExpanded: true)
                }
            }, presentation: .init(entityRevision: 1, sessionRevision: 1, archiveRevision: 1,
                projectionCount: 1, projectionKey: nil, selectedSessionID: nil, selectedWorkerSessionID: nil,
                selectedProjectID: nil, online: true, language: "en", search: "",
                fullyExpandedProjectIDs: [], deviceSelection: Set(devices))) { Text($0.id) }
        }
        let host = NSHostingView(rootView: root(["local", "a", "b"]))
        let window = NSWindow(contentRect: .init(x: -10000, y: -10000, width: 300, height: 400),
            styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        window.orderBack(nil)
        defer { window.orderOut(nil); window.contentView = nil; window.close() }
        settle(0.1)
        let outline = try XCTUnwrap(findTable(in: host) as? NSOutlineView)
        XCTAssertEqual(outline.numberOfRows, 6)
        let lastProject = try XCTUnwrap(outline.item(atRow: 4))
        for devices in [["a", "b"], ["local", "b"], ["b"]] {
            host.rootView = root(devices)
            settle(0.04)
            XCTAssertEqual(outline.numberOfRows, devices.count * 2)
        }
        settle(0.25)
        XCTAssertEqual(outline.row(forItem: lastProject), 0)
        XCTAssertEqual(outline.numberOfRows, 2)
    }

    func testSubtaskDisclosureKeepsOtherProjectsOutOfTheAnimationAndLongChildrenVirtualized() throws {
        _ = NSApplication.shared
        let state = State(), session = try motionSession()
        state.expanded = true
        let window = NSWindow(contentRect: .init(x: 0, y: 0, width: 300, height: 600),
                              styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        let host = NSHostingView(rootView: NativeSurface(state: state,
            tasks: motionTasks(count: 1_001, session: session), session: session, nested: true))
        window.contentView = host
        window.orderBack(nil)
        defer { window.orderOut(nil); window.contentView = nil }
        settle(0.15)
        let outline = try XCTUnwrap(findTable(in: host) as? NSOutlineView)
        XCTAssertEqual(outline.numberOfRows, 3)
        let next = try XCTUnwrap(outline.rowView(atRow: 2, makeIfNecessary: true))
        let initialY = next.frame.minY
        let parent = try XCTUnwrap(outline.item(atRow: 1))
        let parentRow = try XCTUnwrap(outline.rowView(atRow: 1, makeIfNecessary: true))
        XCTAssertFalse(parentRow.subviews.contains { $0.identifier == NSOutlineView.disclosureButtonIdentifier && !$0.isHidden })
        XCTAssertTrue(outline.frameOfOutlineCell(atRow: 1).isEmpty, "The left disclosure is hidden when a row supplies its trailing toggle")
        let viewportY = outline.visibleRect.minY
        state.taskExpanded = true
        XCTAssertLessThanOrEqual(motionPositions(next).count, 2)
        XCTAssertEqual(outline.visibleRect.minY, viewportY, accuracy: 1)
        XCTAssertTrue(state.taskExpanded)
        XCTAssertEqual(outline.numberOfRows, 1_003)
        XCTAssertEqual(outline.rect(ofRow: 1).height, 44, accuracy: 0.5)
        XCTAssertEqual(outline.rect(ofRow: 2).height, 30, accuracy: 0.5)
        let parentCell = try XCTUnwrap(outline.view(atColumn: 0, row: 1, makeIfNecessary: true))
        let childCell = try XCTUnwrap(outline.view(atColumn: 0, row: 2, makeIfNecessary: true))
        let header = try XCTUnwrap(outline.view(atColumn: 0, row: 0, makeIfNecessary: true))
        XCTAssertEqual(outline.convert(header.bounds, from: header).minX,
            outline.convert(parentCell.bounds, from: parentCell).minX, accuracy: 0.5)
        let indent = outline.convert(childCell.bounds, from: childCell).minX
            - outline.convert(parentCell.bounds, from: parentCell).minX
        XCTAssertEqual(indent, 0, accuracy: 0.5)
        let reads = state.childReads
        XCTAssertLessThan(state.mounted.count, 100)
        state.taskExpanded = false
        XCTAssertLessThanOrEqual(motionPositions(next).count, 2)
        XCTAssertEqual(outline.visibleRect.minY, viewportY, accuracy: 1)
        XCTAssertFalse(state.taskExpanded)
        XCTAssertEqual(state.childReads, reads, "Disclosure must reuse prepared children, not reread them")
        XCTAssertEqual(next.frame.minY, initialY, accuracy: 1)
        XCTAssertEqual(outline.numberOfRows, 3)
    }

    func testNativeListLimitsPreviewVirtualizesFullListAndRestoresAfterRapidToggles() throws {
        _ = NSApplication.shared
        let state = State(), session = try motionSession()
        let window = NSWindow(contentRect: .init(x: 0, y: 0, width: 300, height: 600),
            styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        let host = NSHostingView(rootView: NativeSurface(state: state,
            tasks: motionTasks(count: 1_000, session: session), session: session))
        window.contentView = host
        window.orderBack(nil)
        defer { window.orderOut(nil); window.contentView = nil }
        settle(0.15)
        let table = try XCTUnwrap(findTable(in: host))
        let nativeOutline = try XCTUnwrap(table as? NSOutlineView)
        XCTAssertTrue(nativeOutline.frameOfOutlineCell(atRow: 0).isEmpty)
        XCTAssertEqual(table.numberOfRows, 2)
        let nextRow = try XCTUnwrap(table.rowView(atRow: 1, makeIfNecessary: true))
        let collapsedY = nextRow.frame.minY
        state.expanded = true
        let expanding = motionPositions(nextRow)
        XCTAssertGreaterThan(expanding.count, 2, "Expansion must visibly interpolate, not jump in one update")
        XCTAssertGreaterThan(nextRow.frame.minY, collapsedY + 100)
        XCTAssertEqual(table.numberOfRows, 7, "Only the five preview tasks enter the native list")
        XCTAssertLessThanOrEqual(state.mounted.count, 5)
        state.expanded = false
        let collapsing = motionPositions(nextRow)
        XCTAssertGreaterThan(collapsing.count, 2, "Collapse must move following rows continuously")
        XCTAssertEqual(nextRow.frame.minY, collapsedY, accuracy: 1)
        state.expanded = true
        settle(0.35)
        state.showsAll = true
        settle(0.2)
        XCTAssertEqual(table.numberOfRows, 1_002)
        XCTAssertLessThan(state.mounted.count, 100, "The native list must mount a viewport, not all 1,000 task rows")
        table.scrollRowToVisible(1_000)
        settle(0.15)
        XCTAssertNotNil(table.rowView(atRow: 1_000, makeIfNecessary: false))
        XCTAssertTrue(state.mounted.contains("task:999"), "A reused native cell must display the new task identity")
        for _ in 0..<7 {
            state.expanded.toggle()
            settle(0.025)
        }
        settle(0.35)
        XCTAssertFalse(state.expanded)
        XCTAssertEqual(table.numberOfRows, 2)
        XCTAssertLessThanOrEqual(table.enclosingScrollView?.contentView.bounds.minY ?? 0, 1,
            "Collapsing a long scrolled group must clamp the scroll position")
        state.allowsCollapse = false
        state.expanded = true
        settle(0.35)
        let outline = try XCTUnwrap(table as? NSOutlineView)
        let item = try XCTUnwrap(outline.item(atRow: 0))
        XCTAssertNotNil(outline.rowView(atRow: 0, makeIfNecessary: false),
                        "Reopening the list must keep the first project in view")
        outline.collapseItem(item)
        XCTAssertTrue(outline.isItemExpanded(item), "Search-forced expansion must also apply to native disclosure controls")
    }

    private func motionPositions(_ view: NSView) -> [CGFloat] {
        var positions: [CGFloat] = []
        let end = Date().addingTimeInterval(0.4)
        while Date() < end {
            settle(0.005)
            let y = view.layer?.presentation()?.frame.minY ?? view.frame.minY
            if positions.last.map({ abs($0 - y) > 0.1 }) ?? true { positions.append(y) }
        }
        return positions
    }

    private func findTable(in view: NSView) -> NSTableView? {
        if let table = view as? NSTableView { return table }
        return view.subviews.lazy.compactMap { self.findTable(in: $0) }.first
    }

    private func settle(_ duration: TimeInterval) {
        RunLoop.main.run(until: Date().addingTimeInterval(duration))
    }

    private func motionSession() throws -> TaskSession {
        try JSONDecoder().decode(TaskSession.self, from: Data("""
        {"id":"session:motion","title":"会话","agent":"codex","agentId":"role:motion",
         "status":"running","progress":0,"summary":"","updatedAt":"2026-10-31T00:00:00Z","accent":"cyan",
         "external":{"provider":"codex-app-server","currentModel":"model-v1"}}
        """.utf8))
    }

    private func motionTasks(count: Int, session: TaskSession) -> [CorptieWorkerSession] {
        (0..<count).map { index in
            CorptieWorkerSession(id: "task:\(index)", projectId: "project:motion", title: "Task \(index) with a long title",
                  lifecycleState: "in_progress",
                mainRoleId: "role:motion", currentSessionId: session.id, executionStatus: "idle",
                acceptanceAssessment: nil, completionSuggestion: nil, createdAt: "", updatedAt: "")
        }
    }

    func testDefaultPreviewUsesPreparedFiveRootsAcrossRepeatedProjectToggles() async throws {
        let suite = "ConsoleProjectOutlineDisclosureTests.preview.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let preferences = ConsoleOutlineExpansionPreferences(defaults: defaults)
        let session = try motionSession(), store = ConsoleOutlineProjectionStore()
        let key = ConsoleOutlineProjectionKey(entityRevision: 1, sessionRevision: 1, search: "", sort: .standard,
            expandedWorkerSessionIDs: ["task:0"])
        var tasks = motionTasks(count: 1_000, session: session)
        var child = tasks.removeLast()
        child.parentWorkerSessionId = tasks[0].id
        tasks.insert(child, at: 1)
        await store.prepare(key: key, tasks: tasks, projects: [], sessions: [])
        for _ in 0..<20 {
            preferences.toggleProject(projectID: "project:motion")
            await store.prepare(key: key, tasks: tasks, projects: [], sessions: [])
            let rows = try XCTUnwrap(store.prepared.projectRowsByProjectID["project:motion"])
            XCTAssertEqual(rows.rootCount, 999)
            XCTAssertEqual(rows.rows(showsAll: false).map(\.id), ["task:0", "task:999", "task:1", "task:2", "task:3", "task:4"])
            XCTAssertEqual(rows.rows(showsAll: true).count, 1_000)
        }
        XCTAssertEqual(store.computationCount, 1)
        XCTAssertFalse(store.lastComputationUsedMainThread)
    }

    func testProjectChatEntryOpensWithoutHoverAndHeaderUsesSessionTitle() throws {
        _ = NSApplication.shared
        var session = try motionSession()
        session.sessionKind = .projectChat; session.workerSessionId = nil; session.projectId = "project:motion"
        let row = SessionRowModel(session: session)
        var opens = 0
        let host = NSHostingView(rootView: ConsoleProjectChatRowContent(row: row, isSelected: false) { opens += 1 }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .modifier(ConsoleSessionCardSurface(isSelected: false)))
        let window = NSWindow(contentRect: .init(x: 0, y: 0, width: 280, height: 60),
            styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host; window.orderBack(nil)
        defer { window.orderOut(nil); window.contentView = nil }
        settle(0.05)
        let inset = ConsoleSessionItemLayout.cardVerticalInset
        for (y, expectedOpens) in [(CGFloat(30), 1), (inset + 0.5, 2), (inset - 0.5, 2)] {
            let point = CGPoint(x: 90, y: y)
            for kind in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
                try sendMouse(kind, in: window, at: point)
            }
            settle(0.05)
            XCTAssertEqual(opens, expectedOpens, "Click at y=\(y)")
        }
        XCTAssertEqual(SessionConversationHeaderSurface.displayTitle(session: session), session.title)
        session.sessionKind = .worker
        XCTAssertEqual(SessionConversationHeaderSurface.displayTitle(session: session), session.title)
    }

    func testManualProjectOrderRestoresAfterRecreatingStoreAndInitialEmptyInventory() async throws {
        let suite = "ConsoleProjectOutlineDisclosureTests.projectOrder.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        func project(_ id: String) -> Project {
            Project(id: id, workspaceId: "workspace:test", name: id, description: "", status: "active",
                profile: "", tags: [], createdAt: "", updatedAt: "")
        }
        let projects = [project("project:a"), project("project:b"), project("project:c")]
        let store = ConsoleOutlineProjectionStore(defaults: defaults)
        await store.prepare(key: .init(entityRevision: 1, sessionRevision: 0, search: "", sort: .standard),
            tasks: [], projects: projects, sessions: [])
        XCTAssertTrue(store.moveProject("project:c", relativeTo: "project:a", after: false))
        let restored = ConsoleOutlineProjectionStore(defaults: try XCTUnwrap(UserDefaults(suiteName: suite)))
        await restored.prepare(key: .init(entityRevision: 0, sessionRevision: 0, search: "", sort: .standard),
            tasks: [], projects: [], sessions: [])
        await restored.prepare(key: .init(entityRevision: 1, sessionRevision: 0, search: "", sort: .name),
            tasks: [], projects: projects, sessions: [])
        XCTAssertEqual(restored.prepared.projects.map(\.id), ["project:c", "project:a", "project:b"])
        await restored.prepare(key: .init(entityRevision: 2, sessionRevision: 0, search: "", sort: .updated),
            tasks: [], projects: [project("project:new"), projects[1], projects[0]], sessions: [])
        XCTAssertEqual(restored.prepared.projects.map(\.id), ["project:a", "project:b", "project:new"])
        XCTAssertTrue(restored.moveProject("project:new", relativeTo: "project:a", after: false))
        let again = ConsoleOutlineProjectionStore(defaults: defaults)
        await again.prepare(key: .init(entityRevision: 3, sessionRevision: 0, search: "", sort: .standard),
            tasks: [], projects: [projects[0], projects[1], project("project:new")], sessions: [])
        XCTAssertEqual(again.prepared.projects.map(\.id), ["project:new", "project:a", "project:b"])
    }

    func testManualProjectOrderSurvivesRefreshAndInFlightPreparationWithoutRebuildingTasks() async throws {
        let session = try motionSession(), store = ConsoleOutlineProjectionStore()
        func project(_ id: String) -> Project {
            Project(id: id, workspaceId: "workspace:test", name: id, description: "", status: "active",
                profile: "", tags: [], createdAt: "", updatedAt: "")
        }
        let projects = [project("project:motion"), project("project:b"), project("project:c")]
        let tasks = motionTasks(count: 1_000, session: session)
        func key(_ revision: UInt64) -> ConsoleOutlineProjectionKey {
            .init(entityRevision: revision, sessionRevision: 0, search: "", sort: .name)
        }
        await store.prepare(key: key(1), tasks: tasks, projects: projects, sessions: [])
        let count = store.computationCount
        let revision = store.prepared.projectRowsByProjectID[projects[0].id]?.structureRevision
        XCTAssertTrue(store.moveProject(projects[2].id, relativeTo: projects[0].id, after: false))
        XCTAssertEqual(store.prepared.projects.map(\.id), [projects[2].id, projects[0].id, projects[1].id])
        XCTAssertEqual(store.computationCount, count)
        XCTAssertEqual(store.prepared.projectRowsByProjectID[projects[0].id]?.structureRevision, revision)
        XCTAssertFalse(store.moveProject("missing", relativeTo: projects[0].id, after: false))
        XCTAssertFalse(store.moveProject(projects[0].id, relativeTo: projects[0].id, after: false))
        let pending = Task { await store.prepare(key: key(2), tasks: tasks, projects: projects.reversed(), sessions: []) }
        while store.requestedKey != key(2) { await Task.yield() }
        XCTAssertTrue(store.moveProject(projects[2].id, relativeTo: projects[1].id, after: true))
        await pending.value
        XCTAssertEqual(store.prepared.projects.map(\.id), projects.map(\.id))
        XCTAssertEqual(store.prepared.projectRowsByProjectID[projects[0].id]?.structureRevision, revision)
        await store.prepare(key: key(3), tasks: tasks, projects: projects.reversed(), sessions: [])
        XCTAssertEqual(store.prepared.projects.map(\.id), projects.map(\.id))
    }

    func testSortModesAndActivityKeepProjectPositionsWhileOrderingTasks() async throws {
        let session = try motionSession(), store = ConsoleOutlineProjectionStore()
        func project(_ id: String, _ name: String) -> Project {
            Project(id: id, workspaceId: "workspace:test", name: name, description: "", status: "active",
                profile: "", tags: [], createdAt: "2026-01-01", updatedAt: "2026-01-01")
        }
        let first = project("project:motion", "Zulu"), second = project("project:other", "Alpha")
        let added = project("project:new", "Aardvark")
        let base = motionTasks(count: 2, session: session)
        var tasks = base
        tasks[0].title = "Zulu"; tasks[1].title = "Alpha"
        tasks[0].updatedAt = "2026-01-02"; tasks[1].updatedAt = "2026-01-01"
        func prepare(_ revision: UInt64, _ sort: ProjectOutlineSort, _ projects: [Project], sessions: [TaskSession] = []) async {
            await store.prepare(key: .init(entityRevision: revision, sessionRevision: revision, search: "", sort: sort),
                tasks: tasks, projects: projects, sessions: sessions)
        }
        await prepare(1, .standard, [first, second])
        XCTAssertEqual(store.prepared.projects.map(\.id), [first.id, second.id])
        await prepare(2, .name, [second, first])
        XCTAssertEqual(store.prepared.projects.map(\.id), [first.id, second.id])
        XCTAssertEqual(store.prepared.projectRowsByProjectID[first.id]?.allRows.map(\.id), [tasks[1].id, tasks[0].id])
        var active = session
        active.workerSessionId = tasks[1].id; active.projectId = second.id
        active.lastMessageAt = "2026-12-01"
        active.sortAt = active.lastMessageAt
        await prepare(3, .updated, [second, first], sessions: [active])
        XCTAssertEqual(store.prepared.projects.map(\.id), [first.id, second.id])
        XCTAssertEqual(store.prepared.projectRowsByProjectID[first.id]?.allRows.map(\.id), [tasks[1].id, tasks[0].id])
        await prepare(4, .name, [added, second, first])
        XCTAssertEqual(store.prepared.projects.map(\.id), [first.id, second.id, added.id])
        await prepare(5, .updated, [added, second])
        XCTAssertEqual(store.prepared.projects.map(\.id), [second.id, added.id])
    }

    func testBackgroundPreparationReusesOtherProjectsAndDiscardsSupersededRequests() async throws {
        let session = try motionSession(), store = ConsoleOutlineProjectionStore()
        var tasks = motionTasks(count: 300, session: session)
        var other = motionTasks(count: 1, session: session)[0]
        other.projectId = "project:other"
        // Different IDs across the two Projects are required by the inventory contract.
        other = CorptieWorkerSession(id: "task:other", projectId: other.projectId, title: "Other",
             lifecycleState: "todo", mainRoleId: nil,
            currentSessionId: nil, executionStatus: nil, createdAt: "", updatedAt: "")
        tasks.append(other)
        func key(_ revision: UInt64, sort: ProjectOutlineSort = .standard) -> ConsoleOutlineProjectionKey {
            .init(entityRevision: revision, sessionRevision: 0, search: "", sort: sort)
        }
        await store.prepare(key: key(1), tasks: tasks, projects: [], sessions: [])
        XCTAssertFalse(store.lastComputationUsedMainThread)
        let structureRevision = store.prepared.projectRowsByProjectID["project:motion"]?.structureRevision
        tasks[0].coordinationEnabled = true
        await store.prepare(key: key(2), tasks: tasks, projects: [], sessions: [])
        XCTAssertTrue(store.rebuiltProjectIDs.isEmpty)
        XCTAssertEqual(store.prepared.projectRowsByProjectID["project:motion"]?.structureRevision, structureRevision)
        XCTAssertEqual(store.prepared.projectRowsByProjectID["project:motion"]?.allRows.first?.coordinationEnabled, tasks[0].coordinationEnabled)
        await store.prepare(key: key(3, sort: .name), tasks: tasks, projects: [], sessions: [])
        tasks[0].title = "ZZZ"
        await store.prepare(key: key(4, sort: .name), tasks: tasks, projects: [], sessions: [])
        XCTAssertEqual(store.rebuiltProjectIDs, ["project:motion"])
        let large = motionTasks(count: 10_000, session: session)
        let pending = Task { await store.prepare(key: key(5), tasks: large, projects: [], sessions: []) }
        for _ in 0..<1_000 {
            if store.requestedKey == key(5) { break }
            await Task.yield()
        }
        XCTAssertEqual(store.requestedKey, key(5))
        await store.prepare(key: key(4, sort: .name), tasks: tasks, projects: [], sessions: [])
        await pending.value
        XCTAssertEqual(store.preparedKey, key(4, sort: .name), "Returning to an already prepared view must cancel a pending replacement")
        XCTAssertEqual(store.prepared.projectRowsByProjectID["project:motion"]?.allRows.count, 300)
    }

    func testChangingOneProjectDoesNotInvalidateOtherProjectOrChatObservers() throws {
        let suite = "ConsoleProjectOutlineDisclosureTests.isolation.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let preferences = ConsoleOutlineExpansionPreferences(defaults: defaults)
        let selected = BodyCounts(), sibling = BodyCounts(), chat = BodyCounts()
        withObservationTracking { _ = preferences.isProjectExpanded("project:a") }
            onChange: { MainActor.assumeIsolated { selected.root += 1 } }
        withObservationTracking { _ = preferences.isProjectExpanded("project:b") }
            onChange: { MainActor.assumeIsolated { sibling.root += 1 } }
        withObservationTracking { _ = preferences.isAssistantCollapsed }
            onChange: { MainActor.assumeIsolated { chat.root += 1 } }
        preferences.setProjectExpanded(true, projectID: "project:a")
        XCTAssertEqual(selected.root, 1)
        XCTAssertEqual(sibling.root, 0)
        XCTAssertEqual(chat.root, 0)
        XCTAssertTrue(preferences.isProjectExpanded("project:a"))
        XCTAssertFalse(preferences.isProjectExpanded("project:b"))
        let restored = ConsoleOutlineExpansionPreferences(defaults: defaults)
        XCTAssertTrue(restored.isProjectExpanded("project:a"))
        preferences.removeProject("project:a")
        XCTAssertFalse(preferences.isProjectExpanded("project:a"))
    }
}
