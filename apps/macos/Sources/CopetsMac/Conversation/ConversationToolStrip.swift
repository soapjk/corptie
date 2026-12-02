import SwiftUI
import CorptieClientCore
import CorptieConversation

struct ConversationToolStrip<QuickMessages: View>: View {
    enum Tool: String {
        case checklist = "清单", children = "子任务", quick = "快捷消息", notices = "通知"
    }

    let sessionID: String
    let taskID: String?
    let plan: ConversationExecutionPlan?
    let hasDeliveries: Bool
    let showsQuickMessages: Bool
    let delivery: AnyView?
    @ViewBuilder let quickMessages: () -> QuickMessages
    @ObservedObject private var entities = EntityAPIClient.shared
    @State private var selected: Tool?
    @State private var width: CGFloat = 320
    private var parent: CorptieTask? { taskID.flatMap(entities.task) }
    private let inbox = OperationNotificationManager.shared

    var body: some View {
        let count = parent?.hierarchy?.childCount ?? 0
        let notices = (inbox.noticesBySession[sessionID] ?? [])
        HStack(spacing: 6) {
            if let plan, plan.closed != true {
                pill(.checklist, "\(plan.completedCount ?? 0)/\(plan.steps.count)")
            } else if hasDeliveries { pill(.checklist) }
            if count > 0 {
                pill(.children, "\(count)", running: (parent?.hierarchy?.runningChildCount ?? 0) > 0)
            }
            if showsQuickMessages { pill(.quick) }
            if !notices.isEmpty { pill(.notices, "\(notices.count)") }
            Spacer(minLength: 0)
        }
        .font(.caption.weight(.medium))
        .padding(.bottom, 4)
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
    }

    private func pill(_ tool: Tool, _ badge: String = "", running: Bool = false) -> some View {
        Button { selected = selected == tool ? nil : tool } label: {
            HStack(spacing: 4) {
                if running { ProgressView().controlSize(.mini) }
                Text(tool.rawValue)
                if !badge.isEmpty { Text(badge).monospacedDigit() }
            }
            .fixedSize().padding(.horizontal, 9).frame(height: 26)
            .foregroundStyle(selected == tool ? Color(nsColor: .windowBackgroundColor) : .primary)
            .background(selected == tool ? Color.primary : Color(nsColor: .controlBackgroundColor), in: Capsule())
            .overlay(Capsule().strokeBorder(.secondary.opacity(0.18)))
        }
        .buttonStyle(.plain)
        .popover(isPresented: Binding(get: { selected == tool }, set: { open in
            if !open && selected == tool { selected = nil }
        }), arrowEdge: .top) {
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    Text(tool.rawValue).font(.headline)
                    Spacer()
                    Button { selected = nil } label: { Image(systemName: "xmark") }
                        .buttonStyle(.plain).accessibilityLabel("关闭")
                }
                panel(tool)
            }
            .padding(12).frame(width: max(190, min(600, width)))
            .background(Color(nsColor: .textBackgroundColor))
            .environment(\.solidConversationChrome, true)
        }
    }

    @ViewBuilder private func panel(_ tool: Tool) -> some View {
        switch tool {
        case .quick: quickMessages()
        case .checklist:
            if let plan, plan.closed != true, let taskID {
                ScrollView {
                    DesktopExecutionChecklistContent(plan: plan, taskID: taskID,
                        width: max(190, min(600, width)) - 24, isExpanded: true, deliveryControl: delivery)
                }.frame(maxHeight: 260).fixedSize(horizontal: false, vertical: true)
            } else { delivery }
        case .children:
            if let parent { ConversationChildList(parent: parent, close: { selected = nil }) }
        case .notices:
            ScrollView {
                LazyVStack(alignment: .leading) {
                    ForEach((inbox.noticesBySession[sessionID] ?? []), id: \.id) { notice in
                        Button {
                            selected = nil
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
