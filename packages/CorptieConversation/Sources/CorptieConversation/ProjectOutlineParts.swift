import CorptieClientCore
import SwiftUI
#if os(macOS)
import AppKit
import QuartzCore
#endif

/// Shared geometry and feedback for the desktop and mobile project outlines.
public enum ProjectOutlineMetrics {
    /// Child rows: `HStack(spacing: rowSpacing)` + vertical `rowPadding`.
    public static let rowSpacing: CGFloat = 9
    public static let rowPadding: CGFloat = 4
    public static let rowTitleFont = Font.system(size: 12, weight: .semibold)
    public static let headerTitleFont = Font.system(size: 11, weight: .semibold)
    public static let headerPadding: CGFloat = 3
    public static let headerIconSize: CGFloat = 22
    #if os(macOS)
    public static let botHeaderHeight: CGFloat = 35
    #else
    public static let botHeaderHeight: CGFloat = 44
    #endif
    public static let disclosureChevronFont = Font.system(size: 9, weight: .semibold)
    public static let disclosureChevronSize = CGSize(width: 18, height: 24)
    public static let selectionCornerRadius: CGFloat = 5
    public static let selectionOpacity: Double = 0.09
    public static let selectionHorizontalInset: CGFloat = 8
    public static let unreadDotDiameter: CGFloat = 8
    /// Accent of the "Chat" group tile (independent Sessions).
    public static let chatGroupTint = Color(red: 0.36, green: 0.32, blue: 0.86)
}

/// Chat and Task rows share the same fixed leading status and trailing unread marker.
public struct ProjectOutlineSessionRow<Trailing: View>: View {
    private let title: String
    private let titleFont: Font
    private let indicator: TaskActivityIndicator?
    private let hidesIndicator: Bool
    private let titleAccessory: AnyView?
    private let isUnread: Bool
    private let unreadLabel: String
    private let trailing: Trailing

    public init(_ title: String, activity: TaskSessionActivity?, lifecycleState: String = "",
                isActive: Bool, activityLabel: String? = nil,
                isUnread: Bool, unreadLabel: String = "未读会话",
                titleFont: Font = .subheadline.weight(.semibold),
                hidesIdleIndicator: Bool = false, runningColor: Color? = nil, titleAccessory: AnyView? = nil,
                @ViewBuilder trailing: () -> Trailing = { EmptyView() }) {
        self.title = title
        self.titleFont = titleFont
        self.hidesIndicator = hidesIdleIndicator && activity == .idle
        self.titleAccessory = titleAccessory
        self.indicator = activity.map {
            TaskActivityIndicator(activity: $0, lifecycleState: lifecycleState, label: activityLabel, isActive: isActive, runningColor: runningColor)
        }
        self.isUnread = isUnread
        self.unreadLabel = unreadLabel
        self.trailing = trailing()
    }

