import SwiftUI
import CorptieClientCore
import CorptieConversation

struct ConversationToolStrip<QuickMessages: View>: View {
    enum Tool: String {
        case checklist = "清单", children = "子任务", quick = "快捷消息", notices = "通知"

        var symbol: String {
            switch self {
            case .checklist: "checklist"
            case .children: "list.bullet.indent"
            case .quick: "text.bubble"
            case .notices: "bell"
            }
        }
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
        // Prepare the bounded scroll viewport when plan data or column count changes.
        let checklistHeight = plan.flatMap { plan -> CGFloat? in
            guard plan.closed != true, plan.taskId != nil else { return nil }
            return min(260, NativePlanChecklistHeightCache.shared.height(
                of: plan, width: max(1, width - 28), expanded: true))
        }
        VStack(alignment: .leading, spacing: 6) {
            if let selected { card(selected, checklistHeight: checklistHeight) }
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
            .accessibilityElement(children: .contain)
            .accessibilityLabel("快捷按钮")
        }
        .padding(.bottom, 4)
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
    }

    private func pill(_ tool: Tool, _ badge: String = "", running: Bool = false) -> some View {
        Button { selected = selected == tool ? nil : tool } label: {
            HStack(spacing: 4) {
                if running { ProgressView().controlSize(.mini) }
                Image(systemName: tool.symbol)
                    .imageScale(.small)
                    .accessibilityHidden(true)
                Text(tool.rawValue)
                if !badge.isEmpty { Text(badge).monospacedDigit() }
            }
            .fixedSize().padding(.horizontal, 9).frame(height: 26)
            .foregroundStyle(selected == tool ? Color(nsColor: .windowBackgroundColor) : .primary)
            .background(selected == tool ? Color.primary : Color(nsColor: .controlBackgroundColor), in: Capsule())
            .overlay(Capsule().strokeBorder(.secondary.opacity(0.18)))
        }
        .buttonStyle(.plain)
        .onDisappear { if selected == tool { selected = nil } }
    }

    private func card(_ tool: Tool, checklistHeight: CGFloat?) -> some View {
        let shape = RoundedRectangle(cornerRadius: 11, style: .continuous)
        return VStack(alignment: .leading, spacing: 10) {
            if tool == .quick {
                HStack(alignment: .top, spacing: 8) {
                    quickMessages().environment(\.wrapsConversationQuickMessages, true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    closeButton
                }
            } else {
                HStack {
                    Text(tool.rawValue).font(.headline)
                    Spacer()
                    closeButton
                }
                panel(tool, checklistHeight: checklistHeight)
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background {
            shape.fill(Color(nsColor: .textBackgroundColor))
                .shadow(color: .black.opacity(0.08), radius: 3, y: 1)
        }
        .overlay(shape.strokeBorder(.secondary.opacity(0.16)).allowsHitTesting(false))
        .environment(\.solidConversationChrome, true)
    }

    private var closeButton: some View {
        Button { selected = nil } label: { Image(systemName: "xmark") }
            .buttonStyle(.plain).accessibilityLabel("关闭")
            .keyboardShortcut(.cancelAction)
    }

    @ViewBuilder private func panel(_ tool: Tool, checklistHeight: CGFloat?) -> some View {
        switch tool {
        case .quick: EmptyView()
        case .checklist:
            if let plan, plan.closed != true, let taskID {
                ScrollView {
                    DesktopExecutionChecklistContent(plan: plan, taskID: taskID,
                        width: max(1, width - 28), isExpanded: true, deliveryControl: delivery)
                }.frame(height: checklistHeight)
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
