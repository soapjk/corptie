import SwiftUI

struct IntegrationBranchChoice: Identifiable {
    let id: String
    let name: String
    let worktree: ManagedWorktree?
    let pendingIntegration: Bool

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

struct WorktreeMainIntegrationSelection: View {
    private let choices: [IntegrationBranchChoice]
    private let mainBranch: String?
    let onChoose: (String, [String]) -> Void
    @State private var targetID: String
    @Environment(\.dismiss) private var dismiss
    @State private var selected: Set<String>

    init(project: ManagedGitRepository, onChoose: @escaping (String, [String]) -> Void) {
        let choices = IntegrationBranchChoice.choices(in: project)
        let mainBranch = project.worktrees.first { $0.worktreeId == project.mainWorktreeId }?.branchName ?? project.mainBranch
        self.choices = choices
        self.mainBranch = mainBranch
        self.onChoose = onChoose
        _targetID = State(initialValue: mainBranch ?? "")
        _selected = State(initialValue: Set(choices.filter { $0.name != mainBranch && $0.pendingIntegration }.map(\.id)))
    }

    private var sources: [IntegrationBranchChoice] { choices.filter { $0.name != targetID && $0.name != mainBranch } }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(L10n("Merge into Target Branch")).font(.title2.weight(.semibold))
            WorktreeTargetPicker(title: L10n("Target Branch"), choices: choices, selection: $targetID, beforeOpeningSession: { dismiss() })
            Text(L10n("Choose any subset. Parent and child dependencies will be shown in the next review before anything runs."))
                .foregroundStyle(.secondary)
            HStack {
                Button(L10n("Select All")) { selected = Set(sources.map(\.id)) }
                Button(L10n("Clear Selection")) { selected.removeAll() }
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
            if choices.contains(where: { $0.worktree == nil && ($0.id == targetID || selected.contains($0.id)) }) {
                Label(L10n("Reviewing creates a Worktree for each selected branch that has none. These Worktrees remain after review."), systemImage: "info.circle")
                    .font(.callout).foregroundStyle(.secondary)
            }
            HStack {
                Button(L10n("Cancel"), role: .cancel) { dismiss() }.keyboardShortcut(.cancelAction)
                Spacer()
                Button(L10n("Review Integration Plan")) {
                    onChoose(targetID, selected.sorted())
                    dismiss()
                }
                .buttonStyle(.borderedProminent)
                .disabled(selected.isEmpty || !choices.contains { $0.id == targetID })
                .keyboardShortcut(.defaultAction)
            }
        }
        .padding(20)
        .frame(width: 640, height: 520)
        .onChange(of: targetID) { _, target in selected.remove(target) }
    }
}

struct WorktreeSessionLinks: View {
    let associations: [ManagedWorktreeAssociation]
    var beforeOpeningSession: () -> Void = {}

    var body: some View {
        ForEach(associations, id: \.logicalSessionId) { association in
            if let id = association.sessionId {
                Button(association.title ?? id) {
                    beforeOpeningSession()
                    AppTabRouter.shared.openSession(id, source: .userSelection)
                }
                .font(.caption)
                .buttonStyle(.link)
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
    @State private var expanded = false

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
        HStack(alignment: .top) {
            Text(title)
            VStack(alignment: .leading, spacing: 2) {
                let target = choices.first { $0.id == selection }
                Button { expanded.toggle() } label: {
                    Label(target?.name ?? title, systemImage: "chevron.up.chevron.down")
                }
                .popover(isPresented: $expanded) {
                    List(choices) { choice in
                        VStack(alignment: .leading, spacing: 2) {
                            Button {
                                selection = choice.id
                                expanded = false
                            } label: {
                                HStack {
                                    Text(choice.name)
                                    Spacer()
                                    if selection == choice.id { Image(systemName: "checkmark") }
                                }.contentShape(Rectangle())
                            }.buttonStyle(.plain)
                            WorktreeSessionLinks(associations: choice.worktree?.associations ?? []) {
                                expanded = false
                                beforeOpeningSession()
                            }
                        }
                    }.frame(width: 340, height: 240)
                }
                if let tree = target?.worktree { WorktreeSessionLinks(associations: tree.associations, beforeOpeningSession: beforeOpeningSession) }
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
