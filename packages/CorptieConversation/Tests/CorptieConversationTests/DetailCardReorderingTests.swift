#if os(macOS)
import AppKit
import SwiftUI
import Observation
import Testing
import CorptieClientCore
@testable import CorptieConversation

@MainActor struct DetailCardReorderingTests {
    @Test func ordinaryLayoutDoesNotPrepareDragGeometry() async throws {
        let fixture = try Fixture()
        defer { fixture.close() }
        try await fixture.settle()
        let controller = try fixture.controller()
        let initial = controller.frameCalculationCount
        for _ in 0..<20 {
            fixture.window.contentView?.needsLayout = true
            fixture.window.contentView?.layoutSubtreeIfNeeded()
        }
        try await fixture.settle()
        #expect(controller.frameCalculationCount == initial)
        controller.begin("summary", at: CGPoint(x: 50, y: 20))
        #expect(controller.frameCalculationCount > initial)
        controller.cancel()
    }

    @Test func referenceDragPreviewUsesItsMeasuredCellHeight() async throws {
        let fixture = try Fixture()
        defer { fixture.close() }
        try await fixture.settle()
        let controller = try fixture.controller()
        let height = try fixture.referencesCell().bounds.height
        #expect(height > 0)
        controller.begin("references", at: CGPoint(x: 40, y: 150))
        #expect(controller.draft?.source == "references")
        #expect(abs(controller.preview.frame.height - height) <= 1)
        controller.cancel()
        #expect(fixture.defaults.object(forKey: "corptie.detail.cardKindOrder.v1") == nil)
    }

    @Test func draftReconcilesLiveInsertionsAndDeletesWithoutMutatingSource() throws {
        let source = ["summary", "references", "hits"]
        var draft = try #require(DetailCardReorderDraft(source: "summary", order: source))
        draft.insert(at: nil)
        #expect(source == ["summary", "references", "hits"])
        #expect(draft.order == ["references", "hits", "summary"])
        #expect(draft.successor == nil)
        let retained = draft.reconcile(["summary", "hits", "new"])
        #expect(retained)
        #expect(draft.order == ["hits", "summary", "new"])
        #expect(draft.successor == "new")
        let removed = draft.reconcile(["hits", "new"])
        #expect(!removed)
    }

    @Test func hoveringMixedSizesOnlyChangesPresentationAndDropCommitsOnce() async throws {
        let fixture = try Fixture()
        defer { fixture.close() }
        try await fixture.settle()
        let controller = try fixture.controller()
        controller.begin("summary", at: CGPoint(x: 50, y: 20))
        #expect(controller.draft?.source == "summary")
        #expect(controller.preview.image != nil)
        let target = try fixture.referencesCell()
        let container = try #require(fixture.views(DetailCardReorderContainerProbe.View.self).first)
        let nativePoint = target.convert(CGPoint(x: target.bounds.midX,
            y: target.isFlipped ? target.bounds.maxY - 4 : 4), to: container)
        let dropPoint = CGPoint(x: nativePoint.x, y: container.bounds.maxY - nativePoint.y)
        controller.move(to: dropPoint)
        try await fixture.settle()
        #expect(controller.draft?.order == ["references", "summary", "hits"])
        #expect(fixture.arrangement.ordered(ClientDetailCardPolicy.orderedCards(in: fixture.handle.store, context: .init(sessionKind: "assistantChat", workerSessionID: nil, projectID: nil))).map(\.id) == ["summary", "references", "hits"])
        #expect(fixture.defaults.object(forKey: "corptie.detail.cardKindOrder.v1") == nil)
        let cells = fixture.views(DetailCardProbe.View.self)
        #expect(cells.count == 3)
        #expect(Set(cells.map { $0.bounds.height }).count > 1)
        #expect(cells.allSatisfy { $0.bounds.width == 300 && $0.bounds.height > 0 })
        controller.end(at: dropPoint)
        for _ in 0..<50 {
            if controller.draft == nil { break }
            try await Task.sleep(for: .milliseconds(20))
        }
        #expect(fixture.defaults.stringArray(forKey: "corptie.detail.cardKindOrder.v1") == ["contextReferences", "chatSummary", "memoryHits"])
        #expect(controller.draft == nil)
        #expect(controller.preview.image == nil)
        // A late end/cancel cannot save a second move or resurrect the preview.
        controller.end(at: CGPoint(x: 50, y: 30)); controller.cancel()
        #expect(fixture.defaults.stringArray(forKey: "corptie.detail.cardKindOrder.v1") == ["contextReferences", "chatSummary", "memoryHits"])
    }

