import SwiftUI
import CorptieClientCore
import CorptieConversation

struct ConversationToolStrip<QuickMessages: View>: View {
    let sessionID: String
    let taskID: String?
    let plan: ConversationExecutionPlan?
    let hasDeliveries: Bool
    let showsQuickMessages: Bool
    let delivery: AnyView?
    @ViewBuilder let quickMessages: (ConversationQuickPanel) -> QuickMessages
    @ObservedObject private var entities = EntityAPIClient.shared
    @State private var columns = 1
    private var parent: CorptieTask? { taskID.flatMap(entities.task) }
    private let inbox = OperationNotificationManager.shared

    var body: some View {
        let count = parent?.hierarchy?.childCount ?? 0
        let notices = (inbox.noticesBySession[sessionID] ?? [])
        ConversationShortcutBar(checklistBadge: plan.flatMap { $0.closed == true ? nil : "\($0.completedCount ?? 0)/\($0.steps.count)" } ?? (hasDeliveries ? "" : nil),
            childCount: count, runningChildren: (parent?.hierarchy?.runningChildCount ?? 0) > 0,
            noticeCount: notices.count, showsQuickMessages: showsQuickMessages,
            background: Color(nsColor: .windowBackgroundColor), control: Color(nsColor: .controlBackgroundColor), quickMessages: quickMessages) { tool, close in
            switch tool {
            case .quick: EmptyView()
            case .checklist:
                if let plan, plan.closed != true, let taskID {
                    DesktopExecutionChecklistContent(plan: plan, taskID: taskID, columns: columns,
                        maximumScrollHeight: 260, isExpanded: true, deliveryControl: delivery)
                } else { delivery }
            case .children:
                if let parent { ConversationChildList(parent: parent, close: close) }
            case .notices:
                ScrollView {
                    LazyVStack(alignment: .leading) {
                        ForEach((inbox.noticesBySession[sessionID] ?? []), id: \.id) { notice in
                            Button {
                                close()
                                var info = ["operationEventId": notice.id]
                                info["messageId"] = notice.decisionMessageID
                                inbox.handleResponse(info)
                            } label: {
                                VStack(alignment: .leading) {
                                    Text(L10n(notice.name))
                                    Text(notice.summary).foregroundStyle(.secondary).lineLimit(2)
                                }.frame(maxWidth: .infinity, alignment: .leading)
                            }.buttonStyle(.plain)
                            Divider()
                        }
                    }
                }.frame(maxHeight: 260).fixedSize(horizontal: false, vertical: true)
            }
        }
        .onGeometryChange(for: Int.self) { TaskExecutionChecklist.columns(for: $0.size.width - 28) } action: { columns = $0 }
    }

}

private struct ConversationChildList: View {
    let parent: CorptieTask
    let close: () -> Void
    @ObservedObject var entities = EntityAPIClient.shared
    @State private var children: [CorptieTask] = []
    @State private var loaded = false

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading) {
                if !loaded { ProgressView().controlSize(.small) }
                if let error = entities.tasksLoadError { Text(error).foregroundStyle(.secondary) }
                ForEach(children) { child in
                    Button {
                        if let id = child.currentSessionId {
                            close()
                            AppTabRouter.shared.openTaskSession(taskId: child.id, sessionId: id, source: .userSelection)
                        }
                    } label: {
                        HStack {
                            Text(child.title).lineLimit(1)
                            Spacer()
                            Text(child.hierarchy?.activity?.title ?? child.executionStatus ?? child.lifecycleState)
                                .foregroundStyle(.secondary)
                        }
                    }.buttonStyle(.plain).disabled(child.currentSessionId == nil)
                    Divider()
                }
                if entities.taskChildrenCursors[parent.id] != nil {
                    Button("更多") { Task { await entities.loadTaskChildren(parent, more: true); refresh() } }
                }
            }
        }.frame(maxHeight: 260).fixedSize(horizontal: false, vertical: true)
        .task(id: parent.id) { await entities.loadTaskChildren(parent); refresh(); loaded = true }
        .onChange(of: entities.tasksRevision) { refresh() }
    }

    private func refresh() { children = entities.tasks.filter { $0.parentTaskId == parent.id } }
}
