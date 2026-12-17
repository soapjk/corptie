import AppKit
import CorptieConversation
import SwiftUI

enum ScreenshotLayout {
    static func selection(from start: CGPoint, to end: CGPoint, in bounds: CGRect) -> CGRect? {
        let rect = CGRect(x: min(start.x, end.x), y: min(start.y, end.y),
                          width: abs(end.x - start.x), height: abs(end.y - start.y)).intersection(bounds)
        return rect.isEmpty ? nil : rect
    }

    /// AppKit's unflipped, display-local points to top-left image pixels.
    static func pixels(for selection: CGRect, in bounds: CGRect, image: CGImage) -> CGRect {
        let sx = CGFloat(image.width) / bounds.width
        let sy = CGFloat(image.height) / bounds.height
        return CGRect(x: (selection.minX - bounds.minX) * sx, y: (bounds.maxY - selection.maxY) * sy,
                      width: selection.width * sx, height: selection.height * sy)
            .integral.intersection(CGRect(x: 0, y: 0, width: image.width, height: image.height))
    }

    static func controls(for selection: CGRect, size: CGSize, visibleArea: CGRect) -> CGRect {
        let gap: CGFloat = 6
        let safe = visibleArea.insetBy(dx: gap, dy: gap)
        let x = min(max(selection.maxX - size.width, safe.minX), safe.maxX - size.width)
        let below = selection.minY - gap - size.height
        let above = selection.maxY + gap
        let y: CGFloat
        if below >= safe.minY {
            y = below
        } else if above + size.height <= safe.maxY {
            y = above
        } else {
            y = selection.minY + gap
        }
        return CGRect(x: x, y: min(max(y, safe.minY), safe.maxY - size.height),
                      width: size.width, height: size.height)
    }
}

/// Only the selected pixels and optional outline go to the image worker.
struct ScreenshotCrop: Sendable {
    static let strokeWidth: CGFloat = 2
    static let red = CGColor(srgbRed: 1, green: 0, blue: 0, alpha: 1)

    let image: CGImage
    private let rectangle: CGRect?
    private let pixelWidth: CGFloat

    init?(image: CGImage, bounds: CGRect, selection: CGRect, rectangle: CGRect?) {
        let pixels = ScreenshotLayout.pixels(for: selection, in: bounds, image: image)
        guard let crop = image.cropping(to: pixels) else { return nil }
        self.image = crop
        pixelWidth = Self.strokeWidth * CGFloat(image.width) / bounds.width
        self.rectangle = rectangle.map {
            // Cropping uses a top-left origin, but the bitmap context draws from the bottom left.
            let box = ScreenshotLayout.pixels(for: $0, in: bounds, image: image)
            return CGRect(x: box.minX - pixels.minX, y: pixels.maxY - box.maxY,
                          width: box.width, height: box.height)
        }
    }

    func rendered() -> CGImage? {
        guard let rectangle else { return image }
        guard let context = CGContext(data: nil, width: image.width, height: image.height,
            bitsPerComponent: 8, bytesPerRow: 0, space: image.colorSpace ?? CGColorSpaceCreateDeviceRGB(),
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
        context.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
        context.setStrokeColor(Self.red)
        // Match CALayer's inside border even when the box touches the edge of the crop.
        context.stroke(rectangle.insetBy(dx: pixelWidth / 2, dy: pixelWidth / 2), width: pixelWidth)
        return context.makeImage()
    }
}

@MainActor @Observable
final class ScreenshotRectangleTool {
    var isActive = false
}

/// One frozen display per panel. Mouse moves only update layer geometry,
/// never the screenshot or the composer's SwiftUI state.
final class ScreenshotOverlay: NSView {
    var onBegin: (ScreenshotOverlay) -> Void = { _ in }
    var onCancel: () -> Void = {}
    var onConfirm: (ScreenshotCrop?) -> Void = { _ in }
    private let image: CGImage
    private let visibleArea: CGRect
    private let scrims = (0..<4).map { _ in CALayer() }
    private let border = CALayer()
    private let tool = ScreenshotRectangleTool()
    private let outline = CALayer()
    private var dragStart: CGPoint?
    private(set) var rectangle: CGRect?
    private(set) var selection: CGRect?
    private(set) var controls: NSView?

