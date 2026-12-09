import AppKit

/// A static alpha mask of the application mark, without the Dock icon's tile.
/// Cached raster representations avoid keeping live layers in the menu bar.
@MainActor
enum CorptieStatusIcon {
    static let image = makeImage(development: false)
    static let developmentImage = makeImage(development: true)

    private static func makeImage(development: Bool) -> NSImage {
        let size = NSSize(width: 18, height: 18)
        let image = NSImage(size: size)
        for scale in [1, 2, 3] {
            let pixels = 18 * scale
            guard let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil,
                pixelsWide: pixels, pixelsHigh: pixels, bitsPerSample: 8,
                samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
                colorSpaceName: .deviceRGB, bytesPerRow: pixels * 4, bitsPerPixel: 32),
                  let graphics = NSGraphicsContext(bitmapImageRep: bitmap) else { continue }
            let context = graphics.cgContext
            context.saveGState()
            context.translateBy(x: 0, y: CGFloat(pixels))
            context.scaleBy(x: CGFloat(scale), y: -CGFloat(scale))
            context.translateBy(x: development ? 8 : 9, y: 9)
            context.rotate(by: 8 * .pi / 180)
            context.setFillColor(NSColor.black.cgColor)
            // Separate the knot from the blade so both read at 18 points.
            context.addLines(between: [CGPoint(x: -2.8, y: -8.4), CGPoint(x: 2.8, y: -8.4),
                                       CGPoint(x: 1.3, y: -5), CGPoint(x: -1.3, y: -5)])
            context.closePath()
            context.fillPath()
            context.addLines(between: [CGPoint(x: -1.25, y: -4.2), CGPoint(x: 1.25, y: -4.2),
                                       CGPoint(x: 3.1, y: 5.5), CGPoint(x: 0, y: 8.5),
                                       CGPoint(x: -3.1, y: 5.5)])
            context.closePath()
            context.fillPath()
            // The two coloured stripes become transparent cuts in a template image.
            context.setBlendMode(.clear)
            context.setLineWidth(0.8)
            for y in [CGFloat(1.5), 3.5] {
                context.move(to: CGPoint(x: -3.5, y: y + 1.5))
                context.addLine(to: CGPoint(x: 3.5, y: y - 1.5))
            }
            context.strokePath()
            context.restoreGState()
            if development {
                NSGraphicsContext.saveGraphicsState()
                NSGraphicsContext.current = graphics
                context.saveGState()
                context.scaleBy(x: CGFloat(scale), y: CGFloat(scale))
                // Knock out only the lower-right badge area so the small text
                // stays legible where it overlaps the original mark.
                context.setBlendMode(.clear)
                context.fill(CGRect(x: 7, y: 0, width: 11, height: 6))
                context.setBlendMode(.normal)
                ("dev" as NSString).draw(at: NSPoint(x: 7.5, y: 0), withAttributes: [
                    .font: NSFont.systemFont(ofSize: 5.5, weight: .bold),
                    .foregroundColor: NSColor.black
                ])
                context.restoreGState()
                NSGraphicsContext.restoreGraphicsState()
            }
            bitmap.size = size
            image.addRepresentation(bitmap)
        }
        image.isTemplate = true
        image.accessibilityDescription = CorptieAppEnvironment.appName
        return image
    }
}
