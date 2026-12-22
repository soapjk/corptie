import Foundation
import Testing
@testable import CorptieMac

@Suite(.serialized)
struct WorktreeIntegrationCandidateTests {
    @Test func conflictDecisionRequiresAnUnansweredInputForTheCurrentSession() throws {
        let data = Data(Self.jobEnvelope.utf8)
        var envelope = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
        var job = try #require(envelope["job"] as? [String: Any])
        job["status"] = "paused"
        job["phase"] = "conflict_waiting_for_user"
        job["currentWorktreeId"] = "source"
        var resolution: [String: Any] = [
            "status": "running", "worktreeId": "source", "sessionId": "session:resolution",
            "workspace": ["worktreeId": "resolution", "path": "/integration"]
        ]
        var notice: [String: Any] = [
            "id": "decision:one", "sessionId": "session:resolution", "messageId": "question:one",
            "title": "Question", "body": "Which result should we keep?", "occurredAt": "2026-10-01T00:00:00Z"
        ]
        func decode() throws -> WorktreeIntegrationJob {
            resolution["decisionNotice"] = notice
            job["conflictResolution"] = resolution
            envelope["job"] = job
            return try JSONDecoder().decode(WorktreeIntegrationJobEnvelope.self,
                from: JSONSerialization.data(withJSONObject: envelope)).job
        }

        let waiting = try decode()
        #expect(waiting.pendingConflictDecision(for: "session:resolution")?.messageId == "question:one")
        #expect(waiting.pendingConflictDecision(for: "session:elsewhere") == nil)
        notice["resolved"] = true
        let answered = try decode()
        #expect(answered.pendingConflictDecision(for: "session:resolution") == nil)
        notice.removeValue(forKey: "resolved")
        notice["messageId"] = "decision:one"
        let checklistOnly = try decode()
        #expect(checklistOnly.pendingConflictDecision(for: "session:resolution") == nil)
        notice["messageId"] = "question:one"
        job["phase"] = "conflict_resolution_running"
        let running = try decode()
        #expect(running.pendingConflictDecision(for: "session:resolution") == nil)
    }

