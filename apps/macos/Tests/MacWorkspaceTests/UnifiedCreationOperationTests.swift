import CorptieClientCore
import CorptieConversation
import AppKit
import Combine
import SwiftUI
import XCTest
@testable import CorptieMac

@MainActor
final class UnifiedCreationOperationTests: XCTestCase {
    private func input(project: String? = "project:one", images: [URL] = []) -> UnifiedCreationSubmission {
        .init(requestID: "stable-request", messageID: "message:stable", deliveryID: "delivery:stable",
            text: "First message retained while preparing", imageURLs: images, projectID: project, parentWorkerSessionID: nil,
            roleID: "agent:one", providerID: "provider:fixture", modelID: "model:one",
            permission: .init(sandbox: "read-only", approval: "on-request"), serviceTier: "priority",
            supportsServiceTier: true)
    }

    func testSlowCreationPublishesPendingBeforeIOAndBlocksDuplicateClicksForChatAndTask() async throws {
        for project in [nil, "project:one"] as [String?] {
            let draft = UnifiedCreationDraft(), service = try CreationServiceStub()
            service.createDelay = .milliseconds(50)
            let intent = input(project: project)
            draft.start(intent, service: service)
            XCTAssertTrue(draft.submissionStarted)
            XCTAssertEqual(draft.submission?.initialTitle, project == nil ? "新对话" : "新任务_stable")
            XCTAssertTrue(draft.busy)
            XCTAssertNil(draft.createdSession, "Pending presentation must not manufacture a Session")
            XCTAssertEqual(service.calls, [], "Click must publish before any service call")
            draft.start(intent, service: service)
            await draft.operationTask?.value
            XCTAssertEqual(service.calls, ["create", "service-tier", "send"])
            XCTAssertEqual(service.inputs.count, 1)
            XCTAssertEqual(draft.stage, .completed)
        }
    }

    func testReasoningFailureStopsFirstSendAndRetryUsesFrozenLevel() async throws {
        for project in [nil, "project:one"] as [String?] {
            let draft = UnifiedCreationDraft(), service = try CreationServiceStub()
            var intent = input(project: project)
            intent.reasoningLevel = "high"
            service.failOnce = "reasoning"
            draft.start(intent, service: service)
            await draft.operationTask?.value
            XCTAssertEqual(service.calls, ["create", "reasoning"])
            XCTAssertNotNil(draft.error)
            draft.start(input(), service: service)
            await draft.operationTask?.value
            XCTAssertEqual(service.calls, ["create", "reasoning", "reasoning", "service-tier", "send"])
            XCTAssertEqual(draft.createdSession?.external?.currentReasoningLevel, "high")
        }
    }

    func testUnconfirmedFastModeStopsFirstSendAndCanBeRetried() async throws {
        let draft = UnifiedCreationDraft(), service = try CreationServiceStub()
        service.confirmTier = false
        draft.start(input(), service: service)
        await draft.operationTask?.value
        XCTAssertNotNil(draft.error)
        XCTAssertTrue(service.sent.isEmpty)
        service.confirmTier = true
        draft.start(input(), service: service)
        await draft.operationTask?.value
        XCTAssertEqual(service.calls, ["create", "service-tier", "service-tier", "send"])
        XCTAssertEqual(draft.createdSession?.external?.currentServiceTier, "priority")
    }

    func testMatchingInitialTierAvoidsAnExtraConfigurationRequest() async throws {
        let draft = UnifiedCreationDraft(), service = try CreationServiceStub()
        service.session.external?.currentServiceTier = "priority"
        draft.start(input(), service: service)
        await draft.operationTask?.value
        XCTAssertEqual(service.calls, ["create", "send"])
    }

    func testServiceTierFailureResumesWithoutCreatingAgainOrReapplyingPermissions() async throws {
        let draft = UnifiedCreationDraft(), service = try CreationServiceStub()
        service.failOnce = "service-tier"
        let intent = input()
        draft.start(intent, service: service)
        await draft.operationTask?.value
        XCTAssertNotNil(draft.error)
        XCTAssertNotNil(draft.createdSession)
        XCTAssertTrue(draft.submissionStarted)
        XCTAssertEqual(service.sent.count, 0)
        draft.start(intent, service: service)
        await draft.operationTask?.value
        XCTAssertNil(draft.error)
        XCTAssertEqual(service.calls, ["create", "service-tier", "service-tier", "send"])
        XCTAssertEqual(service.sent.count, 1)
    }

