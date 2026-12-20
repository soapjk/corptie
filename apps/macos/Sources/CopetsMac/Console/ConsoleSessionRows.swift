import Combine
import CorptieConversation
import CorptieClientCore
import AppKit
import SwiftUI

struct ProjectRailUnreadSummary: Equatable {
    let hasUnreadAssistantSessions: Bool
    let projectIDs: Set<String>

    init(hasUnreadAssistantSessions: Bool, projectIDs: Set<String>) {
        self.hasUnreadAssistantSessions = hasUnreadAssistantSessions
        self.projectIDs = projectIDs
    }

    init(sessions: [TaskSession]) {
        var hasUnreadAssistantSessions = false
        var projectIDs = Set<String>()

        for session in sessions where isSessionUnread(session)
            && session.hasValidProductClassification
            && session.archived != true {
            if session.resolvedSessionKind == .assistantChat {
                hasUnreadAssistantSessions = true
            } else if let projectID = session.projectId, !projectID.isEmpty {
                projectIDs.insert(projectID)
            }
        }

        self.hasUnreadAssistantSessions = hasUnreadAssistantSessions
        self.projectIDs = projectIDs
    }
}

struct FloatingCreationButtonGlassModifier: ViewModifier {
    @ViewBuilder
    func body(content: Content) -> some View {
        if #available(macOS 26.0, *) {
            content
                .glassEffect(.regular.interactive(), in: .circle)
        } else {
            content
                .background(.ultraThinMaterial, in: Circle())
                .shadow(color: Color.black.opacity(0.12), radius: 7, x: 0, y: 3)
        }
    }
}

enum SessionReadAcknowledgementPolicy {
    static func sequenceForOpenedSession(
        _ session: TaskSession,
        alreadySubmittedSequence: Int?
    ) -> Int? {
        guard let sequence = session.lastAgentMessageSequence,
              sequence > (session.lastReadMessageSequence ?? 0),
              sequence > (alreadySubmittedSequence ?? 0) else { return nil }
        return sequence
    }
}

struct SessionSidebarFunctionBarGlassModifier: ViewModifier {
    var regular = false
    @ViewBuilder
    func body(content: Content) -> some View {
        if #available(macOS 26.0, *) {
            if regular {
                content.glassEffect(.regular, in: .capsule)
            } else {
                content.glassEffect(.clear.interactive(), in: .capsule)
            }
        } else {
            content
                .background(.ultraThinMaterial, in: Capsule())
        }
    }
}

/// Chat Session rows intentionally share the same visual metrics as Task rows
/// so switching between the two groups does not change navigation density. It
/// observes the stable row model directly so content-only patches stay local.
struct ConsoleSessionRow<MenuContent: View>: View {
    var isSelected = false
    var runningChildren = 0
    var task: CorptieTask? = nil
    var projectName: String? = nil
    var showsHoverFeedback = true
    var isActive = true
    @ObservedObject var row: SessionRowModel
    @State private var isRenaming = false
    let selectionRequested: (TaskSession) -> Void
    @ViewBuilder var menuContent: (TaskSession, Binding<Bool>) -> MenuContent

    var body: some View {
        #if DEBUG || CORPTIE_RESIZE_PROFILE
        let _ = ConsoleSessionRowProbe.onBody?()
        #endif
        let session = row.session
        ConsoleObservedSessionItem(row: row,
            title: session.title,
            task: task, projectName: projectName, runningChildren: runningChildren,
            showsHoverFeedback: showsHoverFeedback, isSelected: isSelected, isActive: isActive) {
                selectionRequested(row.session)
            }
            .contextMenu {
                menuContent(session, $isRenaming)
            }
        .sheet(isPresented: $isRenaming) {
            // The sheet inherits the injected client. Observing it here would
            // invalidate every mounted row on unrelated client publications.
            RenameSessionSheet(session: session) { isRenaming = false }
                .presentationBackground(.clear)
        }
    }
}

#if DEBUG || CORPTIE_RESIZE_PROFILE
@MainActor enum ConsoleSessionRowProbe {
    static var onBody: (() -> Void)?
}
#endif

struct ConsoleProjectChatRowContent: View {
    var isActive = true
    var inProjectOutline = false
    @ObservedObject var row: SessionRowModel
    var projectName: String? = nil
    let isSelected: Bool
    let onSelect: () -> Void