    public var body: some View {
        HStack(spacing: ProjectOutlineMetrics.rowSpacing) {
            if let indicator { indicator.opacity(hidesIndicator ? 0 : 1) }
            Text(title).font(titleFont).lineLimit(1)
            titleAccessory
            Spacer(minLength: 0)
            trailing
            if isUnread {
                UnreadSessionDot(label: unreadLabel).help(unreadLabel)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
    }
}

public struct ProjectOutlineSessionCard: ViewModifier {
    public static let verticalInset: CGFloat = 4
    let startsGroup: Bool
    let endsGroup: Bool
    let selected: Bool
    @Environment(\.colorScheme) private var scheme

    public init(startsGroup: Bool = true, endsGroup: Bool = true, selected: Bool) {
        self.startsGroup = startsGroup
        self.endsGroup = endsGroup
        self.selected = selected
    }

    public func body(content: Content) -> some View {
        let top: CGFloat = startsGroup ? 6 : 0
        let bottom: CGFloat = endsGroup ? 6 : 0
        let shape = UnevenRoundedRectangle(topLeadingRadius: top, bottomLeadingRadius: bottom,
                                           bottomTrailingRadius: bottom, topTrailingRadius: top)
        let surface = shape.fill(scheme == .dark ? Color(white: 0.15) : .white)
            .shadow(color: .black.opacity(0.16), radius: 2, y: 1)
        content
            .projectOutlineRowFeedback(selected: selected, in: shape)
            .background { surface.allowsHitTesting(false) }
            .padding(.top, startsGroup ? Self.verticalInset : 0)
            .padding(.bottom, endsGroup ? Self.verticalInset : 0)
            .padding(.horizontal, 3)
            .clipped()
            .padding(.horizontal, -3)
    }
}

/// The primary button reports its state, but the enclosing row owns the entire
/// surface. Disclosure and delivery buttons are siblings with their own feedback.
private enum OutlineInteraction: Int, PreferenceKey {
    case idle, hovered, focused, pressed

    static var defaultValue: Self { .idle }
    static func reduce(value: inout Self, nextValue: () -> Self) {
        let next = nextValue()
        if next.rawValue > value.rawValue { value = next }
    }

    func opacity(selected: Bool) -> Double {
        switch self {
        case .pressed: 0.14
        case .focused: 0.12
        case .hovered where !selected: 0.05
        default: selected ? ProjectOutlineMetrics.selectionOpacity : 0
        }
    }
}

public struct ProjectOutlineRowButtonStyle: ButtonStyle {
    @Environment(\.isEnabled) private var enabled
    @Environment(\.isFocused) private var focused
    @State private var hovered = false
    private let pointerPressed: Bool

    public init() { pointerPressed = false }
    init(pointerPressed: Bool) { self.pointerPressed = pointerPressed }

    public func makeBody(configuration: Configuration) -> some View {
        let state: OutlineInteraction = pointerPressed || configuration.isPressed ? .pressed
            : focused ? .focused : hovered ? .hovered : .idle
        configuration.label
            .opacity(enabled ? 1 : 0.45)
            .focusEffectDisabled()
            .onHover { hovered = $0 }
            .onDisappear { hovered = false }
            .preference(key: OutlineInteraction.self, value: enabled ? state : .idle)
    }
}

private struct OutlineFeedbackSurface<S: Shape>: ViewModifier {
    let selected: Bool
    let shape: S
    @Environment(\.colorScheme) private var scheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func body(content: Content) -> some View {
        content.backgroundPreferenceValue(OutlineInteraction.self) { state in
            let ink: Color = scheme == .dark ? .white : .black
            shape.fill(ink.opacity(state.opacity(selected: selected)))
                .animation(selected && state != .pressed && !reduceMotion ? .easeOut(duration: 0.1) : nil,
                           value: state)
                .allowsHitTesting(false)
                .accessibilityHidden(true)
        }
    }
}

public extension View {
    func projectOutlineRowFeedback<S: Shape>(selected: Bool, in shape: S = Rectangle()) -> some View {
        modifier(OutlineFeedbackSurface(selected: selected, shape: shape))
    }
}

public struct TaskReclaimingLabel: View {
    public init() {}

    public var body: some View {
        Label {
            Text("回收中", bundle: .module)
        } icon: {
            Image(systemName: "archivebox")
        }
        .font(.caption2)
        .foregroundStyle(.secondary)
        .fixedSize()
    }
}

/// Red 8pt dot placed at the trailing edge of headers and rows with unread agent output.
public struct UnreadSessionDot: View {
    private let label: String
    private let color: Color
    public init(label: String = "未读会话", color: Color = .red) {
        self.label = label
        self.color = color
    }
    public var body: some View {
        Circle()
            .fill(color)
            .frame(width: ProjectOutlineMetrics.unreadDotDiameter, height: ProjectOutlineMetrics.unreadDotDiameter)
            .accessibilityLabel(label)
    }
}

/// Child-row selection backdrop (`RoundedRectangle 5`, accent 9%) inset 8pt horizontally.
public struct ProjectOutlineSelectionBackground: View {
    private let isSelected: Bool
    public init(isSelected: Bool) { self.isSelected = isSelected }
    public var body: some View {
        RoundedRectangle(cornerRadius: ProjectOutlineMetrics.selectionCornerRadius, style: .continuous)
            .fill(isSelected ? Color.accentColor.opacity(ProjectOutlineMetrics.selectionOpacity) : Color.clear)
            .padding(.horizontal, ProjectOutlineMetrics.selectionHorizontalInset)
    }
}

/// Disclosure chevron of a group header (18×24, secondary, 9pt semibold).
public struct ProjectOutlineDisclosureChevron: View {
    private let isExpanded: Bool
    public init(isExpanded: Bool) { self.isExpanded = isExpanded }
    public var body: some View {
        Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
            .font(ProjectOutlineMetrics.disclosureChevronFont)
            .foregroundStyle(.secondary)
            .frame(width: ProjectOutlineMetrics.disclosureChevronSize.width,
                   height: ProjectOutlineMetrics.disclosureChevronSize.height)
            .contentShape(Rectangle())
    }
}

/// Tile of the "Chat" group: white bubbles on the app-icon squircle, same footprint as a Project avatar.
public struct ChatGroupIcon: View {
    public init() {}
    public var body: some View {
        let edge = ObjectiveAvatarGeometry.displaySize(for: ProjectOutlineMetrics.headerIconSize)
        Image(systemName: "bubble.left.and.bubble.right.fill")
            .font(.system(size: 10, weight: .regular))
            .foregroundStyle(.white)
            .frame(width: edge, height: edge)
            .background { MacOSAppIconShape().fill(ProjectOutlineMetrics.chatGroupTint) }
            .frame(width: ProjectOutlineMetrics.headerIconSize, height: ProjectOutlineMetrics.headerIconSize)
            .accessibilityHidden(true)
    }
}

/// Animated alarm glyph shown next to Tasks with a pending scheduled wake. The
/// The gradient pauses off-screen and becomes static under Reduce Motion.
public struct ScheduledWakeIcon: View {
    private let isActive: Bool
    private let label: String
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isVisible = false

    public init(isActive: Bool = true, label: String = "存在等待执行的计划任务") {
        self.isActive = isActive
        self.label = label
    }

    public var body: some View {
        Group {
            if reduceMotion {
                coloredIcon(progress: 0)
            } else {
                #if os(macOS)
                ScheduledWakeGradient(active: isVisible && isActive)
                    .frame(width: 12, height: 12)
                    .mask { alarm }
                #else
                TimelineView(.animation(
                    minimumInterval: ConsoleProjectOutlineMetrics.workingGradientFrameInterval,
                    paused: !isVisible || !isActive
                )) { context in
                    coloredIcon(progress: ConsoleProjectFlowingGradientPolicy.progress(at: context.date))
                }
                #endif
            }
        }
        .frame(width: 12, height: 12)
        .onAppear { isVisible = true }
        .onDisappear { isVisible = false }
        .accessibilityLabel(label)
    }

    private func coloredIcon(progress: CGFloat) -> some View {
        AngularGradient(
            colors: [.cyan, .blue, .purple, .pink, .orange, .cyan],
            center: .center,
            angle: .degrees(Double(progress) * 360)
        )
        .frame(width: 12, height: 12)
        .mask { alarm }
    }

    private var alarm: some View {
        Image(systemName: "alarm")
            .font(.system(size: 10, weight: .semibold))
            .frame(width: 12, height: 12)
    }
}

#if os(macOS)
private struct ScheduledWakeGradient: NSViewRepresentable {
    let active: Bool

    func makeNSView(context: Context) -> GradientView { GradientView(frame: .zero) }
    func updateNSView(_ view: GradientView, context: Context) {
        if view.active != active {
            view.active = active
            view.updatePlaybackState()
        }
    }

    final class GradientView: ProjectActivityFlowView {
        var active = false
        private let gradient = CAGradientLayer()

        override init(frame: NSRect) {
            super.init(frame: frame)
            layer = CALayer()
            wantsLayer = true
            gradient.type = .conic
            gradient.startPoint = CGPoint(x: 0.5, y: 0.5)
            gradient.endPoint = CGPoint(x: 1, y: 0.5)
            gradient.bounds = CGRect(x: 0, y: 0, width: 18, height: 18)
            gradient.position = CGPoint(x: 6, y: 6)
            layer?.addSublayer(gradient)
            applyColors()
        }
        required init?(coder: NSCoder) { fatalError() }

        private func applyColors() {
            gradient.colors = ([NSColor.systemCyan, .systemBlue, .systemPurple, .systemPink,
                                .systemOrange, .systemCyan]).map(\.cgColor)
        }

        override func viewDidChangeEffectiveAppearance() {
            super.viewDidChangeEffectiveAppearance()
            applyColors()
        }

        override func updatePlaybackState() {
            guard active, hasVisibleWindow else {
                gradient.removeAnimation(forKey: "wake")
                return
            }
            guard gradient.animation(forKey: "wake") == nil else { return }
            let rotation = CABasicAnimation(keyPath: "transform.rotation.z")
            rotation.fromValue = 0
            rotation.toValue = -2 * Double.pi
            rotation.duration = ProjectActivityAnimation.duration
            rotation.repeatCount = .infinity
            gradient.add(rotation, forKey: "wake")
        }
    }
}
#endif
