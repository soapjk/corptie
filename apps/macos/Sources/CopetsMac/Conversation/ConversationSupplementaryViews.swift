import AppKit
import CorptieClientCore
import CorptieConversation
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

struct OrphanedWorkspaceRecoveryView: View {
    @EnvironmentObject private var backendClient: BackendClient
    @ObservedObject private var commandState = BackendClient.shared.sessionCommandController
    let status: WorkspaceRecoveryStatus
    let sessionID: String

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: "folder.badge.questionmark")
                    .font(.system(size: 19, weight: .semibold))
                    .foregroundStyle(.red)
                VStack(alignment: .leading, spacing: 3) {
                    Text(L10n("Workspace missing"))
                        .font(.system(size: 13, weight: .bold))
                    Text(L10n("This session is preserved, but Session work is blocked until the workspace is restored or switched."))
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(CorptiePalette.secondaryText)
                    if let path = status.originalPath {
                        Text(path)
                            .font(.system(size: 10, design: .monospaced))
                            .foregroundStyle(CorptiePalette.mutedText)
                            .textSelection(.enabled)
                    }
                }
                Spacer()
                if backendClient.isRecoveringWorkspace {
                    ProgressView().controlSize(.small)
                }
            }

            if let session = backendClient.selectedSession, session.id == sessionID {
                HStack(spacing: 8) {
                    if status.canRebuild == true {
                        Button(L10n("Rebuild Workspace")) {
                            guard backendClient.selectedSession?.id == sessionID else { return }
                            backendClient.recoverSelectedWorkspace(action: "rebuild")
                        }
                        .buttonStyle(.corptiePrimary)
                        .controlSize(.small)
                        .disabled(backendClient.isRecoveringWorkspace)
                    }

                    Menu(L10n("Switch Workspace")) {
                        ForEach(status.worktrees) { worktree in
                            Button(worktree.isMain
                                ? L10nFormat("Main — %@", worktree.path)
                                : L10nFormat("%@ — %@", worktree.branchName ?? L10n("detached HEAD"), worktree.path)) {
                                guard backendClient.selectedSession?.id == sessionID else { return }
                                backendClient.recoverSelectedWorkspace(
                                    action: "switch",
                                    targetWorktreeId: worktree.worktreeId
                                )
                            }
                        }
                    }
                    .corptieMenuStyle()
                    .controlSize(.small)
                    .disabled(status.worktrees.isEmpty || backendClient.isRecoveringWorkspace)

                    Spacer()

                    Button(L10n("Delete Session Only"), role: .destructive) {
                        guard backendClient.selectedSession?.id == sessionID else { return }
                        backendClient.delete(session: session)
                    }
                    .buttonStyle(.corptieAction)
                    .controlSize(.small)
                    .disabled(backendClient.isRecoveringWorkspace)
                }
            }

            if backendClient.selectedSession?.id == sessionID, let error = backendClient.lastError {
                Text(error)
                    .font(.system(size: 10.5, weight: .medium))
                    .foregroundStyle(.red)
                    .textSelection(.enabled)
            }
        }
        .padding(12)
        .background(Color.red.opacity(0.07), in: RoundedRectangle(cornerRadius: 10))
    }
}

struct ChatUsageBar: View {
    @Environment(\.colorScheme) private var scheme
    let sessionID: String
    let usage: SessionUsageResponse?
    var loadState: UsageLoadState = .ready
    var isDraft = false
    var inline = false
    var compact = false
    var accountSupported: Bool? = nil
    var contextSupported: Bool? = nil
    var usageController: SessionUsageController? = nil
    @State private var isResetNoticePresented = false
    @State private var bankedResetState: BankedResetState = .idle

    private enum BankedResetState: Equatable {
        case idle
        case loading
        case ready(CodexRateLimitResetCredits?)
        case failed
    }

    var body: some View {
        Group {
            if inline {
                HStack(spacing: compact ? 3 : 6) {
                    if hasLoadFailure {
                        Image(systemName: "exclamationmark.circle")
                            .help(L10n("用量加载失败")).accessibilityLabel(L10n("用量加载失败"))
                    }
                    usageItems
                }
            } else {
                VStack(alignment: .leading, spacing: 2) {
                    if hasLoadFailure { Text(L10n("用量加载失败")).foregroundStyle(.secondary) }
                    ViewThatFits(in: .horizontal) {
                        HStack(alignment: .center, spacing: 6) { usageItems }
                        VStack(alignment: .leading, spacing: 2) { usageItems }
                    }
                }
            }
        }
        .font(.system(size: inline && !isDraft ? 10 : 9, weight: .semibold))
        .lineLimit(inline ? 1 : 2)
        .task(id: "\(sessionID):\(isResetNoticePresented)") {
            guard !isDraft, isResetNoticePresented else {
                bankedResetState = .idle
                return
            }
            bankedResetState = .loading
            let controller = usageController ?? BackendClient.shared.usageController
            let refreshed = await controller.refreshFreshAccount(for: sessionID)
            guard !Task.isCancelled else { return }
            if let refreshed {
                bankedResetState = .ready(refreshed.account.rateLimitResetCredits)
            } else {
                bankedResetState = .failed
            }
        }
        .onChange(of: usage?.account.model) { _, _ in isResetNoticePresented = false }
        .onChange(of: usage?.account.provider) { _, _ in isResetNoticePresented = false }
    }

    private var hasLoadFailure: Bool {
        loadState == .failed || usage?.accountLoadFailed == true || usage?.contextLoadFailed == true
    }

