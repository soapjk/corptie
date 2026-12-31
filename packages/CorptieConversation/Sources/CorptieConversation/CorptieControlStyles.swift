import SwiftUI

private func pressAnimation(pressed: Bool, reduceMotion: Bool) -> Animation? {
    guard !reduceMotion else { return nil }
    #if os(macOS)
    return pressed ? .timingCurve(0.18, 0.68, 0.32, 1, duration: 0.10)
                   : .timingCurve(0.2, 0.62, 0.31, 1, duration: 0.22)
    #else
    return .easeOut(duration: 0.1)
    #endif
}

/// Keep pointer state on the individual control. List rows use their existing
/// selection and hover owners instead of installing an observer per row.
struct ControlHover<Content: View>: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var hovering = false
    let content: (Bool) -> Content

    var body: some View {
        content(hovering)
            .onHover { inside in
                withAnimation(reduceMotion ? nil : .easeOut(duration: 0.12)) {
                    hovering = inside
                }
            }
    }
}

#if os(macOS)
/// Opaque even when floating over text, and distinct from the conversation canvas.
struct ConversationControlFill: ShapeStyle {
    func resolve(in environment: EnvironmentValues) -> Color {
        let dark = environment.colorScheme == .dark
        let highContrast = environment.colorSchemeContrast == .increased
        return Color(white: dark ? (highContrast ? 0.28 : 0.19) : (highContrast ? 0.87 : 0.94))
    }
}
#endif

/// Style only the control that owns the action. A container-wide override would
/// change the behavior of buttons in lists, toolbars and native menu content.
public struct CorptieButtonStyle: ButtonStyle {
    fileprivate enum Kind { case primary, action, attribute, embedded, destructive }
    fileprivate let kind: Kind
    private let minimumHitSize: CGFloat?

    @Environment(\.controlSize) private var size
    @Environment(\.colorScheme) private var scheme
    @Environment(\.colorSchemeContrast) private var contrast
    @Environment(\.isEnabled) private var enabled
    @Environment(\.isFocused) private var focused
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    fileprivate init(_ kind: Kind, minimumHitSize: CGFloat? = nil) {
        self.kind = kind
        self.minimumHitSize = minimumHitSize
    }

    public func makeBody(configuration: Configuration) -> some View {
        ControlHover { hovered in
            surface(configuration, hovered: enabled && hovered)
        }
    }

    private func surface(_ configuration: Configuration, hovered: Bool) -> some View {
        let prominent = kind == .primary
        let destructive = configuration.role == .destructive || kind == .destructive
        let compact = size == .small || size == .mini
        let inset: CGFloat = kind == .embedded ? 0 : (compact ? 5 : (kind == .attribute ? 6 : 8))
        let vertical: CGFloat = kind == .embedded ? 0 : (compact ? 2 : 3)
        let dark = scheme == .dark
        let pressed = enabled && configuration.isPressed
        let strong = contrast == .increased
        let ink: Color
        let fill: Color
        if destructive {
            ink = dark ? Color(red: 1, green: 0.69, blue: 0.68) : Color(red: 0.64, green: 0.11, blue: 0.12)
            let tint = pressed ? 0.74 : (focused ? 0.82 : (hovered ? 0.87 : 0.92))
            fill = dark ? Color(red: 1.2 - tint, green: 0.13, blue: 0.15)
                        : Color(red: 1, green: tint, blue: tint)
        } else if prominent {
            ink = dark ? .black : .white
            let rest = strong ? 0.17 : 0.31
            let level = pressed ? 0.39 : (focused ? 0.10 : (hovered ? rest - 0.06 : rest))
            fill = Color(white: dark ? 1 - level : level)
        } else {
            ink = .primary
            let rest = dark ? (strong ? 0.28 : 0.21) : (strong ? 0.88 : 0.94)
            let active = dark ? (pressed ? 0.39 : 0.34) : (pressed ? 0.76 : 0.82)
            let level = hovered ? rest + (dark ? 0.05 : -0.04) : rest
            fill = Color(white: pressed || focused ? active : level)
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
                    #if os(macOS)
                    .animation(pressAnimation(pressed: pressed, reduceMotion: reduceMotion), value: pressed)
                    #endif
            }
            #if os(iOS)
            .animation(pressAnimation(pressed: pressed, reduceMotion: reduceMotion)) { content in
                content.scaleEffect(prominent && pressed && !reduceMotion ? 0.98 : 1)
            }
            #endif
            .frame(minWidth: minimumHitSize, minHeight: minimumHitSize)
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
    internal static func corptieAttribute(minimumHitSize: CGFloat?) -> Self {
        Self(.attribute, minimumHitSize: minimumHitSize)
    }
    /// For labels with existing hit areas, such as square save and folder buttons.
    static var corptieEmbedded: Self { Self(.embedded) }
}

/// Inline tools can reveal a surface. Links, self-drawn shapes and cards
/// must never acquire a second background from their button style.
public struct CorptieInlineButtonStyle: ButtonStyle {
    enum Kind { case label, link, shaped, circle, row, actionRow, formRow, container }
    private let selected: Bool
    private let kind: Kind

