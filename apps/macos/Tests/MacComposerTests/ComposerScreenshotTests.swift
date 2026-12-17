import AppKit
import SwiftUI
import XCTest
@testable import CorptieMac

@MainActor
final class ComposerScreenshotTests: XCTestCase {
    private let bounds = CGRect(x: 0, y: 0, width: 400, height: 300)

    private func screen() throws -> CGImage {
        let context = try XCTUnwrap(CGContext(data: nil, width: 800, height: 600, bitsPerComponent: 8,
            bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue))
        context.setFillColor(NSColor.blue.cgColor)
        context.fill(CGRect(x: 0, y: 0, width: 800, height: 300))
        context.setFillColor(NSColor.red.cgColor)
        context.fill(CGRect(x: 0, y: 300, width: 800, height: 300))
        return try XCTUnwrap(context.makeImage())
    }

    func testReverseDragsClippingAndBackingPixels() throws {
        let image = try screen()
        for (from, to) in [(CGPoint(x: 150, y: 270), CGPoint(x: 10, y: 200)),
                           (CGPoint(x: 10, y: 270), CGPoint(x: 150, y: 200)),
                           (CGPoint(x: 10, y: 200), CGPoint(x: 150, y: 270)),
                           (CGPoint(x: 150, y: 200), CGPoint(x: 10, y: 270))] {
            let selected = try XCTUnwrap(ScreenshotLayout.selection(from: from, to: to, in: bounds))
            XCTAssertEqual(selected, CGRect(x: 10, y: 200, width: 140, height: 70))
            XCTAssertEqual(ScreenshotLayout.pixels(for: selected, in: bounds, image: image),
                           CGRect(x: 20, y: 60, width: 280, height: 140))
        }
        let partial = try XCTUnwrap(ScreenshotLayout.selection(from: CGPoint(x: 392.25, y: 23.5),
            to: CGPoint(x: 500, y: -12), in: bounds))
        XCTAssertEqual(ScreenshotLayout.pixels(for: partial, in: bounds, image: image),
                       CGRect(x: 784, y: 553, width: 16, height: 47))
        let external = CGRect(x: -800, y: 200, width: 800, height: 600)
        XCTAssertEqual(ScreenshotLayout.pixels(for: CGRect(x: -700, y: 550, width: 20, height: 30),
            in: external, image: image), CGRect(x: 100, y: 220, width: 20, height: 30))
        XCTAssertNil(ScreenshotLayout.selection(from: .zero, to: .zero, in: bounds))
        XCTAssertNil(ScreenshotLayout.selection(from: .zero, to: CGPoint(x: 4, y: 0), in: bounds))
    }

    func testActiveToolAndCancelAreRedAndConfirmIsGreenInBothAppearances() throws {
        for scheme in [ColorScheme.light, .dark] {
            let tool = ScreenshotRectangleTool()
            tool.isActive = true
            let renderer = ImageRenderer(content: ScreenshotControls(tool: tool, cancel: {}, confirm: {})
                .environment(\.colorScheme, scheme))
            renderer.scale = 2
            let bitmap = NSBitmapImageRep(cgImage: try XCTUnwrap(renderer.cgImage))
            var rectanglePixels = 0, cancelPixels = 0, confirmPixels = 0
            for y in 0..<bitmap.pixelsHigh {
                for x in 0..<bitmap.pixelsWide {
                    guard let pixel = bitmap.colorAt(x: x, y: y)?.usingColorSpace(.sRGB) else { continue }
                    let red = pixel.redComponent, green = pixel.greenComponent, blue = pixel.blueComponent
                    switch 3 * x / bitmap.pixelsWide {
                    case 0 where red > max(green, blue) + 0.2: rectanglePixels += 1
                    case 1 where red > max(green, blue) + 0.2: cancelPixels += 1
                    case 2 where green > max(red, blue) + 0.2: confirmPixels += 1
                    default: break
                    }
                }
            }
            XCTAssertGreaterThan(rectanglePixels, 20, "Missing red rectangle icon in \(scheme) mode")
            XCTAssertGreaterThan(cancelPixels, 20, "Missing red cancel icon in \(scheme) mode")
            XCTAssertGreaterThan(confirmPixels, 20, "Missing green confirm icon in \(scheme) mode")
        }
    }

