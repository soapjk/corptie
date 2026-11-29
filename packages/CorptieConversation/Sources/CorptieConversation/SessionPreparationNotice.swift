import SwiftUI
import CorptieClientCore

/// Read-only, self-driving Session readiness chrome.
///
/// It never owns the composer draft, never offers a control, and never asks the
/// user to confirm recovery: a confirmed attempt refreshes the authoritative
/// snapshot, which removes the owning surface. While the Session stays
/// unavailable it shows one reason only, then retries on its own.
@MainActor
public struct SessionPreparationNotice: View {
    private let activity: ConversationDetailPresentationActivity?
    private var isActive: Bool { activity?.isActive ?? true }
    private let sessionID: String
    private let fallbackReason: String
    private let api: @MainActor () async throws -> ClientSessionPreparationAPI
    private let refreshSnapshot: @MainActor () async -> String?
    @State private var preparation: ClientSessionPreparation?
    @State private var issue: String?

    public init(sessionID: String,
                api: @escaping @MainActor () async throws -> ClientSessionPreparationAPI,
                refreshSnapshot: @escaping @MainActor () async -> String?,
                activity: ConversationDetailPresentationActivity? = nil,
                fallbackReason: String = "会话不可用") {
        self.sessionID = sessionID; self.api = api; self.refreshSnapshot = refreshSnapshot
        self.activity = activity; self.fallbackReason = fallbackReason
    }

    public var body: some View {
        Text(displayedReason)
            .font(.caption)
            .foregroundStyle(.secondary)
            .fixedSize(horizontal: false, vertical: true)
            .textSelection(.enabled)
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityIdentifier("session-preparation-notice")
            .task(id: "\(sessionID):\(isActive):\(activity?.generation ?? 0)") { await run() }
    }

    private var displayedReason: String {
        Self.message(preparation: preparation, issue: issue, fallback: fallbackReason)
    }

    static func message(preparation: ClientSessionPreparation?, issue: String?, fallback: String) -> String {
        if preparation?.isReady == true {
            if let issue = issue?.trimmingCharacters(in: .whitespacesAndNewlines), !issue.isEmpty {
                return "会话核验已完成，状态同步失败（\(issue)），正在重试…"
            }
            return "会话核验已完成，正在同步会话状态…"
        }
        return [issue, preparation?.failureDetail, fallback].compactMap {
            $0?.trimmingCharacters(in: .whitespacesAndNewlines)
        }.first { !$0.isEmpty } ?? "会话不可用"
    }

    private func run() async {
        guard isActive else { return }
        let generation = activity?.generation ?? 0
        let accepts = { !Task.isCancelled && (activity?.allows(generation: generation) ?? true) }
        let backoff: [Duration] = [.seconds(2), .seconds(5), .seconds(10)]
        var retryIndex = 0

        while !Task.isCancelled && accepts() {
            do {
                let client = try await api()
                guard accepts() else { return }
                var current = try await client.start(sessionID: sessionID)
                guard accepts() else { return }
                preparation = current
                issue = nil
                retryIndex = 0

                while current?.isAwaitingConfirmation == true && !Task.isCancelled && accepts() {
                    let awaitingRemoteResult = current?.isActive != true
                    try await Task.sleep(for: awaitingRemoteResult ? .seconds(10) : .seconds(2))
                    guard accepts() else { return }
                    // For an unknown sent operation, start only schedules the
                    // server's read-only reconciliation of the same attempt.
                    current = awaitingRemoteResult
                        ? try await client.start(sessionID: sessionID)
                        : try await client.current(sessionID: sessionID)
                    guard accepts() else { return }
                    preparation = current
                }
                guard accepts() else { return }
                if current?.isReady == true {
                    // Only the owning Session snapshot decides when to remove
                    // the banner. A failed refresh may leave it mounted.
                    while accepts() {
                        let snapshotIssue = await refreshSnapshot()
                        guard accepts() else { return }
                        issue = snapshotIssue
                        try await Task.sleep(for: .seconds(5))
                    }
                    return
                }
            } catch is CancellationError {
                return
            } catch {
                guard accepts() else { return }
                issue = ClientSessionPreparation.requestFailureDetail(error)
            }
            // A terminal non-ready outcome or a transport failure is retried
            // automatically. The reason stays visible until the authoritative
            // snapshot turns ready and the owning surface disappears.
            try? await Task.sleep(for: backoff[min(retryIndex, backoff.count - 1)])
            retryIndex = min(retryIndex + 1, backoff.count - 1)
        }
    }
}
