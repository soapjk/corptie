import SwiftUI
import CorptieClientCore
import CorptieConversation

struct ConversationToolStrip<QuickMessages: View>: View {
    let sessionID: String
    let workerSessionID: String?
    let scheduledTaskCount: Int
    var errors: [ConversationErrorRecord] = []
    let connected: Bool
    let messageQueue: ClientMessageQueueState
    let childProgress: ConversationChildProgress?
    let plan: ConversationExecutionPlan?
    let hasDeliveries: Bool
    let delivery: AnyView?
    @ViewBuilder let quickMessages: (ConversationQuickPanel) -> QuickMessages
    @ObservedObject private var appLanguage = AppLanguageController.shared
    @ObservedObject private var entities = EntityAPIClient.shared
    @ObservedObject private var sessions = BackendClient.shared.sessionIndexStore
    @State private var columns = 1
    @State private var schedule: ClientControlItem?
    private var parent: CorptieWorkerSession? { workerSessionID.flatMap(entities.task) }
    private let inbox = OperationNotificationManager.shared

    private var errorList: ConversationErrorList {
        ConversationErrorList(records: errors.filter { !$0.resolved(by: plan) }, host: "desktop", sessionID: sessionID,
                              defaults: CorptieAppEnvironment.userDefaults, connected: connected) { [sessionID] in
            if ClientWorkspaceScope.isScoped(sessionID) {
                let route = try DesktopSessionSync.workspace(sessionID)
                return ClientDetailAPI(transport: route.transport, route: .pairedDevice)
            }
            return ClientDetailAPI(transport: try BackendTransport(endpoint: CorptieAppEnvironment.backendEndpoint), route: .desktop)
        }
    }

    var body: some View {
        let owner = BackendClient.shared.appState.session(sessionID) ?? sessions.row(id: sessionID)?.session
        let ownerID = owner?.logicalSessionId ?? owner?.external?.logicalSessionId ?? sessionID
        let checklistOwner = ClientWorkspaceScope.parse(ownerID)?.resource ?? ownerID
        let shadows = ClientWorkspaceScope.isScoped(sessionID) ? [] : sessions.shadowsByOwner[ownerID] ?? []
        let requests = owner?.runningRequestShadowCount ?? 0
        let count = (parent?.hierarchy?.childCount ?? 0) + (parent == nil ? requests : max(shadows.count, requests))
        let notices = (inbox.noticesBySession[sessionID] ?? [])
        ConversationShortcutBar(checklistBadge: plan.flatMap { $0.closed == true ? nil : "\($0.completedCount ?? 0)/\($0.steps.count)" } ?? (hasDeliveries ? "" : nil),
            childCount: count, runningChildren: requests > 0 || (parent?.hierarchy?.runningChildCount ?? 0) > 0,
            noticeCount: notices.count, showsQuickMessages: true,
            scheduledTaskCount: scheduledTaskCount,
            messageQueue: ConversationMessageQueue(state: messageQueue) {
                ClientSessionAPI(transport: try await DesktopSessionSync.route(sessionID).transport)
            }, childProgress: childProgress, errors: errorList, quickMessages: quickMessages) { tool, close in
            switch tool {
            case .quick, .queue, .errors: EmptyView()
            case .checklist:
                if let plan, plan.closed != true, plan.isExecutionChecklist {
                    DesktopExecutionChecklistContent(plan: plan, workerSessionID: workerSessionID, columns: columns,
                        maximumScrollHeight: 260, canEdit: owner?.isCoordinationShadow == false && owner?.archived != true
                            && plan.logicalSessionId == checklistOwner, isExpanded: true, deliveryControl: delivery, target: ownerID)
                } else { delivery }
            case .children:
                VStack(spacing: 0) {
                    if requests > 0 {
                        ConversationRequestShadows(parent: ClientWorkspaceScope.parse(sessionID)?.resource ?? sessionID,
                                                   count: requests) {
                            try await DesktopSessionSync.transport(for: sessionID)
                        }.id(sessionID)
                    }
                    if let parent, (parent.hierarchy?.childCount ?? 0) > 0 || !shadows.isEmpty {
                        ConversationChildList(parent: parent, shadows: shadows, close: close)
                    }
                }
            case .schedules:
                ConversationScheduledTasks(logicalSessionID: checklistOwner, count: scheduledTaskCount,
                    connected: connected, api: {
                        ClientControlAPI(transport: try await DesktopSessionSync.transport(for: sessionID))
                    }) { task in
                        close()
                        if ClientWorkspaceScope.isScoped(sessionID) { schedule = task }
                        else { AppTabRouter.shared.openAutomation(task.id) }
                    }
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
                            }.buttonStyle(.corptieRow)
                            Divider()
                        }
                    }
                }.frame(maxHeight: 260).fixedSize(horizontal: false, vertical: true)
            }
        }
        .sheet(item: $schedule) { task in
            VStack(alignment: .leading, spacing: 12) {
                Text(task.name).font(.headline)
                if let description = task.description { Text(description).textSelection(.enabled) }
                if let status = task.status { Text(status) }
                if let next = task.nextRunAt { Text(next).font(.caption).foregroundStyle(.secondary) }
                Button(L10n("关闭")) { schedule = nil }.buttonStyle(.corptieAction)
            }.padding(20).frame(minWidth: 320)
        }
        .environment(\.locale, appLanguage.locale)
        .onGeometryChange(for: Int.self) { TaskExecutionChecklist.columns(for: $0.size.width - 28) } action: { columns = $0 }
    }

}