    @Test func cursorMovementDoesNotInvalidateCardOrderOrRecapturePreview() async throws {
        let fixture = try Fixture()
        defer { fixture.close() }
        try await fixture.settle()
        let controller = try fixture.controller()
        controller.begin("summary", at: CGPoint(x: 50, y: 20))
        let image = try #require(controller.preview.image)
        nonisolated(unsafe) var orderChanges = 0
        withObservationTracking { _ = controller.draft } onChange: { orderChanges += 1 }
        for offset in 0..<100 { controller.move(to: CGPoint(x: 50 + Double(offset % 10), y: 30)) }
        #expect(orderChanges == 0)
        #expect(controller.preview.image === image)
        controller.cancel()
        #expect(orderChanges == 1)
        #expect(fixture.defaults.object(forKey: "corptie.detail.cardKindOrder.v1") == nil)
    }

    @Test func cancelledOutsideHiddenAndRemovedSourceDragsNeverSave() async throws {
        let fixture = try Fixture()
        defer { fixture.close() }
        try await fixture.settle()
        let controller = try fixture.controller()
        controller.begin("summary", at: CGPoint(x: 50, y: 20))
        controller.move(to: CGPoint(x: 50, y: 160))
        controller.end(at: CGPoint(x: -50, y: -50))
        #expect(controller.draft == nil)
        controller.begin("summary", at: CGPoint(x: 50, y: 20))
        fixture.activity.deactivate()
        try await fixture.settle()
        #expect(controller.draft == nil)
        #expect(controller.preview.image == nil)
        fixture.activity.activate()
        try await fixture.settle()
        controller.begin("summary", at: CGPoint(x: 50, y: 20))
        try fixture.receive(includeSummary: false)
        try await fixture.settle()
        #expect(controller.draft == nil)
        #expect(fixture.defaults.object(forKey: "corptie.detail.cardKindOrder.v1") == nil)
    }

