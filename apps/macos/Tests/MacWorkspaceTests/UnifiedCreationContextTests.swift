import XCTest
import CorptieClientCore
@testable import CorptieMac

final class UnifiedCreationContextTests: XCTestCase {
    @MainActor func testBotChatClearsProjectKeepsProviderChoiceAndDoesNotSubstituteAnotherBot() {
        let draft = UnifiedCreationDraft()
        draft.prepare(.init(projectID: "p", roleID: "first"), parentWorkerSessionID: "parent")
        draft.prepare(.botChat(roleID: "other"))
        XCTAssertNil(draft.projectID)
        XCTAssertNil(draft.parentWorkerSessionID)
        XCTAssertEqual(draft.creationScene, .chat)
        XCTAssertEqual(draft.roleID, "other")
        draft.applyDefaults(.init(providerId: "provider", model: "m"))
        XCTAssertEqual(draft.providerID, "provider")
        XCTAssertEqual(draft.modelID, "m")
        let catalog = ProviderCatalogStore(baseURL: URL(fileURLWithPath: "/"), publishError: { _ in })
        let first = Role(roleId: "first", name: "Same", description: "", status: "available",
                         systemPrompt: "", capabilities: [], createdAt: "", updatedAt: "")
        draft.reconcile(roles: [first], catalog: catalog)
        XCTAssertNil(draft.roleID)
        draft.roleID = first.id
        draft.prompt = "unfinished"
        draft.prepare(.botChat(roleID: "other"))
        XCTAssertEqual(draft.roleID, first.id)
        XCTAssertEqual(draft.prompt, "unfinished")
        XCTAssertNotNil(draft.error)
    }

    @MainActor func testSceneDefaultsReplaceNavigationHintsOnceAndNeverOverwriteDraftEdits() {
        let draft = UnifiedCreationDraft()
        draft.prepare(.init(projectID: "p", providerID: "previous", modelID: "old"), parentWorkerSessionID: "parent")
        XCTAssertEqual(draft.creationScene, .childTask)
        draft.applyDefaults(.init(providerId: "child", model: "chosen", reasoningLevel: "max", serviceTier: "priority"))
        XCTAssertEqual(draft.providerID, "child")
        XCTAssertEqual(draft.modelID, "chosen")
        XCTAssertEqual(draft.reasoningLevel, "max")
        XCTAssertEqual(draft.serviceTier, "priority")
        draft.selectModel(provider: "manual", model: "different")
        draft.applyDefaults(.init(providerId: "child", model: "chosen"))
        XCTAssertEqual(draft.providerID, "manual")
        XCTAssertEqual(draft.serviceTier, "default")
        XCTAssertNil(draft.reasoningLevel)
        draft.selectProject(nil)
        draft.selectHost("other")
        XCTAssertEqual(draft.creationScene, .childTask)
        XCTAssertEqual(draft.projectID, "p")
        XCTAssertEqual(draft.parentWorkerSessionID, "parent")
        draft.prepare(.init())
        XCTAssertEqual(draft.creationScene, .chat)
        draft.applyDefaults(.init(providerId: "chat"))
        XCTAssertEqual(draft.providerID, "chat")
        draft.selectProject("another")
        XCTAssertEqual(draft.creationScene, .task)
    }

