#if os(macOS)
import CorptieClientCore
import SwiftUI
import UniformTypeIdentifiers

extension ClientResourceSummary {
    var catalogFocus: ClientResourceFocus {
        ClientResourceFocus(id: id, version: matchedVersion, hash: matchedHash)
    }

    var catalogType: UTType? {
        if let previewMime, previewMime != "application/octet-stream",
           let type = UTType(mimeType: previewMime) { return type }
        return UTType(filenameExtension: (title as NSString).pathExtension)
    }

    var catalogTypeName: String {
        if previewMime == "text/markdown" { return "MD" }
        return catalogType?.preferredFilenameExtension?.uppercased()
            ?? previewMime?.split(separator: "/").last.map { String($0.prefix(14)).uppercased() } ?? ""
    }

    var coverTitle: String {
        let ext = (title as NSString).pathExtension
        guard !ext.isEmpty, ext.uppercased() == catalogTypeName, title.count > ext.count + 1 else { return title }
        return String(title.dropLast(ext.count + 1))
    }

    var catalogProjectName: String { projectName.isEmpty ? String(localized: "会话资源", bundle: .module) : projectName }

    var showsDraft: Bool { matchedVersion == nil && previewState == "draft" }

    var thumbnailVersion: Int? {
        guard capabilities.contains("read"), status != "revoked",
              let type = catalogType, type.conforms(to: .image) || type.conforms(to: .pdf),
              let size = previewByteLength, (1...16 * 1024 * 1024).contains(size)
        else { return nil }
        return matchedVersion ?? currentVersion
    }
}

/// Per authorized result set. Serialize local-file requests and decode only
/// the thumbnail, never a full-size image for every visible row.
@MainActor final class ResourceThumbnailCache {
    private let images = NSCache<NSString, CGImage>()
    private var tail: Task<Void, Never>?

    init() {
        images.countLimit = 72
        images.totalCostLimit = 12 * 1024 * 1024
    }

    func image(key: String, load: @escaping @MainActor () async -> CGImage?) async -> CGImage? {
        if let cached = images.object(forKey: key as NSString) { return cached }
        let previous = tail
        let work = Task { [images] () -> CGImage? in
            await previous?.value
            guard !Task.isCancelled else { return nil }
            if let cached = images.object(forKey: key as NSString) { return cached }
            guard let image = await load(), !Task.isCancelled else { return nil }
            images.setObject(image, forKey: key as NSString, cost: image.bytesPerRow * image.height)
            return image
        }
        tail = Task { _ = await work.value }
        return await withTaskCancellationHandler { await work.value } onCancel: { work.cancel() }
    }
}

@MainActor struct ResourcePreviewSource {
    let active: Bool
    let cache: ResourceThumbnailCache
    let devices: [ResourceDevice]
    let file: (@MainActor (ClientResourceFocus) async throws -> URL)?

    init(active: Bool, cache: ResourceThumbnailCache, devices: [ResourceDevice],
         file: (@MainActor (ClientResourceFocus) async throws -> URL)?) {
        self.active = active; self.cache = cache; self.devices = devices; self.file = file
    }
    init(active: Bool, cache: ResourceThumbnailCache, api: @escaping @MainActor () async throws -> ClientResourceAPI,
         file: (@MainActor (ClientResourceFocus) async throws -> URL)?) {
        self.init(active: active, cache: cache, devices: [.init(key: "", name: "", local: true, api: api, openSession: { _ in })], file: file)
    }

    func thumbnail(_ item: ClientResourceSummary, version: Int) async -> CGImage? {
        await cache.image(key: "\(item.id):\(version):\(item.revision)") {
            do {
                guard let device = devices.device(for: item.id) else { return nil }
                let item = try device.original(item)
                let client = try await device.api()
                let detail = try await client.detail(item.id, version: version)
                try Task.checkCancellation()
                let focus = ClientResourceFocus(id: item.id, version: version, hash: item.matchedHash ?? item.previewHash,
                                                projectId: item.projectId)
                let selected = try detail.selection(for: focus)
                guard selected.byteLength == item.previewByteLength, selected.mimeType == item.previewMime else { return nil }
                let target = detail.fileFocus(for: selected, original: focus)
                let pdf = selected.mimeType == "application/pdf"
                if device.local, let file {
                    let url = try await file(target)
                    try Task.checkCancellation()
                    if pdf { return await ResourceImagePreview.pdfCover(url, limit: 560) }
                    return await ResourceImagePreview.load(.file(url), hash: selected.contentHash, limit: 560)
                }
                // Without local file access, limit automatic reads to four pages.
                guard !pdf, selected.byteLength <= 256 * 1024 else { return nil }
                let bytes = try await client.readImage(item.id, version: selected, referenceId: target.referenceId,
                                                       readId: UUID().uuidString)
                try Task.checkCancellation()
                return await ResourceImagePreview.load(.bytes(bytes), limit: 560)
            } catch { return nil }
        }
    }
}

