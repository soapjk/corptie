import SwiftUI

/// Style only the control that owns the action. A container-wide override would
/// change the behavior of buttons in lists, toolbars and native menu content.
public struct CorptieButtonStyle: ButtonStyle {
    fileprivate enum Kind { case primary, action, attribute, embedded, destructive }
    fileprivate let kind: Kind

    @Environment(\.controlSize) private var size
    @Environment(\.colorScheme) private var scheme
    @Environment(\.isEnabled) private var enabled
    @Environment(\.isFocused) private var focused

    fileprivate init(_ kind: Kind) { self.kind = kind }

    public func makeBody(configuration: Configuration) -> some View {
        let prominent = kind == .primary
        let destructive = configuration.role == .destructive || kind == .destructive
        let compact = size == .small || size == .mini
        let inset: CGFloat = kind == .embedded ? 0 : (compact ? 5 : (kind == .attribute ? 6 : 8))
        let vertical: CGFloat = kind == .embedded ? 0 : (compact ? 2 : 3)
        let ink: Color = scheme == .dark ? .white : .black
        let outline = RoundedRectangle(cornerRadius: compact ? 5 : 6, style: .continuous)
        let tone = destructive ? Color.red : ink
        let resting = kind == .attribute || kind == .embedded ? 0.075 : 0.045
        let intensity = configuration.isPressed ? 0.22 : (focused ? 0.15 : resting)
        let fill = prominent && !destructive
            ? ink.opacity(configuration.isPressed ? 0.68 : (focused ? 0.81 : 0.94))
            : tone.opacity(intensity)

        configuration.label
            .foregroundStyle(prominent && !destructive ? (scheme == .dark ? Color.black : .white) : tone)
            .padding(.horizontal, inset)
            .padding(.vertical, vertical)
            .background {
                outline.fill(fill)
                    .strokeBorder(tone.opacity(0.13), lineWidth: 0.75)
            }
            .contentShape(Rectangle())
            .opacity(enabled ? 1 : 0.45)
            .focusEffectDisabled()
    }
}

public extension ButtonStyle where Self == CorptieButtonStyle {
    static var corptiePrimary: Self { Self(.primary) }
    static var corptieAction: Self { Self(.action) }
    static var corptieDestructive: Self { Self(.destructive) }
    static var corptieAttribute: Self { Self(.attribute) }
    /// The composer already budgets the label's width and hit area.
    static var corptieEmbedded: Self { Self(.embedded) }
}

/// No per-row tracking, animations or idle background on an unselected row.
/// Keep selection independent of keyboard focus and transient press feedback.
public struct CorptieInlineButtonStyle: ButtonStyle {
    fileprivate enum Kind { case label, row, link }
    private let selected: Bool
    private let kind: Kind

    public init(selected: Bool = false) {
        self.selected = selected
        self.kind = .label
    }

    fileprivate init(_ kind: Kind) {
        self.selected = false
        self.kind = kind
    }

    @ViewBuilder
    private func label(_ configuration: Configuration) -> some View {
        if kind == .row {
            configuration.label
                .foregroundStyle(configuration.role == .destructive ? Color.red : .primary)
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
        } else if kind == .link {
            configuration.label.underline(color: .secondary)
        } else if configuration.role == .destructive {
            configuration.label.foregroundStyle(.red)
        } else {
            configuration.label
        }
    }

    public func makeBody(configuration: Configuration) -> some View {
        label(configuration)
            .modifier(CorptieInlineFeedback(pressed: configuration.isPressed, selected: selected))
    }
}

/// Custom picker rows own their hit areas and pointer state. Share the same
/// focus, press and disabled feedback without overriding their layout.
struct CorptieInlineFeedback: ViewModifier {
    @Environment(\.isEnabled) private var enabled
    @Environment(\.isFocused) private var focused
    let pressed: Bool
    let selected: Bool
    var cornerRadius: CGFloat = 5

    func body(content: Content) -> some View {
        content
            .background {
                if pressed || focused || selected {
                    RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                        .fill(Color.primary.opacity(pressed ? 0.17 : (focused ? 0.12 : 0.07)))
                }
            }
            .opacity(enabled ? 1 : 0.45)
            .focusEffectDisabled()
    }
}

public extension ButtonStyle where Self == CorptieInlineButtonStyle {
    static var corptieInline: Self { Self() }
    static var corptieRow: Self { Self(.row) }
    static var corptieLink: Self { Self(.link) }
}

public extension View {
    /// Style the trigger. The system still owns menu commands, checkmarks,
    /// keyboard navigation, cancellation and accessibility.
    func corptieMenuStyle() -> some View {
        menuStyle(.button).buttonStyle(.corptieAttribute)
    }

    /// An existing icon or full-width label already supplies its own geometry.
    func corptieIconMenuStyle() -> some View {
        menuStyle(.button).buttonStyle(.corptieInline)
    }

    /// Automatic mobile pickers may navigate in forms. Preserve that presentation.
    func corptiePickerStyle() -> some View {
        corptieMenuStyle().tint(.primary)
    }
}