    func testToolbarStaysAccessibleAtScreenEdgesAndAvoidsCropWhenPossible() {
        let area = CGRect(x: 20, y: 40, width: 380, height: 230)
        let size = NSHostingView(rootView: ScreenshotControls(tool: ScreenshotRectangleTool(),
                                                              cancel: {}, confirm: {})).fittingSize
        for rect in [CGRect(x: 0, y: 0, width: 15, height: 30), CGRect(x: 360, y: 250, width: 40, height: 50),
                     CGRect(x: 10, y: 110, width: 120, height: 30), bounds] {
            let bar = ScreenshotLayout.controls(for: rect, size: size, visibleArea: area)
            XCTAssertTrue(area.contains(bar))
            if rect != bounds { XCTAssertFalse(rect.intersects(bar)) }
        }
    }

    private func mouse(_ type: NSEvent.EventType, _ x: CGFloat, _ y: CGFloat, in window: NSWindow) throws -> NSEvent {
        try XCTUnwrap(NSEvent.mouseEvent(with: type, location: CGPoint(x: x, y: y), modifierFlags: [],
            timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber, context: nil,
            eventNumber: 1, clickCount: 1, pressure: type == .leftMouseUp ? 0 : 1))
    }

    private func host(_ overlay: ScreenshotOverlay) -> NSWindow {
        let window = NSWindow(contentRect: bounds.offsetBy(dx: -10000, dy: -10000),
                              styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = overlay
        window.orderBack(nil)
        return window
    }

    private func click(_ symbol: String, on overlay: ScreenshotOverlay, in window: NSWindow) async throws {
        let controls = try XCTUnwrap(overlay.controls)
        controls.layoutSubtreeIfNeeded()
        window.displayIfNeeded()
        try await Task.sleep(for: .milliseconds(60))
        XCTAssertTrue(overlay.bounds.contains(controls.frame))
        XCTAssertGreaterThan(controls.frame.width, 3 * 34)
        let x: CGFloat
        switch symbol {
        case "rectangle": x = 20
        case "xmark": x = controls.bounds.midX
        case "checkmark": x = controls.bounds.width - 20
        default: return XCTFail("Unknown screenshot control \(symbol)")
        }
        let point = controls.convert(CGPoint(x: x, y: controls.bounds.midY), to: nil)
        for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
            window.sendEvent(try mouse(type, point.x, point.y, in: window))
        }
        try await Task.sleep(for: .milliseconds(60))
    }

