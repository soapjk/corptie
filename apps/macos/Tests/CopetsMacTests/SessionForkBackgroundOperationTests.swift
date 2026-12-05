import CorptieConversation
import Foundation
import Testing
@testable import CorptieMac

@MainActor
struct SessionForkBackgroundOperationTests {
    @Test
    func submissionReturnsBeforeWorkCompletesAndDeduplicatesRequest() async {
        let background = SessionForkBackgroundOperation()
        let gate = AsyncStream<Void>.makeStream()
        var completed = false
        var duplicateStarted = false

        background.run(requestID: "fork:test") {
            for await _ in gate.stream { break }
            completed = true
        }
        background.run(requestID: "fork:test") { duplicateStarted = true }

        #expect(background.isRunning("fork:test"))
        #expect(!completed)
        #expect(!duplicateStarted)

        gate.continuation.yield()
        for _ in 0..<100 where background.isRunning("fork:test") { await Task.yield() }
        #expect(completed)
        #expect(!background.isRunning("fork:test"))
        #expect(!duplicateStarted)
    }

    @Test
    func sheetDismissesBeforeAwaitingForkAndNotifiesWithoutAutoSelection() throws {
        let source = try String(contentsOf: sourceURL(), encoding: .utf8)
        let sharedURL = sourceURL().deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appending(path: "packages/CorptieConversation/Sources/CorptieConversation/ConversationForkSheet.swift")
        let shared = try String(contentsOf: sharedURL, encoding: .utf8)
        let create = try #require(shared.range(of: "@MainActor private func create()"))
        let body = shared[create.lowerBound...]
        #expect(body.contains("SessionForkBackgroundOperation.shared.run(requestID: requestID)"))
        #expect(body.contains("        dismiss()"))
        #expect(source.contains("selectImmediately: false"))
        #expect(!source.contains("backendClient.select(session:"))
        #expect(source.contains("OperationNotificationManager.shared.complete"))
    }

    private func sourceURL() -> URL {
        URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appending(path: "Sources/CopetsMac/SessionForkSheet.swift")
    }
}
