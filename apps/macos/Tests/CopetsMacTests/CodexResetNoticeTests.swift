import Foundation
import Testing
@testable import CorptieMac

struct CodexResetNoticeTests {
    @Test
    func acknowledgedFingerprintCannotSendASystemNotification() {
        #expect(!CodexResetNotificationPolicy.shouldNotify(
            fingerprint: "same-notice",
            acknowledgedFingerprint: "same-notice"
        ))
    }

    @Test
    func changedFingerprintCanPresentANewNotice() {
        #expect(CodexResetNotificationPolicy.shouldNotify(
            fingerprint: "new-notice",
            acknowledgedFingerprint: "old-notice"
        ))
    }

    @Test
    func chatUsageBarOffersAManualResetPopoverWithoutAutomaticPresentation() throws {
        let source = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/CopetsMac/Conversation/ConversationSupplementaryViews.swift")
        let contents = try String(contentsOf: source, encoding: .utf8)
        #expect(contents.contains("resetNoticePopover"))
        #expect(contents.contains("isResetNoticePresented.toggle()"))
        #expect(contents.contains("refreshFreshAccount(for: sessionID)"))
        #expect(contents.contains("displayedBankedResets(fallback:"))
        #expect(contents.contains("Banked resets could not be verified; showing the last known value."))
        #expect(contents.contains(".conversationCard(isPresented: $isResetNoticePresented, above: true)"))
        #expect(!contents.contains("scheduleResetNoticeIfNeeded"))
        #expect(!contents.contains("automaticPresentationDelay"))
        #expect(!contents.contains("if usage.account.provider"))
        #expect(contents.contains("if let refreshed {"))
        #expect(contents.contains("case ready(CodexRateLimitResetCredits?)"))
        let popover = try #require(contents.components(separatedBy: "private func resetNoticePopover(").dropFirst().first?
            .components(separatedBy: "private func formattedResetDate(").first)
        #expect(!popover.contains("Tibo forecast"))
        #expect(!popover.contains("openResetForecast"))
        #expect(!popover.contains(".frame(width:"))
        #expect(popover.contains(".fixedSize(horizontal: true, vertical: true)"))
    }

    @Test
    func mobileQuotaPopoverAlsoUsesUsageDataInsteadOfProviderNames() throws {
        let source = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("ipad/Sources/PadThreadMetaView.swift")
        let contents = try String(contentsOf: source, encoding: .utf8)
        #expect(contents.contains("if let quota {"))
        #expect(contents.contains("Button(action: presentQuotaDetails)"))
        #expect(contents.contains("openQuota(.init(hostID: hostID, providerID: usage.account?.provider))"))
        #expect(contents.contains(".buttonStyle(.corptieInline)"))
        #expect(contents.contains("isResetNoticePresented = true"))
        #expect(contents.contains(".conversationCard(isPresented: $isResetNoticePresented, mobileAlignment: .bottom)"))
        #expect(!contents.contains("usage.route?.providerId =="))
        #expect(!contents.contains("usage.account?.provider =="))
        #expect(contents.contains("if let refreshed, let account = refreshed.account"))
    }

    @Test
    func bankedResetCreditsDecodeAndIgnoreRedeemedOrExpiredDates() throws {
        let json = """
        {
          "available": true,
          "provider": "codex",
          "rateLimitResetCredits": {
            "availableCount": 2,
            "credits": [
              {"id":"one","status":"available","expiresAt":2100000000},
              {"id":"two","status":"available","expiresAt":2200000000},
              {"id":"used","status":"redeemed","expiresAt":2300000000},
              {"id":"expired","status":"available","expiresAt":1500000000}
            ]
          }
        }
        """
        let account = try JSONDecoder().decode(CodexAccountUsage.self, from: Data(json.utf8))
        let resets = try #require(account.rateLimitResetCredits)
        #expect(resets.availableCount == 2)
        #expect(resets.availableExpirationDates(now: Date(timeIntervalSince1970: 2000000000)) == [
            Date(timeIntervalSince1970: 2100000000),
            Date(timeIntervalSince1970: 2200000000)
        ])
    }

    @Test(arguments: ["codex", "codex-app-server", "claude", "future-provider"])
    func planQuotaUsesTheLongestAvailableRateLimitWindow(provider: String) {
        let account = CodexAccountUsage(
            available: true,
            provider: provider,
            model: nil,
            rateLimits: CodexRateLimitSnapshot(
                limitId: "codex",
                limitName: nil,
                primary: CodexRateLimitWindow(usedPercent: 50, windowDurationMins: 300, resetsAt: 100),
                secondary: CodexRateLimitWindow(usedPercent: 20, windowDurationMins: 10_080, resetsAt: 200)
            ),
            rateLimitsByLimitId: nil
        )
        #expect(SessionUsagePresentation.preferredRateLimitWindow(account)?.windowDurationMins == 10_080)
    }

    @Test
    func planQuotaCanUseASecondaryOnlyWindow() {
        let account = CodexAccountUsage(
            available: true,
            provider: "codex",
            model: nil,
            rateLimits: CodexRateLimitSnapshot(
                limitId: "codex",
                limitName: nil,
                primary: nil,
                secondary: CodexRateLimitWindow(usedPercent: 20, windowDurationMins: 10_080, resetsAt: 200)
            ),
            rateLimitsByLimitId: nil
        )
        #expect(SessionUsagePresentation.preferredRateLimitWindow(account)?.resetsAt == 200)
    }

    @Test(arguments: [
        (used: 0.0, remaining: 100.0),
        (used: 100.0, remaining: 0.0),
        (used: 12.345, remaining: 87.655),
        (used: 125.0, remaining: 0.0)
    ])
    func planQuotaCalculatesFiniteRemainingPercentage(
        used: Double,
        remaining: Double
    ) {
        let window = CodexRateLimitWindow(
            usedPercent: used,
            windowDurationMins: 10_080,
            resetsAt: nil
        )
        #expect(SessionUsagePresentation.remainingRateLimitPercent(window) == remaining)
    }

    @Test(arguments: [nil, -.infinity, .infinity, .nan, -0.1] as [Double?])
    func planQuotaRejectsMissingOrInvalidPercentage(used: Double?) {
        let window = CodexRateLimitWindow(
            usedPercent: used,
            windowDurationMins: 10_080,
            resetsAt: nil
        )
        #expect(SessionUsagePresentation.remainingRateLimitPercent(window) == nil)
    }

    @Test
    func planQuotaDoesNotUseAnotherModelsZeroUsageBucket() {
        let canonical = CodexRateLimitSnapshot(
            limitId: "codex",
            limitName: nil,
            primary: CodexRateLimitWindow(usedPercent: 16, windowDurationMins: 10_080, resetsAt: 100),
            secondary: nil
        )
        let spark = CodexRateLimitSnapshot(
            limitId: "codex_bengalfox",
            limitName: "GPT-5.3-Codex-Spark",
            primary: CodexRateLimitWindow(usedPercent: 0, windowDurationMins: 300, resetsAt: 200),
            secondary: CodexRateLimitWindow(usedPercent: 0, windowDurationMins: 10_080, resetsAt: 300)
        )
        let account = CodexAccountUsage(
            available: true,
            provider: "codex",
            model: "gpt-5.6-sol",
            rateLimits: canonical,
            rateLimitsByLimitId: ["codex": canonical, "codex_bengalfox": spark]
        )

        #expect(SessionUsagePresentation.preferredRateLimitWindow(account)?.usedPercent == 16)
    }

    @Test
    func planQuotaUsesTheMatchingModelScopedBucket() {
        let canonical = CodexRateLimitSnapshot(
            limitId: "codex",
            limitName: nil,
            primary: CodexRateLimitWindow(usedPercent: 16, windowDurationMins: 10_080, resetsAt: 100),
            secondary: nil
        )
        let spark = CodexRateLimitSnapshot(
            limitId: "codex_bengalfox",
            limitName: "GPT-5.3-Codex-Spark",
            primary: CodexRateLimitWindow(usedPercent: 7, windowDurationMins: 300, resetsAt: 200),
            secondary: CodexRateLimitWindow(usedPercent: 9, windowDurationMins: 10_080, resetsAt: 300)
        )
        let account = CodexAccountUsage(
            available: true,
            provider: "codex",
            model: "gpt-5.3-codex-spark",
            rateLimits: canonical,
            rateLimitsByLimitId: ["codex": canonical, "codex_bengalfox": spark]
        )

        #expect(SessionUsagePresentation.preferredRateLimitWindow(account)?.usedPercent == 9)
    }

    @Test
    func fingerprintChangesWhenTheOfficialResetChanges() {
        let first = CodexResetNoticeIdentity.fingerprint(
            provider: "codex",
            window: CodexRateLimitWindow(usedPercent: 20, windowDurationMins: 10_080, resetsAt: 100),
            forecast: nil
        )
        let second = CodexResetNoticeIdentity.fingerprint(
            provider: "codex",
            window: CodexRateLimitWindow(usedPercent: 20, windowDurationMins: 10_080, resetsAt: 200),
            forecast: nil
        )
        #expect(first != second)
    }

    @Test
    func fingerprintIgnoresChangingQuotaPercentage() {
        let first = CodexResetNoticeIdentity.fingerprint(
            provider: "codex",
            window: CodexRateLimitWindow(usedPercent: 20, windowDurationMins: 10_080, resetsAt: 100),
            forecast: nil
        )
        let second = CodexResetNoticeIdentity.fingerprint(
            provider: "codex",
            window: CodexRateLimitWindow(usedPercent: 90, windowDurationMins: 10_080, resetsAt: 100),
            forecast: nil
        )
        #expect(first == second)
    }

    @Test
    func fingerprintChangesWhenTiboForecastChanges() {
        let window = CodexRateLimitWindow(usedPercent: 20, windowDurationMins: 10_080, resetsAt: 100)
        let first = CodexResetNoticeIdentity.fingerprint(
            provider: "codex",
            window: window,
            forecast: CodexResetForecast(
                postId: "one",
                text: "will reset",
                url: nil,
                publishedAt: "2026-08-11T00:00:00Z",
                estimateLabel: "预计未来几小时内",
                expiresAt: "2026-08-11T08:00:00Z"
            )
        )
        let second = CodexResetNoticeIdentity.fingerprint(
            provider: "codex",
            window: window,
            forecast: CodexResetForecast(
                postId: "two",
                text: "will reset soon",
                url: nil,
                publishedAt: "2026-08-11T01:00:00Z",
                estimateLabel: "预计未来1小时内",
                expiresAt: "2026-08-11T04:00:00Z"
            )
        )
        #expect(first != second)
    }

    @Test
    func resetTimeDriftWithinTheSameDayDoesNotCreateANewNotice() {
        let acknowledged = CodexResetNoticeIdentity.fingerprint(
            provider: "codex",
            window: CodexRateLimitWindow(usedPercent: 20, windowDurationMins: 10_080, resetsAt: resetTime(day: 20, hour: 1)),
            forecast: nil
        )!
        let current = CodexResetNoticeIdentity.fingerprint(
            provider: "codex",
            window: CodexRateLimitWindow(usedPercent: 25, windowDurationMins: 300, resetsAt: resetTime(day: 20, hour: 23)),
            forecast: nil
        )!
        #expect(!CodexResetNotificationPolicy.shouldNotify(
            fingerprint: current,
            acknowledgedFingerprints: [acknowledged]
        ))
    }

    @Test
    func resetDateChangeCreatesANewNotice() {
        let acknowledged = CodexResetNoticeIdentity.fingerprint(
            provider: "codex",
            window: CodexRateLimitWindow(usedPercent: 20, windowDurationMins: 10_080, resetsAt: resetTime(day: 20, hour: 23)),
            forecast: nil
        )!
        let current = CodexResetNoticeIdentity.fingerprint(
            provider: "codex",
            window: CodexRateLimitWindow(usedPercent: 20, windowDurationMins: 10_080, resetsAt: resetTime(day: 21, hour: 0)),
            forecast: nil
        )!
        #expect(CodexResetNotificationPolicy.shouldNotify(
            fingerprint: current,
            acknowledgedFingerprints: [acknowledged]
        ))
    }

    @Test
    func forecastExpiryDoesNotCreateANewActiveNotice() {
        let window = CodexRateLimitWindow(usedPercent: 20, windowDurationMins: 10_080, resetsAt: 100_000)
        let acknowledged = CodexResetNoticeIdentity.fingerprint(
            provider: "codex",
            window: window,
            forecast: forecast(postId: "one", text: "Codex limits will reset tomorrow")
        )!
        let current = CodexResetNoticeIdentity.fingerprint(provider: "codex", window: window, forecast: nil)!
        #expect(!CodexResetNotificationPolicy.shouldNotify(
            fingerprint: current,
            acknowledgedFingerprints: [acknowledged]
        ))
    }

    @Test
    func aChangedForecastPostCreatesANewNotice() {
        let window = CodexRateLimitWindow(usedPercent: 20, windowDurationMins: 10_080, resetsAt: 100_000)
        let acknowledged = CodexResetNoticeIdentity.fingerprint(
            provider: "codex",
            window: window,
            forecast: forecast(postId: "one", text: "Codex limits will reset tomorrow")
        )!
        let current = CodexResetNoticeIdentity.fingerprint(
            provider: "codex",
            window: window,
            forecast: forecast(postId: "two", text: "Codex limits will reset tonight")
        )!
        #expect(CodexResetNotificationPolicy.shouldNotify(
            fingerprint: current,
            acknowledgedFingerprints: [acknowledged]
        ))
    }

    @Test
    func anAcknowledgedSnapshotRemainsReadAfterABAToggling() {
        let a = "v=2|resetMinute=100|duration=10080|post=one|content=a"
        let b = "v=2|resetMinute=200|duration=10080|post=two|content=b"
        let encoded = CodexResetNoticeAcknowledgements.adding(
            a,
            to: CodexResetNoticeAcknowledgements.adding(b, to: "")
        )
        let acknowledgements = CodexResetNoticeAcknowledgements.decoded(encoded)
        #expect(acknowledgements.count == 2)
        #expect(!CodexResetNotificationPolicy.shouldNotify(
            fingerprint: a,
            acknowledgedFingerprints: acknowledgements
        ))
    }

    @Test
    func legacyAcknowledgementMigratesWithoutPresentingAgain() {
        let legacy = "reset=100000|duration=10080|post=one|estimate=soon|expires=tomorrow"
        let current = CodexResetNoticeIdentity.fingerprint(
            provider: "codex",
            window: CodexRateLimitWindow(usedPercent: 20, windowDurationMins: 10_080, resetsAt: 100_000),
            forecast: forecast(postId: "one", text: "Codex limits will reset tomorrow")
        )!
        #expect(!CodexResetNotificationPolicy.shouldNotify(
            fingerprint: current,
            acknowledgedFingerprints: CodexResetNoticeAcknowledgements.decoded("", legacy: legacy)
        ))
    }

    @Test @MainActor
    func acknowledgementIsImmediatelyVisibleThroughTheSharedDefaultsSource() {
        let suite = "CodexResetNoticeTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let fingerprint = "v=2|resetMinute=100|duration=10080|post=one|content=a"
        CodexResetNoticeAcknowledgements.record(fingerprint, in: defaults)
        #expect(CodexResetNoticeAcknowledgements.load(from: defaults) == [fingerprint])
        #expect(!CodexResetNotificationPolicy.shouldNotify(
            fingerprint: fingerprint,
            acknowledgedFingerprints: CodexResetNoticeAcknowledgements.load(from: defaults)
        ))
    }

    @Test @MainActor
    func identicalUsageSnapshotSendsExactlyOneSystemNotification() {
        let suite = "CodexResetSystemNotificationTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let client = BackendClient()
        var delivered: [CodexResetSystemNotification] = []
        let manager = CodexResetSystemNotificationManager(
            client: client,
            defaults: defaults,
            delivery: { delivered.append($0) }
        )
        let usage = usageSnapshot(forecast: forecast(postId: "one", text: "Codex limits will reset tomorrow"))

        manager.handle(usage)
        manager.handle(usage)

        #expect(delivered.count == 1)
        #expect(delivered[0].body.contains("Tibo"))
        #expect(delivered[0].body.contains("Codex limits will reset tomorrow"))
        #expect(CodexResetNoticeAcknowledgements.load(from: defaults) == [delivered[0].fingerprint])
    }

    @Test @MainActor
    func changedTiboPostSendsOneNewSystemNotification() {
        let suite = "CodexResetSystemNotificationTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let client = BackendClient()
        var delivered: [CodexResetSystemNotification] = []
        let manager = CodexResetSystemNotificationManager(
            client: client,
            defaults: defaults,
            delivery: { delivered.append($0) }
        )

        manager.handle(usageSnapshot(forecast: forecast(postId: "one", text: "reset tomorrow")))
        manager.handle(usageSnapshot(forecast: forecast(postId: "two", text: "reset tonight")))
        manager.handle(usageSnapshot(forecast: forecast(postId: "two", text: "reset tonight")))

        #expect(delivered.count == 2)
    }

    @Test @MainActor
    func systemNotificationIgnoresSameDayResetChangesButSendsOnDateChange() {
        let suite = "CodexResetSystemNotificationTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let client = BackendClient()
        var delivered: [CodexResetSystemNotification] = []
        let manager = CodexResetSystemNotificationManager(
            client: client,
            defaults: defaults,
            delivery: { delivered.append($0) }
        )

        manager.handle(usageSnapshot(forecast: nil, resetsAt: resetTime(day: 20, hour: 1)))
        manager.handle(usageSnapshot(forecast: nil, resetsAt: resetTime(day: 20, hour: 23)))
        manager.handle(usageSnapshot(forecast: nil, resetsAt: resetTime(day: 21, hour: 0)))

        #expect(delivered.count == 2)
    }

    @Test
    func ClaudeDoesNotCreateACodexResetNotice() {
        #expect(CodexResetNoticeIdentity.fingerprint(
            provider: "claude",
            window: CodexRateLimitWindow(usedPercent: 20, windowDurationMins: 300, resetsAt: 100),
            forecast: nil
        ) == nil)
    }

    private func forecast(postId: String, text: String) -> CodexResetForecast {
        CodexResetForecast(
            postId: postId,
            text: text,
            url: nil,
            publishedAt: "2026-08-11T00:00:00Z",
            estimateLabel: "预计明天",
            expiresAt: "2026-08-13T00:00:00Z"
        )
    }

    private func resetTime(day: Int, hour: Int) -> Double {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = .autoupdatingCurrent
        return calendar.date(from: DateComponents(
            year: 2026,
            month: 8,
            day: day,
            hour: hour
        ))!.timeIntervalSince1970
    }

    private func usageSnapshot(
        forecast: CodexResetForecast?,
        resetsAt: Double = 200_000
    ) -> SessionUsageResponse {
        SessionUsageResponse(
            account: CodexAccountUsage(
                available: true,
                provider: "codex",
                model: nil,
                rateLimits: CodexRateLimitSnapshot(
                    limitId: "codex",
                    limitName: nil,
                    primary: nil,
                    secondary: CodexRateLimitWindow(
                        usedPercent: 20,
                        windowDurationMins: 10_080,
                        resetsAt: resetsAt
                    )
                ),
                rateLimitsByLimitId: nil
            ),
            context: nil,
            resetForecast: CodexResetForecastSnapshot(
                forecast: forecast,
                checkedAt: nil,
                sourceHealthy: true,
                sourceError: nil,
                sourceUrl: nil
            )
        )
    }
}
