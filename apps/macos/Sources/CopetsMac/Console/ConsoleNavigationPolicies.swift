import Combine
import Observation
import CorptieClientCore
import CorptieConversation
import AppKit
import SwiftUI

/// Pointer feedback stays in this small wrapper, outside list projections and
/// row content. Only the background fades, without relayout or data work.
private struct ConsoleHoverFeedback: ViewModifier {
    var enabled = true
    var isSelected = false
    var leadingInset: CGFloat = 0
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.consoleSessionCardHandlesFeedback) private var cardHandlesFeedback
    @Environment(\.isEnabled) private var isEnabled
    @State private var isHovering = false

    func body(content: Content) -> some View {
        if enabled && !cardHandlesFeedback {
            content
                .background {
                    RoundedRectangle(cornerRadius: 5, style: .continuous)
                        .fill(Color.primary.opacity((isSelected || (isEnabled && isHovering)) ? 0.055 : 0))
                        .animation(reduceMotion ? nil : .easeOut(duration: 0.10), value: isHovering)
                        .padding(.leading, leadingInset)
                        .allowsHitTesting(false)
                }
                .onHover { isHovering = $0 }
                .onDisappear { isHovering = false }
        } else {
            content
        }
    }
}

struct ConsoleCardPosition {
    var depth = 0
    // Bit zero is the current row. A set bit keeps its guide going past this cell.
    var continuingBranches = 0

    var isChild: Bool { depth > 0 }
    var guideWidth: CGFloat { isChild ? 17 + CGFloat(depth - 1) * 12 : 0 }
}

private struct ConsoleChildGuide: Shape {
    let position: ConsoleCardPosition

    func path(in rect: CGRect) -> Path {
        var path = Path()
        let x = rect.maxX - 10
        for level in 0..<position.depth where position.continuingBranches & (1 << level) != 0 {
            let column = x - CGFloat(level) * 12
            path.move(to: CGPoint(x: column, y: rect.minY))
            path.addLine(to: CGPoint(x: column, y: rect.maxY))
        }
        let turn = rect.midY - 4
        path.move(to: CGPoint(x: x, y: position.continuingBranches & 1 == 0 ? rect.minY : turn))
        path.addLine(to: CGPoint(x: x, y: turn))
        path.addQuadCurve(to: CGPoint(x: x + 4, y: rect.midY), control: CGPoint(x: x, y: rect.midY))
        path.addLine(to: CGPoint(x: rect.maxX - 4, y: rect.midY))
        return path
    }
}

struct ConsoleSessionCardSurface: ViewModifier {
    let isSelected: Bool
    @Environment(\.consoleCardPosition) private var position
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func body(content: Content) -> some View {
        let card = content
            .environment(\.consoleSessionCardHandlesFeedback, true)
            .projectOutlineRowFeedback(selected: isSelected, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
            .animation(reduceMotion ? nil : .easeOut(duration: 0.12), value: isSelected)
        if position.isChild {
            // Keep all row feedback and hit testing outside the tree gutter.
            HStack(spacing: 0) {
                ConsoleChildGuide(position: position)
                    .stroke(.primary.opacity(0.2), lineWidth: 0.85)
                    .frame(width: position.guideWidth)
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
                card
            }
        } else {
            card
        }
    }
}

extension View {
    func consoleHoverFeedback(enabled: Bool = true, isSelected: Bool = false,
                              leadingInset: CGFloat = 0) -> some View {
        modifier(ConsoleHoverFeedback(enabled: enabled, isSelected: isSelected, leadingInset: leadingInset))
    }
}

/// Establish the complete row bounds before painting either interaction state.
/// Padding belongs inside that surface so text and indicators cannot overhang it.
/// Every console navigation mode uses this one surface: the native work outline
/// and the flat session list must paint hover and selection over the same
/// rectangle, with the same breathing room around the title and status.
extension EnvironmentValues {
    @Entry var consoleCardPosition = ConsoleCardPosition()
    @Entry var consoleSessionCardHandlesFeedback = false
    @Entry var consoleTrailingDisclosure: AnyView? = nil
    @Entry var consoleChildProgress: ConsoleChildProgress? = nil
}

struct ConsoleOutlineRowSurface: ViewModifier {
    @Environment(\.consoleSessionCardHandlesFeedback) private var cardHandlesFeedback
    let isSelected: Bool
    /// NSOutlineView provides the row height in both navigation modes.
    var fixesHeightToNativeRow = true
    var nativeRowHeight: CGFloat = 30
    /// Header-level controls may align with the native source-list title origin.
    /// The feedback rectangle keeps the same outer inset for every caller.
    var leadingInset: CGFloat = 16

