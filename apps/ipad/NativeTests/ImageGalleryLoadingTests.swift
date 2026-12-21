import XCTest
import UIKit
import CorptieClientCore
@testable import CorptieMobile

@MainActor final class ImageGalleryLoadingTests: XCTestCase {
    private let resource = ClientMessageImageResource(sessionID: "s", sourceItemID: "m", source: .managed(path: "owned"))
    private func waitUntil(_ condition: () -> Bool) async throws {
        for _ in 0..<200 {
            if condition() { return }
            try await Task.sleep(for: .milliseconds(5))
        }
        XCTFail("Image state did not settle")
    }
    func testOutgoingPreviewReachesManagedAttachmentWithoutTransport() async throws {
        let connection = PadConnection()
        let store = PadMessageImageStore()
        let data = UIGraphicsImageRenderer(size: CGSize(width: 20, height: 10)).pngData { context in
            UIColor.blue.setFill()
            context.fill(CGRect(x: 0, y: 0, width: 20, height: 10))
        }
        let draft = ClientDraftImage(fileName: "photo.png", data: data)
        let decoded = await PadOutgoingPreviews.draft(draft)
        let preview = try XCTUnwrap(decoded)
        let key = PadOutgoingPreviews.key(server: "mac", device: "phone", session: "s", message: "m", index: 1)
        PadOutgoingPreviews.bind(preview, to: key)
        XCTAssertNil(PadOutgoingPreviews.get(PadOutgoingPreviews.key(server: "mac", device: "phone",
            session: "s", message: "m", index: 0)))
        store.ensure(sessionID: "s", managedPath: "owned", connection: connection,
                     localPreview: PadOutgoingPreviews.get(key))
        try await waitUntil { store.entry(sessionID: "s", managedPath: "owned") == .loaded(preview) }
    }

    func testPreviewIsImmediateAndOriginalNeedsExplicitSingleRequest() async throws {
        let preview = UIImage(systemName: "photo")!
        let png = UIGraphicsImageRenderer(size: CGSize(width: 2, height: 2)).pngData { _ in UIColor.red.setFill(); UIRectFill(CGRect(x: 0,y: 0,width: 2,height: 2)) }
        var requests = 0
        let model = PadImageGallerySession(resources: [resource], selected: 0, preview: { _ in preview }, download: { _, progress in
            requests += 1
            progress(.init(received: 1, total: 100))
            try await Task.sleep(for: .milliseconds(30))
            return png
        })
        XCTAssertTrue(model.image === preview)
        XCTAssertFalse(model.canSave)
        XCTAssertEqual(requests, 0)
        let connection = PadConnection()
        model.requestOriginal(connection: connection)
        model.requestOriginal(connection: connection)
        try await waitUntil { requests == 1 }
        XCTAssertTrue(model.image === preview)
        XCTAssertFalse(model.canSave)
        try await waitUntil { !model.loading }
        XCTAssertTrue(model.canSave)
        model.requestOriginal(connection: connection)
        XCTAssertEqual(requests, 1)
    }

    func testNativePagerStartsAtTappedPhotoAndUpdatesAcrossThumbnailLimit() {
        let preview = UIImage(systemName: "photo")!
        var previews = [UIImage?](repeating: preview, count: 6)
        previews[4] = nil
        var requests = 0
        let model = PadImageGallerySession(resources: Array(repeating: resource, count: 6),
            selected: 3, preview: { previews[$0] }, download: { _, _ in requests += 1; return Data() })
        let pager = PadImagePager.Pager(frame: CGRect(x: 0, y: 0, width: 390, height: 650))
        let pull = GalleryPull()
        pager.select = { model.selection = $0 }
        pager.update(model, pull: pull)
        XCTAssertEqual(pager.contentOffset.x, 3 * 390)
        XCTAssertEqual(pager.subviews.compactMap { $0 as? PadImagePager.ImageScrollView }.count, 3)
        pager.contentOffset.x = 4 * 390
        pager.scrollViewDidEndDecelerating(pager)
        XCTAssertEqual(model.selection, 4)
        XCTAssertNil(model.image)
        previews[4] = preview
        pager.update(model, pull: pull)
        XCTAssertTrue(model.image === preview)
        pager.frame.size = CGSize(width: 820, height: 500)
        pager.layoutIfNeeded()
        XCTAssertEqual(pager.contentOffset.x, 4 * 820)
        model.move(by: 1)
        model.move(by: 1)
        XCTAssertEqual(model.selection, 5)
        pager.update(model, pull: pull)
        XCTAssertEqual(pager.subviews.compactMap { $0 as? PadImagePager.ImageScrollView }.count, 2)
        XCTAssertFalse(model.canSave)
        XCTAssertEqual(requests, 0)
    }

