import CorptieConversation
import SwiftUI

/// Outline artwork uses a 20 pt canvas inside the existing titlebar hit target.
enum ConsoleToolbarGlyph: View {
    case search, sort, view(ConsoleNavigationMode), archive(active: Bool)

    var body: some View {
        let edge = PlatformProjectOutlineToolbarDensity.titlebar.controlSurfaceDiameter
        artwork
            .font(.system(size: 12, weight: .medium))
            .foregroundStyle(Color(nsColor: WorkbenchStyle.sidebarControlTint))
            .frame(width: edge, height: edge)
            .contentShape(Rectangle())
    }

    @ViewBuilder private var artwork: some View {
        switch self {
        case .search: outline(Self.searchPath)
        case .sort: outline(Self.sortPath)
        case .view(.projectOutline): outline(Self.groupedViewPath)
        case .view(.sessionList): Image(systemName: "list.bullet")
        case .view(.taskCards): Image(systemName: "square.grid.2x2")
        case .archive(active: false): outline(Self.archivePath)
        case .archive(active: true):
            PlatformProjectOutlineToolbarGlyph(symbol: "archivebox.fill", color: .accentColor)
        }
    }

    private func outline(_ path: Path) -> some View {
        path.stroke(style: StrokeStyle(lineWidth: 1.24, lineCap: .round, lineJoin: .round))
            .frame(width: 20, height: 20)
    }

    private static let searchPath = Path { path in
        path.addEllipse(in: CGRect(x: 4.18, y: 4.18, width: 9.36, height: 9.36))
        path.move(to: CGPoint(x: 12.33, y: 12.33))
        path.addLine(to: CGPoint(x: 15.75, y: 15.75))
    }

    private static let sortPath = Path { path in
        for (y, endX): (CGFloat, CGFloat) in [(5.52, 10.71), (9.85, 8.86), (14.17, 6.97)] {
            path.move(to: CGPoint(x: 3.65, y: y))
            path.addLine(to: CGPoint(x: endX, y: y))
        }
        path.move(to: CGPoint(x: 13.87, y: 5.15))
        path.addLine(to: CGPoint(x: 13.87, y: 14.91))
        path.move(to: CGPoint(x: 11.4, y: 12.44))
        path.addLine(to: CGPoint(x: 13.87, y: 14.91))
        path.addLine(to: CGPoint(x: 16.35, y: 12.44))
    }

    private static let groupedViewPath = Path { path in
        path.addRoundedRect(in: CGRect(x: 3.85, y: 4.65, width: 4.55, height: 10.7),
                            cornerSize: CGSize(width: 1.27, height: 1.27))
        for y: CGFloat in [4.65, 11.57] {
            path.addRoundedRect(in: CGRect(x: 11.45, y: y, width: 4.7, height: 3.78),
                                cornerSize: CGSize(width: 1.07, height: 1.07))
        }
    }

    private static let archivePath = Path { path in
        path.addRoundedRect(in: CGRect(x: 3.65, y: 4.72, width: 12.7, height: 2.77),
                            cornerSize: CGSize(width: 0.92, height: 0.92))
        path.move(to: CGPoint(x: 4.79, y: 7.65))
        path.addLine(to: CGPoint(x: 4.79, y: 13.48))
        path.addQuadCurve(to: CGPoint(x: 6.68, y: 15.39), control: CGPoint(x: 4.79, y: 15.39))
        path.addLine(to: CGPoint(x: 13.32, y: 15.39))
        path.addQuadCurve(to: CGPoint(x: 15.21, y: 13.48), control: CGPoint(x: 15.21, y: 15.39))
        path.addLine(to: CGPoint(x: 15.21, y: 7.65))
        path.move(to: CGPoint(x: 8.54, y: 10.46))
        path.addLine(to: CGPoint(x: 11.46, y: 10.46))
    }
}
