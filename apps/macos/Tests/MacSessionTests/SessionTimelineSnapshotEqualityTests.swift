import Foundation
import Testing
@testable import CorptieMac

struct SessionTimelineSnapshotEqualityTests {
    @Test func legacyControlFieldsDoNotAffectTimelineDecodingOrEquality() throws {
        var payload: [String: Any] = ["id": "thread", "title": "History", "cwd": "/history",
                                      "createdAt": "", "updatedAt": "", "turnCount": 0, "items": []]
        func decode() throws -> SessionTimelineSnapshot {
            try JSONDecoder().decode(SessionTimelineSnapshot.self, from: JSONSerialization.data(withJSONObject: payload))
        }
        let history = try decode()
        payload["status"] = "completed"
        payload["actions"] = ["send": ["available": false]]
        #expect(try decode() == history)
        #expect(history.cwd == "/history")
    }

    @Test
    func streamingMetadataChangeMakesDetailsUnequal() {
        let original = fixtureDetail()
        let streamed = ChatPerformanceFixture.appendingStreamStep(1, to: original)
        #expect(original != streamed)
    }

    @Test
    func middleHistoryChangeWithSameMetadataStillUsesStrictEquality() {
        let original = fixtureDetail()
        var items = original.items
        let item = items[1]
        items[1] = replacingText(in: item, with: item.text + " changed")
        #expect(original != copy(original, items: items))
    }

    private func fixtureDetail() -> SessionTimelineSnapshot {
        ChatPerformanceFixture.make(
            configuration: .init(turnCount: 2, rawItemCount: 8, longMessageCharacters: 100)
        ).detail
    }

    private func copy(_ detail: SessionTimelineSnapshot, items: [CodexThreadItem]) -> SessionTimelineSnapshot {
        SessionTimelineSnapshot(
            id: detail.id, title: detail.title, source: detail.source,
            cwd: detail.cwd, createdAt: detail.createdAt, updatedAt: detail.updatedAt, turnCount: detail.turnCount, items: items
        )
    }

    private func replacingText(in item: CodexThreadItem, with text: String) -> CodexThreadItem {
        CodexThreadItem(
            id: item.id, turnId: item.turnId, turnStatus: item.turnStatus, type: item.type,
            title: item.title, text: text, options: item.options, status: item.status,
            createdAt: item.createdAt, rawMetadataJSON: item.rawMetadataJSON,
            processStartedAt: item.processStartedAt, processEndedAt: item.processEndedAt,
            sourceType: item.sourceType, localVisibility: item.localVisibility,
            workerSessionId: item.workerSessionId, collaborationWorkerSessionId: item.collaborationWorkerSessionId,
            presentationRole: item.presentationRole, presentationText: item.presentationText,
            collaborationDirection: item.collaborationDirection,
            collaborationSenderAgentId: item.collaborationSenderAgentId,
            collaborationSenderName: item.collaborationSenderName,
            collaborationRecipientAgentId: item.collaborationRecipientAgentId,
            collaborationRecipientName: item.collaborationRecipientName,
            collaborationInitiatorSessionId: item.collaborationInitiatorSessionId,
            collaborationInitiatorSessionTitle: item.collaborationInitiatorSessionTitle,
            collaborationInitiatorSessionKind: item.collaborationInitiatorSessionKind,
            collaborationRecipientSessionId: item.collaborationRecipientSessionId,
            collaborationRecipientSessionTitle: item.collaborationRecipientSessionTitle,
            collaborationRecipientSessionKind: item.collaborationRecipientSessionKind,
            collaborationSourceProjectId: item.collaborationSourceProjectId,
            collaborationSourceProjectName: item.collaborationSourceProjectName,
            collaborationTargetProjectId: item.collaborationTargetProjectId,
            collaborationTargetProjectName: item.collaborationTargetProjectName,
            collaborationSourceWorkerSessionId: item.collaborationSourceWorkerSessionId,
            collaborationTargetWorkerSessionId: item.collaborationTargetWorkerSessionId,
            collaborationRelation: item.collaborationRelation,
            collaborationRouteStatus: item.collaborationRouteStatus,
            collaborationRoutingVersion: item.collaborationRoutingVersion,
            collaborationTaskTitle: item.collaborationTaskTitle,
            collaborationMessageKind: item.collaborationMessageKind,
            collaborationProcessingStatus: item.collaborationProcessingStatus,
            collaborationConfirmationId: item.collaborationConfirmationId,
            collaborationConfirmationStatus: item.collaborationConfirmationStatus,
            fileChanges: item.fileChanges, turnDiff: item.turnDiff
        )
    }
}