    var body: some View {
        let session = row.session
        ConsoleObservedSessionItem(row: row, title: row.session.title,
            projectName: projectName, inProjectOutline: inProjectOutline,
            isSelected: isSelected, isActive: isActive, onOpen: onSelect)
        .accessibilityLabel(L10n("Open Project Chat"))
        .accessibilityIdentifier("console.project-chat." + (session.projectId ?? session.id))

    }
}

@MainActor
func outlineDeliveryAPI() throws -> ClientTaskHierarchyAPI {
    ClientTaskHierarchyAPI(transport: try BackendTransport(endpoint: BackendEndpoint(CorptieAppEnvironment.backendBaseURL)), surface: .local)
}

struct OutlineActivityLabel: View {
    let activity: ChildOutlineActivity
    var body: some View {
        Label(L10n(activity.title), systemImage: activity.symbol)
            .font(.caption2)
            .lineLimit(1)
            .fixedSize()
            .foregroundStyle(activity.needsAttention ? Color.orange : Color.secondary)
            .help([L10n(activity.title), activity.reason, activity.verificationAt ?? ""].filter { !$0.isEmpty }.joined(separator: " · "))
            .accessibilityHint(activity.reason)
    }
}

struct ConsoleTaskRowContent: View {
    var showsHoverFeedback = true
    let task: CorptieTask
    var projectName: String? = nil
    var runningChildren = 0
    var session: TaskSession? = nil
    let isSelected: Bool
    let isUnread: Bool
    var isActive = true
    let onOpen: () -> Void

    var body: some View {
        ConsoleSessionListItem(showsHoverFeedback: showsHoverFeedback, title: task.title,
            runningChildren: runningChildren, task: task, session: session, projectName: projectName,
            isSelected: isSelected, isUnread: isUnread, isActive: isActive, onOpen: onOpen)
    }
}

/// All Session types observe the same authoritative row and render the same item.
struct ConsoleObservedSessionItem: View {
    @ObservedObject var row: SessionRowModel
    var title: String?
    var task: CorptieTask?
    var projectName: String?
    var runningChildren = 0
    var showsHoverFeedback = true
    var inProjectOutline = false
    var isSelected = false
    var isActive = true
    let onOpen: () -> Void

    var body: some View {
        ConsoleSessionListItem(showsHoverFeedback: showsHoverFeedback,
            inProjectOutline: inProjectOutline, title: title ?? row.listTitle,
            runningChildren: runningChildren, task: task, session: row.session,
            projectName: projectName, isSelected: isSelected,
            isUnread: isSessionUnread(row.session), isActive: isActive, onOpen: onOpen)
    }
}

enum ConsoleSessionItemLayout {
    case chat, compact, projectDiscussion, groupedTask, listedTask

    static let cardVerticalInset: CGFloat = 0
    static let compactLeadingInset: CGFloat = 8
    static let titleLeadingInset: CGFloat = 3
    static let avatarTrailingInset: CGFloat = 9

    static func resolve(kind: SessionKind, showsProject: Bool, discussionBranch: String? = nil) -> Self {
        switch kind {
        case .worker: showsProject ? .listedTask : .groupedTask
        case .projectChat where showsProject: discussionBranch?.isEmpty == false ? .listedTask : .projectDiscussion
        case .assistantChat: .chat
        default: .compact
        }
    }

    var height: CGFloat { 32 }
}

/// Subscribe only to the matching terminal and to role/catalog changes.
/// SessionRowModel continues to own title, unread state and session metadata.
struct ConsoleRowPresentation: Equatable {
    struct Key: Equatable {
        let identity: SessionTitleIdentity.Request
        let terminal: String?

        @MainActor init(_ session: TaskSession) {
            identity = .init(session: session)
            terminal = AppStateStore.runningTerminalKey(session)
        }
    }
    let key: Key
    let identity: SessionTitleIdentity
    let status: String?

