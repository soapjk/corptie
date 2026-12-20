import XCTest
import AppKit
import CorptieConversation
@testable import CorptieMac

/// The composer's geometry, key semantics and mention catalog are shared with the
/// iPad; these pin the desktop values the shared layer must keep producing.
final class ComposerShellPolicyTests: XCTestCase {
    func testContinuousResizePublishesOnlyChangedModelWidthBudgets() {
        let widths = (0..<180).map { ComposerModelWidthPolicy.maximumWidth(for: CGFloat(500 + $0)) }
        let changes = zip(widths, widths.dropFirst()).filter { $0 != $1 }.count
        XCTAssertLessThanOrEqual(changes, 8)
        XCTAssertEqual(ComposerModelWidthPolicy.maximumWidth(for: 390), 176)
        for width in 390...480 { XCTAssertEqual(ComposerModelWidthPolicy.maximumWidth(for: CGFloat(width)), 176) }
        for width in 700...1_200 { XCTAssertEqual(ComposerModelWidthPolicy.maximumWidth(for: CGFloat(width)), 240) }
        for width in 240...700 {
            XCTAssertLessThanOrEqual(ComposerModelWidthPolicy.maximumWidth(for: CGFloat(width)), CGFloat(width) - 124)
        }
    }

    func testEmptyDraftRejectsStaleExpandedHeight() {
        XCTAssertEqual(ComposerInputLayout.resolvedHeight(text: "", measuredHeight: 96), 30)
        XCTAssertEqual(ComposerInputLayout.resolvedHeight(text: "", measuredHeight: 400), 30)
        XCTAssertEqual(ComposerInputLayout.resolvedHeight(text: "new draft", measuredHeight: 60), 60)
        XCTAssertEqual(ComposerInputLayout.resolvedHeight(text: "a\nb", measuredHeight: 120), 96)
    }

    @MainActor func testNativeEditorMeasurementAfterClearReturnsMinimumHeight() {
        let draft = ComposerDraftBuffer()
        let controller = ComposerEditorController(draft: draft)
        var heights: [CGFloat] = []
        let input = ComposerInputTextView(controller: controller, placeholder: "", font: .systemFont(ofSize: 12),
            onFocusChange: { _ in }, onSendableTextChange: { _ in },
            onContentHeightChange: { heights.append($0) }, onSubmit: { _ in })
        let coordinator = input.makeCoordinator()
        let text = NSTextView(frame: NSRect(x: 0, y: 0, width: 120, height: 500))
        text.string = String(repeating: "multiline\n", count: 20)
        coordinator.reportContentHeight(of: text)
        XCTAssertGreaterThan(heights.last ?? 0, 30)
        text.string = ""
        coordinator.reportContentHeight(of: text)
        XCTAssertEqual(heights.last, 30)
        text.string = "new"
        coordinator.reportContentHeight(of: text)
        XCTAssertEqual(heights.last, 30)
    }

    @MainActor func testNativeHeightMeasurementSkipsUnchangedTextAndGeometryButTracksWidthAndFont() {
        let draft = ComposerDraftBuffer(text: String(repeating: "word ", count: 40))
        let controller = ComposerEditorController(draft: draft)
        let input = ComposerInputTextView(controller: controller, placeholder: "", font: .systemFont(ofSize: 12), onSubmit: { _ in })
        let coordinator = input.makeCoordinator()
        let text = NSTextView(frame: NSRect(x: 0, y: 0, width: 180, height: 500))
        text.font = .systemFont(ofSize: 12); text.string = draft.text
        coordinator.reportContentHeight(of: text)
        XCTAssertEqual(coordinator.contentHeightMeasurementCount, 1)
        for _ in 0..<200 { coordinator.reportContentHeight(of: text) }
        XCTAssertEqual(coordinator.contentHeightMeasurementCount, 1)
        text.setFrameSize(NSSize(width: 90, height: 500))
        coordinator.reportContentHeight(of: text)
        XCTAssertEqual(coordinator.contentHeightMeasurementCount, 2)
        text.font = .systemFont(ofSize: 20)
        coordinator.reportContentHeight(of: text)
        XCTAssertEqual(coordinator.contentHeightMeasurementCount, 3)
        controller.suspendPresentation(); text.string = "hidden change"
        coordinator.reportContentHeight(of: text)
        XCTAssertEqual(coordinator.contentHeightMeasurementCount, 3)
        controller.resumePresentation(); coordinator.reportContentHeight(of: text)
        XCTAssertEqual(coordinator.contentHeightMeasurementCount, 4)
    }

