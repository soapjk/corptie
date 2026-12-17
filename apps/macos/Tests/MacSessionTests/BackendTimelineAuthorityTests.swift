import Foundation
import Testing

@testable import CorptieMac

struct BackendTimelineAuthorityTests {
    @Test func onlyFailedSubmissionsCreateLocalRowsWhileViewportIntentPrecedesSend() throws {
        let sourceURL = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appending(path: "Sources/CopetsMac/Backend/SessionMessageController.swift")
        let source = try String(contentsOf: sourceURL, encoding: .utf8)
        let acknowledgement = try #require(source.range(
            of: "guard (200..<300).contains(httpResponse.statusCode)"
        ))
        let failure = try #require(source.range(of: "messageSender.failedSubmission("))
        let localFeedback = try #require(source.range(of: "timelineLocalOverlay.acknowledge(failure.text"))
        let viewport = try #require(source.range(of: "name: .sessionTimelineSubmissionAccepted"))
        let request = try #require(source.range(of: "messageSender.submitMessage("))
        #expect(viewport.lowerBound < request.lowerBound)
        #expect(failure.lowerBound > acknowledgement.upperBound)
        #expect(localFeedback.lowerBound > failure.upperBound)
        #expect(!source.contains("submitting: true"))
        #expect(!source.contains("appendAcknowledgedUserMessage("))
        #expect(!source.contains("appendOptimisticUserMessage"))
    }
}
