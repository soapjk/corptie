import XCTest
@testable import CorptieMac

final class AssistFormDraftTests: XCTestCase {
    func testOverwritePolicyIgnoresDefaultsButProtectsUserContent() {
        XCTAssertFalse(
            FormAssistOverwritePolicy.hasMeaningfulExistingContent(
                formType: .agent,
                values: ["name": "", "description": "", "systemPrompt": "", "capabilities": ""]
            )
        )
        XCTAssertFalse(
            FormAssistOverwritePolicy.hasMeaningfulExistingContent(
                formType: .workerSession,
                values: ["title": "", "description": "", "priority": "medium"]
            )
        )
        XCTAssertTrue(
            FormAssistOverwritePolicy.hasMeaningfulExistingContent(
                formType: .project,
                values: ["name": "现有目标", "description": ""]
            )
        )
        XCTAssertTrue(
            FormAssistOverwritePolicy.hasMeaningfulExistingContent(
                formType: .workerSession,
                values: ["title": "", "description": "", "priority": "high"]
            )
        )
    }

    func testDetectsEditsMadeWhileGeneratingOrAfterApplying() {
        let snapshot = ["title": "原始标题", "description": "原始描述"]
        XCTAssertFalse(FormAssistOverwritePolicy.formChanged(since: snapshot, current: snapshot))
        XCTAssertTrue(
            FormAssistOverwritePolicy.formChanged(
                since: snapshot,
                current: ["title": "用户新标题", "description": "原始描述"]
            )
        )
    }

    func testDecodesCompleteAgentAndProjectDrafts() throws {
        let agentData = Data(#"""
        {
          "formType": "agent",
          "fields": {
            "name": "SwiftUI Agent",
            "description": "负责 macOS 客户端体验。",
            "systemPrompt": "实现变更并运行测试。",
            "capabilities": "swiftui, testing"
          }
        }
        """#.utf8)
        let projectData = Data(#"""
        {
          "formType": "project",
          "fields": {
            "name": "统一创建页辅助填写",
            "description": "统一三个实体创建页的生成体验。",
            "profile": "创建体验持续一致，草稿始终可检查、可编辑。",
            "tags": "macos, forms"
          }
        }
        """#.utf8)

        let agentDraft = try JSONDecoder().decode(AssistFormDraft.self, from: agentData)
        let projectDraft = try JSONDecoder().decode(AssistFormDraft.self, from: projectData)

        XCTAssertEqual(agentDraft.formType, AssistFormType.agent.rawValue)
        XCTAssertNil(agentDraft.fields["role"])
        XCTAssertEqual(projectDraft.formType, AssistFormType.project.rawValue)
        XCTAssertNil(projectDraft.fields["targetDate"])
    }

    func testDecodesCompleteCorptieTaskDraft() throws {
        let data = Data(#"""
        {
          "formType": "workerSession",
          "fields": {
            "title": "统一帮我写",
            "priority": "high"
          },
          "providerId": "test-provider"
        }
        """#.utf8)

        let draft = try JSONDecoder().decode(AssistFormDraft.self, from: data)
        XCTAssertEqual(draft.formType, AssistFormType.workerSession.rawValue)
        XCTAssertEqual(draft.fields["title"], "统一帮我写")
        XCTAssertEqual(draft.providerId, "test-provider")
    }

    func testRejectsRetiredFormTypes() {
        for json in [#"{"formType":"work","fields":{"name":"a","description":"b","profile":"office","tags":"c"}}"#,
                     #"{"formType":"task","fields":{"title":"a","priority":"high"}}"#] {
            XCTAssertThrowsError(try JSONDecoder().decode(AssistFormDraft.self, from: Data(json.utf8)))
        }
    }

    func testRejectsUnknownOrMissingGeneratedFields() {
        let data = Data(#"""
        {
          "formType": "agent",
          "fields": {
            "name": "后端 Agent",
            "description": "负责接口",
            "systemPrompt": "维护后端。",
            "unexpected": "must fail"
          }
        }
        """#.utf8)

        XCTAssertThrowsError(try JSONDecoder().decode(AssistFormDraft.self, from: data))
    }
}
