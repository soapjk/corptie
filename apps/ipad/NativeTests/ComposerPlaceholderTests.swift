import XCTest
import UIKit
import SwiftUI
import CorptieConversation
@testable import CorptieMobile

@MainActor final class ComposerPlaceholderTests: XCTestCase {
    func testCompactToolbarKeepsPermissionAndSendControlsWhenNarrow() {
        let toolbar = SessionComposerToolbar(compact: true) {
            ComposerPermissionMenu(selection: .init(sandbox: "read-only", approval: "on-request"),
                                   disabled: false, compact: true) { _ in }
            Color.clear.frame(width: 64, height: 44)
        } usage: {
            Color.clear.frame(width: 116, height: 44)
        } voice: {
            Color.clear.frame(width: 44, height: 44)
        } action: {
            Color.clear.frame(width: 44, height: 44)
        }
        let host = UIHostingController(rootView: toolbar)
        let narrow = host.sizeThatFits(in: CGSize(width: 268, height: 400))
        let wide = host.sizeThatFits(in: CGSize(width: 600, height: 400))
        XCTAssertLessThanOrEqual(narrow.width, 268)
        XCTAssertGreaterThanOrEqual(narrow.height, wide.height + 44)
        XCTAssertEqual(wide.height, 44, accuracy: 1)
    }

    func testCompactToolbarDoesNotChangeRowsWhenUsageAndCapabilitiesArrive() {
        func height(_ width: CGFloat, loaded: Bool) -> CGFloat {
            let toolbar = SessionComposerToolbar(compact: true) {
                if loaded {
                    Color.clear.frame(width: 32, height: 32)
                    Color.clear.frame(width: 44, height: 44)
                    Color.clear.frame(width: 74, height: 44)
                }
            } usage: {
                Color.clear.frame(width: 36, height: 44)
                ScrollView(.horizontal) {
                    if loaded { Color.clear.frame(width: 160, height: 44) }
                }.frame(height: 44)
            } voice: { Color.clear.frame(width: 44, height: 44) }
              action: { Color.clear.frame(width: 44, height: 44) }
            return UIHostingController(rootView: toolbar).sizeThatFits(in: CGSize(width: width, height: 400)).height
        }
        for width: CGFloat in [268, 320, 323, 341, 378] {
            XCTAssertEqual(height(width, loaded: true), height(width, loaded: false), accuracy: 1)
        }
        XCTAssertEqual(height(341, loaded: true), 44, accuracy: 1)
    }

    func testMobileAppBundlesBothControlLanguages() {
        XCTAssertTrue(Bundle.main.localizations.contains("en"))
        XCTAssertTrue(Bundle.main.localizations.contains("zh-Hans"))
        XCTAssertEqual(PadTab.settings.title, Bundle.main.localizedString(forKey: "设置", value: nil, table: nil))
    }

    private func makeEditor() -> PadComposerTextView.SubmitTextView {
        let view = PadComposerTextView.SubmitTextView(frame: CGRect(x: 0, y: 0, width: 320, height: 40))
        view.placeholder = "Send instruction"
        return view
    }

    private func placeholder(_ view: UITextView) throws -> UILabel {
        try XCTUnwrap(view.subviews.compactMap { $0 as? UILabel }.first)
    }

    func testCreationPlaceholderMatchesFirstCaretBeforeAndAfterClearing() throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        let controller = UIViewController()
        window.rootViewController = controller
        window.makeKeyAndVisible()
        defer { window.isHidden = true; window.rootViewController = nil }

        let view = makeEditor()
        view.placeholder = "输入一些文字"
        let height = ComposerShellMetrics.maximumInputHeight
        view.frame.size.height = height
        controller.view.addSubview(view)
        view.layoutIfNeeded()
        let label = try placeholder(view)
        let origin = label.frame.origin
        XCTAssertTrue(view.becomeFirstResponder())

        for size in [CGSize(width: 320, height: height),
                     CGSize(width: 320, height: height - ComposerShellMetrics.attachmentStripHeight),
                     CGSize(width: 720, height: height)] {
            view.frame.size = size
            view.layoutIfNeeded()
            let caret = view.caretRect(for: view.beginningOfDocument)
            XCTAssertFalse(label.isHidden)
            XCTAssertEqual(label.frame.origin, origin)
            XCTAssertEqual(label.frame.minX, caret.minX, accuracy: 1)
            XCTAssertEqual(label.frame.midY, caret.midY, accuracy: 1)
            XCTAssertLessThanOrEqual(label.frame.maxY, size.height)
            view.insertText("字")
            XCTAssertTrue(label.isHidden)
            view.deleteBackward()
        }
    }

    func testRestoredDraftAndClearingSynchronizeWithoutDelegate() throws {
        let view = makeEditor()
        XCTAssertFalse(try placeholder(view).isHidden)
        view.text = "恢复的草稿"
        XCTAssertTrue(try placeholder(view).isHidden)
        view.text = ""
        XCTAssertFalse(try placeholder(view).isHidden)
    }

    func testAttributedDraftAndWhitespaceAreNotEmpty() throws {
        let view = makeEditor()
        view.attributedText = NSAttributedString(string: " \n")
        XCTAssertTrue(try placeholder(view).isHidden)
        view.attributedText = NSAttributedString(string: "")
        XCTAssertFalse(try placeholder(view).isHidden)
    }

    func testInsertionAndDeletionWithoutDelegate() throws {
        let view = makeEditor()
        view.insertText("a")
        XCTAssertTrue(try placeholder(view).isHidden)
        view.deleteBackward()
        XCTAssertFalse(try placeholder(view).isHidden)
    }

    func testMarkedTextIsAlreadyVisibleContent() throws {
        let view = makeEditor()
        view.setMarkedText("ni", selectedRange: NSRange(location: 2, length: 0))
        XCTAssertTrue(try placeholder(view).isHidden)
        view.unmarkText()
        XCTAssertTrue(try placeholder(view).isHidden)
        view.text = ""
        XCTAssertFalse(try placeholder(view).isHidden)
    }

    func testMentionReplacementWithoutCoordinator() throws {
        let view = makeEditor()
        let range = try XCTUnwrap(view.textRange(from: view.beginningOfDocument, to: view.endOfDocument))
        view.replace(range, withText: "@task")
        XCTAssertTrue(try placeholder(view).isHidden)
        let all = try XCTUnwrap(view.textRange(from: view.beginningOfDocument, to: view.endOfDocument))
        view.replace(all, withText: "")
        XCTAssertFalse(try placeholder(view).isHidden)
    }

    func testLayoutReconcilesDirectStorageChangesWithoutDraftCallbacks() throws {
        let view = makeEditor()
        var changes = 0
        view.onContentChange = { _ in changes += 1 }
        view.textStorage.replaceCharacters(in: NSRange(location: 0, length: 0), with: "dictation")
        view.layoutSubviews()
        XCTAssertTrue(try placeholder(view).isHidden)
        view.textStorage.replaceCharacters(in: NSRange(location: 0, length: view.textStorage.length), with: "")
        view.layoutSubviews()
        XCTAssertFalse(try placeholder(view).isHidden)
        XCTAssertEqual(changes, 0, "Placeholder updates must not invalidate the SwiftUI draft")
    }
}
