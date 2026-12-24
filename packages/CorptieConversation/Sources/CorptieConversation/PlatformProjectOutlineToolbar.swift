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
