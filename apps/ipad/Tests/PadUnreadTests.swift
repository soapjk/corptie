import Foundation
import Testing
import CorptieClientCore
@testable import CorptieMobileState

@MainActor
struct PadUnreadTests {
    private static func workspace() -> (PadWorkspace, UserDefaults, String) {
        let name = "pad-unread-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: name)!
        return (PadWorkspace(defaults: defaults), defaults, name)
    }

    private static func sessions(_ json: String) throws -> [ClientSession] {
        try JSONDecoder().decode([ClientSession].self, from: Data(json.utf8))
    }

    @Test func rebuildGroupsProjectsUnreadSessionsProjectsAndIndependentChats() throws {
        let (workspace, defaults, name) = Self.workspace()
        defer { defaults.removePersistentDomain(forName: name) }
        workspace.sessions = try Self.sessions("""
        [{"id":"done","title":"Done","projectId":"w1","workerSessionId":"t1","executionStatus":"completed","lastAgentMessageSequence":4,"lastReadMessageSequence":1,"updatedAt":"now"},
         {"id":"running","title":"Running","projectId":"w2","workerSessionId":"t2","executionStatus":"running","lastAgentMessageSequence":9,"lastReadMessageSequence":0,"updatedAt":"now"},
         {"id":"read","title":"Read","projectId":"w2","sessionKind":"projectChat","executionStatus":"completed","lastAgentMessageSequence":3,"lastReadMessageSequence":3,"updatedAt":"now"},
         {"id":"chat","title":"Chat","executionStatus":"idle","lastAgentMessageSequence":2,"lastReadMessageSequence":0,"updatedAt":"now"},
         {"id":"legacy","title":"Legacy","executionStatus":"completed","updatedAt":"now"}]
        """)
        workspace.rebuildGroups()
        #expect(workspace.unreadSessionIDs == ["done", "chat"])
        #expect(workspace.unreadProjectIDs == ["w1"])
        #expect(workspace.hasUnreadIndependentSessions)
        #expect(workspace.independentSessions.map(\.id) == ["chat", "legacy"])
    }

    @Test func personalBotsKeepSeparateHistoriesAndExcludeProjectAndArchivedSessions() throws {
        let (workspace, defaults, name) = Self.workspace()
        defer { defaults.removePersistentDomain(forName: name) }
        workspace.sessions = try Self.sessions("""
        [{"id":"a1","title":"First","roleId":"a","sessionKind":"assistantChat","executionStatus":"idle","updatedAt":"now"},
         {"id":"a2","title":"Second","roleId":"a","sessionKind":"assistantChat","executionStatus":"idle","updatedAt":"now"},
         {"id":"old","title":"Old","sessionKind":"assistantChat","executionStatus":"idle","updatedAt":"now"},
         {"id":"project","title":"Discussion","roleId":"a","projectId":"p","sessionKind":"projectChat","executionStatus":"idle","updatedAt":"now"},
         {"id":"task","title":"Task","roleId":"a","workerSessionId":"t","sessionKind":"worker","executionStatus":"idle","updatedAt":"now"},
         {"id":"archive","title":"Archive","roleId":"a","archived":true,"sessionKind":"assistantChat","executionStatus":"idle","updatedAt":"now"}]
        """)
        workspace.rebuildGroups()
        func projection(_ query: String, archived: Bool = false) -> PadDeviceRows {
            PadDeviceRows(workspace: workspace, sort: .standard, searchText: query, showingArchived: archived,
                archivedSessions: [], focusedProject: nil, expandedParentIDs: [], creatingSessionIDs: [], roleIDs: ["a", "b"])
        }
        let rows = projection("")
        let groups = rows.chatGroups
        #expect(groups.count == 3)
        #expect(groups.first { $0.id.roleID == "a" }?.rows.map { rows.visibleChats[$0].id }.sorted() == ["a1", "a2"])
        #expect(groups.first { $0.id.roleID == nil }?.rows.map { rows.visibleChats[$0].id } == ["old"])
        #expect(groups.last?.id.roleID == "b")
        #expect(groups.last?.rows.isEmpty == true)
        let search = projection("Second")
        #expect(search.chatGroups.map(\.id.roleID) == ["a"])
        #expect(search.visibleChats.map(\.id) == ["a2"])
        #expect(search.chatGroups.first?.rows == [0])
        #expect(projection("nothing").chatGroups.isEmpty)
        #expect(projection("", archived: true).chatGroups.isEmpty)
    }

