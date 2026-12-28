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
        .init(requestID: "stable-request", text: "First message retained while preparing",
            images: images.map { .init(local: .init(id: UUID(), fileURL: $0, thumbnailURL: $0, byteLength: 1)) },
            projectID: project, parentWorkerSessionID: nil,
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
            XCTAssertEqual(service.calls, ["create"])
            XCTAssertEqual(service.inputs.count, 1)
            XCTAssertEqual(draft.stage, .completed)
        }
    }

    func testFailureDoesNotResubmitAndEditingStartsANewIntent() async throws {
        let draft = UnifiedCreationDraft(), service = try CreationServiceStub()
        let intent = input()
        draft.requestID = intent.requestID
        service.failOnce = "create"
        draft.start(intent, service: service)
        await draft.operationTask?.value
        XCTAssertNotNil(draft.error)
        XCTAssertNil(draft.createdSession)
        draft.start(intent, service: service)
        XCTAssertNil(draft.operationTask)
        XCTAssertEqual(service.calls, ["create"])
        draft.followupEditor.draft.updateFromEditor("more")
        draft.editFailedSubmission()
        XCTAssertEqual(draft.prompt, intent.text + "\n\nmore")
        XCTAssertNotEqual(draft.requestID, intent.requestID)
        XCTAssertNil(draft.submission)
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
        XCTAssertEqual(service.inputs.count, 1)
    }

    private func waitForBackgroundUpdate(_ condition: () -> Bool) async throws {
        for _ in 0..<200 {
            if condition() { return }
            try await Task.sleep(for: .milliseconds(5))
        }
        XCTFail("Timed out waiting for the background task center")
    }

    func testBackgroundChatObservesInflightAttemptAndHonorsSuccessPreference() async throws {
        let suite = "CreationRecovery.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let preferences = OperationNotificationPreferences(defaults: defaults)
        preferences.success = false
        let center = BackgroundTaskCenter(), service = try CreationServiceStub()
        service.createDelay = .milliseconds(20)
        let draft = UnifiedCreationDraft()
        draft.start(input(project: nil), service: service)
        draft.moveToBackground(center: center, drafts: ComposerDraftRepository(), preferences: preferences)
        XCTAssertEqual(center.records.first?.state, .running)
        try await waitForBackgroundUpdate { center.records.isEmpty }
        XCTAssertEqual(service.calls, ["create"])
        XCTAssertNil(draft.claimVisibleCompletion())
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
        XCTAssertEqual(center.records.first?.allowsRetry, false)
        try await waitForBackgroundUpdate { retained == nil }
        XCTAssertFalse(center.retry(id: id))
        center.dismiss(id: id)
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

    func testDesktopCreationSendsOneRequestWithSettingsAndMediaAndKeepsNewerState() async throws {
        let session = makeTransport()
        defer { session.invalidateAndCancel(); CreationURLProtocol.handler = nil }
        let image = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".png")
        try Data([1]).write(to: image)
        defer { try? FileManager.default.removeItem(at: image) }
        for project in [nil, "project:one"] as [String?] {
            let store = AppStateStore()
            let service = UnifiedCreationService(backend: BackendClient(appState: store), urlSession: session,
                attachments: ComposerDraftImageStore(directory: image.deletingLastPathComponent()))
            var intent = input(project: project, images: [image])
            intent.reasoningLevel = "high"
            let json = creationSessionJSON
            let response = project == nil ? json : json.replacingOccurrences(of: "\"title\":\"Created\"",
                with: #""title":"Created","sessionKind":"worker","workerSessionId":"session:stable-request","projectId":"project:one""#)
            let current = response.replacingOccurrences(of: "Created", with: "New title")
                .replacingOccurrences(of: "\"complete\"", with: "\"running\"")
            let latest = try JSONDecoder().decode(TaskSession.self, from: Data(current.utf8))
            _ = store.acceptCreatedSession(latest)
            var requests = 0
            CreationURLProtocol.handler = { request in
                requests += 1
                XCTAssertEqual(request.httpMethod, "POST")
                XCTAssertEqual(request.url?.path, project == nil ? "/desktop/chats/create" : "/desktop/worker-sessions/create")
                let body = try CreationURLProtocol.body(request)
                let message = try XCTUnwrap(body["initialMessage"] as? [String: Any])
                XCTAssertEqual(message["text"] as? String, intent.text)
                XCTAssertEqual(message["reasoningLevel"] as? String, "high")
                XCTAssertEqual(message["serviceTier"] as? String, "priority")
                XCTAssertEqual((body["permissions"] as? [String: String])?["sandbox"], "read-only")
                XCTAssertEqual((message["images"] as? [[String: String]])?.first?["dataBase64"], "AQ==")
                if project != nil { return (201, #"{"session":\#(response)}"#) }
                return (200, #"{"receipt":{"schemaVersion":1,"requestId":"stable-request","sessionId":"","kind":"chat_create","status":"completed","updatedAt":"now","entityResult":{"sessionId":"session:created"}},"session":\#(response)}"#)
            }
            let delivered = try await service.create(intent) { _ in }
            XCTAssertEqual(requests, 1)
            XCTAssertEqual(delivered, latest)
            XCTAssertEqual(store.session(delivered.id), latest)
        }
    }

    func testTimeoutNeverReplaysTheCreationOrSubmitsAnotherMessage() async throws {
        let session = makeTransport()
        defer { session.invalidateAndCancel(); CreationURLProtocol.handler = nil }
        var requests = 0
        CreationURLProtocol.handler = { _ in requests += 1; throw URLError(.timedOut) }
        let draft = UnifiedCreationDraft()
        draft.start(input(), service: UnifiedCreationService(backend: BackendClient(), urlSession: session))
        await draft.operationTask?.value
        XCTAssertEqual(requests, 1)
        XCTAssertNil(draft.createdSession)
        XCTAssertEqual(draft.error, "请求超时，未收到服务端确认，未自动重试。")
    }

    func testDiscardPreservesTextImagesAndFollowupOnlyAfterMatchingReceipt() async throws {
        let session = makeTransport()
        defer { session.invalidateAndCancel(); CreationURLProtocol.handler = nil }
        let draft = UnifiedCreationDraft()
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".png")
        try Data([1]).write(to: url)
        defer { try? FileManager.default.removeItem(at: url) }
        let image = ComposerDraftImage(local: .init(id: UUID(), fileURL: url, thumbnailURL: url, byteLength: 1))
        let intent = input(images: [url])
        draft.requestID = intent.requestID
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
        let service = UnifiedCreationService(backend: backend, urlSession: session,
            attachments: ComposerDraftImageStore(directory: url.deletingLastPathComponent()))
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
        XCTAssertEqual(draft.prompt, intent.text + "\n\nOne more thing")
        XCTAssertTrue(draft.followupEditor.draft.text.isEmpty)
        XCTAssertNotEqual(draft.requestID, intent.requestID)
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
        let notice = WindowTaskNotice(record: record)
        XCTAssertEqual(notice.details, [record.detail])
        XCTAssertFalse(notice.allowsRetry)
        center.notifications.synchronize([notice])
        center.notifications.advance(to: .now.advanced(by: .seconds(8)), dismiss: center.dismissNotice)
        XCTAssertEqual(center.notifications.entries.first?.display, .folded)
        for scheme in [ColorScheme.light, .dark] {
            let view = BackgroundTaskStatusBar(center: center, inHeader: true)
                .frame(width: MainWindowLayoutMetrics.taskSurfaceWidth)
                .environment(\.colorScheme, scheme)
            let renderer = ImageRenderer(content: view)
            renderer.scale = 2
            let image = try XCTUnwrap(renderer.nsImage)
            XCTAssertGreaterThan(image.size.height, 0)
            XCTAssertLessThanOrEqual(image.size.height, MainWindowLayoutMetrics.titlebarHeight)
            if let folder = ProcessInfo.processInfo.environment["CORPTIE_CREATION_CAPTURE_DIR"],
               let bitmap = renderer.cgImage.map({ NSBitmapImageRep(cgImage: $0) }) {
                try bitmap.representation(using: .png, properties: [:])?.write(
                    to: URL(fileURLWithPath: folder).appending(path: "header-\(scheme).png"))
            }
        }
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
        var mountedEditor: NSScrollView?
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
            if let mountedEditor { XCTAssertTrue(editor === mountedEditor) } else { mountedEditor = editor }
            let rect = editor.convert(editor.bounds, to: nil)
            XCTAssertEqual(rect.height, 44, accuracy: 1)
            // One 32pt toolbar, 8pt row gap and 10pt inner padding below the text.
            XCTAssertEqual(rect.minY, MainWindowPageLayoutMetrics.outerPadding + 50, accuracy: 1,
                           "Layout \(index), \(size)")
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
        draft.requestID = intent.requestID
        let transition = ComposerCreationTransition.shared
        defer { transition.cancel(sessionID: intent.requestID) }
        let host = NSHostingView(rootView: CreationClickHarness(draft: draft) {
            transition.begin(sessionID: intent.requestID)
            if !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
                XCTAssertEqual(transition.concealedSessionID, intent.requestID)
            }
            draft.start(intent, service: service)
        })
        let window = NSWindow(contentRect: .init(x: 100, y: 100, width: 640, height: 480),
            styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        window.orderFront(nil)
        defer { window.contentView = nil; window.close() }
        host.layoutSubtreeIfNeeded()
        let button = try XCTUnwrap(findButton(host))
        let canvas = try XCTUnwrap(transition.canvas)
        XCTAssertTrue(canvas.window === window)
        XCTAssertNil(canvas.hitTest(.zero))
        let started = ContinuousClock.now
        button.performClick(nil)
        try await Task.sleep(for: .milliseconds(60))
        host.layoutSubtreeIfNeeded()
        window.displayIfNeeded()
        XCTAssertTrue(draft.submissionStarted)
        XCTAssertNil(draft.createdSession)
        XCTAssertEqual(service.inputs.count, 1)
        if !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
            XCTAssertTrue(transition.canvas === canvas)
            XCTAssertTrue(canvas.window === window)
            let shell = try XCTUnwrap(canvas.subviews.first { $0.layer?.animation(forKey: "position") != nil })
            let target = shell.convert(shell.bounds, to: nil)
            XCTAssertEqual(target.minY, MainWindowPageLayoutMetrics.outerPadding, accuracy: 1)
            XCTAssertTrue(host.convert(host.bounds, to: nil).contains(target))
        }
        let bitmap = try XCTUnwrap(host.bitmapImageRepForCachingDisplay(in: host.bounds))
        host.cacheDisplay(in: host.bounds, to: bitmap)
        let elapsed = started.duration(to: .now)
        print("[creation-ui-evidence] native control activation to pending view capture: \(elapsed); injected create delay: 2 seconds; Session still absent")
        XCTAssertLessThan(elapsed, .seconds(1))
        try await Task.sleep(for: .milliseconds(540))
        XCTAssertNil(transition.concealedSessionID)
        XCTAssertTrue(canvas.subviews.isEmpty)
        XCTAssertNil(draft.createdSession, "The local handoff finishes independently of the backend")
        XCTAssertEqual(service.inputs.count, 1)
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
    var failOnce: String?
    var createDelay: Duration = .zero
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
}

private struct CreationClickHarness: View {
    @ObservedObject var draft: UnifiedCreationDraft
    let send: () -> Void
    var body: some View {
        ZStack {
            if draft.submissionStarted {
                UnifiedConversationCreateView(draft: draft) { _, _ in }
            } else {
                NativeCreationTestButton(action: send)
                    .background(ComposerTransitionAnchor(sessionID: nil, requestID: draft.requestID))
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity).background(Color.white)
        .creationTransitionCanvas(requestID: draft.requestID)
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
