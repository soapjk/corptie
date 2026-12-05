import XCTest
import CorptieConversation

final class ConversationSkinControllerTests: XCTestCase {
    func testOnlyCurrentSessionAppearanceIsAvailable() {
        XCTAssertEqual(ConversationSkin.allCases, [.codexFlat])
        XCTAssertNil(ConversationSkin(rawValue: "classic"))
    }
}
