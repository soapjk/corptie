import SwiftUI

/// Shared geometry for the Project outline and its controls on iPad and macOS.
public enum PlatformProjectOutlineLayout {
    public static let columnWidth: CGFloat = 312
    public static let controlSize: CGFloat = 44
    public static let controlSurfaceDiameter: CGFloat = 36
    public static let symbolSize: CGFloat = 16
    public static let controlSpacing: CGFloat = 8
    public static let horizontalInset: CGFloat = 12
    public static let verticalInset: CGFloat = 6
    public static let toolbarHeight = controlSize + verticalInset * 2
    public static let minimumToolbarWidth = controlSize * 5
        + controlSpacing * 4
        + horizontalInset * 2
}

public enum PlatformProjectOutlineToolbarDensity: Sendable {
    case regular
    case compact
    /// Flat macOS window chrome; its 32-point row centers on the traffic lights.
    case titlebar

    public var controlSize: CGFloat { self == .titlebar ? 28 : self == .compact ? 36 : PlatformProjectOutlineLayout.controlSize }
    public var controlSurfaceDiameter: CGFloat { self == .titlebar ? 28 : self == .compact ? 30 : PlatformProjectOutlineLayout.controlSurfaceDiameter }
    public var symbolSize: CGFloat { self == .regular ? PlatformProjectOutlineLayout.symbolSize : 14 }
    public var controlSpacing: CGFloat { self == .titlebar ? 4 : self == .compact ? 5 : PlatformProjectOutlineLayout.controlSpacing }
    public var horizontalInset: CGFloat { self == .regular ? PlatformProjectOutlineLayout.horizontalInset : 10 }
    public var verticalInset: CGFloat { self == .titlebar ? 2 : self == .compact ? 4 : PlatformProjectOutlineLayout.verticalInset }
}

private struct ProjectOutlineToolbarDensityKey: EnvironmentKey {
    static let defaultValue: PlatformProjectOutlineToolbarDensity = .regular
}

private extension EnvironmentValues {
    var projectOutlineToolbarDensity: PlatformProjectOutlineToolbarDensity {
        get { self[ProjectOutlineToolbarDensityKey.self] }
        set { self[ProjectOutlineToolbarDensityKey.self] = newValue }
    }
}

/// One toolbar row whose controls align with the shared Project outline column.
public struct PlatformProjectOutlineToolbar<Leading: View, Trailing: View>: View {
    private let density: PlatformProjectOutlineToolbarDensity
    private let controlSpacing: CGFloat
    private let topInset: CGFloat?
    private let bottomInset: CGFloat?
    private let leading: Leading
    private let trailing: Trailing

    public init(
        density: PlatformProjectOutlineToolbarDensity = .regular,
        controlSpacing: CGFloat? = nil,
        topInset: CGFloat? = nil,
        bottomInset: CGFloat? = nil,
        @ViewBuilder leading: () -> Leading,
        @ViewBuilder trailing: () -> Trailing
    ) {
        self.density = density
        self.controlSpacing = controlSpacing ?? density.controlSpacing
        self.topInset = topInset
        self.bottomInset = bottomInset
        self.leading = leading()
        self.trailing = trailing()
    }

    public var body: some View {
        HStack(spacing: 0) {
            HStack(spacing: controlSpacing) {
                leading
            }
            Spacer(minLength: controlSpacing)
            trailing
        }
        .padding(.horizontal, density.horizontalInset)
        .padding(.top, topInset ?? density.verticalInset)
        .padding(.bottom, bottomInset ?? density.verticalInset)
        .frame(maxWidth: .infinity)
        .environment(\.projectOutlineToolbarDensity, density)
    }
}

public struct PlatformProjectOutlineToolbarGlyph: View {
    @Environment(\.projectOutlineToolbarDensity) private var density
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    private let symbol: String
    private let color: Color
    private let selected: Bool

