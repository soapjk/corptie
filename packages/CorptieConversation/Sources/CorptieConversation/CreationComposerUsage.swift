import SwiftUI
import CorptieClientCore

public extension ClientHostRateWindow {
    var shared: SessionUsagePolicy.Window {
        .init(usedPercent: usedPercent, windowDurationMins: windowDurationMins, resetsAt: resetsAt)
    }
}

private extension ClientHostRateLimit {
    var shared: SessionUsagePolicy.Snapshot {
        .init(limitName: limitName, primary: primary?.shared, secondary: secondary?.shared)
    }
}

public extension ClientHostAccountUsage {
    var shared: SessionUsagePolicy.Account {
        .init(provider: provider, model: model, rateLimits: rateLimits?.shared,
              rateLimitsByLimitId: rateLimitsByLimitId?.mapValues(\.shared))
    }
}

/// Read the target's saved quota once for each selected model. A creation
/// draft has no context usage and never refreshes a provider account.
public struct CreationComposerUsage: View {
    let supported: Bool
    let read: @MainActor () async throws -> ClientHostSessionUsage?
    let open: () -> Void
    @State private var account: ClientHostAccountUsage?
    @State private var loading = true
    @State private var failed = false
    @State private var presented = false
    @Environment(\.colorScheme) private var scheme
    @Environment(\.locale) private var locale

    public init(supported: Bool, read: @escaping @MainActor () async throws -> ClientHostSessionUsage?,
                open: @escaping () -> Void) {
        self.supported = supported
        self.read = read
        self.open = open
    }

    public var body: some View {
        Group {
            if !supported { Text("额度不可用", bundle: .module) }
            else if loading { ProgressView().controlSize(.small) }
            else if failed { Text("额度加载失败", bundle: .module) }
            else if let account, let window = SessionUsagePolicy.preferredRateLimitWindow(account.shared),
                    let remaining = SessionUsagePolicy.remainingRateLimitPercent(window) {
                Button { presented = true } label: {
                    ConversationComposerUsageSlot {
                        SessionUsageItem.quota(remainingPercent: remaining, scheme: scheme)
                    }
                }
                .buttonStyle(.corptieInline)
                .help(Text("最近记录的额度", bundle: .module))
                .accessibilityLabel(Text("最近记录的额度", bundle: .module))
                .accessibilityValue("\(SessionUsagePolicy.percent(remaining, maximumFractionDigits: 2))%")
                .accessibilityIdentifier("conversation-usage-quota")
                .conversationCard(isPresented: $presented, above: true, mobileAlignment: .bottom) {
                    details(account, reset: window.resetsAt)
                }
            }
        }
        .font(.system(size: 10, weight: .semibold)).foregroundStyle(.secondary).lineLimit(1)
        .task(id: supported) {
            guard supported else { return }
            loading = true
            failed = false
            do {
                let value = try await read()
                guard !Task.isCancelled else { return }
                account = value?.account
                failed = value?.accountLoadFailed == true
            } catch {
                guard !Task.isCancelled else { return }
                failed = true
            }
            loading = false
        }
    }

    private func details(_ account: ClientHostAccountUsage, reset: Double?) -> some View {
        let dates = account.rateLimitResetCredits?.availableExpirationDates() ?? []
        let formatted: (Date) -> String = { $0.formatted(date: .abbreviated, time: .shortened) }
        let value = reset.map { formatted(Date(timeIntervalSince1970: $0)) }
            ?? String(localized: "未提供", bundle: .module, locale: locale)
        return SessionQuotaResetDetails(verification: .idle, loadingText: "", failureText: "",
            resetText: String(localized: "套餐重置", bundle: .module, locale: locale) + " · " + value,
            bankedText: account.rateLimitResetCredits.map {
                String(localized: "剩余重置次数", bundle: .module, locale: locale) + " · \(max(0, $0.availableCount))"
            }, expiryText: dates.first.map {
                String(localized: "最早过期时间", bundle: .module, locale: locale) + " · " + formatted($0)
            }, expiryHelp: dates.map(formatted).joined(separator: "\n"), onOpenOverview: {
                presented = false
                open()
            })
    }
}
