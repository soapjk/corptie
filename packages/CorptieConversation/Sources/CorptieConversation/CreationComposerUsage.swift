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

/// A draft only reads the target's saved quota, including on an explicit retry.
/// The backend owns provider refreshes and may return a previous reading on failure.
public struct CreationComposerUsage: View {
    let supported: Bool
    let read: @MainActor () async throws -> ClientHostSessionUsage?
    let open: () -> Void
    @State private var state = LoadState.loading
    @State private var attempt = 0
    @State private var presented = false
    @Environment(\.colorScheme) private var scheme
    @Environment(\.conversationStrings) private var strings

    enum LoadState: Equatable {
        case loading, empty, failed
        case recorded(remaining: Double, reset: Double?, credits: ClientHostResetCredits?, refreshFailed: Bool)

        init(_ snapshot: ClientHostSessionUsage?) {
            let failed = snapshot?.accountLoadFailed == true
            guard let account = snapshot?.account, account.available != false,
                  let window = SessionUsagePolicy.preferredRateLimitWindow(account.shared),
                  let remaining = SessionUsagePolicy.remainingRateLimitPercent(window) else {
                self = failed ? .failed : .empty
                return
            }
            self = .recorded(remaining: remaining, reset: window.resetsAt,
                             credits: account.rateLimitResetCredits, refreshFailed: failed)
        }
    }

    public init(supported: Bool, read: @escaping @MainActor () async throws -> ClientHostSessionUsage?,
                open: @escaping () -> Void) {
        self.supported = supported
        self.read = read
        self.open = open
    }

    public var body: some View {
        content
            .font(.system(size: 10, weight: .semibold)).foregroundStyle(.secondary).lineLimit(1)
            .task(id: supported ? attempt : nil) {
                guard supported else { return }
                state = .loading
                do {
                    let snapshot = try await read()
                    guard !Task.isCancelled else { return }
                    state = LoadState(snapshot)
                } catch {
                    guard !Task.isCancelled else { return }
                    state = .failed
                }
            }
    }

    @ViewBuilder private var content: some View {
        if !supported {
            Text("额度不可用", bundle: .module)
        } else {
            switch state {
            case .loading:
                ProgressView().controlSize(.small)
            case .empty:
                EmptyView()
            case .failed:
                Button { attempt += 1 } label: {
                    ConversationComposerUsageSlot {
                        Text("重试加载额度", bundle: .module)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.corptieInline)
                .help(Text("额度加载失败", bundle: .module))
                .accessibilityHint(Text("额度加载失败", bundle: .module))
                .accessibilityIdentifier("conversation-usage-quota-retry")
            case let .recorded(remaining, reset, credits, refreshFailed):
                let hint = strings(refreshFailed ? "额度刷新失败，显示上次记录。" : "最近记录的额度")
                Button { presented = true } label: {
                    ConversationComposerUsageSlot {
                        HStack(spacing: 3) {
                            if refreshFailed { Image(systemName: "exclamationmark.circle") }
                            SessionUsageItem.quota(remainingPercent: remaining, scheme: scheme)
                        }
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.corptieInline)
                .help(hint)
                .accessibilityLabel(hint)
                .accessibilityValue("\(SessionUsagePolicy.percent(remaining, maximumFractionDigits: 2))%")
                .accessibilityIdentifier("conversation-usage-quota")
                .conversationCard(isPresented: $presented, above: true, mobileAlignment: .bottom) {
                    details(credits, reset: reset, failure: refreshFailed ? hint : nil)
                }
            }
        }
    }

    private func details(_ credits: ClientHostResetCredits?, reset: Double?, failure: String?) -> some View {
        let dates = credits?.availableExpirationDates() ?? []
        let formatted: (Date) -> String = { $0.formatted(date: .abbreviated, time: .shortened) }
        let value = reset.map { formatted(Date(timeIntervalSince1970: $0)) }
            ?? strings("未提供")
        return SessionQuotaResetDetails(verification: failure == nil ? .idle : .failed, loadingText: "",
            failureText: failure ?? "", resetText: strings("套餐重置") + " · " + value,
            bankedText: credits.map {
                strings("剩余重置次数") + " · \(max(0, $0.availableCount))"
            }, expiryText: dates.first.map {
                strings("最早过期时间") + " · " + formatted($0)
            }, expiryHelp: dates.map(formatted).joined(separator: "\n"), onOpenOverview: {
                presented = false
                open()
            })
    }
}
