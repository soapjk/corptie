import Testing
@testable import CorptieMac

struct CorptieTaskExecutionStartDecisionTests {
    @Test func resumesAnExistingSessionBeforeConsideringBoundAgent() {
        #expect(
            CorptieTaskExecutionStartDecision.resolve(
                workspaceRetired: false,
                currentSessionId: "session:existing",
                mainRoleId: "agent:bound"
            ) == .resume(sessionId: "session:existing")
        )
    }

    @Test func createsSessionDirectlyWithBoundAgent() {
        #expect(
            CorptieTaskExecutionStartDecision.resolve(
                workspaceRetired: false,
                currentSessionId: nil,
                mainRoleId: "agent:bound"
            ) == .createSession(roleId: "agent:bound")
        )
    }

    @Test func asksForAgentOnlyWhenNoSessionOrBindingExists() {
        #expect(
            CorptieTaskExecutionStartDecision.resolve(
                workspaceRetired: false,
                currentSessionId: nil,
                mainRoleId: "  "
            ) == .chooseAgent
        )
    }

    @Test func retiredWorkspaceIsRebuiltBeforeSessionResume() {
        #expect(
            CorptieTaskExecutionStartDecision.resolve(
                workspaceRetired: true,
                currentSessionId: "session:existing",
                mainRoleId: "agent:bound"
            ) == .restoreWorkspace
        )
    }
}
