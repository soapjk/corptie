import MacTestSupport
import AppKit
import Combine
import SwiftUI
import XCTest
import Darwin
import CorptieClientCore
import CorptieConversation
import class TGUIKit.TableView
@testable import CorptieMac

@MainActor final class SessionPageHostLifecycleTests: XCTestCase {
    private final class Presenter: SessionPagePresenting {
        var callbacks: [@MainActor () -> Void] = []
        var accepts = true
        var cancellations = 0
        func presentOpeningPage(sessionID: String, title: String,
                                activate: @escaping @MainActor () -> Void) -> Bool {
            callbacks.append(activate); return accepts
        }
        func cancelPendingPresentation() { cancellations += 1 }
    }

    func testRapidRequestsAndExternalSelectionCannotActivateStaleTarget() {
        let state = SessionPagePresentationState(), presenter = Presenter()
        state.presenter = presenter
        var selected: [String] = []
        XCTAssertTrue(state.request(sessionID: "a", title: "A") { selected.append("a") })
        XCTAssertTrue(state.request(sessionID: "b", title: "B") { selected.append("b") })
        presenter.callbacks[0]()
        XCTAssertTrue(selected.isEmpty)
        state.businessSelectionWillChange(to: "c")
        presenter.callbacks[1]()
        XCTAssertTrue(selected.isEmpty)
        XCTAssertEqual(presenter.cancellations, 1)
        state.request(sessionID: "d", title: "D") { selected.append("d") }
        state.businessSelectionWillChange(to: "d")
        presenter.callbacks[2]()
        XCTAssertEqual(selected, ["d"])
    }

    func testCancelledOrUnmountedPresentationDoesNotOwnBusinessSelection() {
        let state = SessionPagePresentationState()
        var count = 0
        XCTAssertFalse(state.request(sessionID: "a", title: "A") { count += 1 })
        let presenter = Presenter()
        state.presenter = presenter
        state.request(sessionID: "a", title: "A") { count += 1 }
        state.cancel()
        presenter.callbacks[0]()
        XCTAssertEqual(count, 0)
    }

    func testLegacyComparisonLeavesLocalContentVisibleWithoutOpeningScreen() {
        _ = NSApplication.shared
        let controller = SessionPageHostController(root: ConsolePaneContent { Text("Existing messages") })
        controller.loadViewIfNeeded()
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 640, height: 400),
                              styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false; window.contentView = controller.view; window.orderFront(nil)
        defer { window.contentView = nil; window.close() }
        XCTAssertFalse(controller.presentOpeningPage(sessionID: "b", title: "B") { XCTFail("No placeholder activation") })
        XCTAssertFalse(controller.host.view.isHiddenOrHasHiddenAncestor)
        XCTAssertEqual(controller.view.subviews, [controller.host.view])
        XCTAssertNil(controller.pendingSessionID)
    }

    func testNativeControllerKeepsOneHostAndRejectsOffscreenOpeningPage() {
        let controller = SessionPageHostController(root: ConsolePaneContent { Text("Fixture") })
        controller.loadViewIfNeeded()
        controller.view.frame = NSRect(x: 0, y: 0, width: 1000, height: 700)
        let host = controller.host
        XCTAssertFalse(controller.presentOpeningPage(sessionID: "b", title: "B") { XCTFail("Offscreen") })
        controller.update(root: ConsolePaneContent { Text("Changed") }, selectedSessionID: "b", isActive: true)
        XCTAssertTrue(controller.host === host)
        XCTAssertEqual(controller.children.count, 1)
        controller.cancelPendingPresentation()
        XCTAssertNil(controller.pendingSessionID)
    }
}

@MainActor private extension NSView {
    var dockFrame: NSRect { convert(bounds, to: nil) }

    func dockViews<T: NSView>(_ type: T.Type) -> [T] {
        if let match = self as? T { return [match] }
        return subviews.flatMap { $0.dockViews(type) }
    }

    // Skip the transcript's accessibility tree when looking for dock controls.
    func dockElement(_ id: String) -> AnyObject? {
        func find(_ node: NSObject) -> NSObject? {
            guard !(node is NSTableView), !(node is NSTextView) else { return nil }
            let identifier = #selector(NSAccessibilityProtocol.accessibilityIdentifier)
            if node.responds(to: identifier),
               node.perform(identifier)?.takeUnretainedValue() as? String == id { return node }
            let children = #selector(NSAccessibilityProtocol.accessibilityChildren)
            guard node.responds(to: children),
                  let items = node.perform(children)?.takeUnretainedValue() as? [NSObject] else { return nil }
            for item in items.reversed() {
                if let match = find(item) { return match }
            }
            return nil
        }
        return find(self)
    }

    // A fitting row has no NSScrollView. Measure the same accessibility group in both layouts.
    func dockStrip() -> NSRect? {
        guard let frame = dockElement("conversation-shortcut-strip")?.accessibilityFrame?() else { return nil }
        return window?.convertFromScreen(frame)
    }
}

