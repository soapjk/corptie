import XCTest
@testable import CorptieMac
import CorptieClientCore
@testable import CorptieConversation

final class ComposerDraftTests: XCTestCase {
    func testMentionAnchorNormalizesTheAtGlyphPositionWithinTheEditorViewport() {
        let point = ComposerMentionAnchorPolicy.point(
            for: CGRect(x: 48, y: 12, width: 8, height: 16),
            in: CGRect(x: 0, y: 0, width: 200, height: 80),
            viewportIsFlipped: true
        )

        XCTAssertEqual(point.x, 0.26, accuracy: 0.0001)
        XCTAssertEqual(point.y, 0.15, accuracy: 0.0001)
    }

    func testMentionAnchorConvertsAnUnflippedAppKitViewportToSwiftUICoordinates() {
        let point = ComposerMentionAnchorPolicy.point(
            for: CGRect(x: 48, y: 52, width: 8, height: 16),
            in: CGRect(x: 0, y: 0, width: 200, height: 80),
            viewportIsFlipped: false
        )

        XCTAssertEqual(point.x, 0.26, accuracy: 0.0001)
        XCTAssertEqual(point.y, 0.15, accuracy: 0.0001)
    }

    func testMentionQueryRecognizesOnlyTheActiveWhitespaceDelimitedToken() {
        XCTAssertEqual(
            ComposerMentionQuery.resolve(in: "Ask @con", selection: NSRange(location: 8, length: 0)),
            ComposerMentionQuery(replacementRange: NSRange(location: 4, length: 4), text: "con")
        )
        XCTAssertNil(ComposerMentionQuery.resolve(
            in: "mail@example.com",
            selection: NSRange(location: 16, length: 0)
        ))
        XCTAssertEqual(
            ComposerMentionQuery.resolve(in: "@控制台", selection: NSRange(location: 4, length: 0)),
            ComposerMentionQuery(replacementRange: NSRange(location: 0, length: 4), text: "控制台")
        )
    }

    func testComposerInputHeightStartsAtOneLineAndCapsGrowth() {
        XCTAssertEqual(ComposerInputLayout.resolvedHeight(for: 20), 30)
        XCTAssertEqual(ComposerInputLayout.resolvedHeight(for: 63.2), 64)
        XCTAssertEqual(ComposerInputLayout.resolvedHeight(for: 140), 96)
    }

    func testDraftRepositoryKeepsIndependentDraftsPerSession() async {
        await MainActor.run {
            let repository = ComposerDraftRepository()
            let first = repository.draft(for: "session-1")
            let second = repository.draft(for: "session-2")

            first.updateFromEditor("first draft")
            second.updateFromEditor("second draft")

            XCTAssertTrue(first === repository.draft(for: "session-1"))
            XCTAssertTrue(second === repository.draft(for: "session-2"))
            XCTAssertEqual(first.text, "first draft")
            XCTAssertEqual(second.text, "second draft")
        }
    }

