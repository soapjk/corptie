import AppKit
import CorptieClientCore
import CorptieConversation
import SwiftUI

/// Presentation-only policies. No Git, Provider, network, or filesystem work.
enum WorktreeLayoutMode: Equatable {
    case compact, twoColumns, threeColumns

    static let sideBySideWidth: CGFloat = 320 + 1 + 420

    static func listWidth(preferred: CGFloat, available: CGFloat) -> CGFloat {
        min(max(320, preferred), 520, max(320, available - 421))
    }

    static func listHeight(available: CGFloat, collapsed: Bool) -> CGFloat {
        if collapsed { return max(0, available - 55) }
        return available < 640 ? 258 : min(390, max(252, (available * 0.42).rounded()))
    }

    func resized(to width: CGFloat) -> Self {
        guard width.isFinite else { return self }
        switch self {
        case .compact:
            return width >= 994 ? .threeColumns : width >= 764 ? .twoColumns : .compact
        case .twoColumns:
            return width < Self.sideBySideWidth ? .compact : width >= 994 ? .threeColumns : .twoColumns
        case .threeColumns:
            return width < Self.sideBySideWidth ? .compact : width < 970 ? .twoColumns : .threeColumns
        }
    }
}

/// Indexed once per workspace inventory change, never by scanning projects in a row.
struct WorktreeProjectIcons: Equatable {
    private var sources: [String: ConsoleProjectIconSource] = [:]

    init(projects: [Project] = [], repositories: [GitRepository] = [], workspaces: [WorkspaceResource] = []) {
        let roots = ConsoleProjectIconSource.workspaceRoots(repositories: repositories, workspaces: workspaces)
        for workspace in workspaces {
            sources[workspace.id] = .init(avatar: nil, root: roots[workspace.id])
        }
        for project in projects.reversed() {
            let id = project.workspaceId
            sources[id] = .init(avatar: project.avatarPath, root: roots[id])
        }
    }

    func source(for repository: ManagedRepository?, local: Bool) -> ConsoleProjectIconSource {
        // A paired device's paths are never valid inputs for the local icon loader.
        guard local, let repository else { return .init(avatar: nil, root: nil) }
        if let id = repository.workspaceId, let source = sources[id] { return source }
        return .init(avatar: nil, root: repository.mainPath ?? repository.path)
    }
}

enum WorktreeDetailTab: String, CaseIterable {
    case overview, changes, execution
    @MainActor var title: String {
        switch self {
        case .overview: L10n("Overview")
        case .changes: L10n("Changes")
        case .execution: L10n("Execution Record")
        }
    }
}

enum WorktreeStatusFilter: String, CaseIterable {
    case all, attention, changed, unavailable
    @MainActor var title: String {
        switch self {
        case .all: L10n("All")
        case .attention: L10n("Needs Attention")
        case .changed: L10n("Has Changes")
        case .unavailable: L10n("Unavailable")
        }
    }
    func includes(_ tree: ManagedWorktree) -> Bool {
        if tree.availability == "missing" { return self == .unavailable }
        return switch self {
        case .all: true
        case .attention: tree.availability != "available" || tree.dirty == nil || tree.isLocked
            || tree.operationState != nil || !tree.conflictFiles.isEmpty || tree.pendingIntegration
        case .changed: tree.dirty == true
        case .unavailable: tree.availability != "available"
        }
    }

    func includes(_ branch: ManagedLocalBranch) -> Bool {
        guard branch.worktreeId == nil else { return false }
        switch self {
        case .all: return true
        case .attention:
            return branch.upstreamGone || ((branch.ahead ?? 0) > 0 && (branch.behind ?? 0) > 0)
                || (branch.mainComparison?.ahead ?? 0) > 0 || branch.pendingIntegration
        case .changed, .unavailable: return false
        }
    }
}

