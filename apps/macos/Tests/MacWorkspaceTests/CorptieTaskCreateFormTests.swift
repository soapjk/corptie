import XCTest
@testable import CorptieMac

@MainActor
final class CorptieTaskCreateFormTests: XCTestCase {
    func testBoardUsesTheProjectSuggestionWithoutOverwritingManualChoices() {
        let roles = [agent(id: "a", status: "available"), agent(id: "b", status: "available")]
        typealias Choice = CorptieTaskCreateFormPolicy.RoleChoice
        XCTAssertEqual(Choice.automatic.resolve(suggested: "b", roles: roles), "b")
        XCTAssertNil(Choice.automatic.resolve(suggested: nil, roles: roles))
        XCTAssertEqual(Choice.manual("a").resolve(suggested: "b", roles: roles), "a")
        XCTAssertNil(Choice.manual(nil).resolve(suggested: "b", roles: roles))
        XCTAssertNil(Choice.manual("gone").resolve(suggested: "b", roles: roles))
        XCTAssertNil(Choice.automatic.resolve(suggested: "a", roles: [agent(id: "a", status: "inactive")]))
    }

    func testAvailableAgentsIncludeEveryAvailableHostRole() {
        let available = agent(id: "agent:available", status: "available")
        let secondAvailable = agent(id: "agent:second", status: "available")
        let unavailable = agent(id: "agent:unavailable", status: "unavailable")
        let outside = agent(id: "agent:outside", status: "available")

        let result = CorptieTaskCreateFormPolicy.availableAgents(
            from: [available, unavailable, secondAvailable, outside]
        )

        XCTAssertEqual(result.map(\.roleId), [available.roleId, secondAvailable.roleId, outside.roleId])
    }

    func testMissingAgentHasExplicitValidationAndCannotSubmit() {
        let message = CorptieTaskCreateFormPolicy.validationMessage(
            title: "Implement",
            projectId: "project:one",
            roleId: nil
        )

        XCTAssertEqual(message, L10n("请选择负责该会话的 BOT。"))
    }

    func testCompleteFormPassesValidation() {
        XCTAssertNil(CorptieTaskCreateFormPolicy.validationMessage(
            title: "Implement",
            projectId: "project:one",
            roleId: "agent:one"
        ))
    }

    func testMissingTitleUsesTaskTerminology() {
        XCTAssertEqual(
            CorptieTaskCreateFormPolicy.validationMessage(
                title: "",
                projectId: "project:one",
                roleId: "agent:one"
            ),
            L10n("请输入会话标题。")
        )
    }

    func testMissingProjectHasExplicitValidation() {
        XCTAssertEqual(
            CorptieTaskCreateFormPolicy.validationMessage(
                title: "Implement",
                projectId: nil,
                roleId: "agent:one"
            ),
            L10n("请选择项目。")
        )
    }

    func testExecutionPresentationShowsPreparingAndRunningWithoutANotStartedState() {
        XCTAssertEqual(
            CorptieTaskExecutionPresentation.label(executionStatus: "idle", sessionStatus: nil),
            L10n("Preparing")
        )
        XCTAssertEqual(
            CorptieTaskExecutionPresentation.label(executionStatus: "idle", sessionStatus: "running"),
            L10n("Running")
        )
    }

    func testProviderSelectionUsesPreferredCreatableProviderAndKeepsUserChoice() throws {
        let providers = try providerCatalog()
        XCTAssertEqual(
            CorptieTaskCreateProviderPolicy.selection(
                current: "",
                preferred: "claude-sdk",
                providers: providers
            ),
            "claude-sdk"
        )
        XCTAssertEqual(
            CorptieTaskCreateProviderPolicy.selection(
                current: "codex-app-server",
                preferred: "claude-sdk",
                providers: providers
            ),
            "codex-app-server"
        )
    }

    func testProviderSelectionExcludesProvidersThatCannotCreateSessions() throws {
        let providers = try providerCatalog()
        XCTAssertEqual(
            CorptieTaskCreateProviderPolicy.selection(
                current: "read-only",
                preferred: "read-only",
                providers: providers
            ),
            "codex-app-server"
        )
    }

    private func agent(id: String, status: String) -> Role {
        Role(
            roleId: id,
            name: id,
            description: "",
            status: status,
            systemPrompt: "",
            capabilities: [],
            createdAt: "2026-08-20T00:00:00Z",
            updatedAt: "2026-08-20T00:00:00Z"
        )
    }

    private func providerCatalog() throws -> [AgentProviderDescriptor] {
        let data = Data(#"""
        {
          "defaultProviderId": "claude-sdk",
          "providers": [
            {"id":"codex-app-server","displayName":"Codex","transport":"app-server","aliases":[],"capabilities":["session.create"],"runtime":{"lifecycle":"managed"},"configuration":{"fields":[]}},
            {"id":"claude-sdk","displayName":"Claude","transport":"sdk","aliases":[],"capabilities":["session.create"],"runtime":{"lifecycle":"managed"},"configuration":{"fields":[]}},
            {"id":"read-only","displayName":"Read Only","transport":"test","aliases":[],"capabilities":[],"runtime":{"lifecycle":"managed"},"configuration":{"fields":[]}}
          ]
        }
        """#.utf8)
        return try JSONDecoder().decode(AgentProvidersResponse.self, from: data).providers
    }
}