    public init(selected: Bool = false) {
        self.init(.label, selected: selected)
    }

    fileprivate init(_ kind: Kind, selected: Bool = false) {
        self.kind = kind
        self.selected = selected
    }

    @ViewBuilder private func label(_ configuration: Configuration) -> some View {
        switch kind {
        case .row:
            configuration.label
                .foregroundStyle(configuration.role == .destructive ? Color.red : .primary)
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
        case .actionRow, .formRow:
            configuration.label
                .foregroundStyle(configuration.role == .destructive ? Color.red : .primary)
                .multilineTextAlignment(.leading)
                #if os(iOS)
                .padding(.horizontal, kind == .formRow ? 20 : 0)
                .padding(.vertical, kind == .formRow ? 12 : 0)
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                #else
                .frame(maxWidth: .infinity, minHeight: 24, alignment: .leading)
                #endif
                .contentShape(Rectangle())
        default:
            if configuration.role == .destructive {
                configuration.label.foregroundStyle(.red)
            } else {
                configuration.label
            }
        }
    }

    public func makeBody(configuration: Configuration) -> some View {
        label(configuration)
            .modifier(CorptieInlineFeedback(pressed: configuration.isPressed, selected: selected, kind: kind))
    }
}

/// Custom picker rows own their hit areas and pointer state. Share the same
/// focus, press and disabled feedback without overriding their layout.
struct CorptieInlineFeedback: ViewModifier {
    @Environment(\.isEnabled) private var enabled
    @Environment(\.isFocused) private var focused
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    #if os(macOS)
    @Environment(\.modelSelectionMotion) private var picker
    #endif
    let pressed: Bool
    let selected: Bool
    var kind: CorptieInlineButtonStyle.Kind = .row
    var cornerRadius: CGFloat = 5

    func body(content: Content) -> some View {
        feedback(content, pressed: enabled && pressed)
            .opacity(enabled ? 1 : 0.45)
            .focusEffectDisabled()
    }

