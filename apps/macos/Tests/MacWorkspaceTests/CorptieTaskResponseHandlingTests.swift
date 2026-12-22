import Foundation
import XCTest
import CorptieClientCore
@testable import CorptieMac

@MainActor
final class CorptieTaskResponseHandlingTests: XCTestCase {
    private func decoder() -> JSONDecoder {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        return decoder
    }

    func testRejectsRetiredListKey() {
        XCTAssertThrowsError(try decoder().decode(CorptieWorkerSessionListEnvelope.self, from: Data(#"{"tasks":[]}"#.utf8)))
    }

    func testMetadataReceiptOnlyChangesRequestedFieldsOnTheSameWorker() throws {
        let original = try decoder().decode(CorptieWorkerSession.self, from: Data("""
            {"id":"session:one","projectId":"project:one","title":"Keep","priority":"high","lifecycleState":"todo",
             "currentSessionId":"session:runtime","resourceVersion":11,"revision":7,"createdAt":"then","updatedAt":"then"}
            """.utf8))
        let receipt = try decoder().decode(WorkerManagementReceipt.self, from: Data("""
            {"workerSessionId":"session:one","logicalSessionId":"session:one","projectId":"project:one","title":"Stale",
             "priority":"low","mainAgentId":"agent:new","autoTitleEnabled":true,"coordinationEnabled":false,"updatedAt":"now"}
            """.utf8))
        var changes = ClientWorkerSessionUpdate()
        changes.mainRoleId = "agent:new"
        var expected = original
        expected.mainRoleId = "agent:new"
        expected.updatedAt = "now"
        XCTAssertEqual(try receipt.applying(changes, to: original), expected)
        var other = original
        other.projectId = "project:other"
        XCTAssertThrowsError(try receipt.applying(changes, to: other))
    }

    func testAbsentAcceptanceAssessmentDecodesAsNil() throws {
        let data = Data(
            """
            {
              "workerSessions": [{
                "id": "session:one",
                "projectId": "project:one",
                "title": "Keep the data visible",
                "description": "",
                "acceptanceCriteria": "",
                "verificationCriteria": "",
                "priority": "medium",
                "lifecycleState": "todo",
                "resourceVersion": 1,
                "revision": 1,
                "mainAgentId": null,
                "currentSessionId": null,
                "executionStatus": "idle",
                "acceptanceAssessment": null,
                "completionSuggestion": null,
                "createdAt": "2026-08-18T00:00:00.000Z",
                "updatedAt": "2026-08-18T00:00:00.000Z"
              }]
            }
            """.utf8
        )

        let items = try decoder().decode(CorptieWorkerSessionListEnvelope.self, from: data).workerSessions
        XCTAssertEqual(items.count, 1)
        XCTAssertNil(items[0].acceptanceAssessment)
    }

    func testStartupFailureUsesOnlyCorptieTaskLifecycleProjection() throws {
        let data = Data(
            """
            {
              "workerSessions": [{
                "id": "session:partial",
                "projectId": "project:one",
                "title": "Partial start",
                "description": "",
                "acceptanceCriteria": "",
                "verificationCriteria": "",
                "priority": "medium",
                "lifecycleState": "todo",
                "resourceVersion": 1,
                "revision": 1,
                "mainAgentId": "agent:one",
                "currentSessionId": null,
                "executionStatus": "start_failed",
                "createdAt": "2026-08-23T00:00:00.000Z",
                "updatedAt": "2026-08-23T00:01:00.000Z"
              }]
            }
            """.utf8
        )

        let item = try XCTUnwrap(decoder().decode(CorptieWorkerSessionListEnvelope.self, from: data).workerSessions.first)
        XCTAssertEqual(item.executionStatus, "start_failed")
        XCTAssertNil(item.currentSessionId)
    }

    func testPassingAcceptanceDecodesWithoutReplacingLifecycleStatus() throws {
        let data = Data(
            """
            {
              "workerSessions": [{
                "id": "session:passed",
                "projectId": "project:one",
                "title": "Independent states",
                "description": "",
                "acceptanceCriteria": "Tests pass",
                "verificationCriteria": "",
                "priority": "medium",
                "lifecycleState": "in_progress",
                "resourceVersion": 1,
                "revision": 1,
                "mainAgentId": null,
                "currentSessionId": "session:one",
                "executionStatus": "completed",
                "acceptanceAssessment": {
                  "status": "passed",
                  "criteriaSnapshot": "Tests pass",
                  "sourceSessionId": "session:one",
                  "assessedAt": "2026-08-18T00:00:00.000Z",
                  "results": [{
                    "criterion": "Tests pass",
                    "verdict": "passed",
                    "evidence": [{"summary": "Passed", "reference": "swift test"}]
                  }]
                },
                "completionSuggestion": {
                  "recommended": true,
                  "sourceSessionId": "session:one",
                  "assessedAt": "2026-08-18T00:00:00.000Z",
                  "criteriaSnapshot": "Tests pass",
                  "results": [{
                    "criterion": "Tests pass",
                    "verdict": "passed",
                    "evidence": [{"summary": "Passed", "reference": "swift test"}]
                  }]
                },
                "createdAt": "2026-08-18T00:00:00.000Z",
                "updatedAt": "2026-08-18T00:00:00.000Z"
              }]
            }
            """.utf8
        )

        let item = try XCTUnwrap(decoder().decode(CorptieWorkerSessionListEnvelope.self, from: data).workerSessions.first)
        XCTAssertEqual(item.lifecycleState, "in_progress")
        XCTAssertEqual(item.acceptanceAssessment?.status, "passed")
        XCTAssertEqual(item.completionSuggestion?.recommended, true)
    }

    func testMalformedAcceptanceAssessmentIsRejected() throws {
        let data = Data(
            """
            {
              "workerSessions": [{
                "id": "session:legacy",
                "projectId": "project:one",
                "title": "Legacy",
                "description": "",
                "acceptanceCriteria": "",
                "verificationCriteria": "",
                "priority": "medium",
                "lifecycleState": "todo",
                "resourceVersion": 1,
                "revision": 1,
                "acceptanceAssessment": {},
                "createdAt": "2026-08-18T00:00:00.000Z",
                "updatedAt": "2026-08-18T00:00:00.000Z"
              }]
            }
            """.utf8
        )

        XCTAssertThrowsError(try decoder().decode(CorptieWorkerSessionListEnvelope.self, from: data))
    }

}
