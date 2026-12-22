import AppKit
import Testing
@testable import CorptieMac

struct SessionSelectionRecoveryPolicyTests {
    @Test func unboundWorkerUsesStartupStatusUntilTheProviderBinds() throws {
        var fields = try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(session("session:reserved"))) as? [String: Any])
        fields["status"] = "failed"
        fields["executionStatus"] = "complete"
        fields["readiness"] = "ready"
        fields["awaitingStartupBinding"] = true
        let failed = try JSONDecoder().decode(TaskSession.self, from: JSONSerialization.data(withJSONObject: fields))
        #expect(failed.awaitingStartupBinding)
        #expect(failed.executionTaskStatus == .failed)
        #expect(!failed.isReady)
        fields.removeValue(forKey: "awaitingStartupBinding")
        let bound = try JSONDecoder().decode(TaskSession.self, from: JSONSerialization.data(withJSONObject: fields))
        #expect(!bound.awaitingStartupBinding)
        #expect(bound.executionTaskStatus == .complete)
        #expect(bound.isReady)
    }

    @Test func recordsMostRecentlyOpenedSessionWithoutDuplicates() {
        #expect(SessionSelectionRecoveryPolicy.recording(
            "session:two",
            in: ["session:one", "session:two", "session:three"]
        ) == ["session:two", "session:one", "session:three"])
    }

    @Test func startupRestoresTheMostRecentlyOpenedValidSessionAcrossCategories() {
        let older = session("older")
        var latest = session("latest")
        latest.sessionKind = .assistantChat
        #expect(SessionSelectionRecoveryPolicy.restoring(
            recentSessionIDs: ["latest", "older"], sessions: [older, latest]) == "latest")
    }

    @Test func startupSkipsRemovedArchivedAndUnclassifiedSessions() {
        let archived = session("archived", archived: true)
        var legacy = session("legacy")
        legacy.sessionKind = .legacy
        #expect(SessionSelectionRecoveryPolicy.restoring(
            recentSessionIDs: ["removed", "archived", "legacy", "valid"],
            sessions: [session("valid"), archived, legacy]) == "valid")
        #expect(SessionSelectionRecoveryPolicy.restoring(recentSessionIDs: [], sessions: [session("valid")]) == nil)
        #expect(SessionSelectionRecoveryPolicy.restoring(recentSessionIDs: ["removed"], sessions: []) == nil)
    }

    @MainActor @Test func clickingEachSessionKindFocusesItsEditorAndAcceptsTyping() async {
        final class TestWindow: NSWindow {
            override var isKeyWindow: Bool { true }
        }
        _ = NSApplication.shared
        let client = BackendClient()
        let window = TestWindow(contentRect: NSRect(x: 0, y: 0, width: 300, height: 100),
                                styleMask: [.titled], backing: .buffered, defer: false)
        for kind in [SessionKind.assistantChat, .projectChat, .worker] {
            var target = session("focus-" + kind.rawValue)
            target.sessionKind = kind
            client.select(session: target)
            #expect(!ComposerDraftRepository.hasPendingFocus(for: target.id))
            client.sessionSelectionController.clear()
            client.select(session: target, focusComposer: true)
            #expect(ComposerDraftRepository.hasPendingFocus(for: target.id))
            let draft = ComposerDraftBuffer()
            draft.sessionId = target.id
            let controller = ComposerEditorController(draft: draft)
            controller.permitsFocus = { client.sessionSelectionController.selectedSessionID == target.id }
            let editor = NSTextView(frame: window.contentLayoutRect)
            window.contentView = editor
            window.makeFirstResponder(nil)
            controller.attach(editor)
            await withCheckedContinuation { done in DispatchQueue.main.async { done.resume() } }
            #expect(window.firstResponder === editor)
            (window.firstResponder as? NSTextView)?.insertText("hello", replacementRange: NSRange(location: 0, length: 0))
            #expect(editor.string == "hello")
            #expect(!ComposerDraftRepository.hasPendingFocus(for: target.id))
            client.select(session: target, focusComposer: true)
            #expect(ComposerDraftRepository.hasPendingFocus(for: target.id))
            ComposerDraftRepository.consumeFocus(for: target.id)
        }
    }

    private func session(_ id: String, archived: Bool = false) -> TaskSession {
        TaskSession(id: id, title: id, agent: "Agent", roleId: "agent:one",
            sessionKind: .worker, projectId: "project:one", workerSessionId: "task:one",
            status: .complete, progress: 1, summary: "", suggestedOptions: nil,
            suggestedPrompt: nil, activityStatus: nil, updatedAt: "2026-10-30T00:00:00Z",
            accent: .cyan, archived: archived, pinned: false, sortOrder: nil,
            capabilities: nil, external: nil, actions: nil)
    }

}
