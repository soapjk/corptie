import SwiftUI
import Testing
@testable import CorptieConversation

@Suite("Conversation skin compatibility")
struct ConversationSkinTests {
    @Test func detailCardsRetainExistingSurfacesInEverySkin() {
        for skin in ConversationSkin.allCases {
            #expect(skin.surface(for: .inspector) == .legacy)
        }
    }

    @Test func environmentUsesCurrentSessionSkin() {
        #expect(EnvironmentValues().conversationSkin == .defaultSessionSkin)
    }
    @Test func flatDistinguishesReadingFromInteractiveAndStructuredContent() {
        let skin = ConversationSkin.codexFlat
        #expect(skin.surface(for: .assistant) == .plain)
        #expect(skin.surface(for: .process) == .legacy)
        #expect(skin.surface(for: .plan) == .legacy)
        #expect(skin.surface(for: .user) == .bubble)
        #expect(skin.surface(for: .structured) == .legacy)
        #expect(skin.surface(for: .interaction) == .legacy)

    }
}
