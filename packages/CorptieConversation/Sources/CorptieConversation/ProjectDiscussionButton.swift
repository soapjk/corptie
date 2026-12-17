import SwiftUI

#if os(macOS)
import AppKit

/// Pointer selection begins on press; the underlying Button keeps keyboard and
/// accessibility activation. The winning press gesture consumes its mouse-up.
public struct SessionSelectionPressStyle: PrimitiveButtonStyle {
    private enum Press { case idle, held, ignored }
    @Environment(\.isEnabled) private var isEnabled
    @GestureState private var press = Press.idle
    private let rowFeedback: Bool

    public init(rowFeedback: Bool = false) { self.rowFeedback = rowFeedback }

    private var acceptsPress: Bool {
        let event = NSApp.currentEvent
        return isEnabled && event?.type != .rightMouseDown && event?.type != .rightMouseUp
            && event?.modifierFlags.contains(.control) != true
    }

    public func makeBody(configuration: Configuration) -> some View {
        if rowFeedback {
            // The selection gesture wins over Button's mouse gesture. Keep its
            // highlight alive until mouse-up or cancellation, even after selection.
            Button(configuration)
                .buttonStyle(ProjectOutlineRowButtonStyle(pointerPressed: press == .held))
                .highPriorityGesture(DragGesture(minimumDistance: 0).updating($press) { _, state, _ in
                    guard state == .idle else { return }
                    guard acceptsPress else { state = .ignored; return }
                    state = .held
                    configuration.trigger()
                })
        } else {
            Button(configuration)
                .buttonStyle(.corptieContainer)
                .highPriorityGesture(LongPressGesture(minimumDuration: 0).onEnded { _ in
                    if acceptsPress { configuration.trigger() }
                })
        }
    }
}

#else
private extension EnvironmentValues {
    @Entry var discussionPressed = false
}

/// Keep the 44pt touch target, but paint only the compact badge inside it.
private struct ProjectDiscussionPressStyle: ButtonStyle {
    @Environment(\.isEnabled) private var enabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .environment(\.discussionPressed, enabled && configuration.isPressed)
            .opacity(enabled ? 1 : 0.45)
            .focusEffectDisabled()
    }
}
#endif

/// Shared Project-outline entry. Platform hosts choose hit area and navigation action.
public struct ProjectDiscussionButton: View {
    let isSelected: Bool
    let isRunning: Bool
    let isActive: Bool
    let hasUnread: Bool
    let title: String
    let accessibilityTitle: String
    let accessibilityState: String
    let action: () -> Void
    let minimumHitHeight: CGFloat
    @State private var isHovering = false

    public init(isSelected: Bool, isRunning: Bool, isActive: Bool = true,
                hasUnread: Bool = false, title: String = "讨论",
                accessibilityTitle: String = "打开项目讨论", accessibilityState: String = "",
                minimumHitHeight: CGFloat = 22, action: @escaping () -> Void) {
        self.isSelected = isSelected
        self.isRunning = isRunning
        self.isActive = isActive
        self.hasUnread = hasUnread
        self.title = title
        self.accessibilityTitle = accessibilityTitle
        self.accessibilityState = accessibilityState
        self.action = action
        self.minimumHitHeight = minimumHitHeight
    }

    public var body: some View {
        Button(action: action) {
            ProjectDiscussionLabel(isSelected: isSelected, isRunning: isRunning, isActive: isActive,
                hasUnread: hasUnread, title: title, minimumHitHeight: minimumHitHeight, isHovering: isHovering)
        }
#if os(macOS)
        .buttonStyle(SessionSelectionPressStyle())
#else
        .buttonStyle(ProjectDiscussionPressStyle())
#endif
        .fixedSize()
        .onHover { isHovering = $0 }
        .accessibilityLabel(accessibilityTitle)
        .accessibilityValue(accessibilityState)
        .help(accessibilityTitle)
    }
}

/// The same compact badge for a direct discussion button and an overflow Menu.
/// Larger touch targets surround the badge without increasing its visual size.
public struct ProjectDiscussionLabel: View {
    #if !os(macOS)
    @Environment(\.discussionPressed) private var pressed
    @Environment(\.isFocused) private var focused
    @Environment(\.colorScheme) private var scheme
    #endif
    private let isSelected: Bool
    private let isRunning: Bool
    private let isActive: Bool
    private let hasUnread: Bool
    private let title: String
    private let minimumHitHeight: CGFloat
    private let isHovering: Bool
    public init(isSelected: Bool, isRunning: Bool, isActive: Bool = true, hasUnread: Bool = false,
                title: String = "讨论", minimumHitHeight: CGFloat = 22, isHovering: Bool = false) {
        self.isSelected = isSelected; self.isRunning = isRunning; self.isActive = isActive
        self.hasUnread = hasUnread; self.title = title
        self.minimumHitHeight = minimumHitHeight; self.isHovering = isHovering
    }
    public var body: some View {
        #if os(macOS)
        let tint = isSelected ? Color.accentColor : Color.secondary
        let fill = isSelected ? Color.accentColor.opacity(0.13) : Color.secondary.opacity(isHovering ? 0.13 : 0.07)
        #else
        let tint = isSelected || pressed || focused ? Color.primary : Color.secondary
        let ink: Color = scheme == .dark ? .white : .black
        let fill = ink.opacity(pressed || isSelected ? 0.14 : focused ? 0.12 : isHovering ? 0.09 : 0.05)
        #endif
        #if os(iOS)
        let tablet = UIDevice.current.userInterfaceIdiom == .pad
        #else
        let tablet = false
        #endif
        Label {
            Text(title).font(.system(size: tablet ? 11 : 10, weight: .medium))
        } icon: {
            Image(systemName: tablet ? "bubble.left" : "bubble.left.fill")
                .font(.system(size: tablet ? 11 : 9, weight: tablet ? .medium : .semibold))
        }
        .labelStyle(.titleAndIcon)
        .foregroundStyle(tint)
        .padding(.horizontal, 7)
        .frame(height: 22)
        .background {
            RoundedRectangle(cornerRadius: 6, style: .continuous).fill(fill)
        }
        .overlay(alignment: .topTrailing) {
            if hasUnread {
                Circle().fill(Color.red).frame(width: 6, height: 6).offset(x: 1, y: -1)
            }
        }
        .overlay { ConsoleDiscussionActivityIndicator(isRunning: isRunning, isActive: isActive) }
        .frame(minWidth: minimumHitHeight >= 44 ? 44 : nil, minHeight: minimumHitHeight)
        .contentShape(Rectangle())
    }
}

public struct ProjectGroupCardSurface: ViewModifier {
    public init() {}
    public func body(content: Content) -> some View {
        content.padding(.horizontal, 6).padding(.vertical, 5)
            .frame(maxWidth: .infinity, alignment: .leading)
            .modifier(ConversationContentSurface(cornerRadius: 8, isPanel: true, role: .project))
    }
}
