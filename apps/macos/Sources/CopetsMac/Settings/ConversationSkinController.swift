import SwiftUI
import CorptieConversation

/// Applied at independent hosting roots, not on each message or streaming update.
struct ConversationSkinHost: ViewModifier {
    func body(content: Content) -> some View {
        content.environment(\.conversationSkin, ConversationSkin.defaultSessionSkin)
    }
}
