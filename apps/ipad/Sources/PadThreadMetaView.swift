import SwiftUI
import CorptieClientCore
import CorptieConversation

private struct OpenProviderQuotaKey: EnvironmentKey {
    static let defaultValue: @MainActor @Sendable (ProviderQuotaDestination) -> Void = { _ in }
}

extension EnvironmentValues {
    var openProviderQuota: @MainActor @Sendable (ProviderQuotaDestination) -> Void {
        get { self[OpenProviderQuotaKey.self] }
        set { self[OpenProviderQuotaKey.self] = newValue }
    }
}

/// Session readiness and execution state in the mobile header.
struct PadThreadMetaView: View {
    let executionStatus: String?
    let activity: String?
    let capabilities: ClientSessionCapabilities?
    var queuePaused = false

    private var isReady: Bool {
        // Older hosts do not project readiness; treat their sessions as ready like the desktop did.
        capabilities?.readiness != "not_ready"
    }

    var body: some View {
        let reason = capabilities?.notReadyReason
        ConversationHeaderStatusRow(
            isReady: isReady,
            readinessTitle: SessionReadinessPresentation.title(code: reason?.code),
            readinessMessage: SessionReadinessPresentation.message(code: reason?.code, fallback: reason?.message),
            readinessCode: reason?.code,
            executionState: SessionExecutionState(executionStatus: executionStatus),
            activity: activity, queuePaused: queuePaused
        )
    }
}

/// Keep usage updates independent of the editor and its send controls.
struct PadComposerUsage: View {
    let connection: PadConnection
    let workspace: PadWorkspace
    let sessionID: String
    let compact: Bool

    var body: some View {
        if workspace.selection == sessionID, let usage = workspace.selectedSessionUsage {
            PadUsageBar(usage: usage, compact: compact, hostID: connection.serverID) {
                await workspace.refreshFreshAccountUsage(connection, sessionID: sessionID)
            }
            .id(sessionID)
        }
    }
}

private struct PadUsageBar: View {
    @Environment(\.openProviderQuota) private var openQuota
    @Environment(\.colorScheme) private var scheme
    let usage: ClientSessionUsage
    let compact: Bool
    let hostID: String?
    let refreshAccount: () async -> ClientSessionUsage?
    @State private var isResetNoticePresented = false
    @State private var verification: SessionQuotaResetDetails.Verification = .idle
    @State private var refreshedCredits: ClientSessionUsage.RateLimitResetCredits?

    private var quota: (window: SessionUsagePolicy.Window, remaining: Double)? {
        guard let account = usage.account else { return nil }
        let shared = SessionUsagePolicy.Account(
            provider: account.provider, model: account.model,
            rateLimits: account.rateLimits.map(Self.snapshot),
            rateLimitsByLimitId: account.rateLimitsByLimitId?.mapValues(Self.snapshot))
        guard let window = SessionUsagePolicy.preferredRateLimitWindow(shared),
              let remaining = SessionUsagePolicy.remainingRateLimitPercent(window) else { return nil }
        return (window, remaining)
    }

