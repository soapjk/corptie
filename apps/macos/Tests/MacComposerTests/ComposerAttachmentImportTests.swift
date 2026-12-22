import AppKit
import CorptieConversation
import UniformTypeIdentifiers
import XCTest
@testable import CorptieMac

@MainActor
final class ComposerAttachmentImportTests: XCTestCase {
    private func fixture() throws -> (URL, ComposerDraftImageStore) {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: root) }
        return (root, ComposerDraftImageStore(directory: root.appendingPathComponent("drafts", isDirectory: true)))
    }

    func testNativeFileDropLeavesTextIntactAndOnlyReadsOnDrop() async throws {
        let (root, store) = try fixture()
        let markdown = root.appendingPathComponent("计划 1.md")
        let image = root.appendingPathComponent("pic.png")
        let binary = root.appendingPathComponent("data.opaque")
        let contents = Data("# Heading".utf8)
        try contents.write(to: markdown)
        try Data([0, 1, 0xff]).write(to: binary)
        try XCTUnwrap(Data(base64Encoded: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=")).write(to: image)
        let board = NSPasteboard.withUniqueName()
        defer { board.releaseGlobally() }
        XCTAssertTrue(board.writeObjects([markdown as NSURL, image as NSURL, binary as NSURL]))
        let draft = ComposerDraftBuffer(text: "keep this text")
        let state = ComposerImageImportState()
        let view = ComposerPasteTextView()
        view.isRichText = false
        view.string = draft.text
        var drops = 0
        view.onDropAttachments = { input in
            drops += 1
            state.add(input, to: draft, supportsImages: true, store: store) { true }
        }
        XCTAssertTrue(view.registeredDraggedTypes.contains(.fileURL))
        for _ in 0..<500 { XCTAssertTrue(view.acceptsAttachmentDrop(board)) }
        XCTAssertEqual(drops, 0)
        XCTAssertFalse(state.busy)
        XCTAssertTrue(view.receiveAttachmentDrop(board))
        XCTAssertTrue(state.busy)
        await state.task?.value
        XCTAssertEqual(drops, 1)
        XCTAssertNil(state.errorMessage)
        XCTAssertEqual(view.string, "keep this text")
        XCTAssertEqual(draft.attachmentCount, 3)
        XCTAssertEqual(draft.images.count, 1)
        XCTAssertEqual(draft.files.map(\.fileName), ["计划 1.md", "data.opaque"])
        try FileManager.default.removeItem(at: markdown)
        let files = try await store.outgoingFiles(draft.files)
        XCTAssertEqual(files.map(\.data), [contents, Data([0, 1, 0xff])])
        view.isEditable = false
        XCTAssertFalse(view.receiveAttachmentDrop(board))
        view.isEditable = true
        board.clearContents()
        board.setString("ordinary text", forType: .string)
        XCTAssertFalse(view.acceptsAttachmentDrop(board))
        XCTAssertEqual(drops, 1)
    }

    func testProviderDropAndPickerProduceSameFileOnlySubmission() async throws {
        let (root, store) = try fixture()
        let source = root.appendingPathComponent("README")
        try Data("text".utf8).write(to: source)
        let provider = NSItemProvider(item: source.dataRepresentation as NSData, typeIdentifier: UTType.fileURL.identifier)
        let drop = try XCTUnwrap(ComposerAttachmentInput.drop([provider]))
        for input in [drop, .files([source])] {
            let draft = ComposerDraftBuffer(), state = ComposerImageImportState()
            state.add(input, to: draft, supportsImages: false, store: store) { true }
            await state.task?.value
            XCTAssertNil(state.errorMessage)
            XCTAssertEqual(draft.files.map(\.fileName), ["README"])
            XCTAssertTrue(draft.images.isEmpty)
            let editor = ComposerEditorController(draft: draft)
            XCTAssertNil(editor.submission())
            XCTAssertEqual(editor.submission(allowingImageOnly: true)?.text, "")
            draft.files = []
            XCTAssertNil(editor.submission(allowingImageOnly: true))
        }
    }

    func testFileOnlyDraftRestoresAfterSourceChangesAndReleasesOwnedCopy() async throws {
        let (root, store) = try fixture()
        let source = root.appendingPathComponent("example.md")
        try Data("before".utf8).write(to: source)
        let file = try await store.importFile(at: source, remainingBytes: 6)
        try await store.save(.init(text: "", images: [], files: [file]), sessionID: "one")
        try Data("after".utf8).write(to: source)
        let saved = try await store.load(sessionID: "one")
        XCTAssertEqual(saved?.files, [file])
        try await store.remove(file)
        let outgoing = try await store.outgoingFiles([file])
        XCTAssertEqual(outgoing.first?.data, Data("before".utf8))
        try await store.save(.init(text: "", images: []), sessionID: "one")
        do {
            _ = try await store.outgoingFiles([file])
            XCTFail("The last durable reference was removed")
        } catch {}
        XCTAssertEqual(try Data(contentsOf: source), Data("after".utf8))
    }

    func testInvalidAndOverLimitItemsDoNotReplaceOrOverflowTheDraft() async throws {
        let (root, store) = try fixture()
        let draft = ComposerDraftBuffer(), state = ComposerImageImportState()
        let source = root.appendingPathComponent("a.md")
        let empty = root.appendingPathComponent("empty")
        try Data([1, 2]).write(to: source)
        try Data().write(to: empty)
        state.add(.files([root, empty, source]), to: draft, supportsImages: true, store: store) { true }
        await state.task?.value
        XCTAssertNotNil(state.errorMessage)
        XCTAssertEqual(draft.files.count, 1)
        do {
            _ = try await store.importFile(at: source, remainingBytes: 1)
            XCTFail("The remaining budget is smaller than the file")
        } catch let error as CocoaError { XCTAssertEqual(error.code, .fileReadTooLarge) }
        state.add(.files(Array(repeating: source, count: 10)), to: draft, supportsImages: false, store: store) { true }
        await state.task?.value
        XCTAssertEqual(draft.attachmentCount, ComposerShellMetrics.maximumAttachments)
        XCTAssertNotNil(state.errorMessage)
        state.add(.files([source]), to: draft, supportsImages: true, store: store) { true }
        XCTAssertFalse(state.busy)
    }

    func testAbandonedDropDoesNotReachAnotherDraft() async throws {
        let (root, store) = try fixture()
        let url = root.appendingPathComponent("old.md")
        try Data([1]).write(to: url)
        let draft = ComposerDraftBuffer(), state = ComposerImageImportState()
        state.add(.files([url]), to: draft, supportsImages: false, store: store) { true }
        let pending = state.task
        state.invalidate()
        state.activate()
        await pending?.value
        XCTAssertFalse(draft.hasAttachments)
        XCTAssertNil(state.errorMessage)
    }
}