    @MainActor
    @Test func busyPreparationExplainsTheBlockingSessionWithoutRetrying() async throws {
        for rich in [false, true] {
            let context = rich ? #","busyContext":{"sessionTitle":"Busy Session","reason":"UNSETTLED_DELIVERY","count":3}"# : ""
            let recorder = CandidateRequestRecorder(candidateResponses: [(409,
                #"{"error":"TASK_HIERARCHY_BUSY","code":"TASK_HIERARCHY_BUSY""# + context + "}")])
            let client = makeClient(recorder)
            client.selection.repositoryId = "repository:one"
            await client.prepareFreshPlan()
            let message = try #require(client.candidateReview.preparationError)
            #expect(message.components(separatedBy: "TASK_HIERARCHY_BUSY").count == 2)
            #expect(message.count > "TASK_HIERARCHY_BUSY".count + 10)
            if rich { #expect(message.contains("Busy Session")); #expect(message.contains("3")) }
            #expect(recorder.candidateBodies.count == 1)
            #expect(recorder.startBodies.isEmpty)
            #expect(!client.isPreparingPlan)
        }
    }

    @Test func deliveryNoticesDecodeWithoutChangingLegacyCandidateContract() throws {
        let decoder = JSONDecoder()
        let legacy = try decoder.decode(WorktreeIntegrationCandidateEnvelope.self, from: Data(Self.candidateEnvelope.utf8))
        #expect(legacy.candidate.notices == nil)
        var object = try #require(JSONSerialization.jsonObject(with: Data(Self.candidateEnvelope.utf8)) as? [String: Any])
        var candidate = try #require(object["candidate"] as? [String: Any])
        candidate["notices"] = [["workerSessionId": "task:failed", "taskTitle": "Failed", "reason": "FAILED_TASK_WITHOUT_DELIVERY_RESOURCES"]]
        object["candidate"] = candidate
        let decoded = try decoder.decode(WorktreeIntegrationCandidateEnvelope.self, from: JSONSerialization.data(withJSONObject: object))
        #expect(decoded.candidate.notices?.first?.workerSessionId == "task:failed")
        let diagnosis = try decoder.decode(WorktreeDeliveryDiagnosis.self, from: Data("""
        {"workerSessionId":"task:child","parentWorkerSessionId":"task:parent","worktreeId":null,"reason":"DELIVERY_BINDING_MISSING"}
        """.utf8))
        #expect(diagnosis.workerSessionId == "task:child")
        #expect(diagnosis.sessionId == nil)
    }

    @MainActor
    @Test func prepareUsesCandidateEndpointWithoutCancelingExistingJob() async throws {
        let recorder = CandidateRequestRecorder()
        let client = makeClient(recorder)
        client.selection.repositoryId = "repository:one"

        await client.prepareFreshPlan()

        #expect(client.candidate?.ttlMs == 300_000)
        #expect(client.candidate?.fingerprintVersion == 1)
        #expect(recorder.paths == [
            "/worktree-management/repositories/repository:one/integration-candidates"
        ])
        #expect(!recorder.paths.contains { $0.contains("/cancel") })

        client.discardCandidateReview()
        #expect(client.candidate == nil)
    }

    @MainActor
    @Test func confirmationUsesCandidateBoundOperationScope() async throws {
        let candidate = Self.candidateEnvelope
            .replacingOccurrences(of: "\"operationType\":\"merge\",\"sourceWorktreeIds\":[\"wt:feature\"],\"targetWorktreeId\":\"wt:main\",\"generatedAt\"", with: "\"operationType\":\"sync\",\"sourceWorktreeIds\":[\"wt:bound\"],\"targetWorktreeId\":\"wt:target\",\"generatedAt\"")
        let recorder = CandidateRequestRecorder(
            startResponses: [(202, Self.jobEnvelope)],
            candidateResponses: [(200, candidate)]
        )
        let client = makeClient(recorder)
        client.selection.repositoryId = "repository:one"

        await client.prepareFreshPlan()
        #expect(await client.confirmPlan())

        let body = recorder.startBodies.first
        #expect(body?["operationType"] as? String == "sync")
        #expect(body?["sourceWorktreeIds"] as? [String] == ["wt:bound"])
        #expect(body?["targetWorktreeId"] as? String == "wt:target")
    }

    @MainActor
    @Test func confirmationReusesItsIdempotencyKeyAcrossTransportRetry() async throws {
        let recorder = CandidateRequestRecorder(startResponses: [
            (500, "{\"error\":\"try again\",\"code\":\"TEMPORARY\"}"),
            (202, Self.jobEnvelope)
        ])
        let client = makeClient(recorder)
        client.selection.repositoryId = "repository:one"
        await client.prepareFreshPlan()

        #expect(await client.confirmPlan() == false)
        #expect(await client.confirmPlan() == true)
        #expect(client.job?.id == "job:one")
        #expect(client.candidate == nil)

        let bodies = recorder.startBodies
        #expect(bodies.count == 2)
        guard bodies.count == 2 else { return }
        let firstKey = bodies[0]["idempotencyKey"] as? String
        #expect(firstKey?.isEmpty == false)
        #expect(bodies[0]["candidateId"] as? String == "candidate:1")
        #expect(bodies[0]["operationType"] as? String == "merge")
        #expect(bodies[0]["sourceWorktreeIds"] as? [String] == ["wt:feature"])
        #expect(bodies[0]["targetWorktreeId"] as? String == "wt:main")
        #expect(bodies[1]["idempotencyKey"] as? String == firstKey)
    }

    @MainActor
    @Test func confirmationBindsCommitProtectionDecisionToReviewedCandidate() async throws {
        let recorder = CandidateRequestRecorder(startResponses: [(202, Self.jobEnvelope)])
        let client = makeClient(recorder)
        client.selection.repositoryId = "repository:one"
        await client.prepareFreshPlan()

        let decision = WorktreeCommitProtectionDecision(
            worktreeId: "wt:feature",
            decision: "ignore",
            neverRemind: true,
            candidateFingerprint: client.candidate?.planFingerprint,
            protectedPathsDigest: "protected-paths-digest"
        )
        #expect(await client.confirmPlan(commitProtectionDecisions: [decision]))

        let submitted = recorder.startBodies.first?["commitProtectionDecisions"] as? [[String: Any]]
        #expect(submitted?.count == 1)
        #expect(submitted?.first?["candidateFingerprint"] as? String == "fingerprint-one")
        #expect(submitted?.first?["protectedPathsDigest"] as? String == "protected-paths-digest")
    }

    @Test func legacyCandidateAndProtectionPayloadsDecodeWithoutBindingFields() throws {
        let legacyCandidate = Self.candidate()
            .replacingOccurrences(of: "\"fingerprintVersion\":1,", with: "")
            .replacingOccurrences(of: "\"mainHeadBefore\":\"abc123\"", with: "\"mainHeadBefore\":null")
        let decodedCandidate = try JSONDecoder().decode(
            WorktreeIntegrationCandidate.self,
            from: Data(legacyCandidate.utf8)
        )
        #expect(decodedCandidate.fingerprintVersion == nil)
        #expect(decodedCandidate.plan.mainHeadBefore == nil)

        let legacyProtection = """
        {"repositoryRoot":"/tmp/repository","protectedPaths":[".env"],"localSymlinkPaths":[],"suggestedIgnorePatterns":[".env"],"warningEnabled":true,"requiresDecision":true}
        """
        let decodedProtection = try JSONDecoder().decode(
            WorktreeIntegrationCommitProtectionStatus.self,
            from: Data(legacyProtection.utf8)
        )
        #expect(decodedProtection.protectedPathsDigest == nil)
    }

    @MainActor
    @Test func confirmationRejectsCandidateFromPreviouslySelectedRepository() async throws {
        let recorder = CandidateRequestRecorder()
        let client = makeClient(recorder)
        client.selection.repositoryId = "repository:one"
        await client.prepareFreshPlan()

        client.selection.repositoryId = "repository:two"
        #expect(await client.confirmPlan() == false)
        #expect(client.candidate == nil)
        #expect(client.errorMessage?.isEmpty == false)
        #expect(recorder.startBodies.isEmpty)
    }

    @MainActor
    @Test func staleOrMixedSelectionsRefreshInventoryInsteadOfResendingInvalidIDs() async {
        for (status, code) in [(404, "WORKTREE_NOT_FOUND"), (409, "PROJECT_GIT_SCOPE_MISMATCH")] {
            let recorder = CandidateRequestRecorder(candidateResponses: [
                (status, #"{"error":"Select again","code":"\#(code)"}"#)
            ])
            let client = makeClient(recorder)
            client.selection.repositoryId = "repository:one"
            await client.prepareBranchOperation(operationType: "one_way_sync",
                sourceWorktreeIds: ["wt:task", "wt:external"], targetWorktreeId: "wt:main")
            #expect(client.candidatePreparationError == "Select again")
            #expect(!client.canRetryCandidatePreparation)
            #expect(recorder.paths.contains("/worktree-management/repositories/repository:one"))
            await client.retryCandidatePreparation()
            #expect(recorder.candidateBodies.count == 1)
            #expect(recorder.startBodies.isEmpty)
        }
    }

    @MainActor
    @Test func failedPreparationStaysInReviewAndRetriesTheSameRequest() async throws {
        let recorder = CandidateRequestRecorder(candidateResponses: [
            (500, "{\"error\":\"preflight unavailable\",\"code\":\"TEMPORARY\"}"),
            (200, Self.candidateEnvelope)
        ])
        let client = makeClient(recorder)
        client.selection.repositoryId = "repository:one"

        await client.prepareBranchOperation(
            operationType: "converge",
            sourceWorktreeIds: ["wt:feature"],
            targetWorktreeId: "wt:main"
        )
        #expect(client.candidate == nil)
        #expect(client.candidatePreparationError?.contains("preflight unavailable") == true)
        #expect(client.errorMessage == nil)

        await client.retryCandidatePreparation()
        #expect(client.candidate?.id == "candidate:1")
        #expect(client.candidatePreparationError == nil)
        #expect(recorder.candidateBodies.count == 2)
        #expect(recorder.candidateBodies[1]["operationType"] as? String == "converge")
        #expect(recorder.candidateBodies[1]["sourceWorktreeIds"] as? [String] == ["wt:main", "wt:feature"])
        #expect(recorder.candidateBodies[1]["targetWorktreeId"] as? String == "wt:main")
    }

    @MainActor
    @Test func blockedDeliveryDiagnosisSurvivesHTTPAndClearsAfterRecovery() async throws {
        let recorder = CandidateRequestRecorder(candidateResponses: [
            (409, """
            {"error":"Child delivery is unavailable","code":"PARENT_WORKTREE_REQUIRED","diagnosis":{"workerSessionId":"task:child","parentWorkerSessionId":"task:parent","taskTitle":"Child","sessionId":"session:child","reason":"DELIVERY_BINDING_MISSING"}}
            """),
            (200, Self.candidateEnvelope)
        ])
        let client = makeClient(recorder)
        client.selection.repositoryId = "repository:one"
        await client.prepareFreshPlan()
        #expect(client.candidateReview.diagnosis?.workerSessionId == "task:child")
        #expect(client.candidateReview.diagnosis?.sessionId == "session:child")
        #expect(client.candidatePreparationError?.contains("Child delivery") == true)
        await client.retryCandidatePreparation()
        #expect(client.candidateReview.diagnosis == nil)
        #expect(client.candidate != nil)
    }

    @MainActor
    @Test func changedConfirmationDecisionsRotateIdempotencyKey() async throws {
        let recorder = CandidateRequestRecorder(startResponses: [
            (500, "{\"error\":\"try again\"}"),
            (500, "{\"error\":\"try again\"}"),
            (202, Self.jobEnvelope)
        ])
        let client = makeClient(recorder)
        client.selection.repositoryId = "repository:one"
        await client.prepareFreshPlan()
        let ignored = WorktreeCommitProtectionDecision(
            worktreeId: "wt:feature",
            decision: "ignore",
            neverRemind: false,
            candidateFingerprint: "fingerprint-one",
            protectedPathsDigest: "digest-one"
        )
        let included = WorktreeCommitProtectionDecision(
            worktreeId: "wt:feature",
            decision: "include",
            neverRemind: false,
            candidateFingerprint: "fingerprint-one",
            protectedPathsDigest: "digest-one"
        )

        #expect(await client.confirmPlan(commitProtectionDecisions: [ignored]) == false)
        #expect(await client.confirmPlan(commitProtectionDecisions: [ignored]) == false)
        #expect(await client.confirmPlan(commitProtectionDecisions: [included]) == true)
        let keys = recorder.startBodies.compactMap { $0["idempotencyKey"] as? String }
        #expect(keys.count == 3)
        guard keys.count == 3 else { return }
        #expect(keys[0] == keys[1])
        #expect(keys[2] != keys[1])
    }

    @MainActor
    @Test func candidateReviewCannotBeDiscardedWhileConfirmationIsInFlight() async throws {
        let recorder = CandidateRequestRecorder(
            startResponses: [(202, Self.jobEnvelope)],
            startDelay: 0.05
        )
        let client = makeClient(recorder)
        client.selection.repositoryId = "repository:one"
        await client.prepareFreshPlan()

        let confirmation = Task { @MainActor in await client.confirmPlan() }
        for _ in 0..<100 where !client.isMutating { await Task.yield() }
        #expect(client.isMutating)
        client.discardCandidateReview()
        #expect(client.candidate?.id == "candidate:1")
        #expect(await confirmation.value)
    }

    @MainActor
    @Test func noWorkCandidateIsConfirmedIntoCurrentCompletedJob() async throws {
        let noWorkCandidate = Self.candidateEnvelope.replacingOccurrences(
            of: "\"noWorkRequired\":false",
            with: "\"noWorkRequired\":true"
        )
        let completedJob = Self.jobEnvelope
            .replacingOccurrences(of: "\"status\":\"queued\"", with: "\"status\":\"completed\"")
            .replacingOccurrences(of: "\"phase\":\"queued\"", with: "\"phase\":\"completed\"")
            .replacingOccurrences(of: "\"completedAt\":null", with: "\"completedAt\":\"2026-10-01T00:00:01Z\"")
        let recorder = CandidateRequestRecorder(
            startResponses: [(202, completedJob)],
            candidateResponses: [(200, noWorkCandidate)]
        )
        let client = makeClient(recorder)
        client.selection.repositoryId = "repository:one"

        await client.prepareFreshPlan()
        #expect(client.candidate?.noWorkRequired == true)
        #expect(await client.confirmPlan() == true)
        #expect(client.job?.status == "completed")
        #expect(client.job?.completedAt != nil)
        #expect(client.candidate == nil)
        #expect(recorder.startBodies.count == 1)
    }

    @MainActor
    @Test func refreshWithoutPlanDriftStillMarksReviewAsRefreshed() async throws {
        let refresh = """
        {"error":"candidate expired","code":"PLAN_REFRESH_REQUIRED","candidate":\(Self.candidate(sequence: 2, fingerprint: "fingerprint-two")),"diff":{"addedWorktreeIds":[],"removedWorktreeIds":[],"changedWorktrees":[],"risks":{"changed":false,"before":[],"after":[]},"mergeOrder":{"changed":false,"before":["wt:feature"],"after":["wt:feature"]},"changed":false}}
        """
        let recorder = CandidateRequestRecorder(startResponses: [(409, refresh)])
        let client = makeClient(recorder)
        client.selection.repositoryId = "repository:one"
        await client.prepareFreshPlan()

        #expect(await client.confirmPlan() == false)
        #expect(client.candidate?.id == "candidate:2")
        #expect(client.candidateRefreshDiff?.isEmpty == true)
        #expect(client.candidateReview.wasRefreshed == true)
    }

    @MainActor
    @Test func refreshRequiredReplacesCandidateWithoutCreatingAJob() async throws {
        let refresh = """
        {"error":"review changed plan","code":"PLAN_REFRESH_REQUIRED","candidate":\(Self.candidate(sequence: 2, fingerprint: "fingerprint-two")),"diff":{"addedWorktreeIds":["wt:new"],"removedWorktreeIds":[],"changedWorktrees":[{"worktreeId":"wt:feature","changes":[{"field":"sourceHeadBefore","before":"abc123","after":"def456"}]}],"risks":{"changed":false,"before":[],"after":[]},"mergeOrder":{"changed":true,"before":["wt:feature"],"after":["wt:new","wt:feature"]},"contextChanges":[{"field":"inventoryVersion","before":"one","after":"two"}],"reason":null,"changed":true}}
        """
        let recorder = CandidateRequestRecorder(startResponses: [
            (409, refresh),
            (500, "{\"error\":\"try again\",\"code\":\"TEMPORARY\"}"),
            (202, Self.jobEnvelope)
        ])
        let client = makeClient(recorder)
        client.selection.repositoryId = "repository:one"
        await client.prepareFreshPlan()

        #expect(await client.confirmPlan() == false)
        #expect(client.job == nil)
        #expect(client.candidate?.id == "candidate:2")
        #expect(client.candidate?.planFingerprint == "fingerprint-two")
        #expect(client.candidateRefreshDiff?.addedWorktreeIds == ["wt:new"])
        #expect(client.candidateRefreshDiff?.mergeOrder.changed == true)
        #expect(client.candidateRefreshDiff?.contextChanges?.map(\.field) == ["inventoryVersion"])
        #expect(client.errorMessage == nil)

        #expect(await client.confirmPlan() == false)
        #expect(await client.confirmPlan() == true)
        let bodies = recorder.startBodies
        #expect(bodies.count == 3)
        guard bodies.count == 3 else { return }
        let staleKey = bodies[0]["idempotencyKey"] as? String
        let refreshedKey = bodies[1]["idempotencyKey"] as? String
        #expect(refreshedKey != staleKey)
        #expect(bodies[2]["idempotencyKey"] as? String == refreshedKey)
    }

    @MainActor
    @Test func stopFromRollbackReviewKeepsResultsWithoutRequestingRollback() async throws {
        let review = Self.cancelableJobEnvelope
            .replacingOccurrences(of: "\"status\":\"queued\"", with: "\"status\":\"paused\"")
            .replacingOccurrences(of: "\"phase\":\"queued\"", with: "\"phase\":\"rollback_review\"")
        let canceled = Self.jobEnvelope.replacingOccurrences(of: "queued", with: "canceled")
        let recorder = CandidateRequestRecorder(startResponses: [(202, review)], jobResponses: [(202, canceled)])
        let client = makeClient(recorder)
        client.selection.repositoryId = "repository:one"
        await client.prepareFreshPlan()
        #expect(await client.confirmPlan())
        let before = recorder.paths.count
        await client.cancelIntegration(expectedJobID: "job:one")
        #expect(Array(recorder.paths.dropFirst(before)) == ["/worktree-management/jobs/job:one/cancel"])
        #expect(client.job?.status == "canceled")
    }

    @MainActor
    @Test func cancellationDisplaysARecordedCleanupFailure() async throws {
        let failure = Self.jobEnvelope
            .replacingOccurrences(of: #""status":"queued""#, with: #""status":"paused""#)
            .replacingOccurrences(of: #""phase":"queued""#, with: #""phase":"cancellation_cleanup_failed""#)
            .replacingOccurrences(of: #""error":null"#, with: #""error":"The conflict edits were preserved.""#)
        let recorder = CandidateRequestRecorder(startResponses: [(202, Self.cancelableJobEnvelope)],
            jobResponses: [(202, failure)])
        let client = makeClient(recorder)
        client.selection.repositoryId = "repository:one"
        await client.prepareFreshPlan()
        #expect(await client.confirmPlan())
        await client.cancelIntegration(expectedJobID: "job:one")
        #expect(client.errorMessage == "The conflict edits were preserved.")
        #expect(client.job?.phase == "cancellation_cleanup_failed")
    }

    @MainActor
    @Test func staleCancellationReconcilesCompletionWithoutRepositoryScanning() async throws {
        let completed = Self.jobEnvelope.replacingOccurrences(of: "\"status\":\"queued\"", with: "\"status\":\"completed\"")
        for legacy in [false, true] {
            let responses = legacy ? [(409, "{\"code\":\"JOB_NOT_CANCELABLE\",\"error\":\"already ended\"}"), (200, completed)] : [(202, completed)]
            let recorder = CandidateRequestRecorder(startResponses: [(202, Self.cancelableJobEnvelope)], jobResponses: responses)
            let client = makeClient(recorder)
            client.selection.repositoryId = "repository:one"
            await client.prepareFreshPlan()
            #expect(await client.confirmPlan())
            let before = recorder.paths.count
            await client.cancelIntegration(expectedJobID: "job:one")
            #expect(client.job?.status == "completed")
            #expect(client.job?.canCancel == false)
            #expect(client.errorMessage == nil)
            #expect(client.operationNotice != nil)
            #expect(!client.isMutating)
            #expect(Array(recorder.paths.dropFirst(before)) == (legacy
                ? ["/worktree-management/jobs/job:one/cancel", "/worktree-management/jobs/job:one"]
                : ["/worktree-management/jobs/job:one/cancel"]))
            let after = recorder.paths.count
            await client.cancelIntegration(expectedJobID: "job:one")
            #expect(recorder.paths.count == after)
        }
    }

    @MainActor
    @Test func cancellationConfirmationNeverTargetsAReplacementJobAndRetainsRealFailures() async throws {
        let recorder = CandidateRequestRecorder(startResponses: [(202, Self.cancelableJobEnvelope)],
            jobResponses: [(500, "{\"code\":\"CLEANUP_FAILED\",\"error\":\"complete cleanup failure details\"}")])
        let client = makeClient(recorder)
        client.selection.repositoryId = "repository:one"
        await client.prepareFreshPlan()
        #expect(await client.confirmPlan())
        let before = recorder.paths.count
        await client.cancelIntegration(expectedJobID: "job:previous")
        #expect(recorder.paths.count == before)
        #expect(client.errorMessage != nil)
        await client.cancelIntegration(expectedJobID: "job:one")
        #expect(recorder.paths.count == before + 1)
        #expect(client.errorMessage?.contains("complete cleanup failure details") == true)
        #expect(client.job?.status == "queued")
        #expect(!client.isMutating)
    }

    @MainActor
    @Test func liveJobEventsFinishPausedPagesAndIgnoreOlderSnapshots() async throws {
        let paused = Self.cancelableJobEnvelope
            .replacingOccurrences(of: "\"status\":\"queued\"", with: "\"status\":\"paused\"")
        let completed = Self.jobEnvelope
            .replacingOccurrences(of: "\"status\":\"queued\"", with: "\"status\":\"completed\"")
        let recorder = CandidateRequestRecorder(startResponses: [(202, paused)])
        let client = makeClient(recorder)
        client.selection.repositoryId = "repository:one"
        await client.prepareFreshPlan()
        #expect(await client.confirmPlan())
        #expect(client.job?.status == "paused")
        #expect(client.job?.shouldPoll == false)
        let reads = recorder.paths.count
        #expect(await client.receiveJobEvent("{\"payload\":\(completed)}"))
        #expect(client.job?.status == "completed")
        #expect(client.job?.canCancel == false)
        #expect(await client.receiveJobEvent("{\"payload\":\(paused)}"))
        #expect(client.job?.status == "completed")
        #expect(recorder.paths.count == reads, "A complete event must not trigger another Job fetch or a Git scan")
    }

    @MainActor
    @Test func jobEventsNeverReplaceAnotherRepositoryAndRejectMalformedPayloads() async throws {
        let recorder = CandidateRequestRecorder(startResponses: [(202, Self.cancelableJobEnvelope)])
        let client = makeClient(recorder)
        client.selection.repositoryId = "repository:one"
        await client.prepareFreshPlan()
        #expect(await client.confirmPlan())
        let unrelated = Self.jobEnvelope.replacingOccurrences(of: "repository:one", with: "repository:other")
        #expect(await client.receiveJobEvent("{\"payload\":\(unrelated)}"))
        #expect(client.job?.repositoryId == "repository:one")
        #expect(await client.receiveJobEvent("invalid JSON") == false)
        #expect(client.job?.repositoryId == "repository:one")
    }

    @MainActor
    @Test func retainedNumericProcessCodesCannotBlockCompletionEventsOrRepositoryDecoding() async throws {
        let cases: [(String, String?)] = [("128", "PROCESS_EXIT_128"), ("\"128\"", "PROCESS_EXIT_128"),
            ("\"GIT_INDEX_LOCK_BUSY\"", "GIT_INDEX_LOCK_BUSY"), ("null", nil)]
        for (raw, expected) in cases {
            let completed = Self.jobEnvelope
                .replacingOccurrences(of: "\"status\":\"queued\"", with: "\"status\":\"completed\"")
                .replacingOccurrences(of: "\"conflictAutomation\":null", with:
                    "\"conflictAutomation\":{\"status\":\"blocked\",\"scopeWorktreeIds\":[],\"completedWorktreeIds\":[],\"conflictFiles\":[],\"failureCode\":\(raw),\"failureReason\":\"index lock\"}")
            let envelope = try JSONDecoder().decode(WorktreeIntegrationJobEnvelope.self, from: Data(completed.utf8))
            #expect(envelope.job.conflictAutomation?.failureCode == expected)
            let recorder = CandidateRequestRecorder(startResponses: [(202, Self.cancelableJobEnvelope)])
            let client = makeClient(recorder)
            client.selection.repositoryId = "repository:one"
            await client.prepareFreshPlan()
            #expect(await client.confirmPlan())
            #expect(await client.receiveJobEvent("{\"payload\":\(completed)}"))
            #expect(client.job?.status == "completed")
            #expect(client.job?.conflictAutomation?.failureCode == expected)
        }
    }

    @MainActor
    private func makeClient(_ recorder: CandidateRequestRecorder) -> WorktreeManagementClient {
        CandidateURLProtocol.recorder = recorder
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [CandidateURLProtocol.self]
        return WorktreeManagementClient(
            baseURL: URL(string: "http://127.0.0.1:9999")!,
            session: URLSession(configuration: configuration)
        )
    }

    fileprivate static func candidate(sequence: Int = 1, fingerprint: String = "fingerprint-one") -> String {
        """
        {"id":"candidate:\(sequence)","repositoryId":"repository:one","planFingerprint":"\(fingerprint)","fingerprint":"\(fingerprint)","fingerprintVersion":1,"operationType":"merge","sourceWorktreeIds":["wt:feature"],"targetWorktreeId":"wt:main","generatedAt":"2026-10-01T00:00:00Z","expiresAt":"2026-10-01T00:05:00Z","ttlMs":300000,"plan":\(plan),"progress":{"completed":0,"total":1,"fraction":0},"noWorkRequired":false}
        """
    }

    fileprivate static let candidateEnvelope = "{\"candidate\":\(candidate())}"

    fileprivate static let plan = """
    {"repositoryId":"repository:one","operationType":"merge","syncMode":null,"targetWorktreeId":"wt:main","targetBranchName":"main","sourceWorktreeIds":["wt:feature"],"executionPath":"/tmp/repository","mainWorktreeId":"wt:main","mainPath":"/tmp/repository","mainHeadBefore":"abc123","inventoryVersion":"inventory-one","mergeOrder":["wt:feature"],"blockingRisks":[],"items":[]}
    """

    fileprivate static var cancelableJobEnvelope: String {
        jobEnvelope.replacingOccurrences(of: "\"error\":null", with: "\"availableActions\":[\"cancel\"],\"error\":null")
    }

    fileprivate static let jobEnvelope = """
    {"job":{"id":"job:one","repositoryId":"repository:one","status":"queued","phase":"queued","planFingerprint":"fingerprint-one","error":null,"createdAt":"2026-10-01T00:00:00Z","updatedAt":"2026-10-01T00:00:01Z","confirmedAt":"2026-10-01T00:00:01Z","completedAt":null,"plan":\(plan),"currentWorktreeId":null,"progress":{"completed":0,"total":1,"fraction":0},"audit":[],"conflictResolution":null,"conflictAutomation":null,"commitProtectionDecisions":{}}}
    """
}

private final class CandidateRequestRecorder: @unchecked Sendable {
    private let lock = NSLock()
    private var responses: [(Int, String)]
    private var candidateResponses: [(Int, String)]
    private var jobResponses: [(Int, String)]
    private let startDelay: TimeInterval
    private(set) var paths: [String] = []
    private(set) var candidateBodies: [[String: Any]] = []
    private(set) var startBodies: [[String: Any]] = []

    init(
        startResponses: [(Int, String)] = [],
        candidateResponses: [(Int, String)] = [],
        startDelay: TimeInterval = 0,
        jobResponses: [(Int, String)] = []
    ) {
        responses = startResponses
        self.candidateResponses = candidateResponses
        self.startDelay = startDelay
        self.jobResponses = jobResponses
    }

    func response(for request: URLRequest) -> (Int, String) {
        lock.withLock {
            let path = request.url?.path ?? ""
            paths.append(path)
            if path.hasSuffix("/integration-candidates") {
                if let data = Self.bodyData(from: request),
                   let body = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                    candidateBodies.append(body)
                }
                return candidateResponses.isEmpty
                    ? (200, WorktreeIntegrationCandidateTests.candidateEnvelope)
                    : candidateResponses.removeFirst()
            }
            if path.hasSuffix("/integration-jobs") {
                if startDelay > 0 { Thread.sleep(forTimeInterval: startDelay) }
                if let data = Self.bodyData(from: request),
                   let body = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                    startBodies.append(body)
                }
                return responses.isEmpty
                    ? (500, "{\"error\":\"missing response\"}")
                    : responses.removeFirst()
            }
            if path.contains("/worktree-management/jobs/") {
                return jobResponses.isEmpty ? (500, "{\"error\":\"missing Job response\"}") : jobResponses.removeFirst()
            }
            return (404, "{\"error\":\"unexpected path\"}")
        }
    }

    private static func bodyData(from request: URLRequest) -> Data? {
        if let body = request.httpBody { return body }
        guard let stream = request.httpBodyStream else { return nil }
        stream.open()
        defer { stream.close() }
        var body = Data()
        var buffer = [UInt8](repeating: 0, count: 4096)
        while true {
            let count = stream.read(&buffer, maxLength: buffer.count)
            guard count >= 0 else { return nil }
            if count == 0 { return body }
            body.append(contentsOf: buffer.prefix(count))
        }
    }
}

private final class CandidateURLProtocol: URLProtocol, @unchecked Sendable {
    nonisolated(unsafe) static var recorder: CandidateRequestRecorder?

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let recorder = Self.recorder, let url = request.url else {
            client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
            return
        }
        let (status, body) = recorder.response(for: request)
        let response = HTTPURLResponse(
            url: url,
            statusCode: status,
            httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "application/json"]
        )!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}