    public init(symbol: String, color: Color = .primary, selected: Bool = false) {
        self.symbol = symbol
        self.color = color
        self.selected = selected
    }

    public var body: some View {
        Image(systemName: symbol)
            .font(.system(size: density.symbolSize, weight: .medium))
            .foregroundStyle(color)
            #if os(macOS)
            .scaleEffect(selected ? 1.12 : 1)
            .animation(reduceMotion ? nil : .snappy(duration: 0.30, extraBounce: 0), value: selected)
            #endif
            .frame(
                width: density.controlSurfaceDiameter,
                height: density.controlSurfaceDiameter
            )
    }
}

private struct PlatformProjectOutlineToolbarControlModifier: ViewModifier {
    @Environment(\.projectOutlineToolbarDensity) private var density

    @ViewBuilder
    private func styledControl(_ content: Content) -> some View {
        #if os(macOS)
        if density == .titlebar {
            content.corptieIconMenuStyle()
        } else {
            content
                .menuStyle(.button)
                .buttonStyle(PlatformTabButtonStyle(symbolFeedback: true))
        }
        #else
        content.corptieIconMenuStyle()
        #endif
    }

    func body(content: Content) -> some View {
        styledControl(content)
            .frame(
                width: density.controlSize,
                height: density.controlSize
            )
            .background {
                if density != .titlebar {
                    Color.clear
                        .frame(
                            width: density.controlSurfaceDiameter,
                            height: density.controlSurfaceDiameter
                        )
                        .platformGlassSurface(in: Circle(), variant: .clear)
                        .allowsHitTesting(false)
                }
            }
            .contentShape(Rectangle())
    }
}

public extension View {
    /// Applies native window-chrome sizing to a custom toolbar composition.
    func platformProjectOutlineToolbarDensity(_ density: PlatformProjectOutlineToolbarDensity) -> some View {
        environment(\.projectOutlineToolbarDensity, density)
    }

    func platformProjectOutlineToolbarControl() -> some View {
        modifier(PlatformProjectOutlineToolbarControlModifier())
    }
}

/// The account actions use the same circle and strokes on iPad and Mac.
@MainActor
public enum WorkbenchActionGlyph {
    public static var bell: some View { accountAction(bellPath) }
    public static var plus: some View { accountAction(plusPath) }

    private static func accountAction(_ path: Path) -> some View {
        let diameter = PlatformProjectOutlineLayout.controlSurfaceDiameter
        return path
            .stroke(style: StrokeStyle(lineWidth: 1.1, lineCap: .round, lineJoin: .round))
            .foregroundStyle(.primary)
            .frame(width: 20, height: 20)
            .frame(width: diameter, height: diameter)
            .background {
                Circle().fill(WorkbenchCanvasSurface.defaultColor)
                    .overlay { Circle().strokeBorder(.primary.opacity(0.1), lineWidth: 0.8) }
            }
    }

    private static let plusPath = Path { path in
        path.move(to: CGPoint(x: 10, y: 3.8))
        path.addLine(to: CGPoint(x: 10, y: 16.2))
        path.move(to: CGPoint(x: 3.8, y: 10))
        path.addLine(to: CGPoint(x: 16.2, y: 10))
    }

