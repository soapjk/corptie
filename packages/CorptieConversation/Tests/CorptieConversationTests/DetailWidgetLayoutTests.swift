import Foundation
import SwiftUI
import Testing
import CorptieClientCore
@testable import CorptieConversation
#if os(macOS)
import AppKit
#endif

@MainActor struct DetailWidgetLayoutTests {
    #if os(macOS)
    @Test func pagedDetailSurfaceFitsContentIncludingInsets() {
        for height: CGFloat in [32, 480] {
            let card = Color.clear.frame(height: height)
                .modifier(ConversationDetailModuleSurface())
                .environment(\.detailCardViewport, .pagedCollection)
            let host = NSHostingController(rootView: card)
            let fitted = host.sizeThatFits(in: CGSize(width: 320, height: 900))
            #expect(abs(fitted.height - min(height + 32, 360)) <= 1)
        }
    }

    @Test func firstCardStartsWithinFourPointsOfDetailViewport() async throws {
        let host = NSHostingView(rootView: ConversationDetailDashboard {
            VStack {
                ConversationDetailModuleCard(title: "详情", systemImage: "info.circle") { Text("短内容") }.environment(\.detailCardViewport, .content)
            }
        })
        let window = NSWindow(contentRect: CGRect(x: 0, y: 0, width: 324, height: 400),
            styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false; window.contentView = host; window.setFrameOrigin(NSPoint(x: -10000, y: -10000)); window.orderBack(nil)
        defer { window.contentView = nil; window.close() }
        host.layoutSubtreeIfNeeded()
        try await Task.sleep(for: .milliseconds(80))
        func first<T: NSView>(_ view: NSView, as type: T.Type) -> T? {
            if let match = view as? T { return match }
            return view.subviews.compactMap { first($0, as: type) }.first
        }
        let outer = try #require(first(host, as: NSScrollView.self))
        let card = try #require(first(host, as: DetailCardProbe.View.self))
        let clip = outer.contentView
        let frame = card.convert(card.bounds, to: clip)
        let top = clip.isFlipped ? frame.minY - clip.bounds.minY : clip.bounds.maxY - frame.maxY
        #expect(top >= 0 && top <= 4)
    }

    @Test func narrowProviderUsesItsFixedCellAndOnlyTheRailScrollOwner() async throws {
        let selection = ClientDetailConfiguration.Selection(id: "test", title: "Model", choices: [], canSelect: false)
        let host = NSHostingView(rootView: ConversationDetailDashboard {
            VStack {
                ConversationDetailProviderCard(configuration: .init(provider: selection, model: selection, reasoning: selection),
                    scope: "test", select: { _, _ in }, reload: {}).environment(\.detailCardViewport, .provider)
            }
        })
        let window = NSWindow(contentRect: CGRect(x: 0, y: 0, width: 244, height: 600),
            styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false; window.contentView = host; window.setFrameOrigin(NSPoint(x: -10000, y: -10000)); window.orderBack(nil)
        defer { window.contentView = nil; window.close() }
        host.layoutSubtreeIfNeeded()
        try await Task.sleep(for: .milliseconds(100))
        func scrolls(_ view: NSView) -> [NSScrollView] {
            (view as? NSScrollView).map { [$0] } ?? view.subviews.flatMap(scrolls)
        }
        func probes(_ view: NSView) -> [DetailCardProbe.View] {
            (view as? DetailCardProbe.View).map { [$0] } ?? view.subviews.flatMap(probes)
        }
        #expect(scrolls(host).count == 1)
        let card = try #require(probes(host).first)
        print("PROVIDER_NARROW frame=\(card.bounds)")
        #expect(card.bounds.width == 220)
        #expect(abs(card.bounds.height - ConversationDetailWidgetMetrics.referenceUnit) <= 1)
    }

    @Test func nativeBusinessGridSettlesWhileReorderingResizingAndUpdatingContent() async throws {
        let repository = ClientDetailBusinessRepository()
        let scope = ClientDetailBusinessScope(serverID: "test", ownerID: "test", principalID: "test",
            sessionID: "session:test", taskID: nil, projectID: nil)
        let handle = repository.entry(for: scope)
        let suite = "detail-grid-test-\(UUID())"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let arrangement = ConversationDetailCardArrangement(defaults: defaults)
        let selection = ClientDetailConfiguration.Selection(id: "test", title: "Test", choices: [], canSelect: false)
        let adapters = ConversationDetailAdapters(
            configuration: .init(provider: selection, model: selection, reasoning: selection),
            selectConfiguration: { _, _ in throw ClientDetailConfigurationFailure.unavailable },
            reloadConfiguration: {}, readTurnSummary: { _ in throw ClientDetailConfigurationFailure.unavailable },
            readTurnTrace: { _, _ in throw ClientDetailConfigurationFailure.unavailable },
            worktreeAPI: { _ in throw ClientDetailConfigurationFailure.unavailable }, onWorktreeJob: { _ in }, resident: .init())
        let context = ClientDetailContext(sessionKind: "assistantChat", taskID: nil, projectID: nil)
        func rail() -> some View {
            ConversationDetailDashboard {
                ConversationNativeBusinessDetail(store: handle.store, api: nil, actions: nil, context: context,
                    adapters: adapters, handle: handle, arrangement: arrangement,
                    refresh: {}, canCommand: { _, _ in false }, perform: { _, _, _ in Issue.record("Layout dispatched a command") })
            }
        }
        let host = NSHostingView(rootView: rail())
        let window = NSWindow(contentRect: CGRect(x: 0, y: 0, width: 376, height: 700),
            styleMask: [.titled, .resizable], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        window.setFrameOrigin(NSPoint(x: -10000, y: -10000)); window.orderBack(nil)
        defer { window.contentView = nil; window.close() }
        func probes(_ view: NSView) -> [DetailCardProbe.View] {
            if let probe = view as? DetailCardProbe.View { return [probe] }
            return view.subviews.flatMap(probes)
        }
        for revision in 0..<16 {
            let cards: [[String: Any]] = [
                ["id": "summary", "kind": "chatSummary", "version": 1, "revision": "\(revision)", "loadState": "ready",
                 "data": ["text": String(repeating: "有界正文。", count: revision.isMultiple(of: 2) ? 10 : 400)], "actions": []],
                ["id": "references", "kind": "contextReferences", "version": 1, "revision": "\(revision)", "loadState": "ready",
                 "data": ["items": [], "hasMore": false], "actions": []]
            ]
            let document: [String: Any] = ["protocolVersion": 1, "catalog": "native-business-v1", "documentId": "detail:test",
                "sessionId": scope.sessionID, "generation": "test", "revision": "\(revision)",
                "cards": cards, "order": ["summary", "references"]]
            try handle.store.receive(ClientDetailBusinessDocument.decode(JSONSerialization.data(withJSONObject: document)))
            if revision.isMultiple(of: 3) {
                arrangement.move(["references"], before: "summary", cards: handle.store.orderedCards)
            } else {
                arrangement.move(["summary"], before: "references", cards: handle.store.orderedCards)
            }
            host.rootView = rail()
            let width = [324.0, 264, 320, 324][revision % 4]
            window.setContentSize(CGSize(width: width, height: 700))
            host.layoutSubtreeIfNeeded()
            try await Task.sleep(for: .milliseconds(30))
            let frames = probes(host).map { host.convert($0.bounds, from: $0) }.sorted { $0.minY < $1.minY }
            #expect(frames.count == 2)
            for frame in frames {
                #expect(abs(frame.width - (width - 24)) <= 1)
                #expect(frame.height > 0 && frame.height <= 361)
            }
            if frames.count == 2 { #expect(frames[0].maxY < frames[1].minY) }
        }
        let frames = probes(host).map(\.frame)
        for _ in 0..<10 {
            host.layoutSubtreeIfNeeded()
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(probes(host).map(\.frame) == frames)
        #expect(defaults.stringArray(forKey: "corptie.detail.cardKindOrder.v1") == ["contextReferences", "chatSummary"])
    }

    #endif
}
