import AppKit
import CorptieConversation
import QuartzCore

/// A static alpha mask of the application mark, without the Dock icon's tile.
/// Cached raster representations avoid keeping live layers in the menu bar.
@MainActor
enum CorptieStatusIcon {
    static let image: NSImage = {
        let size = NSSize(width: 18, height: 18)
        let image = NSImage(size: size)
        let root = CALayer()
        root.bounds = CGRect(x: 0, y: 0, width: 640, height: 640)
        let artwork = CorptieLogoArtworkLayer()
        artwork.position = CGPoint(x: 320, y: 320)
        artwork.setNeutralColor(NSColor.black.cgColor)
        root.addSublayer(artwork)

        for scale in [1, 2, 3] {
            let pixels = 18 * scale
            guard let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil,
                pixelsWide: pixels, pixelsHigh: pixels, bitsPerSample: 8,
                samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
                colorSpaceName: .deviceRGB, bytesPerRow: pixels * 4, bitsPerPixel: 32),
                  let graphics = NSGraphicsContext(bitmapImageRep: bitmap) else { continue }
            let context = graphics.cgContext
            context.saveGState()
            // The shared artwork uses top-down design coordinates.
            context.translateBy(x: 0, y: CGFloat(pixels))
            context.scaleBy(x: CGFloat(pixels) / 640, y: -CGFloat(pixels) / 640)
            root.render(in: context)
            // Retain each shape's alpha, including the three colored nodes.
            context.setBlendMode(.sourceIn)
            context.setFillColor(NSColor.black.cgColor)
            context.fill(root.bounds)
            context.restoreGState()
            bitmap.size = size
            image.addRepresentation(bitmap)
        }
        image.isTemplate = true
        image.accessibilityDescription = CorptieAppEnvironment.appName
        return image
    }()
}
