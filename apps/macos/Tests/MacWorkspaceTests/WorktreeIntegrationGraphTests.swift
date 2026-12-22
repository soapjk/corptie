import Foundation
import Testing
@testable import CorptieMac

struct WorktreeIntegrationGraphTests {
    @Test(.enabled(if: ProcessInfo.processInfo.environment["CORPTIE_INTERACTION_TEST"] == "1"))
    func longDiagnosticExpansionReceivesMouseInputAndReachesTheScreen() async throws {
        let package = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
        let executable = package.appendingPathComponent(".build/debug/WorktreeDiagnosticInteractionHarness")
        let result = try await Task.detached {
            let process = Process(), output = Pipe()
            process.executableURL = executable
            process.standardOutput = output; process.standardError = output
            try process.run()
            let bytes = output.fileHandleForReading.readDataToEndOfFile()
            process.waitUntilExit()
            return (process.terminationStatus, String(decoding: bytes, as: UTF8.self))
        }.value
        print(result.1)
        #expect(result.0 == 0)
        #expect(result.1.contains("DIAGNOSTIC_INTERACTION_PASSED"),
                "Native host must report actual mouse-to-screen verification, not merely exit successfully.")
    }

    @MainActor @Test func driftRecoveryUsesServerActionsAndKeepsCompleteDiagnostics() throws {
        let bytes = Data(#"{"id":"job","repositoryId":"repo","status":"paused","phase":"failed","planFingerprint":"fingerprint","createdAt":"now","updatedAt":"now","availableActions":["repreflight","cancel"],"recovery":{"kind":"repreflight","message":"Generate a fresh plan"},"plan":{"repositoryId":"repo","mainWorktreeId":"main","mainPath":"/repo","inventoryVersion":"one","mergeOrder":[],"blockingRisks":[],"items":[]},"progress":{"completed":2,"total":5,"fraction":0.4},"audit":[{"at":"now","event":"execution_paused","code":"MAIN_HEAD_CHANGED"}]}"#.utf8)
        var value = try JSONSerialization.jsonObject(with: bytes) as! [String: Any]
        let diagnostic = String(repeating: "Git diagnostic\n", count: 2_000) + "LAST_DETAIL"
        value["diagnosticText"] = diagnostic
        let job = try JSONDecoder().decode(WorktreeIntegrationJob.self, from: JSONSerialization.data(withJSONObject: value))
        #expect(job.requiresPlanRegeneration)
        #expect(!job.supports("retry"))
        #expect(job.canCancel)
        #expect(job.diagnosticText == diagnostic)
        #expect(!job.shouldPoll)
    }

    @MainActor @Test func decodesReviewedDependencyGraphAndWaitingAcceptanceWithoutExecutionInternals() throws {
        let bytes = Data(#"""
        {"version":1,"requestedWorktreeIds":["child"],"includedWorktreeIds":["parent","child"],
         "addedWorktreeIds":["parent"],"steps":[
          {"id":"step:1","kind":"merge_children","rootWorkerSessionId":"task:parent","sourceWorktreeIds":["child"],
           "targetWorktreeId":"parent","sourceBranchNames":["task/child"],"targetBranchName":"task/parent"},
          {"id":"step:2","kind":"acceptance","rootWorkerSessionId":"task:parent","sourceWorktreeIds":[],
           "targetWorktreeId":"parent","sourceBranchNames":[],"targetBranchName":"task/parent"}]}
        """#.utf8)
        let graph = try JSONDecoder().decode(WorktreeIntegrationGraph.self, from: bytes)
        #expect(graph.addedWorktreeIds == ["parent"])
        #expect(graph.steps[0].label == "task/child → task/parent")
        #expect(graph.steps[1].label.contains("task/parent"))
        #expect(graph.steps[0].status == nil)
        let execution = Data(#"""
        {"phase":"steps","index":0,"acceptanceSessionId":"session:parent","steps":[
          {"id":"step:2","kind":"acceptance","rootWorkerSessionId":"task:parent","sourceWorktreeIds":[],
           "targetWorktreeId":"parent","sourceBranchNames":[],"targetBranchName":"task/parent",
           "status":"waiting","reason":"INTEGRATION_ACCEPTANCE_REQUIRED"}]}
        """#.utf8)
        let state = try JSONDecoder().decode(WorktreeIntegrationGraphExecution.self, from: execution)
        #expect(state.acceptanceSessionId == "session:parent")
        #expect(state.steps[state.index].status == "waiting")
    }

    @Test func mergeChoicesIncludeUncheckedBranchesAndPreserveWorktreeEligibility() throws {
        let json = #"""
        {
          "repositoryId":"repo","inventoryVersion":"1","mainWorktreeId":"wt:main","mainPath":"/repo","mainBranch":"main","pendingWorktreeCount":0,
          "worktrees":[
            {"worktreeId":"wt:main","path":"/repo","isMain":true,"availability":"available","branchName":"main","isDetached":false,"isLocked":false,"state":"clean","dirty":false,"changedFiles":[],"conflictFiles":[],"pendingIntegration":false,"associations":[]},
            {"worktreeId":"wt:lost","path":"/lost","isMain":false,"availability":"missing","branchName":"lost","isDetached":false,"isLocked":false,"state":"unavailable","changedFiles":[],"conflictFiles":[],"pendingIntegration":true,"associations":[]}
          ],
          "branches":[
            {"name":"main","headOid":"a","worktreeId":"wt:main","pendingIntegration":false,"upstreamGone":false,"status":"no_upstream"},
            {"name":"lost","headOid":"b","worktreeId":"wt:lost","pendingIntegration":true,"upstreamGone":false,"status":"no_upstream"},
            {"name":"unknown","headOid":"b","worktreePath":"/unscanned","pendingIntegration":true,"upstreamGone":false,"status":"no_upstream"},
            {"name":"release","headOid":"c","pendingIntegration":true,"upstreamGone":false,"status":"no_upstream"},
            {"name":"archived","headOid":"a","pendingIntegration":false,"upstreamGone":false,"status":"no_upstream"}
          ]
        }
        """#
        let project = try JSONDecoder().decode(ManagedGitRepository.self, from: Data(json.utf8))
        let choices = IntegrationBranchChoice.choices(in: project)
        #expect(choices.map(\.name) == ["main", "release", "archived"])
        #expect(choices.filter(\.pendingIntegration).map(\.name) == ["release"])
        #expect(choices.first?.worktree?.worktreeId == "wt:main")
        #expect(choices.last?.worktree == nil)
        let dirtyJSON = json.replacingOccurrences(of: #""dirty":false"#, with: #""dirty":true"#)
        let dirtyProject = try JSONDecoder().decode(ManagedGitRepository.self, from: Data(dirtyJSON.utf8))
        let main = try #require(IntegrationBranchChoice.choices(in: dirtyProject).first)
        let behind = IntegrationBranchComparison(name: "main", ahead: 0, behind: 3)
        #expect(main.shouldOffer(asSourceFor: choices[1], comparison: behind))
        #expect(!main.shouldOffer(asSourceFor: main, comparison: behind))
        #expect(!choices[0].shouldOffer(asSourceFor: choices[1], comparison: behind))
        #expect(choices[1].shouldOffer(asSourceFor: choices[0], comparison: .init(name: "release", ahead: 2, behind: 1)))
        #expect(!choices[1].shouldOffer(asSourceFor: choices[0], comparison: nil))
    }

    @Test func projectMergeOffersScannedUnboundBranchesWithAndWithoutCheckouts() throws {
        let binding = #"{"projectId":"p","worktreeId":"main","branchName":"main","revision":1,"status":"ready"}"#
        func tree(_ name: String, owner: String = "null", dirty: Bool = false) -> String {
            #"{"worktreeId":"\#(name)","path":"/repo/\#(name)","isMain":\#(name == "main"),"projectGitBinding":\#(owner),"availability":"available","branchName":"\#(name)","dirty":\#(dirty),"isDetached":false,"isLocked":false,"state":"clean","changedFiles":[],"conflictFiles":[],"pendingIntegration":true,"associations":[]}"#
        }
        let rows = [tree("main", owner: binding), tree("task", owner: binding), tree("external"),
                    tree("dirty", dirty: true), tree("other", owner: binding.replacingOccurrences(of: #""p""#, with: #""q""#))]
        let json = #"{"repositoryId":"repo","inventoryVersion":"1","mainWorktreeId":"main","mainPath":"/repo","pendingWorktreeCount":4,"worktrees":[\#(rows.joined(separator: ","))],"branches":[{"name":"local","headOid":"c","pendingIntegration":true,"upstreamGone":false,"status":"no_upstream"}]}"#
        let project = try JSONDecoder().decode(ManagedGitRepository.self, from: Data(json.utf8))
        let choices = IntegrationBranchChoice.choices(in: project)
        let main = try #require(choices.first)
        let offered = choices.filter {
            $0.shouldOffer(asSourceFor: main, comparison: .init(name: $0.name, ahead: $0.name == "dirty" ? 0 : 1, behind: 13))
        }
        #expect(offered.map(\.name) == ["task", "external", "dirty", "local"])
    }

    @Test func mainMergeEntryDoesNotDisableTheWholeRepositoryForHierarchicalMembers() throws {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let source = try String(contentsOf: root.appendingPathComponent("Sources/CopetsMac/WorktreeManagementView.swift"), encoding: .utf8)
        #expect(!source.contains(".disabled(inventory.worktrees.contains{$0.hierarchy != nil}"))
        #expect(source.contains("showingIntegrationSelection = true"))
        #expect(source.contains("graph.addedWorktreeIds"))
        #expect(source.contains("Open Parent Acceptance Session"))
    }
}
