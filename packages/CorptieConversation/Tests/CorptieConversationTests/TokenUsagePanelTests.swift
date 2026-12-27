import CorptieClientCore
import Foundation
import SwiftUI
import Testing
@testable import CorptieConversation
#if os(macOS)
import AppKit
#endif

@MainActor @Suite(.serialized)
struct TokenUsagePanelTests {
    private let sample = Data(#"""
        {"schemaVersion":1,"serverId":"device","days":1,"asOfMs":1798230300000,"sinceMs":1798128000000,
         "timeZone":"Asia/Shanghai","status":"ready","buckets":[
         {"startMs":1798214400000,"label":"00:00","engines":[
            {"providerId":"codex-app-server","turns":1,"measured":1,"total":600,"input":500,"output":100,
             "cacheRead":300,"cacheWrite":80,"thought":40},
            {"providerId":"openclacky","turns":1,"measured":0,"total":null}]},
         {"startMs":1798218000000,"label":"01:00","engines":[]},
         {"startMs":1798221600000,"label":"02:00","engines":[
            {"providerId":"claude-sdk","turns":1,"measured":1,"total":250,"input":100,"output":150},
            {"providerId":"antigravity","turns":1,"measured":1,"total":50}]},
         {"startMs":1798225200000,"label":"03:00","engines":[
            {"providerId":"codex-app-server","turns":1,"measured":1,"total":0,"input":0,"output":0}]},
         {"startMs":1798228800000,"label":"04:00","engines":[
            {"providerId":"codex-app-server","turns":1,"measured":1,"total":400,"input":200,"output":200}]}]}
        """#.utf8)

    @Test func periodsKeepMissingValuesDistinctAndRescaleEachMetric() throws {
        let data = TokenUsageData(try JSONDecoder().decode(TokenUsageReport.self, from: sample))
        #expect(data.range.summary.total == 1_300)
        #expect(data.range.summary.input == nil)
        #expect(data.range.summary.measured == 5)
        #expect(data.range.average == 260)
        #expect(data.range.engines.map(\.id) == ["codex-app-server", "claude-sdk", "antigravity", "openclacky"])
        #expect(data.range.engines.first?.summary.total == 1_000)
        #expect(data.slots[0].average == 600)
        #expect(data.slots[1].average == nil)
        #expect(data.slots[2].summary.input == nil)
        #expect(data.slots[3].average == 0)
        #expect(UsageMetric.input.components(data.slots[0].summary).map(\.1) == [300, 80, 120])
        #expect(UsageMetric.output.components(data.slots[0].summary).map(\.1) == [40, 60])
        #expect(UsageMetric.input.components(data.slots[2].summary).isEmpty)
        #expect(data.trend(.total).peak == 0)
        #expect(data.trend(.output).peak == 4)
        #expect(data.trend(.output).step < data.trend(.total).step)
    }

    @Test func requestIdentityTracksDevicePrincipalTransportRangeAndRefresh() {
        let access = UUID(), transport = UUID()
        func key(_ id: String, _ grant: UUID, _ generation: UUID, _ period: TokenUsagePeriod, _ revision: Int) -> TokenUsageRequest {
            let host = ProviderSettingsHost(id: id, name: "Mac", principalID: grant) { throw CancellationError() }
            return TokenUsageRequest(host: host, connectionID: generation, period: period, revision: revision)
        }
        let base = key("a", access, transport, .today, 0)
        #expect(base == key("a", access, transport, .today, 0))
        #expect(base != key("b", access, transport, .today, 0))
        #expect(base != key("a", UUID(), transport, .today, 0))
        #expect(base != key("a", access, UUID(), .today, 0))
        #expect(base != key("a", access, transport, .week, 0))
        #expect(base != key("a", access, transport, .today, 1))
    }

    #if os(macOS)
    @Test func phoneKeepsTheSameDevicePickerAcrossEngineQuotaAndUsageRoundTrips() async throws {
        _ = NSApplication.shared
        let endpoint = try BackendEndpoint(URL(string: "https://host.example")!)
        let report = sample
        let transport = BackendTransport(endpoint: endpoint, data: { request in
            let url = try #require(request.url)
            let bytes: Data
            switch url.lastPathComponent {
            case "engines": bytes = Data(#"{"serverId":"device","engines":[]}"#.utf8)
            case "quotas": bytes = Data(#"{"serverId":"device","groups":[]}"#.utf8)
            default:
                #expect(url.path.hasSuffix("/token-usage/1"))
                bytes = report
            }
            return (bytes, try #require(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)))
        }, bytes: { _ in throw CancellationError() })
        let model = ProviderSettingsState()
        model.install([ProviderSettingsHost(id: "device", name: "brotao", expectedServer: "device") { transport }])
        func panel(_ usage: Bool) -> some View {
            ProviderSettingsPanel(model: model, active: true, showsUsage: usage, brand: { _, name in
                Text(name)
            }) { _ in EmptyView() }
            .environment(\.phoneProviderSettings, true)
            .environment(\.accessibilityEnabled, true)
            .environment(\.locale, Locale(identifier: "zh-Hans"))
        }
        let view = NSHostingView(rootView: panel(false))
        let window = NSWindow(contentRect: NSRect(x: -10000, y: -10000, width: 361, height: 750),
                              styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = view
        window.orderBack(nil)
        defer { window.contentView = nil; window.close() }
        for width: CGFloat in [361, 288] {
            window.setContentSize(NSSize(width: width, height: 750))
            var original: NSObject?
            var originalFrame: NSRect?
            for section: ProviderSettingsState.Section? in [.engines, .quotas, nil, .quotas, .engines] {
                if let section, model.section != section { model.show(section) }
                view.rootView = panel(section == nil)
                view.layoutSubtreeIfNeeded()
                _ = view.accessibilityChildrenInNavigationOrder()
                try await Task.sleep(for: .milliseconds(70))
                view.layoutSubtreeIfNeeded()
                let controls = conversationTestControls(view)
                let pickers = controls.filter { $0.identifier == "settings.provider.host" && $0.role == .button }
                try #require(pickers.count == 1, "Toolbar at \(width): \(controls.map { $0.identifier ?? $0.text })")
                let picker = try #require(pickers.first)
                #expect(model.host?.id == "device")
                #expect(picker.text.contains("brotao"))
                let frame = try #require((picker.element as AnyObject).accessibilityFrame?())
                #expect(frame.width > 0 && frame.height >= 44)
                if let original, let originalFrame {
                    #expect(picker.element === original)
                    #expect(frame == originalFrame)
                } else {
                    original = picker.element
                    originalFrame = frame
                }
            }
        }
    }

    @Test func sharedPanelLoadsOnlyVisibleUsageAndFitsBothWidths() async throws {
        _ = NSApplication.shared
        let endpoint = try BackendEndpoint(URL(string: "https://host.example")!)
        let bytes = sample
        let transport = BackendTransport(endpoint: endpoint, data: { request in
            let url = try #require(request.url)
            #expect(url.path == "/client/v1/provider-settings/token-usage/1")
            return (bytes, try #require(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)))
        }, bytes: { _ in throw ClientConnectionError.invalidResponse })
        let model = ProviderSettingsState()
        var reads = 0
        model.install([ProviderSettingsHost(id: "device", name: "示例设备", expectedServer: "device") {
            reads += 1
            return transport
        }])
        func panel(_ usage: Bool, dark: Bool = false) -> some View {
            ProviderSettingsPanel(model: model, active: usage, showsUsage: usage, brand: { _, name in
                Label(name, systemImage: "cpu")
            }) { _ in EmptyView() }
            .padding(20).background(dark ? Color.black : Color.white)
            .environment(\.locale, Locale(identifier: "zh-Hans"))
            .environment(\.colorScheme, dark ? .dark : .light)
        }
        let view = NSHostingView(rootView: panel(true))
        let window = NSWindow(contentRect: NSRect(x: -10000, y: -10000, width: 1000, height: 1050),
                              styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = view
        window.orderBack(nil)
        defer { window.contentView = nil; window.close() }
        for width: CGFloat in [1000, 396, 1000] {
            window.setContentSize(NSSize(width: width, height: 1050))
            view.rootView = panel(true, dark: width < 500)
            view.layoutSubtreeIfNeeded()
            try await Task.sleep(for: .milliseconds(70))
            view.layoutSubtreeIfNeeded()
            #expect(view.fittingSize.width <= width)
        }
        #expect(reads == 1)
        if let path = ProcessInfo.processInfo.environment["CORPTIE_USAGE_PREVIEW"] {
            let bitmap = try #require(view.bitmapImageRepForCachingDisplay(in: view.bounds))
            view.cacheDisplay(in: view.bounds, to: bitmap)
            try #require(bitmap.representation(using: .png, properties: [:])).write(to: URL(fileURLWithPath: path))
        }
        view.rootView = panel(false)
        view.layoutSubtreeIfNeeded()
        model.show(.quotas)
        try await Task.sleep(for: .milliseconds(50))
        #expect(reads == 1)
        view.rootView = panel(true)
        view.layoutSubtreeIfNeeded()
        try await Task.sleep(for: .milliseconds(70))
        #expect(model.host?.id == "device")
        #expect(reads == 2)
    }
    #endif
}