    func body(content: Content) -> some View {
        let height: CGFloat? = fixesHeightToNativeRow ? nativeRowHeight : nil
        return content
            // In a card the primary button owns the insets and the full height.
            .padding(.leading, cardHandlesFeedback ? 0 : leadingInset)
            .padding(.trailing, cardHandlesFeedback ? 0 : 4)
            .frame(maxWidth: .infinity, minHeight: cardHandlesFeedback ? nil : height,
                   maxHeight: cardHandlesFeedback ? .infinity : height, alignment: .leading)
            .consoleHoverFeedback(isSelected: isSelected, leadingInset: 8)
    }
}

extension View {
    func consoleOutlineRowSurface(isSelected: Bool,
                                  fixesHeightToNativeRow: Bool = true,
                                  leadingInset: CGFloat = 16,
                                  nativeRowHeight: CGFloat = 30) -> some View {
        modifier(ConsoleOutlineRowSurface(isSelected: isSelected,
            fixesHeightToNativeRow: fixesHeightToNativeRow, nativeRowHeight: nativeRowHeight, leadingInset: leadingInset))
    }
}

enum ConsoleNavigationCardWidthPolicy {
    static let minimumTaskColumnWidth = 220.0
    static let defaultTaskColumnWidth = 300.0
    static let maximumTaskColumnWidth = 520.0

    static func clamped(_ width: Double) -> Double {
        min(max(width, minimumTaskColumnWidth), maximumTaskColumnWidth)
    }

    static func resizedWidth(from startWidth: Double, translation: Double) -> Double {
        clamped(startWidth + translation)
    }
}

enum ConsoleNavigationMode: String, CaseIterable {
    case projectOutline
    case sessionList
    case taskCards

    static func resolved(_ rawValue: String) -> Self {
        Self(rawValue: rawValue) ?? .projectOutline
    }

    @MainActor
    var accessibilityValue: String {
        switch self {
        case .projectOutline: L10n("Expanded Project list")
        case .sessionList: L10n("列表")
        case .taskCards: L10n("卡片 · 实验")
        }
    }
}

typealias ConsoleProjectOutlineMetrics = CorptieConversation.ConsoleProjectOutlineMetrics

typealias ConsoleProjectFlowingGradientPolicy = CorptieConversation.ConsoleProjectFlowingGradientPolicy

enum ConsoleProjectActivityPolicy {
    static func processingProjectIDs(
        tasks: [CorptieWorkerSession],
        sessions: [TaskSession]
    ) -> Set<String> {
        let lookup = TaskSessionLookup(sessions: sessions)
        return Set(tasks.lazy.compactMap { task in
            lookup.activity(for: task) == .processing
                ? task.projectId
                : nil
        })
    }
}

/// A deliberate expansion overrides the current conversation until the next open.
enum ConsoleCreationFocus: Equatable {
    case project(String)
    case bot(BotChatKey)
}

/// Local disclosure preference for the grouped console outline.
@MainActor @Observable
final class ConsoleOutlineExpansionPreferences {
    // The saved collection is storage, not a shared UI invalidation source.
    @ObservationIgnored private(set) var expandedProjectIDs: Set<String>
    @ObservationIgnored private var projectStates: [String: ProjectState] = [:]
    @MainActor @Observable fileprivate final class ProjectState {
        var isExpanded: Bool
        init(isExpanded: Bool) { self.isExpanded = isExpanded }
    }
    private(set) var isAssistantCollapsed: Bool
    private let store: ProjectOutlineExpansionStore
    private let defaults: UserDefaults
    private static let collapsedBotsKey = "console.outline.collapsedBots"

    func loadCollapsedBots() -> Set<String> {
        Set(defaults.stringArray(forKey: Self.collapsedBotsKey) ?? [])
    }

    func saveCollapsedBots(_ keys: Set<String>) {
        defaults.set(Array(keys.filter { $0.hasPrefix("bot:") }), forKey: Self.collapsedBotsKey)
    }

