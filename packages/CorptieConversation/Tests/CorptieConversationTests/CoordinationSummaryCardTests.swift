#if os(macOS)
import AppKit
import SwiftUI
import Testing
import CorptieClientCore
@testable import CorptieConversation

@MainActor @Suite(.serialized)
struct CoordinationSummaryCardTests {
    private let report = "整体尚不可验收。主开发集中验证存在失败，修复后需要完成最后验证。\n\n"
        + String(repeating: "H2独立成果保留可交付结论，H1仍需继续推进。完整证据保留在报告中。\n\n", count: 8)
        + "这是报告最后一段，展开后应完整可读。"

    private func event() throws -> ConversationCoordinationEvent {
        try JSONDecoder().decode(ConversationCoordinationEvent.self, from: Data(#"{"kind":"decision"}"#.utf8))
    }

    @Test func emptyFailureHasCopyableDetailsAndFitsANarrowCard() throws {
        let json = #"{"kind":"failure","phase":"dispatch","requestId":"request-1","errorCode":"STORE_UNAVAILABLE"}"#
        let failure = try JSONDecoder().decode(ConversationCoordinationEvent.self, from: Data(json.utf8))
        let card = CoordinationSummaryCard(event: failure, text: " \n", occurredAt: .distantPast)
        #expect(card.text.contains("STORE_UNAVAILABLE") && card.text.contains("request-1"))
        let view = NSHostingView(rootView: card.frame(width: 260))
        #expect(view.fittingSize.height > 50)
    }

    @Test func previewIsBoundedButExpandedReportUsesItsFullNaturalHeight() throws {
        for width: CGFloat in [240, 780] {
            let folded = NSHostingView(rootView: CoordinationSummaryCard(event: try event(), text: report, expanded: false)
                .frame(width: width))
            let full = NSHostingView(rootView: CoordinationSummaryCard(event: try event(), text: report, expanded: true)
                .frame(width: width))
            let short = NSHostingView(rootView: CoordinationSummaryCard(event: try event(), text: "报告已完成。")
                .frame(width: width))
            #expect(folded.fittingSize.height < 240)
            #expect(full.fittingSize.height > folded.fittingSize.height + 100)
            #expect(short.fittingSize.height < folded.fittingSize.height)
        }
    }

    @Test func footerMouseClickExpandsAndCollapsesUsingLocalState() async throws {
        try await exercise(CoordinationSummaryCard(event: event(), text: report).frame(width: 480))
    }

    @Test func footerMouseClickAlsoUpdatesAnExternallyOwnedExpansionState() async throws {
        let calls = Calls()
        try await exercise(ControlledCard(event: event(), text: report, calls: calls).frame(width: 480))
        #expect(calls.count == 2)
    }

    @Test func clickingFailureHistoryRevealsAndCollapsesEarlierDiagnosticsInPlace() async throws {
        let records = try (0..<8).map { index in
            let value = ["id": "coordination:\(index):failure", "type": "system",
                         "text": index == 0 ? report : "汇总要求已变化。", "createdAt": "2026-12-13T08:16:13Z"]
            return try JSONDecoder().decode(ClientMessage.self, from: JSONSerialization.data(withJSONObject: value))
        }
        try await exercise(ControlledFailures(records: records).frame(width: 480), header: true)
        let empty = NSHostingView(rootView: CoordinationFailureCard(records: [ClientMessage](), expanded: false, toggle: {}))
        #expect(empty.fittingSize.height == 0)
    }

    private struct ControlledFailures: View {
        let records: [ClientMessage]
        @State private var expanded = false
        var body: some View {
            CoordinationFailureCard(records: records, expanded: expanded, toggle: { expanded.toggle() })
        }
    }

    private func exercise<Content: View>(_ content: Content, header: Bool = false) async throws {
        let host = NSHostingView(rootView: content)
        let window = NSWindow(contentRect: .init(x: 0, y: 0, width: 480, height: host.fittingSize.height),
            styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        window.makeKeyAndOrderFront(nil)
        defer { window.orderOut(nil); window.contentView = nil }
        try await Task.sleep(for: .milliseconds(60))
        let collapsedHeight = host.fittingSize.height
        try clickDisclosure(host, window: window, header: header)
        try await Task.sleep(for: .milliseconds(60))
        let expandedHeight = host.fittingSize.height
        #expect(expandedHeight > collapsedHeight + 100)
        // The native timeline also resizes the existing host after disclosure.
        window.setContentSize(.init(width: 480, height: expandedHeight))
        host.layoutSubtreeIfNeeded()
        try clickDisclosure(host, window: window, header: header)
        try await Task.sleep(for: .milliseconds(60))
        #expect(abs(host.fittingSize.height - collapsedHeight) <= 1)
        #expect(window.childWindows?.isEmpty != false)
    }

    private func clickDisclosure<Content: View>(_ host: NSHostingView<Content>, window: NSWindow, header: Bool) throws {
        let point = NSPoint(x: 24, y: host.isFlipped == header ? 22 : host.bounds.height - 22)
        let location = host.convert(point, to: nil)
        for (number, type) in [NSEvent.EventType.leftMouseDown, .leftMouseUp].enumerated() {
            let event = try #require(NSEvent.mouseEvent(with: type, location: location, modifierFlags: [],
                timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                context: nil, eventNumber: number, clickCount: 1, pressure: type == .leftMouseDown ? 1 : 0))
            window.sendEvent(event)
        }
    }

    private final class Calls { var count = 0 }
    private struct ControlledCard: View {
        let event: ConversationCoordinationEvent
        let text: String
        let calls: Calls
        @State private var expanded = false
        var body: some View {
            CoordinationSummaryCard(event: event, text: text, expanded: expanded, toggle: {
                expanded.toggle(); calls.count += 1
            })
        }
    }
}
#endif