    @Test func escapeCancelsWithoutSavingAndOtherKeysPassThrough() async throws {
        let fixture = try Fixture()
        defer { fixture.close() }
        try await fixture.settle()
        let controller = try fixture.controller()
        controller.begin("summary", at: CGPoint(x: 50, y: 20))
        controller.move(to: CGPoint(x: 50, y: 160))
        let ordinaryKey = try #require(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0,
            windowNumber: fixture.window.windowNumber, context: nil, characters: "a", charactersIgnoringModifiers: "a", isARepeat: false, keyCode: 0))
        #expect(!controller.handleKeyDown(ordinaryKey))
        #expect(controller.draft != nil)
        let escape = try #require(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0,
            windowNumber: fixture.window.windowNumber, context: nil, characters: "\u{1b}", charactersIgnoringModifiers: "\u{1b}", isARepeat: false, keyCode: 53))
        #expect(controller.handleKeyDown(escape))
        controller.end(at: CGPoint(x: 50, y: 160))
        #expect(controller.draft == nil)
        #expect(controller.preview.image == nil)
        #expect(fixture.defaults.object(forKey: "corptie.detail.cardKindOrder.v1") == nil)
    }

    @Test func switchingScopeWithTheSameCardIDsCancelsTheOldDrag() async throws {
        let fixture = try Fixture()
        defer { fixture.close() }
        try await fixture.settle()
        let controller = try fixture.controller()
        controller.begin("summary", at: CGPoint(x: 50, y: 20))
        controller.move(to: CGPoint(x: 50, y: 160))
        controller.synchronize(.init(scope: ["another-session"], enabled: true,
            items: fixture.handle.store.orderedCards.map(\.id))) { _, _ in
                Issue.record("An old drag committed into a new Session")
            }
        controller.end(at: CGPoint(x: 50, y: 160))
        #expect(controller.draft == nil)
        #expect(fixture.defaults.object(forKey: "corptie.detail.cardKindOrder.v1") == nil)
    }

    @Test func removingTheHostReleasesTheControllerDuringADrag() async throws {
        var fixture: Fixture? = try Fixture()
        try await fixture?.settle()
        weak var released: DetailCardReorderController?
        do {
            let controller = try #require(fixture).controller()
            released = controller
            controller.begin("summary", at: CGPoint(x: 50, y: 20))
            #expect(controller.draft != nil)
        }
        fixture?.close(); fixture = nil
        try await Task.sleep(for: .milliseconds(300))
        #expect(released == nil)
    }

    @MainActor private final class Fixture {
        let suite = "detail-placeholder-test-\(UUID())"
        let defaults: UserDefaults
        let arrangement: ConversationDetailCardArrangement
        let handle: ClientDetailBusinessHandle
        let activity = ConversationDetailPresentationActivity(isActive: true)
        let window: NSWindow
        let host: NSView

        init() throws {
            defaults = try #require(UserDefaults(suiteName: suite))
            arrangement = .init(defaults: defaults)
            let scope = ClientDetailBusinessScope(serverID: "test", ownerID: "test", principalID: "test",
                sessionID: "session:test", workerSessionID: nil, projectID: nil)
            handle = ClientDetailBusinessRepository().entry(for: scope)
            let adapters = ConversationDetailAdapters(
                readTurnSummary: { _ in throw ClientDetailConfigurationFailure.unavailable },
                readTurnTrace: { _, _ in throw ClientDetailConfigurationFailure.unavailable },
                worktreeAPI: { _ in throw ClientDetailConfigurationFailure.unavailable }, onWorktreeJob: { _ in }, resident: .init())
            let handle = self.handle, arrangement = self.arrangement, activity = self.activity
            let content = ConversationDetailDashboard {
                ConversationNativeBusinessDetail(store: handle.store, api: nil, actions: nil,
                    context: .init(sessionKind: "assistantChat", workerSessionID: nil, projectID: nil), adapters: adapters,
                    handle: handle, arrangement: arrangement, refresh: {}, activity: activity,
                    canCommand: { _, _ in false }, perform: { _, _, _ in Issue.record("Drag dispatched a business command") })
            }
            host = NSHostingView(rootView: content)
            window = NSWindow(contentRect: CGRect(x: 100, y: 100, width: 324, height: 650),
                styleMask: [.titled, .resizable], backing: .buffered, defer: false)
            window.isReleasedWhenClosed = false; window.contentView = host; window.setFrameOrigin(NSPoint(x: -10000, y: -10000)); window.orderBack(nil)
            try receive()
        }

        func receive(includeSummary: Bool = true) throws {
            var cards: [[String: Any]] = [
                ["id": "references", "kind": "contextReferences", "version": 1, "revision": "1", "loadState": "ready", "data": ["items": [], "hasMore": false], "actions": []],
                ["id": "provider", "kind": "provider", "version": 1, "revision": "1", "loadState": "ready",
                 "data": ["providerId": "test", "name": "Test", "model": "Test", "reasoning": "", "switching": false, "providers": []], "actions": []],
                ["id": "hits", "kind": "memoryHits", "version": 1, "revision": "1", "loadState": "ready",
                 "data": ["items": [["memoryId": "memory-1", "kind": "preference", "content": "Test",
                                      "unavailable": false, "snapshotAtRecall": true]], "hasMore": false], "actions": []]
            ]
            if includeSummary { cards.insert(["id": "summary", "kind": "chatSummary", "version": 1, "revision": "1", "loadState": "ready", "data": ["text": "Summary"], "actions": []], at: 0) }
            try handle.store.receive(ClientDetailBusinessDocument.decode(JSONSerialization.data(withJSONObject: [
                "protocolVersion": 1, "catalog": "native-business-v1", "documentId": "detail", "sessionId": "session:test",
                "generation": "generation", "revision": includeSummary ? "1" : "2", "cards": cards, "order": cards.map { $0["id"]! }
            ])))
        }
        func views<T: NSView>(_ type: T.Type) -> [T] {
            func collect(_ view: NSView) -> [T] { (view as? T).map { [$0] } ?? view.subviews.flatMap(collect) }
            return collect(host)
        }
        func referencesCell() throws -> DetailCardProbe.View {
            // Window coordinates grow upwards. The legacy Provider payload must not reserve a row.
            let cells = views(DetailCardProbe.View.self).sorted {
                $0.convert($0.bounds, to: nil).maxY > $1.convert($1.bounds, to: nil).maxY
            }
            #expect(cells.count == 3)
            return try #require(cells.dropFirst().first)
        }
        func controller() throws -> DetailCardReorderController { try #require(views(DetailCardReorderContainerProbe.View.self).first?.controller) }
        func settle() async throws { host.layoutSubtreeIfNeeded(); try await Task.sleep(for: .milliseconds(220)); host.layoutSubtreeIfNeeded() }
        func close() { window.contentView = nil; window.close(); defaults.removePersistentDomain(forName: suite) }
    }
}
#endif