extension ResourceImagePreview {
    static func pdfCover(_ url: URL, limit: Int) async -> CGImage? {
        await Task.detached(priority: .utility) { () -> CGImage? in
            guard let document = CGPDFDocument(url as CFURL), let page = document.page(at: 1) else { return nil }
            let box = page.getBoxRect(.cropBox)
            guard box.width.isFinite, box.height.isFinite, box.width > 0, box.height > 0 else { return nil }
            let scale = CGFloat(limit) / max(box.width, box.height)
            guard scale.isFinite else { return nil }
            let rotated = page.rotationAngle % 180 != 0
            let width = max(1, Int((rotated ? box.height : box.width) * scale))
            let height = max(1, Int((rotated ? box.width : box.height) * scale))
            guard let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
                space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
            else { return nil }
            let rect = CGRect(x: 0, y: 0, width: width, height: height)
            context.setFillColor(CGColor(gray: 1, alpha: 1))
            context.fill(rect)
            context.concatenate(page.getDrawingTransform(.cropBox, rect: rect, rotate: 0, preserveAspectRatio: true))
            context.drawPDFPage(page)
            return context.makeImage()
        }.value
    }
}

struct ResourceLibraryPreview: View {
    let item: ClientResourceSummary
    let source: ResourcePreviewSource
    var large = false
    @State private var thumbnail: CGImage?

    private struct Request: Equatable {
        let cache: ObjectIdentifier
        let id: String
        let version: Int
        let revision: Int
    }

    private var request: Request? {
        guard source.active, let version = item.thumbnailVersion else { return nil }
        return Request(cache: ObjectIdentifier(source.cache), id: item.id, version: version, revision: item.revision)
    }

    var body: some View {
        Group {
            if large {
                Color.primary.opacity(0.055)
                    .aspectRatio(1.76, contentMode: .fit)
                    .overlay {
                        if let thumbnail {
                            Image(decorative: thumbnail, scale: 1).resizable().scaledToFill()
                        } else { paper }
                    }
                    .clipShape(RoundedRectangle(cornerRadius: 10))
                    .overlay { RoundedRectangle(cornerRadius: 10).strokeBorder(.primary.opacity(0.07), lineWidth: 0.5) }
            } else if let thumbnail {
                Image(decorative: thumbnail, scale: 1).resizable().scaledToFit()
                    .frame(width: 37, height: 32).clipShape(RoundedRectangle(cornerRadius: 4))
            } else {
                fileIcon.frame(width: 37, height: 34)
            }
        }
        .accessibilityHidden(true)
        .task(id: request) {
            thumbnail = nil
            guard let request else { return }
            do { try await Task.sleep(for: .milliseconds(140)) } catch { return }
            let result = await source.thumbnail(item, version: request.version)
            if !Task.isCancelled { thumbnail = result }
        }
        .onDisappear { thumbnail = nil }
    }

    @ViewBuilder private var fileIcon: some View {
        if item.catalogType?.conforms(to: .image) == true {
            Image(systemName: "photo").font(.title2).foregroundStyle(.secondary)
        } else {
            Image(systemName: "doc.text").font(.system(size: 26, weight: .light)).foregroundStyle(.secondary)
                .overlay(alignment: .bottomLeading) {
                    if !item.catalogTypeName.isEmpty {
                        Text(verbatim: String(item.catalogTypeName.prefix(5)))
                            .font(.system(size: 8, weight: .bold)).foregroundStyle(.white)
                            .lineLimit(1).fixedSize()
                            .padding(.horizontal, 3).padding(.vertical, 1)
                            .background(item.catalogType == .pdf ? Color.red : Color.secondary, in: RoundedRectangle(cornerRadius: 2))
                            .offset(x: -2)
                    }
                }
        }
    }

    private var paper: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(item.coverTitle).font(.headline).lineLimit(2)
            if !item.summary.isEmpty {
                Text(item.summary).font(.caption).foregroundStyle(.secondary).lineLimit(3)
            } else { fileIcon }
            Spacer(minLength: 0)
        }
        .multilineTextAlignment(.leading)
        .padding(12)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(Color(nsColor: .textBackgroundColor), in: RoundedRectangle(cornerRadius: 5))
        .padding(.horizontal, 17).padding(.top, 13).padding(.bottom, -6)
    }
}
#endif
