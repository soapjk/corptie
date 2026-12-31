import SwiftUI
import CorptieClientCore
import CorptieConversation

struct PadRepositoryChoices: View {
    let sources: [PadPhoneControlSource]
    let selectedHost: String?
    let selectedID: String?
    let gateway: PadConnection
    let choose: (PadPhoneControlSource, String) -> Void
    @State private var query = ""

    var body: some View {
        let term = query.trimmingCharacters(in: .whitespacesAndNewlines)
        let matches = sources.map { source in
            let items = source.store.visibleItems(.repositories)
            if term.isEmpty || source.device.name.localizedStandardContains(term) { return items }
            return items.filter { $0.name.localizedStandardContains(term) }
        }
        VStack(spacing: 8) {
            PhoneSearchField(prompt: PadL10n("搜索项目或设备"), query: $query, identifier: "worktree.project.search")
                .worktreeSearchStyle().padding(.horizontal)
            List {
                ForEach(Array(sources.enumerated()), id: \.element.id) { index, source in
                    let store = source.store
                    ForEach(matches[index]) { item in
                        let selected = selectedHost == source.id && selectedID == item.id
                        Button { choose(source, item.id) } label: {
                            HStack(spacing: 12) {
                                ObjectiveAvatarView(objectiveID: item.id, name: item.name, size: 36, style: .appIcon)
                                VStack(alignment: .leading, spacing: 4) {
                                    Text(item.name).font(.body.weight(.medium)).lineLimit(1).truncationMode(.middle)
                                    HStack(spacing: 5) {
                                        if source.hostID != nil {
                                            DeviceBadge(id: source.device.id, icon: gateway.icon(for: source.device), side: 15)
                                        }
                                        Text(source.device.name).lineLimit(1).truncationMode(.middle)
                                        if let count = item.worktreeCount { Text("· \(count) 个工作树") }
                                    }.font(.caption).foregroundStyle(.secondary)
                                }
                                Spacer(minLength: 0)
                                if selected { Image(systemName: "checkmark").fontWeight(.semibold) }
                            }.frame(minHeight: 52)
                        }
                        .buttonStyle(.corptieRow)
                        .accessibilityAddTraits(selected ? .isSelected : [])
                        .accessibilityIdentifier("worktree.project.\(source.device.id).\(item.id)")
                    }
                    if let error = store.errors[.repositories] {
                        Text("\(source.device.name) · \(error)").font(.footnote).foregroundStyle(.secondary)
                    }
                    if store.loading.contains(.repositories) {
                        ProgressView().accessibilityLabel("正在同步仓库")
                    } else if store.cursors[.repositories] != nil {
                        Button { Task { await source.refresh(.repositories, more: true) } } label: {
                            Label("加载更多仓库 · \(source.device.name)", systemImage: "chevron.down")
                        }.buttonStyle(.corptieActionRow)
                    }
                }
            }
            .listStyle(.plain)
            .overlay {
                if matches.allSatisfy(\.isEmpty), sources.allSatisfy({ source in
                    let store = source.store
                    return !store.loading.contains(.repositories) && store.cursors[.repositories] == nil
                        && store.errors[.repositories] == nil
                }) {
                    ContentUnavailableView {
                        Label(PadL10n(term.isEmpty ? "暂无可用仓库" : "没有匹配的项目"), systemImage: "folder")
                    }
                }
            }
        }
        .navigationTitle("切换项目")
        #if os(iOS)
        .navigationBarTitleDisplayMode(.inline)
        #endif
    }
}

extension View {
    func worktreeSearchStyle() -> some View {
        textFieldStyle(.plain)
            .autocorrectionDisabled()
            .background(.primary.opacity(0.055), in: RoundedRectangle(cornerRadius: 9))
            .overlay { RoundedRectangle(cornerRadius: 9).stroke(.primary.opacity(0.08)) }
    }

    @ViewBuilder func worktreeColumn(layout: PadWorkspaceLayoutPolicy.Columns, width: PadWorkspaceColumnWidth?) -> some View {
        if let width { modifier(PadWorkspaceColumnFrame(layout: layout, width: width)) }
        else { frame(width: layout.listWidth(for: PadWorkspaceLayoutPolicy.preferredOutlineWidth)) }
    }

    func worktreePanel() -> some View {
        padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(.primary.opacity(0.035), in: RoundedRectangle(cornerRadius: 14))
    }
}

enum PadWorktreeFilter: CaseIterable {
    case all, pending, attention
}

extension ClientManagedWorktree {
    var worktreeTitle: String {
        let association = associations.first(where: \.active) ?? associations.first
        if let name = association?.taskTitle ?? association?.title, !name.isEmpty { return name }
        if isMaintenanceRoot { return PadL10n(isMain ? "主工作树" : "项目维护工作树") }
        return branchName ?? PadL10n("游离 HEAD")
    }

