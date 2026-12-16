import AppKit
import XCTest
import CorptieConversation
@testable import CorptieMac

@MainActor
final class NativeContentCardSurfaceTests: XCTestCase {
    func testUserCardFollowsEachSkinContractWithoutDimmingContent() throws {
        let card = NativeContentCardSurface(frame: NSRect(x: 0, y: 0, width: 120, height: 44))
        card.configure(tint: MessageTextCardPalette.userNativeBackground)
        for skin in ConversationSkin.allCases {
            card.updateSkin(skin, role: .user)
            for name in [NSAppearance.Name.aqua, .darkAqua] {
                card.appearance = try XCTUnwrap(NSAppearance(named: name))
                for contrast in [false, true] {
                    card.updateSkin(skin, role: .user)
                    card.refreshAppearance(reduceTransparency: false, increasedContrast: contrast)
                    XCTAssertEqual(card.layer?.backgroundColor?.alpha, contrast ? 0.17 : 0.06)
                    XCTAssertEqual(card.alphaValue, 1)
                    let background = card.layer?.backgroundColor
                    let border = card.layer?.borderColor
                    let frame = card.frame
                    let otherSkin: ConversationSkin = .codexFlat
                    card.updateSkin(otherSkin, role: .user)
                    card.refreshAppearance(reduceTransparency: false, increasedContrast: contrast)
                    XCTAssertEqual(card.layer?.backgroundColor?.alpha, contrast ? 0.17 : 0.06)
                    card.updateSkin(skin, role: .user)
                    card.refreshAppearance(reduceTransparency: false, increasedContrast: contrast)
                    XCTAssertEqual(card.layer?.backgroundColor, background)
                    XCTAssertEqual(card.layer?.borderColor, border)
                    XCTAssertEqual(card.frame, frame)
                    XCTAssertEqual(card.layer?.borderWidth, 0)
                }
            }
        }
    }

    func testTranslucentColorWithoutBlurOrSubviewGrowth() throws {
        let card = NativeContentCardSurface(frame: NSRect(x: 0, y: 0, width: 320, height: 80))
        for _ in 0..<100 {
            card.configure(tint: .systemBlue)
            card.layoutSubtreeIfNeeded()
        }
        XCTAssertTrue(card.subviews.isEmpty)
        XCTAssertEqual(card.layer?.shadowOpacity, 0)
    }

    func testOnlyCustomTintsCreateOneBackgroundBelowExistingContent() throws {
        let card = NativeContentCardSurface(frame: NSRect(x: 0, y: 0, width: 320, height: 80))
        let text = NSTextField(labelWithString: "Message")
        card.addSubview(text)
        card.updateSkin(.codexFlat, role: .assistant)
        card.configure(tint: .systemOrange, opacity: 0.065)
        XCTAssertEqual(card.subviews.count, 1)
        card.updateSkin(.codexFlat, role: .interaction)
        let background = try XCTUnwrap(card.subviews.first)
        XCTAssertFalse(background is NSVisualEffectView)
        XCTAssertTrue(card.subviews.last === text)
        XCTAssertEqual(background.frame, card.bounds)
        XCTAssertEqual(try XCTUnwrap(background.layer?.backgroundColor).alpha, 0.065, accuracy: 0.001)
        for _ in 0..<20 {
            card.updateSkin(.codexFlat, role: .assistant)
            XCTAssertTrue(background.isHidden)
            card.updateSkin(.codexFlat, role: .interaction)
            XCTAssertFalse(background.isHidden)
            card.configure(tint: .systemBlue)
            XCTAssertTrue(background.isHidden)
            card.configure(tint: .systemOrange, opacity: 0.065)
        }
        XCTAssertEqual(card.subviews.count, 2)
        XCTAssertTrue(card.subviews.first === background)
        XCTAssertFalse(background.isHidden)
        XCTAssertEqual(card.layer?.shadowOpacity, 0)
    }

    func testReducedTransparencyAndIncreasedContrast() throws {
        let card = NativeContentCardSurface(frame: .zero)
        card.configure(tint: .systemBlue)
        card.refreshAppearance(reduceTransparency: true, increasedContrast: true)
        XCTAssertEqual(card.layer?.backgroundColor?.alpha, 1)
        XCTAssertEqual(card.layer?.borderWidth, 0)
        card.refreshAppearance(reduceTransparency: false, increasedContrast: false)
        XCTAssertLessThan(try XCTUnwrap(card.layer?.backgroundColor).alpha, 1)
        XCTAssertEqual(card.layer?.borderWidth, 0)
    }

    func testBackgroundAlphaTracksAppearanceWithoutDimmingContent() throws {
        let card = NativeContentCardSurface(frame: .zero)
        card.configure(tint: .systemBlue)
        for (appearance, expected) in [(NSAppearance.Name.aqua, 0.75), (.darkAqua, 0.80)] {
            card.appearance = try XCTUnwrap(NSAppearance(named: appearance))
            card.refreshAppearance(reduceTransparency: false, increasedContrast: false)
            XCTAssertEqual(try XCTUnwrap(card.layer?.backgroundColor).alpha, expected, accuracy: 0.001)
            XCTAssertEqual(card.alphaValue, 1)
        }
        card.configure(tint: .systemBlue, isMessage: false)
        card.refreshAppearance(reduceTransparency: false, increasedContrast: false)
        XCTAssertEqual(try XCTUnwrap(card.layer?.backgroundColor).alpha, 0.28, accuracy: 0.001)
    }
    func testRoleChangesRestoreStructuredPaintAndViewGeometry() throws {
        let card = NativeContentCardSurface(frame: NSRect(x: 0, y: 0, width: 320, height: 80))
        card.appearance = try XCTUnwrap(NSAppearance(named: .aqua))
        card.configure(tint: .systemBlue)
        card.refreshAppearance(reduceTransparency: false, increasedContrast: false)
        let original = try XCTUnwrap(card.layer?.backgroundColor)
        let frame = card.frame
        for _ in 0..<20 {
            card.updateSkin(.codexFlat, role: .assistant)
            XCTAssertEqual(card.layer?.backgroundColor?.alpha, 0)
            XCTAssertEqual(card.layer?.borderWidth, 0)
            card.updateSkin(.codexFlat, role: .structured)
            card.refreshAppearance(reduceTransparency: false, increasedContrast: false)
            XCTAssertEqual(card.layer?.backgroundColor, original)
        }
        XCTAssertEqual(card.frame, frame)
        XCTAssertTrue(card.subviews.isEmpty)
        card.updateSkin(.codexFlat, role: .user)
        card.refreshAppearance(reduceTransparency: true, increasedContrast: true)
        XCTAssertGreaterThan(try XCTUnwrap(card.layer?.backgroundColor).alpha, 0)
        XCTAssertEqual(card.layer?.borderWidth, 0)
    }

}
