import Foundation
import Testing
import CorptieClientCore
@testable import CorptieMobileState

@MainActor
struct PadTimelineProjectionTests {
    @Test func processCollapseRemainsInlineWithoutFloatingControlOrFrameTracking() throws {
        let source = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/CorptieMobileApp.swift")
        let contents = try String(contentsOf: source, encoding: .utf8)
        #expect(!contents.contains("ProcessCollapseOverlay"))
        #expect(!contents.contains("ProcessCollapseTracker"))
        #expect(!contents.contains("ProcessCollapseCandidate("))
        #expect(contents.contains("tracksVisibleFrames: false"))
        #expect(contents.contains("toggle: hasBody ? toggle : nil"))
    }

    @Test func processSummaryUsesTheUsersPreferredLanguage() throws {
        let source = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/CorptieMobileApp.swift")
        let contents = try String(contentsOf: source, encoding: .utf8)
        let start = try #require(contents.range(of: "private struct PadProcessCard: View"))
        let end = try #require(contents.range(of: "private struct PadExecutionStepCard"))
        let card = contents[start.lowerBound..<end.lowerBound]
        #expect(card.contains("@Environment(\\.locale) private var locale"))
        #expect(card.contains("locale.identifier"))
        #expect(card.contains("phases: phases, languageCode: languageCode"))
        #expect(card.contains("ConversationProcessPresentation.elapsedLabel("))
    }

    @Test func projectExpansionStartsCollapsedAndRestoresOnlySavedProjectIDs() {
        let name = "pad-project-expansion-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: name)!
        defer { defaults.removePersistentDomain(forName: name) }
        let store = PadProjectExpansionStore(defaults: defaults)

        #expect(store.load().isEmpty)
        #expect(!store.loadChat())
        store.saveChat(true)
        #expect(PadProjectExpansionStore(defaults: defaults).loadChat())
        store.saveChat(false)
        #expect(!PadProjectExpansionStore(defaults: defaults).loadChat())
        store.save(["project:b", "project:a"])
        #expect(store.load() == ["project:a", "project:b"])
        store.save(["project:b"])
        #expect(store.load() == ["project:b"])
        store.save([])
        #expect(store.load().isEmpty)
    }

