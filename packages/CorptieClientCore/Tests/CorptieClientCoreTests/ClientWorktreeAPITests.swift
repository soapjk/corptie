import Foundation
import Testing
@testable import CorptieClientCore

@Suite(.serialized) struct ClientWorktreeAPITests {
    @Test func onlyOneClickIntegrationAllowsUnownedSourcesIntoAReadyMaintenanceTarget() throws {
        typealias Binding = ClientWorktreeProjectBinding
        let target = Binding(projectId: "p", worktreeId: "main", branchName: "main", revision: 2, status: "ready")
        let other = Binding(projectId: "q", worktreeId: "alt", branchName: "alt", revision: 1, status: "ready")
        let stale = Binding(projectId: "p", worktreeId: "main", branchName: "main", revision: 2, status: "unavailable")
        for operation in ClientWorktreePlanOperation.allCases {
            let allowed = Binding.allows(source: nil, target: target, targetID: "main", operation: operation)
            #expect(allowed == (operation == .integrate))
            #expect(!Binding.allows(source: other, target: target, targetID: "main", operation: operation))
        }
        #expect(!Binding.allows(source: nil, sourceProjectID: "q", target: target, targetID: "main", operation: .integrate))
        #expect(!Binding.allows(source: nil, target: target, targetID: "task", operation: .integrate))
        #expect(!Binding.allows(source: nil, target: stale, targetID: "main", operation: .integrate))
        #expect(!Binding.allows(source: target, target: nil, targetID: "local", operation: .integrate))
        #expect(Binding.allows(source: nil, target: nil, targetID: "local", operation: .integrate))
        let unchecked = try JSONDecoder().decode(ClientBranchComparison.self,
            from: Data(#"{"name":"alt","ahead":1,"behind":0,"isProjectMaintenance":true}"#.utf8))
        #expect(!unchecked.isMergeSource(for: "main", dirty: false, isProjectMaintenance: false))
    }

    @Test func localBranchCleanupRequiresMatchingReviewedCommitsAndAnExplicitCapability() async throws {
        func branch(_ name: String, extra: String = "") throws -> ClientIntegrationBranch {
            let json = #"{"name":"\#(name)","headOid":"tip","upstream":"origin/example","ahead":226,"behind":0,"upstreamGone":false,"pendingIntegration":false,"status":"ahead"\#(extra)}"#
            return try JSONDecoder().decode(ClientIntegrationBranch.self, from: Data(json.utf8))
        }
        let counts = #","mainComparison":{"target":"main","targetHeadOid":"base","ahead":0,"behind":240}"#
        let allowed = counts + #","canDeleteMerged":true"#
        let row = try branch("topic", extra: allowed)
        #expect(row.mainComparison?.behind == 240)
        #expect(row.ahead == 226)
        #expect(row.isCleanupCandidate)
        #expect(ClientBranchCleanupRequest([]) == nil)
        #expect(ClientBranchCleanupRequest([row, row]) == nil)
        for extra in ["", counts, allowed + #","worktreePath":"/active""#, allowed + #","worktreeId":"active""#,
                      allowed.replacingOccurrences(of: "base", with: "moved"),
                      allowed.replacingOccurrences(of: #""ahead":0"#, with: #""ahead":1"#)] {
            let other = try branch("other", extra: extra)
            #expect(ClientBranchCleanupRequest([row, other]) == nil)
        }
        let review = try #require(ClientBranchCleanupRequest([row]))
        let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1:1")!), data: { request in
            #expect(request.url?.path == "/client/v1/worktrees/repositories/repo/branches")
            #expect(request.httpMethod == "POST")
            let body = try JSONSerialization.jsonObject(with: #require(request.httpBody)) as? [String: Any]
            #expect(body?["action"] as? String == "delete_merged")
            #expect(body?["target"] as? [String: String] == ["name": "main", "headOid": "base"])
            #expect(body?["branches"] as? [[String: String]] == [["name": "topic", "headOid": "tip"]])
            return (Data(#"{"deleted":["topic"],"retainedSettings":[]}"#.utf8),
                    HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }, bytes: { _ in throw CancellationError() })
        let result = try await ClientWorktreeAPI(transport: transport).deleteMergedBranches(review, repository: "repo")
        #expect(result.deleted == ["topic"])
    }

    @Test func maintenanceBranchesCannotBeMergeSourcesEvenWithPendingChanges() {
        let ahead = ClientBranchComparison(name: "release", ahead: 1, behind: 0)
        #expect(!ahead.isMergeSource(for: "main", dirty: true, isProjectMaintenance: true))
        #expect(!ahead.isMergeSource(for: "release", dirty: false, isProjectMaintenance: false))
        #expect(ahead.isMergeSource(for: "main", dirty: false, isProjectMaintenance: false))
        let clean = ClientBranchComparison(name: "main", ahead: 0, behind: 1)
        #expect(!clean.isMergeSource(for: "release", dirty: false, isProjectMaintenance: false))
        #expect(clean.isMergeSource(for: "release", dirty: true, isProjectMaintenance: false))
    }

    @Test func scopedConfirmationPreservesIdentityAndUsesTheReturnedReview() async throws {
        let raw = #"{"id":"c","repositoryId":"repo","operationType":"sync","sourceWorktreeIds":["main"],"targetWorktreeId":"branch","planFingerprint":"fp","noWorkRequired":false,"plan":{"repositoryId":"repo","mainWorktreeId":"main","mainPath":"/repo","inventoryVersion":"1","mergeOrder":[],"blockingRisks":[],"items":[],"taskScope":{"version":1,"rootWorkerSessionId":"task","action":"sync_main","expectedHierarchyRevision":2,"expectedBindingRevision":3},"syncStrategy":"merge"}}"#
        let candidate = try JSONDecoder().decode(ClientIntegrationCandidate.self, from: Data(raw.utf8))
        let first = candidate.startRequest(decisions: [])
        #expect(candidate.startRequest(decisions: [], retrying: first) == first)
        let changed = candidate.startRequest(decisions: [
            .init(worktreeId: "branch", decision: "exclude", neverRemind: false)
        ], retrying: first)
        #expect(changed.idempotencyKey != first.idempotencyKey)
        #expect(changed.commitProtectionDecisions.first?.candidateFingerprint == "fp")

        let replacement = raw.replacingOccurrences(of: #""fp""#, with: #""fp2""#)
        let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1:1")!), data: { request in
            #expect(request.url?.lastPathComponent == "integration-jobs")
            let body = try JSONSerialization.jsonObject(with: #require(request.httpBody)) as? [String: Any]
            let scope = body?["taskScope"] as? [String: Any]
            #expect(scope?["rootWorkerSessionId"] as? String == "task")
            #expect(scope?["expectedBindingRevision"] as? Int == 3)
            #expect(body?["syncStrategy"] as? String == "merge")
            #expect(body?["idempotencyKey"] as? String == first.idempotencyKey)
            let error = #"{"code":"PLAN_REFRESH_REQUIRED","candidate":\#(replacement),"diff":{"addedWorktreeIds":["new"],"removedWorktreeIds":[],"changedWorktrees":[],"risks":{"changed":false,"before":[],"after":[]},"mergeOrder":{"changed":true,"before":[],"after":["new"]},"changed":true},"diagnosis":{"workerSessionId":"task","reason":"changed"}}"#
            return (Data(error.utf8), HTTPURLResponse(url: request.url!, statusCode: 409, httpVersion: nil, headerFields: nil)!)
        }, bytes: { _ in throw CancellationError() })
        do {
            _ = try await ClientWorktreeAPI(transport: transport).start(repository: "repo", request: first)
            Issue.record("A stale candidate must not start a job")
        } catch let error as ClientServiceFailure {
            #expect(error.code == "PLAN_REFRESH_REQUIRED")
            #expect(error.diagnosis?.workerSessionId == "task")
            #expect(error.candidateDiff?.addedWorktreeIds == ["new"])
            #expect(error.candidateDiff?.mergeOrder.changed == true)
            let current = try #require(error.candidate)
            #expect(current.planFingerprint == "fp2")
            #expect(current.startRequest(decisions: [], retrying: first).idempotencyKey != first.idempotencyKey)
        }
    }

    @Test @MainActor func bothClientsResolveTheTargetBeforeDistinctSources() async throws {
        var resolved: [String] = []
        let request = try await ClientWorktreePlanRequest.branchIntegration(target: "release", sources: ["z", "a", "z"]) {
            resolved.append($0)
            return "tree:" + $0
        }
        #expect(resolved == ["release", "a", "z"])
        #expect(request.sourceWorktreeIds == ["tree:a", "tree:z"])
        #expect(request.targetWorktreeId == "tree:release")
    }

    @Test func branchMergeReviewsCandidateBeforeStartingJob() async throws {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [WorktreeProtocol.self]
        let api = ClientWorktreeAPI(transport: try BackendTransport(
            endpoint: BackendEndpoint(URL(string: "http://127.0.0.1:1")!), configuration: configuration))
        let plan = #"{"repositoryId":"repo","mainWorktreeId":"main","mainPath":"/repo","inventoryVersion":"1","mergeOrder":[],"blockingRisks":[],"items":[]}"#
        WorktreeProtocol.handler = { request in
            #expect(request.url?.lastPathComponent == "integration-candidates")
            let body = try JSONSerialization.jsonObject(with: requestBody(request)) as! [String: Any]
            #expect(body["targetWorktreeId"] as? String == "release")
            return #"{"candidate":{"id":"c","planFingerprint":"fp","repositoryId":"repo","operationType":"integrate","sourceWorktreeIds":["feature"],"targetWorktreeId":"release","noWorkRequired":false,"plan":\#(plan)}}"#
        }
        let candidate = try await api.candidate(repository: "repo", request:
            ClientWorktreePlanRequest(operation: .integrate, sources: ["feature"], target: "release"))
        WorktreeProtocol.handler = { request in
            #expect(request.url?.lastPathComponent == "integration-jobs")
            let body = try JSONSerialization.jsonObject(with: requestBody(request)) as! [String: Any]
            #expect(body["candidateId"] as? String == "c")
            #expect(body["candidateFingerprint"] as? String == "fp")
            #expect(body["idempotencyKey"] as? String == "retry-key")
            #expect(body["taskScope"] == nil)
            #expect(body["syncStrategy"] == nil)
            return #"{"job":{"id":"job","repositoryId":"repo","status":"queued","phase":"queued","planFingerprint":"fp","createdAt":"now","updatedAt":"now","plan":\#(plan),"progress":{"completed":0,"total":1,"fraction":0}}}"#
        }
        let job = try await api.start(candidate, decisions: [], idempotencyKey: "retry-key")
        #expect(job.status == "queued")
    }

    @Test func integrationPlanDecodesBranchStepsForReview() async throws {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [WorktreeProtocol.self]
        let api = ClientWorktreeAPI(transport: try BackendTransport(
            endpoint: BackendEndpoint(URL(string: "http://127.0.0.1:1")!), configuration: configuration))
        WorktreeProtocol.handler = { request in
            #expect(request.url?.path == "/client/v1/worktrees/repositories/repo/integration-plans")
            return #"{"job":{"id":"job","repositoryId":"repo","status":"awaiting_confirmation","phase":"preflight_complete","planFingerprint":"fp","createdAt":"now","updatedAt":"now","plan":{"repositoryId":"repo","mainWorktreeId":"main","mainPath":"/repo","inventoryVersion":"1","mergeOrder":[],"blockingRisks":[],"items":[],"orchestration":{"steps":[{"kind":"merge","sourceBranchNames":["a","b"],"targetBranchName":"main"},{"kind":"acceptance","targetBranchName":"parent"},{"label":"已有说明"}]}},"progress":{"completed":0,"total":2,"fraction":0}}}"#
        }
        let job = try await api.preparePlan(repositoryId: "repo")
        #expect(job.plan.orchestration?.steps.map(\.label) == ["a, b → main", "验收已集成的父分支：parent", "已有说明"])
    }

    @Test func missingCapabilitiesAreReadOnlyAndLegacyCompletionDoesNotInventEvidence() throws {
        var value = try JSONSerialization.jsonObject(with: Data(#"{"id":"job:legacy","repositoryId":"repo","status":"paused","phase":"unknown_future_phase","planFingerprint":"fp","createdAt":"now","updatedAt":"now","plan":{"repositoryId":"repo","mainWorktreeId":"main","mainPath":"/repo","inventoryVersion":"1","mergeOrder":[],"blockingRisks":[],"items":[]},"progress":{"completed":0,"total":1,"fraction":0}}"#.utf8)) as! [String: Any]
        let legacy = try JSONDecoder().decode(ClientWorktreeJob.self, from: JSONSerialization.data(withJSONObject: value))
        #expect(legacy.availableActions == nil)
        #expect(!legacy.canCancel && !legacy.supports("rollback") && !legacy.supports("confirm"))
        for status in ["completed", "canceled"] {
            value["status"] = status
            value["conflictResolution"] = ["status": "running", "agentId": NSNull(), "sessionId": NSNull(), "error": NSNull()]
            let terminal = try JSONDecoder().decode(ClientWorktreeJob.self, from: JSONSerialization.data(withJSONObject: value))
            #expect(!terminal.shouldPoll)
            #expect(terminal.completionEvidence == nil)
        }
    }

    @Test func malformedFailureCodeIsRejectedRatherThanSilentlyHidden() throws {
        for raw in ["true", "{}", "[]"] {
            let json = "{\"status\":\"blocked\",\"scopeWorktreeIds\":[],\"completedWorktreeIds\":[],\"conflictFiles\":[],\"failureCode\":\(raw)}"
            #expect(throws: DecodingError.self) { try JSONDecoder().decode(ClientWorktreeConflictAutomation.self, from: Data(json.utf8)) }
        }
        let missing = try JSONDecoder().decode(ClientWorktreeConflictAutomation.self,
            from: Data(#"{"status":"blocked","scopeWorktreeIds":[],"completedWorktreeIds":[],"conflictFiles":[]}"#.utf8))
        #expect(missing.failureCode == nil)
    }

    @Test func staleRegistrationDeletionCarriesExplicitOperation() async throws {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [WorktreeProtocol.self]
        let api = ClientWorktreeAPI(transport: try BackendTransport(
            endpoint: BackendEndpoint(URL(string: "http://127.0.0.1:1")!), configuration: configuration))
        WorktreeProtocol.handler = { request in
            #expect(request.url?.path == "/client/v1/worktrees/repositories/repo/worktrees/stale/delete")
            let body = try JSONSerialization.jsonObject(with: requestBody(request)) as! [String: Any]
            #expect(body["action"] as? String == "remove_stale_registration")
            return "{}"
        }
        try await api.delete(repositoryId: "repo", worktreeId: "stale", registrationOnly: true)
    }

    @Test func rollbackPhasesWithoutPreviewHaveDistinctFiniteStates() {
        func state(_ reported: String?, _ phase: String, status: String = "cancellation_requested") -> ClientWorktreeRollbackState {
            ClientWorktreeRollbackState(reported: reported, status: status, phase: phase, preview: nil,
                                        canResume: true, diagnostic: "Inspect main")
        }
        #expect(state("stopping", "rollback_stopping") == .stopping)
        #expect(state("rolling_back", "rollback_running") == .rollingBack)
        #expect(state(nil, "rollback_running") == .rollingBack)
        #expect(state("blocked", "rollback_running") == .blocked("Inspect main"))
        #expect(state("reviewing", "rollback_review", status: "paused") == .blocked("Inspect main"))
        #expect(state(nil, "outcome_unknown", status: "paused") == .blocked("Inspect main"))
        #expect(state(nil, "canceled_rolled_back", status: "canceled") == .finished)
    }

    @Test func rollbackPreviewAndConfirmationRetainExactJobReviewAndImpactChoices() async throws {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [WorktreeProtocol.self]
        let api = ClientWorktreeAPI(transport: try BackendTransport(
            endpoint: BackendEndpoint(URL(string: "http://127.0.0.1:1")!), configuration: configuration))
        let job = #"{"id":"job:rollback","repositoryId":"repo","status":"paused","phase":"rollback_review","planFingerprint":"review","createdAt":"now","updatedAt":"now","availableActions":["rollback","resume","cancel"],"plan":{"repositoryId":"repo","mainWorktreeId":"main","mainPath":"/repo","inventoryVersion":"1","mergeOrder":[],"blockingRisks":[],"items":[]},"progress":{"completed":1,"total":2,"fraction":0.5}}"#
        let preview = #"{"id":"review:exact","jobId":"job:rollback","targets":[{"worktreeId":"main","path":"/repo","branchName":"main","baselineHead":"before","currentHead":"after","operation":null,"changedFiles":[" M shared.txt"],"ownedCommits":["merged"],"additionalCommits":["extra"],"requiresPreservation":true,"published":false,"mode":"review_additional_history"}]}"#
        WorktreeProtocol.handler = { request in
            #expect(request.url?.path == "/client/v1/worktrees/jobs/job:rollback/actions/cancel-preview")
            return "{\"job\":\(job),\"rollbackState\":\"reviewing\",\"rollback\":\(preview)}"
        }
        let prepared = try await api.prepareRollback(jobId: "job:rollback")
        let review = try #require(prepared.rollback)
        #expect(prepared.rollbackState == "reviewing")
        #expect(review.targets[0].additionalCommits == ["extra"])
        #expect(prepared.job.supports("resume"))
        WorktreeProtocol.handler = { request in
            #expect(request.url?.path == "/client/v1/worktrees/jobs/job:rollback/actions/rollback")
            let body = try JSONSerialization.jsonObject(with: requestBody(request)) as! [String: Any]
            #expect(body["confirmed"] as? Bool == true)
            #expect(body["reviewId"] as? String == "review:exact")
            #expect(body["discardChanges"] as? Bool == true)
            #expect(body["includeAdditionalCommits"] as? Bool == false)
            return "{\"job\":\(job)}"
        }
        _ = try await api.rollback(jobId: prepared.job.id, reviewId: review.id, discardChanges: true, includeAdditionalCommits: false)
        WorktreeProtocol.handler = { request in
            #expect(request.url?.path == "/client/v1/worktrees/jobs/job:rollback/actions/resume")
            return "{\"job\":\(job)}"
        }
        _ = try await api.resumeRollbackReview(jobId: prepared.job.id)
    }
    @Test func markdownRecoveryKeepsExactJobAndBlockerOnPairedDeviceRoutes() async throws {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [WorktreeProtocol.self]
        let api = ClientWorktreeAPI(transport: try BackendTransport(
            endpoint: BackendEndpoint(URL(string: "http://127.0.0.1:1")!), configuration: configuration))
        let response = #"{"job":{"id":"job:policy","repositoryId":"repo","status":"paused","phase":"awaiting_commit_policy_resolution","planFingerprint":"review","createdAt":"now","updatedAt":"now","availableActions":["resolve_commit_policy","cancel"],"commitPolicyBlocker":{"id":"blocker:exact","version":3,"worktreeId":"feature","files":[{"path":"plan.md","supportedActions":["ignore","artifact","track","delete"],"appliedAction":null}]},"commitPolicyResidue":{"id":"residue","paths":["old.md"],"supportedActions":["keep_ignore","track"]},"plan":{"repositoryId":"repo","mainWorktreeId":"main","mainPath":"/repo","inventoryVersion":"1","mergeOrder":[],"blockingRisks":[],"items":[]},"progress":{"completed":0,"total":1,"fraction":0}}}"#
        WorktreeProtocol.handler = { request in
            #expect(request.httpMethod == "POST")
            #expect(request.url?.path == "/client/v1/worktrees/jobs/job:policy/actions/commit-policy-prepare")
            return response
        }
        let job = try await api.prepareCommitPolicy(jobId: "job:policy")
        let blocker = try #require(job.commitPolicyBlocker)
        #expect(blocker.files.first?.supportedActions.contains("artifact") == true)
        #expect(job.commitPolicyResidue?.paths == ["old.md"])
        WorktreeProtocol.handler = { request in
            #expect(request.url?.path == "/client/v1/worktrees/jobs/job:policy/actions/commit-policy-decisions")
            let body = try JSONSerialization.jsonObject(with: requestBody(request)) as! [String: Any]
            #expect(body["blockerId"] as? String == "blocker:exact")
            #expect(body["version"] as? Int == 3)
            #expect(body["decisions"] as? [[String: String]] == [["path": "plan.md", "action": "artifact"]])
            return response
        }
        _ = try await api.resolveCommitPolicy(jobId: job.id, blocker: blocker, decisions: [.init(path: "plan.md", action: "artifact")])
        WorktreeProtocol.handler = { request in
            #expect(request.url?.path == "/client/v1/worktrees/jobs/job:policy/actions/commit-policy-residue")
            let body = try JSONSerialization.jsonObject(with: requestBody(request)) as! [String: Any]
            #expect(body["decisions"] as? [[String: String]] == [["path": "old.md", "action": "keep_ignore"]])
            return response
        }
        _ = try await api.resolveCommitPolicyResidue(jobId: job.id, decisions: [.init(path: "old.md", action: "keep_ignore")])
    }
    @Test func conflictAutomationAcceptsLegacyNumericProcessCodesWithoutLosingItsDiagnostic() throws {
        let cases: [(String, String?)] = [("128", "PROCESS_EXIT_128"), ("\"128\"", "PROCESS_EXIT_128"),
            ("\"MERGE_CONFLICT\"", "MERGE_CONFLICT"), ("null", nil)]
        for (raw, expected) in cases {
            let data = Data("{\"status\":\"blocked\",\"scopeWorktreeIds\":[],\"completedWorktreeIds\":[],\"conflictFiles\":[],\"failureCode\":\(raw),\"failureReason\":\"full index lock diagnostic\"}".utf8)
            let state = try JSONDecoder().decode(ClientWorktreeConflictAutomation.self, from: data)
            #expect(state.failureCode == expected)
            #expect(state.failureReason == "full index lock diagnostic")
        }
    }

    @Test func recoveryActionsAndCompleteDiagnosticsSurviveDecoding() throws {
        var value = try JSONSerialization.jsonObject(with: Data(#"{"id":"job:1","repositoryId":"repo:one","status":"paused","phase":"failed","planFingerprint":"fingerprint","createdAt":"now","updatedAt":"now","availableActions":["repreflight","cancel"],"recovery":{"kind":"repreflight","message":"Review a fresh plan"},"plan":{"repositoryId":"repo:one","mainWorktreeId":"main","mainPath":"/repo","inventoryVersion":"1","mergeOrder":[],"blockingRisks":[],"items":[]},"progress":{"completed":1,"total":3,"fraction":0.333}}"#.utf8)) as! [String: Any]
        let full = String(repeating: "诊断 👨‍👩‍👧‍👦\n", count: 3_000) + "LAST_DIAGNOSTIC"
        value["diagnosticText"] = full
        let job = try JSONDecoder().decode(ClientWorktreeJob.self, from: JSONSerialization.data(withJSONObject: value))
        #expect(job.supports("repreflight"))
        #expect(!job.supports("retry"))
        #expect(job.canCancel)
        #expect(!job.shouldPoll)
        #expect(job.diagnosticText == full)
        #expect(job.recovery?.kind == "repreflight")
        value["status"] = "completed"
        value["availableActions"] = [] as [String]
        value["completionEvidence"] = ["schemaVersion": 1, "repositoryId": "repo:one", "mainWorktreeId": "main",
            "branchName": "main", "mainHead": "verified-main", "verifiedHeads": ["source"], "verifiedAt": "now"] as [String: Any]
        let completed = try JSONDecoder().decode(ClientWorktreeJob.self, from: JSONSerialization.data(withJSONObject: value))
        #expect(completed.completionEvidence?.mainHead == "verified-main")
        #expect(completed.completionEvidence?.verifiedHeads == ["source"])
        #expect(!completed.canCancel)
    }

    @Test func busyErrorsPreserveOptionalContextAndLegacyCompatibility() async throws {
        for rich in [false, true] {
            let context = rich ? #","busyContext":{"worktreeId":"tree","sessionId":"session","sessionTitle":"Busy Session","reason":"UNSETTLED_DELIVERY","count":3}"# : ""
            let data = Data((#"{"code":"TASK_HIERARCHY_BUSY","error":"TASK_HIERARCHY_BUSY""# + context + "}").utf8)
            let endpoint = try BackendEndpoint(URL(string: "http://127.0.0.1:1234")!)
            let transport = BackendTransport(endpoint: endpoint, data: { request in
                (data, HTTPURLResponse(url: request.url!, statusCode: 409, httpVersion: nil, headerFields: nil)!)
            }, bytes: { _ in throw URLError(.unsupportedURL) })
            do {
                _ = try await ClientWorktreeAPI(transport: transport).preparePlan(repositoryId: "repo")
                Issue.record("expected busy failure")
            } catch let failure as ClientServiceFailure {
                #expect(failure.statusCode == 409)
                #expect(failure.message == nil)
                #expect(failure.busyContext?.count == (rich ? 3 : nil))
                let message = try #require(ClientWorktreeBusyContext.failureMessage(code: failure.code, context: failure.busyContext, localize: { $0 }))
                #expect(!message.contains("TASK_HIERARCHY_BUSY"))
                if rich { #expect(message.contains("Busy Session")); #expect(message.contains("3")) }
            }
        }
        #expect(ClientWorktreeBusyContext.failureMessage(code: "UNRELATED", context: nil, localize: { $0 }) == nil)
    }

    @Test func busyReasonDescriptionsHaveSafeFallbacks() throws {
        for reason in ["ACTIVE_TURN", "WAITING_APPROVAL", "UNSETTLED_DELIVERY", "BACKGROUND_OPERATION", "INTEGRATION_JOB", "FUTURE_REASON"] {
            let data = Data("{\"reason\":\"\(reason)\"}".utf8)
            let context = try JSONDecoder().decode(ClientWorktreeBusyContext.self, from: data)
            let message = ClientWorktreeBusyContext.failureMessage(code: "TASK_HIERARCHY_BUSY", context: context, localize: { $0 })
            #expect(message?.isEmpty == false)
            #expect(message?.contains("%@") == false)
        }
    }

    @Test func integrationPlanUsesBackendOperationNamesAndOrderedSourcesOnWire() async throws {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [WorktreeProtocol.self]
        let api = ClientWorktreeAPI(transport: try BackendTransport(
            endpoint: BackendEndpoint(URL(string: "http://127.0.0.1:1")!), configuration: configuration))
        for operation in ClientWorktreePlanOperation.allCases {
            WorktreeProtocol.handler = { request in
                #expect(request.httpMethod == "POST")
                #expect(request.url?.path == "/client/v1/worktrees/repositories/repo:one/integration-plans")
                let body = try JSONSerialization.jsonObject(with: requestBody(request)) as! [String: Any]
                #expect(body["operationType"] as? String == operation.rawValue)
                #expect(body["targetWorktreeId"] as? String == "main")
                #expect(body["sourceWorktreeIds"] as? [String] == (operation == .converge ? ["main", "b", "a"] : ["b", "a"]))
                return #"{"job":{"id":"job:1","repositoryId":"repo:one","status":"awaiting_confirmation","phase":"plan","planFingerprint":"fingerprint","createdAt":"now","updatedAt":"now","plan":{"repositoryId":"repo:one","mainWorktreeId":"main","mainPath":"/repo","mainHeadBefore":"abc","inventoryVersion":"1","mergeOrder":[],"blockingRisks":[],"items":[]},"progress":{"completed":0,"total":2,"fraction":0}}}"#
            }
            let job = try await api.preparePlan(repositoryId: "repo:one", operationType: operation,
                                                sources: ["b", "a", "b"], target: "main")
            #expect(job.id == "job:1")
        }
    }

    @Test func unbornRepositoryPlanDecodesWithoutAHeadCommit() async throws {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [WorktreeProtocol.self]
        let api = ClientWorktreeAPI(transport: try BackendTransport(
            endpoint: BackendEndpoint(URL(string: "http://127.0.0.1:1")!), configuration: configuration))
        WorktreeProtocol.handler = { request in
            #expect(request.url?.path == "/client/v1/worktrees/repositories/repo:empty/integration-plans")
            return #"{"job":{"id":"job:empty","repositoryId":"repo:empty","status":"awaiting_confirmation","phase":"plan","planFingerprint":"fingerprint","createdAt":"now","updatedAt":"now","plan":{"repositoryId":"repo:empty","mainWorktreeId":"main","mainPath":"/repo","mainHeadBefore":null,"inventoryVersion":"1","mergeOrder":[],"blockingRisks":[],"items":[]},"progress":{"completed":0,"total":0,"fraction":0}}}"#
        }

        let job = try await api.preparePlan(repositoryId: "repo:empty")

        #expect(job.plan.mainHeadBefore == nil)
    }

    @Test func invalidPlanSelectionIsRejectedBeforeTransport() throws {
        #expect(throws: ClientServiceFailure.self) {
            try ClientWorktreePlanRequest(operation: .merge, sources: ["main"], target: "main")
        }
        #expect(throws: ClientServiceFailure.self) {
            try ClientWorktreePlanRequest(operation: .synchronize, sources: ["a"], target: "")
        }
        #expect(throws: ClientServiceFailure.self) {
            try ClientWorktreePlanRequest(operation: .merge, sources: ["main", "a"], target: "main")
        }
    }
    @Test func fullRepositoryContractAndActionsStayOnClosedClientRoutes() async throws {
        WorktreeProtocol.handler = { request in
            #expect(request.url?.host == "127.0.0.1")
            if request.httpMethod == "POST" {
                #expect(request.url?.path == "/client/v1/worktrees/repositories/repo:one/workspaces/tree:one/actions/push")
                return #"{"repositoryId":"repo:one","workspaceId":"tree:one","action":"push","result":{"pushed":true,"committed":false,"commitMessage":null,"headOid":"abc","branch":"task/test","destinationUrl":"https://github.com/example/repo"},"inventory":{"worktrees":[]}}"#
            }
            #expect(request.url?.path == "/client/v1/worktrees/repositories/repo:one")
            #expect(request.url?.query == "forceFresh=true")
            return #"{"repository":{"id":"repo:one","path":"/repo","name":"Repo","discoveredAt":"now","lastValidatedAt":"now","mainPath":"/repo","availability":"available","worktreeCount":1},"inventory":{"repositoryId":"repo:one","inventoryVersion":"1","mainWorktreeId":"tree:one","mainPath":"/repo","mainBranch":"main","mainHeadOid":"abc","pendingWorktreeCount":0,"worktrees":[{"worktreeId":"tree:one","path":"/repo","isMain":true,"availability":"available","headOid":"abc","branchName":"main","isDetached":false,"isLocked":false,"lockReason":null,"isPrunable":false,"pruneReason":null,"state":"ready","dirty":false,"statusSummary":"clean","diffStat":null,"changedFiles":[],"operationState":null,"conflictFiles":[],"mergedIntoMain":true,"synchronizedWithMain":true,"aheadOfMain":0,"behindMain":0,"pendingIntegration":false,"associations":[],"deletionBlocker":null,"gitHubPush":null}]},"latestJob":null}"#
        }
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [WorktreeProtocol.self]
        let transport = try BackendTransport(endpoint: BackendEndpoint(URL(string: "http://127.0.0.1:1")!),
                                             configuration: configuration)
        let api = ClientWorktreeAPI(transport: transport)
        let detail = try await api.repository("repo:one", forceFresh: true)
        #expect(detail.inventory.worktrees.first?.branchName == "main")
        let result = try await api.push(repositoryId: "repo:one", worktreeId: "tree:one")
        #expect(result.pushed)
        #expect(result.branch == "task/test")
    }
}

private func requestBody(_ request: URLRequest) throws -> Data {
    if let body = request.httpBody { return body }
    guard let stream = request.httpBodyStream else { return Data() }
    stream.open()
    defer { stream.close() }
    var body = Data()
    var buffer = [UInt8](repeating: 0, count: 4096)
    while stream.hasBytesAvailable {
        let count = stream.read(&buffer, maxLength: buffer.count)
        if count < 0 { throw stream.streamError ?? URLError(.cannotDecodeRawData) }
        if count == 0 { break }
        body.append(contentsOf: buffer.prefix(count))
    }
    return body
}

private final class WorktreeProtocol: URLProtocol, @unchecked Sendable {
    nonisolated(unsafe) static var handler: ((URLRequest) throws -> String)?
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        do {
            let json = try Self.handler?(request) ?? "{}"
            let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil,
                                           headerFields: ["Content-Type": "application/json"])!
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: Data(json.utf8))
            client?.urlProtocolDidFinishLoading(self)
        } catch { client?.urlProtocol(self, didFailWithError: error) }
    }
    override func stopLoading() {}
}