    @Test func botExpansionRestoresOnlyManualChoicesAndKeepsScopesSeparate() throws {
        let (workspace, defaults, name) = Self.workspace()
        defer { defaults.removePersistentDomain(forName: name) }
        let first = BotChatKey(roleID: "writer"), unbound = BotChatKey(roleID: nil)
        let second = BotChatKey(roleID: "unbound")
        let groups = BotChatGroup<Int>.ordered([first, unbound], availableRoleIDs: ["unbound"],
            key: { $0 }, row: { _ in 0 })
        let state = workspace.botExpansion
        state.bind(to: "host1|me")
        #expect(!state.canCollapse(groups))
        #expect(state.isExpanded(first, searching: true))
        #expect(!state.isExpanded(first))
        state.toggle(first)
        state.toggle(unbound)
        #expect(state.canCollapse(groups))
        #expect(!state.isExpanded(second))
        let restored = PadBotExpansion(defaults: defaults)
        restored.bind(to: "host1|me")
        #expect(restored.isExpanded(first) && restored.isExpanded(unbound))
        restored.toggle(unbound)
        restored.bind(to: "host1|someoneElse")
        #expect(!restored.isExpanded(first))
        restored.bind(to: "host2|me")
        #expect(!restored.isExpanded(first))
        restored.toggle(first)
        restored.bind(to: "host1|me")
        #expect(restored.isExpanded(first) && !restored.isExpanded(unbound))
        restored.collapseAll()
        #expect(!restored.canCollapse(groups))
        let after = PadBotExpansion(defaults: defaults)
        after.bind(to: "host1|me")
        #expect(!after.isExpanded(first))
        after.bind(to: "host2|me")
        #expect(after.isExpanded(first))
        after.bind(to: nil)
        #expect(!after.isExpanded(first))
    }