    @Test func processClockMatchesDesktopClientSideAdvancementPolicy() {
        #expect(PadProcessClockPolicy.canAdvance(
            isActiveProcess: true,
            clientIsOnline: true,
            sessionExecutionStatus: "running",
            sceneIsActive: true
        ))
        #expect(!PadProcessClockPolicy.canAdvance(
            isActiveProcess: false,
            clientIsOnline: true,
            sessionExecutionStatus: "running",
            sceneIsActive: true
        ))
        #expect(!PadProcessClockPolicy.canAdvance(
            isActiveProcess: true,
            clientIsOnline: false,
            sessionExecutionStatus: "running",
            sceneIsActive: true
        ))
        #expect(!PadProcessClockPolicy.canAdvance(
            isActiveProcess: true,
            clientIsOnline: true,
            sessionExecutionStatus: "completed",
            sceneIsActive: true
        ))
        #expect(!PadProcessClockPolicy.canAdvance(
            isActiveProcess: true,
            clientIsOnline: true,
            sessionExecutionStatus: "running",
            sceneIsActive: false
        ))
    }

    @Test func serverUserInputStatusOverridesLocalSubmittedReceipt() {
        #expect(padUserInputStatusText("pending", submittedLocally: true) == "已提交，等待会话更新")
        #expect(padUserInputStatusText("submitted", submittedLocally: false) == "已提交，等待会话更新")
        #expect(padUserInputStatusText("unknown", submittedLocally: true) == "提交结果待同步，请勿重复提交")
        #expect(padUserInputStatusText("expired", submittedLocally: true) == "此问题已失效")
    }

    @Test func receivedHistoryAndOptimisticMessagesUseSharedGroupingWithoutLosingReplies() throws {
        let name = "pad-projection-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: name)!
        defer { defaults.removePersistentDomain(forName: name) }
        let workspace = PadWorkspace(defaults: defaults)
        workspace.selection = "session:a"
        let messages = try JSONDecoder().decode([ClientMessage].self, from: Data(#"[{"id":"u","turnId":"t","type":"userMessage","text":"question"},{"id":"p","turnId":"t","type":"agentMessage","text":"checking","presentationRole":"commentary","turnStatus":"running"},{"id":"tool","turnId":"t","type":"mcpToolCall","text":"result","turnStatus":"running"},{"id":"a","turnId":"t","type":"agentMessage","text":"answer","presentationRole":"final_answer"}]"#.utf8))
        workspace.messages = messages
        #expect(workspace.displayEntries.map(\.id) == ["message:u", "process:t", "message:a"])
        #expect(Set(workspace.displayEntryByID.keys) == Set(workspace.displayEntries.map(\.id)))
        #expect(workspace.displayEntryByID["process:t"]?.id == "process:t")
        #expect(workspace.processPresentations["process:t"]?.state == .completed)
        #expect(workspace.activeProcessEntryID == nil)
        #expect(workspace.processPresentations["process:t"]?.duration == nil)
        #expect(workspace.processRows["process:t"]?.steps.map(\.id) == ["p", "tool"])
        #expect(workspace.processPresentations["process:t"]?.currentStepTitle == nil)
        workspace.outgoingMessages["session:a"] = [ClientMessage(id: "pending", text: "next")]
        #expect(workspace.displayEntries.map(\.id) == ["message:u", "process:t", "message:a", "message:pending"])
        workspace.messages.append(ClientMessage(id: "pending", text: "next"))
        #expect(workspace.displayEntries.filter { $0.id == "message:pending" }.count == 1)
        workspace.selection = "session:b"
        #expect(workspace.displayEntries.isEmpty)
        #expect(workspace.displayEntryByID.isEmpty)
        #expect(workspace.processPresentations.isEmpty)
        #expect(workspace.activeProcessEntryID == nil)
        #expect(workspace.processRows.isEmpty)
        workspace.selection = "session:a"
        #expect(workspace.displayEntries.map(\.id) == ["message:u", "process:t", "message:a", "message:pending"])
    }

    @Test func errorsBypassTheTranscriptLimitAndStayWithTheirSession() throws {
        let workspace = PadWorkspace()
        workspace.selection = "session:a"
        let notices = try JSONDecoder().decode([ClientMessage].self, from: Data(#"""
        [
          {"id":"checklist-notice:old:failure:1","turnId":"checklist","type":"agentMessage","text":"核对结果","turnStatus":"completed","coordinationEvent":{"kind":"failure","batchId":"old"}},
          {"id":"coordination:1:failure","turnId":"coordination:1","type":"system","status":"failed","text":"后台错误"},
          {"id":"error","type":"error","text":"offline"}
        ]
        """#.utf8))
        workspace.messages = notices + (0..<20).map { ClientMessage(id: "u\($0)", text: "hello") }
        #expect(workspace.conversationErrors.map(\.text) == ["offline", "后台错误", "核对结果"])
        #expect(workspace.displayEntries.count == 20)
        #expect(!workspace.hasHiddenDisplayHistory)
        #expect(workspace.displayEntryByID["message:error"] == nil)
        workspace.messages.append(contentsOf: notices)
        #expect(workspace.conversationErrors.count == 3)
        workspace.reportNoticeError("import failed")
        #expect(workspace.conversationErrors.first?.text == "import failed")
        workspace.selection = "session:b"
        #expect(workspace.conversationErrors.isEmpty)
        workspace.messages = notices
        #expect(workspace.displayEntries.isEmpty)
        #expect(workspace.conversationErrors.count == 3)
        workspace.messages = []
        #expect(workspace.conversationErrors.isEmpty)
    }

    @Test func terminalLocalInstructionsStayBeforeLaterSyncedTurns() {
        let workspace = PadWorkspace()
        workspace.selection = "session:ordering"
        let earlier = ClientMessage(id: "earlier", text: "first", createdAt: "2026-12-01T09:00:00Z")
        let later = ClientMessage(id: "later", text: "last", createdAt: "2026-12-01T09:00:01Z")
        workspace.messages = [earlier]
        workspace.outgoingMessages["session:ordering"] = [
            ClientMessage(id: "stopped", text: "third", submissionState: .cancelled, createdAt: "2026-12-01T09:00:00.800Z"),
            ClientMessage(id: "failed", text: "second", submissionState: .failed, createdAt: "2026-12-01T09:00:00.400Z")
        ]
        workspace.messages.append(later)
        #expect(workspace.visibleMessages.map(\.id) == ["earlier", "failed", "stopped", "later"])
        #expect(workspace.conversationErrors.map(\.id) == ["failed"])
        #expect(workspace.displayEntries.last?.id == "message:later")
        workspace.acknowledgeOutgoing(localID: "failed", messageID: "accepted", sessionID: "session:ordering")
        #expect(workspace.visibleMessages.map(\.id) == ["earlier", "stopped", "later"])
        #expect(workspace.conversationErrors.isEmpty)
        workspace.messages.append(ClientMessage(id: "accepted", text: "second", createdAt: "2026-12-01T09:00:02Z"))
        #expect(workspace.visibleMessages.map(\.id) == ["earlier", "stopped", "later", "accepted"])
    }

    @Test func planRevisionsUpdateOneProcessCardAndOlderWindowsCannotRollItBack() throws {
        let name = "pad-plan-revision-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: name)!
        defer { defaults.removePersistentDomain(forName: name) }
        let workspace = PadWorkspace(defaults: defaults)
        workspace.selection = "session:plan"

        func planMessage(revision: Int, status: String) throws -> ClientMessage {
            let source: [String: Any] = [
                "id": "plan:one", "turnId": "turn:one", "turnStatus": "inProgress",
                "type": "executionPlan", "text": "Plan update", "title": "Execution plan",
                "executionPlan": [
                    "schemaVersion": 1, "planId": "plan:one", "revision": revision,
                    "lifecycle": "active", "updatedAt": "2026-09-24T00:00:00Z",
                    "steps": [["stepId": "step:one", "ordinal": 0,
                               "text": "Inspect", "status": status]]
                ]
            ]
            return try JSONDecoder().decode(ClientMessage.self,
                from: JSONSerialization.data(withJSONObject: source))
        }

        let first = try planMessage(revision: 1, status: "pending")
        let updated = try planMessage(revision: 2, status: "completed")
        workspace.applyLatestWindow([first], cursor: nil, revision: 10)
        #expect(workspace.displayEntries.map(\.id) == ["message:plan:one"])
        #expect(workspace.messages.first?.executionPlan?.steps.first?.status == "pending")
        workspace.applyLatestWindow([updated], cursor: nil, revision: 11)
        #expect(workspace.displayEntries.map(\.id) == ["message:plan:one"])
        #expect(workspace.messages.count == 1)
        #expect(workspace.messages.first?.executionPlan?.revision == 2)
        #expect(workspace.messages.first?.executionPlan?.steps.first?.status == "completed")
        workspace.applyLatestWindow([first], cursor: nil, revision: 10)
        #expect(workspace.messages.first?.executionPlan?.revision == 2)
    }

    @Test func openChecklistIsPinnedAndItsClosedRevisionReturnsToHistory() throws {
        let workspace = PadWorkspace()
        workspace.sessions = [try padBoundSession("session:pinned", logicalID: "logical:pinned",
                                                   workerSessionID: "task:one", projectID: "project")]
        workspace.rebuildGroups()
        workspace.selection = "session:pinned"
        func message(_ revision: Int, closed: Bool) throws -> ClientMessage {
            let data = Data("""
            {"id":"checklist","type":"executionChecklist","text":"","executionPlan":{
            "schemaVersion":1,"logicalSessionId":"logical:pinned","workerSessionId":"task:one","planId":"checklist","revision":\(revision),
            "closed":\(closed),"lifecycle":"active","steps":[],"updatedAt":"2026-11-29T00:00:00Z"}}
            """.utf8)
            return try JSONDecoder().decode(ClientMessage.self, from: data)
        }
        workspace.messages = [try message(1, closed: false)]
        #expect(workspace.pinnedChecklist?.revision == 1)
        #expect(workspace.displayEntries.isEmpty)
        let original = workspace.sessions
        workspace.sessions = [try padBoundSession("session:pinned", logicalID: "logical:other",
                                                   workerSessionID: "task:one", projectID: "project")]
        workspace.rebuildGroups()
        #expect(workspace.pinnedChecklist == nil)
        #expect(workspace.displayEntries.map(\.id) == ["message:checklist"])
        workspace.sessions = original
        workspace.rebuildGroups()
        #expect(workspace.pinnedChecklist?.revision == 1)
        #expect(workspace.displayEntries.isEmpty)
        workspace.messages = [try message(2, closed: true)]
        #expect(workspace.pinnedChecklist == nil)
        #expect(workspace.displayEntries.map(\.id) == ["message:checklist"])
    }

    @Test func latestWindowReconcilesSupplementalBoundaryWithoutDuplicateDisplayIdentity() throws {
        let name = "pad-window-boundary-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: name)!
        defer { defaults.removePersistentDomain(forName: name) }
        let workspace = PadWorkspace(defaults: defaults)
        workspace.selection = "session:window"
        workspace.messages = try JSONDecoder().decode([ClientMessage].self, from: Data(#"""
        [
          {"id":"history","type":"agentMessage","text":"older history"},
          {"id":"boundary","turnId":"turn:new","type":"userMessage","text":"old boundary"},
          {"id":"base","turnId":"turn:new","type":"mcpToolCall","text":"old tool state","turnStatus":"running"}
        ]
        """#.utf8))
        let incoming = try JSONDecoder().decode([ClientMessage].self, from: Data(#"""
        [
          {"id":"boundary","turnId":"turn:new","type":"userMessage","text":"updated boundary"},
          {"id":"base","turnId":"turn:new","type":"mcpToolCall","text":"updated tool state","turnStatus":"completed"}
        ]
        """#.utf8))

        workspace.applyLatestWindow(incoming, cursor: "before:base", revision: 2,
            authoritativeItemIDs: ["base"], supplementalItemIDs: ["boundary"])

        #expect(workspace.messages.map(\.id) == ["history", "boundary", "base"])
        #expect(workspace.messages.first(where: { $0.id == "boundary" })?.text == "updated boundary")
        #expect(workspace.messages.first(where: { $0.id == "base" })?.text == "updated tool state")
        #expect(Set(workspace.messages.map(\.id)).count == workspace.messages.count)
        #expect(Set(workspace.displayEntries.map(\.id)).count == workspace.displayEntries.count)
    }

    @Test func malformedDuplicateSourceIdentityIsRecoveredBeforeDictionaryProjection() {
        let name = "pad-duplicate-projection-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: name)!
        defer { defaults.removePersistentDomain(forName: name) }
        let workspace = PadWorkspace(defaults: defaults)
        workspace.selection = "session:duplicates"
        workspace.messages = [
            ClientMessage(id: "same", text: "old"),
            ClientMessage(id: "same", text: "latest")
        ]

        #expect(workspace.displayEntries.map(\.id) == ["message:same"])
        #expect(workspace.displayEntryByID.count == 1)
    }

    @Test func settledProcessDoesNotKeepCurrentStepSubtitle() throws {
        let name = "pad-settled-process-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: name)!
        defer { defaults.removePersistentDomain(forName: name) }
        let workspace = PadWorkspace(defaults: defaults)
        workspace.selection = "session:settled"
        let running = try JSONDecoder().decode([ClientMessage].self, from: Data(
            #"[{"id":"tool","turnId":"turn","type":"mcpToolCall","title":"Fetch records","text":"Fetching","turnStatus":"running","status":"running"}]"#.utf8))
        workspace.messages = running
        #expect(workspace.activeProcessEntryID == "process:turn")
        #expect(workspace.processPresentations["process:run:tool"]?.currentStepTitle == "Fetch records")

        let finishedTool = try JSONDecoder().decode([ClientMessage].self, from: Data(
            #"[{"id":"tool","turnId":"turn","type":"mcpToolCall","title":"Fetch records","text":"Done","turnStatus":"running","status":"completed"}]"#.utf8))
        workspace.messages = finishedTool
        #expect(workspace.activeProcessEntryID == "process:turn")
        #expect(workspace.processPresentations["process:run:tool"]?.currentStepTitle == nil)
        #expect(workspace.processPresentations["process:turn"]?.currentStepTitle == nil)

        let completed = try JSONDecoder().decode([ClientMessage].self, from: Data(
            #"[{"id":"tool","turnId":"turn","type":"mcpToolCall","title":"Fetch records","text":"Fetched","turnStatus":"completed","status":"completed"}]"#.utf8))
        workspace.messages = completed
        #expect(workspace.processPresentations["process:turn"]?.state == .completed)
        #expect(workspace.activeProcessEntryID == nil)
        #expect(workspace.processPresentations["process:turn"]?.currentStepTitle == nil)
    }

    @Test func catchingUpDoesNotEvictHistoryUnderTheFingerOrResurrectDeletedRows() {
        let workspace = PadWorkspace()
        workspace.selection = "session:reading"
        let messages = (0..<200).map { ClientMessage(id: "row-\($0)", text: "Row \($0)") }
        workspace.messages = Array(messages.prefix(40))
        let first = workspace.displayEntries.first?.id
        workspace.holdsReadingWindow = true
        workspace.messages = messages
        #expect(workspace.displayEntries.first?.id == first)
        #expect(workspace.displayEntries.last?.id == "message:row-199")
        #expect(workspace.revealEarlierDisplayEntries())
        #expect(workspace.displayEntries.first?.id == "message:row-0")
        workspace.messages.removeFirst()
        #expect(workspace.displayEntries.first?.id == "message:row-1")
        workspace.returnToLatestMessages()
        #expect(!workspace.holdsReadingWindow)
    }

    @Test func residentSourceWindowUsesMacSemanticDisplayWeightAndExpandsLocally() {
        let name = "pad-resident-window-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: name)!
        defer { defaults.removePersistentDomain(forName: name) }
        let workspace = PadWorkspace(defaults: defaults)
        workspace.selection = "session:resident"
        workspace.messages = (0..<35).map { ClientMessage(id: "message:\($0)", text: "Message \($0)") }

        #expect(workspace.displayEntries.count == 20)
        #expect(workspace.displayEntries.first?.id == "message:message:15")
        #expect(workspace.hasHiddenDisplayHistory)
        #expect(workspace.historyRequestCursor?.hasPrefix("resident:") == true)

        #expect(workspace.revealEarlierDisplayEntries())
        #expect(workspace.displayEntries.count == 35)
        #expect(!workspace.hasHiddenDisplayHistory)
        #expect(workspace.historyRequestCursor == nil)
    }
}