    func testDragReusesLayersAndCheckmarkImportsExactlyOneUndimmedCrop() async throws {
        _ = NSApplication.shared
        let overlay = ScreenshotOverlay(size: bounds.size, visibleArea: bounds, image: try screen())
        let window = host(overlay)
        defer { window.contentView = nil; window.close() }
        var confirmed: [ScreenshotCrop] = []
        overlay.onConfirm = { if let crop = $0 { confirmed.append(crop) } }
        overlay.onCancel = { XCTFail("Unexpected cancellation") }
        let layers = try XCTUnwrap(overlay.layer?.sublayers)
        overlay.mouseDown(with: try mouse(.leftMouseDown, 150, 270, in: window))
        let start = ContinuousClock.now
        for i in 0..<500 {
            overlay.mouseDragged(with: try mouse(.leftMouseDragged, CGFloat(i % 150), 200, in: window))
        }
        print("Screenshot overlay, 500 drag events: \(start.duration(to: .now))")
        XCTAssertEqual(overlay.layer?.sublayers, layers)
        XCTAssertNil(overlay.controls)
        overlay.confirm()
        XCTAssertTrue(confirmed.isEmpty)
        overlay.mouseUp(with: try mouse(.leftMouseUp, 10, 200, in: window))
        XCTAssertTrue(confirmed.isEmpty)
        try await click("checkmark", on: overlay, in: window)
        overlay.confirm()
        XCTAssertEqual(confirmed.count, 1)
        XCTAssertNil(overlay.controls)
        let crop = try XCTUnwrap(confirmed.first)
        let snapshot = ComposerImagePasteboard.Snapshot(items: [[.screenshot(crop)]])
        let full = await ComposerImagePreparation.shared.prepare(snapshot, capacity: 0)
        XCTAssertTrue(full.truncated && full.images.isEmpty)
        let batch = await ComposerImagePreparation.shared.prepare(snapshot, capacity: 1)
        defer { batch.cleanup() }
        XCTAssertEqual(batch.failed, 0)
        XCTAssertEqual(batch.images.count, 1)
        let url = try XCTUnwrap(batch.images.first?.url)
        XCTAssertEqual(url.pathExtension, "png")
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = ComposerDraftImageStore(directory: directory)
        let attachment = try await store.importImage(at: url)
        try await store.save(.init(text: "existing text", images: [attachment]), sessionID: "source")
        let draft = try await store.load(sessionID: "source")
        XCTAssertEqual(draft?.text, "existing text")
        XCTAssertEqual(draft?.images, [attachment])
        let file = try XCTUnwrap(attachment.local?.fileURL)
        let bitmap = try XCTUnwrap(NSBitmapImageRep(data: Data(contentsOf: file)))
        XCTAssertEqual(bitmap.pixelsWide, 280)
        XCTAssertEqual(bitmap.pixelsHigh, 140)
        let pixel = try XCTUnwrap(bitmap.colorAt(x: 20, y: 20)?.usingColorSpace(.deviceRGB))
        XCTAssertGreaterThan(pixel.redComponent, 0.95)
        XCTAssertLessThan(pixel.blueComponent, 0.05)
    }

    func testRectangleDragPreservesSelectionAndAttachesOnlyTheFinalHollowOutline() async throws {
        _ = NSApplication.shared
        let overlay = ScreenshotOverlay(size: bounds.size, visibleArea: bounds, image: try screen())
        let window = host(overlay)
        defer { window.contentView = nil; window.close() }
        var confirmed: [ScreenshotCrop] = []
        overlay.onConfirm = { if let crop = $0 { confirmed.append(crop) } }
        overlay.mouseDown(with: try mouse(.leftMouseDown, 40, 20, in: window))
        overlay.mouseUp(with: try mouse(.leftMouseUp, 300, 140, in: window))
        let controls = try XCTUnwrap(overlay.controls)
        try await click("rectangle", on: overlay, in: window)
        overlay.mouseDown(with: try mouse(.leftMouseDown, 50, 40, in: window))
        overlay.mouseUp(with: try mouse(.leftMouseUp, 390, 260, in: window))
        XCTAssertEqual(overlay.rectangle, CGRect(x: 50, y: 40, width: 250, height: 100))
        let layers = try XCTUnwrap(overlay.layer?.sublayers)
        overlay.mouseDown(with: try mouse(.leftMouseDown, 230, 120, in: window))
        let start = ContinuousClock.now
        for i in 0..<500 {
            overlay.mouseDragged(with: try mouse(.leftMouseDragged, 90 + CGFloat(i % 100), 80, in: window))
        }
        print("Screenshot rectangle, 500 drag events: \(start.duration(to: .now))")
        XCTAssertEqual(overlay.rectangle, CGRect(x: 189, y: 80, width: 41, height: 40))
        XCTAssertEqual(overlay.layer?.sublayers, layers)
        overlay.confirm()
        overlay.mouseUp(with: try mouse(.leftMouseUp, 90, 80, in: window))
        XCTAssertTrue(confirmed.isEmpty)
        XCTAssertEqual(overlay.rectangle, CGRect(x: 90, y: 80, width: 140, height: 40))
        XCTAssertEqual(overlay.selection, CGRect(x: 40, y: 20, width: 260, height: 120))
        XCTAssertTrue(overlay.controls === controls)
        try await click("checkmark", on: overlay, in: window)
        XCTAssertEqual(confirmed.count, 1)
        let crop = try XCTUnwrap(confirmed.first)
        let snapshot = ComposerImagePasteboard.Snapshot(items: [[.screenshot(crop)]])
        let batch = await ComposerImagePreparation.shared.prepare(snapshot, capacity: 1)
        defer { batch.cleanup() }
        let file = try XCTUnwrap(batch.images.first?.url)
        let bitmap = try XCTUnwrap(NSBitmapImageRep(data: Data(contentsOf: file)))
        XCTAssertEqual(bitmap.pixelsWide, 520)
        XCTAssertEqual(bitmap.pixelsHigh, 240)
        // The 2 pt stroke occupies four pixels inside each edge, in top-left image coordinates.
        for (x, y) in [(100, 60), (103, 60), (379, 60), (200, 40), (200, 119)] {
            let pixel = try XCTUnwrap(bitmap.colorAt(x: x, y: y)?.usingColorSpace(.sRGB))
            XCTAssertGreaterThan(pixel.redComponent, 0.95)
            XCTAssertLessThan(pixel.blueComponent, 0.05)
        }
        for (x, y) in [(99, 60), (104, 60), (200, 60), (200, 180), (20, 60)] {
            let pixel = try XCTUnwrap(bitmap.colorAt(x: x, y: y)?.usingColorSpace(.sRGB))
            XCTAssertGreaterThan(pixel.blueComponent, 0.95)
        }
    }