    @ViewBuilder
    private func feedback(_ content: Content, pressed: Bool) -> some View {
        let emphasis = pressed ? 0.17 : (focused ? 0.12 : (selected ? 0.07 : 0))
        switch kind {
        case .label:
            ControlHover { hovered in
                content.background {
                    #if os(macOS)
                    // Limit the transaction to the tint. A press may change the
                    // label, disable the control or open a different view immediately.
                    if enabled || selected || focused {
                        let tint = emphasis > 0 ? emphasis : (hovered && enabled ? 0.06 : 0)
                        RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                            .fill(Color.primary.opacity(tint))
                            .animation(enabled ? pressAnimation(pressed: pressed, reduceMotion: reduceMotion) : nil,
                                       value: pressed)
                    }
                    #else
                    if emphasis > 0 || (hovered && enabled) {
                        RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                            .fill(Color.primary.opacity(emphasis > 0 ? emphasis : 0.06))
                            .transition(.opacity)
                    }
                    #endif
                }
            }
        case .link:
            ControlHover { hovered in
                content
                    .underline(color: focused ? .primary : .secondary)
                    .opacity(pressed ? 0.55 : (focused || (hovered && enabled) ? 1 : 0.78))
                    #if os(macOS)
                    .animation(pressAnimation(pressed: pressed, reduceMotion: reduceMotion), value: pressed)
                    #endif
            }
        case .shaped:
            // The label owns the entire silhouette, including any material.
            ControlHover { hovered in
                #if os(macOS)
                content.animation(pressAnimation(pressed: pressed, reduceMotion: reduceMotion)) {
                    $0.opacity(pressed ? 0.70 : (focused ? 0.78 : (hovered && enabled ? 0.88 : 1)))
                }
                #else
                content
                    .opacity(pressed ? 0.70 : (focused ? 0.78 : (hovered && enabled ? 0.88 : 1)))
                    .animation(pressAnimation(pressed: pressed, reduceMotion: reduceMotion)) { content in
                        content.scaleEffect(pressed && !reduceMotion ? 0.96 : 1)
                    }
                #endif
            }
        case .circle:
            // Interactive glass owns hover and motion. Tint only its circular interior.
            content
                .background {
                    Circle().fill(Color.primary.opacity(emphasis))
                    #if os(macOS)
                    .animation(pressAnimation(pressed: pressed, reduceMotion: reduceMotion), value: pressed)
                    #endif
                }
        case .row, .actionRow, .formRow:
            content.background {
                let fill = RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                    .fill(Color.primary.opacity(emphasis))
                #if os(macOS)
                if let picker, !reduceMotion, kind == .row {
                    // Only the tint is shared across mounted choices in this column.
                    // Text, focus and lazy row layout keep their normal transactions.
                    ZStack {
                        if selected {
                            fill.matchedGeometryEffect(id: picker.listID, in: picker.namespace)
                                .transition(.opacity)
                        } else if emphasis > 0 { fill }
                    }
                    .animation(.timingCurve(0.32, 0, 0.21, 1, duration: picker.duration), value: selected)
                } else {
                    fill.animation(pressAnimation(pressed: pressed, reduceMotion: reduceMotion), value: pressed)
                }
                #else
                if emphasis > 0 { fill }
                #endif
            }
        case .container:
            // Keep the card's selection, hover shape, and intrinsic layout intact.
            #if os(macOS)
            content.animation(pressAnimation(pressed: pressed, reduceMotion: reduceMotion)) {
                $0.opacity(pressed ? 0.72 : (focused ? 0.80 : 1))
            }
            #else
            content.opacity(pressed ? 0.72 : (focused ? 0.80 : 1))
            #endif
        }
    }
}

public extension ButtonStyle where Self == CorptieInlineButtonStyle {
    static var corptieInline: Self { Self() }
    static var corptieLink: Self { Self(.link) }
    static var corptieShaped: Self { Self(.shaped) }
    static var corptieCircle: Self { Self(.circle) }
    static var corptieRow: Self { Self(.row) }
    /// Standalone actions in a card or stack. Compact selection rows keep their own height.
    static var corptieActionRow: Self { Self(.actionRow) }
    static func corptieRow(selected: Bool) -> Self { Self(.row, selected: selected) }
    static var corptieContainer: Self { Self(.container) }
}

public struct PhoneSearchField: View {
    let prompt: String
    @Binding var query: String
    let identifier: String

    public init(prompt: String, query: Binding<String>, identifier: String) {
        self.prompt = prompt
        _query = query
        self.identifier = identifier
    }