    @MainActor static func updates(_ key: Key?, state: AppStateStore, catalog: ProviderCatalogStore)
        -> AnyPublisher<Self?, Never> {
        guard let key else { return Just(nil).eraseToAnyPublisher() }
        let terminal = key.terminal.map { id in
            state.$liveTerminals.map { $0[id]?.status }.removeDuplicates().eraseToAnyPublisher()
        } ?? Just<String?>(nil).eraseToAnyPublisher()
        let identity = state.$commitToken.map(\.roles).removeDuplicates()
            .combineLatest(catalog.$agentProviders)
            .map { _, providers in
                SessionTitleIdentity.resolve(key.identity, roles: state.state.roles, providers: providers)
            }.removeDuplicates()
        return identity.combineLatest(terminal)
            .map { identity, status -> Self? in Self(key: key, identity: identity, status: status) }
            .removeDuplicates().eraseToAnyPublisher()
    }
}

/// Shared interactive row in grouped and flat navigation. The container owns
/// hierarchy disclosure, selection routing and resource-specific menus.
struct ConsoleSessionListItem: View {
    @State private var presentation: ConsoleRowPresentation?
    @Environment(\.consoleTrailingDisclosure) private var trailingDisclosure
    @Environment(\.consoleSessionCardHandlesFeedback) private var inCard
    @Environment(\.consoleCardPosition) private var position
    var showsHoverFeedback = true
    var inProjectOutline = false
    let title: String
    var runningChildren = 0
    var task: CorptieTask? = nil
    var session: TaskSession? = nil
    var projectName: String? = nil
    var isSelected = false
    let isUnread: Bool
    let isActive: Bool
    let onOpen: () -> Void

    private var current: ConsoleRowPresentation? {
        guard let presentation, let session, presentation.key == .init(session) else { return nil }
        return presentation
    }

    private var sessionActivity: TaskSessionActivity {
        .resolve(hasBinding: session != nil,
            sessionExecutionStatus: current?.status ?? session.flatMap { AppStateStore.shared.liveExecutionStatus($0) } ?? session?.executionTaskStatus.rawValue,
            taskExecutionStatus: nil)
    }

    private var outlineActivity: ChildOutlineActivity? {
        guard let task, task.parentTaskId != nil, let activity = task.hierarchy?.activity else { return nil }
        if ["conflict_resolution", "preparation", "delivery", "code_delivery", "artifact_delivery", "reclamation", "reclamation_request"].contains(activity.phase) { return activity }
        if sessionActivity == .processing, activity.phase == "execution" { return nil }
        if [.processing, .failed, .waitingForInput, .paused].contains(sessionActivity),
           !activity.needsAttention { return nil }
        return activity
    }

    private var layout: ConsoleSessionItemLayout {
        .resolve(kind: session?.resolvedSessionKind ?? (task == nil ? .projectChat : .worker),
                 showsProject: projectName != nil, discussionBranch: session?.external?.workspace?.branchName)
    }

    private var identity: SessionTitleIdentity? {
        current?.identity ?? session.map {
            SessionTitleIdentity.resolve(.init(session: $0), roles: AppStateStore.shared.state.roles,
                                         providers: BackendClient.shared.modelCatalog.agentProviders)
        }
    }

    private var roleAvatar: SessionRoleAvatar? {
        guard let identity,
              let roleID = identity.roleID ?? (layout == .chat ? session?.id : nil) else { return nil }
        return SessionRoleAvatar(identity: identity, roleID: roleID, size: 17)
    }

    private var titleAccessory: AnyView? {
        let name = (session?.id ?? task?.id).flatMap { AppStateStore.shared.deviceProjects.deviceName(for: $0) }
        guard name != nil || projectName != nil else { return nil }
        return AnyView(HStack(spacing: 5) {
            if let name { ProjectDeviceBadge(name: name) }
            if let projectName {
                Text(projectName).font(.caption).foregroundStyle(.secondary).lineLimit(1).frame(maxWidth: 76)
            }
        })
    }

    private var statusIndicators: some View {
        HStack(spacing: 4) { statusContents }
            .fixedSize(horizontal: true, vertical: false)
            .layoutPriority(1)
    }