    @ViewBuilder
    private var usageItems: some View {
        if !isDraft, contextSupported != false, let context = usage?.context?.displayValues {
            ConversationComposerUsageSlot(compact: compact) {
                SessionUsageItem.context(used: context.used, percent: context.percent)
            }
            .help("\(L10n("Context")): \(SessionUsagePolicy.exactTokens(context.used)) / \(SessionUsagePolicy.exactTokens(context.window))")
            .accessibilityLabel("\(L10n("Context")): \(SessionUsagePolicy.exactTokens(context.used)) / \(SessionUsagePolicy.exactTokens(context.window))")
            .accessibilityIdentifier("conversation-usage-context")
        } else if !isDraft, !UsagePlaceholderPolicy.isNoData(
            supported: contextSupported, loading: usage == nil && loadState == .loading,
            failed: loadState == .failed || usage?.contextLoadFailed == true) {
            Text(L10n(UsagePlaceholderPolicy.key(
                context: true, supported: contextSupported, loading: usage == nil && loadState == .loading,
                failed: loadState == .failed || usage?.contextLoadFailed == true)))
                .foregroundStyle(.secondary)
        }
        if accountSupported != false, let usage,
           let window = SessionUsagePresentation.preferredRateLimitWindow(usage.account),
           let remainingPercent = SessionUsagePresentation.remainingRateLimitPercent(window) {
            Button {
                isResetNoticePresented.toggle()
            } label: {
                ConversationComposerUsageSlot(compact: compact) {
                    SessionUsageItem.quota(remainingPercent: remainingPercent, scheme: scheme)
                }
            }
            .buttonStyle(.corptieInline)
            .help(isDraft ? L10n("最近记录的额度") : L10nFormat("%@: %@%% remaining", L10n(SessionUsagePolicy.quotaLabel(provider: usage.account.provider)), SessionUsagePolicy.percent(remainingPercent, maximumFractionDigits: 2)))
            .accessibilityLabel(L10nFormat("%@: %@%% remaining", L10n(SessionUsagePolicy.quotaLabel(provider: usage.account.provider)), SessionUsagePolicy.percent(remainingPercent, maximumFractionDigits: 2)))
            .accessibilityIdentifier("conversation-usage-quota")
            .conversationCard(isPresented: $isResetNoticePresented, above: true) {
                resetNoticePopover(usage: usage, window: window)
            }
        } else if !UsagePlaceholderPolicy.isNoData(supported: accountSupported,
            loading: usage == nil && loadState == .loading,
            failed: loadState == .failed || usage?.accountLoadFailed == true) {
            Text(L10n(UsagePlaceholderPolicy.key(context: false, supported: accountSupported,
                loading: usage == nil && loadState == .loading,
                failed: loadState == .failed || usage?.accountLoadFailed == true)))
                .foregroundStyle(.secondary)
        }
    }

    private func resetNoticePopover(
        usage: SessionUsageResponse,
        window: CodexRateLimitWindow
    ) -> some View {
        let bankedResets = displayedBankedResets(fallback: usage.account.rateLimitResetCredits)
        let expirationDates = bankedResets?.availableExpirationDates() ?? []
        let verification: SessionQuotaResetDetails.Verification = switch bankedResetState {
        case .loading: .loading
        case .failed: .failed
        case .idle, .ready: .idle
        }
        return SessionQuotaResetDetails(
            verification: verification,
            loadingText: L10n("Updating banked resets; showing the last known value…"),
            failureText: L10n("Banked resets could not be verified; showing the last known value."),
            resetText: L10nFormat("Plan reset: %@", formattedResetDate(window.resetsAt)),
            bankedText: bankedResets.map {
                L10nFormat("Banked resets remaining: %lld", Int64(max(0, $0.availableCount)))
            },
            expiryText: bankedResets.flatMap { resets in
                guard resets.availableCount > 0 else { return nil }
                return expirationDates.first.map {
                    L10nFormat("Earliest banked reset expiry: %@", formattedBankedResetDate($0))
                } ?? L10n("Banked reset expiry unavailable")
            },
            expiryHelp: expirationDates.map(formattedBankedResetDate).joined(separator: "\n"),
            onOpenOverview: {
                isResetNoticePresented = false
                AppTabRouter.shared.openProviderQuota(usage.account.provider)
            }
        )
        .foregroundStyle(CorptiePalette.primaryText)
        .fixedSize(horizontal: true, vertical: true)
    }

    private func formattedResetDate(_ epochSeconds: Double?) -> String {
        guard let epochSeconds else { return L10n("未提供") }
        return Date(timeIntervalSince1970: epochSeconds).formatted(
            date: .abbreviated,
            time: .shortened
        )
    }

    private func displayedBankedResets(
        fallback: CodexRateLimitResetCredits?
    ) -> CodexRateLimitResetCredits? {
        if case .ready(let refreshed) = bankedResetState {
            return refreshed
        }
        return fallback
    }

    private func formattedBankedResetDate(_ date: Date) -> String {
        date.formatted(date: .abbreviated, time: .shortened)
    }

}

/// Text states are deliberately separate from numerical data; unknown never means zero.
enum UsagePlaceholderPolicy {
    static func key(context: Bool, supported: Bool?, loading: Bool, failed: Bool) -> String {
        if supported == false { return context ? "上下文：不支持" : "额度：不支持" }
        if failed { return context ? "上下文：加载失败" : "额度：刷新失败" }
        if loading { return context ? "上下文：加载中…" : "额度：加载中…" }
        return context ? "上下文：暂无数据" : "额度：暂无数据"
    }

    /// The final fallback of `key` — no value, but also not unsupported,
    /// failing, or still loading. That "no data" case hides the whole element
    /// instead of rendering a caption; the other three states stay visible.
    static func isNoData(supported: Bool?, loading: Bool, failed: Bool) -> Bool {
        supported != false && !failed && !loading
    }
}