    @MainActor
    func testBurstWritesLatestSnapshotAndReleasesUnmountedDraft() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = ComposerDraftImageStore(directory: directory)
        let repository = ComposerDraftRepository(imageStore: store)
        var draft: ComposerDraftBuffer? = repository.draft(for: "edited")
        weak var unmounted = draft
        for edit in 1...1000 { draft?.updateFromEditor("edit \(edit)") }
        draft?.mentions = [.init(targetType: .project, targetId: "p", displayName: "Project")]
        draft = nil
        XCTAssertNotNil(unmounted)
        let beforeSave = try await store.load(sessionID: "edited")
        XCTAssertNil(beforeSave)
        await repository.flushPendingWrites()
        let saved = try await store.load(sessionID: "edited")
        XCTAssertEqual(saved?.text, "edit 1000")
        XCTAssertEqual(saved?.mentions?.first?.targetId, "p")
        XCTAssertFalse(repository.hasPendingWrites)
        XCTAssertNil(unmounted)
    }

    @MainActor
    func testQuitFlushPersistsClearAndNewerEditIndependently() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = ComposerDraftImageStore(directory: directory)
        let repository = ComposerDraftRepository(imageStore: store)
        let sent = repository.draft(for: "sent")
        sent.updateFromEditor("sending")
        XCTAssertTrue(sent.clear(ifUnchangedSince: try XCTUnwrap(sent.submission())))
        repository.draft(for: "other").updateFromEditor("last character")
        await repository.flushPendingWrites()
        let cleared = try await store.load(sessionID: "sent")
        let other = try await store.load(sessionID: "other")
        XCTAssertEqual(cleared?.text, "")
        XCTAssertEqual(other?.text, "last character")
    }

    @MainActor
    func testVoiceOnlySubmissionUsesTheSameEditorAndKeepsNewTyping() async throws {
        let buffer = ComposerDraftBuffer()
        let controller = ComposerEditorController(draft: buffer)
        let clip = try XCTUnwrap(ClientVoiceClip(pcm16: Data(count: 24_000), model: "fixture"))
        let entry = await ComposerVoiceDraft.Entry.prepare(clip)
        buffer.voiceDraft.restore([entry])
        let submission = try XCTUnwrap(controller.submission(allowingImageOnly: true))
        XCTAssertTrue(submission.text.isEmpty)
        XCTAssertNil(controller.submission())
        buffer.updateFromEditor("caption")
        XCTAssertEqual(controller.submission()?.text, "caption")
        buffer.voiceDraft.removeSubmitted([entry])
        XCTAssertFalse(controller.clear(ifUnchangedSince: submission))
        XCTAssertEqual(buffer.text, "caption")
        XCTAssertTrue(buffer.voiceDraft.isEmpty)
    }

    func testSendableStateIgnoresWhitespaceOnlyDrafts() async {
        await MainActor.run {
            let draft = ComposerDraftBuffer()

            draft.updateFromEditor(" \n\t")
            XCTAssertFalse(draft.hasSendableText)
            XCTAssertNil(draft.submission())

            draft.updateFromEditor(" \nhello")
            XCTAssertTrue(draft.hasSendableText)
            XCTAssertEqual(draft.submission()?.text, " \nhello")
        }
    }

    func testSuccessfulSubmissionClearsOnlyTheSubmittedRevision() async throws {
        try await MainActor.run {
            let draft = ComposerDraftBuffer(text: "first")
            let submission = try XCTUnwrap(draft.submission())

            XCTAssertTrue(draft.clear(ifUnchangedSince: submission))
            XCTAssertEqual(draft.text, "")
            XCTAssertFalse(draft.hasSendableText)
        }
    }

    func testLateSuccessCannotEraseNewerTyping() async throws {
        try await MainActor.run {
            let draft = ComposerDraftBuffer(text: "first")
            let submission = try XCTUnwrap(draft.submission())

            draft.updateFromEditor("new text typed while sending")

            XCTAssertFalse(draft.clear(ifUnchangedSince: submission))
            XCTAssertEqual(draft.text, "new text typed while sending")
        }
    }

    func testFailedSubmissionRestoresOptimisticallyClearedDraft() async throws {
        try await MainActor.run {
            let draft = ComposerDraftBuffer(text: "send me")
            let submission = try XCTUnwrap(draft.submission())

            XCTAssertTrue(draft.clear(ifUnchangedSince: submission))
            XCTAssertTrue(draft.restoreAfterFailedSubmission(submission))
            XCTAssertEqual(draft.text, "send me")
            XCTAssertTrue(draft.hasSendableText)
        }
    }

    func testFailedSubmissionCannotOverwriteTypingAfterOptimisticClear() async throws {
        try await MainActor.run {
            let draft = ComposerDraftBuffer(text: "send me")
            let submission = try XCTUnwrap(draft.submission())

            XCTAssertTrue(draft.clear(ifUnchangedSince: submission))
            draft.updateFromEditor("new draft")

            XCTAssertFalse(draft.restoreAfterFailedSubmission(submission))
            XCTAssertEqual(draft.text, "new draft")
        }
    }

    func testRepositoryPrunesDeletedSessions() async {
        await MainActor.run {
            let repository = ComposerDraftRepository()
            let retained = repository.draft(for: "retained")
            repository.draft(for: "deleted").updateFromEditor("discard me")

            repository.retainDrafts(for: ["retained"])

            XCTAssertTrue(retained === repository.draft(for: "retained"))
            XCTAssertEqual(repository.draft(for: "deleted").text, "")
        }
    }
}
