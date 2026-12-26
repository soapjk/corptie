import CorptieConversation
import SwiftUI

/// Fixed artwork in a 20 pt canvas. Stroke widths are independent of SF Symbol weights.
@MainActor
enum ConsoleToolbarGlyph {
    static var search: some View {
        let edge = PlatformProjectOutlineToolbarDensity.titlebar.controlSurfaceDiameter
        return searchPath.stroke(style: StrokeStyle(lineWidth: 1, lineCap: .round, lineJoin: .round))
            .frame(width: 20, height: 20)
            .foregroundStyle(Color(nsColor: WorkbenchStyle.sidebarControlTint))
            .frame(width: edge, height: edge)
            .contentShape(Rectangle())
    }

    private static let searchPath = Path { path in
        path.addEllipse(in: CGRect(x: 4.18, y: 4.18, width: 9.36, height: 9.36))
        path.move(to: CGPoint(x: 12.33, y: 12.33))
        path.addLine(to: CGPoint(x: 15.75, y: 15.75))
    }

    static var bell: some View { accountAction(bellPath) }
    static var plus: some View { accountAction(plusPath) }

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
            .frame(width: 40, height: PlatformProjectOutlineLayout.controlSize)
            .contentShape(Rectangle())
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
