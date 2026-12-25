import AppKit
import SwiftUI
import XCTest
import CorptieClientCore
import CorptieConversation
@testable import CorptieMac

/// Run the same fixture against both builds. Timings measure synchronous AppKit
/// layout, excluding run-loop settling. They aren't GPU frame times.
@MainActor
final class ClientControlPerformanceTests: XCTestCase {
    func testProviderSettingsRowAdaptsWithoutRemountingEditors() throws {
        _ = NSApplication.shared
        let state = SceneGridState()
        let window = NSWindow(contentRect: CGRect(x: -10000, y: -10000, width: 920, height: 500),
                              styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        defer { window.contentView = nil; window.close() }
        let host = NSHostingView(rootView: VStack(alignment: .leading, spacing: 16) {
            ProviderSettingsRow("Budget") { SceneAnchor(state: state, scene: .chat).frame(height: 28) }
            ProviderSettingsRow("Models") { SceneAnchor(state: state, scene: .task).frame(height: 28) }
        }.frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading))
        window.contentView = host
        window.orderBack(nil)
        var original: NSView?
        for width in [CGFloat(920), 480, 920] {
            window.setContentSize(CGSize(width: width, height: 500))
            host.layoutSubtreeIfNeeded()
            settle()
            host.layoutSubtreeIfNeeded()
            let first = try XCTUnwrap(state.buttons[.chat])
            let second = try XCTUnwrap(state.buttons[.task])
            if let original { XCTAssertTrue(first === original) }
            original = first
            let left = first.convert(first.bounds, to: nil)
            let right = second.convert(second.bounds, to: nil)
            XCTAssertGreaterThan(left.minY, right.maxY)
            XCTAssertEqual(left.minX, right.minX, accuracy: 1)
            XCTAssertEqual(left.minX, width > 500 ? 135 : 0, accuracy: 1)
        }
    }

