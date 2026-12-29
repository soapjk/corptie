import CorptieClientCore
import SwiftUI
import Testing
@testable import CorptieConversation
#if os(macOS)
import AppKit
#endif

@MainActor @Suite(.serialized)
struct CreationComposerUsageTests {
    typealias State = CreationComposerUsage.LoadState

    @Test func failedRefreshKeepsTheSelectedModelsSavedWindowAndCredits() throws {
        let data = Data(#"""
        {"accountFresh":false,"accountLoadFailed":true,"context":null,"account":{
          "available":true,"provider":"codex-app-server","model":"gpt-6.3-astra",
          "rateLimits":{"primary":{"usedPercent":40,"windowDurationMins":10080}},
          "rateLimitsByLimitId":{
            "astra":{"limitName":"Astra","primary":{"usedPercent":100,"windowDurationMins":300,"resetsAt":2010000000}},
            "other":{"limitName":"Other","primary":{"usedPercent":0,"windowDurationMins":10080}}
          },"rateLimitResetCredits":{"availableCount":2}}}
        """#.utf8)
        let result = try JSONDecoder().decode(ClientHostSessionUsage.self, from: data)
        #expect(State(result) == .recorded(remaining: 0, reset: 2010000000,
            credits: .init(availableCount: 2, credits: nil), refreshFailed: true))
        #expect(State(result.matching(provider: "codex-app-server", model: "other")) == .empty)
    }

    @Test func missingQuotaIsDistinctFromAFailedReadAndZeroRemaining() {
        func state(_ used: Double?, available: Bool = true, failed: Bool) -> State {
            let window = ClientHostRateWindow(usedPercent: used, windowDurationMins: 10080, resetsAt: nil)
            let account = ClientHostAccountUsage(available: available, provider: "codex-app-server", model: nil,
                rateLimits: .init(limitId: nil, limitName: nil, primary: window, secondary: nil), rateLimitsByLimitId: [:])
            return State(.init(account: account, context: nil, accountFresh: false, accountLoadFailed: failed))
        }
        #expect(State(nil) == .empty)
        #expect(state(nil, failed: false) == .empty)
        #expect(state(nil, failed: true) == .failed)
        #expect(state(-1, failed: true) == .failed)
        #expect(state(50, available: false, failed: true) == .failed)
        #expect(state(0, failed: false) == .recorded(remaining: 100, reset: nil, credits: nil, refreshFailed: false))
    }

    #if os(macOS)
    @Test func retryReadsOnceAndSwitchingModelsClearsTheCachedWarning() async throws {
        _ = NSApplication.shared
        var reads = 0
        func draft(_ model: String, scheme: ColorScheme = .light, supported: Bool = true) -> some View {
            CreationComposerUsage(supported: supported, read: {
                reads += 1
                if reads == 1 { throw URLError(.notConnectedToInternet) }
                let cached = model == "a"
                let window = ClientHostRateWindow(usedPercent: cached ? 35 : 10, windowDurationMins: 10080, resetsAt: nil)
                let account = ClientHostAccountUsage(available: true, provider: "codex-app-server", model: model,
                    rateLimits: .init(limitId: nil, limitName: nil, primary: window, secondary: nil), rateLimitsByLimitId: nil)
                return .init(account: account, context: nil, accountLoadFailed: cached)
            }, open: {})
            .id(model)
            .environment(\.locale, Locale(identifier: "zh-Hans"))
            .environment(\.colorScheme, scheme)
            .environment(\.accessibilityEnabled, true)
            .transaction { $0.disablesAnimations = true }
        }
        let host = NSHostingView(rootView: draft("a"))
        let window = NSWindow(contentRect: .init(x: 0, y: 0, width: 128, height: 40),
                              styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.alphaValue = 0
        window.contentView = host
        window.orderBack(nil)
        defer { window.contentView = nil; window.close() }
        func controls() async throws -> [ConversationTestControl] {
            host.layoutSubtreeIfNeeded()
            try await Task.sleep(for: .milliseconds(80))
            host.layoutSubtreeIfNeeded()
            return conversationTestControls(host)
        }
        let retry = try #require(try await controls().first { $0.identifier == "conversation-usage-quota-retry" })
        #expect(reads == 1)
        let button: AnyObject = retry.element
        try #require(button.accessibilityPerformPress?() == true)
        let recorded = try #require(try await controls().first { $0.identifier == "conversation-usage-quota" })
        #expect(recorded.text.contains("65%"))
        #expect(recorded.help?.contains("上次记录") == true)
        #expect(host.fittingSize.height == ComposerShellMetrics.usageSlotHeight)
        #expect(host.fittingSize.width <= 64)
        host.rootView = draft("a", scheme: .dark)
        let dark = try await controls()
        #expect(dark.contains { $0.text.contains("65%") })
        #expect(reads == 2)
        host.rootView = draft("b")
        let fresh = try #require(try await controls().first { $0.identifier == "conversation-usage-quota" })
        #expect(fresh.text.contains("90%"))
        #expect(fresh.help == "最近记录的额度")
        host.rootView = draft("unsupported", supported: false)
        let unavailable = try await controls()
        #expect(!unavailable.contains { $0.role == .button })
        #expect(reads == 3)
    }
    #endif
}
