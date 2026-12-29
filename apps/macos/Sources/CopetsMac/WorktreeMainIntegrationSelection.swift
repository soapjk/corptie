import CorptieClientCore
import CorptieConversation
import SwiftUI

struct IntegrationBranchChoice: Identifiable {
    let id: String
    let name: String
    let worktree: ManagedWorktree?
    let pendingIntegration: Bool

    func shouldOffer(asSourceFor target: Self, comparison: IntegrationBranchComparison?) -> Bool {
        guard let comparison, comparison.name == name,
              ClientWorktreeProjectBinding.allows(source: worktree?.projectGitBinding, sourceProjectID: worktree?.projectId,
                target: target.worktree?.projectGitBinding, targetID: target.worktree?.worktreeId, operation: .integrate)
        else { return false }
        return comparison.isMergeSource(for: target.name, dirty: worktree?.dirty == true,
                                        isProjectMaintenance: worktree?.isProjectMaintenance == true)
    }

    static func choices(in project: ManagedGitRepository) -> [Self] {
        var names = Set<String>()
        let checkedOut = project.worktrees.compactMap { tree -> Self? in
            guard tree.availability == "available", !tree.isDetached,
                  let name = tree.branchName, names.insert(name).inserted else { return nil }
            return Self(id: name, name: name, worktree: tree, pendingIntegration: tree.pendingIntegration)
        }
        let registeredNames = Set(project.worktrees.compactMap(\.branchName))
        let otherBranches = (project.branches ?? []).compactMap { branch -> Self? in
            guard branch.worktreeId == nil, branch.worktreePath == nil, !registeredNames.contains(branch.name) else { return nil }
            return Self(id: branch.name, name: branch.name, worktree: nil, pendingIntegration: branch.pendingIntegration)
        }
        return checkedOut + otherBranches
    }
}

typealias IntegrationBranchComparison = ClientBranchComparison

struct WorktreeMainIntegrationSelection: View {
    private let choices: [IntegrationBranchChoice]
    let compare: (String) async throws -> [IntegrationBranchComparison]
    @State private var comparisons: [String: IntegrationBranchComparison] = [:]
    @State private var comparedTarget: String?
    @State private var comparisonError: String?
    @State private var attempt = 0
    let onChoose: (String, [String]) -> Void
    @State private var targetID: String
    @Environment(\.dismiss) private var dismiss
    @State private var selected: Set<String>

    init(project: ManagedGitRepository, compare: @escaping (String) async throws -> [IntegrationBranchComparison], onChoose: @escaping (String, [String]) -> Void) {
        let choices = IntegrationBranchChoice.choices(in: project)
        let mainBranch = project.worktrees.first { $0.worktreeId == project.mainWorktreeId }?.branchName ?? project.mainBranch
        self.choices = choices
        self.compare = compare
        self.onChoose = onChoose
        _targetID = State(initialValue: mainBranch ?? "")
        _selected = State(initialValue: [])
    }

    private var sources: [IntegrationBranchChoice] {
        guard comparedTarget == targetID, let target = choices.first(where: { $0.id == targetID }) else { return [] }
        return choices.filter { $0.shouldOffer(asSourceFor: target, comparison: comparisons[$0.name]) }
    }

