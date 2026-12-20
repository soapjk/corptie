import SwiftUI
import CorptieConversation

extension UnifiedConsoleView {
    var flatSessionSidebar: some View {
        VStack(spacing: 0) {
            projectOutlineList
            if isShowingWorkerArchive, deviceProjects.includesLocal,
               backendClient.archivedSessionsHasMore
                || backendClient.isLoadingMoreArchivedSessions
                || backendClient.archivedSessionsLoadError != nil {
                archivedWorkerPaginationBar
            }
        }
    }
}

enum ConsoleFlatSessionList<MenuContent: View> {}

extension ConsoleFlatSessionList where MenuContent == EmptyView {
    @MainActor static func partitionedRows(_ rows: [SessionRowModel], sort: ProjectOutlineSort)
        -> (chats: [SessionRowModel], projects: [SessionRowModel]) {
        let roots = orderedRows(rows, sort: sort)
        let chats = ProjectOutlineSort.updated.ordered(roots.filter { $0.session.resolvedSessionKind == .assistantChat },
            id: { $0.id }, title: { $0.listTitle }, updatedAt: { $0.session.updatedAt },
            activityAt: { $0.session.lastMessageAt })
        return (chats,
                roots.filter { $0.session.resolvedSessionKind != .assistantChat })
    }

    @MainActor static func orderedRows(_ rows: [SessionRowModel], sort: ProjectOutlineSort) -> [SessionRowModel] {
        sort.ordered(rows.filter { !$0.session.isCoordinationShadow && $0.session.hasValidProductClassification }, id: { $0.id },
            title: { $0.listTitle }, updatedAt: { $0.session.updatedAt },
            activityAt: { $0.session.lastMessageAt })
    }

    static func projectName(for session: TaskSession, projectNames: [String: String],
                            taskProjectID: String?) -> String? {
        let projectID = session.projectId ?? taskProjectID
        return projectID.flatMap { projectNames[$0] }
    }
}
