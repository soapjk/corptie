import AppKit
import XCTest
@testable import CorptieMac

@MainActor
final class ComposerLocalDraftImageTests: XCTestCase {
    private func png() -> Data {
        // One pixel PNG: fixture has no external file or server dependency.
        Data(base64Encoded: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=")!
    }

    func testMalformedOwnerCannotCrashDraftRendering() throws {
        XCTAssertThrowsError(try JSONDecoder().decode(ComposerDraftImage.self, from: Data("{}".utf8)))
        let image = ComposerDraftImage(managedPath: "image.png", originalPath: nil)
        let data = try JSONEncoder().encode(image)
        let decoded = try JSONDecoder().decode(ComposerDraftImage.self, from: data)
        XCTAssertEqual(decoded.id, "image.png")
    }

    func testRemovalWaitsForDurableDraftReferencesToBeReleased() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        let source = root.appendingPathComponent("source.png")
        try png().write(to: source)
        let store = ComposerDraftImageStore(directory: root.appendingPathComponent("drafts"))
        let image = try await store.importImage(at: source)
        try await store.save(.init(text: "", images: [image]), sessionID: "A")
        try await store.save(.init(text: "", images: [image]), sessionID: "B")
        try await store.remove(image)
        try await store.save(.init(text: "", images: []), sessionID: "A")
        XCTAssertTrue(FileManager.default.fileExists(atPath: try XCTUnwrap(image.local).fileURL.path))
        try await store.save(.init(text: "", images: []), sessionID: "B")
        XCTAssertFalse(FileManager.default.fileExists(atPath: try XCTUnwrap(image.local).fileURL.path))
    }

    func testLocalPastePreviewAndDeleteSurviveMissingSourceAndStoreRecreation() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        let source = root.appendingPathComponent("clipboard.png")
        try png().write(to: source)
        let directory = root.appendingPathComponent("drafts")
        let store = ComposerDraftImageStore(directory: directory)
        let image = try await store.importImage(at: source)
        try await store.save(.init(text: "offline", images: [image]), sessionID: "session")
        try FileManager.default.removeItem(at: source)
        let restoredStore = ComposerDraftImageStore(directory: directory)
        let restored = try await restoredStore.load(sessionID: "session")
        XCTAssertEqual(restored?.images, [image])
        XCTAssertEqual(restored?.text, "offline")
        let thumbnail = try XCTUnwrap(image.previewURL)
        XCTAssertTrue(thumbnail.isFileURL)
        XCTAssertNotNil(NSImage(contentsOf: thumbnail))
        let outgoing = try await restoredStore.outgoingImages([image])
        XCTAssertEqual(outgoing.first?.data, png())
        try await restoredStore.save(.init(text: "offline", images: []), sessionID: "session")
        try await restoredStore.remove(image)
        XCTAssertFalse(FileManager.default.fileExists(atPath: thumbnail.path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: try XCTUnwrap(image.local).fileURL.path))
    }

    func testRemovingWithdrawnServerReferenceDoesNotTouchBackendOrOriginalFile() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        let original = root.appendingPathComponent("original.png")
        try png().write(to: original)
        let store = ComposerDraftImageStore(directory: root.appendingPathComponent("drafts"))
        let image = ComposerDraftImage(managedPath: "chat-resources/session/images/original.png", originalPath: original.path)
        try await store.remove(image)
        XCTAssertTrue(FileManager.default.fileExists(atPath: original.path))
        XCTAssertNil(image.previewURL, "A remote reference cannot trigger a hidden HTTP preview")
    }

    func testChangedDraftFileCannotBeSubmittedAndForeignFilesCannotBeDeleted() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        let source = root.appendingPathComponent("source.png")
        try png().write(to: source)
        let store = ComposerDraftImageStore(directory: root.appendingPathComponent("drafts"))
        let image = try await store.importImage(at: source)
        try Data("changed".utf8).write(to: try XCTUnwrap(image.local).fileURL)
        do { _ = try await store.outgoingImages([image]); XCTFail("Corrupt local images must not be sent") }
        catch { XCTAssertEqual((error as NSError).code, CocoaError.fileReadCorruptFile.rawValue) }
        let foreign = ComposerDraftImage(local: .init(id: UUID(), fileURL: source, thumbnailURL: source,
            sha256: "", byteLength: 1))
        do { try await store.remove(foreign); XCTFail("Must not remove external originals") }
        catch { XCTAssertTrue(FileManager.default.fileExists(atPath: source.path)) }
    }
}