    private func refresh(_ target: String) async {
        comparisonError = nil
        comparedTarget = nil
        selected.removeAll()
        do {
            let rows = try await compare(target)
            guard !Task.isCancelled, target == targetID else { return }
            comparisons = Dictionary(uniqueKeysWithValues: rows.map { ($0.name, $0) })
            comparedTarget = target
            selected = Set(sources.map(\.id))
        } catch {
            guard !Task.isCancelled, target == targetID else { return }
            comparisonError = error.localizedDescription
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(L10n("Merge into Target Branch")).font(.title2.weight(.semibold))
            WorktreeTargetPicker(title: L10n("Target Branch"), choices: choices.filter {
                guard let binding = $0.worktree?.projectGitBinding else { return true }
                return binding.isReady && binding.worktreeId == $0.worktree?.worktreeId && binding.branchName == $0.name
            }, selection: $targetID, beforeOpeningSession: { dismiss() })
            Text(L10n("Choose any subset. Parent and child dependencies will be shown in the next review before anything runs."))
                .foregroundStyle(.secondary)
            HStack {
                Button(L10n("Select All")) { selected = Set(sources.map(\.id)) }
                    .buttonStyle(.corptieAction)
                Button(L10n("Clear Selection")) { selected.removeAll() }.buttonStyle(.corptieAction)
            }
            if let comparisonError {
                Text(comparisonError).foregroundStyle(.secondary)
                Button(L10n("Retry")) { attempt += 1 }.buttonStyle(.corptieAction)
            } else if comparedTarget != targetID {
                ProgressView()
            } else if sources.isEmpty {
                Text(L10nFormat("No branches need merging into %@.", targetID))
            }
            List(sources) { branch in
                VStack(alignment: .leading, spacing: 2) {
                    Toggle(isOn: Binding(get: { selected.contains(branch.id) }, set: { value in
                        if value { selected.insert(branch.id) } else { selected.remove(branch.id) }
                    })) {
                        Text(branch.name)
                    }
                    .toggleStyle(.checkbox)
                    .accessibilityIdentifier("worktree.integrate.select.\(branch.worktree?.worktreeId ?? branch.id)")
                    VStack(alignment: .leading, spacing: 3) {
                        WorktreeSessionLinks(associations: branch.worktree?.associations ?? [], beforeOpeningSession: { dismiss() })
                        if let relation = comparisons[branch.name] {
                            Text("↑ \(relation.ahead)  ↓ \(relation.behind) · \(targetID)").font(.caption)
                        }
                        if let tree = branch.worktree, tree.dirty == true {
                            Text(L10nFormat("Uncommitted changes · %d files", tree.changedFiles.count))
                                .font(.caption).foregroundStyle(.orange)
                        }
                        if let hierarchy = branch.worktree?.hierarchy {
                            Text(hierarchy.role == "child"
                                 ? L10n("Child delivery — includes parent and sibling dependencies")
                                 : L10nFormat("Parent delivery · %d child task(s)", hierarchy.childCount))
                                .font(.caption).foregroundStyle(.secondary)
                        }
                    }
                    .padding(.leading, 18)
                }
            }
            if sources.contains(where: { selected.contains($0.id) && $0.worktree?.dirty == true }) {
                Text(L10n("Selected Worktrees with changes will be committed locally before merging.")).font(.callout)
            }
            if choices.contains(where: { $0.worktree == nil && ($0.id == targetID || selected.contains($0.id)) }) {
                Label(L10n("Reviewing creates a Worktree for each selected branch that has none. These Worktrees remain after review."), systemImage: "info.circle")
                    .font(.callout).foregroundStyle(.secondary)
            }
            HStack {
                Button(L10n("Cancel"), role: .cancel) { dismiss() }.buttonStyle(.corptieInline).keyboardShortcut(.cancelAction)
                Spacer()
                Button(L10n("Review Integration Plan")) {
                    onChoose(targetID, selected.sorted())
                    dismiss()
                }
                .buttonStyle(.corptiePrimary)
                .disabled(comparedTarget != targetID || selected.isEmpty || !choices.contains { $0.id == targetID })
                .keyboardShortcut(.defaultAction)
            }
        }
        .padding(20)
        .frame(width: 640, height: 520)
        .task(id: [targetID, String(attempt)]) { await refresh(targetID) }
    }
}

struct WorktreeSessionLinks: View {
    @Environment(\.worktreeDeviceScope) private var scope
    let associations: [ManagedWorktreeAssociation]
    var beforeOpeningSession: () -> Void = {}

    var body: some View {
        ForEach(associations, id: \.logicalSessionId) { association in
            if let id = association.sessionId {
                Button(association.title ?? id) {
                    beforeOpeningSession()
                    AppTabRouter.shared.openWorktreeSession(id, scope: scope)
                }
                .font(.caption)
                .buttonStyle(.corptieLink)
                .lineLimit(1)
            }
        }
    }
}

struct WorktreeTargetPicker: View {
    let title: String
    let choices: [IntegrationBranchChoice]
    @Binding var selection: String
    var beforeOpeningSession: () -> Void = {}

    init(title: String, choices: [IntegrationBranchChoice], selection: Binding<String>, beforeOpeningSession: @escaping () -> Void = {}) {
        self.title = title
        self.choices = choices
        _selection = selection
        self.beforeOpeningSession = beforeOpeningSession
    }

    init(title: String, worktrees: [ManagedWorktree], selection: Binding<String>, beforeOpeningSession: @escaping () -> Void = {}) {
        self.init(title: title, choices: worktrees.map { tree in
            IntegrationBranchChoice(id: tree.worktreeId, name: tree.branchName ?? tree.path, worktree: tree, pendingIntegration: tree.pendingIntegration)
        }, selection: selection, beforeOpeningSession: beforeOpeningSession)
    }

    var body: some View {
        let target = choices.first { $0.id == selection }
        VStack(alignment: .leading, spacing: 2) {
            CorptieConversation.WorktreeTargetPicker(title: title, choices: choices, id: \.id, name: \.name,
                selectedName: target?.name ?? title, selection: $selection) { choice, close in
                WorktreeSessionLinks(associations: choice.worktree?.associations ?? []) {
                    close()
                    beforeOpeningSession()
                }
            }
            if let tree = target?.worktree {
                WorktreeSessionLinks(associations: tree.associations, beforeOpeningSession: beforeOpeningSession)
            }
        }
    }
}

struct WorktreeIntegrationStepsView: View {
    let steps: [WorktreeIntegrationGraphStep]

    var body: some View {
        DisclosureGroup(L10n("Integration Steps")) {
            ForEach(steps) { step in
                HStack(alignment: .top, spacing: 6) {
                    Image(systemName: symbol(for: step.status))
                        .foregroundStyle(step.status == "completed" ? Color.green : Color.secondary)
                        .accessibilityLabel(L10n(step.status ?? "pending"))
                    Text(step.label).textSelection(.enabled)
                }
                .font(.caption)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.vertical, 2)
            }
        }
        .accessibilityIdentifier("worktree.integrate.steps")
    }

    private func symbol(for status: String?) -> String {
        switch status {
        case "completed": "checkmark.circle.fill"
        case "running": "arrow.triangle.merge"
        case "waiting": "pause.circle"
        default: "circle"
        }
    }
}
