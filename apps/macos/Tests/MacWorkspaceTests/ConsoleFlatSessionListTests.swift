import AppKit
import Combine
import CorptieClientCore
import SwiftUI
import XCTest
@testable import CorptieMac

@MainActor
final class ConsoleFlatSessionListTests: XCTestCase {
    func testRecentProjectRowsInterleaveDiscussionAndTasksBySortTime() throws {
        let project = Project(id: "p", workspaceId: "w", name: "P", description: "", status: "active",
            profile: "", tags: [], contributorRoleIds: [], createdAt: "", updatedAt: "")
        func task(_ id: String) -> ConsoleNativeOutlineEntry {
            .task(CorptieWorkerSession(id: id, projectId: "p", title: id,
                lifecycleState: "in_progress", mainRoleId: nil, currentSessionId: nil, executionStatus: nil,
                acceptanceAssessment: nil, completionSuggestion: nil, createdAt: "", updatedAt: "2099-01-01"))
        }
        var discussion = try session("discussion", projectID: project.id)
        discussion.lastMessageAt = "2026-12-02"
        discussion.sortAt = discussion.lastMessageAt
        let rows: [ConsoleNativeOutlineEntry] = [.projectChat(project), task("older"), task("newer")]
        let activity = ["older": "2026-12-01", "newer": "2026-12-03"]
        XCTAssertEqual(ConsoleNativeOutlineEntry.sortedRoots(rows, by: .updated, taskActivity: activity) { _ in discussion }.map(\.id),
                       ["task:newer", "project-chat:p", "task:older"])
        let title = L10n("Project Chat")
        let peers: [ConsoleNativeOutlineEntry] = [task(title + " B"), .projectChat(project), task("")]
        XCTAssertEqual(ConsoleNativeOutlineEntry.sortedRoots(peers, by: .name, taskActivity: [:]) { _ in nil }.map(\.id),
                       ["task:", "project-chat:p", "task:" + title + " B"])
        XCTAssertEqual(ConsoleNativeOutlineEntry.sortedRoots(peers, by: .standard, taskActivity: [:]) { _ in nil }.map(\.id),
                       peers.map(\.id))
    }

    func testSessionRowsChooseLayoutFromKindAndVisibleProject() {
        XCTAssertEqual(ConsoleSessionItemLayout.resolve(kind: .assistantChat, showsProject: false), .chat)
        XCTAssertEqual(ConsoleSessionItemLayout.resolve(kind: .projectChat, showsProject: false), .compact)
        XCTAssertEqual(ConsoleSessionItemLayout.resolve(kind: .projectChat, showsProject: true), .projectDiscussion)
        XCTAssertEqual(ConsoleSessionItemLayout.resolve(kind: .projectChat, showsProject: true, discussionBranch: "main"), .listedTask)
        XCTAssertEqual(ConsoleSessionItemLayout.resolve(kind: .worker, showsProject: false), .groupedTask)
        XCTAssertEqual(ConsoleSessionItemLayout.resolve(kind: .worker, showsProject: true), .listedTask)
    }

