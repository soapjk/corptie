import Foundation
import Testing
@testable import CorptieMac

@MainActor
struct RepositoryWorktreeActionErrorTests {
    @Test
    func integrationEntryExplainsEveryNonRunnableState() {
        #expect(RepositoryWorktreeIntegrationEntryState(
            eligibleCount: 1, conflictCount: 0, isRunning: false
        ) == .ready)
        #expect(RepositoryWorktreeIntegrationEntryState(
            eligibleCount: 0, conflictCount: 0, isRunning: false
        ) == .noEligibleWorktrees)
        #expect(RepositoryWorktreeIntegrationEntryState(
            eligibleCount: 2, conflictCount: 1, isRunning: false
        ) == .unresolvedConflicts)
        #expect(RepositoryWorktreeIntegrationEntryState(
            eligibleCount: 2, conflictCount: 0, isRunning: true
        ) == .running)
    }

    @Test
    func integrationLaunchGateRejectsRepeatedStartsUntilCompletion() {
        var gate = RepositoryWorktreeIntegrationLaunchGate()

        let firstStart = gate.begin()
        #expect(firstStart)
        #expect(gate.isRunning)
        let duplicateStart = gate.begin()
        #expect(!duplicateStart)

        gate.finish()

        #expect(!gate.isRunning)
        let nextStart = gate.begin()
        #expect(nextStart)
    }

    @Test
    func oneClickEntryRoutesClicksAndOnlyDisablesWhileRunning() throws {
        let source = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/CopetsMac/ProjectWorkspace/ProjectWorktreeManagerView.swift")
        let contents = try String(contentsOf: source, encoding: .utf8)

        #expect(contents.contains("handleIntegrationEntry(integrationEntryState)"))
        #expect(contents.contains("case .ready:\n            backendClient.dismissRepositoryWorktreeActionError()\n            showingIntegrationConfirmation = true"))
        #expect(contents.contains(".disabled(integrationEntryState == .running)"))
        #expect(contents.contains("No completed Worktrees are eligible for integration."))
        #expect(contents.contains("Worktree integration failures"))
        #expect(!contents.contains("integrationStatus.eligibleWorktrees.isEmpty\n                                ||"))
    }

    @Test
    func actionErrorSurvivesSessionStreamReconnection() {
        let client = BackendClient()

        client.recordRepositoryWorktreeActionError("Merge conflict in server.mjs")
        client.markBackendConnectedFromSessionStream()

        #expect(client.lastError == nil)
        #expect(client.repositoryWorktreeActionError == "Merge conflict in server.mjs")
    }

    @Test
    func actionErrorCanBeDismissedExplicitly() {
        let client = BackendClient()
        client.recordRepositoryWorktreeActionError("Merge failed")

        client.dismissRepositoryWorktreeActionError()

        #expect(client.repositoryWorktreeActionError == nil)
    }
}
