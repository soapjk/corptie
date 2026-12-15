import Foundation
import Testing
import CorptieClientCore
@testable import CorptieMac

struct SessionInterruptObservabilityTests {
    @MainActor @Test
    func pendingStopSurvivesUpdatesAndOnlyClearsForItsOwnRun() throws {
        let requests = SessionStopRequests()
        var session = TaskSession(id: "s", title: "s", agent: "Fixture", roleId: nil,
            status: .running, progress: 0, summary: "", suggestedOptions: nil, suggestedPrompt: nil,
            activityStatus: nil, updatedAt: "", accent: .cyan, archived: false, pinned: false,
            sortOrder: 0, capabilities: nil, external: nil)
        session.executionTurn = try JSONDecoder().decode(ConversationExecutionTurn.self,
            from: Data(#"{"turnId":"a","bindingId":"b","status":"running"}"#.utf8))
        #expect(requests.begin(session))
        requests.reconcile([session])
        #expect(!requests.begin(session))
        requests.acknowledge(session)
        #expect(requests.acknowledged(session))
        var next = session
        next.executionTurn = try JSONDecoder().decode(ConversationExecutionTurn.self,
            from: Data(#"{"turnId":"c","bindingId":"b","status":"running"}"#.utf8))
        requests.reconcile([next])
        #expect(requests.begin(next))
        requests.acknowledge(session)
        #expect(!requests.acknowledged(next))
        requests.clear(session)
        #expect(requests.contains(next))
        next.executionStatus = "cancelled"
        requests.reconcile([next])
        #expect(!requests.contains(next))
    }

    @MainActor @Test
    func stopClickFencesDisplayedAndLogicalMessageIDsBeforeConnectionLookup() async throws {
        var session = TaskSession(id: "stop-session", title: "s", agent: "Fixture", roleId: nil,
            status: .running, progress: 0, summary: "", suggestedOptions: nil, suggestedPrompt: nil,
            activityStatus: nil, updatedAt: "", accent: .cyan, archived: false, pinned: false,
            sortOrder: 0, capabilities: nil, external: nil)
        session.logicalSessionId = "stop-logical"
        session.executionTurn = try JSONDecoder().decode(ConversationExecutionTurn.self,
            from: Data(#"{"turnId":"A","bindingId":"b","status":"running"}"#.utf8))
        let request = try #require(DesktopSessionSync.beginStop(session, surface: .taskDetailExecutionControl))
        #expect(DesktopSessionSync.stopPending(in: session.id))
        #expect(DesktopSessionSync.stopPending(in: "stop-logical"))
        #expect(!DesktopSessionSync.stopPending(in: "another"))
        #expect(DesktopSessionSync.beginStop(session, surface: .sessionDetailComposerControl) == nil)
        let switched = SessionSyncClient(connect: { throw CancellationError() }, history: { _, _ in throw CancellationError() })
        do { _ = try await switched.stop(request); Issue.record("A different connection used the old stop") }
        catch is CancellationError {}
        #expect(!DesktopSessionSync.stopPending(in: session.id))
        #expect(!DesktopSessionSync.stopPending(in: "stop-logical"))
    }

    @Test
    func interruptRequestEncodesExactClientInteractionSource() throws {
        let source = SessionInterruptSource.userAction(
            surface: .taskDetailExecutionControl,
            interactionId: "interrupt:test-interaction",
            clientTimestampMs: 1_788_572_227_389
        )

        let data = try JSONEncoder().encode(SessionInterruptRequest(source: source, expectedTurnId: "t", expectedBindingId: "b"))
        let payload = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
        let encodedSource = try #require(payload["source"] as? [String: Any])

        #expect(payload["expectedTurnId"] as? String == "t")
        #expect(payload["expectedBindingId"] as? String == "b")
        #expect(payload["ackOnly"] as? Bool == true)
        #expect(encodedSource["type"] as? String == "desktop")
        #expect(encodedSource["surface"] as? String == "task_detail.execution_control")
        #expect(encodedSource["action"] as? String == "interrupt_session")
        #expect(encodedSource["trigger"] as? String == "button")
        #expect(encodedSource["interactionId"] as? String == "interrupt:test-interaction")
        #expect(encodedSource["clientTimestampMs"] as? Int == 1_788_572_227_389)
    }

    @Test
    func everyInterruptButtonDeclaresItsOwnSurface() throws {
        let rootSource = try source(named: "Conversation/Composer/MessageComposer.swift")
        let taskSource = try source(named: "WorkTasks/CorptieTaskDetailView.swift")

        let stopSource = try source(named: "SessionComposerStopButton.swift")
        #expect(stopSource.contains("surface: .sessionDetailComposerControl"))
        #expect(stopSource.contains("session.executionTaskStatus == .running"))
        #expect(stopSource.contains("session.canInterruptNow"))
        #expect(stopSource.contains("ComposerStopControl(disabled: !online || stopping"))
        #expect(rootSource.contains("SessionComposerStopSurface(session: displayed, online: online"))
        for name in ["Conversation/ConversationHeader.swift", "WorkspaceMessagePanel.swift", "DetachedChatWindowManager.swift"] {
            #expect(try !source(named: name).contains("SessionHeaderStopButton"))
        }
        #expect(taskSource.contains("surface: .taskDetailExecutionControl"))
    }

    @Test
    func stopAndSendUseOneSlotBesideVoiceWithStatusInTheHeader() throws {
        let button = try source(named: "../../../../packages/CorptieConversation/Sources/CorptieConversation/SessionComposerLayout.swift")
        #expect(button.contains("ComposerPrimaryGlyph(symbol: \"stop.fill\""))
        #expect(button.contains("send.primaryAction(canStop: canStop) == .stop"))
        #expect(!button.contains("strokeBorder"))
        let composer = try source(named: "Conversation/Composer/MessageComposer.swift")
        let header = try source(named: "Conversation/ConversationHeader.swift")
        #expect(composer.contains("SessionComposerLayout {") && button.contains("headerAtBottom: true"))
        #expect(header.contains("ComposerStatusSurface("))
        #expect(!composer.contains("ComposerStatusSurface("))
        let footer = try #require(composer.range(of: "private var composerToolbar:"))
        let microphone = try #require(composer.range(of: "voiceButton", range: footer.lowerBound..<composer.endIndex))
        let stop = try #require(composer.range(of: "stopButton(compact: false)", range: footer.lowerBound..<composer.endIndex))
        #expect(microphone.lowerBound < stop.lowerBound)
        #expect(composer.contains("ComposerActionSurface(canStop: showsStopControl)"))
        #expect(!composer.contains("stopButton(compact: true)"))
    }

    private func source(named name: String) throws -> String {
        let testsURL = URL(fileURLWithPath: #filePath)
        let packageRoot = testsURL
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        return try String(
            contentsOf: packageRoot.appendingPathComponent("Sources/CopetsMac/\(name)"),
            encoding: .utf8
        )
    }
}
