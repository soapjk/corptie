import AppKit
import SwiftUI
import CorptieConversation

/// Keep the two column headers level when the window controls move over the content.
struct WorktreeColumnHeader<Content: View>: View {
    @ObservedObject var sidebar: MainSidebar
    @ViewBuilder let content: () -> Content

    var body: some View {
        VStack(spacing: 0) {
            if sidebar.requestedCollapse {
                // Reserve the same strip as MainSidebarHeading, even at the minimum window width.
                Color.clear.frame(height: MainWindowLayoutMetrics.titlebarHeight)
            }
            HStack(spacing: 8) { content() }
                .font(WorkbenchTypography.font(for: .conversationTitle))
                .lineLimit(1)
                .padding(.horizontal, 16)
                .frame(height: MainWindowLayoutMetrics.titlebarHeight)
        }
    }
}

struct WorktreeOverviewGroup<Actions: View, Content: View>: View {
    let title: String
    @ViewBuilder let actions: () -> Actions
    @ViewBuilder let content: () -> Content

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text(title).font(WorkbenchTypography.font(for: .conversationTitle).weight(.semibold))
                    .accessibilityAddTraits(.isHeader)
                Spacer(minLength: 6)
                actions().controlSize(.small)
            }
            Divider()
            content()
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

struct WorktreeRepositoryRow: View {
    let repository: ManagedRepository
    let selected: Bool

    var body: some View {
        let path = repository.mainPath ?? repository.path
        let available = repository.availability == "available"
        HStack(spacing: 12) {
            Image(systemName: selected ? "folder.fill" : "folder")
                .foregroundStyle(selected ? CorptiePalette.primaryText : CorptiePalette.mutedText)
                .frame(width: 18)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 3) {
                Text(verbatim: repository.name)
                    .font(WorkbenchTypography.font(for: .navigation).weight(selected ? .semibold : .regular))
                    .foregroundStyle(CorptiePalette.primaryText)
                    .lineLimit(1).truncationMode(.middle)
                if !available {
                    Label(localizedIntegrationStatus(repository.availability), systemImage: "exclamationmark.triangle")
                        .font(.caption).foregroundStyle(.orange)
                    Text(verbatim: path).font(.caption).foregroundStyle(CorptiePalette.mutedText)
                        .lineLimit(1).truncationMode(.middle)
                }
            }
            Spacer(minLength: 0)
            Text(String(repository.worktreeCount))
                .font(WorkbenchTypography.font(for: .conversationMetadata).monospacedDigit())
                .foregroundStyle(CorptiePalette.mutedText)
                .accessibilityLabel(L10nFormat("%d Worktrees", repository.worktreeCount))
        }
        .frame(minHeight: 35)
        .padding(.horizontal, 10)
        .padding(.vertical, available ? 0 : 6)
        .contentShape(Rectangle())
        .help(path)
    }
}

struct WorktreeDetailHeading: View {
    let tree: ManagedWorktree
    let openSession: (String) -> Void

    var body: some View {
        let sessionTitle = WorktreePresentationPolicy.sessionTitle(tree)
        let title = sessionTitle ?? tree.branchName ?? L10n("Detached HEAD")
        VStack(alignment: .leading, spacing: 8) {
            Group {
                if sessionTitle != nil, let id = tree.associations.first?.sessionId {
                    Button { openSession(id) } label: {
                        HStack(spacing: 8) {
                            Text(verbatim: title)
                            Image(systemName: "arrow.up.right").font(.body).foregroundStyle(.secondary)
                        }
                    }
                    .buttonStyle(.corptieInline)
                    .accessibilityIdentifier("worktree.open-session")
                } else {
                    Text(verbatim: title)
                }
            }
            .font(WorkbenchTypography.font(for: .pageTitle))
            .lineLimit(2).truncationMode(.middle)
            .accessibilityAddTraits(.isHeader)
            .help(title)

            Text(verbatim: tree.path)
                .font(WorkbenchTypography.font(for: .conversationMetadata))
                .foregroundStyle(.secondary)
                .lineLimit(1).truncationMode(.middle)
                .textSelection(.enabled).help(tree.path)
        }
    }
}

