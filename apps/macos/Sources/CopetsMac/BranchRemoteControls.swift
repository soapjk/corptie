import SwiftUI
import CorptieClientCore
import CorptieConversation

extension ManagedLocalBranch {
    @MainActor var upstreamSummary: String {
        guard let upstream else { return L10n("No upstream configured") }
        guard !upstreamGone else { return L10nFormat("%@ · upstream reference missing", upstream) }
        guard let ahead, let behind else { return L10nFormat("%@ · comparison unavailable", upstream) }
        if ahead == 0 && behind == 0 { return L10nFormat("%@ · up to date", upstream) }
        if ahead > 0 && behind > 0 { return L10nFormat("%@ · diverged ↑%d ↓%d", upstream, ahead, behind) }
        return ahead > 0 ? L10nFormat("%@ · %d ahead", upstream, ahead) : L10nFormat("%@ · %d behind", upstream, behind)
    }
}

struct BranchRemoteControls: View {
    let repositoryID: String
    let branch: ManagedLocalBranch
    let remotes: [String]
    let remoteBranches: [String]
    let lastFetchAt: String?
    @ObservedObject var client: WorktreeManagementClient
    @State private var busy = false
    @State private var feedback: String?
    @State private var failed = false

    var body: some View {
        WorktreeOverviewGroup(title: L10n("Upstream and Sync")) {
            Menu {
                ForEach(remoteBranches, id: \.self) { name in
                    Button(name) { perform("set_upstream", upstream: name) }
                }
            } label: {
                Label(L10n("Set upstream"), systemImage: "arrow.triangle.branch")
                    .frame(minHeight: 26)
            }
            .corptieMenuStyle()
            .disabled(remoteBranches.isEmpty || busy || client.isMutating)
        } content: {
            tracking
            HStack(spacing: 8) {
                Menu {
                    ForEach(remotes, id: \.self) { remote in
                        Button(remote) { perform("fetch", remote: remote) }
                    }
                } label: {
                    WorktreeActionLabel(title: L10n("Fetch"), symbol: "arrow.clockwise", height: 38)
                }
                .corptieMenuStyle().disabled(remotes.isEmpty)

                Button { perform("pull") } label: {
                    WorktreeActionLabel(title: L10n("Pull (fast-forward)"), symbol: "arrow.down", height: 38)
                }
                .buttonStyle(.corptieAction)
                .disabled(branch.upstream == nil || branch.upstreamGone)
                if let upstream = branch.upstream {
                    Button { perform("push") } label: {
                        WorktreeActionLabel(title: branch.upstreamGone ? L10nFormat("Publish to %@", upstream) : L10n("Push"),
                                            symbol: "arrow.up", height: 38)
                    }
                    .buttonStyle(.corptieAction)
                    .disabled(branch.remote.map { !remotes.contains($0) } ?? true)
                } else {
                    Menu {
                        ForEach(remotes, id: \.self) { remote in
                            Button("\(remote)/\(branch.name)") { perform("push", remote: remote) }
                        }
                    } label: {
                        WorktreeActionLabel(title: L10n("Publish branch"), symbol: "arrow.up", height: 38)
                    }
                    .corptieMenuStyle().disabled(remotes.isEmpty)
                }
            }
            .disabled(busy || client.isMutating)
            if busy { ProgressView().controlSize(.small) }
            if let feedback {
                Text(feedback).font(.caption)
                    .foregroundStyle(failed ? Color.red : .secondary).textSelection(.enabled)
            }
        }
        .accessibilityIdentifier("worktree.branch.remote-controls")
    }

    private var tracking: some View {
        HStack(spacing: 12) {
            Image(systemName: "cloud").foregroundStyle(.secondary).frame(width: 24)
            VStack(alignment: .leading, spacing: 4) {
                Text(branch.upstreamSummary).textSelection(.enabled)
                    .lineLimit(2).truncationMode(.middle).help(branch.upstreamSummary)
                Text(lastFetchAt.map { L10nFormat("Repository last fetched: %@", Self.displayDate($0)) }
                     ?? L10n("Repository fetch time unavailable"))
                    .font(WorkbenchTypography.font(for: .conversationMetadata)).foregroundStyle(.secondary)
            }
        }
    }

    private static func displayDate(_ raw: String) -> String {
        let style = Date.ISO8601FormatStyle(includingFractionalSeconds: true)
        let date = (try? style.parse(raw)) ?? (try? Date.ISO8601FormatStyle().parse(raw))
        return date?.formatted(date: .abbreviated, time: .standard) ?? raw
    }

    private func perform(_ action: String, remote: String? = nil, upstream: String? = nil) {
        guard !busy else { return }
        busy = true
        feedback = nil
        Task { @MainActor in
            defer { busy = false }
            do {
                try await client.performBranchAction(repositoryID: repositoryID, branch: branch.name,
                                                     action: action, remote: remote, upstream: upstream)
                failed = false
                feedback = L10n("Branch operation completed.")
            } catch {
                failed = true
                feedback = error.localizedDescription
            }
        }
    }
}