@MainActor final class SessionPageRenderInputTests: XCTestCase {
    func testSidebarPublicationOnlyTracksMatchingSessionBindingAndTurn() throws {
        let (_, state, client, _) = makeInputs()
        var running = session()
        running.executionTurn = try JSONDecoder().decode(ConversationExecutionTurn.self,
            from: Data(#"{"turnId":"run","bindingId":"bound","status":"running"}"#.utf8))
        var publications: [ConsoleRowPresentation?] = []
        let observation = ConsoleRowPresentation.updates(.init(running), state: state, catalog: client.modelCatalog)
            .sink { publications.append($0) }
        defer { observation.cancel() }
        XCTAssertEqual(publications.count, 1)
        state.objectWillChange.send()
        state.applyLiveTerminal(.init(sessionId: running.id, bindingId: "other", turnId: "run", status: "failed"))
        state.applyLiveTerminal(.init(sessionId: running.id, bindingId: "bound", turnId: "old", status: "failed"))
        XCTAssertEqual(publications.count, 1)
        state.applyLiveTerminal(.init(sessionId: running.id, bindingId: "bound", turnId: "run", status: "completed"))
        XCTAssertEqual(publications.count, 2)
        XCTAssertEqual(publications[1]?.status, "completed")
    }

    private func session(_ id: String = "page-a", task: String = "task-a") -> TaskSession {
        TaskSession(id: id, title: id, agent: "Fixture", roleId: nil, sessionKind: .worker,
            projectId: "project", workerSessionId: task, status: .complete, progress: 0, summary: "",
            suggestedOptions: nil, suggestedPrompt: nil, activityStatus: nil, updatedAt: "2026-09-01",
            accent: .cyan, archived: false, pinned: false, sortOrder: 0, capabilities: nil, external: nil)
    }
    private func makeInputs(richToolbar: Bool = false, sessionID: String = "page-a", window: SessionPageWindow = .main,
                            projection: SessionPresentationState? = nil) -> (SessionPageRenderInputs, AppStateStore, BackendClient, SessionTimelineState) {
        let client = BackendClient(), source = AppStateStore()
        var value = session(sessionID)
        if richToolbar {
            var fields = try! JSONSerialization.jsonObject(with: JSONEncoder().encode(value)) as! [String: Any]
            fields["capabilities"] = ["canSend": true, "canSwitchModel": true, "canInterrupt": true]
            let model = "A provider neutral long model name"
            fields["external"] = ["provider": "fixture", "currentModel": model, "currentReasoningLevel": "high"]
            fields["executionStatus"] = "running"
            value = try! JSONDecoder().decode(TaskSession.self, from: JSONSerialization.data(withJSONObject: fields))
            client.supplementaryDataController.selectedSessionUsage = try! JSONDecoder().decode(SessionUsageResponse.self,
                from: Data(#"{"account":{"available":true,"provider":"fixture","model":"\#(model)","rateLimits":{"primary":{"usedPercent":63.5}}},"context":{"usedTokens":141400,"contextWindow":200000,"remainingTokens":58600,"usedPercent":70.7}}"#.utf8))
        }
        source.acceptCreatedSession(value)
        client.sessionSelectionController.select(value.id)
        let timeline = SessionTimelineState(sessionID: value.id)
        let scope = ClientDetailBusinessScope(serverID: client.baseURL.absoluteString,
            ownerID: client.detailBusinessOwnerID, principalID: "local-user", sessionID: value.id,
            workerSessionID: value.workerSessionId, projectID: value.projectId)
        let inputs = SessionPageRenderInputs(session: value, scope: scope, backend: client,
            timeline: timeline, projection: projection ?? SessionPresentationState(cache: nil),
            entities: EntityAPIClient(appState: source), search: UnifiedSearchNavigation(), sourceState: source, window: window)
        return (inputs, source, client, timeline)
    }
    // Create acknowledgements only insert missing sessions. Route changes
    // arrive through a new authoritative state revision.
    private func updateBinding(_ value: TaskSession, in source: AppStateStore) {
        let state = ControlPlaneStatePayload(sessions: [value], tasks: [], projects: [], roles: [],
            skills: [], repositories: [], integrationRuns: [])
        XCTAssertEqual(source.apply(snapshot: .init(revision: source.revision + 1, state: state)), .applied)
    }

    private func detail(_ count: Int) -> SessionTimelineSnapshot {
        ChatPerformanceFixture.make(configuration: .init(turnCount: count, rawItemCount: count * 3,
            longMessageCharacters: 32)).detail
    }
    private func settle() async {
        for _ in 0..<10 { await Task.yield() }
        try? await Task.sleep(for: .milliseconds(40))
    }
    func testLiveResizeCoalescesBurstsAndPublishesWhileDragging() async {
        let cache = SessionPresentationCache()
        let (inputs, _, client, timeline) = makeInputs(projection: cache.state(for: "page-a"))
        defer { inputs.retire() }
        inputs.resume()
        inputs.setLiveResizing(true)
        timeline.apply(detail(1)); await settle()
        let first = timeline.presentationRevision
        XCTAssertEqual(inputs.detailPresentationRevision, first, "Cold first content is immediately available")
        let initialCount = inputs.refreshCount
        for n in 2...5 {
            let snapshot = detail(n)
            timeline.apply(snapshot)
            cache.store(makeDetailDisplayCache(for: snapshot, sessionId: "page-a", visibleMessageLimit: 7))
        }
        await settle()
        inputs.resume()
        XCTAssertNotEqual(inputs.detailPresentationRevision, first)
        XCTAssertEqual(inputs.detailPresentationRevision, timeline.presentationRevision)
        XCTAssertEqual(inputs.refreshCount, initialCount + 1)
        XCTAssertNotNil(inputs.displayCache)
        client.sessionCommandController.setSendFailure("Delivery failed", sessionID: inputs.scope.sessionID)
        await settle()
        XCTAssertEqual(inputs.sendFailure, "Delivery failed")
        XCTAssertNotNil(inputs.actionSession(generation: inputs.activity.generation))
        let before = inputs.refreshCount
        inputs.setLiveResizing(false)
        XCTAssertEqual(inputs.timelineSnapshot, timeline.presentationDetail)
        XCTAssertEqual(inputs.detailPresentationRevision, timeline.presentationRevision)
        XCTAssertNotNil(inputs.displayCache)
        inputs.setLiveResizing(false)
        XCTAssertEqual(inputs.refreshCount, before)

        inputs.setLiveResizing(true)
        timeline.apply(detail(6))
        XCTAssertEqual(inputs.detailForTimelineAction(), timeline.presentationDetail, "An explicit navigation reads its target")
        timeline.apply(detail(7))
        await settle()
        inputs.freeze()
        timeline.apply(detail(8))
        inputs.resume()
        XCTAssertEqual(inputs.timelineSnapshot, timeline.presentationDetail, "A returning page immediately reads the current snapshot")
        timeline.apply(detail(9)); await settle()
        inputs.retire()
        inputs.setLiveResizing(false)
        XCTAssertNil(inputs.timelineSnapshot)
    }

    func testResidentHostPublishesDuringDragAndDiscardsHeldWorkOnClose() async throws {
        _ = NSApplication.shared
        let (inputs, _, _, timeline) = makeInputs()
        let fallback = ConsolePaneContent { Text("None") }
        let controller = ResidentSessionPageHostController(fallback: fallback, isVisible: { _ in true },
            makeInputs: { _ in inputs }, root: { Text($0.session.title) })
        controller.loadViewIfNeeded()
        let frame = NSRect(x: -10000, y: -10000, width: 640, height: 400)
        let window = NSWindow(contentRect: frame, styleMask: [.borderless], backing: .buffered, defer: false)
        let other = NSWindow(contentRect: frame, styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false; other.isReleasedWhenClosed = false
        window.contentView = controller.view
        defer { controller.disposeAll(); window.contentView = nil; window.close(); other.close() }
        timeline.apply(detail(1))
        controller.update(fallback: fallback, selectedSessionID: inputs.scope.sessionID, isActive: true)
        await settle()
        let center = NotificationCenter.default
        center.post(name: NSWindow.willStartLiveResizeNotification, object: other)
        timeline.apply(detail(2)); await settle()
        XCTAssertEqual(inputs.timelineSnapshot, timeline.presentationDetail)
        let first = inputs.detailPresentationRevision
        center.post(name: NSWindow.willStartLiveResizeNotification, object: window)
        timeline.apply(detail(3)); await settle()
        center.post(name: NSWindow.didEndLiveResizeNotification, object: other)
        XCTAssertNotEqual(inputs.detailPresentationRevision, first)
        XCTAssertEqual(inputs.detailPresentationRevision, timeline.presentationRevision)
        center.post(name: NSWindow.didEndLiveResizeNotification, object: window)
        XCTAssertEqual(inputs.detailPresentationRevision, timeline.presentationRevision)
        let last = inputs.detailPresentationRevision
        center.post(name: NSWindow.willStartLiveResizeNotification, object: window)
        timeline.apply(detail(4))
        center.post(name: NSWindow.willCloseNotification, object: window)
        center.post(name: NSWindow.didEndLiveResizeNotification, object: window)
        await settle()
        XCTAssertEqual(inputs.detailPresentationRevision, last)
        XCTAssertFalse(inputs.acceptsPresentationUpdates)
    }

    func testHiddenPageDisconnectsSourcesAndResumesLatestValues() async {
        let (inputs, source, client, timeline) = makeInputs()
        defer { inputs.retire() }
        timeline.apply(detail(1), timelineRevision: 1)
        inputs.resume(); await settle()
        let first = inputs.timelineSnapshot
        inputs.freeze(); let count = inputs.refreshCount
        XCTAssertEqual(inputs.subscriptionCount, 0)
        for revision in 2...6 { timeline.apply(detail(revision), timelineRevision: revision) }
        source.acceptCreatedSession(session("page-other", task: "other-task"))
        client.sessionCommandController.setSendFailure("Original Session only", sessionID: inputs.scope.sessionID)
        await settle()
        XCTAssertEqual(inputs.refreshCount, count)
        XCTAssertEqual(inputs.timelineSnapshot, first)
        XCTAssertNil(inputs.sendFailure)
        inputs.resume(); await settle()
        XCTAssertEqual(inputs.timelineSnapshot, timeline.detail)
        XCTAssertEqual(inputs.sendFailure, "Original Session only")
        let countAfterResume = inputs.subscriptionCount
        XCTAssertGreaterThan(countAfterResume, 0)
        for _ in 0..<10 {
            inputs.freeze()
            XCTAssertEqual(inputs.subscriptionCount, 0)
            inputs.resume()
            XCTAssertEqual(inputs.subscriptionCount, countAfterResume)
        }
        await settle()
    }

    func testVisiblePageCatchesUpBeforeAnotherNetworkOrPublisherTurn() {
        let (inputs, _, _, timeline) = makeInputs()
        defer { inputs.retire() }
        timeline.apply(detail(1), timelineRevision: 249)
        inputs.resume()
        let oldItems = inputs.timelineSnapshot?.items
        timeline.apply(detail(6), timelineRevision: 563)
        XCTAssertEqual(inputs.timelineSnapshot?.items, oldItems)
        inputs.reconcileVisibleTimeline()
        XCTAssertEqual(inputs.timelineSnapshot?.items, timeline.presentationDetail?.items)
        XCTAssertNotEqual(inputs.timelineSnapshot?.items, oldItems)
        XCTAssertEqual(inputs.detailPresentationRevision, timeline.presentationRevision)
    }

    func testInactiveViewPublisherDoesNotSubscribeUpstream() {
        let subject = PassthroughSubject<Int, Never>()
        var connections = 0
        let publisher = subject.handleEvents(receiveSubscription: { _ in connections += 1 },
            receiveCancel: { connections -= 1 })
        let hidden = publisher.whilePresented(false).sink { _ in XCTFail("Hidden delivery") }
        XCTAssertEqual(connections, 0)
        let visible = publisher.whilePresented(true).sink { _ in }
        XCTAssertEqual(connections, 1)
        visible.cancel()
        XCTAssertEqual(connections, 0)
        hidden.cancel()
    }
    func testActionFenceRejectsPreviousGenerationAndDifferentSelectedSession() async {
        let (inputs, _, client, _) = makeInputs()
        defer { inputs.retire() }
        inputs.resume(); await settle()
        let first = inputs.activity.generation
        XCTAssertEqual(inputs.actionSession(generation: first)?.id, inputs.scope.sessionID)
        inputs.suspendActions()
        XCTAssertNil(inputs.actionSession(generation: first))
        inputs.freeze(); inputs.resume()
        XCTAssertNil(inputs.actionSession(generation: first))
        let current = inputs.activity.generation
        XCTAssertNotNil(inputs.actionSession(generation: current))
        client.sessionSelectionController.select("page-other")
        XCTAssertNil(inputs.actionSession(generation: current))
    }

    func testBusyRemoteSessionDoesNotBlockMainPageAndEachSendFinishesIndependently() async {
        let (main, source, client, _) = makeInputs()
        let other = session("remote", task: "task-b")
        source.acceptCreatedSession(other)
        let scope = ClientDetailBusinessScope(serverID: client.baseURL.absoluteString,
            ownerID: client.detailBusinessOwnerID, principalID: "local-user", sessionID: other.id,
            workerSessionID: other.workerSessionId, projectID: other.projectId)
        let remote = SessionPageRenderInputs(session: other, scope: scope, backend: client,
            timeline: SessionTimelineState(sessionID: other.id), projection: SessionPresentationState(cache: nil),
            sourceState: source, window: .detached)
        defer { remote.retire(); main.retire() }
        let commands = client.sessionCommandController
        commands.beginSending(in: other.id)
        main.resume()
        remote.resume()
        XCTAssertTrue(remote.sendingMessage)
        XCTAssertFalse(main.sendingMessage)
        commands.beginSending(in: main.session.id)
        await settle()
        XCTAssertTrue(main.sendingMessage)
        XCTAssertTrue(remote.sendingMessage)
        commands.endSending(in: main.session.id)
        await settle()
        XCTAssertFalse(main.sendingMessage)
        XCTAssertTrue(remote.sendingMessage)
        remote.freeze()
        commands.endSending(in: other.id)
        remote.resume()
        XCTAssertFalse(remote.sendingMessage)
        XCTAssertTrue(commands.sendingCounts.isEmpty)
    }

    func testDetachedPageKeepsItsOwnSessionAndLifetimeWhenMainSelectionChanges() async {
        let (main, source, client, timeline) = makeInputs()
        let floating = SessionPageRenderInputs(session: main.session, scope: main.scope, backend: client,
            timeline: timeline, projection: SessionPresentationState(cache: nil), sourceState: source, window: .detached)
        defer { floating.retire(); main.retire() }
        main.resume()
        floating.resume()
        let generation = floating.activity.generation
        let drafts = ComposerDraftRepository()
        let mainEditor = main.editorController(for: drafts)
        let floatingEditor = floating.editorController(for: drafts)
        XCTAssertTrue(mainEditor !== floatingEditor)
        XCTAssertTrue(mainEditor.draft === floatingEditor.draft)
        client.sessionSelectionController.select("other")
        client.selectedTimelineLoadError = "other Session failure"
        timeline.setLoadError("floating Session failure")
        await settle()
        XCTAssertNil(main.actionSession(generation: main.activity.generation))
        XCTAssertEqual(floating.actionSession(generation: generation)?.id, "page-a")
        XCTAssertEqual(floating.loadError, "floating Session failure")
        XCTAssertFalse(floating.loading)
        XCTAssertTrue(floatingEditor.permitsFocus?() == true)
        XCTAssertFalse(mainEditor.permitsFocus?() == true)
        timeline.setLoadError(nil)
        timeline.apply(detail(3))
        await settle()
        XCTAssertNotNil(floating.timelineSnapshot)
        XCTAssertNil(floating.loadError)
        XCTAssertEqual(client.sessionSelectionController.selectedSessionID, "other")

        floating.freeze()
        XCTAssertNil(floating.actionSession(generation: generation))
        XCTAssertEqual(floating.subscriptionCount, 0)
        floating.resume()
        XCTAssertNil(floating.actionSession(generation: generation))
        XCTAssertNotNil(floating.actionSession(generation: floating.activity.generation))
        updateBinding(session(task: "another-task"), in: source)
        XCTAssertNil(floating.actionSession(generation: floating.activity.generation))
        await settle()
        XCTAssertTrue(floating.retired)
    }

    func testDetachedHostReplacesAChangedRouteWithoutReusingPriorActions() async throws {
        let (first, source, client, timeline) = makeInputs(richToolbar: true, window: .detached)
        let id = first.scope.sessionID
        client.sessionSelectionController.clear()
        let controller = ResidentSessionPageHostController(fallback: ConsolePaneContent { Text("Fallback") },
            makeInputs: { requested in
                guard requested == id, let value = source.session(id) else { return nil }
                if !first.retired { return first }
                return SessionPageRenderInputs(session: value, scope: first.scope, backend: client,
                    timeline: timeline, projection: SessionPresentationState(cache: nil),
                    sourceState: source, window: .detached)
            }, root: { Text($0.session.title) })
        defer { controller.disposeAll() }
        controller.update(fallback: ConsolePaneContent { Text("Fallback") }, selectedSessionID: id, isActive: true)
        XCTAssertTrue(controller.current?.inputs === first)
        let generation = first.activity.generation
        var replacement = first.session
        replacement.external = nil
        updateBinding(replacement, in: source)
        await settle()
        let current = try XCTUnwrap(controller.current?.inputs)
        XCTAssertTrue(first.retired)
        XCTAssertNil(first.actionSession(generation: generation))
        XCTAssertTrue(current !== first)
        XCTAssertEqual(controller.entries.count, 1)
        XCTAssertEqual(current.actionSession(generation: current.activity.generation)?.id, id)
        XCTAssertNil(client.sessionSelectionController.selectedSessionID)
    }

    func testDetachedResidentPageMountsTheStandardHeaderTimelineAndEditorAtEveryWidth() async throws {
        _ = NSApplication.shared
        let id = UUID().uuidString
        let cache = SessionPresentationCache(), drafts = ComposerDraftRepository()
        let (inputs, source, client, timeline) = makeInputs(richToolbar: true, sessionID: id, window: .detached,
            projection: cache.state(for: id))
        var value = inputs.session
        value.title = String(repeating: "长标题 Long title ", count: 12)
        source.acceptCreatedSession(value)
        client.markBackendConnectedFromSessionStream()
        timeline.apply(detail(8))
        let main = SessionPageRenderInputs(session: value, scope: inputs.scope, backend: client,
            timeline: timeline, projection: cache.state(for: id), sourceState: source)
        func mount(_ page: SessionPageRenderInputs) -> (NSPanel, NSView) {
            page.resume()
            let root = ResidentSessionPageRoot(inputs: page, backend: client, cache: cache,
                drafts: drafts, viewport: SessionViewportController(repository: nil),
                detailPresentation: ConversationDetailPresentationRepository(), layout: PanelLayoutState())
            let host = NSHostingView(rootView: root.environment(\.accessibilityEnabled, true))
            host.sizingOptions = []
            let panel = NSPanel(contentRect: .init(x: -10000, y: -10000, width: 560, height: 640),
                styleMask: [.borderless, .resizable], backing: .buffered, defer: false)
            panel.isReleasedWhenClosed = false
            panel.contentView = host
            panel.orderBack(nil)
            return (panel, host)
        }
        let (mainWindow, mainHost) = mount(main)
        let (panel, host) = mount(inputs)
        defer {
            inputs.retire(); main.retire()
            for window in [panel, mainWindow] { window.contentView = nil; window.close() }
            SessionTimelineRepository.shared.remove(id)
        }
        await settle(); host.layoutSubtreeIfNeeded(); mainHost.layoutSubtreeIfNeeded(); await settle()
        func visibleTable() throws -> NSTableView {
            let tables = host.dockViews(TableView.self).filter { !$0.isHiddenOrHasHiddenAncestor }
                .compactMap { $0.documentView as? NSTableView }
            XCTAssertEqual(tables.count, 1)
            return try XCTUnwrap(tables.first)
        }
        let table = try visibleTable()
        let editor = try XCTUnwrap(findEditor(host))
        let reference = try transcript(in: mainHost)
        XCTAssertFalse(editor === reference.editor)
        XCTAssertFalse(table === reference.table)
        func toolbarFrame(in view: NSView) throws -> NSRect {
            let toolbar = try XCTUnwrap(view.dockElement("conversation-composer-toolbar"))
            return try XCTUnwrap(view.window).convertFromScreen(XCTUnwrap(toolbar.accessibilityFrame?()))
        }
        for width: CGFloat in [560, DetachedChatWindowGeometry.minimumSize.width, 880, 440] {
            for window in [panel, mainWindow] { window.setContentSize(.init(width: width, height: 640)) }
            host.layoutSubtreeIfNeeded(); mainHost.layoutSubtreeIfNeeded(); await settle()
            host.layoutSubtreeIfNeeded(); mainHost.layoutSubtreeIfNeeded()
            XCTAssertTrue(try visibleTable() === table)
            XCTAssertTrue(findEditor(host) === editor)
            let toolbar = try toolbarFrame(in: host)
            let mainToolbar = try toolbarFrame(in: mainHost)
            let lane = WorkbenchStyle.lane(viewportWidth: width - 2 * MainWindowPageLayoutMetrics.outerPadding)
            XCTAssertEqual(reference.chrome.dockFrame.width, lane.width, accuracy: 1)
            XCTAssertEqual(toolbar.width, mainToolbar.width, accuracy: 1)
            XCTAssertEqual(toolbar.midX, host.dockFrame.midX, accuracy: 1)
            XCTAssertTrue(reference.chrome.dockFrame.insetBy(dx: -1, dy: -1).contains(toolbar))
            XCTAssertEqual(editor.dockFrame.width, reference.editor.dockFrame.width, accuracy: 1)
            let title = try XCTUnwrap(host.dockElement("conversation-task-title"))
            let titleFrame = panel.convertFromScreen(try XCTUnwrap(title.accessibilityFrame?()))
            XCTAssertGreaterThanOrEqual(titleFrame.minX, 64)
            XCTAssertGreaterThan(titleFrame.width, 0)
            XCTAssertLessThanOrEqual(titleFrame.maxX, width)
            XCTAssertNotNil(host.dockElement("session.detail.actions"))
            XCTAssertNil(host.dockElement("session.detail.detach"))
            XCTAssertNotNil(host.dockElement("composer-provider-model-picker"))
            XCTAssertNotNil(host.dockElement("composer.more-actions"))
        }
    }

    func testFrozenBindingChangeRejectsActionsAndRetiresBeforeResume() async {
        let (inputs, source, _, timeline) = makeInputs()
        timeline.apply(detail(1)); inputs.resume(); await settle(); inputs.freeze()
        updateBinding(session(task: "rebound-task"), in: source)
        XCTAssertNil(inputs.actionSession(generation: inputs.activity.generation))
        await settle()
        XCTAssertFalse(inputs.retired, "Hidden pages do not subscribe to binding changes")
        XCTAssertEqual(inputs.subscriptionCount, 0)
        inputs.resume()
        XCTAssertTrue(inputs.retired)
        XCTAssertNil(inputs.timelineSnapshot)
        XCTAssertFalse(inputs.activity.isActive)
    }
    func testNativeHostSkipsHiddenSourceChangesThenPresentsLatestOnResume() async {
        _ = NSApplication.shared
        let (inputs, _, client, timeline) = makeInputs()
        defer { inputs.retire() }
        timeline.apply(detail(1)); inputs.resume(); await settle()
        let counter = Counter()
        let host = NSHostingView(rootView: Probe(inputs: inputs, counter: counter))
        let window = NSWindow(contentRect: NSRect(x: 100, y: 100, width: 400, height: 120),
            styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false; window.contentView = host; window.orderBack(nil)
        defer { window.contentView = nil; window.close() }
        host.layoutSubtreeIfNeeded(); await settle()
        XCTAssertGreaterThan(counter.count, 0)
        inputs.freeze(); let before = counter.count
        timeline.apply(detail(2), timelineRevision: 2)
        client.sessionCommandController.setSendFailure("Latest failure", sessionID: inputs.scope.sessionID)
        await settle(); host.layoutSubtreeIfNeeded(); await settle()
        XCTAssertEqual(counter.count, before)
        inputs.resume(); await settle(); host.layoutSubtreeIfNeeded(); await settle()
        XCTAssertGreaterThan(counter.count, before)
        XCTAssertEqual(counter.lastItemCount, timeline.detail?.items.count)
        XCTAssertEqual(counter.lastFailure, "Latest failure")
    }
    func testMountedPureHeaderAndModelMenuIgnoreHiddenGlobalPublishers() async throws {
        _ = NSApplication.shared
        let (inputs, _, client, _) = makeInputs()
        inputs.resume(); await settle()
        guard SessionSwitchTrace.shared.begin(sessionID: inputs.scope.sessionID) != nil else {
            throw XCTSkip("Run with CORPTIE_SESSION_SWITCH_TRACE=1 for real body counters")
        }
        let host = NSHostingView(rootView: ChromeProbe(inputs: inputs, client: client))
        let window = NSWindow(contentRect: NSRect(x: 100, y: 100, width: 600, height: 180),
            styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false; window.contentView = host; window.orderBack(nil)
        defer { inputs.retire(); window.contentView = nil; window.close(); SessionSwitchTrace.shared.end(reason: "test-finished") }
        host.layoutSubtreeIfNeeded(); await settle()
        inputs.freeze(); await settle()
        let snapshot = try XCTUnwrap(SessionSwitchTrace.shared.snapshot)
        let header = snapshot.metrics[.headerBody]?.count ?? 0
        let menu = snapshot.metrics[.modelMenuBody]?.count ?? 0
        XCTAssertGreaterThan(header, 0); XCTAssertGreaterThan(menu, 0)
        client.modelCatalog.objectWillChange.send()
        client.sessionCommandController.objectWillChange.send()
        client.supplementaryDataController.objectWillChange.send()
        client.sessionSelectionController.select("unrelated-session")
        await settle(); host.layoutSubtreeIfNeeded(); await settle()
        XCTAssertEqual(SessionSwitchTrace.shared.snapshot?.metrics[.headerBody]?.count, header)
        XCTAssertEqual(SessionSwitchTrace.shared.snapshot?.metrics[.modelMenuBody]?.count, menu)
    }
    func testRetainedEditorIdentityAndDeferredQuickMessageRefresh() async {
        let (inputs, _, _, _) = makeInputs()
        let drafts = ComposerDraftRepository()
        inputs.resume(); await settle()
        let editor = inputs.editorController(for: drafts)
        inputs.freeze()
        for _ in 0..<200 { XCTAssertTrue(inputs.editorController(for: drafts) === editor) }
        let revision = inputs.quickMessageRevision
        inputs.didSendMessage(); inputs.didSendMessage()
        XCTAssertEqual(inputs.quickMessageRevision, revision)
        inputs.resume()
        XCTAssertEqual(inputs.quickMessageRevision, revision + 1)
        XCTAssertTrue(inputs.editorController(for: drafts) === editor)
        inputs.retire()
    }

    func testMountedComposerIgnoresHiddenGlobalPublishersAndRetainsNativeEditor() async throws {
        _ = NSApplication.shared
        let (inputs, _, client, _) = makeInputs()
        let drafts = ComposerDraftRepository()
        inputs.resume(); await settle()
        guard SessionSwitchTrace.shared.begin(sessionID: inputs.scope.sessionID) != nil else {
            throw XCTSkip("Run with CORPTIE_SESSION_SWITCH_TRACE=1 for real body counters")
        }
        let host = NSHostingView(rootView: SessionMessageComposerSurface(sessionId: inputs.scope.sessionID,
            draftRepository: drafts, modelCatalog: client.modelCatalog, backendClient: client,
            renderInputs: inputs))
        let window = NSWindow(contentRect: NSRect(x: 100, y: 100, width: 600, height: 120),
            styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false; window.contentView = host; window.orderBack(nil)
        defer { inputs.retire(); window.contentView = nil; window.close(); SessionSwitchTrace.shared.end(reason: "test-finished") }
        host.layoutSubtreeIfNeeded(); await settle()
        let editor = try XCTUnwrap(findEditor(host))
        inputs.freeze(); await settle()
        let before = try XCTUnwrap(SessionSwitchTrace.shared.snapshot?.metrics[.composerBody]?.count)
        XCTAssertGreaterThan(before, 0)
        client.modelCatalog.objectWillChange.send()
        client.sessionCommandController.objectWillChange.send()
        client.supplementaryDataController.objectWillChange.send()
        client.sessionSelectionController.select("unrelated-session")
        await settle(); host.layoutSubtreeIfNeeded(); await settle()
        XCTAssertEqual(SessionSwitchTrace.shared.snapshot?.metrics[.composerBody]?.count, before)
        // A frozen page retains its editor but suspends unmarked text input.
        XCTAssertTrue(editor.isDescendant(of: host))
        XCTAssertFalse(editor.isEditable)
        XCTAssertNil(findEditor(host))
        client.sessionSelectionController.select(inputs.scope.sessionID)
        inputs.resume(); await settle(); host.layoutSubtreeIfNeeded(); await settle()
        XCTAssertTrue(editor.isEditable)
        XCTAssertTrue(findEditor(host) === editor)
    }
    private func findEditor(_ view: NSView) -> NSTextView? {
        if let text = view as? NSTextView, text.isEditable { return text }
        return view.subviews.lazy.compactMap { self.findEditor($0) }.first
    }

    func testCreationAndResidentPageShareTheVisibleComposerFrame() async throws {
        _ = NSApplication.shared
        let id = UUID().uuidString
        let cache = SessionPresentationCache(), drafts = ComposerDraftRepository()
        let (inputs, _, client, timeline) = makeInputs(richToolbar: true, sessionID: id, projection: cache.state(for: id))
        client.markBackendConnectedFromSessionStream()
        timeline.apply(detail(1))
        let draft = UnifiedCreationDraft()
        draft.projectID = inputs.session.projectId
        draft.submission = .init(requestID: draft.requestID, text: "First message", images: [],
            projectID: draft.projectID, parentWorkerSessionID: nil, roleID: "role", providerID: "fixture",
            modelID: "model", permission: nil, serviceTier: "default", supportsServiceTier: false)
        draft.submissionStarted = true
        draft.busy = true
        let pending = MainTabHostingView(rootView: UnifiedConversationCreateView(draft: draft) { _, _ in
            XCTFail("Typing in the pending composer must not submit")
        }.ignoresSafeArea(.container, edges: .top))
        pending.sizingOptions = []
        let window = NSWindow(contentRect: .init(x: -10000, y: -10000, width: 860, height: 640),
            styleMask: [.titled, .resizable, .fullSizeContentView], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.contentView = pending
        window.orderBack(nil)
        defer {
            inputs.retire()
            window.contentView = nil
            window.close()
            SessionTimelineRepository.shared.remove(id)
        }

        // Measure the entire card used by the handoff, including the toolbar.
        // A gap outside the native viewport still clips the card's shadow.
        func frames(in host: NSView) throws -> [NSRect] {
            let card = try XCTUnwrap(host.dockViews(ComposerTransitionAnchor.Anchor.self).first)
            let viewport = try XCTUnwrap(host.dockViews(ConversationRegionContainer<AnyView, AnyView>.self).first)
            let field = try XCTUnwrap(findEditor(host)?.enclosingScrollView)
            let inset = MainWindowPageLayoutMetrics.outerPadding
            XCTAssertEqual(card.dockFrame.minY - host.dockFrame.minY, inset, accuracy: 0.5)
            XCTAssertEqual(card.dockFrame.minY - viewport.content.dockFrame.minY, inset, accuracy: 0.5)
            XCTAssertTrue(card.visibleRect.insetBy(dx: -0.5, dy: -0.5).contains(card.bounds))
            XCTAssertTrue(card.dockFrame.contains(field.dockFrame))
            return [card.dockFrame, field.dockFrame]
        }

        let sizes = [NSSize(width: 860, height: 640), NSSize(width: 360, height: 430)]
        let followup = String(repeating: "Next line\n", count: 12)
        var expected: [[NSRect]] = []
        for size in sizes {
            window.setContentSize(size)
            await settle(); pending.layoutSubtreeIfNeeded()
            expected.append(try frames(in: pending))
        }
        let editor = try XCTUnwrap(findEditor(pending))
        let region = try XCTUnwrap(pending.dockViews(ConversationRegionContainer<AnyView, AnyView>.self).first)
        let commits = region.rootCommitCount
        editor.insertText(followup, replacementRange: NSRange(location: 0, length: 0))
        await settle(); pending.layoutSubtreeIfNeeded()
        XCTAssertTrue(findEditor(pending) === editor)
        XCTAssertEqual(region.rootCommitCount, commits, "Editor growth must stay local to the input")
        XCTAssertEqual(draft.followupEditor.draft.text, followup)
        let expanded = try frames(in: pending)
        XCTAssertGreaterThan(expanded[0].height, expected[1][0].height)

        draft.preserveFollowup(for: inputs.session, in: drafts)
        inputs.resume()
        let ready = NSHostingView(rootView: ResidentSessionPageRoot(inputs: inputs, backend: client,
            cache: cache, drafts: drafts, viewport: SessionViewportController(repository: nil),
            detailPresentation: ConversationDetailPresentationRepository(), layout: PanelLayoutState()))
        ready.sizingOptions = []
        ready.safeAreaRegions = []
        window.contentView = ready
        await settle(); ready.layoutSubtreeIfNeeded(); await settle(); ready.layoutSubtreeIfNeeded()
        XCTAssertEqual(try frames(in: ready), expanded)
        let restored = try XCTUnwrap(findEditor(ready))
        XCTAssertEqual(restored.string, followup)
        restored.string = ""
        restored.didChangeText()
        for (size, frame) in zip(sizes, expected).reversed() {
            window.setContentSize(size)
            await settle(); ready.layoutSubtreeIfNeeded()
            XCTAssertEqual(try frames(in: ready), frame)
        }
    }

    func testWelcomeResizeAndFirstMessageKeepBottomEditorAndMarkedDraft() async throws {
        _ = NSApplication.shared
        let (inputs, _, client, timeline) = makeInputs()
        client.markBackendConnectedFromSessionStream()
        let empty = SessionTimelineSnapshot(id: "thread", title: "Welcome",
            source: nil, cwd: nil, createdAt: "", updatedAt: "", turnCount: 0, items: [])
        timeline.apply(empty)
        inputs.resume(); await settle()
        let drafts = ComposerDraftRepository()
        let host = NSHostingView(rootView: SessionConversationSurface(
            sessionId: inputs.scope.sessionID, presentationCache: SessionPresentationCache(),
            composerDraftRepository: drafts, backendClient: client,
            showsHeader: false, editorBottomInset: MainWindowPageLayoutMetrics.outerPadding, renderInputs: inputs))
        let window = NSWindow(contentRect: .init(x: 0, y: 0, width: 900, height: 700),
            styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false; window.contentView = host
        defer { inputs.retire(); window.contentView = nil; window.close() }
        await settle(); host.layoutSubtreeIfNeeded(); await settle()
        let editor = try XCTUnwrap(findEditor(host))
        window.makeFirstResponder(editor)
        editor.insertText("draft ", replacementRange: NSRange(location: 0, length: 0))
        editor.setMarkedText("输入", selectedRange: NSRange(location: 2, length: 0),
            replacementRange: NSRange(location: NSNotFound, length: 0))
        let text = editor.string
        let selection = editor.selectedRange()
        let chrome = try XCTUnwrap(host.dockViews(ComposerTransitionAnchor.Anchor.self).first)
        for size in [CGSize(width: 360, height: 500), CGSize(width: 1000, height: 800)] {
            window.setContentSize(size)
            host.layoutSubtreeIfNeeded(); await settle(); host.layoutSubtreeIfNeeded()
            XCTAssertGreaterThan(host.dockFrame.maxY - chrome.dockFrame.maxY, size.height / 2)
            XCTAssertEqual(chrome.dockFrame.minY - host.dockFrame.minY, 6, accuracy: 0.5)
            XCTAssertEqual(chrome.dockFrame.width, WorkbenchStyle.lane(viewportWidth: size.width).width, accuracy: 1)
            XCTAssertTrue(chrome.dockFrame.contains(try XCTUnwrap(editor.enclosingScrollView).dockFrame))
        }
        timeline.apply(detail(1))
        await settle(); host.layoutSubtreeIfNeeded(); await settle()
        let live = try transcript(in: host)
        XCTAssertTrue(live.chrome === chrome)
        XCTAssertEqual(live.chrome.dockFrame.minY - host.dockFrame.minY, 6, accuracy: 0.5)
        XCTAssertGreaterThanOrEqual(live.viewport.minY, live.chrome.dockFrame.maxY)
        XCTAssertTrue(findEditor(host) === editor)
        XCTAssertTrue(window.firstResponder === editor)
        XCTAssertEqual(editor.string, text)
        XCTAssertEqual(editor.selectedRange(), selection)
        XCTAssertTrue(editor.hasMarkedText())
    }

    func testRealSessionQuickDockGeometryAcrossChecklistNoticesAndEditorGrowth() async throws {
        _ = NSApplication.shared
        let (inputs, source, client, timeline) = makeInputs(richToolbar: true, sessionID: UUID().uuidString)
        client.markBackendConnectedFromSessionStream()
        timeline.apply(detail(15)); inputs.resume(); await settle()
        let suite = "welcome-dock-geometry-" + UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let cache = ClientQuickMessageCache(defaults: defaults)
        let scope = ClientQuickMessageCache.scope(host: client.baseURL.absoluteString,
            workerSessionID: inputs.session.workerSessionId, sessionID: inputs.scope.sessionID)
        cache.remember((0..<8).map { .init(id: "chip-\($0)",
            text: "A full quick message recommendation \($0)", scope: "task", count: 1) }, for: scope)
        let host = NSHostingView(rootView: SessionConversationSurface(sessionId: inputs.scope.sessionID,
            presentationCache: SessionPresentationCache(), composerDraftRepository: ComposerDraftRepository(),
            backendClient: client, showsHeader: false, editorBottomInset: MainWindowPageLayoutMetrics.outerPadding,
            renderInputs: inputs, quickMessageCache: cache).environment(\.accessibilityEnabled, true))
        // Start at the first measured width so initial row measurement and resizing are separate.
        let narrow = NSSize(width: 340, height: 700)
        let window = NSWindow(contentRect: .init(origin: .init(x: -10000, y: -10000), size: narrow),
            styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false; window.contentView = host; window.orderBack(nil)
        defer {
            inputs.retire(); window.orderOut(nil); window.contentView = nil; window.close()
            SessionTimelineRepository.shared.remove(inputs.scope.sessionID)
        }
        await settle(); host.layoutSubtreeIfNeeded(); await settle()
        let probe = try transcript(in: host)
        let editor = probe.editor
        var revision = 0
        let external = inputs.session.external
        XCTAssertNotNil(inputs.usage?.matching(provider: external?.provider, model: external?.currentModel)?.context)
        XCTAssertEqual(inputs.session.capabilities?.canSwitchModel, true)
        for width: CGFloat in [narrow.width, 1233] {
            window.setContentSize(.init(width: width, height: narrow.height))
            host.layoutSubtreeIfNeeded(); await settle()
            probe.assertBottom()
            for checklist in [false, true] {
                revision += 1
                let fields: [String: Any] = ["schemaVersion": 1, "planId": "checklist:geometry", "workerSessionId": inputs.session.workerSessionId ?? "task-a",
                    "revision": revision, "closed": !checklist, "lifecycle": "completed", "completedCount": 1,
                    "updatedAt": "2026-11-12", "steps": [["stepId": "one", "ordinal": 0, "text": "Completed", "status": "completed"]]]
                let plan = try JSONDecoder().decode(ConversationExecutionPlan.self, from: JSONSerialization.data(withJSONObject: fields))
                NotificationCenter.default.post(name: .executionChecklistChanged, object: inputs.session.workerSessionId, userInfo: ["checklist": plan])
                // Both insertion and removal animate the strip's accessibility frame.
                if revision > 1 { try await Task.sleep(for: .milliseconds(240)) }
                for notice in [nil, "   ", "Send failed", "Unavailable"] as [String?] {
                    let unavailable = notice == "Unavailable"
                    var session = inputs.session
                    session.readiness = unavailable ? .notReady : .ready
                    // The local recovery notice needs no preparation API or restart action.
                    session.notReadyReason = unavailable
                        ? .init(code: "PROVIDER_SESSION_UNAVAILABLE", message: "Unavailable", retryable: false) : nil
                    updateBinding(session, in: source)
                    client.sessionCommandController.setSendFailure(unavailable ? nil : notice, sessionID: inputs.scope.sessionID)
                    var shortHeight: CGFloat = 0
                    for longDraft in [false, true] {
                        let text = longDraft ? Array(repeating: "A longer draft line", count: 12).joined(separator: "\n") : "Draft"
                        editor.insertText(text, replacementRange: NSRange(location: 0, length: editor.string.utf16.count))
                        await settle(); host.layoutSubtreeIfNeeded(); await settle(); host.layoutSubtreeIfNeeded()
                        let ef = try XCTUnwrap(editor.enclosingScrollView).dockFrame
                        let chrome = probe.chrome.dockFrame
                        let strip = try probe.shortcutStrip()
                        let lane = WorkbenchStyle.lane(viewportWidth: width)
                        XCTAssertEqual(chrome.width, lane.width, accuracy: 1)
                        XCTAssertEqual(chrome.midX, host.dockFrame.midX, accuracy: 0.5)
                        XCTAssertEqual(chrome.minY - host.dockFrame.minY, 6, accuracy: 0.5)
                        XCTAssertEqual(chrome.maxY - ef.maxY, 10, accuracy: 0.5)
                        XCTAssertTrue(chrome.insetBy(dx: -0.5, dy: -0.5).contains(ef))
                        // SessionComposerToolbar folds labels into a single row at narrow widths.
                        XCTAssertEqual(chrome.height, ef.height + 60, accuracy: 0.5)
                        let noticeHeight = strip.minY - 4 - chrome.maxY
                        XCTAssertEqual(inputs.session.readiness, session.readiness)
                        XCTAssertEqual(inputs.sendFailure, unavailable ? nil : notice)
                        if unavailable { XCTAssertGreaterThan(noticeHeight, 6) }
                        else { XCTAssertEqual(noticeHeight, 0, accuracy: 0.5, "No empty notice row") }
                        XCTAssertEqual(probe.viewport.minY, strip.minY - 4, accuracy: 0.5)
                        XCTAssertEqual(probe.latestFrame.minY, strip.maxY + 4, accuracy: 1)
                        XCTAssertGreaterThan(probe.viewport.height, 0)
                        XCTAssertGreaterThan(ef.height, 0)
                        probe.assertBottom()
                        if longDraft { XCTAssertGreaterThan(ef.height, shortHeight) }
                        else { shortHeight = ef.height }
                        XCTAssertTrue(findEditor(host) === editor)
                        XCTAssertEqual(host.dockViews(NSTextView.self).filter(\.isEditable).count, 1)
                        XCTAssertEqual(editor.string, text)
                        print("REAL_DOCK width=\(width) checklist=\(checklist) notice=\(notice ?? "nil") long=\(longDraft) noticeHeight=\(noticeHeight) viewport=\(probe.viewport) strip=\(strip) chrome=\(chrome) editor=\(ef)")
                    }
                }
            }
        }
        window.setContentSize(narrow)
        host.layoutSubtreeIfNeeded(); await settle(); host.layoutSubtreeIfNeeded()
        probe.assertBottom()
        XCTAssertTrue(findEditor(host) === editor)

        // A new active batch may add a shortcut, but must not add a row to the editor.
        let initialViewportHeight = probe.viewport.height
        let json = """
        {"version":1,"batchId":"batch","parentSessionId":"\(inputs.scope.sessionID)","revision":1,
         "counts":{"running":1},"total":1,"updatedAt":"","hasMore":false,"focus":"","decision":"",
         "items":[{"assignmentId":"one","title":"Running child","state":"running","summary":"","reason":"","updatedAt":""}]}
        """
        var snapshot = detail(15)
        snapshot.items.append(CodexThreadItem(id: "progress", turnId: "progress", turnStatus: "completed",
            type: "coordinationProgress", title: "Progress", text: "", options: nil, status: "completed",
            createdAt: nil, coordinationProgress: try JSONDecoder().decode(ClientCoordinationProgress.self, from: Data(json.utf8))))
        timeline.apply(snapshot)
        await settle(); host.layoutSubtreeIfNeeded(); await settle(); host.layoutSubtreeIfNeeded()
        XCTAssertEqual(probe.viewport.height, initialViewportHeight, accuracy: 0.5)
        XCTAssertTrue(findEditor(host) === editor)
    }

    // Measure the transcript, overlay and editor in one (positive Y up) window space.
    @MainActor private struct TranscriptProbe {
        let root: NSView
        let table: NSTableView
        let scroll: TableView
        let editor: NSTextView
        let chrome: ComposerTransitionAnchor.Anchor

        init(_ root: NSView, editor: NSTextView) throws {
            self.root = root
            self.editor = editor
            chrome = try XCTUnwrap(root.dockViews(ComposerTransitionAnchor.Anchor.self).first)
            let timelines = root.dockViews(TableView.self).filter {
                $0.documentView is NSTableView && !$0.isHiddenOrHasHiddenAncestor
            }
            XCTAssertEqual(timelines.count, 1, "Expected a single mounted session timeline")
            let timeline = try XCTUnwrap(timelines.first)
            scroll = timeline
            table = try XCTUnwrap(timeline.documentView as? NSTableView)
            XCTAssertFalse(table.isFlipped, "Row zero is the bottom spacer of the native reverse table")
        }

        var viewport: NSRect { scroll.contentView.dockFrame }
        var bottom: CGFloat { scroll.contentView.bounds.minY }
        var latestFrame: NSRect { table.convert(table.rect(ofRow: 1), to: nil) }

        func move(to offset: CGFloat) {
            let clip = scroll.contentView
            clip.scroll(to: CGPoint(x: clip.bounds.minX, y: offset))
            scroll.reflectScrolledClipView(clip)
            root.layoutSubtreeIfNeeded()
        }

        func mountedRow(_ index: Int) throws -> NSView {
            let cell = try XCTUnwrap(table.view(atColumn: 0, row: index, makeIfNecessary: false),
                                     "Missing mounted message at row \(index)")
            XCTAssertEqual(cell.identifier?.rawValue, "chat.message")
            return cell
        }

        func rowID(_ index: Int) -> String? {
            scroll.optionalItem(at: index)?.stableId.base as? String
        }

        func shortcutStrip() throws -> NSRect {
            let strip = try XCTUnwrap(root.dockStrip())
            // The accessibility group bounds the pills, leaving the rest of the lane free.
            XCTAssertEqual(strip.minX, chrome.dockFrame.minX, accuracy: 1)
            XCTAssertLessThanOrEqual(strip.maxX, chrome.dockFrame.maxX + 1)
            XCTAssertGreaterThan(strip.width, 0)
            XCTAssertEqual(strip.height, 26, accuracy: 0.5)
            return strip
        }

        func assertBottom(file: StaticString = #filePath, line: UInt = #line) {
            XCTAssertTrue(scroll.isAtBottom, file: file, line: line)
            XCTAssertEqual(bottom, 0, accuracy: 0.5, file: file, line: line)
            XCTAssertGreaterThan(table.numberOfRows, 1, file: file, line: line)
            guard table.numberOfRows > 1 else { return }
            let latest = table.convert(table.rect(ofRow: 1), to: nil)
            XCTAssertGreaterThanOrEqual(latest.minY, viewport.minY - 0.5, file: file, line: line)
            XCTAssertLessThan(latest.minY, viewport.maxY, file: file, line: line)
            XCTAssertGreaterThanOrEqual(viewport.minY, chrome.dockFrame.maxY - 0.5, file: file, line: line)
        }

        func assertLatestGlyphBoundary() throws {
            assertBottom()
            let cell = try mountedRow(1)
            let texts = cell.dockViews(NSTextView.self).filter { !$0.string.isEmpty && !$0.isHiddenOrHasHiddenAncestor }
            XCTAssertFalse(texts.isEmpty, "The latest row must contain measured native text")
            for text in texts {
                let layout = try XCTUnwrap(text.layoutManager)
                let container = try XCTUnwrap(text.textContainer)
                layout.ensureLayout(for: container)
                let glyphs = layout.glyphRange(for: container)
                let glyph = try XCTUnwrap(glyphs.length > 0 ? NSMaxRange(glyphs) - 1 : nil)
                let used = layout.boundingRect(forGlyphRange: NSRange(location: glyph, length: 1), in: container)
                    .offsetBy(dx: text.textContainerOrigin.x, dy: text.textContainerOrigin.y)
                XCTAssertGreaterThan(used.height, 0)
                XCTAssertTrue(text.visibleRect.insetBy(dx: -1, dy: -1).contains(used))
                XCTAssertGreaterThanOrEqual(text.convert(used, to: nil).minY, viewport.minY - 0.5)
            }
        }
    }

    private func transcript(in root: NSView) throws -> TranscriptProbe {
        try TranscriptProbe(root, editor: XCTUnwrap(findEditor(root)))
    }

    func testMountedControlLabelsFollowLanguageChanges() async {
        struct ControlLabel: View {
            var body: some View { Text(verbatim: L10n("打开会话信箱")).fixedSize() }
        }
        _ = NSApplication.shared
        let language = AppLanguageController.shared
        let original = language.selection
        defer { language.selection = original }
        language.selection = .english
        let host = NSHostingView(rootView: ControlLabel())
        let window = NSWindow(contentRect: .init(x: -10000, y: -10000, width: 200, height: 34),
            styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        defer { window.contentView = nil; window.close() }
        await settle()
        let english = host.fittingSize.width
        XCTAssertEqual(L10n("打开会话信箱"), "Open session inbox")
        XCTAssertEqual(L10nFormat("展开全部引用（%lld）", 12), "Show all references (12)")
        language.selection = .simplifiedChinese
        await settle()
        XCTAssertEqual(L10n("Always on Top"), "窗口置顶")
        XCTAssertEqual(L10nFormat("展开全部引用（%lld）", 12), "展开全部引用（12）")
        XCTAssertGreaterThan(english, host.fittingSize.width)
        language.selection = .english
        await settle()
        XCTAssertEqual(english, host.fittingSize.width, accuracy: 0.5)
    }

    func testMountedShortcutsFollowAppLanguageInsteadOfTheHostLocale() async throws {
        _ = NSApplication.shared
        let language = AppLanguageController.shared
        let original = language.selection
        defer { language.selection = original }
        let id = UUID().uuidString
        let bar = ConversationToolStrip(sessionID: id, workerSessionID: nil, scheduledTaskCount: 2, connected: false,
            messageQueue: .init(sessionID: id),
            childProgress: nil, plan: nil, hasDeliveries: true, delivery: nil) { _ in EmptyView() }
        let host = NSHostingView(rootView: bar.environment(\.locale, Locale(identifier: "en")))
        // Keep both translations wider than the viewport so the document measures the actual labels.
        let window = NSWindow(contentRect: .init(x: -10000, y: -10000, width: 100, height: 34),
            styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false; window.contentView = host
        defer { window.contentView = nil; window.close() }
        func labelWidth(_ selection: AppLanguage) async throws -> CGFloat {
            language.selection = selection
            await settle()
            host.layoutSubtreeIfNeeded()
            let scroll = try XCTUnwrap(host.dockViews(NSScrollView.self).first)
            return try XCTUnwrap(scroll.documentView).frame.width
        }
        let english = try await labelWidth(.english)
        let chinese = try await labelWidth(.simplifiedChinese)
        XCTAssertGreaterThan(english, chinese)
        let restored = try await labelWidth(.english)
        XCTAssertEqual(restored, english, accuracy: 0.5)
        let system = try await labelWidth(.system)
        XCTAssertEqual(system, language.languageCode.hasPrefix("zh") ? chinese : english, accuracy: 0.5)
    }

    func testLatestRowClearsRealDockAcrossSmallViewportChanges() async throws {
        _ = NSApplication.shared
        let (inputs, _, client, timeline) = makeInputs(richToolbar: true, sessionID: UUID().uuidString)
        client.markBackendConnectedFromSessionStream()
        timeline.apply(detail(15)); inputs.resume(); await settle()
        let host = NSHostingView(rootView: SessionConversationSurface(sessionId: inputs.scope.sessionID,
            presentationCache: SessionPresentationCache(), composerDraftRepository: ComposerDraftRepository(),
            backendClient: client, showsHeader: false, editorBottomInset: MainWindowPageLayoutMetrics.outerPadding,
            renderInputs: inputs).environment(\.accessibilityEnabled, true).background(Color(nsColor: .magenta)))
        let window = NSWindow(contentRect: .init(x: -10000, y: -10000, width: 900, height: 700),
            styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false; window.contentView = host; window.orderBack(nil)
        defer {
            inputs.retire(); window.orderOut(nil); window.contentView = nil; window.close()
            SessionTimelineRepository.shared.remove(inputs.scope.sessionID)
        }
        await settle(); host.layoutSubtreeIfNeeded(); await settle()
        let probe = try transcript(in: host)
        func assertDockBoundary() throws {
            let strip = try probe.shortcutStrip()
            XCTAssertEqual(probe.viewport.minY, probe.chrome.dockFrame.maxY, accuracy: 0.5)
            XCTAssertEqual(strip.minY - probe.viewport.minY, 4, accuracy: 0.5)
            XCTAssertGreaterThanOrEqual(probe.latestFrame.minY - strip.maxY, 3.5)
            XCTAssertEqual(probe.chrome.dockFrame.minY - host.dockFrame.minY, 6, accuracy: 0.5)
            XCTAssertTrue(findEditor(host) === probe.editor)
            try probe.assertLatestGlyphBoundary()
        }
        try assertDockBoundary()
        for height: CGFloat in [699, 697, 694, 690, 685, 679, 672, 664, 700] {
            window.setContentSize(.init(width: 900, height: height))
            host.layoutSubtreeIfNeeded(); await settle(); host.layoutSubtreeIfNeeded(); await settle()
            try assertDockBoundary()
        }
        for length in [64, 128, 512] {
            timeline.apply(ChatPerformanceFixture.make(configuration: .init(turnCount: 15,
                rawItemCount: 45, longMessageCharacters: length)).detail)
            await settle(); host.layoutSubtreeIfNeeded(); await settle()
            try assertDockBoundary()
        }
        host.isHidden = true; inputs.freeze()
        window.setContentSize(.init(width: 540, height: 650))
        host.layoutSubtreeIfNeeded(); inputs.resume(); host.isHidden = false
        await settle(); host.layoutSubtreeIfNeeded(); await settle()
        try assertDockBoundary()

        let fields: [String: Any] = ["schemaVersion": 1, "planId": "checklist:bottom", "workerSessionId": inputs.session.workerSessionId ?? "task-a",
            "revision": 1, "closed": false, "lifecycle": "active", "completedCount": 0, "updatedAt": "2026-11-13",
            "steps": (0..<20).map { ["stepId": "step-\($0)", "ordinal": $0, "text": "Pending item \($0)", "status": "pending"] as [String: Any] }]
        let plan = try JSONDecoder().decode(ConversationExecutionPlan.self, from: JSONSerialization.data(withJSONObject: fields))
        NotificationCenter.default.post(name: .executionChecklistChanged, object: inputs.session.workerSessionId, userInfo: ["checklist": plan])
        try await Task.sleep(for: .milliseconds(240))
        await settle(); host.layoutSubtreeIfNeeded(); await settle()
        try assertDockBoundary()
        let closedHeight = probe.viewport.height
        func capture(_ state: String) throws {
            let strip = try probe.shortcutStrip()
            let lane = probe.chrome.dockFrame
            let band = NSRect(x: lane.minX, y: strip.minY, width: lane.width, height: strip.height)
            let region = host.convert(band.insetBy(dx: -20, dy: -68), from: nil).intersection(host.bounds)
            let bitmap = try XCTUnwrap(host.bitmapImageRepForCachingDisplay(in: region))
            host.cacheDisplay(in: region, to: bitmap)
            let code = AppLanguageController.shared.languageCode
            let file = FileManager.default.temporaryDirectory
                .appendingPathComponent("shortcuts-\(state)-\(code)-\(UUID().uuidString).png")
            try XCTUnwrap(bitmap.representation(using: .png, properties: [:])).write(to: file)
            print("Shortcut bar snapshot: \(file.path)")
        }
        let captures = ProcessInfo.processInfo.environment["CORPTIE_CAPTURE_SHORTCUT_BAR"] == "1"
        for open in [true, false] {
            // With no queue, the checklist is the leading shortcut. Dispatch
            // only into this offscreen test window, never through NSApp.
            let rect = try probe.shortcutStrip()
            let point = NSPoint(x: rect.minX + 20, y: rect.midY)
            for (number, type) in [NSEvent.EventType.leftMouseDown, .leftMouseUp].enumerated() {
                let event = try XCTUnwrap(NSEvent.mouseEvent(with: type, location: point, modifierFlags: [],
                    timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                    context: nil, eventNumber: number, clickCount: 1, pressure: type == .leftMouseDown ? 1 : 0))
                window.sendEvent(event)
            }
            for _ in 0..<8 {
                try await Task.sleep(for: .milliseconds(35))
                host.layoutSubtreeIfNeeded(); try assertDockBoundary()
            }
            XCTAssertEqual(probe.viewport.height, closedHeight, accuracy: 1)
            let clearance = probe.latestFrame.minY - probe.viewport.minY
            if open { XCTAssertGreaterThan(clearance, 34 + 26) }
            else { XCTAssertEqual(clearance, 34, accuracy: 1) }
            // Include the neighboring surfaces so a clipped shadow is visible at either seam.
            if captures {
                let language = AppLanguageController.shared
                let original = language.selection
                defer { language.selection = original }
                for selection in [AppLanguage.english, .simplifiedChinese] {
                    language.selection = selection
                    await settle(); host.layoutSubtreeIfNeeded()
                    try assertDockBoundary()
                    try capture(open ? "open" : "closed")
                }
            }
        }

        // Scroll a real row through the free part of the strip. Only the editor clips it.
        let strip = try probe.shortcutStrip()
        let row = try probe.mountedRow(1)
        let editorTop = probe.chrome.dockFrame.maxY
        let offset = probe.latestFrame.minY - editorTop + min(44, probe.latestFrame.height / 3)
        probe.move(to: offset)
        await settle()
        XCTAssertFalse(probe.scroll.isAtBottom)
        XCTAssertEqual(try probe.shortcutStrip(), strip)
        let visible = row.convert(row.visibleRect, to: nil)
        XCTAssertEqual(visible.minY, editorTop, accuracy: 1)
        XCTAssertGreaterThan(visible.maxY, strip.maxY)
        let lane = probe.chrome.dockFrame
        let freePoint = NSPoint(x: lane.maxX - 32, y: strip.midY)
        XCTAssertGreaterThan(freePoint.x, strip.maxX)
        let hit = try XCTUnwrap(host.hitTest(host.superview?.convert(freePoint, from: nil) ?? freePoint))
        XCTAssertTrue(hit === probe.scroll || hit.isDescendant(of: probe.scroll),
                      "The empty area beside the shortcuts must pass input to the transcript")
        // A contrasting host makes a transparent gutter outside the rounded editor visible.
        for x in [lane.minX - 12, lane.maxX + 12] {
            let patch = host.convert(NSRect(x: x, y: editorTop - 10, width: 4, height: 4), from: nil)
            let image = try XCTUnwrap(host.bitmapImageRepForCachingDisplay(in: patch))
            host.cacheDisplay(in: patch, to: image)
            let color = try XCTUnwrap(image.colorAt(x: 1, y: 1)?.usingColorSpace(.deviceRGB))
            XCTAssertEqual(color.alphaComponent, 1, accuracy: 0.01)
            XCTAssertEqual(color.redComponent, color.greenComponent, accuracy: 0.08)
        }
        if captures { try capture("scrolling") }
        probe.move(to: 0)
        await settle()
        try assertDockBoundary()
    }

    func testDetachedOfflineSessionKeepsQuickMessagesVisibleButDisablesSending() async throws {
        _ = NSApplication.shared
        let id = UUID().uuidString
        let (inputs, _, client, timeline) = makeInputs(sessionID: id, window: .detached)
        timeline.apply(detail(1))
        inputs.resume(); await settle()
        let host = NSHostingView(rootView: SessionConversationSurface(sessionId: id,
            presentationCache: SessionPresentationCache(), composerDraftRepository: ComposerDraftRepository(),
            backendClient: client, showsHeader: false,
            renderInputs: inputs).environment(\.accessibilityEnabled, true).environment(\.layoutDirection, .leftToRight))
        let window = NSWindow(contentRect: .init(x: -10000, y: -10000, width: 320, height: 480),
            styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false; window.contentView = host; window.orderBack(nil)
        defer {
            inputs.retire(); window.contentView = nil; window.close()
            SessionTimelineRepository.shared.remove(id)
        }
        await settle(); host.layoutSubtreeIfNeeded()
        XCTAssertFalse(inputs.online)
        let existingScrollViews = host.dockViews(NSScrollView.self)
        let quick = try XCTUnwrap(host.dockElement("quick-messages-shortcut"))
        XCTAssertTrue(quick.accessibilityPerformPress?() == true)
        await settle(); host.layoutSubtreeIfNeeded()
        // SwiftUI's scroll area can omit its children from the AppKit accessibility tree.
        // Hit-test the first command inside the panel without sending it.
        let panel = try XCTUnwrap(host.dockViews(NSScrollView.self).first { !existingScrollViews.contains($0) })
        let point = window.convertPoint(toScreen: panel.convert(NSPoint(x: 20, y: 15), to: nil))
        let command = try XCTUnwrap(host.accessibilityHitTest(point) as AnyObject?)
        XCTAssertTrue(command.accessibilityIdentifier?()?.hasPrefix("quick-message-") == true)
        XCTAssertEqual(command.isAccessibilityEnabled?(), false)
    }

    func testQueueStripVisibilityPreservesTheNativeEditorAndReadingLane() async throws {
        _ = NSApplication.shared
        let id = "queue-dock-" + UUID().uuidString
        let (inputs, _, client, timeline) = makeInputs(richToolbar: true, sessionID: id)
        client.markBackendConnectedFromSessionStream()
        let repository = SessionTimelineRepository.shared
        let queue = repository.state(for: id).messageQueue
        timeline.apply(SessionTimelineSnapshot(id: "thread", title: "Welcome", source: nil,
            cwd: nil, createdAt: "", updatedAt: "", turnCount: 0, items: []))
        inputs.resume(); await settle()
        let host = NSHostingView(rootView: SessionConversationSurface(sessionId: id,
            presentationCache: SessionPresentationCache(), composerDraftRepository: ComposerDraftRepository(),
            backendClient: client, showsHeader: false, editorBottomInset: MainWindowPageLayoutMetrics.outerPadding,
            renderInputs: inputs).environment(\.accessibilityEnabled, true))
        let window = NSWindow(contentRect: .init(x: -10000, y: -10000, width: 900, height: 700),
            styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false; window.contentView = host
        defer {
            inputs.retire(); window.contentView = nil; window.close()
            repository.remove(id)
        }
        await settle(); host.layoutSubtreeIfNeeded(); await settle()
        let editor = try XCTUnwrap(findEditor(host))
        let chrome = try XCTUnwrap(host.dockViews(ComposerTransitionAnchor.Anchor.self).first)
        editor.insertText("保留草稿", replacementRange: NSRange(location: 0, length: 0))
        await settle(); host.layoutSubtreeIfNeeded()
        let fixed = chrome.dockFrame
        var revision = 0
        // Quick messages stay in the same row before and after the first message.
        for welcome in [true, false] {
            if !welcome { timeline.apply(detail(15)); await settle(); host.layoutSubtreeIfNeeded(); await settle() }
            let probe: TranscriptProbe? = welcome ? nil : try transcript(in: host)
            let height = probe?.viewport.height
            for (count, paused, visible) in [(0, false, false), (2, false, true), (0, true, true), (0, false, false)] {
                revision += 1
                let data = try JSONSerialization.data(withJSONObject: [
                    "schemaVersion": 1, "revision": revision, "generation": revision, "count": count, "paused": paused
                ] as [String: Any])
                queue.accept(try JSONDecoder().decode(ClientMessageQueueSummary.self, from: data))
                await settle(); host.layoutSubtreeIfNeeded(); await settle()
                try await Task.sleep(for: .milliseconds(200))
                XCTAssertEqual(queue.summary?.isVisible, visible)
                XCTAssertNotNil(host.dockElement("quick-messages-shortcut"))
                XCTAssertEqual(host.dockElement("message-queue-shortcut") != nil, visible)
                let strip = try XCTUnwrap(host.dockStrip())
                XCTAssertEqual(strip.height, 26, accuracy: 0.5)
                XCTAssertEqual(strip.minX, fixed.minX, accuracy: 1)
                XCTAssertLessThanOrEqual(strip.maxX, fixed.maxX + 1)
                XCTAssertEqual(strip.minY - fixed.maxY, 4, accuracy: 0.5)
                if let probe, let height {
                    try probe.assertLatestGlyphBoundary()
                    XCTAssertEqual(probe.viewport.height, height, accuracy: 0.5)
                    XCTAssertEqual(probe.viewport.minY, fixed.maxY, accuracy: 0.5)
                    XCTAssertEqual(probe.latestFrame.minY, strip.maxY + 4, accuracy: 1)
                }
                XCTAssertEqual(chrome.dockFrame, fixed)
                XCTAssertEqual(chrome.dockFrame.minY - host.dockFrame.minY, 6, accuracy: 0.5)
                XCTAssertTrue(findEditor(host) === editor)
                XCTAssertEqual(editor.string, "保留草稿")
                print("QUEUE_DOCK welcome=\(welcome) count=\(count) paused=\(paused) strip=\(String(describing: strip)) chrome=\(chrome.dockFrame)")
            }
        }
    }

    private enum ReadingMode: String {
        case following, readingEarlier, insertingProcess
    }

    // These positions are distances down from the top of the viewport. The clip
    // origin itself uses AppKit's opposite convention (zero at the bottom).
    private struct ReadingSample {
        let sentenceY: CGFloat
        let cardTop: CGFloat
        let previousRowTop: CGFloat
        let rowHeight: CGFloat
        let clipY: CGFloat
        let renderedTail: Bool
        var insideCard: CGFloat { sentenceY - cardTop }
    }

    private func readingSample(_ probe: TranscriptProbe, sentence: String, tail: String) throws -> ReadingSample {
        let latest = try probe.mountedRow(1)
        let card = try XCTUnwrap(latest.dockViews(NSHostingView<MacSharedMessageTextCard>.self).first)
        let row = card.rootView.row
        XCTAssertEqual(row.id, "message:reading-reply")
        XCTAssertTrue(row.isStreamingReply)
        let text = try XCTUnwrap(card.dockViews(NativeTimelineTextView.self).first { $0.string.contains(sentence) })
        let manager = try XCTUnwrap(text.layoutManager)
        let container = try XCTUnwrap(text.textContainer)
        let characters = (text.string as NSString).range(of: sentence)
        let range = manager.glyphRange(forCharacterRange: characters, actualCharacterRange: nil)
        XCTAssertGreaterThan(range.length, 0)
        let ink = manager.boundingRect(forGlyphRange: range, in: container)
            .offsetBy(dx: text.textContainerOrigin.x, dy: text.textContainerOrigin.y)
        let frame = text.convert(ink, to: nil)
        let viewport = probe.viewport
        XCTAssertGreaterThan(frame.height, 0)
        XCTAssertTrue(text.visibleRect.insetBy(dx: -1, dy: -1).contains(ink))
        XCTAssertTrue(viewport.insetBy(dx: -1, dy: -1).contains(frame), "Lost the sentence being read")
        // MacSharedMessageTextCard lays out separator and identity above the
        // card. A newly inserted process can take ownership of the identity.
        let top = viewport.maxY - card.dockFrame.maxY + row.timeSeparatorHeight
            + row.replyIdentityHeight + MessageCardMetrics.rowInset
        let previous = try XCTUnwrap((2..<probe.table.numberOfRows).first {
            probe.rowID($0) == "message:context-4"
        })
        let context = probe.table.convert(probe.table.rect(ofRow: previous), to: nil)
        return ReadingSample(sentenceY: viewport.maxY - frame.maxY, cardTop: top,
            previousRowTop: viewport.maxY - context.maxY, rowHeight: card.dockFrame.height,
            clipY: probe.bottom, renderedTail: text.string.contains(tail))
    }

    private func scrollForReading(_ probe: TranscriptProbe, distance: CGFloat) async throws {
        XCTAssertGreaterThan(distance, 48)
        var costs: [Double] = []
        let clock = ProcessInfo.processInfo
        let start = probe.bottom
        for index in 1...24 {
            let target = start + distance * CGFloat(index) / 24
            let began = clock.systemUptime
            probe.move(to: target)
            costs.append((clock.systemUptime - began) * 1000)
            try await Task.sleep(for: .milliseconds(12))
        }
        await settle()
        costs.sort()
        let mounted = probe.table.dockViews(AppKitSharedMessageTextCell.self).count
        print("READING_SCROLL samples=\(costs.count) synchronousScrollAndLayoutMsP50=\(costs[11]) p95=\(costs[22]) max=\(costs[23]) rows=\(probe.table.numberOfRows) mounted=\(mounted) travelled=\(probe.bottom - start)")
        XCTAssertEqual(probe.bottom - start, distance, accuracy: 1)
        XCTAssertFalse(probe.scroll.isAtBottom)
    }

    // Opt in with local session IDs only. Read the same stored pages as the
    // desktop client, then mount them under an isolated, unsubscribed page ID.
    func testWheelFromLatestThroughRealHistory() async throws {
        let env = ProcessInfo.processInfo.environment
        guard let ids = env["CORPTIE_REAL_SCROLL_SESSIONS"], !ids.isEmpty else {
            throw XCTSkip("Set CORPTIE_REAL_SCROLL_SESSIONS to replay local sessions read-only.")
        }
        guard ChatTimelineFeatureFlags.current.fixtureMode == .standard,
              CorptieAppEnvironment.isDevelopment else {
            return XCTFail("Use the development test host with live subscriptions disabled.")
        }
        let transport = URLSession(configuration: .ephemeral)
        defer { transport.invalidateAndCancel() }
        for (index, id) in ids.split(separator: ",").enumerated() {
            let parts = id.split(separator: ":", maxSplits: 1)
            guard parts.count == 2, UUID(uuidString: String(parts[1])) != nil else {
                return XCTFail("Expected a local session ID")
            }
            let url = URL(string: "http://127.0.0.1:47321/sessions/")!.appending(component: String(id))
            let (data, response) = try await transport.data(from: url.appending(path: "stored-snapshot"))
            guard (response as? HTTPURLResponse)?.statusCode == 200 else {
                return XCTFail("Could not read stored history for sample \(index)")
            }
            var detail = try JSONDecoder().decode(UnifiedSessionSnapshotResponse.self, from: data).session
            var pages = 1
            while detail.hasMoreHistory == true, detail.items.count < ResidentTimelineWindow.itemBudget {
                let cursor = try XCTUnwrap(SessionHistoryPageMerger.oldestHistoryItem(in: detail.items)?.id)
                let earlier = url.appending(path: "history").appending(queryItems: [
                    .init(name: "before", value: cursor), .init(name: "limit", value: "200")
                ])
                let page = try await SessionTimelineReadAPI.requestEarlierHistoryPage(
                    at: earlier, urlSession: transport, errorMessage: { _ in nil })
                detail.items = try XCTUnwrap(SessionHistoryPageMerger.prepend(
                    pageItems: page.items, to: detail.items, requestedBeforeID: cursor))
                detail.hasMoreHistory = page.hasMoreHistory
                detail.historyItemsCount = page.historyItemsCount
                if page.hasMoreHistory == true, SessionHistoryPageMerger.oldestHistoryItem(in: detail.items)?.id == cursor {
                    return XCTFail("History did not advance")
                }
                pages += 1
            }
            let latest = try XCTUnwrap(detail.items.last { $0.type == "agentMessage" && $0.presentationRole == "final_answer" })
            print("REAL_HISTORY sample=\(index) pages=\(pages) items=\(detail.items.count) turns=\(detail.turnCount) latestChars=\(latest.text.count)")
            try await scrollFromLatest(in: detail, latestID: latest.id, sample: index)
        }
    }

    private func scrollFromLatest(in detail: SessionTimelineSnapshot, latestID: String, sample: Int) async throws {
        let id = "read-only-replay-" + UUID().uuidString
        let (inputs, _, client, timeline) = makeInputs(richToolbar: true, sessionID: id)
        client.markBackendConnectedFromSessionStream()
        timeline.apply(detail)
        inputs.resume()
        let host = NSHostingView(rootView: SessionConversationSurface(sessionId: id,
            presentationCache: SessionPresentationCache(), composerDraftRepository: ComposerDraftRepository(),
            backendClient: client, showsHeader: false, editorBottomInset: MainWindowPageLayoutMetrics.outerPadding,
            topChromeClearance: 32, renderInputs: inputs))
        let window = NSWindow(contentRect: .init(x: 100, y: 100, width: 720, height: 640),
                              styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        window.orderBack(nil)
        defer {
            inputs.retire()
            window.orderOut(nil)
            window.contentView = nil
            window.close()
            SessionTimelineRepository.shared.remove(id)
        }
        await settle()
        let probe = try transcript(in: host)
        let table = probe.table, scroll = probe.scroll, clip = scroll.contentView
        for _ in 0..<60 {
            await settle()
            window.layoutIfNeeded()
            if table.numberOfRows > 4, scroll.optionalItem(at: 1)?.canBeAnchor == true,
               !table.dockViews(AppKitSharedMessageTextCell.self).contains(where: { $0.isPreparingBody }) { break }
        }
        probe.assertBottom()
        // A child report can follow the final answer. Keep it in the timeline
        // and scroll through it from the real bottom, without seeking the reply.
        let reply = try XCTUnwrap(scroll.item(stableId: "message:" + latestID),
                                  "Missing latest answer in sample \(sample)")
        let replyRow = try XCTUnwrap(scroll.index(of: reply))
        let replyFrame = table.rect(ofRow: replyRow)
        let start = probe.bottom
        print("REAL_START sample=\(sample) offset=\(start) viewport=\(clip.bounds.height) replyRow=\(replyRow) replyHeight=\(replyFrame.height) rows=\(table.numberOfRows)")

        // Use only wheel input. Track the same rendered message across each
        // step as the native table can move the text without moving the clip.
        @MainActor final class Trace {
            var target: CGFloat?
            var peak: CGFloat = 0
        }
        let trace = Trace()
        clip.postsBoundsChangedNotifications = true
        let observer = NotificationCenter.default.addObserver(forName: NSView.boundsDidChangeNotification,
            object: clip, queue: .main) { _ in
            MainActor.assumeIsolated {
                if let target = trace.target { trace.peak = max(trace.peak, abs(clip.bounds.minY - target)) }
            }
        }
        defer { NotificationCenter.default.removeObserver(observer) }
        var step: CGFloat = 0, largestDrift: CGFloat = 0, largestStep: CGFloat = 0
        var visited = Set<Int>(), steps = 0, tracked = 0
        var sawReply = false
        for i in 0..<800 {
            let bounds = clip.bounds
            let answer = table.rect(ofRow: replyRow)
            if !sawReply, bounds.intersects(answer), reply.canBeAnchor { sawReply = true }
            if bounds.maxY + max(1, step) >= table.bounds.height { break }
            if bounds.minY > answer.maxY + 6 * bounds.height, visited.count >= 5 { break }
            let row = table.row(at: CGPoint(x: bounds.midX, y: bounds.midY))
            let anchor = row > 0 && scroll.optionalItem(at: row)?.canBeAnchor == true
            if anchor { visited.insert(row) }
            let top = anchor ? table.rect(ofRow: row).maxY - bounds.minY : 0
            let wheel = try XCTUnwrap(CGEvent(scrollWheelEvent2Source: nil, units: .line,
                wheelCount: 1, wheel1: 1, wheel2: 0, wheel3: 0))
            trace.target = nil
            scroll.scrollWheel(with: try XCTUnwrap(NSEvent(cgEvent: wheel)))
            let delta = probe.bottom - bounds.minY
            if i == 0 { step = delta }
            largestStep = max(largestStep, abs(delta - step))
            trace.target = bounds.minY + step
            steps += 1
            try await Task.sleep(for: .milliseconds(i.isMultiple(of: 12) ? 150 : 45))
            window.layoutIfNeeded()
            if anchor {
                let drift = abs(table.rect(ofRow: row).maxY - probe.bottom - top + step)
                if drift > max(1, largestDrift) {
                    print("REAL_DRIFT sample=\(sample) tick=\(i) row=\(row) input=\(delta) actual=\(probe.bottom - bounds.minY) drift=\(drift)")
                }
                largestDrift = max(largestDrift, drift)
                tracked += 1
            }
        }
        await settle()
        print("REAL_SCROLL sample=\(sample) steps=\(steps) tracked=\(tracked) rowsCrossed=\(visited.count) step=\(step) travelled=\(probe.bottom - start) stepError=\(largestStep) maxExtra=\(trace.peak) rowDrift=\(largestDrift)")
        XCTAssertGreaterThan(step, 0)
        XCTAssertGreaterThanOrEqual(visited.count, 4)
        XCTAssertTrue(sawReply, "Did not scroll through the rendered latest answer")
        XCTAssertGreaterThan(probe.bottom, table.rect(ofRow: replyRow).maxY)
        XCTAssertLessThanOrEqual(largestStep, 1)
        XCTAssertLessThanOrEqual(trace.peak, 1)
        XCTAssertLessThanOrEqual(largestDrift, 1)
        XCTAssertEqual(probe.bottom - start, CGFloat(steps) * step, accuracy: 1)
    }

    // Run the scoped native tests with CORPTIE_CHAT_PERFORMANCE_FIXTURE=standard
    // so observeSessionPage does not subscribe to a real Session.
    func testNativeReadingPositionFollowingTheTail() async throws {
        try await exerciseReading(.following)
    }

    func testNativeReadingPositionWhileScrolledUp() async throws {
        try await exerciseReading(.readingEarlier)
    }

    func testNativeReadingPositionWithProcessInsertion() async throws {
        try await exerciseReading(.insertingProcess)
    }

    private func exerciseReading(_ mode: ReadingMode) async throws {
        _ = NSApplication.shared
        let sentence = "这句话是固定的阅读位置。"
        let body = (1...16).map { number in
            let prefix = number == 7 ? sentence : "第\(number)句。"
            return prefix + "同一段正文持续显示，窗口宽度与输入区保持固定，便于比较换行时的阅读位置。"
        }.joined(separator: "  \n")
        let id = "reading-" + UUID().uuidString
        let (inputs, _, client, timeline) = makeInputs(richToolbar: true, sessionID: id)
        client.markBackendConnectedFromSessionStream()
        let history = (0..<5).map { index in
            CodexThreadItem(id: "context-\(index)", turnId: "older-\(index)", turnStatus: "completed",
                type: "agentMessage", title: "", text: "历史段落 \(index) " + String(repeating: "保持上方参照消息。", count: 20),
                options: nil, status: "completed", createdAt: nil)
        }
        func snapshot(_ text: String, process: Bool) -> SessionTimelineSnapshot {
            var items = history
            if process {
                items.append(CodexThreadItem(id: "reading-tool", turnId: "reading", turnStatus: "inProgress",
                    type: "commandExecution", title: "Fixture", text: "Local fixture step",
                    options: nil, status: "inProgress", createdAt: nil))
            }
            items.append(CodexThreadItem(id: "reading-reply", turnId: "reading", turnStatus: "inProgress",
                type: "agentMessage", title: "", text: text, options: nil, status: "inProgress", createdAt: nil,
                presentationRole: "final_answer"))
            return SessionTimelineSnapshot(id: "reading-thread", title: "Reading", source: nil, cwd: nil,
                createdAt: "", updatedAt: "", turnCount: 6, items: items)
        }
        timeline.apply(snapshot(body, process: false))
        inputs.resume(); await settle()
        let host = NSHostingView(rootView: SessionConversationSurface(sessionId: id,
            presentationCache: SessionPresentationCache(), composerDraftRepository: ComposerDraftRepository(),
            backendClient: client, showsHeader: false, editorBottomInset: MainWindowPageLayoutMetrics.outerPadding,
            renderInputs: inputs))
        let window = NSWindow(contentRect: .init(x: -10000, y: -10000, width: 900, height: 900),
            styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false; window.contentView = host; window.orderBack(nil)
        defer {
            inputs.retire(); window.orderOut(nil); window.contentView = nil; window.close()
            SessionTimelineRepository.shared.remove(id)
        }
        await settle(); host.layoutSubtreeIfNeeded(); await settle()
        let probe = try transcript(in: host)
        let editor = probe.editor
        let viewport = probe.viewport
        let chrome = probe.chrome.dockFrame
        let count = probe.table.numberOfRows
        XCTAssertEqual(probe.rowID(2), "message:context-4")
        probe.assertBottom()
        let initial = try readingSample(probe, sentence: sentence, tail: "第16句。")
        XCTAssertTrue(initial.renderedTail)
        print("READING_BASE mode=\(mode.rawValue) sentence=\(sentence) viewport=\(viewport) chrome=\(chrome) sample=\(initial)")
        if mode == .readingEarlier {
            try await scrollForReading(probe, distance: min(120, viewport.height - initial.sentenceY - 60))
        }

        var text = body
        var tail = "第16句。"
        let reference = try readingSample(probe, sentence: sentence, tail: tail)
        var previous = reference
        var highestPosition = reference.sentenceY
        var maximumRebound: CGFloat = 0
        let clock = ProcessInfo.processInfo
        let start = clock.systemUptime
        // Step zero holds the identical content still. The four subsequent
        // appends each include natural wrapping and an explicit line break.
        for step in 0...4 {
            let process = mode == .insertingProcess && step >= 2
            if step > 0 {
                tail = "已追加第\(step)段。"
                text += "  \n" + String(repeating: "继续追加正文并自然换行。", count: 6) + tail
                timeline.apply(snapshot(text, process: process))
                if mode == .readingEarlier {
                    // A stationary reader keeps the mounted text. Return to the same
                    // reading position from above to reveal the append without
                    // including any net user scroll in the geometry comparisons.
                    await settle()
                    host.layoutSubtreeIfNeeded()
                    let held = try readingSample(probe, sentence: sentence, tail: tail)
                    XCTAssertFalse(held.renderedTail)
                    XCTAssertEqual(held.sentenceY, reference.sentenceY, accuracy: 1)
                    XCTAssertEqual(held.rowHeight, previous.rowHeight, accuracy: 1)
                    XCTAssertEqual(probe.chrome.dockFrame, chrome)
                    probe.move(to: held.clipY + 8)
                    await settle()
                    let earlier = try readingSample(probe, sentence: sentence, tail: tail)
                    XCTAssertFalse(earlier.renderedTail)
                    XCTAssertEqual(earlier.sentenceY, held.sentenceY + 8, accuracy: 1)
                    probe.move(to: held.clipY)
                }
            }
            var renderedSamples = 0
            let required = step == 0 || step == 4 ? 24 : 6
            for frame in 0..<60 {
                try await Task.sleep(for: .milliseconds(12))
                host.layoutSubtreeIfNeeded()
                let current = try readingSample(probe, sentence: sentence, tail: tail)
                renderedSamples = current.renderedTail ? renderedSamples + 1 : 0
                let change = current.sentenceY - previous.sentenceY
                highestPosition = min(highestPosition, current.sentenceY)
                maximumRebound = max(maximumRebound, current.sentenceY - highestPosition)
                if frame == 0 || abs(change) > 0.1 || renderedSamples == required {
                    print("READING_POSITION mode=\(mode.rawValue) step=\(step) frame=\(frame) ms=\((clock.systemUptime - start) * 1000) sentence=\(current.sentenceY) cardTop=\(current.cardTop) relative=\(current.insideCard) previousRowTop=\(current.previousRowTop) clipY=\(current.clipY) height=\(current.rowHeight) rendered=\(current.renderedTail)")
                }
                XCTAssertEqual(current.insideCard, reference.insideCard, accuracy: 1, "Existing text reflowed within the card")
                if step == 0 || mode == .readingEarlier {
                    XCTAssertEqual(current.sentenceY, reference.sentenceY, accuracy: 1)
                    XCTAssertEqual(current.cardTop, reference.cardTop, accuracy: 1)
                    XCTAssertEqual(current.previousRowTop, reference.previousRowTop, accuracy: 1)
                } else {
                    XCTAssertLessThanOrEqual(current.sentenceY - highestPosition, 1, "Old text moved down after following the tail")
                }
                if mode == .readingEarlier { XCTAssertFalse(probe.scroll.isAtBottom) }
                else { probe.assertBottom() }
                previous = current
                if renderedSamples >= required { break }
            }
            XCTAssertEqual(renderedSamples, required, "The mounted text must catch up with step \(step)")
            XCTAssertEqual(probe.table.numberOfRows, count + (process ? 1 : 0))
            if process {
                XCTAssertEqual(probe.rowID(2), "process:reading")
                let inserted = try probe.mountedRow(2)
                XCTAssertTrue(inserted.dockFrame.intersects(viewport))
            }
            XCTAssertEqual(probe.viewport, viewport)
            XCTAssertTrue(findEditor(host) === editor)
            XCTAssertEqual(probe.chrome.dockFrame, chrome)
        }
        let growth = previous.rowHeight - reference.rowHeight
        XCTAssertGreaterThan(growth, 4 * 16, "Ensure the updates actually added wrapped lines")
        if mode == .readingEarlier {
            XCTAssertEqual(previous.clipY - reference.clipY, growth, accuracy: 1)
        } else {
            XCTAssertLessThan(previous.sentenceY, reference.sentenceY - 1)
            if mode == .following {
                XCTAssertEqual(reference.sentenceY - previous.sentenceY, growth, accuracy: 1)
                XCTAssertEqual(reference.previousRowTop - previous.previousRowTop, growth, accuracy: 1)
            }
        }
        print("READING_RESULT mode=\(mode.rawValue) maxRebound=\(maximumRebound) growth=\(growth) deltaY=\(previous.sentenceY - reference.sentenceY)")
    }

    func testShortHistoryGlyphsStayAboveActualCompletedChecklistAndInsideClip() async throws {
        _ = NSApplication.shared
        let (inputs, _, client, timeline) = makeInputs(richToolbar: true)
        client.markBackendConnectedFromSessionStream()
        let sentence = "好，新建页直接复用现有聊天输入框组件，包括附件、Agent / 模型选择、发送按钮和输入交互。"
        let message = try JSONDecoder().decode(CodexThreadItem.self, from: JSONSerialization.data(withJSONObject: [
            "id": "short-reply", "turnId": "short-turn", "turnStatus": "completed",
            "type": "agentMessage", "title": "", "text": sentence, "status": "completed"]))
        let detail = SessionTimelineSnapshot(id: "short-thread", title: "Short history",
            source: nil, cwd: nil, createdAt: "", updatedAt: "", turnCount: 1, items: [message])
        timeline.apply(detail); inputs.resume(); await settle()
        let suite = "short-history-dock-" + UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let cache = ClientQuickMessageCache(defaults: defaults)
        let scope = ClientQuickMessageCache.scope(host: client.baseURL.absoluteString,
            workerSessionID: inputs.session.workerSessionId, sessionID: inputs.scope.sessionID)
        cache.remember((0..<8).map { .init(id: "short-chip-\($0)",
            text: "A quick message with overflow \($0)", scope: "task", count: 1) }, for: scope)
        let host = NSHostingView(rootView: SessionConversationSurface(sessionId: inputs.scope.sessionID,
            presentationCache: SessionPresentationCache(), composerDraftRepository: ComposerDraftRepository(),
            backendClient: client, showsHeader: false, renderInputs: inputs, quickMessageCache: cache)
            .environment(\.accessibilityEnabled, true))
        let window = NSWindow(contentRect: .init(x: 0, y: 0, width: 1000, height: 760),
            styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false; window.contentView = host
        defer { inputs.retire(); window.contentView = nil; window.close() }
        host.layoutSubtreeIfNeeded(); await settle()
        let fields: [String: Any] = ["schemaVersion": 1, "planId": "checklist:short-completed",
            "workerSessionId": inputs.session.workerSessionId ?? "task-a", "revision": 1, "closed": false,
            "lifecycle": "completed", "completedCount": 3, "updatedAt": "2026-11-13",
            "steps": (0..<3).map { ["stepId": "done-\($0)", "ordinal": $0,
                "text": "Completed item \($0)", "status": "completed"] as [String: Any] }]
        let plan = try JSONDecoder().decode(ConversationExecutionPlan.self, from: JSONSerialization.data(withJSONObject: fields))
        NotificationCenter.default.post(name: .executionChecklistChanged, object: inputs.session.workerSessionId,
            userInfo: ["checklist": plan])
        await settle(); host.layoutSubtreeIfNeeded(); await settle()
        let probe = try transcript(in: host)
        let table = probe.table, scroll = probe.scroll, editor = probe.editor
        // Underfilled, wrapping, and scrollable cases use the same real page and editor.
        for size in [CGSize(width: 1000, height: 760), CGSize(width: 420, height: 760),
                     CGSize(width: 420, height: 320), CGSize(width: 1000, height: 760)] {
            window.setContentSize(size)
            host.layoutSubtreeIfNeeded(); await settle(); host.layoutSubtreeIfNeeded(); await settle()
            let document = try XCTUnwrap(scroll.documentView)
            XCTAssertGreaterThanOrEqual(document.frame.height + 0.5, scroll.contentView.bounds.height)
            let opaqueTop = try probe.shortcutStrip().maxY
            XCTAssertEqual(probe.viewport.minY, probe.chrome.dockFrame.maxY, accuracy: 0.5)
            XCTAssertEqual(probe.latestFrame.minY, opaqueTop + 4, accuracy: 1)
            let text = try XCTUnwrap(table.dockViews(NSTextView.self)
                .first { $0.string.contains("新建页直接复用") })
            let manager = try XCTUnwrap(text.layoutManager), container = try XCTUnwrap(text.textContainer)
            manager.ensureLayout(for: container)
            let used = manager.usedRect(for: container).offsetBy(dx: text.textContainerOrigin.x, dy: text.textContainerOrigin.y)
            let glyphFrame = text.convert(used, to: nil)
            // This is an independent native card frame, not clearance subtraction.
            XCTAssertGreaterThanOrEqual(glyphFrame.minY - opaqueTop, 4,
                "The final complete glyph line must have visible space above the actual opaque card")
            let visible = text.visibleRect.insetBy(dx: -0.5, dy: -0.5)
            XCTAssertTrue(visible.contains(used), "All glyphs must survive native ancestor clipping")
            let clipFrame = scroll.contentView.convert(scroll.contentView.bounds, to: nil)
            let bodyVisible = scroll.convert(scroll.visibleRect, to: nil)
            XCTAssertTrue(clipFrame.insetBy(dx: -0.5, dy: -0.5).contains(glyphFrame))
            XCTAssertTrue(bodyVisible.insetBy(dx: -0.5, dy: -0.5).contains(glyphFrame))
            let glyphs = manager.glyphRange(for: container)
            if glyphs.length > 0 {
                let lastGlyph = NSMaxRange(glyphs) - 1
                let line = manager.lineFragmentRect(forGlyphAt: lastGlyph, effectiveRange: nil)
                let baseline = text.convert(.init(x: text.textContainerOrigin.x,
                    y: text.textContainerOrigin.y + line.minY + manager.location(forGlyphAt: lastGlyph).y), to: nil).y
                print("SHORT_DOCK size=\(size) doc=\(document.frame) clipBounds=\(scroll.contentView.bounds) documentVisible=\(scroll.documentVisibleRect) table=\(table.frame) clip=\(clipFrame) text=\(text.convert(text.bounds, to: nil)) used=\(glyphFrame) lastGlyphBaseline=\(baseline) dockTop=\(opaqueTop)")
            }
            XCTAssertTrue(findEditor(host) === editor)
        }
    }

    func testProcessCollapsePaintedGlyphsStayAboveRealChecklistAndQuickMessages() async throws {
        _ = NSApplication.shared
        let (inputs, _, client, timeline) = makeInputs(richToolbar: true)
        client.markBackendConnectedFromSessionStream()
        func item(_ id: String, turn: String, type: String, text: String, status: String) -> CodexThreadItem {
            .init(id: id, turnId: turn, turnStatus: status, type: type, title: "",
                text: text, options: nil, status: status, createdAt: nil)
        }
        let history = (0..<10).map { item("history-\($0)", turn: "old-\($0)", type: "agentMessage",
            text: "Earlier message \($0)\nSecond line", status: "completed") }
        let tools = (0..<12).map { item("tool-\($0)", turn: "collapse-turn", type: "commandExecution",
            text: "Command \($0)\nExecution detail", status: "inProgress") }
        let reply = item("collapse-reply", turn: "collapse-turn", type: "agentMessage",
            text: "我先查看实际消息和执行记录，确认连续输入的处理阶段。\n完整正文必须位于清单上方。", status: "inProgress")
        timeline.apply(SessionTimelineSnapshot(id: "collapse-thread", title: "Collapse",
            source: nil, cwd: nil, createdAt: "", updatedAt: "", turnCount: 11, items: history + tools + [reply]))
        inputs.resume(); await settle()
        let suite = "process-collapse-dock-" + UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let cache = ClientQuickMessageCache(defaults: defaults)
        let scope = ClientQuickMessageCache.scope(host: client.baseURL.absoluteString,
            workerSessionID: inputs.session.workerSessionId, sessionID: inputs.scope.sessionID)
        cache.remember((0..<8).map { .init(id: "collapse-chip-\($0)", text: "Quick message \($0)",
            scope: "task", count: 1) }, for: scope)
        let host = NSHostingView(rootView: SessionConversationSurface(sessionId: inputs.scope.sessionID,
            presentationCache: SessionPresentationCache(), composerDraftRepository: ComposerDraftRepository(),
            backendClient: client, showsHeader: false, renderInputs: inputs, quickMessageCache: cache)
            .environment(\.accessibilityEnabled, true))
        let window = NSWindow(contentRect: .init(x: -10000, y: -10000, width: 900, height: 700),
            styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false; window.contentView = host; window.orderBack(nil)
        defer { inputs.retire(); window.orderOut(nil); window.contentView = nil; window.close() }
        await settle(); host.layoutSubtreeIfNeeded(); await settle()
        let fields: [String: Any] = ["schemaVersion": 1, "planId": "checklist:collapse",
            "workerSessionId": inputs.session.workerSessionId ?? "task-a", "revision": 1, "closed": false,
            "lifecycle": "active", "completedCount": 0, "updatedAt": "2026-11-13",
            "steps": [["stepId": "pending", "ordinal": 0, "text": "Check process collapse", "status": "pending"]]]
        let plan = try JSONDecoder().decode(ConversationExecutionPlan.self,
            from: JSONSerialization.data(withJSONObject: fields))
        NotificationCenter.default.post(name: .executionChecklistChanged, object: inputs.session.workerSessionId,
            userInfo: ["checklist": plan])
        await settle(); host.layoutSubtreeIfNeeded(); await settle()
        let probe = try transcript(in: host)
        let table = probe.table, editor = probe.editor
        let originalCount = table.numberOfRows
        func toggleProcess() throws {
            let index = try XCTUnwrap((1..<table.numberOfRows).first { probe.rowID($0) == "process:collapse-turn" })
            let wrapper = try XCTUnwrap(table.view(atColumn: 0, row: index, makeIfNecessary: true))
            let process = try XCTUnwrap(wrapper.dockViews(AppKitSharedMessageTextCell.self).first)
            process.toggleRepresentedProcess()
        }
        try toggleProcess()
        await settle(); host.layoutSubtreeIfNeeded(); await settle()
        XCTAssertGreaterThan(table.numberOfRows, originalCount, "Expanding the process exposes its grouped phases")
        probe.move(to: 0); try await Task.sleep(for: .milliseconds(350))
        probe.assertBottom()
        try toggleProcess()
        for _ in 0..<24 {
            try await Task.sleep(for: .milliseconds(12))
            let opaqueTop = try probe.shortcutStrip().maxY
            let cell = try probe.mountedRow(1)
            let text = try XCTUnwrap(cell.dockViews(NSTextView.self)
                .first { $0.string.contains("完整正文必须") })
            let manager = try XCTUnwrap(text.layoutManager), container = try XCTUnwrap(text.textContainer)
            manager.ensureLayout(for: container)
            let used = manager.usedRect(for: container).offsetBy(dx: text.textContainerOrigin.x, dy: text.textContainerOrigin.y)
            let row = try XCTUnwrap(table.rowView(atRow: 1, makeIfNecessary: false))
            let paintedRow = try XCTUnwrap(row.layer?.presentation())
            let paintedHost = try XCTUnwrap(host.layer?.presentation())
            let paintedGlyphs = host.convert(paintedRow.convert(text.convert(used, to: row), to: paintedHost), to: nil)
            XCTAssertGreaterThanOrEqual(paintedGlyphs.minY, opaqueTop + 3.5,
                "Painted glyphs, not only final layout rects, stay above the real dock")
            XCTAssertTrue(text.visibleRect.insetBy(dx: -0.5, dy: -0.5).contains(used))
            XCTAssertFalse((row.layer?.animationKeys() ?? []).contains("position"))
            XCTAssertTrue(findEditor(host) === editor)
        }
        XCTAssertEqual(table.numberOfRows, originalCount)
        probe.assertBottom()
    }

    private final class TrackingResizeWindow: NSWindow {
        var trackingResize = false
        override var inLiveResize: Bool { trackingResize || super.inLiveResize }
    }

    func testLatestProcessKeepsMatchingChecklistGapThroughoutNativeResize() async throws {
        _ = NSApplication.shared
        let (inputs, _, client, timeline) = makeInputs(richToolbar: true)
        client.markBackendConnectedFromSessionStream()
        let history = (0..<15).map {
            CodexThreadItem(id: "gap-history-\($0)", turnId: "old-\($0)", turnStatus: "completed",
                type: "agentMessage", title: "", text: "Earlier message \($0)\nSecond line",
                options: nil, status: "completed", createdAt: nil)
        }
        let submitted = CodexThreadItem(id: "gap-input", turnId: "gap-turn", turnStatus: "inProgress",
            type: "userMessage", title: "", text: "开始开发", options: nil, status: "processing", createdAt: nil)
        timeline.apply(SessionTimelineSnapshot(id: "gap-thread", title: "Gap",
            source: nil, cwd: nil, createdAt: "", updatedAt: "", turnCount: 16, items: history + [submitted]))
        inputs.resume(); await settle()
        let suite = "process-gap-" + UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let cache = ClientQuickMessageCache(defaults: defaults)
        let scope = ClientQuickMessageCache.scope(host: client.baseURL.absoluteString,
            workerSessionID: inputs.session.workerSessionId, sessionID: inputs.scope.sessionID)
        cache.remember((0..<3).map { .init(id: "gap-chip-\($0)", text: "开始开发 \($0)", scope: "task", count: 1) }, for: scope)
        let host = NSHostingView(rootView: SessionConversationSurface(sessionId: inputs.scope.sessionID,
            presentationCache: SessionPresentationCache(), composerDraftRepository: ComposerDraftRepository(),
            backendClient: client, showsHeader: false, renderInputs: inputs, quickMessageCache: cache)
            .environment(\.accessibilityEnabled, true))
        let window = TrackingResizeWindow(contentRect: .init(x: -10000, y: -10000, width: 900, height: 700),
            styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false; window.contentView = host; window.orderBack(nil)
        defer { inputs.retire(); window.orderOut(nil); window.contentView = nil; window.close() }
        await settle(); host.layoutSubtreeIfNeeded(); await settle()
        let fields: [String: Any] = ["schemaVersion": 1, "planId": "checklist:gap",
            "workerSessionId": inputs.session.workerSessionId ?? "task-a", "revision": 1, "closed": false,
            "lifecycle": "active", "completedCount": 0, "updatedAt": "2026-11-13",
            "steps": [["stepId": "pending", "ordinal": 0, "text": "集中验证并重建 Development", "status": "pending"]]]
        let plan = try JSONDecoder().decode(ConversationExecutionPlan.self, from: JSONSerialization.data(withJSONObject: fields))
        NotificationCenter.default.post(name: .executionChecklistChanged, object: inputs.session.workerSessionId,
            userInfo: ["checklist": plan])
        await settle(); host.layoutSubtreeIfNeeded(); await settle()
        let probe = try transcript(in: host)
        let table = probe.table, editor = probe.editor
        probe.move(to: 0); await settle()
        let last = 1
        let wrapper = try probe.mountedRow(last)
        let cell = try XCTUnwrap(wrapper.dockViews(AppKitSharedMessageTextCell.self).first)
        XCTAssertEqual(table.numberOfRows - 1, history.count + 2, "Exclude only the native bottom spacer")
        XCTAssertTrue(probe.rowID(last)?.hasPrefix("process:") == true, "Expected the zero-step process row")
        func assertGap(presentation: Bool = false) throws {
            let dockTop = try probe.shortcutStrip().maxY
            let processFrame = table.convert(table.rect(ofRow: last), to: nil)
            // A shared process card has exactly one exterior row inset below its painted surface.
            var processBottom = processFrame.minY + MessageCardMetrics.rowInset
            if presentation {
                let rowView = try XCTUnwrap(table.rowView(atRow: last, makeIfNecessary: false))
                let layer = try XCTUnwrap(rowView.layer), painted = try XCTUnwrap(layer.presentation())
                let paintedHost = try XCTUnwrap(host.layer?.presentation())
                let rect = host.convert(painted.convert(painted.bounds, to: paintedHost), to: nil)
                processBottom = rect.minY + MessageCardMetrics.rowInset
                XCTAssertFalse((layer.animationKeys() ?? []).contains("position"))
            }
            XCTAssertGreaterThanOrEqual(processBottom - dockTop, 3.5,
                "The process must clear the actual checklist frame before another queue turn")
            probe.assertBottom()
        }
        try assertGap()
        window.trackingResize = true
        let configurations = cell.contentConfigurationCount
        for size in [CGSize(width: 900, height: 680), .init(width: 740, height: 650),
                     .init(width: 560, height: 620), .init(width: 340, height: 580),
                     .init(width: 341, height: 579), .init(width: 560, height: 620),
                     .init(width: 900, height: 700), .init(width: 1233, height: 720)] {
            window.setContentSize(size); host.layoutSubtreeIfNeeded()
            try assertGap()
            for _ in 0..<3 {
                try await Task.sleep(for: .milliseconds(12))
                try assertGap(presentation: true)
            }
            XCTAssertTrue(try probe.mountedRow(last) === wrapper)
            XCTAssertTrue(cell.isDescendant(of: wrapper))
            XCTAssertTrue(host.dockViews(ComposerTransitionAnchor.Anchor.self).first === probe.chrome)
            XCTAssertEqual(cell.contentConfigurationCount, configurations)
            XCTAssertTrue(findEditor(host) === editor)
        }
        window.trackingResize = false
        NotificationCenter.default.post(name: NSWindow.didEndLiveResizeNotification, object: window)
        host.layoutSubtreeIfNeeded(); await settle()
        try assertGap(presentation: true)
    }

    func testProjectColumnAnimationRetainsRealTranscriptAndMarkedComposer() async throws {
        _ = NSApplication.shared
        let (inputs, _, client, timeline) = makeInputs(richToolbar: true)
        client.markBackendConnectedFromSessionStream()
        timeline.apply(detail(200)); inputs.resume(); await settle()
        let suite = "project-column-animation-" + UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let page = SessionConversationSurface(sessionId: inputs.scope.sessionID,
            presentationCache: SessionPresentationCache(), composerDraftRepository: ComposerDraftRepository(),
            backendClient: client, showsHeader: false, renderInputs: inputs)
        let split = ConsoleSplitController(mode: .projectOutline, sidebar: Text("Project"), detail: page, defaults: defaults)
        split.reduceMotionOverride = false
        let window = NSWindow(contentRect: .init(x: -10000, y: -10000, width: 1400, height: 800),
            styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false; window.contentViewController = split; window.orderBack(nil)
        // Setting a root controller lets AppKit adopt its initial ideal size.
        // Supply the containing window's real size after attaching the split.
        window.setContentSize(.init(width: 1400, height: 800))
        defer { inputs.retire(); window.orderOut(nil); window.contentViewController = nil; window.close() }
        await settle(); split.view.layoutSubtreeIfNeeded(); await settle()
        let probe = try transcript(in: split.view)
        let table = probe.table, scroll = probe.scroll, editor = probe.editor
        window.makeFirstResponder(editor)
        editor.setMarkedText("正在输入", selectedRange: .init(location: 4, length: 0),
            replacementRange: .init(location: NSNotFound, length: 0))
        probe.move(to: 0); await settle()
        let text = editor.string, selection = editor.selectedRange(), marked = editor.markedRange()
        print("WORK_COLUMN_BEFORE window=\(window.frame) split=\(split.view.frame) scroll=\(scroll.frame) clip=\(scroll.contentView.bounds) document=\(table.frame) follows=\(scroll.isAtBottom)")
        XCTAssertGreaterThan(scroll.bounds.height, 200)
        probe.assertBottom()
        let splitRoots = split.detailRootCommitCount
        let expandedTranscriptWidth = scroll.bounds.width
        let latest = try probe.mountedRow(1)
        let renderer = try XCTUnwrap(latest.dockViews(AppKitSharedMessageTextCell.self).first)
        let configurations = renderer.contentConfigurationCount, reflows = renderer.widthLayoutUpdateCount
        var samples = 0
        for collapsed in [true, false, true, false] {
            let start = ProcessInfo.processInfo.systemUptime
            split.setProjectColumnCollapsed(collapsed)
            for _ in 0..<25 {
                try await Task.sleep(for: .milliseconds(12))
                samples += 1
                XCTAssertTrue(findEditor(split.view) === editor)
                XCTAssertTrue(window.firstResponder === editor)
                XCTAssertEqual(editor.string, text)
                XCTAssertEqual(editor.selectedRange(), selection)
                XCTAssertEqual(editor.markedRange(), marked)
                XCTAssertTrue(split.view.dockViews(ComposerTransitionAnchor.Anchor.self).first === probe.chrome)
                XCTAssertEqual(split.detailRootCommitCount, splitRoots)
                XCTAssertTrue(try probe.mountedRow(1) === latest)
                XCTAssertTrue(renderer.isDescendant(of: latest))
                XCTAssertEqual(renderer.contentConfigurationCount, configurations)
                probe.assertBottom()
            }
            XCTAssertEqual(split.splitViewItems[0].isCollapsed, collapsed)
            if collapsed {
                XCTAssertGreaterThan(scroll.bounds.width, expandedTranscriptWidth)
            } else {
                XCTAssertEqual(scroll.bounds.width, expandedTranscriptWidth, accuracy: 1)
            }
            let elapsed = ProcessInfo.processInfo.systemUptime - start
            XCTAssertNil(split.projectColumnAnimationTarget,
                         "After \(elapsed)s: split \(split.splitView.frame), transcript \(scroll.frame), document \(table.frame)")
        }
        let stable = renderer.widthLayoutUpdateCount, stableHeight = table.frame.height
        XCTAssertEqual(stable, reflows, "Moving a centered reading lane must not rewrap the message")
        for _ in 0..<16 { split.view.layoutSubtreeIfNeeded() }
        XCTAssertEqual(renderer.widthLayoutUpdateCount, stable)
        XCTAssertEqual(table.frame.height, stableHeight)
        print("WORK_COLUMN_ANIMATION samples=\(samples) rootChanges=\(split.detailRootCommitCount - splitRoots) reflows=\(stable - reflows) configurations=\(renderer.contentConfigurationCount - configurations)")
    }

    func testRealToolbarWidthChangesKeepMarkedTextDuringNativeLiveResize() async throws {
        _ = NSApplication.shared
        let (inputs, _, client, timeline) = makeInputs(richToolbar: true)
        client.markBackendConnectedFromSessionStream(); timeline.apply(detail(1))
        inputs.resume(); await settle()
        let host = NSHostingView(rootView: SessionConversationSurface(sessionId: inputs.scope.sessionID,
            presentationCache: SessionPresentationCache(), composerDraftRepository: ComposerDraftRepository(),
            backendClient: client, showsHeader: false, renderInputs: inputs))
        let window = TrackingResizeWindow(contentRect: .init(x: 0, y: 0, width: 1233, height: 700),
            styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false; window.contentView = host
        defer { inputs.retire(); window.contentView = nil; window.close() }
        await settle(); host.layoutSubtreeIfNeeded(); await settle()
        let editor = try XCTUnwrap(findEditor(host))
        window.makeFirstResponder(editor)
        editor.setMarkedText("输入", selectedRange: NSRange(location: 2, length: 0),
            replacementRange: NSRange(location: NSNotFound, length: 0))
        let text = editor.string, selection = editor.selectedRange(), marked = editor.markedRange()
        let probe = try transcript(in: host)
        window.trackingResize = true
        for width: CGFloat in [1000, 740, 560, 340, 560, 740, 1000, 1233] {
            window.setContentSize(.init(width: width, height: 700))
            host.layoutSubtreeIfNeeded(); await settle(); host.layoutSubtreeIfNeeded()
            XCTAssertTrue(host.dockViews(ComposerTransitionAnchor.Anchor.self).first === probe.chrome)
            XCTAssertEqual(probe.chrome.dockFrame.width, WorkbenchStyle.lane(viewportWidth: width).width, accuracy: 1)
            XCTAssertEqual(probe.chrome.dockFrame.midX, host.dockFrame.midX, accuracy: 0.5)
            XCTAssertTrue(findEditor(host) === editor)
            XCTAssertTrue(window.firstResponder === editor)
            XCTAssertEqual(editor.string, text); XCTAssertEqual(editor.selectedRange(), selection)
            XCTAssertEqual(editor.markedRange(), marked)
            XCTAssertTrue(probe.scroll.documentView === probe.table)
            XCTAssertTrue(probe.scroll.isDescendant(of: host))
        }
        window.trackingResize = false
        NotificationCenter.default.post(name: NSWindow.didEndLiveResizeNotification, object: window)
        host.layoutSubtreeIfNeeded(); await settle()
        XCTAssertTrue(findEditor(host) === editor)
    }

    private final class ScreenshotSourceWindow: NSWindow {
        var visibility: NSWindow.OcclusionState = .visible {
            didSet { NotificationCenter.default.post(name: NSWindow.didChangeOcclusionStateNotification, object: self) }
        }
        override var occlusionState: NSWindow.OcclusionState { visibility }
    }

    func testScreenshotOverlayKeepsOnlyItsSourcePageActiveUntilConfirmation() async throws {
        _ = NSApplication.shared
        let (inputs, _, _, _) = makeInputs()
        let fallback = ConsolePaneContent { Text("None") }
        let controller = ResidentSessionPageHostController(fallback: fallback,
            makeInputs: { _ in inputs }, root: { Text($0.session.title) })
        controller.loadViewIfNeeded()
        let frame = CGRect(x: -10000, y: -10000, width: 400, height: 300)
        controller.view.frame = CGRect(origin: .zero, size: frame.size)
        let source = ScreenshotSourceWindow(contentRect: frame, styleMask: .borderless, backing: .buffered, defer: false)
        source.isReleasedWhenClosed = false
        source.contentView = controller.view
        source.orderBack(nil)
        let screenshot = ComposerScreenshot(requestAccess: { XCTFail("Never read the desktop"); return false })
        defer { screenshot.cancel(); controller.disposeAll(); source.contentView = nil; source.close() }
        controller.update(fallback: fallback, selectedSessionID: inputs.scope.sessionID, isActive: true)
        await settle()
        let generation = inputs.activity.generation
        XCTAssertNotNil(inputs.actionSession(generation: generation))
        let context = try XCTUnwrap(CGContext(data: nil, width: 800, height: 600, bitsPerComponent: 8,
            bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue))
        let display = ComposerScreenshot.Frame(bounds: frame, visibleFrame: frame, image: try XCTUnwrap(context.makeImage()))
        var captured: [ComposerImagePasteboard.Snapshot] = []
        screenshot.present([display], over: source) { snapshot in
            XCTAssertNotNil(inputs.actionSession(generation: generation))
            captured.append(snapshot)
        } onFailure: { XCTFail($0) }
        let panel = try XCTUnwrap(screenshot.panels.first)
        let overlay = try XCTUnwrap(panel.overlay)
        XCTAssertTrue(ComposerScreenshot.isCovering(source))
        XCTAssertFalse(ComposerScreenshot.isCovering(panel))
        // Simulate the WindowServer notification delivered just after the full-screen panel opens.
        source.visibility = []
        try await Task.sleep(for: .milliseconds(350))
        XCTAssertTrue(inputs.acceptsPresentationUpdates)
        XCTAssertEqual(inputs.activity.generation, generation)
        XCTAssertTrue(panel.isVisible)
        XCTAssertTrue(captured.isEmpty)
        func mouse(_ type: NSEvent.EventType, _ point: CGPoint) throws -> NSEvent {
            try XCTUnwrap(NSEvent.mouseEvent(with: type, location: point, modifierFlags: [],
                timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: panel.windowNumber,
                context: nil, eventNumber: 1, clickCount: 1, pressure: type == .leftMouseUp ? 0 : 1))
        }
        overlay.mouseDown(with: try mouse(.leftMouseDown, CGPoint(x: 30, y: 40)))
        overlay.mouseDragged(with: try mouse(.leftMouseDragged, CGPoint(x: 200, y: 150)))
        overlay.mouseUp(with: try mouse(.leftMouseUp, CGPoint(x: 210, y: 160)))
        await settle()
        XCTAssertNotNil(overlay.controls)
        overlay.confirm()
        XCTAssertFalse(ComposerScreenshot.isCovering(source))
        XCTAssertFalse(panel.isVisible)
        XCTAssertEqual(captured.count, 1)
        guard case .screenshot(let crop) = captured.first?.items.first?.first else {
            return XCTFail("Expected a screenshot in the original draft's import callback")
        }
        XCTAssertEqual(crop.image.width, 360)
        XCTAssertEqual(crop.image.height, 240)
        XCTAssertTrue(crop.rendered() === crop.image)
        source.visibility = .visible
        await settle()
        XCTAssertEqual(inputs.activity.generation, generation)

        // The same notification outside screenshot mode must still suspend the page.
        source.visibility = []
        await settle()
        XCTAssertFalse(inputs.acceptsPresentationUpdates)
        XCTAssertNil(inputs.actionSession(generation: generation))
        source.visibility = .visible
        await settle()
        XCTAssertTrue(inputs.acceptsPresentationUpdates)
        screenshot.present([display], over: source) { _ in XCTFail("Unexpected import") } onFailure: { XCTFail($0) }
        NotificationCenter.default.post(name: NSWindow.didMiniaturizeNotification, object: source)
        XCTAssertTrue(screenshot.panels.isEmpty)
        XCTAssertFalse(ComposerScreenshot.isCovering(source))
    }

    func testMissingResidentInputDoesNotConsumeSelectionAndNextClickCanRecover() throws {
        _ = NSApplication.shared
        let (inputs, source, client, _) = makeInputs()
        let target = session("recovered-page", task: "recovered-task")
        source.acceptCreatedSession(target)
        var targetAvailable = false
        let controller = ResidentSessionPageHostController(fallback: ConsolePaneContent { Text("Fallback") },
            isVisible: { _ in true }, makeInputs: { id in
                if id == inputs.scope.sessionID { return inputs }
                guard targetAvailable, id == target.id else { return nil }
                return SessionPageRenderInputs(session: target,
                    scope: .init(serverID: client.baseURL.absoluteString, ownerID: client.detailBusinessOwnerID,
                        principalID: "local-user", sessionID: target.id, workerSessionID: target.workerSessionId, projectID: target.projectId),
                    backend: client, timeline: SessionTimelineState(sessionID: target.id),
                    projection: SessionPresentationState(cache: nil), entities: EntityAPIClient(appState: source),
                    search: UnifiedSearchNavigation(), sourceState: source)
            }, root: { Text($0.session.title) })
        controller.loadViewIfNeeded()
        controller.view.frame = NSRect(x: 0, y: 0, width: 640, height: 400)
        let window = NSWindow(contentRect: controller.view.bounds, styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false; window.contentView = controller.view; window.orderBack(nil)
        defer { controller.disposeAll(); window.contentView = nil; window.close() }
        XCTAssertTrue(controller.presentOpeningPage(sessionID: inputs.scope.sessionID, title: "Original", activate: {}))
        var selections: [String] = []
        let presentation = SessionPagePresentationState()
        presentation.presenter = controller
        let handled = presentation.request(sessionID: target.id, title: target.title) { selections.append(target.id) }
        XCTAssertFalse(handled, "A failed resident page must allow the caller's regular selection path")
        if !handled { selections.append(target.id) }
        XCTAssertEqual(selections, [target.id])
        XCTAssertNil(controller.pendingSessionID)
        XCTAssertTrue(inputs.acceptsPresentationUpdates, "The previous page must not remain frozen after a failed opening")
        targetAvailable = true
        XCTAssertTrue(presentation.request(sessionID: target.id, title: target.title) {
            client.sessionSelectionController.select(target.id)
        })
        XCTAssertEqual(controller.settledSessionID, target.id)
        XCTAssertEqual(client.sessionSelectionController.selectedSessionID, target.id)
    }

    func testOffscreenRoundTripsReuseDistinctSessionPagesInsteadOfConsumingDuplicateSlots() throws {
        _ = NSApplication.shared
        let source = AppStateStore(), client = BackendClient()
        let ids = ["cache-a", "cache-b", "cache-c", "cache-d", "cache-e", "cache-f"]
        for id in ids { source.acceptCreatedSession(session(id, task: "task-" + id)) }
        var allocations = 0
        let controller = ResidentSessionPageHostController(fallback: ConsolePaneContent { Text("None") },
            isVisible: { _ in false }, makeInputs: { id in
                guard let value = source.session(id) else { return nil }
                allocations += 1
                return SessionPageRenderInputs(session: value,
                    scope: .init(serverID: client.baseURL.absoluteString, ownerID: client.detailBusinessOwnerID,
                        principalID: "local-user", sessionID: id, workerSessionID: value.workerSessionId, projectID: value.projectId),
                    backend: client, timeline: SessionTimelineState(sessionID: id),
                    projection: SessionPresentationState(cache: nil), entities: EntityAPIClient(appState: source),
                    search: UnifiedSearchNavigation(), sourceState: source)
            }, root: { Text($0.session.title) })
        controller.loadViewIfNeeded()
        controller.view.frame = NSRect(x: 0, y: 0, width: 640, height: 400)
        defer { controller.disposeAll() }
        for id in ids {
            client.sessionSelectionController.select(id)
            controller.update(fallback: ConsolePaneContent { Text("None") }, selectedSessionID: id, isActive: true)
        }
        let original = Dictionary(uniqueKeysWithValues: controller.entries.map { ($0.inputs.scope.sessionID, ObjectIdentifier($0)) })
        for id in ids.reversed() + ids {
            client.sessionSelectionController.select(id)
            controller.update(fallback: ConsolePaneContent { Text("None") }, selectedSessionID: id, isActive: true)
            XCTAssertEqual(controller.current.map(ObjectIdentifier.init), original[id])
            XCTAssertEqual(Set(controller.entries.map { $0.inputs.scope.sessionID }).count, controller.entries.count)
        }
        XCTAssertEqual(allocations, ids.count)
        XCTAssertEqual(controller.entries.count, ids.count)
    }

    func testWholeNativePagesKeepEightAndEvictBeforeNinthAllocation() async throws {
        _ = NSApplication.shared
        let source = AppStateStore(), client = BackendClient()
        for id in ["a", "b", "c", "d", "e", "f", "g", "h", "i"] { source.acceptCreatedSession(session(id, task: "task-" + id)) }
        client.sessionSelectionController.select("a")
        var allocations = 0
        weak var observed: ResidentSessionPageHostController<Text, Text>?
        let controller = ResidentSessionPageHostController(fallback: ConsolePaneContent { Text("None") }, isVisible: { _ in true },
            makeInputs: { id in
                guard let value = source.session(id) else { return nil }
                allocations += 1
                XCTAssertLessThan(observed?.entries.count ?? 0, 8)
                return SessionPageRenderInputs(session: value,
                    scope: .init(serverID: client.baseURL.absoluteString, ownerID: client.detailBusinessOwnerID,
                        principalID: "local-user", sessionID: id, workerSessionID: value.workerSessionId, projectID: value.projectId),
                    backend: client, timeline: SessionTimelineState(sessionID: id), projection: SessionPresentationState(cache: nil),
                    entities: EntityAPIClient(appState: source), search: UnifiedSearchNavigation(), sourceState: source)
            }, root: { Text($0.session.title) })
        observed = controller
        controller.loadViewIfNeeded(); controller.view.frame = NSRect(x: 0, y: 0, width: 640, height: 400)
        controller.update(fallback: ConsolePaneContent { Text("None") }, selectedSessionID: "a", isActive: true)
        let original = try XCTUnwrap(controller.current)
        let window = NSWindow(contentRect: controller.view.bounds, styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false; window.contentView = controller.view; window.orderFront(nil)
        defer { controller.disposeAll(); window.contentView = nil; window.close() }
        func select(_ id: String) {
            XCTAssertTrue(controller.presentOpeningPage(sessionID: id, title: id) {
                XCTAssertEqual(controller.visiblePage?.inputs.scope.sessionID, id, "Display must precede business activation")
                client.sessionSelectionController.select(id)
            })
            XCTAssertEqual(controller.visiblePage?.inputs.scope.sessionID, id)
            XCTAssertEqual(controller.settledSessionID, id)
            XCTAssertTrue(controller.current?.inputs.acceptsPresentationUpdates == true)
            XCTAssertNil(controller.pendingSessionID)
        }
        select("b"); select("c"); select("a")
        XCTAssertTrue(controller.current === original)
        XCTAssertEqual(allocations, 3)
        controller.view.setFrameSize(NSSize(width: 720, height: 400))
        select("a")
        XCTAssertTrue(controller.current === original)
        XCTAssertEqual(original.surface.frame.size, controller.view.bounds.size)
        select("b"); select("c")
        XCTAssertEqual(allocations, 3, "Rapid changes must not recreate retained pages")
        select("d")
        XCTAssertEqual(allocations, 4)
        for id in ["e", "f", "g", "h"] { select(id) }
        XCTAssertEqual(controller.entries.count, 8)
        XCTAssertEqual(allocations, 8)
        for id in ["a", "b", "c", "d", "e", "f", "g", "h"] { select(id) }
        XCTAssertEqual(allocations, 8, "All eight recently visited pages must remain reusable")
        select("a"); select("i")
        XCTAssertEqual(controller.entries.count, 8)
        XCTAssertEqual(allocations, 9)
        XCTAssertEqual(Set(controller.entries.map { $0.inputs.scope.sessionID }), ["a", "c", "d", "e", "f", "g", "h", "i"])
        select("c"); select("d")
        controller.handleMemoryPressure(.warning)
        XCTAssertEqual(controller.capacity, 8)
        await settle()
        XCTAssertEqual(controller.entries.count, 8)
        let before = allocations
        for id in ["a", "c", "d", "e", "f", "g", "h", "i"] { select(id) }
        for _ in 0..<5 { select("c"); select("d") }
        XCTAssertEqual(allocations, before)
        controller.handleMemoryPressure(.critical)
        XCTAssertEqual(controller.entries.count, 8)
        await settle()
        XCTAssertEqual(controller.capacity, 8)
        XCTAssertEqual(controller.entries.count, 8)
        for id in ["a", "c", "d", "e", "f", "g", "h", "i"] { select(id) }
        XCTAssertEqual(allocations, before, "Critical pressure must preserve all eight cached pages")
        controller.handleMemoryPressure(.normal)
        select("a"); select("b")
        XCTAssertEqual(controller.capacity, 8)
        XCTAssertEqual(controller.entries.count, 8)
        // Same-page SwiftUI updates must not repeatedly resume native children.
        var nativeResumes = 0
        controller.current?.inputs.resumeNativePresentation = { nativeResumes += 1 }
        for _ in 0..<20 { controller.update(fallback: ConsolePaneContent { Text("None") }, selectedSessionID: "b", isActive: true) }
        XCTAssertEqual(nativeResumes, 0)
    }

    func testRealResidentPagesWarmSwitchLatencyAndIncrementalMemory() async throws {
        _ = NSApplication.shared
        let source = AppStateStore()
        let client = BackendClient(appState: source), drafts = ComposerDraftRepository()
        let cache = SessionPresentationCache(), viewport = SessionViewportController(repository: nil)
        let detailPresentation = ConversationDetailPresentationRepository(), layout = PanelLayoutState()
        let fixture = ChatPerformanceFixture.make(configuration: .init(turnCount: 12, rawItemCount: 240, longMessageCharacters: 2000))
        var allocations = 0
        for id in ["memory-a", "memory-b", "memory-c", "memory-d", "memory-e", "memory-f", "memory-g", "memory-h", "memory-i"] {
            source.acceptCreatedSession(session(id, task: "task-" + id))
            client.storeCachedDetail(fixture.detail, for: id, timelineRevision: 0)
            cache.store(makeDetailDisplayCache(for: fixture.detail, sessionId: id, visibleMessageLimit: 7))
        }
        let controller = ResidentSessionPageHostController(fallback: ConsolePaneContent { Text("None") }, isVisible: { _ in true }, makeInputs: { id in
            guard let value = source.session(id) else { return nil }
            allocations += 1
            let timeline = SessionTimelineRepository.shared.state(for: id)
            return SessionPageRenderInputs(session: value,
                scope: .init(serverID: client.baseURL.absoluteString, ownerID: client.detailBusinessOwnerID,
                    principalID: "local-user", sessionID: id, workerSessionID: value.workerSessionId, projectID: value.projectId),
                backend: client, timeline: timeline, projection: cache.state(for: id),
                entities: EntityAPIClient(appState: source), search: UnifiedSearchNavigation(), sourceState: source)
        }, root: { inputs in
            ResidentSessionPageRoot(inputs: inputs, backend: client, cache: cache, drafts: drafts,
                viewport: viewport, detailPresentation: detailPresentation, layout: layout)
        })
        controller.loadViewIfNeeded(); controller.view.frame = NSRect(x: 0, y: 0, width: 1200, height: 800)
        let window = NSWindow(contentRect: controller.view.bounds, styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false; window.contentView = controller.view; window.orderBack(nil)
        defer { controller.disposeAll(); window.contentView = nil; window.close() }
        func show(_ id: String) {
            XCTAssertTrue(controller.presentOpeningPage(sessionID: id, title: id) {
                // Measure page activation with resident data, without issuing network requests for fixture IDs.
                _ = client.sessionSelectionController.select(id)
            })
            XCTAssertEqual(controller.visiblePage?.inputs.scope.sessionID, id)
        }
        let baseline = try testProcessFootprint()
        var memory: [UInt64] = [baseline]
        for id in ["memory-a", "memory-b", "memory-c", "memory-d", "memory-e", "memory-f", "memory-g", "memory-h", "memory-i"] {
            show(id); controller.view.layoutSubtreeIfNeeded(); window.displayIfNeeded(); await settle()
            memory.append(try testProcessFootprint())
        }
        let hosts = controller.entries.map { ObjectIdentifier($0.host) }
        let before = allocations
        var synchronous: [Double] = [], throughLayout: [Double] = []
        for index in 0..<30 {
            let start = ProcessInfo.processInfo.systemUptime
            show(index.isMultiple(of: 2) ? "memory-c" : "memory-d")
            synchronous.append((ProcessInfo.processInfo.systemUptime - start) * 1000)
            controller.view.layoutSubtreeIfNeeded(); window.displayIfNeeded()
            throughLayout.append((ProcessInfo.processInfo.systemUptime - start) * 1000)
            await settle()
        }
        XCTAssertEqual(allocations, before)
        XCTAssertEqual(controller.entries.map { ObjectIdentifier($0.host) }, hosts)
        synchronous.sort(); throughLayout.sort()
        print("[resident-perf] warm synchronous p95=\(synchronous[28])ms; through AppKit layout/display submission p95=\(throughLayout[28])ms (not physical display latency)")
        print("[resident-memory] fixture 240 items/page; footprint bytes baseline/pages1-through-9 (8-page LRU)=\(memory)")
        XCTAssertLessThan(synchronous[28], 16)
        controller.handleMemoryPressure(.critical); await settle()
        XCTAssertEqual(controller.entries.count, 8)
        print("[resident-memory] after critical pressure, 8 pages retained=\(try testProcessFootprint()) bytes")
        controller.disposeAll(); await settle()
        print("[resident-memory] after disposal=\(try testProcessFootprint()) bytes (allocator/shared caches may retain memory)")
        XCTAssertTrue(controller.entries.isEmpty)
    }

    func testDetailHandleRevocationRetiresWholeFrozenPage() async {
        let (inputs, _, client, _) = makeInputs()
        inputs.resume(); inputs.freeze()
        client.detailBusinessRepository.invalidateAll()
        XCTAssertFalse(inputs.hasValidBinding())
        await settle()
        XCTAssertTrue(inputs.retired)
        XCTAssertNil(inputs.actionSession(generation: inputs.activity.generation))
    }

    private struct ChromeProbe: View {
        let inputs: SessionPageRenderInputs
        let client: BackendClient
        var body: some View {
            VStack {
                SessionConversationHeaderSurface(inputs: inputs, backendClient: client)
                SessionModelMenuSurface(models: inputs.models, defaultModelID: inputs.defaultModel,
                    defaultReasoningLevel: inputs.defaultReasoning, loadingModels: inputs.loadingModels,
                    switchingModel: inputs.switchingModel, switchingReasoning: inputs.switchingReasoning,
                    backendClient: client, maxWidth: 160, session: inputs.session,
                    activity: inputs.activity, renderInputs: inputs)
            }
        }
    }

    func testSubscriptionsDoNotRetainEvictedInputs() async {
        var values: (SessionPageRenderInputs, AppStateStore, BackendClient, SessionTimelineState)? = makeInputs()
        let client = values!.2, timeline = values!.3
        weak var weakInputs = values!.0
        values!.0.resume(); values!.0.freeze(); values = nil
        await settle()
        XCTAssertNil(weakInputs)
        client.objectWillChange.send(); timeline.apply(detail(1)); await settle()
        XCTAssertNil(weakInputs)
    }
    private final class Counter { var count = 0; var lastItemCount: Int?; var lastFailure: String? }
    private struct Probe: View {
        let inputs: SessionPageRenderInputs
        let counter: Counter
        var body: some View {
            let _ = { counter.count += 1; counter.lastItemCount = inputs.timelineSnapshot?.items.count; counter.lastFailure = inputs.sendFailure }()
            Text(inputs.session.title + " / " + (inputs.sendFailure ?? ""))
        }
    }

    func testInactiveResidentPagesLeaveTheWindowLayoutHierarchy() throws {
        let packageRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let url = packageRoot.appendingPathComponent(
            "Sources/CopetsMac/Console/SessionPageHostSwitcher.swift")
        let source = try String(contentsOf: url, encoding: .utf8)

        func slice(from start: String, to end: String) throws -> String {
            guard let a = source.range(of: start),
                  let b = source.range(of: end, range: a.upperBound..<source.endIndex) else {
                throw NSError(domain: "guard", code: 1,
                    userInfo: [NSLocalizedDescriptionKey: "missing \(start) / \(end)"])
            }
            return String(source[a.lowerBound..<b.lowerBound])
        }

        // Hidden NSViews still enter the window layout pass every frame, so
        // hiding alone couples resize cost to the number of visited Sessions.
        let reveal = try slice(from: "private func reveal", to: "func cancelPendingPresentation")
        XCTAssertTrue(reveal.contains("other.surface.removeFromSuperview()"))
        XCTAssertTrue(reveal.contains("view.addSubview(entry.surface)"))
        XCTAssertFalse(reveal.contains("inputs.freeze()"),
            "freeze belongs to the switch path, not to visibility changes")

        // reveal() is the only attachment point; materialize() must not pin
        // every newly created page into the hierarchy.
        let materialize = try slice(from: "private func materialize", to: "private func scheduleCleanup")
        XCTAssertFalse(materialize.contains("addSubview"),
            "materialize must not attach pages; reveal owns attachment")
        XCTAssertTrue(materialize.contains("reveal(entry)"))

        let fallback = try slice(from: "private func showFallback", to: "private func trim")
        XCTAssertTrue(fallback.contains("$0.surface.removeFromSuperview()"))

        // Resident pages depend on which Sessions were opened and on capacity /
        // memory pressure, never on whether a task is running. Reclaiming on a
        // running -> idle edge would make page lifetime depend on execution state.
        XCTAssertFalse(source.contains("hasRunningSession()"))
        XCTAssertFalse(source.contains("releaseCompletedSessionPages()"))
        XCTAssertFalse(source.contains("reason: \"session-completed\""))
    }
}