    private func session(project: String? = nil) throws -> TaskSession {
        var body: [String: Any] = ["id": "s", "title": "Example", "agent": "Agent", "agentId": "agent:a", "sessionKind": "assistantChat", "status": "complete", "progress": 0, "summary": "", "updatedAt": "now", "accent": "cyan"]
        if let project { body["projectId"] = project }
        return try JSONDecoder().decode(TaskSession.self, from: JSONSerialization.data(withJSONObject: body))
    }
    func testChatSpaceIgnoresStaleProjectAndSessionProject() throws {
        let context = UnifiedCreationContext.resolve(session: try session(project: "old"), projectID: "stale", chatSpace: true)
        XCTAssertNil(context.projectID)
        XCTAssertNil(context.roleID)
    }
    func testSelectedProjectWinsAndNoContextDefaultsToChat() throws {
        let targeted = UnifiedCreationContext.resolve(session: try session(project: "old"), projectID: "current")
        XCTAssertEqual(targeted.projectID, "current")
        XCTAssertNil(targeted.roleID)
        XCTAssertNil(targeted.providerID)
        XCTAssertNil(targeted.modelID)
        XCTAssertNil(UnifiedCreationContext.resolve(session: try session(), projectID: "current").roleID)
        XCTAssertNil(UnifiedCreationContext.resolve(session: nil, projectID: nil).projectID)
        XCTAssertEqual(UnifiedCreationContext.resolve(session: try session(project: "current"), projectID: nil).projectID, "current")
    }
    @MainActor func testDraftPreservesContentAndRetryIdentityAcrossNavigation() {
        let draft = UnifiedCreationDraft()
        draft.prepare(.init(projectID: "a", roleID: "agent", providerID: "provider", modelID: "model"))
        draft.prompt = "Keep this message"
        let request = draft.requestID
        draft.prepare(.init(projectID: "b"))
        XCTAssertEqual(draft.projectID, "a")
        XCTAssertEqual(draft.prompt, "Keep this message")
        XCTAssertEqual(draft.requestID, request)
        draft.prompt = ""
        draft.submissionStarted = true
        draft.prepare(.init(projectID: "b"))
        XCTAssertEqual(draft.projectID, "a")
    }
    @MainActor func testEmptyDraftCanAdoptNewNavigationContext() {
        let draft = UnifiedCreationDraft()
        draft.prepare(.init(projectID: "a"))
        XCTAssertTrue(draft.taskMode)
        draft.prepare(.init())
        XCTAssertFalse(draft.taskMode)
        XCTAssertNil(draft.projectID)
    }
    @MainActor func testNativeEditorBufferIsTheCreationPromptAcrossNavigation() {
        let draft = UnifiedCreationDraft()
        draft.prepare(.init(projectID: "a"))
        draft.editor.recordEditorText("Native editor message")
        draft.editor.suspendPresentation()
        draft.prepare(.init(projectID: "b"))
        draft.editor.resumePresentation()
        XCTAssertEqual(draft.prompt, "Native editor message")
        XCTAssertEqual(draft.projectID, "a")
        XCTAssertEqual(draft.editor.submission()?.text, draft.prompt)
        XCTAssertNil(draft.createdSession)
    }

    @MainActor func testProjectSelectionDeterminesTypeWithoutChangingDraftOrRetryIdentity() {
        let draft = UnifiedCreationDraft()
        draft.prepare(.init(projectID: "original"))
        draft.prompt = "Keep this message"
        let requestID = draft.requestID
        draft.selectProject(nil)
        XCTAssertFalse(draft.taskMode)
        XCTAssertNil(draft.parentWorkerSessionID)
        draft.selectProject("next")
        XCTAssertTrue(draft.taskMode)
        XCTAssertEqual(draft.prompt, "Keep this message")
        XCTAssertEqual(draft.requestID, requestID)
        draft.submissionStarted = true
        draft.selectProject(nil)
        XCTAssertEqual(draft.projectID, "next")
        XCTAssertTrue(draft.taskMode)
    }


    @MainActor func testSwitchingToRemoteBotKeepsTaskAndLocalText() throws {
        let draft = UnifiedCreationDraft()
        let scope = try XCTUnwrap(ClientWorkspaceScope.parse("workspace:\(UUID()):\(UUID()):bot")?.scope)
        draft.prepare(.init(projectID: "a", roleID: "old"))
        draft.prompt = "keep me"
        draft.selectRole("bot", on: scope.key)
        XCTAssertTrue(draft.awaitingProject && draft.taskMode)
        XCTAssertNil(draft.projectID)
        draft.selectProject(scope.scopedID("b"))
        XCTAssertFalse(draft.awaitingProject)
        XCTAssertEqual(draft.roleID, "bot")
        draft.selectProject(scope.scopedID("c"))
        XCTAssertNil(draft.roleID)
        XCTAssertEqual(draft.prompt, "keep me")
        draft.selectProject(nil)
        XCTAssertFalse(draft.taskMode)
        XCTAssertEqual(draft.hostID, scope.key)
        let chat = UnifiedCreationContext.botChat(roleID: scope.scopedID("fitness"))
        XCTAssertEqual(chat.roleID, "fitness")
        XCTAssertEqual(chat.workspace, scope)
    }

    @MainActor func testParentCreationRejectsSwitchingHostOrProject() {
        let draft = UnifiedCreationDraft()
        draft.prepare(.init(projectID: "p"), parentWorkerSessionID: "parent")
        draft.selectHost("other")
        draft.selectProject(nil)
        draft.selectRole("elsewhere", on: "other")
        XCTAssertEqual(draft.projectID, "p")
        XCTAssertEqual(draft.creationScene, .childTask)
        XCTAssertNil(draft.roleID)
    }
}
