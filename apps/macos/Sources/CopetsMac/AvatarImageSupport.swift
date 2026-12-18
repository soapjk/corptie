import AppKit
import CorptieConversation
import ImageIO
import UniformTypeIdentifiers

enum AvatarImageSupport {
    static let allowedContentTypes: [UTType] = [
        .gif,
        .png,
        .jpeg,
        .heic,
        .tiff,
        .svg,
        .image
    ]

    /// Full-fidelity load. Kept for editing / export surfaces that need the original.
    static func loadImage(at path: String) -> NSImage? {
        NSImage(contentsOfFile: path)
    }

    // MARK: - Shared display cache

    /// The same avatar path is rendered in the session list, message cards,
    /// title badges, orbs and the role detail page at the same time. Each
    /// `AnimatedAvatarImage` used to call `NSImage(contentsOfFile:)` on its own,
    /// which decodes a fresh full-resolution bitmap per view (measured: one
    /// 9.24 MB PNG repeated 57 times). Display surfaces therefore share one
    /// downsampled image instead of multiplying decoded bytes by view count.
    @MainActor private static let displayCache: NSCache<NSString, NSImage> = {
        let cache = NSCache<NSString, NSImage>()
        cache.totalCostLimit = 24 * 1024 * 1024
        cache.countLimit = 48
        return cache
    }()

    private enum DisplaySource: Sendable {
        case thumbnail(CGImage)
        case original(Data)
    }

    @MainActor private static var loading: [String: Task<DisplaySource?, Never>] = [:]

    /// Built-ins are already cached. Metadata and downsampling for custom files
    /// must not run on the table's cell binding or layout path.
    @MainActor static func displayImage(at path: String) async -> NSImage? {
        if BuiltinRoleAvatarCatalog.id(from: path) != nil { return BuiltinRoleAvatarImage.image(for: path) }
        let key = await Task.detached(priority: .utility) { cacheKey(for: path) }.value
        guard !Task.isCancelled else { return nil }
        if let cached = displayCache.object(forKey: key as NSString) { return cached }
        let work: Task<DisplaySource?, Never>
        if let existing = loading[key] {
            work = existing
        } else {
            work = Task.detached(priority: .utility) { decodeDisplayImage(at: path) }
            loading[key] = work
        }
        let source = await work.value
        // Several rows may await the same decode. A cancelled row may finish
        // populating the cache, but its caller must never install the image.
        if loading[key] == work { loading[key] = nil }
        if let cached = displayCache.object(forKey: key as NSString) { return cached }
        guard let source else { return nil }
        let image: NSImage
        let cost: Int
        switch source {
        case .thumbnail(let bitmap):
            image = NSImage(cgImage: bitmap, size: NSSize(width: CGFloat(bitmap.width) / 2,
                                                         height: CGFloat(bitmap.height) / 2))
            cost = bitmap.bytesPerRow * bitmap.height
        case .original(let data):
            guard let original = NSImage(data: data) else { return nil }
            image = original
            let rep = original.representations.first
            cost = max(data.count, (rep?.pixelsWide ?? 0) * (rep?.pixelsHigh ?? 0) * 4)
        }
        displayCache.setObject(image, forKey: key as NSString, cost: cost)
        return image
    }

    private static func cacheKey(for path: String) -> String {
        guard let attributes = try? FileManager.default.attributesOfItem(atPath: path),
              let size = attributes[.size] as? NSNumber,
              let modified = attributes[.modificationDate] as? Date else { return path }
        return "\(path)|\(size.uint64Value)|\(modified.timeIntervalSince1970)"
    }

    private static func decodeDisplayImage(at path: String) -> DisplaySource? {
        let url = URL(fileURLWithPath: path)
        // Preserve all frames for animated formats and the SVG representation.
        func original() -> DisplaySource? { (try? Data(contentsOf: url)).map(DisplaySource.original) }
        guard let source = CGImageSourceCreateWithURL(url as CFURL, nil),
              CGImageSourceGetCount(source) == 1 else { return original() }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: 256,
            kCGImageSourceShouldCacheImmediately: true
        ]
        guard let bitmap = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else {
            return original()
        }
        return .thumbnail(bitmap)
    }
}