    @Test func longBotListKeepsStableRowsAndUnreadStateAcrossBulkCollapse() throws {
        let (workspace, defaults, name) = Self.workspace()
        defer { defaults.removePersistentDomain(forName: name) }
        let items = (0..<2000).map { index in
            """
            {"id":"s\(index)","roleId":"r\(index % 100)","title":"Note\(index)","sessionKind":"assistantChat",
             "executionStatus":"completed","lastAgentMessageSequence":4,"lastReadMessageSequence":1,"updatedAt":"now"}
            """
        }
        workspace.sessions = try Self.sessions("[" + items.joined(separator: ",") + "]")
        workspace.rebuildGroups()
        let rows = PadDeviceRows(workspace: workspace, sort: .standard, searchText: "", showingArchived: false,
            archivedSessions: [], focusedProject: nil, expandedParentIDs: [], creatingSessionIDs: [])
        let expansion = workspace.botExpansion
        expansion.bind(to: "long")
        #expect(rows.chatGroups.count == 100)
        #expect(rows.chatGroups.allSatisfy { $0.rows.count == 20 })
        let unread = workspace.unreadSessionIDs
        #expect(!unread.isEmpty)
        workspace.selection = "s1"
        for group in rows.chatGroups { expansion.toggle(group.id) }
        expansion.collapseAll()
        #expect(!expansion.canCollapse(rows.chatGroups))
        #expect(workspace.selection == "s1")
        #expect(workspace.unreadSessionIDs == unread)
        #expect(rows.chatGroups.allSatisfy { group in
            group.rows.allSatisfy { rows.visibleChats[$0].roleId == group.id.roleID }
        })
    }

    @Test func openingSessionSubmitsReceiptOnceAndClearsDotLocally() async throws {
        let (workspace, defaults, name) = Self.workspace()
        defer { defaults.removePersistentDomain(forName: name) }
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [ReadReceiptProtocol.self]
        let transport = try BackendTransport(endpoint: BackendEndpoint(URL(string: "https://read-receipt.invalid")!),
            bearerToken: "fixture", configuration: config)
        let connection = PadConnection(transportOverride: transport)
        connection.connected = true
        workspace.sessions = try Self.sessions("""
        [{"id":"session:ok","title":"OK","projectId":"w1","executionStatus":"completed","lastAgentMessageSequence":5,"lastReadMessageSequence":1,"updatedAt":"now"}]
        """)
        workspace.rebuildGroups()
        #expect(workspace.unreadSessionIDs == ["session:ok"])

        workspace.selection = "session:ok"
        workspace.acknowledgeOpenedSession(connection, isActive: false)
        #expect(workspace.unreadSessionIDs == ["session:ok"], "inactive scene never acknowledges")

        connection.streamInterrupted = true
        workspace.acknowledgeOpenedSession(connection, isActive: true)
        #expect(workspace.unreadSessionIDs == ["session:ok"])
        connection.streamInterrupted = false
        workspace.acknowledgeOpenedSession(connection, isActive: true)
        #expect(workspace.unreadSessionIDs.isEmpty, "the dot clears immediately")
        #expect(workspace.unreadProjectIDs.isEmpty)
        workspace.acknowledgeOpenedSession(connection, isActive: true)
        // The protocol log is process-wide (tests run in parallel); only this session's entries matter.
        let mine = { ReadReceiptProtocol.requests.filter { $0.contains("session:ok") } }
        for _ in 0..<200 where mine().isEmpty { try await Task.sleep(for: .milliseconds(2)) }
        try await Task.sleep(for: .milliseconds(20))
        #expect(mine() == ["/client/v1/sessions/session:ok/read-receipt:5"], "one receipt per sequence")

        // Newer agent output re-arms the dot until the next acknowledgement.
        workspace.sessions = try Self.sessions("""
        [{"id":"session:ok","title":"OK","projectId":"w1","executionStatus":"completed","lastAgentMessageSequence":8,"lastReadMessageSequence":5,"updatedAt":"later"}]
        """)
        workspace.rebuildGroups()
        #expect(workspace.unreadSessionIDs == ["session:ok"])

        // A right swipe acknowledges the named row without navigating into it.
        workspace.selection = nil
        workspace.acknowledgeSession("session:ok", connection: connection)
        #expect(workspace.selection == nil)
        #expect(workspace.unreadSessionIDs.isEmpty && workspace.unreadProjectIDs.isEmpty)
        for _ in 0..<200 where mine().count < 2 { try await Task.sleep(for: .milliseconds(2)) }
        #expect(mine().last == "/client/v1/sessions/session:ok/read-receipt:8")
    }

    @Test func failedReceiptRestoresUnreadState() async throws {
        let (workspace, defaults, name) = Self.workspace()
        defer { defaults.removePersistentDomain(forName: name) }
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [ReadReceiptProtocol.self]
        let transport = try BackendTransport(endpoint: BackendEndpoint(URL(string: "https://read-receipt.invalid")!),
            bearerToken: "fixture", configuration: config)
        let connection = PadConnection(transportOverride: transport)
        connection.connected = true
        workspace.sessions = try Self.sessions("""
        [{"id":"session:gone","title":"Gone","executionStatus":"completed","lastAgentMessageSequence":2,"lastReadMessageSequence":0,"updatedAt":"now"}]
        """)
        workspace.rebuildGroups()
        workspace.selection = "session:gone"
        workspace.acknowledgeOpenedSession(connection, isActive: true)
        #expect(workspace.unreadSessionIDs.isEmpty)
        for _ in 0..<500 where workspace.unreadSessionIDs.isEmpty { try await Task.sleep(for: .milliseconds(2)) }
        #expect(workspace.unreadSessionIDs == ["session:gone"], "rejected receipt rolls the local mark back")
        #expect(workspace.hasUnreadIndependentSessions)
    }
}

private final class ReadReceiptProtocol: URLProtocol, @unchecked Sendable {
    nonisolated(unsafe) static var requests: [String] = []
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let path = request.url!.path
        let body = request.httpBody ?? request.httpBodyStream.map { stream -> Data in
            stream.open(); defer { stream.close() }
            var data = Data(); var buffer = [UInt8](repeating: 0, count: 1024)
            while stream.hasBytesAvailable { let read = stream.read(&buffer, maxLength: buffer.count); if read <= 0 { break }; data.append(buffer, count: read) }
            return data
        } ?? Data()
        let through = (try? JSONSerialization.jsonObject(with: body) as? [String: Int])?["throughSequence"] ?? -1
        Self.requests.append("\(path):\(through)")
        if path.contains("session:gone") {
            client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: 404, httpVersion: nil,
                headerFields: ["Content-Type": "application/json"])!, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: Data(#"{"code":"SESSION_NOT_AVAILABLE"}"#.utf8))
        } else {
            client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil,
                headerFields: ["Content-Type": "application/json"])!, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: Data("""
            {"schemaVersion":1,"sessionId":"session:ok","lastAgentMessageSequence":\(through),"lastReadMessageSequence":\(through)}
            """.utf8))
        }
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}