@MainActor
enum WorktreePresentationPolicy {
    static func matches(_ query: String, values: [String]) -> Bool {
        let words = query.split(whereSeparator: \.isWhitespace)
        return words.allSatisfy { word in values.contains { $0.localizedStandardContains(String(word)) } }
    }

    static func batchBlocker(_ tree: ManagedWorktree) -> String? {
        if tree.isProjectMaintenance == true { return "请在项目设置中发起跨版本交付。" }
        if tree.projectGitBinding?.isReady == false { return L10n("This Worktree is unavailable.") }
        if tree.hierarchy != nil { return L10n("Use the parent-child integration actions for this Worktree.") }
        if tree.availability != "available" { return L10n("This Worktree is unavailable.") }
        if tree.isDetached || tree.branchName == nil { return L10n("This Worktree has no named branch.") }
        if tree.operationState != nil { return L10n("A Git operation is in progress.") }
        if !tree.conflictFiles.isEmpty { return L10n("Resolve conflicts before selecting this Worktree.") }
        return nil
    }

    static func sessionTitle(_ tree: ManagedWorktree) -> String? {
        guard tree.associations.count == 1, let session = tree.associations.first else { return nil }
        return [session.title, session.taskTitle].compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
            .first { !$0.isEmpty }
    }

    static func belongsInMergedGroup(_ tree: ManagedWorktree) -> Bool {
        guard tree.mergedIntoMain == true, tree.dirty == false, !tree.isMaintenanceRoot,
              !tree.isDetached, !tree.isStaleRegistration, !WorktreeStatusFilter.attention.includes(tree),
              tree.availability == "available" else { return false }
        if let hierarchy = tree.hierarchy, hierarchy.childCount > 0 {
            return hierarchy.integratedChildCount == hierarchy.childCount
        }
        return true
    }

    static func changeSummary(_ tree: ManagedWorktree) -> String {
        if tree.availability != "available" || tree.dirty == nil { return L10n("Unable to confirm local changes. Refresh or inspect the local directory.") }
        if !tree.changedFiles.isEmpty { return L10nFormat("%d uncommitted files", tree.changedFiles.count) }
        return tree.dirty == true ? L10n("Changes detected; the file list was not provided.") : L10n("No uncommitted files")
    }

    static func localState(_ tree: ManagedWorktree) -> (title: String, symbol: String, color: Color) {
        if tree.availability != "available" { return (L10n("Unavailable"), "exclamationmark.triangle", .red) }
        if !tree.conflictFiles.isEmpty { return (L10n("Conflicts"), "exclamationmark.triangle", .orange) }
        if tree.operationState != nil { return (L10n("Operation in progress"), "clock", .orange) }
        if tree.isLocked { return (L10n("Locked"), "lock", .orange) }
        guard let dirty = tree.dirty else { return (L10n("Unknown"), "questionmark.circle", .secondary) }
        return dirty ? (L10n("Has Changes"), "pencil.circle", .orange) : (L10n("Clean"), "checkmark.circle", .secondary)
    }
}

/// Rebuilt only when inventory/query changes, never on job progress or row rendering.
@MainActor
struct WorktreeListProjection {
    let trees: [ManagedWorktree]
    let matches: Set<String>
    let parentIDs: Set<String>
    let isFiltering: Bool
    let eligibleMatches: [String]
    let firstMergedID: String?
    private let byID: [String: ManagedWorktree]
    private let eligibleIDs: Set<String>
    private let roots: [ManagedWorktree]
    private let childrenByParent: [String: [ManagedWorktree]]