    var body: some View {
        HStack(alignment: .center, spacing: compact ? 3 : 10) {
            if let context = usage.context?.displayValues {
                ConversationComposerUsageSlot(compact: compact) {
                    SessionUsageItem.context(used: context.used, percent: context.percent, compact: compact)
                }
                .accessibilityLabel("Context: \(SessionUsagePolicy.exactTokens(context.used)) / \(SessionUsagePolicy.exactTokens(context.window)) · \(SessionUsagePolicy.percent(context.percent, maximumFractionDigits: 2))% used")
                .accessibilityIdentifier("conversation-usage-context")
            }
            if let quota {
                // Quota details are supported by the usage data, not a Provider identifier.
                Button(action: presentQuotaDetails) {
                    quotaSlot(remaining: quota.remaining).contentShape(Rectangle())
                }
                .buttonStyle(.corptieInline)
                .conversationCard(isPresented: $isResetNoticePresented, above: true) {
                    resetNoticePopover(window: quota.window)
                }
                .task(id: isResetNoticePresented) {
                    guard isResetNoticePresented else {
                        verification = .idle
                        refreshedCredits = nil
                        return
                    }
                    verification = .loading
                    let refreshed = await refreshAccount()
                    guard !Task.isCancelled else { return }
                    if let refreshed, let account = refreshed.account {
                        refreshedCredits = account.rateLimitResetCredits
                        verification = .idle
                    } else {
                        verification = .failed
                    }
                }
                .accessibilityLabel(quotaAccessibilityLabel(remaining: quota.remaining))
                .accessibilityHint("查看额度详情")
                .accessibilityIdentifier("conversation-usage-quota")
            }
        }
        .font(.system(size: compact ? 10 : 11, weight: .semibold))
        .lineLimit(1)
    }

    private func quotaSlot(remaining: Double) -> some View {
        ConversationComposerUsageSlot(compact: compact) {
            SessionUsageItem(
                icon: "bolt.fill",
                value: "\(SessionUsagePolicy.percent(remaining))%",
                progress: remaining / 100,
                color: ProviderQuotaColor.color(remaining, scheme: scheme),
                compact: compact, caption: .quota)
        }
    }

    private func presentQuotaDetails() {
        verification = .loading
        isResetNoticePresented = true
    }

    private func quotaAccessibilityLabel(remaining: Double) -> String {
        "\(SessionUsagePolicy.quotaLabel(provider: usage.account?.provider)): \(SessionUsagePolicy.percent(remaining, maximumFractionDigits: 2))% remaining"
    }

    private func resetNoticePopover(window: SessionUsagePolicy.Window) -> some View {
        let credits = refreshedCredits ?? usage.account?.rateLimitResetCredits
        let expirationDates = (credits?.credits ?? [])
            .filter { $0.status == "available" }
            .compactMap(\.expiresAt)
            .filter { $0.isFinite && $0 > Date.now.timeIntervalSince1970 }
            .map(Date.init(timeIntervalSince1970:))
            .sorted()
        let formattedDate: (Date) -> String = { $0.formatted(date: .abbreviated, time: .shortened) }
        let resetDate = window.resetsAt.map { formattedDate(Date(timeIntervalSince1970: $0)) } ?? "未提供"
        return SessionQuotaResetDetails(
            verification: verification,
            loadingText: "正在刷新",
            failureText: "刷新失败",
            resetText: "套餐重置：\(resetDate)",
            bankedText: credits?.availableCount.map { "已存额度重置：剩余 \(max(0, $0)) 次" }
                ?? "已存额度重置：暂不可用",
            expiryText: (credits?.availableCount ?? 0) > 0
                ? expirationDates.first.map { "最早过期：\(formattedDate($0))" } ?? "已存额度重置的过期时间暂不可用"
                : "过期时间：暂无可用额度重置",
            expiryHelp: expirationDates.map(formattedDate).joined(separator: "\n"),
            refreshedText: "已刷新", fixedWidth: 280, rowHeight: 16, onOpenOverview: {
                isResetNoticePresented = false
                openQuota(.init(hostID: hostID, providerID: usage.account?.provider))
            }
        )
        .accessibilityIdentifier("conversation-usage-quota-details")
    }

    private static func snapshot(_ limit: ClientSessionUsage.RateLimit) -> SessionUsagePolicy.Snapshot {
        .init(limitName: limit.limitName, primary: limit.primary.map(window), secondary: limit.secondary.map(window))
    }

    private static func window(_ value: ClientSessionUsage.Window) -> SessionUsagePolicy.Window {
        .init(usedPercent: value.usedPercent, windowDurationMins: value.windowDurationMins, resetsAt: value.resetsAt)
    }
}