    init(defaults: UserDefaults = CorptieAppEnvironment.userDefaults) {
        self.defaults = defaults
        store = ProjectOutlineExpansionStore(defaults: defaults)
        expandedProjectIDs = store.load()
        isAssistantCollapsed = !store.loadChat()
    }

    func isProjectExpanded(_ projectID: String) -> Bool {
        if let state = projectStates[projectID] { return state.isExpanded }
        let state = ProjectState(isExpanded: expandedProjectIDs.contains(projectID))
        projectStates[projectID] = state
        return state.isExpanded
    }

    func setProjectExpanded(_ isExpanded: Bool, projectID: String) {
        guard expandedProjectIDs.contains(projectID) != isExpanded else { return }
        if isExpanded {
            expandedProjectIDs.insert(projectID)
        } else {
            expandedProjectIDs.remove(projectID)
        }
        projectStates[projectID]?.isExpanded = isExpanded
        store.save(expandedProjectIDs)
    }

    func toggleProject(projectID: String) {
        setProjectExpanded(!expandedProjectIDs.contains(projectID), projectID: projectID)
    }

    func setAssistantExpanded(_ isExpanded: Bool) {
        let isCollapsed = !isExpanded
        guard isAssistantCollapsed != isCollapsed else { return }
        isAssistantCollapsed = isCollapsed
        store.saveChat(isExpanded)
    }

    func toggleAssistant() {
        setAssistantExpanded(isAssistantCollapsed)
    }

    func removeProject(_ projectID: String) {
        projectStates.removeValue(forKey: projectID)?.isExpanded = false
        guard expandedProjectIDs.remove(projectID) != nil else { return }
        store.save(expandedProjectIDs)
    }
}

typealias ConsoleProjectTitle = CorptieConversation.ConsoleProjectTitle

/// Read the Chat expansion in its own observation scope, not the Console root.
struct ConsoleAssistantExpansionScope<Content: View>: View {
    let preferences: ConsoleOutlineExpansionPreferences
    let forceExpanded: Bool
    let content: (Bool) -> Content

    init(preferences: ConsoleOutlineExpansionPreferences, forceExpanded: Bool,
         @ViewBuilder content: @escaping (Bool) -> Content) {
        self.preferences = preferences; self.forceExpanded = forceExpanded; self.content = content
    }

    var body: some View { content(forceExpanded || !preferences.isAssistantCollapsed) }
}

/// Shared by list rows and experimental Task cards; body lives in CorptieConversation.
struct ConsoleScheduledWakeIcon: View {
    var isActive = true

    var body: some View {
        ScheduledWakeIcon(isActive: isActive, label: L10n("存在等待执行的计划任务"))
            .help(L10n("存在等待执行的计划任务"))
    }
}

struct HoverRevealHeaderAction<Header: View>: View {
    let accessibilityLabel: String
    let header: Header
    let action: () -> Void

    @State private var isHovering = false
    @FocusState private var isFocused: Bool

    init(
        accessibilityLabel: String,
        action: @escaping () -> Void,
        @ViewBuilder header: () -> Header
    ) {
        self.accessibilityLabel = accessibilityLabel
        self.action = action
        self.header = header()
    }

    var body: some View {
        HStack(spacing: 0) {
            header
            Button(action: action) {
                Image(systemName: "plus")
                    .font(.system(size: 10, weight: .regular))
                    .foregroundStyle(Color(nsColor: WorkbenchStyle.sidebarControlTint))
                    .frame(width: 24, height: 24)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.corptieContainer)
            .consoleHoverFeedback()
            .focused($isFocused)
            .opacity(isHovering || isFocused ? 1 : 0)
            .accessibilityLabel(accessibilityLabel)
            .help(accessibilityLabel)
        }
        .onHover { isHovering = $0 }
    }
}

/// Collapsed groups retain both running and unread signals.
struct ConsoleGroupStatusIndicators: View {
    let isExpanded: Bool
    let isProcessing: Bool
    let hasUnread: Bool
    var isActive = true