    init(trees: [ManagedWorktree] = [], query: String = "", filter: WorktreeStatusFilter = .all) {
        self.trees = trees
        isFiltering = !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || filter != .all
        matches = Set(trees.filter { tree in
            guard filter.includes(tree) else { return false }
            if query.isEmpty { return true }
            let names = tree.associations.flatMap { [$0.title ?? "", $0.taskTitle ?? ""] }
            return WorktreePresentationPolicy.matches(query, values: [tree.branchName ?? "", tree.path, tree.headOid ?? ""] + names)
        }.map(\.worktreeId))
        let byID = Dictionary(uniqueKeysWithValues: trees.map { ($0.worktreeId, $0) })
        self.byID = byID
        var parents = Set<String>()
        for id in matches {
            var next = byID[id]?.hierarchy?.parentWorktreeId
            var visited = Set<String>([id])
            while let parent = next, visited.insert(parent).inserted {
                parents.insert(parent)
                next = byID[parent]?.hierarchy?.parentWorktreeId
            }
        }
        parentIDs = parents
        let matchedIDs = matches
        let eligible = WorktreeBatchSelectionPolicy.eligibleSources(in: trees)
        eligibleIDs = Set(eligible.map(\.worktreeId))
        eligibleMatches = eligible.filter { matchedIDs.contains($0.worktreeId) }.map(\.worktreeId)
        let included = trees.filter { matchedIDs.contains($0.worktreeId) || (parents.contains($0.worktreeId) && $0.availability != "missing") }
        let index = TaskHierarchyIndex(nodes: included.map { .init(id: $0.worktreeId, projectId: "inventory", parentWorkerSessionId: $0.hierarchy?.parentWorktreeId) })
        // Keep a family together even if a dirty child is collapsed or excluded by the search.
        var active = Set<String>()
        for tree in trees where !WorktreePresentationPolicy.belongsInMergedGroup(tree) {
            var id: String? = tree.worktreeId
            while let current = id, active.insert(current).inserted {
                id = byID[current]?.hierarchy?.parentWorktreeId
            }
        }
        let candidates = (index.rootIDsByProject["inventory"] ?? []).compactMap { byID[$0] }
        let merged = candidates.filter { !active.contains($0.worktreeId) }
        firstMergedID = merged.first?.worktreeId
        roots = candidates.filter(\.isMaintenanceRoot)
            + candidates.filter { !$0.isMaintenanceRoot && active.contains($0.worktreeId) } + merged
        childrenByParent = index.childrenByParentID.mapValues { ids in ids.compactMap { byID[$0] } }
    }

    func batchBlocker(_ tree: ManagedWorktree, selected: [String]) -> String? {
        if let reason = WorktreePresentationPolicy.batchBlocker(tree) { return reason }
        guard eligibleIDs.contains(tree.worktreeId) else {
            return L10n("No compatible target is available for these Worktrees.")
        }
        if let first = selected.first.flatMap({ byID[$0] }), first.projectGitBinding != tree.projectGitBinding {
            return L10n("Only Worktrees in the same project can be selected together.")
        }
        return nil
    }

    func batchMatches(selected: [String], mainID: String) -> [String] {
        let matches = eligibleMatches.compactMap { byID[$0] }
        let first = selected.first.flatMap { byID[$0] }
            ?? matches.first { $0.projectGitBinding?.worktreeId == mainID }
            ?? matches.first
        return matches.filter { $0.projectGitBinding == first?.projectGitBinding }.map(\.worktreeId)
    }

    func visible(expanded: Set<String>, repositoryID: String) -> [ManagedWorktree] {
        // The inventory index and batch eligibility were prepared on data/query change.
        // Expansion only concatenates the already prepared visible row groups.
        let expandedIDs = isFiltering ? expanded.union(parentIDs) : expanded
        var result: [ManagedWorktree] = []
        var stack=Array(roots.reversed())
        var seen=Set<String>()
        while let tree=stack.popLast() {
            guard seen.insert(tree.worktreeId).inserted else { continue }
            result.append(tree)
            if expandedIDs.contains(tree.worktreeId) { stack.append(contentsOf:(childrenByParent[tree.worktreeId] ?? []).reversed()) }
        }
        return result
    }

}