    func testCreateAndSendFailureRetriesFreezeAllIdentitiesAndSource() async throws {
        for failed in ["create", "send"] {
            let draft = UnifiedCreationDraft(), service = try CreationServiceStub()
            service.failOnce = failed
            var intent = input()
            intent.files = [ComposerDraftFile(id: UUID(), fileName: "设计.md", byteLength: 32)]
            draft.editor.draft.files = intent.files
            draft.start(intent, service: service)
            await draft.operationTask?.value
            XCTAssertNotNil(draft.error)
            XCTAssertEqual(draft.editor.draft.files, intent.files)
            draft.prompt = "A different draft after leaving"
            draft.providerID = "another-provider"
            draft.start(input(project: nil), service: service)
            await draft.operationTask?.value
            XCTAssertEqual(draft.stage, .completed)
            for retried in service.inputs + service.sent {
                XCTAssertEqual(retried.requestID, intent.requestID)
                XCTAssertEqual(retried.messageID, intent.messageID)
                XCTAssertEqual(retried.deliveryID, intent.deliveryID)
                XCTAssertEqual(retried.text, intent.text)
                XCTAssertEqual(retried.files, intent.files)
                XCTAssertEqual(retried.projectID, intent.projectID)
                XCTAssertEqual(retried.parentWorkerSessionID, intent.parentWorkerSessionID)
                XCTAssertEqual(retried.providerID, intent.providerID)
            }
            if failed == "send" {
                XCTAssertEqual(service.calls.filter { $0 == "create" }.count, 1)
                XCTAssertEqual(service.inputs.first?.permission, intent.permission)
            }
        }
    }

    func testLeavingDoesNotCancelOperationOrClaimNavigationAndReturningCanOpenOnce() async throws {
        let draft = UnifiedCreationDraft(), service = try CreationServiceStub()
        service.createDelay = .milliseconds(80)
        draft.isPresented = true
        draft.start(input(), service: service)
        draft.isPresented = false
        var delivered: [String] = []
        draft.onDelivery = { delivered.append($0.id) }
        draft.followupEditor.draft.updateFromEditor("Next question")
        await draft.operationTask?.value
        XCTAssertEqual(draft.stage, .completed)
        XCTAssertEqual(delivered, ["session:created"])
        XCTAssertNil(draft.onDelivery)
        XCTAssertNil(draft.claimVisibleCompletion())
        XCTAssertEqual(draft.followupEditor.draft.text, "Next question")
        draft.isPresented = true
        XCTAssertEqual(draft.claimVisibleCompletion()?.id, "session:created")
        XCTAssertNil(draft.claimVisibleCompletion())
        draft.start(input(), service: service)
        XCTAssertEqual(service.sent.count, 1)
    }

    private func waitForBackgroundUpdate(_ condition: () -> Bool) async throws {
        for _ in 0..<200 {
            if condition() { return }
            try await Task.sleep(for: .milliseconds(5))
        }
        XCTFail("Timed out waiting for the background task center")
    }

