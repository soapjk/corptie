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
    var task: CorptieWorkerSession? = nil
    var projectName: ClientProjectTitle? = nil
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
            .taskSessionCleanupRow(BackgroundTaskCenter.shared.taskSessionCleanup, workerSessionID: session.isCoordinationShadow ? nil : session.workerSessionId,
                                   sessionID: session.id, title: session.title, timestamp: session.lastMessageAt)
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
    var projectName: ClientProjectTitle? = nil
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

struct OutlineActivityLabel: View {
    let activity: ChildOutlineActivity
    var body: some View {
        Label(L10n(activity.title), systemImage: activity.isCreatingChild ? "circle.dashed" : activity.symbol)
            .font(.caption2)
            .lineLimit(1)
            .fixedSize()
            .foregroundStyle(activity.needsAttention ? Color.orange : Color.secondary)
            .help([L10n(activity.title), activity.reason, activity.verificationAt ?? ""].filter { !$0.isEmpty }.joined(separator: " · "))
            .accessibilityHint(activity.reason)
    }
}

extension ChildOutlineActivity {
    var isCreatingChild: Bool { phase == "preparation" && state == "preparing" }
}

struct ConsoleTaskRowContent: View {
    var showsHoverFeedback = true
    let task: CorptieWorkerSession
    var projectName: ClientProjectTitle? = nil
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
    var task: CorptieWorkerSession?
    var projectName: ClientProjectTitle?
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
    static let childHeight: CGFloat = 30
    static let childLeadingInset: CGFloat = 6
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

    var height: CGFloat { 44 }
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

extension EnvironmentValues {
    @Entry var consoleHasProjectHeader = false
}

/// Cap the width offered to the label so short names leave room for the
/// reply and long names can shrink when other status badges are present.
private struct SessionProjectLabelLayout: Layout {
    let maxWidth: CGFloat

    private func limited(_ proposal: ProposedViewSize) -> ProposedViewSize {
        .init(width: min(proposal.width ?? maxWidth, maxWidth), height: proposal.height)
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        subviews.first?.sizeThatFits(limited(proposal)) ?? .zero
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        subviews.first?.place(at: bounds.origin, anchor: .topLeading, proposal: limited(proposal))
    }
}

/// Shared interactive row in grouped and flat navigation. The container owns
/// hierarchy disclosure, selection routing and resource-specific menus.
struct ConsoleSessionListItem: View {
    @State private var presentation: ConsoleRowPresentation?
    @State private var showingRequests = false
    @Environment(\.consoleHasProjectHeader) private var hasProjectHeader
    @Environment(\.consoleTrailingDisclosure) private var trailingDisclosure
    @Environment(\.consoleSessionCardHandlesFeedback) private var inCard
    @Environment(\.consoleCardPosition) private var position
    var showsHoverFeedback = true
    var inProjectOutline = false
    let title: String
    var runningChildren = 0
    var task: CorptieWorkerSession? = nil
    var session: TaskSession? = nil
    var projectName: ClientProjectTitle? = nil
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