    private static let bellPath = Path { path in
        path.move(to: CGPoint(x: 15.2, y: 8.5))
        path.addCurve(to: CGPoint(x: 11.3, y: 3.4), control1: CGPoint(x: 15.2, y: 5.8), control2: CGPoint(x: 13.6, y: 3.9))
        path.addQuadCurve(to: CGPoint(x: 8.7, y: 3.4), control: CGPoint(x: 10, y: 0.8))
        path.addCurve(to: CGPoint(x: 4.8, y: 8.5), control1: CGPoint(x: 6.4, y: 3.9), control2: CGPoint(x: 4.8, y: 5.8))
        path.addCurve(to: CGPoint(x: 3.1, y: 13.2), control1: CGPoint(x: 4.8, y: 11), control2: CGPoint(x: 4.1, y: 11.9))
        path.addQuadCurve(to: CGPoint(x: 4, y: 14.6), control: CGPoint(x: 2.4, y: 14.6))
        path.addLine(to: CGPoint(x: 16, y: 14.6))
        path.addQuadCurve(to: CGPoint(x: 16.9, y: 13.2), control: CGPoint(x: 17.6, y: 14.6))
        path.addCurve(to: CGPoint(x: 15.2, y: 8.5), control1: CGPoint(x: 15.9, y: 11.9), control2: CGPoint(x: 15.2, y: 11))
        path.closeSubpath()
        path.move(to: CGPoint(x: 8, y: 16.3))
        path.addCurve(to: CGPoint(x: 12, y: 16.3), control1: CGPoint(x: 8.7, y: 18.2), control2: CGPoint(x: 11.3, y: 18.2))
    }
}

public struct WorkbenchActionRow<Notifications: View, Options: View, Creation: View>: View {
    private let openSearch: (() -> Void)?
    private let searching: Bool
    private let notifications: Notifications
    private let options: Options
    private let creation: Creation

    public init(openSearch: (() -> Void)?, searching: Bool,
                @ViewBuilder notifications: () -> Notifications,
                @ViewBuilder options: () -> Options, @ViewBuilder creation: () -> Creation) {
        self.openSearch = openSearch
        self.searching = searching
        self.notifications = notifications()
        self.options = options()
        self.creation = creation()
    }

    public var body: some View {
        let edge = PlatformProjectOutlineLayout.controlSize
        HStack(spacing: 0) {
            if let openSearch {
                Button(action: openSearch) {
                    Image(systemName: "magnifyingglass").font(.system(size: 15, weight: .medium))
                        .foregroundStyle(searching ? Color.primary : Color.secondary)
                        .frame(width: 32, height: 32)
                        .background(Color.primary.opacity(searching ? 0.08 : 0), in: Circle())
                        .frame(width: edge, height: edge).contentShape(Rectangle())
                }
                .buttonStyle(.corptieInline)
                .accessibilityLabel(Text("搜索项目和会话", bundle: .module))
                .accessibilityIdentifier("project-outline-search")
            }
            options.frame(width: edge, height: edge)
            notifications.frame(width: edge, height: edge)
            creation.frame(width: edge, height: edge)
        }
    }
}

/// Section disclosure, closing the open groups and creating a BOT are independent actions.
public struct WorkbenchBotActions: View {
    private let edge: CGFloat
    private let canCollapse: Bool
    private let collapse: () -> Void
    private let create: () -> Void

    public init(edge: CGFloat, canCollapse: Bool, collapse: @escaping () -> Void, create: @escaping () -> Void) {
        self.edge = edge
        self.canCollapse = canCollapse
        self.collapse = collapse
        self.create = create
    }

    public var body: some View {
        HStack(spacing: 0) {
            Button(action: collapse) {
                Image(systemName: "chevron.up.2")
                    .font(.system(size: edge < 44 ? 12 : 15, weight: .semibold))
                    .frame(width: edge, height: edge).contentShape(Rectangle())
            }
            .buttonStyle(.corptieInline)
            .accessibilityLabel(Text("全部收起", bundle: .module))
            .help(Text("全部收起", bundle: .module))
            .accessibilityIdentifier("outline-collapse-bots")
            .disabled(!canCollapse)

            Button(action: create) {
                Image(systemName: "person.badge.plus")
                    .font(.system(size: edge < 44 ? 15 : 18, weight: .medium))
                    .frame(width: edge, height: edge).contentShape(Rectangle())
            }
            .buttonStyle(.corptieInline)
            .accessibilityLabel(Text("新建 BOT", bundle: .module))
            .help(Text("新建 BOT", bundle: .module))
            .accessibilityIdentifier("outline-create-bot")
        }
    }
}
