import XCTest
@testable import CorptieMac

final class CollaborationProtocolModelTests: XCTestCase {
    func testSessionChannelDecodesEqualParticipantsAndBidirectionalMessages() throws {
        let data = Data(#"""
        {
          "channel": {
            "channelId": "channel:1",
            "sessionAId": "session:a",
            "sessionBId": "session:b",
            "status": "active",
            "requestedBySessionId": "session:a",
            "authorizedAt": "2026-08-31T00:00:00.000Z",
            "revokedAt": null,
            "revocationReason": null,
            "resourceVersion": 1,
            "createdAt": "2026-08-31T00:00:00.000Z",
            "updatedAt": "2026-08-31T00:01:00.000Z"
          },
          "messages": [
            {
              "messageId": "channel_message:1",
              "channelId": "channel:1",
              "senderSessionId": "session:b",
              "recipientSessionId": "session:a",
              "messageKind": "message",
              "body": "Proactive reply",
              "inReplyToMessageId": null,
              "resourceContext": {},
              "idempotencyKey": "reply:1",
              "createdAt": "2026-08-31T00:01:00.000Z"
            }
          ]
        }
        """#.utf8)

        let response = try JSONDecoder().decode(SessionCollaborationChannelResponse.self, from: data)
        XCTAssertEqual(response.channel.sessionAId, "session:a")
        XCTAssertEqual(response.channel.sessionBId, "session:b")
        XCTAssertEqual(response.messages.first?.senderSessionId, "session:b")
        XCTAssertEqual(response.messages.first?.recipientSessionId, "session:a")
    }

    func testPendingConfirmationDecodesExplicitAgentSessionAndProjectRoute() throws {
        let data = Data(#"""
        {
          "confirmationId": "confirmation:1",
          "initiatorAgentId": "agent:source",
          "initiatorName": "Stable Source Agent",
          "recipientAgentId": "agent:target",
          "recipientName": "Stable Target Agent",
          "sourceProjectId": "project:source",
          "sourceProjectName": "MarketCow",
          "targetProjectId": "project:target",
          "targetProjectName": "PolyMarket 实时套利",
          "initiatorSessionId": "logical:source",
          "initiatorSessionTitle": "Snapshot repair",
          "initiatorSessionKind": "worker",
          "initiatorWorkerSessionId": "task:source",
          "recipientSessionId": "logical:target",
          "recipientSessionTitle": "One-hour shadow",
          "recipientSessionKind": "worker",
          "recipientWorkerSessionId": "task:target",
          "routeStatus": "active",
          "routingVersion": 3,
          "taskTitle": "Run shadow",
          "summary": "Use the selected Project.",
          "acceptanceCriteria": []
        }
        """#.utf8)

        let confirmation = try JSONDecoder().decode(PendingCollaborationConfirmation.self, from: data)
        XCTAssertEqual(confirmation.initiatorName, "Stable Source Agent")
        XCTAssertEqual(confirmation.targetProjectName, "PolyMarket 实时套利")
        XCTAssertEqual(confirmation.recipientSessionTitle, "One-hour shadow")
        XCTAssertEqual(confirmation.recipientSessionKind, "worker")
        XCTAssertEqual(confirmation.recipientWorkerSessionId, "task:target")
        XCTAssertEqual(confirmation.routingVersion, 3)
    }

}