    private func outlineActivity(for sessionActivity: TaskSessionActivity) -> ChildOutlineActivity? {
        guard let task, task.outlineParentID != nil, let activity = task.hierarchy?.activity else { return nil }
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

    static func projectLabel(_ title: ClientProjectTitle) -> some View {
        SessionProjectLabelLayout(maxWidth: title.badge == nil ? 76 : 144) {
            ProjectTitleLabel(title).font(.caption).foregroundStyle(.secondary).lineLimit(1)
        }
    }

    @ViewBuilder private var contextLabels: some View {
        if let projectName { Self.projectLabel(projectName) }
        if !hasProjectHeader, let id = session?.id ?? task?.id, let device = AppStateStore.shared.deviceProjects.titleDevice(for: id) {
            ProjectTitleDeviceBadge(device)
        }
    }

    @ViewBuilder private func statusContents(_ outlineActivity: ChildOutlineActivity?) -> some View {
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
                .accessibilityLabel(L10n("信箱有待处理消息"))
        }
        if session?.verificationPause != nil { Label(L10n("验证预算耗尽"), systemImage: "pause.circle").font(.caption2).foregroundStyle(.orange) }
        if let deletion = task?.deletionStatus {
            TaskReclaimingLabel(failed: deletion == "delete_failed")
        } else if let outlineActivity {
            if outlineActivity.sessionId == nil && outlineActivity.deliveryTarget == nil { OutlineActivityLabel(activity: outlineActivity) }
        }
        if runningChildren > 0 && (trailingDisclosure == nil || (task?.hierarchy?.childCount ?? 0) == 0) {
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

    @ViewBuilder private func rowActions(_ action: ChildOutlineActivity?) -> some View {
        if let task, let activity = action, let target = activity.deliveryTarget {
            OutlineDeliveryButton(target: target, api: { try DesktopSessionSync.hierarchy(for: task.id) }) {
                OutlineActivityLabel(activity: activity).padding(.vertical, 4)
            }
            .accessibilityIdentifier("task.deliveryStatus." + target.workerSessionId)
        } else if let task, let activity = action, let sessionId = activity.sessionId {
            Button {
                AppDelegate.shared?.openProcessing(session: sessionId, message: activity.messageId, title: activity.title, reason: activity.reason, jobID: activity.jobId, sourceSessionID: task.id)
            } label: {
                OutlineActivityLabel(activity: activity).padding(.vertical, 4)
            }
            .accessibilityIdentifier("task.conflictStatus." + task.id)
        }
        if let trailingDisclosure {
            trailingDisclosure.environment(\.consoleChildProgress,
                ConsoleChildProgress(hierarchy: task?.hierarchy, runningChildren: runningChildren, isActive: isActive))
        }
    }

    private func statusText(_ activity: TaskSessionActivity) -> String {
        switch activity {
        case .processing: L10n("执行中")
        case .idle: L10n("已完成")
        case .waitingForInput: L10n("等待确认")
        case .failed: L10n("执行失败")
        case .paused, .interrupted, .noSession: activity.label
        case .unknown: L10n("状态暂不可用")
        }
    }

    var body: some View {
        let activity = sessionActivity
        let child = inCard && position.isChild
        let outlineActivity = outlineActivity(for: activity)
        let status = task?.deletionStatus == "delete_failed" ? TaskReclaimingLabel.failureTitle : (outlineActivity.map { L10n($0.title) } ?? statusText(activity))
        ConsoleSessionLines(title: title, timestamp: session?.lastMessageAt, inProjectOutline: inProjectOutline) {
            HStack(spacing: 4) {
                HStack(spacing: 4) {
                    if task?.deletionStatus == nil && (!child || (outlineActivity == nil && session?.verificationPause == nil)) {
                        TaskActivityIndicator.sessionList(activity: activity, lifecycleState: task?.lifecycleState ?? "",
                            isActive: isActive)
                            .frame(width: TaskActivityIndicator.size)
                            .accessibilityHidden(true)
                    }
                    if isUnread { UnreadSessionDot(label: L10n("Unread Session"), color: .blue) }
                    statusContents(outlineActivity)
                    if !child { contextLabels }
                }
                .allowsHitTesting(false)
                if let session, session.runningRequestShadowCount > 0 {
                    let count = session.runningRequestShadowCount
                    Button { showingRequests.toggle() } label: {
                        activityCapsule(String(count), color: Color(red: 0.02, green: 0.43, blue: 0.45),
                                        description: L10nFormat("%lld request shadows running", count))
                    }
                    .buttonStyle(.corptieInline)
                    .popover(isPresented: $showingRequests) {
                        ConversationRequestShadows(parent: ClientWorkspaceScope.parse(session.id)?.resource ?? session.id,
                                                   count: count) {
                            try await DesktopSessionSync.transport(for: session.id)
                        }.id(session.id).frame(width: 360)
                    }
                }
                if !child {
                    if let preview = session?.replyPreview {
                        Text(verbatim: preview).foregroundStyle(.secondary)
                            .lineLimit(1).truncationMode(.tail)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .layoutPriority(-1).allowsHitTesting(false)
                    } else {
                        Spacer(minLength: 0)
                    }
                }
                rowActions(task?.deletionStatus == nil ? outlineActivity : nil)
                if !child, let identity, let roleID = identity.roleID {
                    SessionRoleAvatar(identity: identity, roleID: roleID, size: 17)
                        .allowsHitTesting(false)
                }
            }
            .font(.system(size: 12))
            .frame(height: child ? nil : 16)
        }
        .frame(height: inCard ? nil : layout.height)
        .frame(maxHeight: inCard ? .infinity : nil)
        // The independent controls and the selection button share the content area.
        .background {
            Button(action: onOpen) {
                Color.clear.contentShape(Rectangle())
            }
            .buttonStyle(SessionSelectionPressStyle(rowFeedback: inCard))
            .accessibilityLabel(Text(title))
            .accessibilityValue(Text(status))
        }
        .buttonStyle(.corptieInline)
        .onReceive(ConsoleRowPresentation.updates(session.map { .init($0) }, state: .shared,
                                                  catalog: BackendClient.shared.modelCatalog)) { next in
            if presentation != next { presentation = next }
        }
        .consoleHoverFeedback(enabled: showsHoverFeedback, isSelected: isSelected)
        .disabled(task?.deletionStatus == "deleting")
        .help([title, outlineActivity.map { L10n($0.title) } ?? status,
               outlineActivity.flatMap { $0.reason.isEmpty ? nil : $0.reason }].compactMap { $0 }.joined(separator: " · "))
    }
}

/// The title and trailing controls have the same bounds before and after binding.
struct ConsoleChildLine<Status: View>: View {
    let title: String
    @ViewBuilder let status: Status

    var body: some View {
        HStack(spacing: 6) {
            Text(verbatim: title)
                .font(.system(size: 12.5))
                .lineLimit(1).truncationMode(.tail)
                .frame(maxWidth: .infinity, alignment: .leading)
                .layoutPriority(-1)
                .allowsHitTesting(false)
                .accessibilityHidden(true)
            status.labelStyle(.iconOnly)
        }
        .padding(.leading, ConsoleSessionItemLayout.childLeadingInset)
        .padding(.trailing, ConsoleSessionItemLayout.avatarTrailingInset)
        .frame(maxHeight: .infinity)
    }
}

private struct ConsoleSessionLines<Status: View>: View {
    @Environment(\.consoleSessionCardHandlesFeedback) private var inCard
    @Environment(\.consoleCardPosition) private var position
    let title: String
    let timestamp: String?
    var inProjectOutline = false
    var pending = false
    @ViewBuilder let status: Status

    var body: some View {
        if inCard && position.isChild {
            ConsoleChildLine(title: title) { status }
        } else {
            sessionLines
        }
    }

    private var sessionLines: some View {
        VStack(alignment: .leading, spacing: pending ? 2 : 0) {
            HStack(spacing: 8) {
                Text(title)
                    .font(.system(size: 13, weight: .medium))
                    .truncationMode(.tail)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .opacity(pending ? 0.64 : 1)
                    .accessibilityHidden(true)
                if let timestamp {
                    ConsoleSessionTime(timestamp: timestamp)
                        .font(.system(size: 11).monospacedDigit())
                        .foregroundStyle(.secondary)
                        .fixedSize()
                }
            }
            .allowsHitTesting(false)
            status
        }
        .lineLimit(1)
        .padding(.leading, ConsoleSessionItemLayout.titleLeadingInset + (inCard ? ConsoleSessionItemLayout.compactLeadingInset : 0))
        .padding(.trailing, ConsoleSessionItemLayout.avatarTrailingInset)
        .padding(.leading, inProjectOutline && !inCard ? ConsoleSessionItemLayout.compactLeadingInset : 0)
    }
}

extension View {
    func taskSessionCleanupRow(_ cleanup: TaskSessionCleanup, workerSessionID: String?, sessionID: String?,
                               title: String, timestamp: String? = nil) -> some View {
        taskSessionCleanupRow(cleanup, workerSessionID: workerSessionID, sessionID: sessionID, title: title) { status in
            ConsoleSessionLines(title: title, timestamp: timestamp, pending: true) { status }
        }
    }
}

private struct ConsoleSessionTime: View {
    @Environment(\.calendar) private var calendar
    let timestamp: String

    var body: some View {
        if let date = ConversationTimestampText.date(from: timestamp) {
            if calendar.isDateInToday(date) {
                Text(date, format: .dateTime.hour().minute())
            } else if calendar.isDateInYesterday(date) {
                Text(L10n("昨天"))
            } else {
                Text(date, format: .dateTime.month(.defaultDigits).day())
            }
        }
    }
}

/// Both the native outline and task list place progress inside their disclosure button.
struct ConsoleChildProgress: View {
    let description: String
    let runningCount: Int
    let blocked: Bool
    private let isActive: Bool

    init?(hierarchy: TaskHierarchySummary?, runningChildren: Int, isActive: Bool) {
        guard let hierarchy else { return nil }
        self.isActive = isActive
        let batch = hierarchy.reclamationBatch
        let reclaiming = batch.map { $0.completed < $0.total } ?? false
        let needsDetail = reclaiming || (hierarchy.decisionChildCount ?? 0) > 0
        var creating = 0, failures = 0
        for child in hierarchy.pendingChildren ?? [] {
            if child.activity.isCreatingChild { creating += 1 }
            if child.activity.state == "blocked" || child.activity.state == "failed" { failures += 1 }
        }
        if needsDetail {
            description = hierarchy.disclosureSummary(fallbackRunning: runningChildren)
        } else if failures > 0 {
            description = L10nFormat("%lld 项受阻", failures)
        } else if creating > 0 {
            description = L10nFormat("%lld 项创建中", creating)
        } else if hierarchy.childCount > 0 {
            description = L10nFormat("子会话 %lld/%lld", hierarchy.completedChildCount, hierarchy.childCount)
        } else {
            return nil
        }
        blocked = failures > 0 && !needsDetail
        runningCount = needsDetail || blocked || creating > 0
            ? 0 : (hierarchy.runningChildCount ?? runningChildren)
    }

    var accessibilitySummary: String {
        runningCount > 0 ? L10nFormat("%lld subtasks running", runningCount) + " · " + description : description
    }

    var body: some View {
        if runningCount > 0 {
            TaskActivityIndicator(activity: .processing, label: L10n("执行中"), isActive: isActive, runningColor: .green)
        }
        Text(description).font(.system(size: 12).monospacedDigit())
            .foregroundStyle(blocked ? Color.orange : Color.secondary)
            .lineLimit(1)
    }
}

func sessionMatchingPendingSelection(_ pendingSessionId: String?, in sessions: [TaskSession]) -> TaskSession? {
    guard let pendingSessionId = normalizedSessionRouteIdentifier(pendingSessionId) else { return nil }
    // Preserve the canonical Session id as the highest-priority match. Logical
    // and Provider ids are accepted only as route aliases so a CorptieWorkerSession created
    // before/after a workspace or Provider transition still opens the same
    // product Session instead of failing hydration or selecting another row.
    if let exact = sessions.first(where: { $0.id == pendingSessionId }) {
        return exact
    }
    guard !ClientWorkspaceScope.isScoped(pendingSessionId) else { return nil }
    return sessions.first { session in
        guard !ClientWorkspaceScope.isScoped(session.id) else { return false }
        return [
            session.logicalSessionId,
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
