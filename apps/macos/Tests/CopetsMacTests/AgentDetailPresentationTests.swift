import Foundation
import Testing
@testable import CorptieMac

@Suite("Agent detail presentation")
struct AgentDetailPresentationTests {
    @Test("Installed Skill list preserves registry order and excludes unassigned Skills")
    func installedSkillsFollowRegistryOrder() {
        let skills = [skill(id: "one"), skill(id: "two"), skill(id: "three")]

        let installed = RoleSkillAssignment.installedSkills(
            from: skills,
            selectedSkillIds: ["skill:three", "skill:one"]
        )

        #expect(installed.map(\.skillId) == ["skill:one", "skill:three"])
    }

    @Test("Skill picker toggles a draft selection without mutating the original set")
    func skillPickerTogglesDraftSelection() {
        let original: Set<String> = ["skill:one"]

        let added = RoleSkillAssignment.toggled("skill:two", in: original)
        let removed = RoleSkillAssignment.toggled("skill:one", in: added)

        #expect(original == ["skill:one"])
        #expect(added == ["skill:one", "skill:two"])
        #expect(removed == ["skill:two"])
    }

    @Test("Agent cards expose keyboard and accessibility detail actions")
    func agentCardsExposeDetailActions() throws {
        let sourceURL = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/CopetsMac/RoleManagementView.swift")
        let source = try String(contentsOf: sourceURL, encoding: .utf8)

        // The native Button supplies its default keyboard and VoiceOver actions.
        #expect(source.contains("Button(action: onOpenDetail)"))
        #expect(source.contains(".focused($focusedRoleID, equals: agent.id)"))
        #expect(source.contains(#".accessibilityLabel(L10nFormat("Open details for %@", agent.name))"#))
        #expect(source.contains(#".accessibilityIdentifier("role-detail-\(agent.id)")"#))
    }

    @Test("Agent management and Session creation do not branch on Assistant or Contributor roles")
    func unifiedAgentCapabilityModel() throws {
        let sourceRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/CopetsMac")
        let management = try String(contentsOf: sourceRoot.appendingPathComponent("RoleManagementView.swift"), encoding: .utf8)
        let creation = try String(contentsOf: sourceRoot.appendingPathComponent("NewChatPickerSheet.swift"), encoding: .utf8)
        let model = try String(contentsOf: sourceRoot.appendingPathComponent("RoleModels.swift"), encoding: .utf8)

        #expect(!management.contains("filter(\\.isAssistant)"))
        #expect(!management.contains("filter(\\.isIndependentContributor)"))
        #expect(creation.contains("rows: client.roles"))
        #expect(creation.contains("case .worker: candidates = workerRoles"))
        #expect(!model.contains("var role: String"))
        #expect(!model.contains("isPlatformAssistant"))
        #expect(!model.contains("roleKind"))
        #expect(!creation.contains("isPlatformAssistant"))
    }

    private func skill(id: String) -> Skill {
        Skill(
            skillId: "skill:\(id)",
            name: id.capitalized,
            description: "\(id) description",
            sourceType: "local",
            source: "/tmp/\(id)",
            installedAt: "2026-09-04T00:00:00.000Z",
            updatedAt: "2026-09-04T00:00:00.000Z"
        )
    }
}