    func testSceneGridUsesOneCatalogAndOpensTheComposerCardAtBothWidths() async throws {
        _ = NSApplication.shared
        let data = Data(#"""
        {"schemaVersion":2,"serverId":"device","revision":"revision","readOnly":false,"permissions":{"sandbox":"workspace-write","approvalPolicy":"on-request"},"permissionOverrides":{},"defaultProviderId":"p","selectedProviderId":"p",
         "value":{"providerId":"p","model":"long","reasoningLevel":"high","serviceTier":"priority"},
         "providers":[{"id":"p","name":"P","available":true,"supportsPermissions":true,"supportsBackground":true,"supportsModels":true,"supportsReasoning":true,"supportsServiceTier":true}],
         "models":[{"id":"long","name":"long-model-name-for-narrow-windows","reasoningLevels":["low","high"],
                    "serviceTiers":[{"id":"priority","name":"Fast"}]}]}
        """#.utf8)
        let backend = BackendClient()
        for width in [CGFloat(920), 690, 320] {
            let state = SceneGridState()
            // ConversationCardPanel positions against its owner's screen.
            // An off-screen benchmark window has no screen and cannot open one.
            let area = try XCTUnwrap(NSScreen.main).visibleFrame
            let window = NSWindow(contentRect: CGRect(x: area.minX + 20, y: area.minY + 20, width: width, height: 500),
                                  styleMask: .titled, backing: .buffered, defer: false)
            window.isReleasedWhenClosed = false
            defer { window.contentView = nil; window.close() }
            let common = try await commonSettingsFixture { request in
                XCTAssertEqual(request.httpMethod, "GET")
                switch request.url?.lastPathComponent {
                case "task-creation":
                    state.loads += 1
                    return (200, String(decoding: data, as: UTF8.self))
                case "verification-budget":
                    return (200, #"{"serverId":"device","readOnly":false,"limit":3,"enabled":false}"#)
                case "foundation-model":
                    return (200, #"{"serverId":"device","revision":"first","readOnly":false,"canEditAPI":true,"value":{"mode":"default","providerId":"","model":"","baseURL":"","hasApiKey":false,"reasoning":""}}"#)
                default: throw ClientConnectionError.invalidResponse
                }
            }
            let grid = ScrollView {
                ProviderCommonSettingsView(state: common) { scene, selection, catalog in
                    SettingsComposerModelButton(scene: scene, selection: selection, settings: catalog, common: common, backend: backend)
                        .background(SceneAnchor(state: state, scene: scene).allowsHitTesting(false))
                }
            }
            .preferredColorScheme(width > 500 ? .light : .dark)
            .frame(width: width, alignment: .top)
            .frame(height: 500, alignment: .top)
            let host = NSHostingView(rootView: grid)
            window.contentView = host
            window.makeKeyAndOrderFront(nil)
            XCTAssertNotNil(window.screen)
            for _ in 0..<30 where state.buttons.count < SessionCreationScene.allCases.count || common.busy(.creation) {
                try await Task.sleep(for: .milliseconds(20))
                host.layoutSubtreeIfNeeded()
            }
            try await Task.sleep(for: .milliseconds(80))
            host.layoutSubtreeIfNeeded()
            XCTAssertEqual(state.loads, 1, "grid width \(width)")
            XCTAssertEqual(state.buttons.count, SessionCreationScene.allCases.count)
            let frames = state.buttons.values.map { $0.convert($0.bounds, to: nil) }
            XCTAssertTrue(frames.allSatisfy { $0.minX >= 0 && $0.maxX <= width && $0.height > 0 })
            let rows = Set(frames.map { Int($0.midY.rounded()) })
            XCTAssertEqual(rows.count, width > 800 ? 2 : (width > 500 ? 3 : 6), "width \(width) frames \(frames)")
            let button = try XCTUnwrap(state.buttons[.chat])
            let point = button.convert(CGPoint(x: button.bounds.midX, y: button.bounds.midY), to: nil)
            for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
                let event = try XCTUnwrap(NSEvent.mouseEvent(with: type, location: point, modifierFlags: [],
                    timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                    context: nil, eventNumber: 1, clickCount: 1, pressure: type == .leftMouseDown ? 1 : 0))
                window.sendEvent(event)
            }
            for _ in 0..<30 where window.childWindows?.isEmpty != false { try await Task.sleep(for: .milliseconds(20)) }
            let panel = try XCTUnwrap(window.childWindows?.compactMap { $0 as? ConversationCardPanel }.first)
            XCTAssertEqual(panel.frame.width, 363, accuracy: 2)
            XCTAssertEqual(panel.frame.height, 285, accuracy: 2)
            XCTAssertEqual(state.loads, 1)
            panel.close()
        }
    }

    @MainActor private final class SceneGridState {
        var loads = 0
        var buttons: [SessionCreationScene: NSView] = [:]
    }

    private struct SceneAnchor: NSViewRepresentable {
        let state: SceneGridState
        let scene: SessionCreationScene
        func makeNSView(context: Context) -> NSView { NSView() }
        func updateNSView(_ view: NSView, context: Context) { state.buttons[scene] = view }
    }

    func testModelPickerScrollAndSelectionCost() throws {
        _ = NSApplication.shared
        let bounds = CGRect(x: -10000, y: -10000, width: 363, height: 285)
        let window = NSWindow(contentRect: bounds, styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        defer { window.contentView = nil; window.close() }
        let measure = ProcessInfo.processInfo.environment["CORPTIE_CONTROL_BENCHMARK"] == "1"
        var mounts: [Double] = []
        var scrolls: [Double] = []
        var selections: [Double] = []
        var visibleCount = 0

        for pass in 0..<(measure ? 21 : 1) {
            try autoreleasepool {
                let state = RowState()
                let start = ProcessInfo.processInfo.systemUptime
                let host = NSHostingView(rootView: PickerFixture(state: state))
                window.contentView = host
                if pass == 0 { window.orderBack(nil) }
                host.layoutSubtreeIfNeeded()
                if pass > 0 { mounts.append(elapsed(start)) }
                settle()
                let list = try XCTUnwrap(modelList(in: host))
                let document = try XCTUnwrap(list.documentView)
                let origin = list.contentView.bounds.origin
                let distance = document.bounds.height - list.contentView.bounds.height
                XCTAssertGreaterThan(distance, 500)
                visibleCount = max(visibleCount, state.seen.count)
                XCTAssertTrue(state.seen.contains(0))
                XCTAssertLessThan(state.seen.count, 500, "Offscreen choices must stay lazy")
                for fraction in [0.16, 0.5, 0.86, 0.0] {
                    let before = ProcessInfo.processInfo.systemUptime
                    let delta = distance * fraction * (origin.y < distance / 2 ? 1 : -1)
                    list.contentView.scroll(to: CGPoint(x: origin.x, y: origin.y + delta))
                    list.reflectScrolledClipView(list.contentView)
                    host.layoutSubtreeIfNeeded()
                    if pass > 0 { scrolls.append(elapsed(before)) }
                    settle()
                }
                XCTAssertGreaterThan(state.seen.max() ?? 0, 100)
                XCTAssertNil(state.choice)
                let first = try XCTUnwrap(state.first)
                let point = first.convert(CGPoint(x: first.bounds.midX, y: first.bounds.midY), to: nil)
                let before = ProcessInfo.processInfo.systemUptime
                for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
                    let event = try XCTUnwrap(NSEvent.mouseEvent(with: type, location: point, modifierFlags: [],
                        timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                        context: nil, eventNumber: pass, clickCount: 1, pressure: type == .leftMouseDown ? 1 : 0))
                    window.sendEvent(event)
                }
                settle()
                XCTAssertEqual(state.choice, 0)
                if pass > 0, let actionTime = state.actionTime {
                    selections.append((actionTime - before) * 1000)
                }
                window.contentView = nil
            }
        }
        if measure {
            XCTAssertEqual(mounts.count, 20)
            XCTAssertEqual(selections.count, 20)
            XCTAssertEqual(scrolls.count, 80)
            print("MODEL_PICKER_AB initial_rows=\(visibleCount) " +
                  report("mount", mounts) + " " + report("scroll", scrolls) + " " + report("click", selections))
        }
    }

    private func elapsed(_ start: TimeInterval) -> Double {
        (ProcessInfo.processInfo.systemUptime - start) * 1000
    }

    private func report(_ label: String, _ values: [Double]) -> String {
        guard !values.isEmpty else { return "\(label)=missing" }
        let sorted = values.sorted()
        return "\(label)_p50_ms=\(sorted[(values.count - 1) / 2]) \(label)_p95_ms=\(sorted[(values.count * 95 - 1) / 100])"
    }

    private func settle() { RunLoop.main.run(until: Date().addingTimeInterval(0.03)) }

    private func modelList(in root: NSView) -> NSScrollView? {
        if let list = root as? NSScrollView, (list.documentView?.bounds.height ?? 0) > 500 { return list }
        for child in root.subviews {
            if let list = modelList(in: child) { return list }
        }
        return nil
    }

    @MainActor private final class RowState {
        var seen = Set<Int>()
        var choice: Int?
        var actionTime: TimeInterval?
        weak var first: NSView?
    }

    private struct FirstRow: NSViewRepresentable {
        let state: RowState
        func makeNSView(context: Context) -> NSView {
            let view = NSView()
            state.first = view
            return view
        }
        func updateNSView(_ view: NSView, context: Context) { state.first = view }
    }

    private struct PickerFixture: View {
        let state: RowState
        var body: some View {
            ConversationModelPicker(search: .constant(""), searchTitle: "Search", refreshTitle: "Refresh",
                                    refresh: {}) {
                Text("Provider")
            } models: {
                ForEach(0..<500, id: \.self) { index in
                    ConversationModelRow("Model \(index)", selected: index == 1) {
                        state.actionTime = ProcessInfo.processInfo.systemUptime
                        state.choice = index
                    }
                    .onAppear { _ = state.seen.insert(index) }
                    .background {
                        if index == 0 { FirstRow(state: state).allowsHitTesting(false) }
                    }
                }
            } options: {
                HStack(alignment: .bottom, spacing: 8) {
                    if let mode = ComposerServiceTier(tiers: [.init(id: "priority", name: "Fast")],
                                                      current: "default", available: true) {
                        ConversationFastModeToggle(mode: mode, hint: "Fast") { _ in XCTFail("Unexpected Fast change") }
                    }
                    ConversationReasoningSlider("Reasoning", levels: ["low", "medium", "high", "max"],
                        current: nil, defaultLevel: "high", label: { $0 }) { _ in XCTFail("Unexpected reasoning change") }
                }
            }
            .frame(width: 363, height: 285)
        }
    }
}
