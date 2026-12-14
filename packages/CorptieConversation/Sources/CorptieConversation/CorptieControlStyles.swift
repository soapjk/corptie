import SwiftUI

/// Style only the control that owns the action. A container-wide override would
/// change the behavior of buttons in lists, toolbars and native menu content.
public struct CorptieButtonStyle: ButtonStyle {
    fileprivate enum Kind { case primary, action, attribute, embedded, destructive }
    fileprivate let kind: Kind

    @Environment(\.controlSize) private var size
    @Environment(\.colorScheme) private var scheme
    @Environment(\.colorSchemeContrast) private var contrast
    @Environment(\.isEnabled) private var enabled
    @Environment(\.isFocused) private var focused

    fileprivate init(_ kind: Kind) { self.kind = kind }

    public func makeBody(configuration: Configuration) -> some View {
        let prominent = kind == .primary
        let destructive = configuration.role == .destructive || kind == .destructive
        let compact = size == .small || size == .mini
        let inset: CGFloat = kind == .embedded ? 0 : (compact ? 5 : (kind == .attribute ? 6 : 8))
        let vertical: CGFloat = kind == .embedded ? 0 : (compact ? 2 : 3)
        let dark = scheme == .dark
        let pressed = configuration.isPressed
        let strong = contrast == .increased
        let ink: Color
        let fill: Color
        if destructive {
            ink = dark ? Color(red: 1, green: 0.69, blue: 0.68) : Color(red: 0.64, green: 0.11, blue: 0.12)
            let tint = pressed ? 0.74 : (focused ? 0.82 : 0.92)
            fill = dark ? Color(red: 1.2 - tint, green: 0.13, blue: 0.15)
                        : Color(red: 1, green: tint, blue: tint)
        } else if prominent {
            ink = dark ? .black : .white
            let level = pressed ? 0.30 : (focused ? 0.22 : 0.10)
            fill = Color(white: dark ? 1 - level : level)
        } else {
            ink = .primary
            let rest = dark ? (strong ? 0.28 : 0.21) : (strong ? 0.88 : 0.94)
            let active = dark ? (pressed ? 0.37 : 0.32) : (pressed ? 0.76 : 0.83)
            fill = Color(white: pressed || focused ? active : rest)
        }

        return configuration.label
            .foregroundStyle(ink)
            .padding(.horizontal, inset)
            .padding(.vertical, vertical)
            .background {
                RoundedRectangle(cornerRadius: compact ? 6 : 7, style: .continuous)
                    .fill(fill)
                    .shadow(color: .black.opacity(enabled && !pressed ? (dark ? 0.24 : 0.10) : 0),
                            radius: 1.5, y: 1)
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
    /// For labels with existing hit areas, such as square save and folder buttons.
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

/// The shadow belongs to the shape alone. Text and nested controls stay crisp.
private struct FormSurface: View {
    @Environment(\.colorScheme) private var scheme
    @Environment(\.colorSchemeContrast) private var contrast
    let radius: CGFloat
    let isField: Bool

    var body: some View {
        let dark = scheme == .dark
        let strong = contrast == .increased
        let panel = dark ? (strong ? 0.26 : 0.17) : (strong ? 0.87 : 0.97)
        let field = dark ? (strong ? 0.31 : 0.22) : (strong ? 0.81 : 0.93)
        RoundedRectangle(cornerRadius: radius, style: .continuous)
            .fill(Color(white: isField ? field : panel))
            .shadow(color: .black.opacity(dark ? 0.20 : 0.08), radius: isField ? 1 : 3, y: 1)
    }
}

public struct CorptieGroupBoxStyle: GroupBoxStyle {
    public init() {}

    public func makeBody(configuration: Configuration) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            configuration.label.font(.headline)
            configuration.content
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(8)
        .corptieFormPanel()
    }
}

public extension View {
    func corptieFormPanel(cornerRadius: CGFloat = 10) -> some View {
        background(FormSurface(radius: cornerRadius, isField: false))
    }

    func corptieFieldBackground(cornerRadius: CGFloat = 6) -> some View {
        background(FormSurface(radius: cornerRadius, isField: true))
    }

    func corptieTextField() -> some View {
        textFieldStyle(.plain)
            .padding(.horizontal, 6)
            .padding(.vertical, 3)
            .corptieFieldBackground()
    }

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
