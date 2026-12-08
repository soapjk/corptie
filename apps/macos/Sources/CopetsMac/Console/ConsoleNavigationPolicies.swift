import Combine
import Observation
import CorptieConversation
import AppKit
import SwiftUI

/// Pointer feedback stays in this small wrapper, outside list projections and
/// row content. It changes only paint: no animation, layout or data work.
private struct ConsoleHoverFeedback: ViewModifier {
    var enabled = true
    var isSelected = false
    var leadingInset: CGFloat = 0
    @Environment(\.consoleSessionCardHandlesFeedback) private var cardHandlesFeedback
    @Environment(\.isEnabled) private var isEnabled
    @State private var isHovering = false

    func body(content: Content) -> some View {
        if enabled && !cardHandlesFeedback {
            content
                .background {
                    RoundedRectangle(cornerRadius: 5, style: .continuous)
                        .fill(Color.primary.opacity((isSelected || (isEnabled && isHovering)) ? 0.055 : 0))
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

@Observable final class ConsoleCardHoverState {
    var rowID: String?

    func setHovered(_ hovered: Bool, row: String) {
        if hovered { rowID = row }
        else if rowID == row { rowID = nil }
    }
}

struct ConsoleCardPosition {
    var rootID: String?
    var rowID: String?
    var hover: ConsoleCardHoverState?
    var depth = 0
    var endsGroup = true
}

struct ConsoleSessionCardSurface: ViewModifier {
    let isSelected: Bool
    var selectedAncestors: Set<String> = []
    let open: () -> Void
    @State private var isHovering = false

    private var shadowColor: Color {
        Self.shadowColor(selected: isSelected || position.rootID.map(selectedAncestors.contains) == true,
                         hovered: position.hover.map { $0.rowID != nil } ?? isHovering)
    }

    static func shadowColor(selected: Bool, hovered: Bool) -> Color {
        if selected { return Color(red: 0.04, green: 0.42, blue: 0.20).opacity(0.95) }
        if hovered { return Color(red: 0.32, green: 0.77, blue: 0.43).opacity(0.85) }
        return .black.opacity(0.16)
    }

    private func setHover(_ hovered: Bool) {
        if let hover = position.hover, let row = position.rowID {
            hover.setHovered(hovered, row: row)
        } else {
            isHovering = hovered
        }
    }

    @Environment(\.consoleCardPosition) private var position

    func body(content: Content) -> some View {
        let top: CGFloat = position.depth == 0 ? 6 : 0
        let bottom: CGFloat = position.endsGroup ? 6 : 0
        let shape = UnevenRoundedRectangle(topLeadingRadius: top, bottomLeadingRadius: bottom,
                                           bottomTrailingRadius: bottom, topTrailingRadius: top)
        content
            .padding(.leading, CGFloat(min(position.depth, 4)) * 12)
            .environment(\.consoleSessionCardHandlesFeedback, true)
            .background {
                shape.fill(.white)
                    .shadow(color: shadowColor, radius: 2, y: 1)
                    .contentShape(shape)
                    .onTapGesture(perform: open)
                    .accessibilityHidden(true)
            }
            .contentShape(shape)
            .onHover(perform: setHover)
            .padding(.top, top > 0 ? ConsoleSessionItemLayout.cardVerticalInset : 0)
            .padding(.bottom, bottom > 0 ? ConsoleSessionItemLayout.cardVerticalInset : 0)
            .padding(.horizontal, 3)
            .clipped()
            .padding(.horizontal, -3)
            .onDisappear { setHover(false) }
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
}

struct ConsoleOutlineRowSurface: ViewModifier {
    @Environment(\.consoleTrailingDisclosure) private var trailingDisclosure
    let isSelected: Bool
    /// NSOutlineView rows are fixed at 30pt. Flat-list rows carry a project
    /// subtitle, so they need their intrinsic height instead of being clipped.
    var fixesHeightToNativeRow = true
    var nativeRowHeight: CGFloat = 30
    /// Header-level controls may align with the native source-list title origin.
    /// The feedback rectangle keeps the same outer inset for every caller.
    var leadingInset: CGFloat = 16

    func body(content: Content) -> some View {
        let height: CGFloat? = fixesHeightToNativeRow ? nativeRowHeight : nil
        return HStack(spacing: 4) {
            content.environment(\.consoleTrailingDisclosure, nil)
            if let trailingDisclosure { trailingDisclosure }
        }
            // AppKit supplies the outer row margin; only the content needs a small trailing inset.
            .padding(.leading, leadingInset)
            .padding(.trailing, 4)
            .frame(maxWidth: .infinity, minHeight: height,
                   maxHeight: height, alignment: .leading)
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
        case .taskCards: "卡片 · 实验"
        }
    }
}

typealias ConsoleProjectOutlineMetrics = CorptieConversation.ConsoleProjectOutlineMetrics

typealias ConsoleProjectFlowingGradientPolicy = CorptieConversation.ConsoleProjectFlowingGradientPolicy

enum ConsoleProjectActivityPolicy {
    static func processingProjectIDs(
        tasks: [CorptieTask],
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

    init(defaults: UserDefaults = CorptieAppEnvironment.userDefaults) {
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
                    .font(.system(size: 10, weight: .semibold))
                    .frame(width: 24, height: 24)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .consoleHoverFeedback()
            .focused($isFocused)
            .opacity(isHovering || isFocused ? 1 : 0)
            .accessibilityLabel(accessibilityLabel)
            .help(accessibilityLabel)
        }
        .onHover { isHovering = $0 }
    }
}

/// A running collapsed group uses its title treatment instead of another badge.
struct ConsoleGroupStatusIndicators: View {
    let isExpanded: Bool
    let isProcessing: Bool
    let hasUnread: Bool

    var body: some View {
        if !isExpanded && !isProcessing && hasUnread {
            UnreadSessionDot(label: L10n("Unread Session"), color: .green)
        }
    }
}

struct ConsoleProjectOutlineHeader: View {
    let project: Project
    var workspaceRoot: String? = nil
    let isExpanded: Bool
    let isSelected: Bool
    let isWorking: Bool
    let hasUnread: Bool
    let toggleExpanded: () -> Void
    let createTask: () -> Void
    // Equal display values may retain actions only within the same Console
    // lifetime. Actions in that scope must resolve current state when invoked.
    var actionOwner: AnyObject = NSObject()
    var isActive = true
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.controlActiveState) private var controlActiveState

    @State private var isHovering = false
    @FocusState private var isCreateTaskFocused: Bool

    var body: some View {
        let _ = SessionSwitchTrace.shared.recordProjectHeader(projectID: project.id, inputs: .init(
            title: project.name, avatarPath: project.avatarPath, expanded: isExpanded,
            selected: isSelected, working: isWorking, unread: hasUnread,
            chatSelected: false, chatRunning: false,
            unreadChat: false, active: isActive))
        ProjectOutlineHeaderRow(toggleExpanded: toggleExpanded) {
            Button(action: toggleExpanded) {
                HStack(spacing: 7) {
                    ConsoleProjectIcon(source: .init(avatar: project.avatarPath, root: workspaceRoot),
                        isExpanded: isExpanded)
                    ConsoleProjectTitle(title: project.name, isWorking: isWorking, isActive: isActive)
                        .font(WorkbenchTypography.font(for: .navigation))
                        .foregroundStyle(.primary)
                        .lineLimit(1)
                }
                .padding(.vertical, 3)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(project.name)
            .accessibilityValue(accessibilityValue)
            .help(isExpanded ? L10n("Collapse Project") : L10n("Expand Project"))
        } discussion: {
            EmptyView()
        } actions: {
            ConsoleGroupStatusIndicators(isExpanded: isExpanded, isProcessing: isWorking,
                hasUnread: hasUnread)

            Button(action: createTask) {
                Image(systemName: "plus")
                    .font(.system(size: 10, weight: .semibold))
                    .frame(width: 24, height: 24)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .consoleHoverFeedback()
            .focused($isCreateTaskFocused)
            .opacity(isHovering || isCreateTaskFocused ? 1 : 0)
            .accessibilityLabel(L10nFormat("Create Task in %@", project.name))
            .help(L10nFormat("Create Task in %@", project.name))
        }
        .onHover { isHovering = $0 }
    }

    private var accessibilityValue: String {
        let expandedValue = isExpanded ? L10n("Expanded group") : L10n("Collapsed group")
        return isWorking ? "\(expandedValue), \(L10n("Processing"))" : expandedValue
    }
}

extension ConsoleProjectOutlineHeader: Equatable {
    nonisolated static func == (lhs: Self, rhs: Self) -> Bool {
        guard lhs.actionOwner === rhs.actionOwner else { return false }
        return lhs.project == rhs.project
            && lhs.workspaceRoot == rhs.workspaceRoot
            && lhs.isExpanded == rhs.isExpanded
            && lhs.isSelected == rhs.isSelected
            && lhs.isWorking == rhs.isWorking
            && lhs.hasUnread == rhs.hasUnread
            && lhs.isActive == rhs.isActive
    }
}

enum ConsoleTaskSelectionPolicy {
    static func isValidSelection(
        task: CorptieTask,
        selectedProjectID: String?
    ) -> Bool {
        task.projectId == selectedProjectID
            && task.lifecycleState != "done"
            && task.archived != true
            && task.deletionStatus != "deleting"
    }

    static func session(
        for task: CorptieTask,
        in sessions: [TaskSession]
    ) -> TaskSession? {
        if let currentSessionID = task.currentSessionId,
           let current = sessions.first(where: {
               $0.id == currentSessionID
                   && $0.taskId == task.id
                   && $0.archived != true
           }) {
            return current
        }
        return sessions.first { $0.taskId == task.id && $0.archived != true }
    }
}

enum ConsoleTaskOpenDecision: Equatable {
    case selectSession(id: String)
    case showWithoutSession

    static func resolve(task: CorptieTask, session: TaskSession?) -> Self {
        if let session { return .selectSession(id: session.id) }
        return .showWithoutSession
    }
}

enum ConsoleSelectionRefreshPolicy {
    static func permitsAutomaticDefaultSelection(
        selectedTaskID: String?,
        selectedSessionID: String?,
        explicitlyCleared: Bool = false
    ) -> Bool {
        !explicitlyCleared && selectedTaskID == nil && selectedSessionID == nil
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

/// Chat always exposes a recent preview; explicit expansion only reveals more.
enum ConsoleChatPreviewPolicy {
    static func visibleCount(total: Int, showsAll: Bool) -> Int {
        showsAll ? max(0, total) : min(5, max(0, total))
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