    func testGallerySharesPinnedStripPreviewAndSeparatesMessageReferences() async throws {
        let connection = PadConnection(), store = PadMessageImageStore()
        let pinned = ClientMessageImageResource(sessionID: "s", sourceItemID: "m",
            source: .managed(path: "owned"), pin: .init(referenceId: "ref", artifactId: nil, version: 2, contentHash: nil))
        let linked = ClientMessageImageResource(sessionID: "s", sourceItemID: "m",
            source: .messageReference(destination: "owned"))
        let preview = UIImage(systemName: "photo")!
        store.ensure(sessionID: "s", managedPath: "owned", connection: connection, pin: pinned.pin, localPreview: preview)
        try await waitUntil { store.preview(for: pinned) === preview }
        XCTAssertNil(store.preview(for: linked))
        XCTAssertNil(store.preview(for: resource))
    }
    func testSwitchAndCloseCancelWithoutLoadingAnotherOriginal() async throws {
        let preview = UIImage(systemName: "photo")!
        var requests = 0, cancellations = 0
        let model = PadImageGallerySession(resources: [resource, resource], selected: 0, preview: { _ in preview }, download: { _, _ in
            requests += 1
            do { try await Task.sleep(for: .seconds(30)); return Data() }
            catch { cancellations += 1; throw error }
        })
        let connection = PadConnection()
        model.requestOriginal(connection: connection)
        try await waitUntil { requests == 1 }
        model.selection = 1
        try await waitUntil { cancellations == 1 }
        XCTAssertEqual(requests, 1)
        XCTAssertTrue(model.image === preview)
        model.requestOriginal(connection: connection)
        try await waitUntil { requests == 2 }
        model.cancel()
        try await waitUntil { cancellations == 2 }
        XCTAssertFalse(model.canSave)
    }
    func testLateCallbacksAndCompletionsCannotOverwriteNewSelectionOrClosedViewer() async throws {
        let firstPreview = UIImage(systemName: "photo")!
        let secondPreview = UIImage(systemName: "photo.fill")!
        var completions: [CheckedContinuation<Data, Error>] = []
        var callbacks: [@MainActor (ClientImageProgress) -> Void] = []
        var returned = 0
        let model = PadImageGallerySession(resources: [resource, resource], selected: 0,
            preview: { $0 == 0 ? firstPreview : secondPreview }, download: { _, progress in
                callbacks.append(progress)
                defer { returned += 1 }
                // Deliberately ignores cancellation to model a late transport callback.
                return try await withCheckedThrowingContinuation { completions.append($0) }
            })
        let connection = PadConnection()
        model.requestOriginal(connection: connection)
        try await waitUntil { completions.count == 1 }
        model.selection = 1
        XCTAssertTrue(model.image === secondPreview)
        XCTAssertNil(model.progress)
        XCTAssertEqual(completions.count, 1)
        model.requestOriginal(connection: connection)
        try await waitUntil { completions.count == 2 }
        callbacks[1](.init(received: 2, total: 100))
        callbacks[0](.init(received: 99, total: 100))
        XCTAssertEqual(model.progress?.received, 2)
        completions[0].resume(returning: Data([1, 2, 3]))
        try await waitUntil { returned == 1 }
        XCTAssertTrue(model.image === secondPreview)
        XCTAssertNil(model.failure)
        XCTAssertFalse(model.canSave)
        model.cancel()
        callbacks[1](.init(received: 100, total: 100))
        completions[1].resume(throwing: URLError(.timedOut))
        try await waitUntil { returned == 2 }
        XCTAssertTrue(model.image === secondPreview)
        XCTAssertEqual(model.progress?.received, 2)
        XCTAssertNil(model.failure)
        XCTAssertFalse(model.loading)
        XCTAssertFalse(model.canSave)
    }
    func testCloseBeforeRequestTaskStartsMakesNoRequest() async throws {
        var requests = 0
        let model = PadImageGallerySession(resources: [resource], selected: 0, download: { _, _ in
            requests += 1
            return Data()
        })
        model.requestOriginal(connection: PadConnection())
        model.cancel()
        await Task.yield()
        XCTAssertEqual(requests, 0)
        XCTAssertFalse(model.loading)
    }
    func testFailureKeepsPreviewAndCannotSave() async throws {
        let preview = UIImage(systemName: "photo")!
        let model = PadImageGallerySession(resources: [resource], selected: 0, preview: { _ in preview }, download: { _, _ in
            throw URLError(.timedOut)
        })
        model.requestOriginal(connection: PadConnection())
        try await waitUntil { !model.loading }
        XCTAssertNotNil(model.failure)
        XCTAssertTrue(model.image === preview)
        XCTAssertFalse(model.canSave)
    }
}