    public var body: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass").foregroundStyle(.secondary).accessibilityHidden(true)
            TextField(prompt, text: $query, prompt: Text(prompt).foregroundStyle(.secondary))
                .submitLabel(.search)
                .frame(minHeight: 44)
                .accessibilityIdentifier(identifier)
            if !query.isEmpty {
                Button { query = "" } label: {
                    Image(systemName: "xmark.circle.fill").foregroundStyle(.secondary)
                        .frame(width: 44, height: 44).contentShape(Rectangle())
                }
                .buttonStyle(.corptieInline)
                .accessibilityLabel(Text("清除搜索", bundle: .module))
            }
        }
        .padding(.leading, 12)
        .padding(.trailing, query.isEmpty ? 12 : 0)
        .frame(minHeight: 44)
    }
}

public struct ClearAllButton: View {
    private let action: @MainActor () -> Void

    public init(action: @escaping @MainActor () -> Void) {
        self.action = action
    }

    public var body: some View {
        let title = Text("全部清除", bundle: .module)
        #if os(iOS)
        let diameter: CGFloat = 44
        let iconSize: CGFloat = 22
        #else
        let diameter: CGFloat = 28
        let iconSize: CGFloat = 17
        #endif
        Button(action: action) {
            BroomMark()
                .stroke(style: StrokeStyle(lineWidth: iconSize / 11, lineCap: .round, lineJoin: .round))
                .foregroundStyle(.primary)
                .frame(width: iconSize, height: iconSize)
                .frame(width: diameter, height: diameter)
                .contentShape(Circle())
        }
        .buttonStyle(.corptieCircle)
        .background(.primary.opacity(0.08), in: Circle())
        .help(title)
        .accessibilityLabel(title)
    }
}

private struct BroomMark: Shape {
    func path(in rect: CGRect) -> Path {
        var path = Path()
        path.move(to: CGPoint(x: 21.5, y: 2))
        path.addLine(to: CGPoint(x: 13.75, y: 9.75))
        path.move(to: CGPoint(x: 9, y: 10))
        path.addLine(to: CGPoint(x: 10.5, y: 8.5))
        path.addQuadCurve(to: CGPoint(x: 12.5, y: 8.5), control: CGPoint(x: 11.5, y: 7.5))
        path.addLine(to: CGPoint(x: 16, y: 12))
        path.addQuadCurve(to: CGPoint(x: 16, y: 14), control: CGPoint(x: 17, y: 13))
        path.addLine(to: CGPoint(x: 14.5, y: 15.5))
        path.closeSubpath()

        // Flare the bristles towards the trailing edge of the sweep.
        path.move(to: CGPoint(x: 9, y: 10))
        path.addQuadCurve(to: CGPoint(x: 2, y: 16.5), control: CGPoint(x: 7, y: 15))
        path.addQuadCurve(to: CGPoint(x: 12, y: 21.5), control: CGPoint(x: 5.5, y: 21.5))
        path.addQuadCurve(to: CGPoint(x: 14.5, y: 15.5), control: CGPoint(x: 14, y: 19))
        path.move(to: CGPoint(x: 5.5, y: 19.8))
        path.addLine(to: CGPoint(x: 8, y: 17.3))
        path.move(to: CGPoint(x: 8.8, y: 21.1))
        path.addLine(to: CGPoint(x: 10.5, y: 18.7))
        return path.applying(CGAffineTransform(a: rect.width / 24, b: 0, c: 0, d: rect.height / 24,
                                               tx: rect.minX, ty: rect.minY))
    }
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
    /// A single button or menu owns the row, including the mobile form's side insets.
    func corptieFormRow() -> some View {
        #if os(iOS)
        buttonStyle(CorptieInlineButtonStyle(.formRow)).listRowInsets(EdgeInsets())
        #else
        buttonStyle(.corptieActionRow)
        #endif
    }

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