    @ViewBuilder private var statusContents: some View {
        if session?.isCoordinationShadow == true {
            Text(L10n("Shadow Session"))
                .font(.caption2)
                .foregroundStyle(.secondary)
        }
        if session?.hasPendingScheduledWake == true || task?.hasPendingScheduledWake == true {
            ConsoleScheduledWakeIcon(isActive: isActive)
        }
        if (session?.mailboxPendingCount ?? 0) > 0 {
            Image(systemName: "envelope.badge").font(.caption2).foregroundStyle(.secondary)
                .accessibilityLabel("信箱有待处理消息")
        }
        if session?.verificationPause != nil { Label("验证预算耗尽", systemImage: "pause.circle").font(.caption2).foregroundStyle(.orange) }
        if task?.deletionStatus == "deleting" {
            TaskReclaimingLabel()
        } else if let outlineActivity {
            if outlineActivity.sessionId == nil && outlineActivity.deliveryTarget == nil { OutlineActivityLabel(activity: outlineActivity) }
        }
        if let count = session?.runningRequestShadowCount, count > 0 {
            activityCapsule(String(count), color: Color(red: 0.02, green: 0.43, blue: 0.45),
                            description: L10nFormat("%lld request shadows running", count))
        }
        if runningChildren > 0 {
            activityCapsule(String(runningChildren), color: .purple,
                            description: L10nFormat("%lld subtasks running", runningChildren))
        }
    }

    private func activityCapsule(_ text: String, color: Color, description: String) -> some View {
        Text(verbatim: text)
            .font(.system(size: 10, weight: .semibold).monospacedDigit())
            .padding(.horizontal, 5)
            .frame(minWidth: 18, minHeight: 14)
            .foregroundStyle(.white)
            .background(color, in: Capsule())
            .fixedSize()
            .help(description)
            .accessibilityLabel(description)
    }

    private var trailingAction: ChildOutlineActivity? {
        guard task?.deletionStatus != "deleting", let activity = outlineActivity,
              activity.sessionId != nil || activity.deliveryTarget != nil else { return nil }
        return activity
    }

    var body: some View {
        let activity = sessionActivity
        let action = trailingAction
        let hasControls = action != nil || trailingDisclosure != nil
        HStack(spacing: 0) {
            Button(action: onOpen) {
                ProjectOutlineSessionRow(title, activity: activity, lifecycleState: task?.lifecycleState ?? "",
                    isActive: isActive, activityLabel: L10nFormat("Session: %@", activity.label),
                    isUnread: false, titleFont: .system(size: 14, weight: isSelected ? .medium : .regular),
                    hidesIdleIndicator: true, runningColor: .green, titleAccessory: titleAccessory) {
                    statusIndicators.font(.caption)
                    if activity == .waitingForInput || activity == .failed {
                        Text(activity == .failed ? "执行失败" : "等待确认")
                            .font(.caption).foregroundStyle(activity == .failed ? Color.red : Color.orange)
                    }
                    if isUnread { UnreadSessionDot(label: L10n("Unread Session"), color: .blue) }
                    if !hasControls { roleAvatar }
                }
                .lineLimit(1)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.leading, ConsoleSessionItemLayout.titleLeadingInset + (inCard ? position.contentInset : 0))
                .padding(.trailing, hasControls ? 0 : ConsoleSessionItemLayout.avatarTrailingInset)
                .padding(.vertical, inProjectOutline || inCard ? 0 : (layout == .chat || layout == .listedTask ? 2 : 6))
                .frame(height: inProjectOutline && !inCard ? layout.height : nil)
                .frame(maxHeight: inCard ? .infinity : nil)
                .contentShape(Rectangle())
            }
            .buttonStyle(SessionSelectionPressStyle(rowFeedback: inCard))
            if let activity = action, let target = activity.deliveryTarget {
                OutlineDeliveryButton(target: target, api: { try outlineDeliveryAPI() }) {
                    OutlineActivityLabel(activity: activity).padding(.vertical, 4)
                }
                .accessibilityIdentifier("task.deliveryStatus." + target.taskId)
            } else if let task, let activity = action, let sessionId = activity.sessionId {
                Button {
                    AppDelegate.shared?.openProcessing(session: sessionId, message: activity.messageId, title: activity.title, reason: activity.reason, jobID: activity.jobId)
                } label: {
                    OutlineActivityLabel(activity: activity).padding(.vertical, 4)
                }
                .accessibilityIdentifier("task.conflictStatus." + task.id)
            }
            if let trailingDisclosure { trailingDisclosure }
            // Keep controls independent of the selection button, with the avatar at the same edge.
            if hasControls, let roleAvatar {
                Button(action: onOpen) {
                    roleAvatar
                        .padding(.leading, 4)
                        .padding(.trailing, ConsoleSessionItemLayout.avatarTrailingInset)
                        .frame(maxHeight: inCard ? .infinity : nil)
                        .contentShape(Rectangle())
                }
                .buttonStyle(SessionSelectionPressStyle(rowFeedback: inCard))
                .focusable(false)
                .accessibilityLabel(roleAvatar.identity.roleHelp)
            }
        }
        .buttonStyle(.corptieInline)
        .onReceive(ConsoleRowPresentation.updates(session.map { .init($0) }, state: .shared,
                                                  catalog: BackendClient.shared.modelCatalog)) { next in
            if presentation != next { presentation = next }
        }
        .consoleHoverFeedback(enabled: showsHoverFeedback, isSelected: isSelected)
        .padding(.leading, inProjectOutline && !inCard ? ConsoleSessionItemLayout.compactLeadingInset : 0)
        .disabled(task?.deletionStatus == "deleting")
        .help([title, outlineActivity.map { L10n($0.title) } ?? activity.label, outlineActivity.flatMap { $0.reason.isEmpty ? nil : $0.reason }, session?.external?.provider].compactMap { $0 }.joined(separator: " · "))

    }
}