    func testReplacingFailedCreationUsesOnePrivateRetryAndPreservesFollowup() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = ComposerDraftImageStore(directory: directory)
        let drafts = ComposerDraftRepository(imageStore: store)
        let suite = "CreationRecovery.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let preferences = OperationNotificationPreferences(defaults: defaults)
        preferences.hideDetails = true
        let center = BackgroundTaskCenter()
        let draft = UnifiedCreationDraft(), service = try CreationServiceStub()
        let intent = input(images: [URL(fileURLWithPath: "/tmp/fixture-image.png")])
        draft.isPresented = true
        draft.followupEditor.draft.updateFromEditor("Next question")
        service.failOnce = "send"
        draft.start(intent, service: service)
        await draft.operationTask?.value
        draft.moveToBackground(center: center, drafts: drafts, preferences: preferences)
        try await waitForBackgroundUpdate { center.records.first?.state == .failed }
        XCTAssertEqual(center.records.count, 1)
        let record = try XCTUnwrap(center.records.first)
        XCTAssertFalse(record.title.contains(intent.text))
        XCTAssertFalse(record.detail.contains("Injected"))
        XCTAssertEqual(service.sent.count, 1, "Leaving must not resend a failed message")
        XCTAssertTrue(center.retry(id: record.id))
        XCTAssertFalse(center.retry(id: record.id))
        try await waitForBackgroundUpdate { center.records.first?.state == .succeeded }
        XCTAssertEqual(service.calls, ["create", "service-tier", "import", "send", "send"])
        XCTAssertEqual(service.sentImages.map { $0.map(\.managedPath) }, [["imported"], ["imported"]])
        XCTAssertEqual(service.sent.map(\.deliveryID), [intent.deliveryID, intent.deliveryID])
        XCTAssertNil(draft.claimVisibleCompletion())
        await drafts.flushPendingWrites()
        let saved = try await store.load(sessionID: service.session.id)
        XCTAssertEqual(saved?.text, "Next question")
        center.dismiss(id: record.id)
        XCTAssertTrue(center.records.isEmpty)
    }

    func testBackgroundChatObservesInflightAttemptAndHonorsSuccessPreference() async throws {
        let suite = "CreationRecovery.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let preferences = OperationNotificationPreferences(defaults: defaults)
        preferences.success = false
        let center = BackgroundTaskCenter(), service = try CreationServiceStub()
        service.createDelay = .milliseconds(20)
        service.failOnce = "service-tier"
        let draft = UnifiedCreationDraft()
        draft.start(input(project: nil), service: service)
        draft.moveToBackground(center: center, drafts: ComposerDraftRepository(), preferences: preferences)
        XCTAssertEqual(center.records.first?.state, .running)
        try await waitForBackgroundUpdate { center.records.first?.state == .failed }
        XCTAssertEqual(service.calls, ["create", "service-tier"])
        XCTAssertTrue(center.records.first?.detail.contains("Injected service-tier failure") == true)
        let record = try XCTUnwrap(center.records.first)
        XCTAssertTrue(center.retry(id: record.id))
        try await waitForBackgroundUpdate { center.records.isEmpty }
        XCTAssertEqual(service.calls, ["create", "service-tier", "service-tier", "send"])
        XCTAssertNil(draft.claimVisibleCompletion())
        XCTAssertFalse(center.retry(id: record.id))
    }

    func testDismissingFailedCreationReleasesRecoveryWithoutResubmitting() async throws {
        let center = BackgroundTaskCenter(), service = try CreationServiceStub()
        service.failOnce = "create"
        weak var retained: UnifiedCreationDraft?
        do {
            let draft = UnifiedCreationDraft()
            retained = draft
            draft.start(input(), service: service)
            await draft.operationTask?.value
            draft.moveToBackground(center: center, drafts: ComposerDraftRepository())
        }
        try await waitForBackgroundUpdate { center.records.first?.state == .failed }
        let id = try XCTUnwrap(center.records.first?.id)
        XCTAssertNotNil(retained)
        center.dismiss(id: id)
        try await waitForBackgroundUpdate { retained == nil }
        XCTAssertFalse(center.retry(id: id))
        XCTAssertEqual(service.calls, ["create"])
    }

    func testProgressUsesOnlyAuthoritativeStagesAndCancelsSubscription() {
        var stages: [UnifiedCreationStage] = []
        let token = UnifiedCreationProgressEvents.updates.filter { $0.workerSessionID == "session:one" }.sink { stages.append($0.stage) }
        UnifiedCreationProgressEvents.publish(workerSessionID: "session:other", action: "startup-worktree_prepared")
        UnifiedCreationProgressEvents.publish(workerSessionID: "session:one", action: "invented")
        UnifiedCreationProgressEvents.publish(workerSessionID: "session:one", action: "startup-worktree_prepared")
        UnifiedCreationProgressEvents.publish(workerSessionID: "session:one", action: "startup-session_bound")
        UnifiedCreationProgressEvents.publish(workerSessionID: "session:one", action: "startup-provider_bound")
        token.cancel()
        UnifiedCreationProgressEvents.publish(workerSessionID: "session:one", action: "startup-worktree_prepared")
        XCTAssertEqual(stages, [.worktreePrepared, .sessionBound, .providerBound])
    }

    func testTaskRecoveryRetainsExactFailedOperationAcrossLostResponse() async throws {
        var step = 0
        var creationBodies: [NSDictionary] = []
        var recoveryIDs: [String] = []
        let session = makeTransport()
        defer { session.invalidateAndCancel(); CreationURLProtocol.handler = nil }
        CreationURLProtocol.handler = { request in
            XCTAssertNil(request.value(forHTTPHeaderField: "X-Corptie-Logical-Session-Id"))
            defer { step += 1 }
            switch step {
            case 0, 4:
                XCTAssertEqual(request.url?.path, "/desktop/worker-sessions/create")
                creationBodies.append(try CreationURLProtocol.body(request) as NSDictionary)
                if step == 0 { return (503, #"{"error":"Workspace preparation failed"}"#) }
                let worker = creationSessionJSON.replacingOccurrences(of: #""id":"session:created""#,
                    with: #""id":"session:created","sessionKind":"worker","workerSessionId":"session:stable-request","projectId":"project:one""#)
                return (200, "{\"session\":\(worker)}")
            case 1:
                XCTAssertEqual(request.httpMethod, "GET")
                XCTAssertEqual(request.url?.path, "/desktop/creation-operations/session:stable-request")
                return (200, #"{"logicalSessionId":"session:stable-request","workerSessionId":"session:stable-request","projectId":"project:one","status":"failed","canRetry":true,"startupOperationId":"startup:failed"}"#)
            case 2, 3:
                XCTAssertEqual(request.httpMethod, "POST")
                XCTAssertEqual(request.url?.path, "/sessions/session:stable-request/startup-recovery")
                recoveryIDs.append(try XCTUnwrap(CreationURLProtocol.body(request)["startupOperationId"] as? String))
                if step == 2 { throw URLError(.timedOut) }
                return (200, #"{"workerSessionId":"session:stable-request","projectId":"project:one","status":"ready","canRetry":false,"startupOperationId":"startup:recovered"}"#)
            default: XCTFail("Unexpected duplicate request"); return (500, "{}")
            }
        }
        let service = UnifiedCreationService(backend: BackendClient(), urlSession: session)
        var stages: [UnifiedCreationStage] = []
        for _ in 0..<2 {
            do { _ = try await service.create(input()) { stages.append($0) }; XCTFail("Expected injected failure") }
            catch { }
            UnifiedCreationProgressEvents.publish(workerSessionID: "session:stable-request", action: "startup-worktree_prepared")
            XCTAssertTrue(stages.isEmpty, "Failure must release the task progress subscription")
        }
        let created = try await service.create(input()) { stages.append($0) }
        XCTAssertEqual(created.id, "session:created")
        XCTAssertEqual(step, 5)
        XCTAssertEqual(recoveryIDs, ["startup:failed", "startup:failed"])
        XCTAssertEqual(creationBodies.count, 2)
        XCTAssertEqual(creationBodies.first?["permissions"] as? [String: String], ["sandbox": "read-only", "approvalPolicy": "on-request"])
        XCTAssertNil(creationBodies.first?["parentWorkerSessionId"])
        XCTAssertNil(creationBodies.first?["sourceSessionId"])
        XCTAssertEqual(creationBodies.first, creationBodies.last)
        XCTAssertEqual(creationBodies.first?["id"] as? String, "session:stable-request")
        XCTAssertEqual(creationBodies.first?["idempotencyKey"] as? String, "session:stable-request")
        XCTAssertEqual(created.workerSessionId, "session:stable-request")
        XCTAssertEqual(created.logicalSessionId, "session:stable-request")
        UnifiedCreationProgressEvents.publish(workerSessionID: "session:stable-request", action: "startup-worktree_prepared")
        XCTAssertTrue(stages.isEmpty, "Success must release the task progress subscription")
    }

    func testChatPendingReceiptRequeriesSameIntentWithoutSending() async throws {
        var attempts: [NSDictionary] = []
        let session = makeTransport()
        defer { session.invalidateAndCancel(); CreationURLProtocol.handler = nil }
        CreationURLProtocol.handler = { request in
            XCTAssertEqual(request.url?.path, "/desktop/chats/create")
            attempts.append(try CreationURLProtocol.body(request) as NSDictionary)
            let status = attempts.count == 1 ? "dispatching" : "completed"
            let value = attempts.count == 1 ? "null" : creationSessionJSON
            return (200, """
                {"receipt":{"schemaVersion":1,"requestId":"stable-request","sessionId":"session:created","kind":"chat_create","status":"\(status)","updatedAt":"2026-11-13"},"session":\(value)}
                """)
        }
        let service = UnifiedCreationService(backend: BackendClient(), urlSession: session)
        do { _ = try await service.create(input(project: nil)) { _ in }; XCTFail("Pending receipt is not a Session") }
        catch { }
        let created = try await service.create(input(project: nil)) { _ in }
        XCTAssertEqual(created.id, "session:created")
        XCTAssertEqual(attempts.count, 2)
        XCTAssertEqual(attempts.first?["permissions"] as? [String: String], ["sandbox": "read-only", "approvalPolicy": "on-request"])
        XCTAssertEqual(attempts.first, attempts.last)
    }

    func testDiscardPreservesTextImagesAndFollowupOnlyAfterMatchingReceipt() async throws {
        let session = makeTransport()
        defer { session.invalidateAndCancel(); CreationURLProtocol.handler = nil }
        let draft = UnifiedCreationDraft()
        let url = URL(fileURLWithPath: "/tmp/creation-test.png")
        let image = ComposerDraftImage(local: .init(id: UUID(), fileURL: url, thumbnailURL: url, byteLength: 17))
        let intent = input(images: [url])
        draft.requestID = intent.requestID
        draft.messageID = intent.messageID
        draft.deliveryID = intent.deliveryID
        draft.prompt = intent.text
        draft.localDraftImages = [image]
        var deletes = 0
        CreationURLProtocol.handler = { request in
            if request.url?.path == "/desktop/worker-sessions/create" {
                return (409, #"{"workerSessionId":"session:stable-request","startupOperationId":"startup:one","creationState":"failed","code":"START_WORKTREE_PREPARATION_FAILED","error":"Task was saved, but its Session did not start."}"#)
            }
            XCTAssertEqual(request.url?.path, "/desktop/creation-operations/session:stable-request")
            if request.httpMethod == "GET" { return (200, failedCreationJSON) }
            let body = try CreationURLProtocol.body(request)
            XCTAssertEqual(body["action"] as? String, "discard")
            XCTAssertEqual(body["reservedSessionId"] as? String, "session:reserved")
            XCTAssertEqual(body["startupOperationId"] as? String, "startup:one")
            XCTAssertEqual(body["projectId"] as? String, "project:one")
            deletes += 1
            if deletes == 1 { throw URLError(.timedOut) }
            let confirmedID = deletes == 2 ? "session:other" : "session:reserved"
            return (200, #"{"workerSessionId":"session:stable-request","projectId":"project:one","reservedSessionId":"\#(confirmedID)","startupOperationId":"startup:one","deleted":true}"#)
        }
        let backend = BackendClient()
        let service = UnifiedCreationService(backend: backend, urlSession: session)
        let api = try ClientDesktopCreationAPI(transport: BackendTransport(endpoint: BackendEndpoint(backend.baseURL),
                                                                           configuration: session.configuration))
        draft.start(intent, service: service)
        await draft.operationTask?.value
        XCTAssertTrue(draft.failedCreation?.allowsDiscard == true)
        XCTAssertFalse(draft.error?.contains("Task was saved") ?? true)
        XCTAssertTrue(draft.error?.contains("START_WORKTREE_PREPARATION_FAILED") == true)
        let stale = failedCreationJSON.replacingOccurrences(of: "session:reserved", with: "session:other")
        draft.restoreAfterDiscard(try JSONDecoder().decode(ClientDesktopCreation.self, from: Data(stale.utf8)))
        XCTAssertTrue(draft.submissionStarted)
        draft.followupEditor.draft.updateFromEditor("One more thing")
        for attempt in 1...3 {
            draft.discardFailedCreation { try await api.discard($0) }
            draft.discardFailedCreation { _ in XCTFail("Duplicate discard") }
            draft.start(intent, service: service)
            await draft.operationTask?.value
            XCTAssertEqual(deletes, attempt)
            XCTAssertEqual(draft.localDraftImages, [image])
            XCTAssertEqual(draft.editor.draft.images, [image])
            XCTAssertEqual(draft.imageURLs, [url])
            if attempt < 3 {
                XCTAssertTrue(draft.discardPending)
                draft.start(intent, service: service)
                XCTAssertNil(draft.operationTask)
                XCTAssertTrue(draft.submissionStarted)
                XCTAssertEqual(draft.submission?.requestID, intent.requestID)
                XCTAssertEqual(draft.followupEditor.draft.text, "One more thing")
                XCTAssertNotNil(draft.error)
            }
        }
        XCTAssertFalse(draft.submissionStarted)
        XCTAssertFalse(draft.discardPending)
        XCTAssertEqual(draft.stage, .idle)
        XCTAssertNil(draft.submission)
        XCTAssertNil(draft.error)
        XCTAssertNil(draft.creationService)
        XCTAssertEqual(draft.prompt, intent.text + "\n\nOne more thing")
        XCTAssertTrue(draft.followupEditor.draft.text.isEmpty)
        XCTAssertNotEqual(draft.requestID, intent.requestID)
        XCTAssertNotEqual(draft.messageID, intent.messageID)
        XCTAssertNotEqual(draft.deliveryID, intent.deliveryID)
    }

    func testFailedBeforeStartupReturnsToEditableDraft() async throws {
        let session = makeTransport()
        defer { session.invalidateAndCancel(); CreationURLProtocol.handler = nil }
        let draft = UnifiedCreationDraft()
        let intent = input()
        draft.requestID = intent.requestID
        CreationURLProtocol.handler = { request in
            if request.url?.path == "/desktop/worker-sessions/create" {
                return (409, #"{"workerSessionId":"session:stable-request","creationState":"failed","code":"PROVIDER_CAPABILITY_UNAVAILABLE"}"#)
            }
            XCTAssertEqual(request.httpMethod, "GET")
            return (200, #"{"workerSessionId":"session:stable-request","projectId":"project:one","unstarted":true,"status":"failed","canRetry":false,"errorCode":"PROVIDER_CAPABILITY_UNAVAILABLE"}"#)
        }
        draft.start(intent, service: UnifiedCreationService(backend: BackendClient(), urlSession: session))
        await draft.operationTask?.value
        XCTAssertEqual(draft.prompt, intent.text)
        XCTAssertNotEqual(draft.requestID, intent.requestID)
        XCTAssertFalse(draft.submissionStarted)
        XCTAssertNil(draft.failedCreation)
        XCTAssertNil(draft.submission)
        XCTAssertTrue(draft.error?.contains(L10n("请选择可用执行引擎。")) == true)
    }

    func testBackgroundFailureBeforeStartupRetainsOriginalIntentAndDisplaysReason() async throws {
        let session = makeTransport()
        defer { session.invalidateAndCancel(); CreationURLProtocol.handler = nil }
        CreationURLProtocol.handler = { request in
            if request.httpMethod == "POST" {
                return (409, #"{"workerSessionId":"session:stable-request","creationState":"failed","code":"PROVIDER_CAPABILITY_UNAVAILABLE"}"#)
            }
            return (200, #"{"workerSessionId":"session:stable-request","projectId":"project:one","unstarted":true,"status":"failed","canRetry":false,"errorCode":"PROVIDER_CAPABILITY_UNAVAILABLE"}"#)
        }
        let suite = "BackgroundError.\(UUID())"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let draft = UnifiedCreationDraft(), center = BackgroundTaskCenter()
        draft.start(input(), service: UnifiedCreationService(backend: BackendClient(), urlSession: session))
        draft.moveToBackground(center: center, drafts: ComposerDraftRepository(),
                               preferences: OperationNotificationPreferences(defaults: defaults))
        try await waitForBackgroundUpdate { center.records.first?.state == .failed }
        let record = try XCTUnwrap(center.records.first)
        XCTAssertEqual(draft.submission?.requestID, "stable-request")
        XCTAssertTrue(record.detail.hasPrefix(L10n("请选择可用执行引擎。")))
        XCTAssertTrue(record.detail.contains("PROVIDER_CAPABILITY_UNAVAILABLE"))
        for scheme in [ColorScheme.light, .dark] {
            let view = BackgroundTaskStatusBar(center: center, inHeader: true)
                .frame(width: MainWindowLayoutMetrics.taskSurfaceWidth)
                .environment(\.colorScheme, scheme)
            let renderer = ImageRenderer(content: view)
            renderer.scale = 2
            let image = try XCTUnwrap(renderer.nsImage)
            XCTAssertLessThanOrEqual(image.size.height, MainWindowLayoutMetrics.titlebarHeight)
            if let folder = ProcessInfo.processInfo.environment["CORPTIE_CREATION_CAPTURE_DIR"],
               let bitmap = renderer.cgImage.map({ NSBitmapImageRep(cgImage: $0) }) {
                try bitmap.representation(using: .png, properties: [:])?.write(
                    to: URL(fileURLWithPath: folder).appending(path: "header-\(scheme).png"))
            }
        }
    }

    func testFailedRetryCanDiscardOnlyTheLatestAttempt() async throws {
        let session = makeTransport()
        defer { session.invalidateAndCancel(); CreationURLProtocol.handler = nil }
        let draft = UnifiedCreationDraft()
        let service = UnifiedCreationService(backend: BackendClient(), urlSession: session)
        let latest = failedCreationJSON.replacingOccurrences(of: "startup:one", with: "startup:two")
            .replacingOccurrences(of: #""canRetry":true"#, with: #""canRetry":false"#)
        var creates = 0, retries = 0
        CreationURLProtocol.handler = { request in
            if request.url?.path == "/desktop/worker-sessions/create" {
                creates += 1
                return (409, #"{"workerSessionId":"session:stable-request","startupOperationId":"startup:one","creationState":"failed"}"#)
            }
            if request.httpMethod == "GET" { return (200, retries == 0 ? failedCreationJSON : latest) }
            let body = try CreationURLProtocol.body(request)
            XCTAssertEqual(body["action"] as? String, "retry")
            XCTAssertEqual(body["startupOperationId"] as? String, "startup:one")
            retries += 1
            return (200, latest)
        }
        draft.start(input(), service: service)
        await draft.operationTask?.value
        let first = try XCTUnwrap(draft.failedCreation)
        for _ in 1...2 {
            draft.start(input(), service: service)
            await draft.operationTask?.value
            XCTAssertEqual(draft.failedCreation?.startupOperationId, "startup:two")
            XCTAssertTrue(draft.failedCreation?.allowsDiscard == true)
        }
        draft.restoreAfterDiscard(first)
        XCTAssertTrue(draft.submissionStarted)
        XCTAssertEqual(creates, 1)
        XCTAssertEqual(retries, 1)
    }

    func testUnconfirmedCreationAndSuccessfulCreationNeverOfferDiscard() async throws {
        let session = makeTransport()
        defer { session.invalidateAndCancel(); CreationURLProtocol.handler = nil }
        for state in ["pending", "outcome_unknown", "binding_ready"] {
            let draft = UnifiedCreationDraft()
            CreationURLProtocol.handler = { request in
                XCTAssertEqual(request.url?.path, "/desktop/worker-sessions/create")
                return (409, #"{"workerSessionId":"session:stable-request","creationState":"\#(state)","code":"START_NOT_READY"}"#)
            }
            draft.start(input(), service: UnifiedCreationService(backend: BackendClient(), urlSession: session))
            await draft.operationTask?.value
            XCTAssertNil(draft.failedCreation)
            draft.discardFailedCreation { _ in XCTFail("Unknown receipt must not be discarded") }
            XCTAssertNil(draft.operationTask)
        }
        let draft = UnifiedCreationDraft(), service = try CreationServiceStub()
        service.failOnce = "send"
        draft.start(input(), service: service)
        await draft.operationTask?.value
        XCTAssertNotNil(draft.createdSession)
        XCTAssertNil(draft.failedCreation)
        draft.discardFailedCreation { _ in XCTFail("Never discard a created session") }
        XCTAssertNil(draft.operationTask)
    }

    func testCreationFooterStaysAtBottomAcrossFailureAndResize() async throws {
        _ = NSApplication.shared
        let draft = UnifiedCreationDraft()
        draft.submission = input()
        draft.projectID = draft.submission?.projectID
        draft.requestID = try XCTUnwrap(draft.submission?.requestID)
        draft.submissionStarted = true
        let host = NSHostingView(rootView: UnifiedConversationCreateView(draft: draft) { _, _ in
            XCTFail("Layout must not submit the draft")
        }.background(Color(nsColor: .windowBackgroundColor)))
        func composer(in view: NSView) -> NSScrollView? {
            if let scroll = view as? NSScrollView,
               scroll.documentView is ComposerInputTextView.ComposerSubmitTextView { return scroll }
            for child in view.subviews {
                if let found = composer(in: child) { return found }
            }
            return nil
        }
        host.sizingOptions = []
        let window = NSWindow(contentRect: .init(x: 60, y: 80, width: 610, height: 986),
            styleMask: [.titled, .resizable], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        window.orderFront(nil)
        defer { window.contentView = nil; window.close() }
        var bottomOffset: CGFloat?
        for (index, size) in [NSSize(width: 610, height: 986), NSSize(width: 610, height: 986),
                              NSSize(width: 430, height: 496), NSSize(width: 980, height: 900)].enumerated() {
            if index == 1 {
                draft.failedCreation = try JSONDecoder().decode(ClientDesktopCreation.self, from: Data(failedCreationJSON.utf8))
                draft.error = L10n("会话创建失败，首条消息尚未发送。") + "\n" + L10n(ClientSessionStartup.failureReasonKey("START_WORKTREE_PREPARATION_FAILED"))
            }
            if index == 2 {
                window.appearance = NSAppearance(named: .darkAqua)
                draft.error = String(repeating: "Workspace preparation failed. ", count: 40)
            }
            if index == 3 { draft.error = nil }
            window.setContentSize(size)
            try await Task.sleep(for: .milliseconds(120))
            host.layoutSubtreeIfNeeded()
            window.displayIfNeeded()
            let editor = try XCTUnwrap(composer(in: host))
            let rect = editor.convert(editor.bounds, to: nil)
            XCTAssertEqual(rect.height, 60, accuracy: 1)
            // The toolbar and the composer's bottom padding sit below the text.
            XCTAssertGreaterThan(rect.minY, 28)
            XCTAssertLessThan(rect.minY, 80)
            if let bottomOffset {
                XCTAssertEqual(rect.minY, bottomOffset, accuracy: 1, "Layout \(index), \(size)")
            } else { bottomOffset = rect.minY }
            if [1, 2].contains(index), let directory = ProcessInfo.processInfo.environment["CORPTIE_CREATION_CAPTURE_DIR"],
               let bitmap = host.bitmapImageRepForCachingDisplay(in: host.bounds) {
                host.cacheDisplay(in: host.bounds, to: bitmap)
                try bitmap.representation(using: .png, properties: [:])?.write(
                    to: URL(fileURLWithPath: directory).appending(path: index == 1 ? "failed-creation.png" : "failed-creation-dark.png"))
            }
        }
    }

    private func makeTransport() -> URLSession {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [CreationURLProtocol.self]
        return URLSession(configuration: configuration)
    }

    func testNativeClickRendersPendingConversationDuringControlledTwoSecondCreation() async throws {
        _ = NSApplication.shared
        let draft = UnifiedCreationDraft(), service = try CreationServiceStub()
        service.createDelay = .seconds(2)
        let intent = input()
        let host = NSHostingView(rootView: CreationClickHarness(draft: draft) { draft.start(intent, service: service) })
        let window = NSWindow(contentRect: .init(x: 100, y: 100, width: 640, height: 480),
            styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        window.orderFront(nil)
        defer { window.contentView = nil; window.close() }
        host.layoutSubtreeIfNeeded()
        let button = try XCTUnwrap(findButton(host))
        let started = ContinuousClock.now
        button.performClick(nil)
        try await Task.sleep(for: .milliseconds(60))
        host.layoutSubtreeIfNeeded()
        window.displayIfNeeded()
        XCTAssertTrue(draft.submissionStarted)
        XCTAssertNil(draft.createdSession)
        XCTAssertEqual(service.sent.count, 0)
        let bitmap = try XCTUnwrap(host.bitmapImageRepForCachingDisplay(in: host.bounds))
        host.cacheDisplay(in: host.bounds, to: bitmap)
        let elapsed = started.duration(to: .now)
        print("[creation-ui-evidence] native control activation to pending view capture: \(elapsed); injected create delay: 2 seconds; Session still absent")
        XCTAssertLessThan(elapsed, .seconds(1))
        if let directory = ProcessInfo.processInfo.environment["CORPTIE_CREATION_CAPTURE_DIR"],
           let png = bitmap.representation(using: .png, properties: [:]) {
            try png.write(to: URL(fileURLWithPath: directory).appending(path: "pending-creation.png"))
        }
        await draft.operationTask?.value
        XCTAssertEqual(draft.stage, .completed)
    }

    private func findButton(_ view: NSView) -> NSButton? {
        if let button = view as? NSButton { return button }
        return view.subviews.lazy.compactMap(findButton).first
    }
}

private let failedCreationJSON = #"{"workerSessionId":"session:stable-request","projectId":"project:one","reservedSessionId":"session:reserved","startupOperationId":"startup:one","status":"failed","canRetry":true,"canDiscard":true,"error":{"code":"START_WORKTREE_PREPARATION_FAILED","retryable":true}}"#

private let creationSessionJSON = #"{"id":"session:created","title":"Created","agent":"Fixture","status":"complete","progress":1,"summary":"","updatedAt":"2026-11-13","accent":"cyan","external":{"provider":"provider:fixture","currentModel":"model:one"},"capabilities":{"canSwitchReasoning":true}}"#

private final class CreationURLProtocol: URLProtocol, @unchecked Sendable {
    nonisolated(unsafe) static var handler: ((URLRequest) throws -> (Int, String))?
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        do {
            let (status, body) = try Self.handler!(request)
            client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: status,
                httpVersion: nil, headerFields: ["Content-Type": "application/json"])!, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: Data(body.utf8))
            client?.urlProtocolDidFinishLoading(self)
        } catch { client?.urlProtocol(self, didFailWithError: error) }
    }
    override func stopLoading() {}
    static func body(_ request: URLRequest) throws -> [String: Any] {
        var data = request.httpBody ?? Data()
        if data.isEmpty, let stream = request.httpBodyStream {
            stream.open()
            defer { stream.close() }
            var buffer = [UInt8](repeating: 0, count: 4096)
            while stream.hasBytesAvailable {
                let count = stream.read(&buffer, maxLength: buffer.count)
                if count <= 0 { break }
                data.append(contentsOf: buffer.prefix(count))
            }
        }
        return try JSONSerialization.jsonObject(with: data) as! [String: Any]
    }
}

@MainActor
private final class CreationServiceStub: UnifiedCreationServing {
    var calls: [String] = []
    var inputs: [UnifiedCreationSubmission] = []
    var sent: [UnifiedCreationSubmission] = []
    var sentImages: [[ChatImageReference]] = []
    var failOnce: String?
    var createDelay: Duration = .zero
    var confirmTier = true
    var session: TaskSession
    init() throws {
        session = try JSONDecoder().decode(TaskSession.self, from: Data(#"{"id":"session:created","title":"Created","agent":"Fixture","status":"complete","progress":1,"summary":"","updatedAt":"2026-11-13","accent":"cyan","external":{"provider":"provider:fixture","currentModel":"model:one"},"capabilities":{"canSwitchReasoning":true}}"#.utf8))
    }
    func check(_ stage: String) throws {
        calls.append(stage)
        if failOnce == stage { failOnce = nil; throw BackendError.message("Injected \(stage) failure") }
    }
    func create(_ input: UnifiedCreationSubmission, progress: @escaping (UnifiedCreationStage) -> Void) async throws -> TaskSession {
        inputs.append(input)
        try check("create")
        try await Task.sleep(for: createDelay)
        return session
    }
    func configure(_ session: TaskSession, setting: ClientHostSessionSetting) async throws -> TaskSession {
        switch setting {
        case .reasoning(let value):
            try check("reasoning")
            var result = session
            result.external?.currentReasoningLevel = value
            return result
        case .serviceTier(let tier):
            try check("service-tier")
            XCTAssertEqual(tier, "priority")
            var result = session
            if confirmTier { result.external?.currentServiceTier = tier }
            return result
        default: XCTFail("Unexpected setting during session creation")
        }
        return session
    }
    func importImage(_ url: URL, session: TaskSession) async throws -> ChatImageReference {
        try check("import")
        return .init(managedPath: "imported", originalPath: url.path)
    }
    func send(_ input: UnifiedCreationSubmission, session: TaskSession, images: [ChatImageReference]) async throws {
        sent.append(input)
        sentImages.append(images)
        try check("send")
    }
}

private struct CreationClickHarness: View {
    @ObservedObject var draft: UnifiedCreationDraft
    let send: () -> Void
    var body: some View {
        Group {
            if draft.submissionStarted {
                CreationConversationTimeline(draft: draft, retry: send) {
                    ComposerInputTextView(controller: draft.followupEditor, placeholder: "Next message",
                        font: .systemFont(ofSize: 13), onSubmit: { _ in }).frame(height: 60)
                }
            } else { NativeCreationTestButton(action: send) }
        }
        .padding(16).frame(maxWidth: .infinity, maxHeight: .infinity).background(Color.white)
    }
}

private struct NativeCreationTestButton: NSViewRepresentable {
    let action: () -> Void
    func makeCoordinator() -> Coordinator { Coordinator(action: action) }
    func makeNSView(context: Context) -> NSButton {
        NSButton(title: "Send first message", target: context.coordinator, action: #selector(Coordinator.click))
    }
    func updateNSView(_ button: NSButton, context: Context) {}
    final class Coordinator: NSObject {
        let action: () -> Void
        init(action: @escaping () -> Void) { self.action = action }
        @objc func click() { action() }
    }
}
