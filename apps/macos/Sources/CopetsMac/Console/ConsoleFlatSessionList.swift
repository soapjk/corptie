import SwiftUI
import CorptieConversation

extension UnifiedConsoleView {
    var flatSessionSidebar: some View {
        VStack(spacing: 0) {
            ConsoleFlatSessionList(store: visibleSessionIndexStore, projects: entityClient.projects,
                tasks: entityClient.tasks, sort: outlineSort,
                selectedSessionID: selectionController.presentationSessionID,
                isActive: sidebarState.isSelected,
                showsAllChats: showsAllChatSessions,
                toggleChats: { showsAllChatSessions.toggle() },
                chatHeader: AnyView(outlineChatHeader(
                    hasUnread: sessionIndexStore.projectUnreadSummary.hasUnreadAssistantSessions,
                    isProcessing: sessionIndexStore.hasProcessingAssistantSessions))) {
                    openSessionFromUserSelection($0)
                } menuContent: { session, isRenaming in
                    sessionContextMenuContent(for: session, isRenaming: isRenaming)
                }
            if isShowingWorkerArchive,
               backendClient.archivedSessionsHasMore
                || backendClient.isLoadingMoreArchivedSessions
                || backendClient.archivedSessionsLoadError != nil {
                archivedWorkerPaginationBar
            }
        }
    }
}

/// Uses the SDK's reusable list rows; status updates stay on SessionRowModel.
struct ConsoleFlatSessionList<MenuContent: View>: View {
    @State private var expandedOwners: Set<String> = []
    @ObservedObject var store: SessionIndexStore
    let projects: [Project]
    let tasks: [CorptieTask]
    let sort: ProjectOutlineSort
    let selectedSessionID: String?
    let isActive: Bool
    let showsAllChats: Bool
    let toggleChats: () -> Void
    let chatHeader: AnyView
    let select: (TaskSession) -> Void
    @ViewBuilder var menuContent: (TaskSession, Binding<Bool>) -> MenuContent

    var body: some View {
        let projectNames = Dictionary(projects.map { ($0.id, $0.name) }, uniquingKeysWith: { _, last in last })
        let tasksByID = Dictionary(tasks.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
        let sections = ConsoleFlatSessionList<EmptyView>.partitionedRows(store.rows, sort: sort)
        func projectName(_ row: SessionRowModel) -> String? {
            guard row.session.resolvedSessionKind != .assistantChat else { return nil }
            return ConsoleFlatSessionList<EmptyView>.projectName(for: row.session, projectNames: projectNames,
                taskProjectID: row.session.taskId.flatMap { tasksByID[$0]?.projectId })
        }
        var groups = [
            ConsoleChatSection.group(header: chatHeader, rows: sections.chats, showsAll: showsAllChats),
            ConsoleNativeOutlineGroup(id: "projects-heading",
                header: AnyView(ConsolePrimarySectionHeading(title: L10n("Projects"))),
                rows: sections.projects.map { ConsoleNativeOutlineEntry.session($0) },
                isExpanded: true, usesSectionStyle: true, allowsCollapse: false,
                showsDisclosureIndicator: false, rowHeight: { entry in
                    guard case .session(let row) = entry else { return ConsoleChatSection.rowHeight }
                    return ConsoleSessionItemLayout.resolve(kind: row.session.resolvedSessionKind, showsProject: projectName(row) != nil, discussionBranch: row.session.external?.workspace?.branchName).height
                })
        ]
        for index in groups.indices {
            groups[index].structureRevision = sections.childrenRevision
            groups[index].dataRevision = sections.childrenRevision
            groups[index].childRows = { entry in
                (sections.children[entry.id] ?? []).map { .session($0) }
            }
            groups[index].rowIsExpandable = { sections.children[$0.id] != nil }
            groups[index].rowIsExpanded = { expandedOwners.contains($0.id) }
            groups[index].rowExpansionChanged = { entry, expanded in
                if expanded { expandedOwners.insert(entry.id) }
                else { expandedOwners.remove(entry.id) }
            }
        }
        return ConsoleNativeOutline(groups: { groups }) { entry in
            switch entry {
            case .session(let row):
                let task = row.session.taskId.flatMap { tasksByID[$0] }
                let boundTask = task.flatMap { store.taskSessionLookup.session(for: $0)?.id == row.id ? $0 : nil }
                ConsoleSidebarSessionRow(row: row,
                    runningChildren: boundTask.flatMap { store.runningChildrenByParent[$0.id] } ?? 0,
                    task: boundTask,
                    projectName: projectName(row),
                    isActive: isActive, isSelected: selectedSessionID == row.id,
                    select: select, menuContent: menuContent)
            case .moreChats:
                ConsoleChatPreviewButton(showsAll: showsAllChats, toggle: toggleChats)
            case .empty(_, let title):
                Text(title).font(.system(size: 11)).foregroundStyle(.secondary).padding(.vertical, 4)
            default: EmptyView()
            }
        }
        .accessibilityIdentifier("console.session-list")
    }

}

extension ConsoleFlatSessionList where MenuContent == EmptyView {
    @MainActor static func partitionedRows(_ rows: [SessionRowModel], sort: ProjectOutlineSort)
        -> (chats: [SessionRowModel], projects: [SessionRowModel], children: [String: [SessionRowModel]], childrenRevision: Int) {
        let ordered = orderedRows(rows, sort: sort)
        let ownerIDs = Dictionary(ordered.map { ($0.session.external?.logicalSessionId ?? $0.id, $0.id) },
                                  uniquingKeysWith: { first, _ in first })
        var children: [String: [SessionRowModel]] = [:]
        var revision = Hasher()
        let roots = ordered.filter { row in
            guard let owner = row.session.shadowOwnerSessionId, let parent = ownerIDs[owner], parent != row.id else { return true }
            children["session:" + parent, default: []].append(row)
            revision.combine(parent)
            revision.combine(row.id)
            return false
        }
        let chats = ProjectOutlineSort.updated.ordered(roots.filter { $0.session.resolvedSessionKind == .assistantChat },
            id: { $0.id }, title: { $0.listTitle }, updatedAt: { $0.session.updatedAt },
            activityAt: { $0.session.lastMessageAt })
        return (chats,
                roots.filter { $0.session.resolvedSessionKind != .assistantChat }, children, revision.finalize())
    }

    @MainActor static func orderedRows(_ rows: [SessionRowModel], sort: ProjectOutlineSort) -> [SessionRowModel] {
        sort.ordered(rows.filter { $0.session.hasValidProductClassification }, id: { $0.id },
            title: { $0.listTitle }, updatedAt: { $0.session.updatedAt },
            activityAt: { $0.session.lastMessageAt })
    }

    static func projectName(for session: TaskSession, projectNames: [String: String],
                            taskProjectID: String?) -> String? {
        let projectID = session.projectId ?? taskProjectID
        return projectID.flatMap { projectNames[$0] }
    }
}