func sessionMatchingPendingSelection(_ pendingSessionId: String?, in sessions: [TaskSession]) -> TaskSession? {
    guard let pendingSessionId = normalizedSessionRouteIdentifier(pendingSessionId) else { return nil }
    // Preserve the canonical Session id as the highest-priority match. Logical
    // and Provider ids are accepted only as route aliases so a CorptieTask created
    // before/after a workspace or Provider transition still opens the same
    // product Session instead of failing hydration or selecting another row.
    if let exact = sessions.first(where: { $0.id == pendingSessionId }) {
        return exact
    }
    return sessions.first { session in
        [
            session.external?.logicalSessionId,
            session.external?.threadId,
            session.external?.sessionId
        ]
        .compactMap(normalizedSessionRouteIdentifier)
        .contains(pendingSessionId)
    }
}

private func normalizedSessionRouteIdentifier(_ value: String?) -> String? {
    guard let value = value?.trimmingCharacters(in: .whitespacesAndNewlines),
          !value.isEmpty else { return nil }
    return value
}

struct SessionGroup: Identifiable {
    let key: String
    let title: String
    let rows: [SessionRowModel]
    let showsHeader: Bool
    let rowSubtitles: [String: String]

    var id: String { key }

    init(
        key: String,
        title: String,
        rows: [SessionRowModel],
        showsHeader: Bool = true,
        rowSubtitles: [String: String] = [:]
    ) {
        self.key = key
        self.title = title
        self.rows = rows
        self.showsHeader = showsHeader
        self.rowSubtitles = rowSubtitles
    }
}

struct SessionCountBadge: View {
    let count: Int
    let fill: Color
    let diameter: CGFloat

    var body: some View {
        Text("\(count)")
            .font(.system(size: diameter <= 15 ? 8 : 9, weight: .bold, design: .rounded))
            .foregroundStyle(.white)
            .minimumScaleFactor(0.65)
            .lineLimit(1)
            .frame(width: diameter, height: diameter)
            .background(fill, in: Circle())
            .accessibilityLabel(L10nFormat("%@ Sessions", "\(count)"))
    }
}

func isSessionUnread(_ session: TaskSession) -> Bool {
    sessionNeedsUserAttention(
        status: session.executionTaskStatus,
        lastAgentMessageSequence: session.lastAgentMessageSequence ?? 0,
        lastReadMessageSequence: session.lastReadMessageSequence ?? 0
    )
}

func countUnreadSessions(
    in sessions: [TaskSession],
    category: SessionCategory
) -> Int {
    unreadSessionCounts(in: sessions)[category, default: 0]
}

func unreadSessionCounts(in sessions: [TaskSession]) -> [SessionCategory: Int] {
    var counts: [SessionCategory: Int] = [:]
    for session in sessions where isSessionUnread(session)
        && session.hasValidProductClassification
        && session.archived != true {
        let category = SessionCategory(session: session)
        counts[category, default: 0] += 1
    }
    return counts
}