    func testOneXOutlineStaysInsideCropEdgesWithoutFlippingItsContents() throws {
        let frame = CGRect(x: 0, y: 0, width: 800, height: 600)
        let selection = CGRect(x: 80, y: 250, width: 60, height: 100)
        let crop = try XCTUnwrap(ScreenshotCrop(image: screen(), bounds: frame, selection: selection,
                                                rectangle: selection))
        let bitmap = NSBitmapImageRep(cgImage: try XCTUnwrap(crop.rendered()))
        for (x, y) in [(0, 70), (1, 70), (59, 70), (30, 99), (30, 20)] {
            let pixel = try XCTUnwrap(bitmap.colorAt(x: x, y: y)?.usingColorSpace(.sRGB))
            XCTAssertGreaterThan(pixel.redComponent, 0.95)
        }
        for (x, y) in [(2, 70), (57, 70), (30, 97)] {
            let pixel = try XCTUnwrap(bitmap.colorAt(x: x, y: y)?.usingColorSpace(.sRGB))
            XCTAssertGreaterThan(pixel.blueComponent, 0.95)
        }
    }

    func testRectangleModeIgnoresOutsideStartsAndResetsWhenReselecting() async throws {
        _ = NSApplication.shared
        let overlay = ScreenshotOverlay(size: bounds.size, visibleArea: bounds, image: try screen())
        let window = host(overlay)
        defer { window.contentView = nil; window.close() }
        overlay.mouseDown(with: try mouse(.leftMouseDown, 20, 20, in: window))
        overlay.mouseUp(with: try mouse(.leftMouseUp, 200, 140, in: window))
        let selection = try XCTUnwrap(overlay.selection)
        try await click("rectangle", on: overlay, in: window)
        overlay.mouseDown(with: try mouse(.leftMouseDown, 250, 100, in: window))
        overlay.mouseUp(with: try mouse(.leftMouseUp, 80, 90, in: window))
        XCTAssertEqual(overlay.selection, selection)
        XCTAssertNil(overlay.rectangle)
        overlay.mouseDown(with: try mouse(.leftMouseDown, 80, 90, in: window))
        overlay.mouseUp(with: try mouse(.leftMouseUp, 82, 60, in: window))
        XCTAssertNil(overlay.rectangle)
        overlay.mouseDown(with: try mouse(.leftMouseDown, 80, 90, in: window))
        overlay.mouseUp(with: try mouse(.leftMouseUp, 0, 0, in: window))
        XCTAssertEqual(overlay.rectangle, CGRect(x: 20, y: 20, width: 60, height: 70))
        overlay.mouseDown(with: try mouse(.leftMouseDown, 80, 90, in: window))
        overlay.mouseUp(with: try mouse(.leftMouseUp, 80, 90, in: window))
        XCTAssertNil(overlay.rectangle)
        XCTAssertEqual(overlay.selection, selection)
        overlay.mouseDown(with: try mouse(.leftMouseDown, 80, 90, in: window))
        overlay.mouseUp(with: try mouse(.leftMouseUp, 160, 120, in: window))
        try await click("rectangle", on: overlay, in: window)
        XCTAssertNotNil(overlay.rectangle)
        overlay.mouseDown(with: try mouse(.leftMouseDown, 100, 100, in: window))
        overlay.mouseUp(with: try mouse(.leftMouseUp, 300, 200, in: window))
        XCTAssertNil(overlay.rectangle)
        XCTAssertEqual(overlay.selection, CGRect(x: 100, y: 100, width: 200, height: 100))
    }

