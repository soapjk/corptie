import Foundation
import Testing
@testable import CorptieMac

struct SessionMessageLoadFailureInteractionTests {
    @Test
    func failedColdHistoryLoadPublishesAnActionableErrorAndEndsLoading() throws {
        let sync = try source("Backend/SessionTimelineSyncController.swift")
        #expect(sync.contains("case .failed, .protocolUnsupported:"))
        #expect(sync.contains("selectedTimelineLoadError = page.activity"))
        #expect(sync.contains("isLoadingDetail = false"))
    }

    @Test
    func messageFailureRetriesTheSessionDisplayedInTheWindow() throws {
        let view = try source("Conversation/SessionConversationContent.swift")
        let emptyStates = try source("Conversation/ConversationEmptyStates.swift")
        let failureViewStart = try #require(emptyStates.range(of: "struct SessionMessageLoadFailureView"))
        let failureView = emptyStates[failureViewStart.lowerBound..<emptyStates.endIndex]

        #expect(view.contains("backendClient.selectedTimelineLoadError"))
        #expect(view.contains("Task { await backendClient.reloadSessionMessages(for: session) }"))
        #expect(!view.contains("reloadSelectedSessionMessages()"))
        #expect(failureView.contains("Text(L10n(\"Messages could not be loaded\"))"))
        #expect(failureView.contains("Button(L10n(\"Reload messages\"), action: retry)"))
    }

    private func source(_ fileName: String) throws -> String {
        let sourceRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/CopetsMac")
        return try String(
            contentsOf: sourceRoot.appendingPathComponent(fileName),
            encoding: .utf8
        )
    }
}
