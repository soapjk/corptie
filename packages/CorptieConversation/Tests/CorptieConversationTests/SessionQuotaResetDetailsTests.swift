import CorptieClientCore
import Foundation
import SwiftUI
import Testing
@testable import CorptieConversation
#if os(macOS)
import AppKit
#endif

@Suite struct SessionQuotaResetDetailsTests {
    @Test func quotaButtonTitleAndUsageHintFollowTheSameLanguage() throws {
        let data = Data("""
        {"id":"account","name":"Team","current":true,"state":"ready","usage":{"rateLimits":{
          "primary":{"usedPercent":55,"windowDurationMins":300,"resetsAt":11800},
          "secondary":{"usedPercent":100,"windowDurationMins":10080,"resetsAt":302800}
        }}}
        """.utf8)
        let account = try JSONDecoder().decode(ProviderQuotaOverview.Account.self, from: data)
        let windows = ProviderQuotaWindow.windows(account)
        try #require(windows.count == 2)
        let english = ConversationStrings(locale: Locale(identifier: "en"))
        let chinese = ConversationStrings(locale: Locale(identifier: "zh-Hans"))
        let now = Date(timeIntervalSince1970: 1000)
        #expect(windows[0].notice(at: now, localize: english.callAsFunction) == "Weekly limit exhausted")
        #expect(windows[0].notice(at: now, localize: chinese.callAsFunction) == "周限额已用完")
        #expect(windows[1].localizedTitle(english.callAsFunction) == "5 h")
        #expect(windows[1].localizedTitle(chinese.callAsFunction) == "5 小时")
        #expect(windows[1].notice(at: now, localize: english.callAsFunction) == "5 h usage is ahead by 15 percentage points")
    }


    #if os(macOS)
    @MainActor @Test func quotaColorsTrackRemainingIndependentlyOfTime() {
        for scheme in [ColorScheme.light, .dark] {
            let colors = [0, 20, 35, 50, 75, 100].map { ProviderQuotaColor.color(Double($0), scheme: scheme) }
            #expect(colors[0] == colors[1])
            #expect(Set(colors).count == 5)
            let mid = ProviderQuotaColor.color(60, scheme: scheme)
            #expect(mid != colors[3] && mid != colors[4])
            #expect(SessionUsageItem.quota(remainingPercent: 60, scheme: scheme).color == mid)
        }
    }

    @MainActor @Test func fixedPopoverHasIdenticalSizeInEveryRefreshState() {
        var sizes: [CGSize] = []
        for state in [SessionQuotaResetDetails.Verification.loading, .idle, .failed] {
            let view = SessionQuotaResetDetails(verification: state, loadingText: "正在刷新",
                failureText: "刷新失败", resetText: "套餐重置：10月8日 10:30",
                bankedText: "已存额度重置：剩余 3 次", expiryText: "过期时间：10月9日 10:30",
                refreshedText: "已刷新", fixedWidth: 280, rowHeight: 16)
            let host = NSHostingView(rootView: view)
            sizes.append(host.fittingSize)
        }
        #expect(sizes.count == 3)
        #expect(sizes.allSatisfy { abs($0.width - 280) < 1 && abs($0.height - 105) < 1 })
    }
    #endif
}