@MainActor
enum WorktreeBatchSelectionPolicy {
    private static func canTarget(_ tree: ManagedWorktree) -> Bool {
        tree.availability == "available" && !tree.isDetached && tree.branchName != nil
            && tree.hierarchy == nil && tree.operationState == nil && tree.conflictFiles.isEmpty
    }

    static func eligibleSources(in trees: [ManagedWorktree]) -> [ManagedWorktree] {
        // Search limits sources only. A valid target can be outside the visible results.
        let targets = trees.filter { canTarget($0) }
        let unassigned = targets.filter { $0.projectGitBinding == nil }.count
        let byID = Dictionary(uniqueKeysWithValues: targets.map { ($0.worktreeId, $0) })
        return trees.filter { tree in
            guard WorktreePresentationPolicy.batchBlocker(tree) == nil else { return false }
            guard let binding = tree.projectGitBinding else { return unassigned > 1 }
            guard let id = binding.worktreeId, let target = byID[id], id != tree.worktreeId else { return false }
            return target.projectGitBinding == binding && target.branchName == binding.branchName
        }
    }

    static func reconcile(_ ids: [String], trees: [ManagedWorktree]) -> [String] {
        let eligible = Dictionary(uniqueKeysWithValues: eligibleSources(in: trees).map { ($0.worktreeId, $0) })
        let available = ids.compactMap { eligible[$0] }
        return available.filter { $0.projectGitBinding == available.first?.projectGitBinding }.map(\.worktreeId)
    }

    static func targets(for ids: [String], trees: [ManagedWorktree], converging: Bool) -> [ManagedWorktree] {
        let selected = Set(ids)
        let sources = trees.filter { selected.contains($0.worktreeId) }
        guard let first = sources.first, sources.count == ids.count, sources.allSatisfy({
            WorktreePresentationPolicy.batchBlocker($0) == nil && $0.projectGitBinding == first.projectGitBinding
        }) else { return [] }
        return trees.filter { tree in
            guard canTarget(tree) else { return false }
            if converging { return selected.contains(tree.worktreeId) }
            if ids.count == 1 && selected.contains(tree.worktreeId) { return false }
            if let binding = tree.projectGitBinding, binding.branchName != tree.branchName { return false }
            return ClientWorktreeProjectBinding.allows(source: first.projectGitBinding,
                target: tree.projectGitBinding, targetID: tree.worktreeId)
        }
    }

    static func adding(_ matches: [String], to selected: [String]) -> [String] {
        var seen = Set(selected)
        return selected + matches.filter { seen.insert($0).inserted }
    }
}

struct WorktreePanel: ViewModifier {
    var sidebar = false
    func body(content: Content) -> some View {
        content
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            // Paint the complete column, including title-bar and bottom safe areas.
            // Content keeps its own safe-area layout; no rounded card clips the canvas.
            .background((sidebar ? WorkbenchStyle.sidebarColor : WorkbenchStyle.canvas)
                .ignoresSafeArea(.container, edges: .vertical))
    }
}

struct WorktreeDiffResponse: Decodable {
    struct File: Decodable, Identifiable {
        let path: String
        let status: String
        var id: String { path }
    }
    struct Patch: Decodable {
        let text: String
        let truncated: Bool
    }
    let files: [File]?
    let working: Patch?
    let staged: Patch?
    let kind: String?
}