    var body: some View {
        if !isExpanded && (isProcessing || hasUnread) {
            HStack(spacing: 6) {
                if isProcessing { TaskActivityIndicator(activity: .processing, isActive: isActive, runningColor: .green) }
                if hasUnread { UnreadSessionDot(label: L10n("Unread Session"), color: .blue) }
            }
        }
    }
}

struct ConsoleProjectOutlineHeader: View {
    let project: Project
    var workspaceRoot: String? = nil
    var device: ProjectTitleDevice? = nil
    let isExpanded: Bool
    let isSelected: Bool
    let isWorking: Bool
    let hasUnread: Bool
    var sessionCount = 0
    var branchBelowName = false
    let toggleExpanded: () -> Void
    let createTask: () -> Void
    // Equal display values may retain actions only within the same Console
    // lifetime. Actions in that scope must resolve current state when invoked.
    var actionOwner: AnyObject = NSObject()
    var isActive = true

    var body: some View {
        let _ = SessionSwitchTrace.shared.recordProjectHeader(projectID: project.id, inputs: .init(
            title: project.displayName, avatarPath: project.avatarPath, expanded: isExpanded,
            selected: isSelected, working: isWorking, unread: hasUnread,
            chatSelected: false, chatRunning: false,
            unreadChat: false, active: isActive))
        OutlineGroupHeader(count: sessionCount, label: Text(verbatim: project.displayName),
            value: Text(verbatim: accessibilityValue),
            help: Text(isExpanded ? L10n("Collapse Project") : L10n("Expand Project")), action: toggleExpanded,
            createLabel: Text(L10nFormat("Create Task in %@", project.displayName)), create: createTask) {
            ConsoleProjectIcon(source: .init(avatar: project.avatarPath, root: workspaceRoot),
                               isExpanded: isExpanded)
        } title: {
            ProjectTitleLabel(project.projectTitle, isWorking: isWorking && isExpanded, isActive: isActive,
                fontSize: 13.5, weight: .semibold, branchBelowName: branchBelowName, device: device)
                .font(.system(size: 13.5, weight: .semibold))
                .foregroundStyle(.primary)
                .truncationMode(.middle)
        } status: {
            ConsoleGroupStatusIndicators(isExpanded: isExpanded, isProcessing: isWorking,
                                         hasUnread: hasUnread, isActive: isActive)
                .padding(.leading, !isExpanded && (isWorking || hasUnread) ? 5 : 0)
        }
    }

    private var accessibilityValue: String {
        let expandedValue = isExpanded ? L10n("Expanded group") : L10n("Collapsed group")
        return isWorking ? "\(expandedValue), \(L10n("Processing"))" : expandedValue
    }
}

struct ProjectDeviceBadge: View {
    let name: String
    var body: some View {
        Text(name)
            .font(.system(size: 10.5, weight: .medium))
            .foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
            .frame(maxWidth: 56).fixedSize(horizontal: true, vertical: true)
            .padding(.horizontal, 4).padding(.vertical, 1)
            .overlay(RoundedRectangle(cornerRadius: 4).strokeBorder(.secondary.opacity(0.45), lineWidth: 0.75))
            .layoutPriority(1)
            .help(name)
    }
}

extension ConsoleProjectOutlineHeader: Equatable {
    nonisolated static func == (lhs: Self, rhs: Self) -> Bool {
        guard lhs.actionOwner === rhs.actionOwner else { return false }
        return lhs.project == rhs.project
            && lhs.workspaceRoot == rhs.workspaceRoot
            && lhs.device == rhs.device
            && lhs.isExpanded == rhs.isExpanded
            && lhs.isSelected == rhs.isSelected
            && lhs.isWorking == rhs.isWorking
            && lhs.hasUnread == rhs.hasUnread
            && lhs.sessionCount == rhs.sessionCount
            && lhs.branchBelowName == rhs.branchBelowName
            && lhs.isActive == rhs.isActive
    }
}

enum ConsoleTaskSelectionPolicy {
    static func isValidSelection(
        task: CorptieWorkerSession,
        selectedProjectID: String?
    ) -> Bool {
        task.projectId == selectedProjectID
            && task.archived != true
            && task.deletionStatus != "deleting"
    }

    static func session(
        for task: CorptieWorkerSession,
        in sessions: [TaskSession]
    ) -> TaskSession? {
        guard let owner = task.logicalSessionId else { return nil }
        let active = sessions.filter {
            ($0.logicalSessionId ?? $0.external?.logicalSessionId) == owner && $0.archived != true && !$0.isCoordinationShadow
        }
        return active.count == 1 ? active.first : nil
    }
}

enum ConsoleTaskOpenDecision: Equatable {
    case selectSession(id: String)
    case showWithoutSession