    func testSharedChatSectionKeepsGeometryAndProjectSubtitleHeight() throws {
        _ = NSApplication.shared
        let chats = try (0..<8).map { SessionRowModel(session: try session("chat-\($0)")) }
        let project = SessionRowModel(session: try session("worker", projectID: "project", workerSessionID: "task"))
        func bot(_ id: String, all: Bool = false, expanded: Bool = true, searching: Bool = false)
            -> ConsoleNativeOutlineGroup<ConsoleNativeOutlineEntry> {
            ConsoleChatSection.group(id: id, header: AnyView(Text(id)), rows: chats, showsAll: all,
                expanded: expanded, expansionChanged: { _ in }, searching: searching)
        }
        let collapsed = bot("bot:a")
        let expanded = bot("bot:a", all: true)
        XCTAssertEqual(collapsed.rows.count, 6)
        XCTAssertEqual(expanded.rows.count, 9)
        XCTAssertEqual(collapsed.rows.last?.id, expanded.rows.last?.id)
        XCTAssertEqual(collapsed.chatPreviewExpanded, false)
        XCTAssertEqual(expanded.chatPreviewExpanded, true)
        XCTAssertFalse(bot("bot:b", expanded: false).isExpanded)
        XCTAssertNotEqual(collapsed.rows.last?.id, bot("bot:b").rows.last?.id)
        XCTAssertEqual(bot("bot:b", searching: true).rows.count, chats.count)
        let projects = ConsoleNativeOutlineGroup(id: "projects-heading", header: AnyView(Text("项目")),
            rows: [ConsoleNativeOutlineEntry.session(project)], isExpanded: true,
            usesSectionStyle: true, allowsCollapse: false, showsDisclosureIndicator: false,
            rowHeight: { _ in ConsoleSessionItemLayout.listedTask.height })
        let host = NSHostingView(rootView: ConsoleNativeOutline(groups: { [collapsed, projects] }) { Text($0.id) })
        let window = NSWindow(contentRect: .init(x: -10000, y: -10000, width: 300, height: 500),
            styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false; window.contentView = host
        defer { window.contentView = nil; window.orderOut(nil) }
        host.layoutSubtreeIfNeeded()
        RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.1))
        func find(_ view: NSView) -> NSOutlineView? {
            if let outline = view as? NSOutlineView { return outline }
            return view.subviews.lazy.compactMap { find($0) }.first
        }
        let outline = try XCTUnwrap(find(host))
        XCTAssertEqual(outline.numberOfRows, 9)
        let chatRowHeight = ConsoleSessionItemLayout.chat.height + 2 * ConsoleSessionItemLayout.cardVerticalInset
        XCTAssertEqual(outline.rect(ofRow: 1).height, chatRowHeight + outline.intercellSpacing.height)
        XCTAssertEqual(outline.rect(ofRow: 8).height, ConsoleSessionItemLayout.listedTask.height + outline.intercellSpacing.height)
        let chatHeader = try XCTUnwrap(outline.view(atColumn: 0, row: 0, makeIfNecessary: true))
        let chatRow = try XCTUnwrap(outline.view(atColumn: 0, row: 1, makeIfNecessary: true))
        XCTAssertEqual(chatHeader.frame.minX, chatRow.frame.minX, accuracy: 0.5,
                       "The BOT avatar column and the session guide share the same native gutter")
        let groupedProjects = ConsoleNativeOutlineGroup<ConsoleNativeOutlineEntry>(id: "projects-heading",
            header: AnyView(Text("项目")), isSection: true, showsDisclosureIndicator: false)
        let groupedChats = bot("bot:a")
        let groupedHost = NSHostingView(rootView: ConsoleNativeOutline(groups: { [groupedChats, groupedProjects] }) { Text($0.id) })
        let groupedWindow = NSWindow(contentRect: .init(x: -10000, y: -10000, width: 300, height: 500),
            styleMask: [.borderless], backing: .buffered, defer: false)
        groupedWindow.isReleasedWhenClosed = false; groupedWindow.contentView = groupedHost
        defer { groupedWindow.contentView = nil; groupedWindow.orderOut(nil) }
        groupedHost.layoutSubtreeIfNeeded()
        RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.1))
        let groupedOutline = try XCTUnwrap(find(groupedHost))
        let groupedHeader = try XCTUnwrap(groupedOutline.view(atColumn: 0, row: 0, makeIfNecessary: true))
        let groupedRow = try XCTUnwrap(groupedOutline.view(atColumn: 0, row: 1, makeIfNecessary: true))
        XCTAssertEqual(chatRow.frame.minX - chatHeader.frame.minX,
            groupedRow.frame.minX - groupedHeader.frame.minX, accuracy: 0.5)
        XCTAssertEqual(groupedOutline.rect(ofRow: 1).height, chatRowHeight + groupedOutline.intercellSpacing.height)
        XCTAssertEqual(groupedOutline.rect(ofRow: 6).height, ConsoleChatSection.rowHeight + groupedOutline.intercellSpacing.height)
        XCTAssertEqual(outline.rect(ofRow: 0).height, 35 + outline.intercellSpacing.height)
        for width: CGFloat in [220, 420, 300] {
            groupedWindow.setContentSize(NSSize(width: width, height: 500))
            groupedHost.layoutSubtreeIfNeeded()
            RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.03))
            let clip = try XCTUnwrap(groupedOutline.enclosingScrollView?.contentView)
            let cell = groupedOutline.frameOfCell(atColumn: 0, row: 1)
            XCTAssertEqual(clip.bounds.width, width, accuracy: 1)
            XCTAssertLessThanOrEqual(clip.documentVisibleRect.maxX - cell.maxX, 20,
                "The session column must follow the viewport at width \(width)")
        }
    }

    func testBotAndProjectRowsObserveIdentityAndOnlyTheirOwnExecution() throws {
        let state = AppStateStore()
        let catalog = ProviderCatalogStore(baseURL: URL(fileURLWithPath: "/"), publishError: { _ in })
        var chat = try session("chat")
        chat.executionTurn = try JSONDecoder().decode(ConversationExecutionTurn.self,
            from: Data(#"{"turnId":"turn","bindingId":"bound","status":"running"}"#.utf8))
        let key = ConsoleRowPresentation.Key(chat)
        XCTAssertEqual(key.identity.provider, chat.agent)
        let project = try session("project-chat", projectID: "p")
        XCTAssertEqual(ConsoleRowPresentation.Key(project).identity.provider, project.agent)
        var values: [String?] = []
        let observation = ConsoleRowPresentation.updates(key, state: state, catalog: catalog)
            .sink { values.append($0?.status) }
        defer { observation.cancel() }
        state.applyLiveTerminal(.init(sessionId: "other", bindingId: "bound", turnId: "turn", status: "completed"))
        XCTAssertEqual(values.count, 1)
        state.applyLiveTerminal(.init(sessionId: chat.id, bindingId: "bound", turnId: "turn", status: "completed"))
        XCTAssertEqual(values, [nil, "completed"])
    }

    func testReplyPreviewPatchesUpdateOnlyTheSessionWithoutRegrouping() throws {
        var chat = try JSONDecoder().decode(TaskSession.self, from: Data("""
        {"id":"chat","title":"Title","agent":"codex","sessionKind":"assistantChat","status":"complete",
         "progress":1,"summary":"Not the reply","replyPreview":"First reply","updatedAt":"","accent":"cyan"}
        """.utf8))
        XCTAssertEqual(chat.replyPreview, "First reply")
        let index = SessionIndexStore()
        index.replaceAll(with: [chat])
        let row = try XCTUnwrap(index.row(id: chat.id))
        let revision = index.sidebarRevision
        chat.replyPreview = "Second reply"
        index.replaceAll(with: [chat])
        XCTAssertTrue(row === index.row(id: chat.id))
        XCTAssertEqual(row.changedFields, .replyPreview)
        XCTAssertEqual(row.session.replyPreview, "Second reply")
        chat.timelineRevision = 2
        chat.replyPreview = nil
        index.replaceAll(with: [chat])
        XCTAssertNil(row.session.replyPreview)
        XCTAssertEqual(index.sidebarRevision, revision)
        let worker = try JSONDecoder().decode(ClientWorkerSession.self, from: Data("""
        {"id":"logical:abc","logicalSessionId":"logical:abc","title":"Task","projectId":"p",
         "lifecycleState":"todo","executionStatus":"completed","updatedAt":"now",
         "providerId":"claude-code","replyPreview":"Remote reply"}
        """.utf8))
        XCTAssertEqual(worker.replyPreview, "Remote reply")
        XCTAssertEqual(worker.providerId, "claude-code")
    }

    func testHeaderCountIncludesEarlierAndNestedWorkersButNotProjectChat() async throws {
        var sessions = try (0..<7).map { i in
            var worker = try session("session:\(i)", projectID: "p", workerSessionID: "session:\(i)")
            worker.sortAt = "2020-01-01T00:00:00Z"
            return worker
        }
        sessions[1].parentLogicalSessionId = sessions[0].id
        sessions.append(try session("chat", projectID: "p"))
        let index = SessionIndexStore()
        index.replaceAll(with: sessions)
        let store = ConsoleOutlineProjectionStore()
        await store.prepareSidebar(.init(sessionRevision: 1, entityRevision: 1, deviceRevision: 1,
            sort: .standard, archive: false, flat: false, discussionTitle: "Chat"), index: index, tasks: [])
        let group = try XCTUnwrap(store.sidebar?.projects["p"])
        XCTAssertEqual(group.sessionCount, 7)
        XCTAssertEqual(group.roots.count, 6)
        XCTAssertEqual(group.earlier.count, 6)
    }

    func testProjectDiscussionHeaderReflectsSessionWakeWithoutTask() throws {
        var discussion = try session("discussion", projectID: "cop")
        XCTAssertFalse(discussion.showsScheduledWake(in: []))
        discussion.hasPendingScheduledWake = true
        XCTAssertTrue(discussion.showsScheduledWake(in: []))
        discussion.hasPendingScheduledWake = false
        XCTAssertFalse(discussion.showsScheduledWake(in: []))
    }

    private func session(_ id: String, projectID: String? = nil, workerSessionID: String? = nil) throws -> TaskSession {
        var value = try JSONDecoder().decode(TaskSession.self, from: Data("""
        {"id":"\(id)","title":"\(id)","agent":"provider-neutral","status":"complete",
         "progress":1,"summary":"","updatedAt":"2026-11-11T00:00:00Z","accent":"cyan"}
        """.utf8))
        value.sessionKind = workerSessionID != nil ? .worker : (projectID != nil ? .projectChat : .assistantChat)
        value.projectId = projectID
        value.workerSessionId = workerSessionID
        return value
    }

    func testListKeepsChatGroupSeparateFromAllProjectAndChildTaskSessions() throws {
        let rows = try (0..<1_000).map { index in
            SessionRowModel(session: try session("session-\(index)",
                projectID: "project-\(index % 12)", workerSessionID: "task-\(index)"))
        }
        let chat = SessionRowModel(session: try session("chat"))
        let projectChat = SessionRowModel(session: try session("project-chat", projectID: "project-0"))
        let result = ConsoleFlatSessionList<EmptyView>.partitionedRows(rows + [chat, projectChat], sort: .standard)
        XCTAssertEqual(result.projects.count, 1_001)
        XCTAssertEqual(result.chats.count, 1)
        XCTAssertTrue(result.projects[999] === rows[999])
        XCTAssertTrue(result.chats[0] === chat)
        XCTAssertTrue(result.projects[1_000] === projectChat)
        XCTAssertFalse(result.projects.contains { $0.id == chat.id })
    }

    func testShadowAppearsOnlyInItsOwnersChildRows() throws {
        let parent = SessionRowModel(session: try session("parent", projectID: "p", workerSessionID: "parent"))
        let sibling = SessionRowModel(session: try session("other", projectID: "p", workerSessionID: "other"))
        var shadow = try session("shadow", projectID: "p", workerSessionID: parent.id)
        shadow.logicalSessionId = shadow.id
        shadow.sessionPurpose = .coordinationShadow
        let beforeBinding = shadow
        shadow.shadowOwnerSessionId = parent.id
        XCTAssertTrue(SessionCollectionDiffer.changedFields(from: beforeBinding, to: shadow).contains(.metadata))
        let child = SessionRowModel(session: try JSONDecoder().decode(TaskSession.self, from: JSONEncoder().encode(shadow)))
        let sections = ConsoleFlatSessionList<EmptyView>.partitionedRows([child, sibling, parent], sort: .standard)
        XCTAssertEqual(sections.projects.map(\.id), [sibling.id, parent.id])
        let store = SessionIndexStore()
        store.replaceAll(with: [shadow, parent.session])
        XCTAssertEqual(store.rows.map(\.id), [parent.id])
        XCTAssertEqual(store.shadowsByOwner[parent.id]?.map(\.id), [shadow.id])
        XCTAssertNil(store.shadowsByOwner[sibling.id])
        XCTAssertEqual(store.taskSessionLookup.firstSession(for: parent.id)?.id, parent.id)
        let missingParent = ConsoleFlatSessionList<EmptyView>.partitionedRows([child], sort: .standard)
        XCTAssertTrue(missingParent.projects.isEmpty)
        shadow.shadowOwnerSessionId = sibling.id
        XCTAssertThrowsError(try JSONDecoder().decode(TaskSession.self, from: JSONEncoder().encode(shadow)))
        shadow.shadowOwnerSessionId = nil
        let decoded = try JSONDecoder().decode(TaskSession.self, from: JSONEncoder().encode(shadow))
        store.replaceAll(with: [decoded, parent.session])
        XCTAssertTrue(store.shadowsByOwner.isEmpty)
        XCTAssertEqual(store.rows.map(\.id), [parent.id])
    }

    func testChatAlwaysShowsFiveMostRecentAndShowMoreRevealsTheRest() throws {
        let rows = try (0..<9).map { index in
            var value = try session("chat-\(index)")
            value.lastMessageAt = "2026-11-11T00:00:0\(index)Z"
            value.sortAt = value.lastMessageAt
            return SessionRowModel(session: value)
        }
        let chats = ConsoleFlatSessionList<EmptyView>.partitionedRows(rows, sort: .name).chats
        let count = ConsoleChatPreviewPolicy.visibleCount(total: chats.count, showsAll: false)
        XCTAssertEqual(chats.prefix(count).map(\.id), ["chat-8", "chat-7", "chat-6", "chat-5", "chat-4"])
        var showsAll = false
        for _ in 0..<3 {
            showsAll.toggle()
            XCTAssertEqual(ConsoleChatPreviewPolicy.visibleCount(total: chats.count, showsAll: showsAll), 9)
            showsAll.toggle()
            XCTAssertEqual(ConsoleChatPreviewPolicy.visibleCount(total: chats.count, showsAll: showsAll), 5)
        }
        XCTAssertEqual(ConsoleChatPreviewPolicy.visibleCount(total: 3, showsAll: false), 3)
        XCTAssertEqual(ConsoleChatPreviewPolicy.visibleCount(total: 0, showsAll: false), 0)
        XCTAssertEqual(ConsoleChatPreviewPolicy.visibleCount(total: 5, showsAll: false), 5)
    }

    func testProjectSubtitleUsesDirectProjectThenTaskBindingAndUnassignedFallback() throws {
        let names = ["project-a": "Project A", "project-b": "Project B"]
        XCTAssertEqual(ConsoleFlatSessionList<EmptyView>.projectName(for: try session("direct", projectID: "project-a", workerSessionID: "child-task"),
            projectNames: names, taskProjectID: "project-b"), "Project A")
        XCTAssertEqual(ConsoleFlatSessionList<EmptyView>.projectName(for: try session("child", workerSessionID: "child-task"),
            projectNames: names, taskProjectID: "project-b"), "Project B")
        XCTAssertNil(ConsoleFlatSessionList<EmptyView>.projectName(for: try session("chat"),
            projectNames: names, taskProjectID: nil))
    }

    func testListReusesNameAndRecentActivityOrderingAndRestoresAsIndependentMode() throws {
        let a = SessionRowModel(session: try session("A"))
        var recent = try session("B")
        recent.lastMessageAt = "2026-11-12T00:00:00Z"
        recent.sortAt = recent.lastMessageAt
        let b = SessionRowModel(session: recent)
        XCTAssertEqual(ConsoleFlatSessionList<EmptyView>.orderedRows([b, a], sort: .name).map(\.id), ["A", "B"])
        XCTAssertEqual(ConsoleFlatSessionList<EmptyView>.orderedRows([a, b], sort: .updated).map(\.id), ["B", "A"])
        XCTAssertEqual(ConsoleNavigationMode.resolved("sessionList"), .sessionList)
    }
}