    init(size: CGSize, visibleArea: CGRect, image: CGImage) {
        self.visibleArea = visibleArea
        self.image = image
        super.init(frame: CGRect(origin: .zero, size: size))
        wantsLayer = true
        let backdrop = CALayer()
        backdrop.frame = bounds
        backdrop.contents = image
        layer?.addSublayer(backdrop)
        for scrim in scrims {
            scrim.backgroundColor = NSColor.black.withAlphaComponent(0.5).cgColor
            layer?.addSublayer(scrim)
        }
        border.borderWidth = 1
        border.borderColor = NSColor.white.cgColor
        layer?.addSublayer(border)
        outline.borderWidth = ScreenshotCrop.strokeWidth
        outline.borderColor = ScreenshotCrop.red
        layer?.addSublayer(outline)
        updateSelection(nil)
        setAccessibilityLabel(L10n("拖动框选截图区域，按 Esc 取消。"))
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func resetCursorRects() {
        addCursorRect(bounds, cursor: .crosshair)
        if let controls { addCursorRect(controls.frame, cursor: .arrow) }
    }

    override func mouseDown(with event: NSEvent) {
        if let window, window.canBecomeKey, !window.isKeyWindow { window.makeKey() }
        let point = convert(event.locationInWindow, from: nil)
        if tool.isActive {
            guard selection?.contains(point) == true else { return }
        } else {
            onBegin(self)
            clearSelection()
        }
        dragStart = point
    }

    override func mouseDragged(with event: NSEvent) {
        drag(to: event.locationInWindow)
    }

    override func mouseUp(with event: NSEvent) {
        guard dragStart != nil else { return }
        drag(to: event.locationInWindow)
        dragStart = nil
        guard !tool.isActive, let selection else { return }
        let bar = NSHostingView(rootView: ScreenshotControls(
            tool: tool,
            cancel: { [weak self] in self?.onCancel() },
            confirm: { [weak self] in self?.confirm() }))
        bar.frame = ScreenshotLayout.controls(for: selection, size: bar.fittingSize, visibleArea: visibleArea)
        controls = bar
        addSubview(bar)
        window?.invalidateCursorRects(for: self)
    }

    override func rightMouseDown(with event: NSEvent) { onCancel() }

    private func drag(to point: CGPoint) {
        guard let dragStart else { return }
        let end = convert(point, from: nil)
        if tool.isActive, let selection {
            // A click clears the previous outline. Tiny drags must not produce a solid box.
            guard let box = ScreenshotLayout.selection(from: dragStart, to: end, in: selection),
                  min(box.width, box.height) > 2 * ScreenshotCrop.strokeWidth else {
                updateRectangle(nil)
                return
            }
            updateRectangle(box)
            return
        }
        let rect = ScreenshotLayout.selection(from: dragStart, to: end, in: bounds)
        if selection != rect { updateSelection(rect) }
    }

    private func updateRectangle(_ rect: CGRect?) {
        guard rectangle != rect else { return }
        rectangle = rect
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        outline.frame = rect ?? .zero
        CATransaction.commit()
    }

    func clearSelection() {
        dragStart = nil
        tool.isActive = false
        updateRectangle(nil)
        controls?.removeFromSuperview()
        controls = nil
        window?.invalidateCursorRects(for: self)
        updateSelection(nil)
    }

    func confirm() {
        guard dragStart == nil, let selection, controls != nil else { return }
        let crop = ScreenshotCrop(image: image, bounds: bounds, selection: selection, rectangle: rectangle)
        clearSelection()
        onConfirm(crop)
    }

    private func updateSelection(_ rect: CGRect?) {
        selection = rect
        let cutout = rect ?? .zero
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        scrims[0].frame = CGRect(x: 0, y: 0, width: bounds.width, height: cutout.minY)
        scrims[1].frame = CGRect(x: 0, y: cutout.maxY, width: bounds.width, height: bounds.height - cutout.maxY)
        scrims[2].frame = CGRect(x: 0, y: cutout.minY, width: cutout.minX, height: cutout.height)
        scrims[3].frame = CGRect(x: cutout.maxX, y: cutout.minY, width: bounds.width - cutout.maxX, height: cutout.height)
        border.frame = cutout
        border.isHidden = rect == nil
        CATransaction.commit()
    }
}

struct ScreenshotControls: View {
    let tool: ScreenshotRectangleTool
    let cancel: () -> Void
    let confirm: () -> Void

    var body: some View {
        HStack(spacing: 2) {
            button("rectangle", color: tool.isActive ? .red : .primary, label: L10n("绘制矩形"),
                   selected: tool.isActive) { tool.isActive.toggle() }
            Divider().frame(height: 16)
            button("xmark", color: .red, label: L10n("取消截图"), action: cancel)
            Divider().frame(height: 16)
            button("checkmark", color: .green, label: L10n("确认截图"), action: confirm)
        }
        .padding(4)
        .corptieFormPanel()
        .fixedSize()
    }

    private func button(_ symbol: String, color: Color, label: String, selected: Bool = false,
                        action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol).font(.system(size: 15, weight: .semibold))
                .foregroundStyle(color)
                .frame(width: 34, height: 30)
                .contentShape(Rectangle())
        }
        .buttonStyle(CorptieInlineButtonStyle(selected: selected))
        .accessibilityAddTraits(selected ? .isSelected : [])
        .accessibilityLabel(label)
        .accessibilityIdentifier("composer.screenshot." + symbol)
        .help(label)
    }
}
