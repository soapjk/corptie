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
        WorktreeOverviewGroup(title: L10n("Remote tracking")) {
            Text(lastFetchAt.map { L10nFormat("Repository last fetched: %@", Self.displayDate($0)) }
                 ?? L10n("Repository fetch time unavailable"))
                .font(WorkbenchTypography.font(for: .conversationMetadata)).foregroundStyle(.secondary)
                .lineLimit(2).multilineTextAlignment(.trailing)
        } content: {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 12) {
                    tracking.fixedSize()
                    Spacer(minLength: 0)
                    HStack(spacing: 8) { remoteActions }.fixedSize()
                }
                VStack(alignment: .leading, spacing: 10) {
                    tracking
                    ViewThatFits(in: .horizontal) {
                        HStack(spacing: 8) { remoteActions }.fixedSize()
                        LazyVGrid(columns: [GridItem(.adaptive(minimum: 132), alignment: .leading)]) {
                            remoteActions
                        }
                    }
                }
            }
            .controlSize(.small)
            .disabled(busy || client.isMutating)
            .padding(.vertical, 5)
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
            Text(branch.upstreamSummary).textSelection(.enabled)
                .lineLimit(2).truncationMode(.middle).help(branch.upstreamSummary)
        }
    }

    @ViewBuilder private var remoteActions: some View {
        Menu(L10n("Fetch")) {
            ForEach(remotes, id: \.self) { remote in
                Button(remote) { perform("fetch", remote: remote) }
            }
        }.corptieMenuStyle().disabled(remotes.isEmpty)
        Button(L10n("Pull (fast-forward)")) { perform("pull") }.buttonStyle(.corptieAction)
            .disabled(branch.upstream == nil || branch.upstreamGone)
        if let upstream = branch.upstream {
            Button(branch.upstreamGone ? L10nFormat("Publish to %@", upstream) : L10n("Push")) { perform("push") }
                .buttonStyle(.corptieAction)
                .disabled(branch.remote.map { !remotes.contains($0) } ?? true)
        } else {
            Menu(L10n("Publish branch")) {
                ForEach(remotes, id: \.self) { remote in
                    Button("\(remote)/\(branch.name)") { perform("push", remote: remote) }
                }
            }.corptieMenuStyle().disabled(remotes.isEmpty)
        }
        Menu(L10n("Set upstream")) {
            ForEach(remoteBranches, id: \.self) { name in
                Button(name) { perform("set_upstream", upstream: name) }
            }
        }.corptieMenuStyle().disabled(remoteBranches.isEmpty)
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