    var needsAttention: Bool {
        !conflictFiles.isEmpty || operationState != nil || isLocked || availability != "available" || isStaleRegistration
    }

    var readyForHistory: Bool {
        !isMaintenanceRoot && mergedIntoMain == true && !pendingIntegration && !needsAttention && dirty == false
            && hierarchy == nil
    }

    var branchLabel: String { branchName ?? path }

    var displayState: (String, Color) {
        if !conflictFiles.isEmpty {
            return (String(format: PadL10n("%lld 个冲突"), conflictFiles.count), .red)
        }
        if isStaleRegistration { return (PadL10n("登记失效"), .red) }
        if availability != "available" { return (PadL10n("不可用"), .red) }
        if isLocked { return (PadL10n("已锁定"), .orange) }
        if operationState != nil { return (PadL10n("操作中"), .orange) }
        if dirty == true {
            return (changedFiles.isEmpty ? PadL10n("未提交") :
                String(format: PadL10n("%lld 项修改"), changedFiles.count), .orange)
        }
        if let hierarchy { return (PadL10n(hierarchy.role == "child" ? "子分支" : "集成分支"), .blue) }
        if isMaintenanceRoot { return (PadL10n(dirty == false ? "干净" : "主工作树"), dirty == false ? .green : .secondary) }
        if pendingIntegration { return (PadL10n("待合并"), .blue) }
        if mergedIntoMain == true { return (PadL10n("已合并"), .green) }
        if synchronizedWithMain == nil { return (PadL10n("未比较"), .secondary) }
        return (PadL10n(synchronizedWithMain == true ? "已同步" : "未同步"), .secondary)
    }
}

struct PadWorktreeGroups {
    private(set) var roots: [ClientManagedWorktree] = []
    private(set) var tasks: [ClientManagedWorktree] = []
    private(set) var merged: [ClientManagedWorktree] = []
    private(set) var count = 0
    private(set) var pending = 0
    private(set) var attention = 0
    private(set) var parents = Set<String>()

    init(_ trees: [ClientManagedWorktree], filter: PadWorktreeFilter = .all,
         query: String = "", collapsed: Set<String> = []) {
        let term = query.trimmingCharacters(in: .whitespacesAndNewlines)
        var nested = false
        for tree in trees where tree.availability != "missing" {
            count += 1
            if tree.pendingIntegration { pending += 1 }
            if tree.needsAttention { attention += 1 }
            if filter == .pending && !tree.pendingIntegration { continue }
            if filter == .attention && !tree.needsAttention { continue }
            if !term.isEmpty && !(tree.branchName?.localizedStandardContains(term) == true ||
                tree.worktreeTitle.localizedStandardContains(term) || tree.path.localizedStandardContains(term)) { continue }
            if tree.isMaintenanceRoot { roots.append(tree) }
            else if tree.readyForHistory { merged.append(tree) }
            else {
                tasks.append(tree)
                if tree.hierarchy?.parentWorktreeId != nil { nested = true }
            }
        }
        // A search or filter always reveals matching descendants, including those of a collapsed parent.
        guard nested, filter == .all, term.isEmpty else { return }
        let ids = Set(tasks.map(\.id))
        let groups = Dictionary(grouping: tasks) { tree in
            tree.hierarchy?.parentWorktreeId.flatMap { ids.contains($0) ? $0 : nil }
        }
        parents = Set(groups.keys.compactMap { $0 })
        var stack = Array((groups[nil] ?? []).reversed())
        var seen = Set<String>()
        tasks.removeAll(keepingCapacity: true)
        while let tree = stack.popLast() {
            guard seen.insert(tree.id).inserted else { continue }
            tasks.append(tree)
            if !collapsed.contains(tree.id), let children = groups[tree.id] {
                stack.append(contentsOf: children.reversed())
            }
        }
    }
}

struct PadWorktreeBadge: View {
    let tree: ClientManagedWorktree

    var body: some View {
        let (title, color) = tree.displayState
        HStack(spacing: 5) {
            Circle().fill(color).frame(width: 6, height: 6)
            Text(title).font(.caption.weight(.medium))
        }
        .foregroundStyle(color).fixedSize(horizontal: true, vertical: false)
    }
}