struct WorktreeChangeSummary<Actions: View>: View {
    let tree: ManagedWorktree
    let mainBranch: String?
    @ViewBuilder let actions: () -> Actions

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 12) {
                summary.fixedSize(horizontal: true, vertical: false)
                Spacer(minLength: 0)
                actions().fixedSize()
            }
            VStack(alignment: .leading, spacing: 12) {
                summary
                actions()
            }
        }
        .padding(.horizontal, 16).padding(.vertical, 14)
        .frame(maxWidth: .infinity, minHeight: 72, alignment: .leading)
        .background(.primary.opacity(0.035), in: RoundedRectangle(cornerRadius: 10))
        .overlay { RoundedRectangle(cornerRadius: 10).strokeBorder(.primary.opacity(0.08), lineWidth: 1) }
    }

    private var summary: some View {
        let state = WorktreePresentationPolicy.localState(tree)
        return HStack(spacing: 12) {
            Image(systemName: state.symbol == "pencil.circle" ? "pencil" : state.symbol)
                .font(.system(size: 15, weight: .medium)).foregroundStyle(state.color)
                .frame(width: 30, height: 30)
                .background(state.color.opacity(0.12), in: Circle())
                .accessibilityLabel(state.title)
            VStack(alignment: .leading, spacing: 4) {
                Text(WorktreePresentationPolicy.changeSummary(tree))
                    .font(WorkbenchTypography.font(for: .conversationTitle))
                    .fixedSize(horizontal: false, vertical: true)
                if !tree.conflictFiles.isEmpty || tree.operationState != nil || tree.isLocked {
                    Text(state.title).foregroundStyle(state.color)
                } else if tree.availability == "available", tree.dirty != nil, !tree.isMaintenanceRoot, tree.mergedIntoMain == true,
                          let head = tree.headOid, !head.isEmpty, let mainBranch {
                    Text(L10nFormat("Current commit %@ is merged into %@", String(head.prefix(8)), mainBranch))
                        .foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
                }
            }.font(WorkbenchTypography.font(for: .conversationMetadata))
        }
    }
}

struct WorktreeGitFacts: View {
    let tree: ManagedWorktree
    let mainBranch: String?
    let availability: String
    let operation: String

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(alignment: .top, spacing: 40) {
                commits.fixedSize()
                Spacer(minLength: 0)
                directory.fixedSize().frame(minWidth: 180, alignment: .leading)
            }
            VStack(alignment: .leading, spacing: 12) {
                commits
                directory
            }
        }
        .padding(.vertical, 4)
        .accessibilityIdentifier("worktree.git.facts")
    }

    private var commits: some View {
        let comparison = tree.hierarchy?.comparison
        let target = comparison?.branchName ?? (tree.hierarchy?.role == "child" ? L10n("父分支") : mainBranch)
        let ahead = comparison == nil ? tree.aheadOfMain : comparison?.ahead
        let behind = comparison == nil ? tree.behindMain : comparison?.behind
        return VStack(alignment: .leading, spacing: 12) {
            fact(L10n("Current commit")) {
                if let head = tree.headOid, !head.isEmpty {
                    Text(verbatim: String(head.prefix(8))).font(WorkbenchTypography.font(for: .technical))
                        .textSelection(.enabled).help(head)
                    CopyTextButton(text: head, isVisible: true)
                        .accessibilityLabel(L10n("Copy full commit hash"))
                } else {
                    Text("—")
                }
            }
            if !tree.isMaintenanceRoot || comparison != nil {
                fact(target.map { L10nFormat("Relative to %@", $0) } ?? L10n("Branch relation")) {
                    Text(L10nFormat("%@ ahead, %@ behind", ahead.map(String.init) ?? "—", behind.map(String.init) ?? "—"))
                        .monospacedDigit().textSelection(.enabled)
                }
            }
        }
    }

    private var directory: some View {
        VStack(alignment: .leading, spacing: 12) {
            fact(L10n("Local directory")) { Text(availability) }
            fact(L10n("Operation")) { Text(operation) }
        }
    }

    private func fact<Value: View>(_ name: String, @ViewBuilder value: () -> Value) -> some View {
        HStack(spacing: 8) {
            Text(name).foregroundStyle(.secondary).lineLimit(2).truncationMode(.middle)
                .frame(width: 94, alignment: .leading).help(name)
            value()
        }
        .frame(minHeight: 24)
        .accessibilityElement(children: .contain)
    }
}