    func testClickWithoutDragRedrawAndCancelNeverAttach() async throws {
        _ = NSApplication.shared
        let overlay = ScreenshotOverlay(size: bounds.size, visibleArea: bounds, image: try screen())
        let window = host(overlay)
        window.appearance = NSAppearance(named: .darkAqua)
        defer { window.contentView = nil; window.close() }
        var cancellations = 0
        overlay.onCancel = { cancellations += 1 }
        overlay.onConfirm = { _ in XCTFail("Cancelled capture must not be attached") }
        overlay.mouseDown(with: try mouse(.leftMouseDown, 100, 100, in: window))
        overlay.mouseUp(with: try mouse(.leftMouseUp, 100, 100, in: window))
        XCTAssertNil(overlay.controls)
        overlay.mouseDown(with: try mouse(.leftMouseDown, 30, 20, in: window))
        overlay.mouseUp(with: try mouse(.leftMouseUp, 100, 100, in: window))
        XCTAssertNotNil(overlay.controls)
        overlay.mouseDown(with: try mouse(.leftMouseDown, 300, 230, in: window))
        XCTAssertNil(overlay.controls)
        overlay.mouseUp(with: try mouse(.leftMouseUp, 380, 280, in: window))
        XCTAssertEqual(overlay.selection, CGRect(x: 300, y: 230, width: 80, height: 50))
        try await click("rectangle", on: overlay, in: window)
        overlay.mouseDown(with: try mouse(.leftMouseDown, 320, 240, in: window))
        overlay.mouseUp(with: try mouse(.leftMouseUp, 360, 265, in: window))
        XCTAssertNotNil(overlay.rectangle)
        try await click("xmark", on: overlay, in: window)
        XCTAssertEqual(cancellations, 1)
    }

    func testEscapeCancelsBeforeSelection() throws {
        _ = NSApplication.shared
        let panel = ScreenshotPanel(contentRect: bounds, styleMask: .borderless, backing: .buffered, defer: false)
        panel.isReleasedWhenClosed = false
        defer { panel.contentView = nil; panel.close() }
        let overlay = ScreenshotOverlay(size: bounds.size, visibleArea: bounds, image: try screen())
        panel.contentView = overlay
        var cancellations = 0
        overlay.onCancel = { cancellations += 1 }
        let escape = try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [],
            timestamp: 0, windowNumber: panel.windowNumber, context: nil, characters: "\u{1b}",
            charactersIgnoringModifiers: "\u{1b}", isARepeat: false, keyCode: 53))
        panel.sendEvent(escape)
        XCTAssertEqual(cancellations, 1)
    }

    func testAccessDenialAndCancellationReleaseCaptureForRetryWithoutReadingDesktop() async {
        _ = NSApplication.shared
        var requests = 0
        let screenshot = ComposerScreenshot(requestAccess: { requests += 1; return false })
        screenshot.start { _ in XCTFail("Unexpected screenshot") } onFailure: { _ in XCTFail("Cancelled") }
        screenshot.cancel()
        for _ in 0..<2 {
            let failed = expectation(description: "Denied permission")
            screenshot.start { _ in XCTFail("Unexpected screenshot") } onFailure: { message in
                XCTAssertFalse(message.isEmpty)
                failed.fulfill()
            }
            let result = await XCTWaiter.fulfillment(of: [failed], timeout: 2)
            XCTAssertEqual(result, .completed)
        }
        XCTAssertEqual(requests, 2)
    }
}