struct PadWorktreeIndex: View {
    let inventory: ClientManagedGitRepository
    let selectedID: String?
    let busyIDs: Set<String>
    @Binding var searching: Bool
    var switching = false
    let select: (String) -> Void
    @State private var query = ""
    @State private var expandedHistory = false
    @State private var collapsed = Set<String>()
    @State private var filter = PadWorktreeFilter.all
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        let groups = PadWorktreeGroups(inventory.worktrees, filter: filter, query: query, collapsed: collapsed)
        VStack(spacing: 8) {
            if !switching {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text("工作树").font(.title.bold())
                    Text("\(groups.count)").font(.title3).foregroundStyle(.secondary)
                    Spacer()
                }
                .padding(.horizontal).padding(.top, 8)
            }
            if searching || switching {
                PhoneSearchField(prompt: PadL10n("搜索任务或分支"), query: $query, identifier: "worktree.search")
                    .worktreeSearchStyle().padding(.horizontal)
            } else {
                CorptieSegmentedControl(PadL10n("筛选工作树"), options: PadWorktreeFilter.allCases, selection: $filter) {
                    switch $0 {
                    case .all: PadL10n("全部")
                    case .pending: PadL10n("待合并") + " \(groups.pending)"
                    case .attention: PadL10n("需处理") + " \(groups.attention)"
                    }
                }.padding(.horizontal)
            }
            List {
                rows(groups.roots)
                if !groups.tasks.isEmpty {
                    Section {
                        rows(groups.tasks, parents: groups.parents)
                    } header: {
                        Text("任务工作树").textCase(nil).font(.subheadline.weight(.medium))
                    }
                }
                if !groups.merged.isEmpty {
                    let expanded = switching || expandedHistory || !query.isEmpty
                    if !switching && query.isEmpty {
                        Button { expandedHistory = !expanded } label: {
                            HStack(spacing: 10) {
                                Image(systemName: "arrow.triangle.merge")
                                Text("已合并")
                                Spacer()
                                Text("\(groups.merged.count)").monospacedDigit()
                                Image(systemName: expanded ? "chevron.up" : "chevron.down").font(.caption)
                            }.frame(minHeight: 44)
                        }.buttonStyle(.corptieRow).accessibilityIdentifier("worktree.history")
                    }
                    if expanded { rows(groups.merged) }
                }
            }
            .listStyle(.plain)
            .scrollDismissesKeyboard(.immediately)
            .overlay {
                if groups.tasks.isEmpty && groups.roots.isEmpty && groups.merged.isEmpty {
                    if groups.count == 0 {
                        ContentUnavailableView("暂无可用工作树", systemImage: "arrow.triangle.branch")
                    } else {
                        ContentUnavailableView("没有匹配的工作树", systemImage: "magnifyingglass")
                    }
                }
            }
        }
        .onChange(of: selectedID, initial: true) { _, id in
            if let id, groups.merged.contains(where: { $0.id == id }) { expandedHistory = true }
        }
        .onChange(of: searching) { _, visible in
            if visible { filter = .all } else { query = "" }
        }
    }

    private func rows(_ trees: [ClientManagedWorktree], parents: Set<String> = []) -> some View {
        ForEach(trees) { tree in
            let selected = selectedID == tree.id
            let title = tree.worktreeTitle
            HStack(spacing: 4) {
                if parents.contains(tree.id) {
                    Button {
                        if !collapsed.insert(tree.id).inserted { collapsed.remove(tree.id) }
                    } label: {
                        Image(systemName: collapsed.contains(tree.id) ? "chevron.right" : "chevron.down")
                            .font(.caption).frame(width: 44, height: 44)
                    }
                    .buttonStyle(.corptieInline)
                    .accessibilityLabel(collapsed.contains(tree.id) ? PadL10n("展开子 Worktree") : PadL10n("收起子工作树"))
                }
                Button { select(tree.id) } label: {
                    HStack(spacing: 10) {
                        Image(systemName: tree.isMaintenanceRoot ? "house" : "arrow.triangle.branch")
                            .foregroundStyle(.secondary).frame(width: 22)
                        VStack(alignment: .leading, spacing: 4) {
                            Text(title).font(.body.weight(.medium))
                                .lineLimit(typeSize.isAccessibilitySize ? 2 : 1).truncationMode(.middle)
                            Text(title == tree.branchName ? tree.path : tree.branchLabel)
                                .font(.caption.monospaced()).foregroundStyle(.secondary)
                                .lineLimit(1).truncationMode(.middle)
                            if typeSize.isAccessibilitySize { PadWorktreeBadge(tree: tree) }
                        }.frame(maxWidth: .infinity, alignment: .leading)
                        if busyIDs.contains(tree.id) { ProgressView().controlSize(.small) }
                        else if !typeSize.isAccessibilitySize { PadWorktreeBadge(tree: tree) }
                        if switching && selected { Image(systemName: "checkmark").fontWeight(.semibold) }
                        else if selectedID == nil && !switching {
                            Image(systemName: "chevron.right").font(.caption).foregroundStyle(.tertiary)
                        }
                    }
                    .frame(minHeight: 58)
                    .padding(.horizontal, 6)
                }
                .buttonStyle(.corptieRow(selected: selected))
                .accessibilityAddTraits(selected ? .isSelected : [])
                .accessibilityIdentifier("worktree.open.\(tree.id)")
            }
            .padding(.leading, tree.hierarchy?.role == "child" ? 14 : 0)
            .listRowInsets(EdgeInsets(top: 4, leading: 10, bottom: 4, trailing: 10))
        }
    }
}

