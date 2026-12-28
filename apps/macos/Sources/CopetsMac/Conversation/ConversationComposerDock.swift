import CorptieConversation
import SwiftUI

/// Quick actions now live in their own floating host. This dock owns only the
/// editor and its optional chrome, so it reserves no empty row above them.
struct ConversationComposerDock<Accessory: View, Composer: View>: View {
    let accessory: Accessory
    let composer: Composer

    init(@ViewBuilder accessory: () -> Accessory, @ViewBuilder composer: () -> Composer) {
        self.accessory = accessory()
        self.composer = composer()
    }

    var body: some View {
        VStack(spacing: 0) {
            accessory
            composer
        }
    }

    // Keep the gap inside the clipped transcript viewport. The transition
    // anchor measures just the card, never the gap or the notice above it.
    func inReadingLane(bottomInset: CGFloat) -> some View {
        modifier(WorkbenchReadingLane())
            .padding(.bottom, bottomInset)
            .background(WorkbenchCanvasSurface.defaultColor)
    }
}