struct WorktreeChangesView: View {
    let tree: ManagedWorktree
    let revision: String
    let load: (String?) async throws -> WorktreeDiffResponse
    @State private var files: [WorktreeDiffResponse.File] = []
    @State private var selection: String?
    @State private var listError: String?
    @State private var refresh = 0

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                if !files.isEmpty {
                    CorptiePicker(L10n("Changed file"), selection: $selection) {
                        ForEach(files) { file in
                            Text("\(file.status)   \(file.path)").tag(Optional(file.path))
                        }
                    }.labelsHidden().accessibilityLabel(L10n("Changed file"))
                }
                Spacer()
                Button { refresh += 1 } label: { Image(systemName: "arrow.clockwise") }
                    .buttonStyle(.corptieInline)
                    .help(L10n("Refresh")).accessibilityLabel(L10n("Refresh"))
            }
            if let listError {
                Text(listError).foregroundStyle(.secondary)
            } else if let selection {
                WorktreePatchView { try await load(selection) }
                    .id([selection, revision, String(refresh)])
            } else if loading {
                ProgressView().controlSize(.small)
            } else {
                Text(L10n("No changed files")).foregroundStyle(.secondary)
            }
            if !tree.conflictFiles.isEmpty {
                Label(L10n("Conflicting Files"), systemImage: "exclamationmark.triangle").foregroundStyle(.orange)
                ForEach(tree.conflictFiles, id: \.self) { Text($0).textSelection(.enabled) }
            }
        }
        .task(id: [revision, String(refresh)]) {
            loading = true
            listError = nil
            do {
                let response = try await load(nil)
                try Task.checkCancellation()
                files = response.files ?? []
                if !files.contains(where: { $0.path == selection }) { selection = files.first?.path }
            } catch {
                guard !Task.isCancelled else { return }
                listError = error.localizedDescription
            }
            loading = false
        }
    }

    @State private var loading = true
}

private struct WorktreePatchView: View {
    let load: () async throws -> WorktreeDiffResponse
    @State private var response: WorktreeDiffResponse?
    @State private var error: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let error {
                Text(error).foregroundStyle(.secondary)
            } else if let response {
                if let patch = response.staged, !patch.text.isEmpty { section("Staged changes", patch) }
                if let patch = response.working, !patch.text.isEmpty { section("Working tree changes", patch) }
                if (response.working?.text ?? "").isEmpty && (response.staged?.text ?? "").isEmpty {
                    Text(L10n(response.kind == "large" ? "File too large to preview" : "No line diff available"))
                        .foregroundStyle(.secondary)
                }
            } else {
                ProgressView().controlSize(.small)
            }
        }.task {
            do {
                let result = try await load()
                try Task.checkCancellation()
                response = result
            } catch {
                ClientFailureDiagnostics.log(error, operation: "WorktreePresentation." + #function)
                if !Task.isCancelled { self.error = error.localizedDescription }
            }
        }
    }

    private func section(_ title: String, _ patch: WorktreeDiffResponse.Patch) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(L10n(title)).font(.headline)
            WorktreePatchText(text: patch.text).frame(height: 300)
            if patch.truncated { Text(L10n("Diff preview truncated")).font(.caption) }
        }
    }
}

private struct WorktreePatchText: NSViewRepresentable {
    let text: String

    func makeNSView(context: Context) -> NSScrollView {
        let scroll = NSTextView.scrollableTextView()
        if let view = scroll.documentView as? NSTextView {
            view.isEditable = false
            view.font = .monospacedSystemFont(ofSize: NSFont.smallSystemFontSize, weight: .regular)
            view.textContainerInset = NSSize(width: 6, height: 6)
            view.isAutomaticLinkDetectionEnabled = false
        }
        return scroll
    }

    func updateNSView(_ scroll: NSScrollView, context: Context) {
        guard let view = scroll.documentView as? NSTextView, view.string != text,
              let storage = view.textStorage else { return }
        storage.beginEditing()
        storage.setAttributedString(NSAttributedString(string: text, attributes: [
            .font: NSFont.monospacedSystemFont(ofSize: NSFont.smallSystemFontSize, weight: .regular),
            .foregroundColor: NSColor.labelColor
        ]))
        let string = text as NSString
        var offset = 0
        while offset < string.length {
            let range = string.lineRange(for: NSRange(location: offset, length: 0))
            let color: NSColor? = switch string.character(at: offset) {
            case 43: .systemGreen
            case 45: .systemRed
            case 64: .systemBlue
            default: nil
            }
            if let color { storage.addAttribute(.foregroundColor, value: color, range: range) }
            offset = NSMaxRange(range)
        }
        storage.endEditing()
        view.scrollRangeToVisible(NSRange(location: 0, length: 0))
    }
}

