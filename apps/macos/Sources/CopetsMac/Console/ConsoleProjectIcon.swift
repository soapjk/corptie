import AppKit
import Foundation
import ImageIO
import os
import SwiftUI

struct ConsoleProjectIconSource: Hashable {
    let avatar: String?
    let root: String?
}

actor ConsoleProjectIconLoader {
    static let shared = ConsoleProjectIconLoader()
    private struct Entry: Sendable {
        let image: CGImage?
        let expiry: Date
    }
    private let cache = OSAllocatedUnfairLock(initialState: [ConsoleProjectIconSource: Entry]())

    // A remounted header can paint its last thumbnail in its first frame.
    // Refreshing an expired entry stays on the loader actor.
    nonisolated func displayedImage(for source: ConsoleProjectIconSource) -> CGImage? {
        cache.withLock { $0[source]?.image }
    }

    func image(for source: ConsoleProjectIconSource) -> CGImage? {
        if let entry = cache.withLock({ $0[source] }), entry.expiry > Date() { return entry.image }
        let result = resolve(source)
        cache.withLock { entries in
            if entries.count >= 512, entries[source] == nil, let key = entries.keys.first {
                entries.removeValue(forKey: key)
            }
            entries[source] = Entry(image: result, expiry: Date().addingTimeInterval(result == nil ? 60 : 600))
        }
        return result
    }

    private func resolve(_ source: ConsoleProjectIconSource) -> CGImage? {
        if let avatar = source.avatar, avatar.hasPrefix("/"),
           let image = thumbnail(URL(fileURLWithPath: avatar)) { return image }
        guard let path = source.root, path.hasPrefix("/") else { return nil }
        let root = URL(fileURLWithPath: path).resolvingSymlinksInPath()
        func local(_ relative: String) -> URL? {
            let file = root.appendingPathComponent(relative).standardizedFileURL.resolvingSymlinksInPath()
            return file.path.hasPrefix(root.path + "/") ? file : nil
        }
        struct ProjectFile: Decodable { let iconPath: String? }
        if let file = local("t3.json"), let handle = try? FileHandle(forReadingFrom: file) {
            defer { try? handle.close() }
            if let data = try? handle.read(upToCount: 128 * 1024),
               let declared = try? JSONDecoder().decode(ProjectFile.self, from: data).iconPath,
               let file = local(declared), let image = thumbnail(file) { return image }
        }
        for name in Self.candidates {
            if let file = local(name), let image = thumbnail(file) { return image }
        }
        func declaredIcon(prefix: String) -> CGImage? {
            for name in ["index.html", "public/index.html", "src/index.html"] {
                guard let file = local(prefix + name), let handle = try? FileHandle(forReadingFrom: file) else { continue }
                defer { try? handle.close() }
                guard let data = try? handle.read(upToCount: 128 * 1024) else { continue }
                let html = String(decoding: data, as: UTF8.self)
                for tag in html.matches(of: #/(?i)<link\b[^<>]*>/#) {
                    let text = tag.output
                    guard text.contains(#/(?i)\brel\s*=\s*["'](?:shortcut\s+)?icon["']/#),
                          let match = text.firstMatch(of: #/(?i)\bhref\s*=\s*["']([^"'?#]+)/#) else { continue }
                    let href = String(match.1)
                    guard !href.contains(":"), !href.hasPrefix("//") else { continue }
                    let relative = String(href.drop(while: { $0 == "/" }))
                    for candidate in ["public/" + relative, relative] {
                        if let file = local(prefix + candidate), let image = thumbnail(file) { return image }
                    }
                }
            }
            return nil
        }
        if let image = declaredIcon(prefix: "") { return image }
        guard let web = local("web"), (try? web.resourceValues(forKeys: [.isDirectoryKey]))?.isDirectory == true else { return nil }
        if let image = declaredIcon(prefix: "web/") { return image }
        for name in ["public/favicon.svg", "public/favicon.ico", "public/favicon.png", "favicon.png", "favicon.svg", "favicon.ico"] {
            if let file = local("web/" + name), let image = thumbnail(file) { return image }
        }
        return nil
    }

    private func thumbnail(_ file: URL) -> CGImage? {
        guard let info = try? file.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey]),
              info.isRegularFile == true, let size = info.fileSize, size <= 8 * 1024 * 1024 else { return nil }
        if file.pathExtension.lowercased() == "svg" {
            guard let image = NSImage(contentsOf: file), image.isValid,
                  image.size.width > 0, image.size.height > 0 else { return nil }
            let scale = 48 / max(image.size.width, image.size.height)
            let width = max(1, Int((image.size.width * scale).rounded()))
            let height = max(1, Int((image.size.height * scale).rounded()))
            guard let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8,
                bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
            NSGraphicsContext.saveGraphicsState()
            defer { NSGraphicsContext.restoreGraphicsState() }
            NSGraphicsContext.current = NSGraphicsContext(cgContext: context, flipped: false)
            image.draw(in: CGRect(x: 0, y: 0, width: width, height: height))
            return context.makeImage()
        }
        guard let source = CGImageSourceCreateWithURL(file as CFURL, nil) else { return nil }
        return CGImageSourceCreateThumbnailAtIndex(source, 0, [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceThumbnailMaxPixelSize: 48,
            kCGImageSourceShouldCacheImmediately: true
        ] as CFDictionary)
    }

    private static let candidates = [
        "favicon.svg", "favicon.ico", "favicon.png", "public/favicon.svg", "public/favicon.ico",
        "public/favicon.png", "app/favicon.ico", "app/favicon.png", "app/icon.svg", "app/icon.png",
        "app/icon.ico", "src/favicon.ico", "src/favicon.svg", "src/app/favicon.ico", "src/app/icon.svg",
        "src/app/icon.png", "assets/icon.svg", "assets/icon.png", "assets/logo.svg", "assets/logo.png",
        ".idea/icon.svg", "Resources/AppIcon.icns", "AppIcon.icns", "apps/macos/Sources/CopetsMac/Resources/AppIcon.icns"
    ]
}

struct ConsoleProjectIcon: View {
    let source: ConsoleProjectIconSource
    let isExpanded: Bool
    @State private var resolved: (source: ConsoleProjectIconSource, image: CGImage?)?

    private var image: CGImage? {
        if let resolved, resolved.source == source { return resolved.image }
        return ConsoleProjectIconLoader.shared.displayedImage(for: source)
    }

    var body: some View {
        Group {
            if let image {
                Image(decorative: image, scale: 2).resizable().scaledToFit()
            } else {
                ProjectOutlineFolderIcon(isExpanded: isExpanded)
                    .stroke(.secondary, style: StrokeStyle(lineWidth: 1.2, lineCap: .round, lineJoin: .round))
                    .frame(height: 14)
            }
        }
        .frame(width: 18, height: 18)
        .accessibilityHidden(true)
        .task(id: source) {
            let loaded = await ConsoleProjectIconLoader.shared.image(for: source)
            if !Task.isCancelled { resolved = (source, loaded) }
        }
    }
}
