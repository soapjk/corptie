import Foundation
import SwiftUI
import Testing
import CorptieClientCore
import CorptieClientSecurity
@testable import CorptieMobileState

@Suite(.serialized) @MainActor
struct PadWorktreeTests {
    @Test func cleanupIsBoundToTheReviewedHostAndDoesNotReplayOnReconnect() async throws {
        let (store, connection) = try fixture()
        let data = Data(#"{"name":"old","headOid":"tip","upstreamGone":false,"pendingIntegration":false,"status":"no_upstream","canDeleteMerged":true,"mainComparison":{"target":"main","targetHeadOid":"base","ahead":0,"behind":1}}"#.utf8)
        let branch = try JSONDecoder().decode(ClientIntegrationBranch.self, from: data)
        let request = try #require(ClientBranchCleanupRequest([branch]))
        WorktreeStateProtocol.serveRepository = true
        connection.connected = true
        await store.load("repo:test", connection: connection)
        let owner = connection.automationNotificationScope
        WorktreeStateProtocol.calls = []
        await store.deleteMergedBranches(request, repositoryID: "repo:test", owner: "other", connection: connection)
        await store.deleteMergedBranches(request, repositoryID: "repo:other", owner: owner, connection: connection)
        connection.networkAvailable = false
        await store.deleteMergedBranches(request, repositoryID: "repo:test", owner: owner, connection: connection)
        connection.networkAvailable = true
        #expect(WorktreeStateProtocol.calls.isEmpty)
        await store.deleteMergedBranches(request, repositoryID: "repo:test", owner: owner, connection: connection)
        #expect(WorktreeStateProtocol.calls == ["POST /client/v1/worktrees/repositories/repo:test/branches"])
        #expect(store.notice?.contains("已删除 1 个本地分支") == true)
    }

    private func policyJob(version: Int = 1) throws -> ClientWorktreeJob {
        try JSONDecoder().decode(ClientWorktreeJob.self, from: policyData(version: version))
    }

    private func policyData(version: Int = 1, supportedActions: [String] = ["ignore", "track"]) throws -> Data {
        var value = try JSONSerialization.jsonObject(with: Data(Self.job.utf8)) as! [String: Any]
        value["status"] = "paused"
        value["availableActions"] = ["resolve_commit_policy", "cancel"]
        value["commitPolicyBlocker"] = ["id": "blocker", "version": version, "worktreeId": "source",
            "files": [["path": "plan.md", "supportedActions": supportedActions, "appliedAction": NSNull()]]] as [String: Any]
        return try JSONSerialization.data(withJSONObject: value)
    }

    @Test func markdownVersionChangeNeverReusesAnOlderDecision() async throws {
        let (store, connection) = try fixture()
        let reviewed = try policyJob()
        store.job = try policyJob(version: 2)
        #expect(!PadWorktreeStore.markdownReviewMatches(reviewed, current: store.job))
        #expect(!(await store.handleMarkdown(jobID: reviewed.id, decisions: [.init(path: "plan.md", action: "track")],
            reviewedJob: reviewed, connection: connection)))
        #expect(WorktreeStateProtocol.calls.isEmpty)
        #expect(store.errorMessage?.contains("处理要求已变化") == true)
    }

    @Test func markdownOwnerConflictExplainsHowToRecoverEvenWithOnlyAnErrorCode() {
        let code = "COMMIT_POLICY_ARTIFACT_OWNER_AMBIGUOUS"
        let reason = "无法确定 Artifact 所属项目，请核对来源工作树和目标项目的绑定后重新生成集成计划。"
        for detail in [nil, reason] {
            let message = PadWorktreeFailure.describe(ClientServiceFailure(statusCode: 409, code: code, message: detail),
                stage: "处理 Markdown 文件", mutation: true)
            #expect(message == "处理 Markdown 文件：\(reason)\n\(code) · HTTP 409")
        }
    }

    @Test func trackedMarkdownDeletionConflictKeepsTheReviewAndExplainsTheRefusal() async throws {
        let (store, connection) = try fixture()
        let reviewed = try JSONDecoder().decode(ClientWorktreeJob.self, from: policyData(supportedActions: ["delete", "artifact"]))
        store.job = reviewed
        WorktreeStateProtocol.response = { _ in (409, #"{"code":"COMMIT_POLICY_FILE_TRACKED"}"#) }
        #expect(!(await store.handleMarkdown(jobID: reviewed.id, decisions: [.init(path: "plan.md", action: "delete")],
            reviewedJob: reviewed, connection: connection)))
        #expect(WorktreeStateProtocol.calls == ["POST /client/v1/worktrees/jobs/job:test/actions/commit-policy-decisions"])
        #expect(PadWorktreeStore.markdownReviewMatches(reviewed, current: store.job))
        let message = try #require(store.errorMessage)
        #expect(message.contains("文件已被 Git 跟踪"))
        #expect(message.contains("来源分支和目标分支"))
        #expect(message.contains("COMMIT_POLICY_FILE_TRACKED · HTTP 409"))
        #expect(!message.contains("未确认"))
    }

    @Test func markdownDecisionsRequireReviewAndExactSupportedPathsAndActions() async throws {
        let (store, connection) = try fixture()
        let reviewed = try policyJob()
        store.job = reviewed
        #expect(!(await store.handleMarkdown(jobID: reviewed.id, decisions: [.init(path: "plan.md", action: "track")], connection: connection)))
        let choices: [[ClientWorktreeMarkdownDecision]] = [[], [.init(path: "other.md", action: "track")],
            [.init(path: "plan.md", action: "delete")], [.init(path: "plan.md", action: "track"), .init(path: "plan.md", action: "track")]]
        for choice in choices {
            #expect(!(await store.handleMarkdown(jobID: reviewed.id, decisions: choice, reviewedJob: reviewed, connection: connection)))
        }
        #expect(WorktreeStateProtocol.calls.isEmpty)
    }

    @Test func markdownReviewInvalidatesWhenResidueOrSupportedActionsChange() throws {
        let reviewed = try policyJob()
        #expect(PadWorktreeStore.markdownReviewMatches(reviewed, current: reviewed))
        var value = try JSONSerialization.jsonObject(with: policyData()) as! [String: Any]
        value["commitPolicyResidue"] = ["id": "residue", "paths": ["old.md"], "supportedActions": ["keep_ignore"]]
        let residue = try JSONDecoder().decode(ClientWorktreeJob.self, from: JSONSerialization.data(withJSONObject: value))
        #expect(!PadWorktreeStore.markdownReviewMatches(reviewed, current: residue))
        var changed = try JSONSerialization.jsonObject(with: policyData()) as! [String: Any]
        var blocker = changed["commitPolicyBlocker"] as! [String: Any]
        var files = blocker["files"] as! [[String: Any]]
        files[0]["supportedActions"] = ["ignore"]
        blocker["files"] = files
        changed["commitPolicyBlocker"] = blocker
        let supportedActionsChanged = try JSONDecoder().decode(ClientWorktreeJob.self, from: JSONSerialization.data(withJSONObject: changed))
        #expect(!PadWorktreeStore.markdownReviewMatches(reviewed, current: supportedActionsChanged))
        #expect(!PadWorktreeStore.markdownReviewMatches(nil, current: reviewed))
    }

    @Test func rollbackCannotBePreparedFromAnUnconfirmedPlanOrConfirmedWithoutAReview() async throws {
        let (store, connection) = try fixture()
        store.job = try JSONDecoder().decode(ClientWorktreeJob.self, from: Data(Self.job.utf8))
        do { _ = try await store.prepareRollback(jobID: "job:test", connection: connection); Issue.record("Unexpected prepare") } catch { }
        do { try await store.confirmRollback(jobID: "job:test", reviewID: "invented", discardChanges: true,
            includeAdditionalCommits: true, connection: connection); Issue.record("Unexpected rollback") } catch { }
        #expect(WorktreeStateProtocol.calls.isEmpty)
    }

    @Test func acceptedMarkdownDecisionsSendTheReviewedVersionOnce() async throws {
        let (store, connection) = try fixture()
        let reviewed = try policyJob()
        store.job = reviewed
        WorktreeStateProtocol.response = { _ in (200, "{\"job\":\(Self.job)}") }
        #expect(await store.handleMarkdown(jobID: reviewed.id, decisions: [.init(path: "plan.md", action: "track")],
            reviewedJob: reviewed, connection: connection))
        #expect(WorktreeStateProtocol.calls == ["POST /client/v1/worktrees/jobs/job:test/actions/commit-policy-decisions"])
    }

    private func rollbackFixture(_ store: PadWorktreeStore, targets: String = "[]") throws {
        let reviewJob = Self.job.replacingOccurrences(of: "awaiting_confirmation", with: "paused")
            .replacingOccurrences(of: "\"phase\":\"plan\"", with: "\"phase\":\"rollback_review\"")
            .replacingOccurrences(of: "[\"confirm\",\"cancel\"]", with: "[\"rollback\",\"resume\",\"cancel\"]")
        store.job = try JSONDecoder().decode(ClientWorktreeJob.self, from: Data(reviewJob.utf8))
        WorktreeStateProtocol.response = { _ in (200, "{\"job\":\(reviewJob),\"rollback\":{\"id\":\"review:exact\",\"jobId\":\"job:test\",\"targets\":\(targets)}}") }
    }

    @Test func rollbackRequiresTheLatestPreparedReviewAndCannotReplayAfterFailure() async throws {
        let (store, connection) = try fixture()
        try rollbackFixture(store)
        _ = try await store.prepareRollback(jobID: "job:test", connection: connection)
        #expect(!store.jobBusy)
        WorktreeStateProtocol.calls = []
        do { try await store.confirmRollback(jobID: "job:test", reviewID: "stale", discardChanges: false,
            includeAdditionalCommits: false, connection: connection); Issue.record("Stale review accepted") } catch { }
        #expect(WorktreeStateProtocol.calls.isEmpty)
        WorktreeStateProtocol.response = { _ in (409, #"{"code":"ROLLBACK_REVIEW_REQUIRED","error":"Review changed"}"#) }
        for _ in 0..<2 {
            do { try await store.confirmRollback(jobID: "job:test", reviewID: "review:exact", discardChanges: false,
                includeAdditionalCommits: false, connection: connection); Issue.record("Unexpected rollback success") } catch { }
        }
        #expect(WorktreeStateProtocol.calls.count == 1, "A failed write invalidates the review; it is never silently replayed")
    }

    @Test func rollbackDoesNotDiscardEditsOrExtraHistoryWithoutBothChoices() async throws {
        let (store, connection) = try fixture()
        let targets = #"[{"worktreeId":"main","path":"/fixture","baselineHead":"before","currentHead":"after","changedFiles":["edit"],"ownedCommits":[],"additionalCommits":["extra"],"requiresPreservation":true,"published":true,"mode":"review_additional_history"}]"#
        try rollbackFixture(store, targets: targets)
        _ = try await store.prepareRollback(jobID: "job:test", connection: connection)
        WorktreeStateProtocol.calls = []
        for (discard, history) in [(false, false), (true, false), (false, true)] {
            do { try await store.confirmRollback(jobID: "job:test", reviewID: "review:exact", discardChanges: discard,
                includeAdditionalCommits: history, connection: connection); Issue.record("Missing consent accepted") } catch { }
        }
        #expect(WorktreeStateProtocol.calls.isEmpty)
    }

    @Test func nullRollbackPreviewRequiresRecheckWithoutInventingAReview() async throws {
        let (store, connection) = try fixture()
        try rollbackFixture(store)
        let reviewJob = try #require(store.job)
        let json = Self.job.replacingOccurrences(of: "awaiting_confirmation", with: "paused")
            .replacingOccurrences(of: "\"phase\":\"plan\"", with: "\"phase\":\"rollback_review\"")
            .replacingOccurrences(of: "[\"confirm\",\"cancel\"]", with: "[\"rollback\",\"resume\",\"cancel\"]")
        WorktreeStateProtocol.response = { _ in (200, "{\"job\":\(json),\"rollback\":null}") }
        let state = try await store.prepareRollback(jobID: reviewJob.id, connection: connection)
        guard case .blocked = state else { Issue.record("Invalid rollback preview must expose recheck"); return }
        #expect(!store.jobBusy)
        WorktreeStateProtocol.calls = []
        do { try await store.confirmRollback(jobID: reviewJob.id, reviewID: "invented", discardChanges: true,
            includeAdditionalCommits: true, connection: connection); Issue.record("Missing review accepted") } catch { }
        #expect(WorktreeStateProtocol.calls.isEmpty)
    }

    @Test func markdownDecisionsCannotBeSentToAReplacementOrUnrelatedJob() async throws {
        let (store, connection) = try fixture()
        store.job = try JSONDecoder().decode(ClientWorktreeJob.self, from: Data(Self.job.utf8))
        #expect(!(await store.handleMarkdown(jobID: "another-job", decisions: [.init(path: "plan.md", action: "delete")], connection: connection)))
        #expect(WorktreeStateProtocol.calls.isEmpty)
        #expect(!(await store.handleMarkdown(jobID: "job:test", decisions: [.init(path: "plan.md", action: "delete")], connection: connection)))
        #expect(WorktreeStateProtocol.calls.isEmpty)
        #expect(store.errorMessage?.contains("处理要求已变化") == true)
    }
    @Test func serverFailurePreservesFullTextAndUnavailableRetryIsExplained() async throws {
        let full = String(repeating: "Git error line\n", count: 2_000) + "LAST_GIT_DETAIL"
        let message = PadWorktreeFailure.describe(ClientServiceFailure(statusCode: 500,
            code: "MERGE_FAILED", message: full), stage: "继续合并", mutation: true)
        #expect(message.contains(full))
        let (store, connection) = try fixture()
        let json = Self.job.replacingOccurrences(of: "\"status\":\"awaiting_confirmation\"",
            with: "\"status\":\"paused\",\"availableActions\":[\"repreflight\",\"cancel\"],\"recovery\":{\"kind\":\"repreflight\",\"message\":\"必须重新生成计划\"}")
        store.job = try JSONDecoder().decode(ClientWorktreeJob.self, from: Data(json.utf8))
        #expect(!(await store.jobAction("retry", connection: connection)))
        #expect(store.errorMessage == "必须重新生成计划")
        #expect(WorktreeStateProtocol.calls.isEmpty)
    }
    private func fixture() throws -> (PadWorktreeStore, PadConnection) {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [WorktreeStateProtocol.self]
        let connection = PadConnection(transportOverride: try BackendTransport(
            endpoint: BackendEndpoint(URL(string: "http://127.0.0.1:1")!), configuration: configuration))
        connection.serverID = "worktree-test-\(UUID())"
        let store = PadWorktreeStore()
        store.detail = try JSONDecoder().decode(ClientManagedRepositoryDetail.self, from: Data(Self.repository.utf8))
        WorktreeStateProtocol.calls = []
        WorktreeStateProtocol.failPost = false
        WorktreeStateProtocol.serveRepository = false
        WorktreeStateProtocol.response = nil
        return (store, connection)
    }

    @Test func busyFailureNamesTheBlockingSessionAndRetainsLegacyFallback() throws {
        let context = try JSONDecoder().decode(ClientWorktreeBusyContext.self, from: Data(#"{"sessionTitle":"Busy Session","reason":"UNSETTLED_DELIVERY","count":3}"#.utf8))
        let message = PadWorktreeFailure.describe(ClientServiceFailure(statusCode: 409,
            code: "TASK_HIERARCHY_BUSY", busyContext: context), stage: "准备合并")
        #expect(message.contains("Busy Session"))
        #expect(message.contains("3 条"))
        #expect(message.contains("未结束的消息投递"))
        let legacy = PadWorktreeFailure.describe(ClientServiceFailure(statusCode: 409,
            code: "TASK_HIERARCHY_BUSY"), stage: "准备合并")
        #expect(legacy.contains("会话或 Git 操作"))
    }

    @Test func simultaneousCandidateRequestsOnlySendOnce() async throws {
        let (store, connection) = try fixture()
        let first = Task {
            await store.prepareCandidate(connection: connection) {
                try ClientWorktreePlanRequest(operation: .merge, sources: ["source"], target: "main")
            }
        }
        let second = Task {
            await store.prepareCandidate(connection: connection) {
                try ClientWorktreePlanRequest(operation: .merge, sources: ["source"], target: "main")
            }
        }
        let results = [await first.value, await second.value]
        #expect(results.compactMap { $0?.id } == ["candidate:test"])
        #expect(WorktreeStateProtocol.calls == [
            "POST /client/v1/worktrees/repositories/repo:test/integration-candidates"
        ])
        #expect(store.job == nil)
        #expect(!store.planning)
    }

    @Test func disconnectedRepositoryReadRecoversWithoutReopening() async throws {
        actor Attempts {
            var count = 0
            func next() -> Int { count += 1; return count }
        }
        let attempts = Attempts()
        let payload = Data(Self.repository.utf8)
        let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1:1")!), data: { request in
            guard request.httpMethod == "GET", request.url?.lastPathComponent == "repo:test" else {
                throw URLError(.resourceUnavailable)
            }
            if await attempts.next() == 1 { throw CloudRelayTransportError.disconnected }
            return (payload, HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }, bytes: { _ in throw URLError(.unsupportedURL) })
        let connection = PadConnection(transportOverride: transport)
        connection.connected = true
        let store = PadWorktreeStore()
        await store.load("repo:test", connection: connection)
        #expect(await attempts.count == 2)
        #expect(store.detail?.repository.id == "repo:test")
        #expect(store.errorMessage == nil)
        #expect(!store.loading)
    }

    @MainActor private final class PollProbe { var received = false }

    @Test func pollingResponseCannotReplaceANewerCommandSnapshot() async throws {
        let store = PadWorktreeStore()
        let probe = PollProbe()
        let running = Self.job.replacingOccurrences(of: "awaiting_confirmation", with: "running")
        let repository = Self.repository.replacingOccurrences(of: "\"latestJob\":null", with: "\"latestJob\":\(running)")
        let completed = try JSONDecoder().decode(ClientWorktreeJob.self, from: Data(Self.job
            .replacingOccurrences(of: "awaiting_confirmation", with: "completed")
            .replacingOccurrences(of: "fingerprint:one", with: "fingerprint:new").utf8))
        let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1:1")!), data: { request in
            let json: String
            if request.url!.path == "/client/v1/worktrees/repositories/repo:test" { json = repository }
            else if request.url!.path == "/client/v1/worktrees/jobs/job:test" {
                // A command finishes while this older GET is still in flight.
                await MainActor.run { store.job = completed; probe.received = true }
                json = "{\"job\":\(running)}"
            } else { throw URLError(.resourceUnavailable) }
            return (Data(json.utf8), HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil,
                headerFields: ["Content-Type": "application/json"])!)
        }, bytes: { _ in throw URLError(.unsupportedURL) })
        let connection = PadConnection(transportOverride: transport)
        connection.serverID = "poll-test-\(UUID())"
        defer {
            store.reset()
            UserDefaults.standard.removeObject(forKey: "corptie.worktree.job:\(connection.serverID):\(connection.address):repo:test")
        }
        await store.load("repo:test", connection: connection)
        let deadline = ContinuousClock.now + .seconds(3)
        while !probe.received, ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(10)) }
        #expect(probe.received)
        try await Task.sleep(for: .milliseconds(100))
        #expect(store.job == completed)
    }

    @Test func staleReviewedPlanNeverConfirmsTheReplacement() async throws {
        let (store, connection) = try fixture()
        let reviewed = try JSONDecoder().decode(ClientWorktreeJob.self, from: Data(Self.job.utf8))
        store.job = try JSONDecoder().decode(ClientWorktreeJob.self, from: Data(Self.job.replacingOccurrences(of: "fingerprint:one", with: "fingerprint:two").utf8))
        await store.jobAction("confirm", reviewedJob: reviewed, connection: connection)
        #expect(WorktreeStateProtocol.calls.isEmpty)
        #expect(store.errorMessage?.contains("重新查看") == true)
    }

    @Test func cancelTargetsTheSameDraftDespiteFingerprintRefresh() async throws {
        let (store, connection) = try fixture()
        let reviewed = try JSONDecoder().decode(ClientWorktreeJob.self, from: Data(Self.job.utf8))
        store.job = try JSONDecoder().decode(ClientWorktreeJob.self, from: Data(Self.job.replacingOccurrences(of: "fingerprint:one", with: "fingerprint:two").utf8))
        let cancelled = await store.jobAction("cancel", reviewedJob: reviewed, connection: connection)
        #expect(cancelled)
        #expect(WorktreeStateProtocol.calls.contains("POST /client/v1/worktrees/jobs/job:test/actions/cancel"))
    }

    @Test func successfulServiceActionWithFailedReadIsNotReportedAsFailedMutation() async throws {
        let (store, connection) = try fixture()
        await store.serviceAction("restart", connection: connection)
        #expect(store.errorMessage == nil)
        #expect(store.notice?.contains("已提交，但状态读取失败") == true)
        #expect(WorktreeStateProtocol.calls.filter { $0.hasPrefix("POST") }.count == 1)
        #expect(!store.serviceBusy)
    }

    @Test func repositoryRendersWhenOptionalDevelopmentServiceFails() async throws {
        let (store, connection) = try fixture()
        store.detail = nil
        WorktreeStateProtocol.serveRepository = true
        await store.load("repo:test", connection: connection)
        #expect(store.detail?.repository.id == "repo:test")
        #expect(store.service == nil)
        #expect(store.errorMessage == nil)
        #expect(!store.loading)
    }

    @Test func staleHierarchyStopsBeforeRequestingACandidate() async throws {
        let (store, connection) = try fixture()
        let candidate = await store.prepareCandidate(connection: connection) {
            throw ClientServiceFailure(statusCode: 409, code: "WORKTREE_BINDING_CHANGED")
        }
        #expect(candidate == nil)
        #expect(store.errorMessage?.contains("请刷新后重试") == true)
        #expect(WorktreeStateProtocol.calls.isEmpty)
        #expect(!store.planning)
    }

    @Test func rejectedPlanKeepsConcreteErrorAndDoesNotRetry() async throws {
        let (store, connection) = try fixture()
        WorktreeStateProtocol.failPost = true
        _ = await store.prepareCandidate(connection: connection) {
            try ClientWorktreePlanRequest(operation: .merge, sources: ["source"], target: "main")
        }
        #expect(store.errorMessage?.contains("BRANCH_OPERATION_INVALID") == true)
        #expect(WorktreeStateProtocol.calls.count == 1)
        #expect(!store.planning)
    }

    @Test func mergeSelectionDefaultsToEveryPendingNonMainWorktree() throws {
        func tree(_ id: String, main: Bool = false, pending: Bool) -> String {
            #"{"worktreeId":"\#(id)","path":"/repo/\#(id)","isMain":\#(main),"availability":"available","branchName":"\#(id)","isDetached":false,"isLocked":false,"state":"readyToMerge","changedFiles":[],"conflictFiles":[],"pendingIntegration":\#(pending),"associations":[]}"#
        }
        let actions = ["createChild", "mergeChildren", "syncChildren", "mergeToParent", "syncFromParent", "syncFromMain", "promoteToMain"]
            .map { #""\#($0)":{"available":false}"# }.joined(separator: ",")
        let parent = String(tree("parent", pending: false).dropLast())
            + #","hierarchy":{"version":1,"role":"parent","workerSessionId":"p","rootWorkerSessionId":"p","bindingRevision":1,"hierarchyRevision":1,"comparison":{"kind":"main","worktreeId":"main"},"childCount":1,"actions":{\#(actions)}}}"#
        let json = #"{"repositoryId":"repo:test","inventoryVersion":"1","mainWorktreeId":"main","mainPath":"/repo","pendingWorktreeCount":2,"worktrees":["#
            + [tree("main", main: true, pending: false), tree("one", pending: true),
               parent, tree("two", pending: true)].joined(separator: ",") + "]}"
        let inventory = try JSONDecoder().decode(ClientManagedGitRepository.self, from: Data(json.utf8))
        let candidates = PadWorktreePlanScope.main.candidates(in: inventory)
        #expect(candidates.map(\.worktreeId) == ["one", "parent", "two"])
        #expect(candidates.filter(\.pendingIntegration).map(\.worktreeId) == ["one", "two"])
        #expect(PadWorktreePlanDefaults.sources(in: inventory) == ["one", "two"])
    }

    @Test func branchOperationsOnlyOfferSourcesForTheSelectedMaintenanceOrExternalTarget() throws {
        let binding = #"{"projectId":"p","worktreeId":"main","branchName":"main","revision":1,"status":"ready"}"#
        func tree(_ id: String, bound: Bool) -> String {
            #"{"worktreeId":"\#(id)","path":"/repo/\#(id)","isMain":\#(id == "main"),"projectGitBinding":\#(bound ? binding : "null"),"availability":"available","branchName":"\#(id)","isDetached":false,"isLocked":false,"state":"clean","changedFiles":[],"conflictFiles":[],"pendingIntegration":true,"associations":[]}"#
        }
        let rows = [tree("main", bound: true), tree("task", bound: true), tree("external", bound: false), tree("peer", bound: false)]
        let json = #"{"repositoryId":"repo","inventoryVersion":"1","mainWorktreeId":"main","mainPath":"/repo","pendingWorktreeCount":3,"worktrees":["#
            + rows.joined(separator: ",") + "]}"
        let inventory = try JSONDecoder().decode(ClientManagedGitRepository.self, from: Data(json.utf8))
        #expect(PadWorktreePlanScope.main.candidates(in: inventory).map(\.worktreeId) == ["task", "external", "peer"])
        #expect(PadWorktreePlanDefaults.sources(in: inventory) == ["task"])
        #expect(PadWorktreePlanDefaults.targets(in: inventory, operation: .synchronize).map(\.worktreeId) == ["main", "external", "peer"])
        #expect(PadWorktreePlanScope.custom.candidates(in: inventory, targetID: "external").map(\.worktreeId) == ["peer"])
        #expect(PadWorktreePlanScope.custom.candidates(in: inventory, targetID: "gone").isEmpty)
        let options = PadBranchOptions(inventory: inventory, branches: ["main", "task", "external"])
        let entries = Data(#"[{"name":"task","ahead":2,"behind":1},{"name":"peer","ahead":2,"behind":0}]"#.utf8)
        let comparisons = try JSONDecoder().decode([ClientBranchComparison].self, from: entries)
        #expect(options.targets == ["main", "external"])
        #expect(options.sources(comparisons, for: "main").map(\.name) == ["task", "peer"])
        #expect(options.sources(comparisons, for: "external").map(\.name) == ["peer"])
    }

    @Test func phoneWorktreesKeepDirtyAndConflictingMergedBranchesVisibleWithTasks() throws {
        func tree(_ id: String, main: Bool = false, dirty: Bool = false, conflict: Bool = false,
                  missing: Bool = false, pending: Bool = false) throws -> ClientManagedWorktree {
            let fields: [String: Any] = [
                "worktreeId": id, "path": "/repo/" + id, "isMain": main, "isLocked": false,
                "availability": missing ? "missing" : "available", "isDetached": false,
                "dirty": dirty, "state": "active", "changedFiles": [], "mergedIntoMain": true,
                "conflictFiles": conflict ? ["A.swift"] : [], "pendingIntegration": pending, "associations": []
            ]
            return try JSONDecoder().decode(ClientManagedWorktree.self, from: JSONSerialization.data(withJSONObject: fields))
        }
        let groups = try PadWorktreeGroups([
            tree("main", main: true), tree("clean"), tree("modified", dirty: true),
            tree("conflict", conflict: true), tree("missing", missing: true), tree("pending", pending: true)
        ])
        #expect(groups.roots.map(\.id) == ["main"])
        #expect(groups.tasks.map(\.id) == ["modified", "conflict", "pending"])
        #expect(groups.merged.map(\.id) == ["clean"])
        #expect(groups.count == 5 && groups.attention == 1 && groups.pending == 1)
        let attention = PadWorktreeGroups(groups.tasks, filter: .attention)
        #expect(attention.tasks.map(\.id) == ["conflict"])
        #expect(attention.pending == 1)
    }
    @Test func filtersKeepCountsAndRevealMatchingCollapsedDescendants() throws {
        let actions = ["createChild", "mergeChildren", "syncChildren", "mergeToParent", "syncFromParent", "syncFromMain", "promoteToMain"]
            .map { #""\#($0)":{"available":false}"# }.joined(separator: ",")
        func tree(_ id: String, parent: String? = nil) throws -> ClientManagedWorktree {
            let owner = parent.map { "\"\($0)\"" } ?? "null"
            let json = #"""
            {"worktreeId":"\#(id)","path":"/repo/\#(id)","isMain":false,"isLocked":false,"availability":"available",
             "branchName":"feature/\#(id)","isDetached":false,"dirty":false,"state":"active","changedFiles":[],"mergedIntoMain":true,
             "conflictFiles":[],"pendingIntegration":\#(parent != nil),
             "associations":[{"logicalSessionId":"s","taskTitle":"任务 \#(id)","active":true}],
             "hierarchy":{"version":1,"role":"\#(parent == nil ? "parent" : "child")","workerSessionId":"\#(id)",
                "rootWorkerSessionId":"root","parentWorktreeId":\#(owner),"bindingRevision":1,"hierarchyRevision":1,
                "comparison":{"kind":"main","worktreeId":"main"},"childCount":\#(parent == nil ? 1 : 0),"actions":{\#(actions)}}}
            """#
            return try JSONDecoder().decode(ClientManagedWorktree.self, from: Data(json.utf8))
        }
        let trees = try [tree("leaf", parent: "mid"), tree("root"), tree("mid", parent: "root")]
        let all = PadWorktreeGroups(trees)
        #expect(all.tasks.map(\.id) == ["root", "mid", "leaf"])
        #expect(all.parents == ["root", "mid"])
        let collapsed = PadWorktreeGroups(trees, collapsed: ["root"])
        #expect(collapsed.tasks.map(\.id) == ["root"])
        #expect(collapsed.count == 3 && collapsed.pending == 2)
        #expect(PadWorktreeGroups(trees, filter: .pending, collapsed: ["root"]).tasks.map(\.id) == ["leaf", "mid"])
        for query in ["  任务 LEAF ", "feature/lea", "/repo/leaf"] {
            let match = PadWorktreeGroups(trees, query: query, collapsed: ["root"])
            #expect(match.tasks.map(\.id) == ["leaf"])
            #expect(match.pending == 2 && match.attention == 0 && match.count == 3)
        }
        #expect(PadWorktreeGroups([], filter: .pending).count == 0)
    }

    @Test func comparesAgainstTheChosenBranchAndKeepsUncommittedSources() throws {
        let trees = ["main", "dirty", "clean", "locked", "maintenance"].map { name in
            #"{"worktreeId":"\#(name)","isMain":\#(name == "main"),"path":"/\#(name)","branchName":"\#(name)","availability":"available","isLocked":\#(name == "locked"),"isProjectMaintenance":\#(name == "maintenance"),"isDetached":false,"dirty":\#(name == "dirty"),"state":"active","changedFiles":[],"mergedIntoMain":true,"conflictFiles":[],"pendingIntegration":false,"associations":[]}"#
        }
        let json = #"{"repositoryId":"r","inventoryVersion":"v","mainWorktreeId":"main","mainPath":"/repo","pendingWorktreeCount":0,"worktrees":[\#(trees.joined(separator: ","))]}"#
        let repo = try JSONDecoder().decode(ClientManagedGitRepository.self, from: Data(json.utf8))
        let attention = PadWorktreeGroups(repo.worktrees, filter: .attention)
        #expect(attention.tasks.map(\.id) == ["locked"])
        #expect(attention.count == 5 && attention.attention == 1)
        #expect(PadWorktreeGroups(repo.worktrees, query: "/clean").merged.map(\.id) == ["clean"])
        let options = PadBranchOptions(inventory: repo, branches: ["main", "dirty", "clean", "local", "local"])
        #expect(options.targets == ["main", "dirty", "clean", "local"])
        let data = Data(#"[{"name":"main","ahead":3,"behind":0},{"name":"dirty","ahead":0,"behind":0},{"name":"clean","ahead":0,"behind":1},{"name":"local","ahead":2,"behind":1},{"name":"unlisted","ahead":1,"behind":0},{"name":"maintenance","ahead":1,"behind":0}]"#.utf8)
        let rows = try JSONDecoder().decode([ClientBranchComparison].self, from: data)
        #expect(options.sources(rows, for: "main").map(\.name) == ["dirty", "local"])
        #expect(options.sources(rows, for: "gone").isEmpty)
        #expect(options["local"] == nil)
    }

    @Test func routedWorktreeFetchesOnlyItsOwnPushStatus() async throws {
        let (store, connection) = try fixture()
        let row = #"{"worktreeId":"child","path":"/child","isMain":false,"availability":"available","branchName":"topic","isDetached":false,"isLocked":false,"state":"clean","changedFiles":[],"conflictFiles":[],"pendingIntegration":false,"associations":[]}"#
        let body = Self.repository.replacingOccurrences(of: "\"worktrees\":[]", with: "\"worktrees\":[\(row)]")
        WorktreeStateProtocol.response = { request in
            if request.url?.path.hasSuffix("/repo:test") == true { return (200, body) }
            return (200, "{}")
        }
        defer { WorktreeStateProtocol.response = nil }
        connection.connected = true
        store.pendingNotificationWorktreeID = "child"
        await store.load("repo:test", connection: connection)
        #expect(store.selectedWorktreeID == "child")
        #expect(store.pendingNotificationWorktreeID == nil)
        #expect(store.pushStatuses["child"] != nil)
        await store.refreshPushStatus("main", connection: connection)
        let statusCalls = WorktreeStateProtocol.calls.filter { $0.hasSuffix("github-push-status") }
        #expect(statusCalls == ["GET /client/v1/worktrees/repositories/repo:test/worktrees/child/github-push-status"])
    }

    @Test func narrowBranchChoiceAndConfirmationBarFitLightAndDarkAppearances() throws {
        let name = "feature/navigation/refine-worktree-mobile-actions-and-branch-selection"
        let row = try JSONDecoder().decode(ClientBranchComparison.self, from: Data(#"{"name":"topic","ahead":124,"behind":30}"#.utf8))
        for scheme in [ColorScheme.light, .dark] {
            for size in [DynamicTypeSize.large, .accessibility3] {
                let choice = PadBranchChoice(name: name, subtitle: "修复长分支名与任务标题挤占操作区", comparison: row,
                                             selected: true, toggle: {})
                let bar = PadWorktreeSheetAction(title: "确认合并到 " + name, identifier: "test", disabled: false,
                    note: "仅在本地执行，不会推送到远程。", action: {})
                let rowRenderer = ImageRenderer(content: choice.environment(\.colorScheme, scheme).dynamicTypeSize(size))
                let barRenderer = ImageRenderer(content: bar.environment(\.colorScheme, scheme).dynamicTypeSize(size))
                rowRenderer.proposedSize = ProposedViewSize(width: 270, height: nil)
                barRenderer.proposedSize = ProposedViewSize(width: 302, height: nil)
                let rowImage = try #require(rowRenderer.cgImage)
                let barImage = try #require(barRenderer.cgImage)
                #expect(rowImage.width <= 270 && rowImage.height >= 48)
                #expect(barImage.width <= 302 && barImage.height >= 64)
            }
        }
    }

    @Test func individualOperationUsesStateAwareDefaultsAndRequiresExplicitProtectionDecision() throws {
        let json = #"{"worktreeId":"source","path":"/repo/source","isMain":false,"availability":"available","branchName":"source","isDetached":false,"isLocked":false,"state":"readyToMerge","dirty":true,"changedFiles":["secret.txt"],"conflictFiles":[],"mergedIntoMain":false,"synchronizedWithMain":false,"pendingIntegration":true,"associations":[]}"#
        let protectionJSON = #"{"repositoryRoot":"/repo/source","requiresDecision":true,"protectedPaths":["secret.txt"],"suggestedIgnorePatterns":["secret.txt"],"warningEnabled":true}"#
        let tree = try JSONDecoder().decode(ClientManagedWorktree.self, from: Data(json.utf8))
        let protection = try JSONDecoder().decode(ClientGitCommitProtectionStatus.self, from: Data(protectionJSON.utf8))
        var draft = PadWorktreeOperationDraft(worktree: tree, commitMessage: "Commit", protection: protection)
        #expect(draft.operation == .commit)
        #expect(!draft.restartService)
        #expect(!draft.canExecute)
        draft.operation = .mergeAndSync
        #expect(!draft.canExecute)
        draft.privateFilesDecision = "include"
        #expect(draft.canExecute)
        draft.commitMessage = "   "
        #expect(!draft.canExecute)
        draft.commitMessage = "Commit"
        draft.privateFilesDecision = "exclude"
        #expect(!draft.canExecute)
        draft.privateFilesDecision = "ignore"
        #expect(draft.canExecute)
        draft.privateFilesDecision = nil
        draft.commitMessage = ""
        draft.operation = .sync
        #expect(draft.canExecute)
        draft.operation = .none
        #expect(!draft.canExecute)
    }

    @Test func stopKeepsMergesWithoutPreviewAndRejectsAStaleConfirmation() async throws {
        let (store, connection) = try fixture()
        let json = Self.job.replacingOccurrences(of: "awaiting_confirmation", with: "paused")
        let job = try JSONDecoder().decode(ClientWorktreeJob.self, from: Data(json.utf8))
        store.job = job
        #expect(job.canStopKeepingMerges)
        #expect(!(await store.jobAction("cancel", expectedStopID: "job:old", connection: connection)))
        #expect(WorktreeStateProtocol.calls.isEmpty)
        #expect(await store.jobAction("cancel", expectedStopID: job.id, connection: connection))
        #expect(WorktreeStateProtocol.calls == ["POST /client/v1/worktrees/jobs/job:test/actions/cancel"])
        #expect(store.visibleJob == nil)
    }

    @Test func confirmedCancellationRemovesTheVisibleJob() async throws {
        let (store, connection) = try fixture()
        let job = try JSONDecoder().decode(ClientWorktreeJob.self, from: Data(Self.job.utf8))
        store.job = job
        #expect(store.visibleJob?.id == job.id)
        let canceled = await store.jobAction("cancel", reviewedJob: job, connection: connection)
        #expect(canceled)
        #expect(store.job?.status == "canceled")
        #expect(store.visibleJob == nil)
    }

    @Test func newReviewKeepsExistingUnconfirmedDraft() async throws {
        let (store, connection) = try fixture()
        store.job = try JSONDecoder().decode(ClientWorktreeJob.self, from: Data(Self.job.utf8))
        let candidate = await store.prepareCandidate(connection: connection) {
            try ClientWorktreePlanRequest(operation: .merge, sources: ["source"], target: "main")
        }
        #expect(candidate == nil)
        #expect(store.job?.id == "job:test")
        #expect(store.job?.status == "awaiting_confirmation")
        #expect(store.errorMessage?.contains("待确认") == true)
        #expect(WorktreeStateProtocol.calls.isEmpty)
    }

    nonisolated static let job = #"{"id":"job:test","repositoryId":"repo:test","status":"awaiting_confirmation","availableActions":["confirm","cancel"],"phase":"plan","planFingerprint":"fingerprint:one","createdAt":"now","updatedAt":"now","plan":{"repositoryId":"repo:test","mainWorktreeId":"main","mainPath":"/repo","mainHeadBefore":"abc","inventoryVersion":"1","mergeOrder":[],"blockingRisks":[],"items":[]},"progress":{"completed":0,"total":1,"fraction":0}}"#
    private static let repository = #"{"repository":{"id":"repo:test","path":"/repo","name":"Repo","discoveredAt":"now","lastValidatedAt":"now","mainPath":"/repo","availability":"available","worktreeCount":0},"inventory":{"repositoryId":"repo:test","inventoryVersion":"1","mainWorktreeId":"main","mainPath":"/repo","mainBranch":"main","mainHeadOid":"abc","pendingWorktreeCount":0,"worktrees":[]},"latestJob":null}"#
}

private final class WorktreeStateProtocol: URLProtocol, @unchecked Sendable {
    nonisolated(unsafe) static var calls: [String] = []
    nonisolated(unsafe) static var failPost = false
    nonisolated(unsafe) static var serveRepository = false
    nonisolated(unsafe) static var response: ((URLRequest) -> (Int, String))?
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        Self.calls.append("\(request.httpMethod ?? "") \(request.url!.path)")
        if let response = Self.response {
            let (status, json) = response(request)
            client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: status,
                httpVersion: nil, headerFields: ["Content-Type": "application/json"])!, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: Data(json.utf8))
            client?.urlProtocolDidFinishLoading(self)
            return
        }
        let isPost = request.httpMethod == "POST"
        let isRepository = request.url!.path == "/client/v1/worktrees/repositories/repo:test"
        let status = isPost ? (Self.failPost ? 400 : 200) : (Self.serveRepository && isRepository ? 200 : 503)
        let json = status == 400 ? #"{"code":"BRANCH_OPERATION_INVALID","error":"invalid operation"}"#
            : status == 503 ? #"{"code":"READ_UNAVAILABLE","error":"unavailable"}"#
            : isRepository ? #"{"repository":{"id":"repo:test","path":"/repo","name":"Repo","discoveredAt":"now","lastValidatedAt":"now","mainPath":"/repo","availability":"available","worktreeCount":0},"inventory":{"repositoryId":"repo:test","inventoryVersion":"1","mainWorktreeId":"main","mainPath":"/repo","mainBranch":"main","mainHeadOid":"abc","pendingWorktreeCount":0,"worktrees":[]},"latestJob":null}"#
            : request.url!.path.hasSuffix("integration-candidates") ? #"{"candidate":{"id":"candidate:test","repositoryId":"repo:test","operationType":"batch_merge","planFingerprint":"fp","sourceWorktreeIds":["source"],"targetWorktreeId":"main","noWorkRequired":false,"plan":{"repositoryId":"repo:test","mainWorktreeId":"main","mainPath":"/repo","inventoryVersion":"1","mergeOrder":[],"blockingRisks":[],"items":[]}}}"#
            : request.url!.path.hasSuffix("/branches") ? #"{"deleted":["old"],"retainedSettings":[]}"#
            : request.url!.path.hasSuffix("/cancel")
                ? "{\"job\":\(PadWorktreeTests.job.replacingOccurrences(of: "awaiting_confirmation", with: "canceled"))}"
                : "{}"
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: status,
            httpVersion: nil, headerFields: ["Content-Type": "application/json"])!, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(json.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}