    @MainActor func testHiddenSubmissionFailureUpdatesOnlyItsDraftUntilSameNativeEditorResumes() throws {
        let draft = ComposerDraftBuffer(text: "original")
        let controller = ComposerEditorController(draft: draft)
        let text = NSTextView(); text.string = draft.text; controller.attach(text)
        let submission = try XCTUnwrap(controller.submission())
        XCTAssertTrue(controller.clear(ifUnchangedSince: submission))
        controller.suspendPresentation()
        XCTAssertFalse(text.isEditable)
        XCTAssertTrue(controller.restoreAfterFailedSubmission(submission))
        XCTAssertEqual(draft.text, "original")
        XCTAssertEqual(text.string, "", "Hidden native controls must not be reset by late failure")
        controller.resumePresentation()
        XCTAssertEqual(text.string, "original"); XCTAssertTrue(text.isEditable)
        text.string = "still same editor"
        XCTAssertEqual(controller.submission()?.text, "still same editor")
    }

    @MainActor func testSwitchCommitsOnlyOriginalEditorAndUnattachedMarkedTextBlocksSwitch() {
        _ = NSApplication.shared
        let original = ComposerDraftBuffer(text: "A"), other = ComposerDraftBuffer(text: "B")
        let controller = ComposerEditorController(draft: original)
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 200, height: 100),
            styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        let text = NSTextView(frame: window.contentView!.bounds)
        window.contentView?.addSubview(text); controller.attach(text)
        window.makeFirstResponder(text); text.string = "A edited"
        XCTAssertTrue(controller.finishEditingForSessionSwitch())
        XCTAssertEqual(original.text, "A edited"); XCTAssertEqual(other.text, "B")
        window.contentView = nil; window.close()
        let marked = NSTextView()
        marked.setMarkedText("拼音", selectedRange: NSRange(location: 2, length: 0), replacementRange: NSRange(location: NSNotFound, length: 0))
        controller.attach(marked)
        XCTAssertTrue(marked.hasMarkedText())
        XCTAssertFalse(controller.finishEditingForSessionSwitch())
        XCTAssertEqual(original.text, "A edited"); XCTAssertEqual(other.text, "B")
    }

    func testStopAndSendRetainTheirCurrentTouchTargets() throws {
        let sources = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("Sources/CopetsMac")
        let stop = try String(contentsOf: sources.appendingPathComponent("SessionComposerStopButton.swift"), encoding: .utf8)
        let send = try String(contentsOf: sources.appendingPathComponent("Conversation/Composer/MessageComposer.swift"), encoding: .utf8)
        let shared = try String(contentsOf: sources.appendingPathComponent("../../../../packages/CorptieConversation/Sources/CorptieConversation/SessionComposerLayout.swift"), encoding: .utf8)
        XCTAssertTrue(stop.contains("ComposerStopControl("))
        XCTAssertTrue(send.contains("ComposerSendControl("))
        XCTAssertEqual(shared.components(separatedBy: ".frame(width: ComposerShellMetrics.actionHitEdge, height: ComposerShellMetrics.actionHitEdge)").count - 1, 1)
        XCTAssertEqual(shared.components(separatedBy: "ComposerPrimaryGlyph(symbol:").count - 1, 2)
        XCTAssertTrue(shared.contains(".frame(width: 44, height: 44)"))
        XCTAssertFalse(shared.contains("compact ? ComposerShellMetrics.actionHitEdge : 44"))
        XCTAssertEqual(ComposerShellMetrics.actionVisualEdge, 22)
    }

    @MainActor func testTwoWindowsCannotSubmitOrRestoreAStaleEditorOverTheSharedDraft() throws {
        _ = NSApplication.shared
        let draft = ComposerDraftBuffer(text: "initial")
        let main = ComposerEditorController(draft: draft)
        let detached = ComposerEditorController(draft: draft)
        let mainText = NSTextView(), detachedText = NSTextView()
        mainText.string = draft.text
        detachedText.string = draft.text
        main.attach(mainText)
        detached.attach(detachedText)
        detachedText.string = "from the floating window"
        detached.recordEditorText(detachedText.string)

        XCTAssertNil(main.submission())
        XCTAssertEqual(mainText.string, detachedText.string)
        let submission = try XCTUnwrap(main.submission())
        XCTAssertTrue(main.clear(ifUnchangedSince: submission))
        detached.synchronizeExternalDraft()
        XCTAssertTrue(detachedText.string.isEmpty)
        XCTAssertNil(detached.submission())
        detachedText.string = "new draft"
        detached.recordEditorText(detachedText.string)
        XCTAssertFalse(main.restoreAfterFailedSubmission(submission))
        XCTAssertEqual(draft.text, "new draft")
    }

    func testDesktopInputLayoutDelegatesToSharedClamp() {
        XCTAssertEqual(ComposerInputLayout.minimumHeight, 30)
        XCTAssertEqual(ComposerInputLayout.maximumHeight, 96)
        XCTAssertEqual(ComposerInputLayout.resolvedHeight(for: 10), 30)
        XCTAssertEqual(ComposerInputLayout.resolvedHeight(for: 60.2), 61)
        XCTAssertEqual(ComposerInputLayout.resolvedHeight(for: 400), 96)
        XCTAssertEqual(ComposerShellMetrics.resolvedInputHeight(for: 60.2), ComposerInputLayout.resolvedHeight(for: 60.2))
    }

    func testModelMenuWidthYieldsToEditor() {
        XCTAssertEqual(ComposerShellMetrics.modelMenuMaxWidth(composerWidth: 0), 74)
        XCTAssertEqual(ComposerShellMetrics.modelMenuMaxWidth(composerWidth: 600), 74)
        XCTAssertEqual(ComposerShellMetrics.modelMenuMaxWidth(composerWidth: 360), 60)
        XCTAssertEqual(ComposerShellMetrics.modelMenuMaxWidth(composerWidth: 120), 54)
    }

    func testReturnSubmitsUnlessComposingOrShifted() {
        XCTAssertEqual(ComposerKeyPolicy.action(for: .return, shift: false, hasMarkedText: false, mentionMenuActive: false), .submit)
        XCTAssertEqual(ComposerKeyPolicy.action(for: .return, shift: true, hasMarkedText: false, mentionMenuActive: false), .passThrough)
        XCTAssertEqual(ComposerKeyPolicy.action(for: .return, shift: false, hasMarkedText: true, mentionMenuActive: true), .passThrough)
        XCTAssertEqual(ComposerKeyPolicy.action(for: .return, shift: false, hasMarkedText: false, mentionMenuActive: true), .mentionSelect)
    }

    func testMentionMenuOwnsArrowsAndEscapeOnlyWhileActive() {
        XCTAssertEqual(ComposerKeyPolicy.action(for: .downArrow, shift: false, hasMarkedText: false, mentionMenuActive: true), .mentionMove(1))
        XCTAssertEqual(ComposerKeyPolicy.action(for: .upArrow, shift: false, hasMarkedText: false, mentionMenuActive: true), .mentionMove(-1))
        XCTAssertEqual(ComposerKeyPolicy.action(for: .escape, shift: false, hasMarkedText: false, mentionMenuActive: true), .mentionDismiss)
        XCTAssertEqual(ComposerKeyPolicy.action(for: .downArrow, shift: false, hasMarkedText: false, mentionMenuActive: false), .passThrough)
        XCTAssertEqual(ComposerKeyPolicy.action(for: .escape, shift: false, hasMarkedText: false, mentionMenuActive: false), .passThrough)
    }

    func testMentionCatalogOrdersProjectsBeforeTheirSessionsAndOrphansLast() {
        let suggestions = ComposerMentionCatalog.suggestions(
            projects: [.init(id: "w1", name: "Alpha"), .init(id: "w2", name: "Beta")],
            sessions: [
                .init(id: "s-orphan", title: "Loose", projectId: nil),
                .init(id: "s-b", title: "Beta chat", projectId: "w2"),
                .init(id: "s-a", title: "Alpha chat", projectId: "w1"),
                .init(id: "s-current", title: "Me", projectId: "w1"),
            ],
            currentSessionID: "s-current", activeMentionIDs: [], query: "")

        XCTAssertEqual(suggestions.map(\.id), ["project:w1", "session:s-a", "project:w2", "session:s-b", "session:s-orphan"])
        XCTAssertEqual(suggestions[1].detail, "Session · Project: Alpha")
        XCTAssertEqual(suggestions[4].detail, "Session")
    }

    func testMentionCatalogFiltersActiveMentionsAndQuery() {
        let projects: [ComposerMentionCatalog.Project] = [.init(id: "w1", name: "Alpha"), .init(id: "w2", name: "Beta")]
        let filtered = ComposerMentionCatalog.suggestions(projects: projects, sessions: [], currentSessionID: "x",
                                                          activeMentionIDs: ["project:w1"], query: " al ")
        XCTAssertTrue(filtered.isEmpty)
        let matched = ComposerMentionCatalog.suggestions(projects: projects, sessions: [], currentSessionID: "x",
                                                         activeMentionIDs: [], query: "bet")
        XCTAssertEqual(matched.map(\.id), ["project:w2"])
        let saturated = ComposerMentionCatalog.suggestions(projects: projects, sessions: [], currentSessionID: "x",
                                                           activeMentionIDs: Set((0..<8).map { "session:\($0)" }), query: "")
        XCTAssertTrue(saturated.isEmpty)
    }

    func testModelLabelsMatchDesktopMenu() {
        XCTAssertEqual(ComposerModelLabel.compact("gpt-5-codex-preview-long"), "gpt-5-codex-pr…")
        XCTAssertEqual(ComposerModelLabel.reasoningShort("xhigh"), "XH")
        XCTAssertEqual(ComposerModelLabel.reasoningTitle("xhigh"), "Extra High")
        XCTAssertTrue(ComposerModelLabel.menuEnabled(canSwitchModel: false, canSwitchReasoning: true,
                                                     isSwitchingModel: false, isSwitchingReasoning: false))
        XCTAssertFalse(ComposerModelLabel.menuEnabled(canSwitchModel: true, canSwitchReasoning: true,
                                                      isSwitchingModel: true, isSwitchingReasoning: false))
    }
}