struct WorktreeAuditView: View {
    let job: WorktreeIntegrationJob
    let worktreeID: String
    @State private var onlyCurrentTree = false
    var body: some View {
        LazyVStack(alignment: .leading, spacing: 12) {
            Text(L10n("The latest integration job for this repository, not a complete operation history."))
                .font(WorkbenchTypography.font(for: .help)).foregroundStyle(.secondary)
            Text(job.id).font(WorkbenchTypography.font(for: .technical)).textSelection(.enabled)
            Text(L10nFormat("Created: %@", job.createdAt)).font(.subheadline)
            Text(L10nFormat("Updated: %@", job.updatedAt)).font(.subheadline)
            if let at = job.confirmedAt { Text(L10nFormat("Confirmed: %@", at)).font(.subheadline) }
            if let at = job.completedAt { Text(L10nFormat("Completed: %@", at)).font(.subheadline) }
            if !job.plan.items.contains(where: { $0.worktreeId == worktreeID }) {
                Text(L10n("This Worktree did not participate in this job.")).foregroundStyle(.secondary)
            }
            Toggle(L10n("Current Worktree and job-level events only"), isOn: $onlyCurrentTree)
                .toggleStyle(.checkbox)
            if job.audit.isEmpty { Text(L10n("This job did not provide event records.")).foregroundStyle(.secondary) }
            ForEach(job.audit.indices, id: \.self) { index in
                let event = job.audit[index]
                if !onlyCurrentTree || event.worktreeId == nil || event.worktreeId == worktreeID {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(event.at).font(WorkbenchTypography.font(for: .metadata)).foregroundStyle(.secondary)
                        Text(event.event).textSelection(.enabled)
                        if let id = event.worktreeId { Text(id).font(WorkbenchTypography.font(for: .technical)).textSelection(.enabled) }
                        if let code = event.code { Text(code).font(WorkbenchTypography.font(for: .technical)).textSelection(.enabled) }
                    }.frame(maxWidth: .infinity, alignment: .leading)
                    Divider()
                }
            }
        }
    }
}

struct WorktreeDeletionReview: Identifiable {
    let repositoryID: String
    let repositoryName: String
    let tree: ManagedWorktree
    var id: String { "\(repositoryID):\(tree.worktreeId)" }
}

struct WorktreeDeletionConfirmation: View {
    let review: WorktreeDeletionReview
    let onConfirm: () -> Void
    @Environment(\.dismiss) private var dismiss
    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text(L10n(review.tree.isStaleRegistration ? "Clean stale registration?" : "Delete this Worktree?")).font(WorkbenchTypography.font(for: .pageTitle))
            Text(review.repositoryName).font(.headline)
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    Text(review.tree.branchName ?? L10n("Detached HEAD")).font(.headline)
                    Text(review.tree.path).textSelection(.enabled)
                    Text(L10n(review.tree.isStaleRegistration ? "The Worktree directory no longer exists. Only its Git registration will be removed. Local branches will be retained." : "The Worktree directory and its local branch will be permanently removed. This action cannot be undone here."))
                }.frame(maxWidth: .infinity, alignment: .leading)
            }
            HStack {
                Spacer()
                Button(L10n("Cancel")) { dismiss() }.buttonStyle(.corptieInline).keyboardShortcut(.cancelAction)
                Button(L10n(review.tree.isStaleRegistration ? "Clean Stale Registration" : "Delete Worktree and Local Branch"), role: .destructive) {
                    dismiss()
                    onConfirm()
                }.buttonStyle(.corptieAction).accessibilityIdentifier("worktree.delete.confirm")
            }
        }.padding(24).frame(width: 640, height: 340).background(WorkbenchStyle.canvas)
    }
}
