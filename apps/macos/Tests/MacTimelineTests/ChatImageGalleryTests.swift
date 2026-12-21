import AppKit
import CorptieClientCore
import XCTest
@testable import CorptieMac

@MainActor final class ChatImageGalleryTests: XCTestCase {
    private func png(width: Int) throws -> Data {
        let bitmap = try XCTUnwrap(NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: width, pixelsHigh: 8,
            bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
            colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0))
        return try XCTUnwrap(bitmap.representation(using: .png, properties: [:]))
    }

    private func key(_ characters: String, _ code: UInt16, modifiers: NSEvent.ModifierFlags = []) throws -> NSEvent {
        try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: modifiers,
            timestamp: 0, windowNumber: 0, context: nil, characters: characters,
            charactersIgnoringModifiers: characters, isARepeat: false, keyCode: code))
    }

    func testKeyboardPagesWithinMessageAndCopiesOnlySelectedOriginal() async throws {
        _ = NSApplication.shared
        let first = try png(width: 10), last = try png(width: 4096)
        let endpoint = try BackendEndpoint(URL(string: "http://127.0.0.1")!)
        let transport = BackendTransport(endpoint: endpoint, data: { _ in throw URLError(.unsupportedURL) },
            bytes: { request in
                let url = try XCTUnwrap(request.url)
                let bytes = url.query?.contains("last.png") == true ? last : first
                let response = try XCTUnwrap(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil,
                    headerFields: ["Content-Type": "image/png", "Content-Length": String(bytes.count)]))
                let stream = AsyncThrowingStream<Data, Error> { $0.yield(bytes); $0.finish() }
                return (BackendByteStream(chunks: stream), response)
            })
        let images = try ["first.png", "last.png"].map { name in
            let url = try endpoint.request(path: ["sessions", "test", "images"],
                query: [.init(name: "path", value: name)]).url
            return ChatTimelineImage(managedPath: name, displayURL: url, originalPath: nil)
        }
        let board = NSPasteboard.withUniqueName()
        defer { board.releaseGlobally() }
        let window = ChatImageGalleryViewer(loader: ChatTimelineImageLoader(transport: transport), pasteboard: board)
        defer { window.close() }
        window.loadGallery(images, selected: 1, sessionID: "test")
        await window.loadTask?.value
        let left = try key("\u{f702}", 123), right = try key("\u{f703}", 124)
        let copy = try key("c", 8, modifiers: .command)
        window.sendEvent(right)
        XCTAssertEqual(window.index, 1)
        XCTAssertTrue(window.performKeyEquivalent(with: copy))
        XCTAssertEqual(board.data(forType: .png), last)
        XCTAssertNil(board.string(forType: .string))
        XCTAssertNil(board.data(forType: MessageClipboard.mixedMessage))
        window.sendEvent(left)
        XCTAssertEqual(window.index, 0)
        XCTAssertNil(window.original)
        let revision = board.changeCount
        XCTAssertTrue(window.performKeyEquivalent(with: copy))
        XCTAssertEqual(board.changeCount, revision)
        await window.loadTask?.value
        window.sendEvent(left)
        XCTAssertEqual(window.original, first)
        XCTAssertTrue(window.performKeyEquivalent(with: copy))
        XCTAssertEqual(board.data(forType: .png), first)
        window.sendEvent(right)
        window.sendEvent(left)
        await window.loadTask?.value
        XCTAssertEqual(window.original, first)
        window.loadGallery([images[1]], selected: 0, sessionID: "test")
        window.sendEvent(right)
        XCTAssertEqual(window.index, 0)
        let loading = window.loadTask
        window.close()
        await loading?.value
        XCTAssertNil(window.original)
    }

    func testInvalidImageDoesNotDestroyPasteboard() throws {
        let board = NSPasteboard.withUniqueName()
        defer { board.releaseGlobally() }
        board.setString("keep", forType: .string)
        XCTAssertThrowsError(try MessageClipboard.copyImage(Data("invalid".utf8), to: board))
        XCTAssertEqual(board.string(forType: .string), "keep")
    }
}
