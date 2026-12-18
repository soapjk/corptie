import CorptieClientCore
import SwiftUI

public struct WorktreeStatusBadge: View {
    private let text: Text
    private let color: Color

    public init(_ text: String, color: Color) {
        self.text = Text(verbatim: text)
        self.color = color
    }

    fileprivate init(localized key: LocalizedStringKey, color: Color) {
        self.text = Text(key, bundle: .module)
        self.color = color
    }

    public var body: some View {
        text.lineLimit(1).help(text)
            .padding(.horizontal, 6).padding(.vertical, 2)
            .background(color.opacity(0.12), in: Capsule()).foregroundStyle(color)
    }
}

/// The comparison is to the named local branch. Upstream counts are separate.
public struct WorktreeBranchStatus: View {
    private let branch: ClientIntegrationBranch

    public init(_ branch: ClientIntegrationBranch) {
        self.branch = branch
    }

    public var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 7) { commitAndState; comparison }.fixedSize()
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 7) { commitAndState }
                comparison
            }
        }
        .font(.caption)
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder private var commitAndState: some View {
        Text(verbatim: String(branch.headOid.prefix(8))).monospaced().help(branch.headOid)
        if let relation = branch.mainComparison {
            if relation.ahead > 0 {
                WorktreeStatusBadge(localized: "待合并", color: .blue)
            } else if relation.behind > 0 {
                WorktreeStatusBadge(localized: "已合并", color: .purple)
            } else {
                WorktreeStatusBadge(localized: "已同步", color: .green)
            }
        }
    }

    @ViewBuilder private var comparison: some View {
        if let relation = branch.mainComparison {
            Text(verbatim: "↑\(relation.ahead) ↓\(relation.behind) · \(relation.target)")
                .monospacedDigit().lineLimit(1).truncationMode(.middle).help(relation.target)
        } else {
            Text("无法与本地主分支比较", bundle: .module).foregroundStyle(.secondary)
        }
    }
}

public struct WorktreeBranchReview: Identifiable {
    public let id = UUID()
    public let repositoryID: String
    public let repositoryName: String
    public let branches: [ClientIntegrationBranch]
    let eligible: Set<String>

    public init(repositoryID: String, repositoryName: String, branches: [ClientIntegrationBranch]) {
        self.repositoryID = repositoryID
        self.repositoryName = repositoryName
        self.branches = branches.filter(\.isUnattached)
        eligible = Set(self.branches.filter(\.isCleanupCandidate).map(\.name))
    }
}

/// Keep the reviewed commits stable while repository events update the parent.
public struct WorktreeBranchReviewView: View {
    private let review: WorktreeBranchReview
    private let canDelete: Bool
    private let onConfirm: (ClientBranchCleanupRequest) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var selected = Set<String>()
    @State private var pending: ClientBranchCleanupRequest?

    public init(review: WorktreeBranchReview, canDelete: Bool,
                onConfirm: @escaping (ClientBranchCleanupRequest) -> Void) {
        self.review = review
        self.canDelete = canDelete
        self.onConfirm = onConfirm
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("未检出的本地分支", bundle: .module).font(.headline)
                Spacer()
                Text(verbatim: review.repositoryName).lineLimit(1).truncationMode(.middle).foregroundStyle(.secondary)
            }
            Text("仅可删除已合入本地主分支且未受保护的分支。远程分支和 Worktree 将保留。", bundle: .module)
                .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            if !canDelete && !review.eligible.isEmpty {
                Text("请检查连接或等待当前操作完成后再删除。", bundle: .module)
                    .font(.caption).foregroundStyle(.secondary)
            }
            if review.branches.isEmpty {
                Spacer()
                Text("没有未检出的本地分支", bundle: .module).foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity)
                Spacer()
            } else {
                if !review.eligible.isEmpty {
                    Button {
                        selected = selected == review.eligible ? [] : review.eligible
                    } label: {
                        if selected == review.eligible { Text("取消全选", bundle: .module) }
                        else { Text("全选可删除分支", bundle: .module) }
                    }.buttonStyle(.corptieInline).disabled(!canDelete)
                }
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 0) {
                        ForEach(review.branches) { branch in
                            if branch.isCleanupCandidate {
                                Button {
                                    if !selected.insert(branch.name).inserted { selected.remove(branch.name) }
                                } label: {
                                    HStack {
                                        Image(systemName: selected.contains(branch.name) ? "checkmark.square.fill" : "square")
                                        row(branch)
                                    }
                                }
                                .buttonStyle(.corptieRow(selected: selected.contains(branch.name)))
                                .accessibilityAddTraits(selected.contains(branch.name) ? .isSelected : [])
                                .disabled(!canDelete)
                            } else {
                                row(branch)
                            }
                            Divider()
                        }
                    }
                }.accessibilityIdentifier("worktree.branches.review.list")
            }
            HStack {
                Button { dismiss() } label: { Text("关闭", bundle: .module) }
                    .buttonStyle(.corptieInline).keyboardShortcut(.cancelAction)
                Spacer()
                if !review.eligible.isEmpty {
                    Button(role: .destructive) {
                        pending = ClientBranchCleanupRequest(review.branches.filter { selected.contains($0.name) })
                    } label: {
                        if selected.isEmpty { Text("删除所选分支…", bundle: .module) }
                        else { Text("删除 \(selected.count) 个本地分支", bundle: .module) }
                    }
                    .buttonStyle(.corptieDestructive)
                    .disabled(selected.isEmpty || !canDelete)
                    .accessibilityIdentifier("worktree.branches.review.delete")
                    .confirmationDialog(Text("确认删除所选本地分支？", bundle: .module), isPresented: Binding(
                        get: { pending != nil }, set: { if !$0 { pending = nil } }
                    ), titleVisibility: .visible, presenting: pending) { request in
                        Button(role: .destructive) {
                            guard canDelete else { return }
                            dismiss()
                            onConfirm(request)
                        } label: { Text("删除 \(request.branches.count) 个本地分支", bundle: .module) }
                        Button(role: .cancel) {} label: { Text("取消", bundle: .module) }
                    } message: { request in
                        Text(verbatim: "\(review.repositoryName) · \(request.target.name) · \(request.target.headOid.prefix(8))")
                    }
                }
            }
        }
        .padding(20)
    }

    private func row(_ branch: ClientIntegrationBranch) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(verbatim: branch.name).fontWeight(.medium).fixedSize(horizontal: false, vertical: true)
            WorktreeBranchStatus(branch)
            if let upstream = branch.upstream {
                HStack {
                    Text(verbatim: upstream).lineLimit(1).truncationMode(.middle)
                    if branch.upstreamGone {
                        Text("上游引用已失效", bundle: .module)
                    } else if let ahead = branch.ahead, let behind = branch.behind {
                        Text(verbatim: "↑\(ahead) ↓\(behind)")
                    }
                }.font(.caption).foregroundStyle(.secondary)
            }
        }
        .padding(.vertical, 7)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}