    static func resolve(task: CorptieWorkerSession, session: TaskSession?) -> Self {
        if let session { return .selectSession(id: session.id) }
        return .showWithoutSession
    }
}

enum ConsoleSelectionRefreshPolicy {
    static func permitsAutomaticDefaultSelection(
        selectedWorkerSessionID: String?,
        selectedSessionID: String?,
        explicitlyCleared: Bool = false
    ) -> Bool {
        !explicitlyCleared && selectedWorkerSessionID == nil && selectedSessionID == nil
    }
}

// 统一控制台：Project/Assistant 导航、Task 列、消息列和详情列。
//   左 sidebar  — 会话列表（CompactSessionRow，固定窄列，窗口级连续侧栏）
//   中 content  — 对话（复用旧版 DetailView，吃满剩余宽度，纸面卡片质感）
//   详情信息   — 右侧竖列常驻 side panel（固定宽度，无收起按钮，模仿 Rudder IssueDetail 的 rail）
//
// Rudder 设计契约要点（IssueDetail.tsx + index.css）：
//   - 详情页是 CSS Grid 三区域布局，右侧「Properties rail」固定 280px，sticky 常驻，
//     没有收起/折叠按钮——只有 <48rem 移动端才 display:none（靠顶部 SlidersHorizontal 打开 Sheet）。
//   - 字段区标题用 11px uppercase + tracking 的小字「Properties」标签，下面竖向排列字段。
//   - 窄列固定像素宽度，主工作区吃掉剩余空间。

/// The front flap opens without changing the header's icon or row geometry.
struct ProjectOutlineFolderIcon: Shape {
    var opening: CGFloat

    init(isExpanded: Bool) { opening = isExpanded ? 1 : 0 }

    var animatableData: CGFloat {
        get { opening }
        set { opening = newValue }
    }

    func path(in rect: CGRect) -> Path {
        var path = Path()
        // The back remains still while the front flap opens. Both endpoints
        // share the same path topology so SwiftUI can interpolate the flap.
        path.move(to: CGPoint(x: 1, y: 12.5))
        path.addLine(to: CGPoint(x: 1, y: 2.5))
        path.addQuadCurve(to: CGPoint(x: 2, y: 1.5), control: CGPoint(x: 1, y: 1.5))
        path.addLine(to: CGPoint(x: 6, y: 1.5))
        path.addLine(to: CGPoint(x: 8, y: 3.5))
        path.addLine(to: CGPoint(x: 15, y: 3.5))
        path.addQuadCurve(to: CGPoint(x: 16, y: 4.5), control: CGPoint(x: 16, y: 3.5))
        path.addLine(to: CGPoint(x: 16, y: 11.5))
        path.addQuadCurve(to: CGPoint(x: 15, y: 12.5), control: CGPoint(x: 16, y: 12.5))
        path.addLine(to: CGPoint(x: 1, y: 12.5))

        path.move(to: CGPoint(x: 1, y: 12.5))
        path.addLine(to: CGPoint(x: 1 + 3 * opening, y: 4.5 + 2 * opening))
        path.addLine(to: CGPoint(x: 16 + opening, y: 4.5 + 2 * opening))
        path.addLine(to: CGPoint(x: 15 - opening, y: 12.5))
        path.closeSubpath()
        return path.applying(CGAffineTransform(a: rect.width / 18, b: 0, c: 0,
            d: rect.height / 14, tx: rect.minX, ty: rect.minY))
    }
}

/// Peer headings share the same text origin, typography and full row width.
struct ConsolePrimarySectionHeading: View {
    let title: String
    var isProcessing = false
    var hasUnread = false
    var isActive = true

    var body: some View {
        HStack(spacing: 7) {
            ConsoleProjectTitle(title: title, isWorking: isProcessing,
                isActive: isActive, fontSize: 12, weight: .medium)
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(.secondary)
                .lineLimit(1)
            Spacer(minLength: 0)
            ConsoleGroupStatusIndicators(isExpanded: true, isProcessing: isProcessing, hasUnread: hasUnread)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.vertical, 3)
        .accessibilityLabel(title)
    }
}