private struct ConversationChildList: View {
    let parent: CorptieWorkerSession
    let shadows: [SessionRowModel]
    let close: () -> Void
    @ObservedObject var entities = EntityAPIClient.shared
    @ObservedObject private var directory = AppStateStore.shared.deviceProjects
    @State private var children: [CorptieWorkerSession] = []
    @State private var loaded = false

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading) {
                if !loaded { ProgressView().controlSize(.small) }
                if let error = entities.childState.errors[parent.id] {
                    Text(error).foregroundStyle(.secondary)
                    Button(L10n("重试加载子任务")) {
                        Task { await entities.loadTaskChildren(parent, more: entities.taskChildrenCursors[parent.id] != nil, force: true); refresh() }
                    }.buttonStyle(.corptieActionRow)
                }
                ForEach((entities.task(parent.id) ?? parent).hierarchy?.pendingChildren ?? []) { child in
                    Text(child.title + " · " + child.activity.title).foregroundStyle(.secondary)
                }
                ForEach(children) { child in
                    childRow(title: child.title, status: child.hierarchy?.activity?.title ?? child.executionStatus ?? child.lifecycleState) {
                        if let id = child.logicalSessionId {
                            close()
                            AppTabRouter.shared.openTaskSession(workerSessionId: child.id, sessionId: id, source: .userSelection)
                        }
                    }.disabled(child.logicalSessionId == nil)
                    Divider()
                }
                ForEach(shadows) { row in
                    childRow(title: row.session.title, status: L10n("Shadow Session")) {
                        close()
                        AppTabRouter.shared.openSession(row.id, source: .userSelection)
                    }
                    Divider()
                }
                if entities.childState.errors[parent.id] == nil, entities.taskChildrenCursors[parent.id] != nil {
                    Button(L10n("更多")) { Task { await entities.loadTaskChildren(parent, more: true); refresh() } }
                        .buttonStyle(.corptieActionRow)
                }
            }
        }.frame(maxHeight: 260).fixedSize(horizontal: false, vertical: true)
        .task(id: parent.id) { await entities.loadTaskChildren(parent); refresh(); loaded = true }
        .onChange(of: entities.tasksRevision) { refresh() }
        .onChange(of: directory.revision) { if ClientWorkspaceScope.isScoped(parent.id) { refresh() } }
    }

    private func childRow(title: String, status: String, open: @escaping () -> Void) -> some View {
        Button(action: open) {
            HStack {
                Text(title).lineLimit(1)
                Spacer()
                Text(status).foregroundStyle(.secondary)
            }
        }.buttonStyle(.corptieRow)
    }

    private func refresh() {
        children = ClientWorkspaceScope.isScoped(parent.id)
            ? directory.tasks.values.filter { $0.parentWorkerSessionId == parent.id }.sorted { $0.createdAt < $1.createdAt }
            : entities.tasks.filter { $0.parentWorkerSessionId == parent.id }
    }
}
