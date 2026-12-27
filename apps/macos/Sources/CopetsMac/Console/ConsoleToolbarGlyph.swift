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

    static var bell: some View { accountAction(WorkbenchActionGlyph.bell) }
    static var plus: some View { accountAction(WorkbenchActionGlyph.plus) }

    private static func accountAction(_ artwork: some View) -> some View {
        artwork
            .frame(width: 40, height: PlatformProjectOutlineLayout.controlSize)
            .contentShape(Rectangle())
    }
}
