import SwiftUI
import Observation
import UIKit
import QuickLook
import ImageIO
import CorptieClientCore
import CorptieConversation

/// Downloads only on explicit user intent, through the existing authenticated
/// transport (LAN and cloud relay). Quick Look owns zoom, rotation and sharing.
struct PadMessageResourceViewer: View {
    let connection: PadConnection
    let sessionID: String
    let itemID: String
    let resource: ConversationLocalResource
    @Environment(\.dismiss) private var dismiss
    @State private var localURL: URL?
    @State private var failure = false
    @State private var retry = 0

    var body: some View {
        NavigationStack {
            Group {
                if let localURL {
                    PadResourceQuickLook(url: localURL)
                } else if failure {
                    ContentUnavailableView {
                        Label("附件暂时无法打开", systemImage: "exclamationmark.triangle")
                    } description: {
                        Text("请检查连接。文件也可能已被移除、超出大小限制，或不在此会话允许访问的范围内。")
                    } actions: {
                        Button("重试") { retry += 1 }.buttonStyle(.corptieAction)
                    }
                } else { ProgressView("正在加载附件…") }
            }
            .navigationTitle(resource.fileName)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("完成") { dismiss() }.buttonStyle(.corptieInline) } }
        }
        .task(id: retry) {
            failure = false
            let directory = FileManager.default.temporaryDirectory.appendingPathComponent("message-resource-\(UUID().uuidString)")
            do {
                let api = ClientSessionAPI(transport: try await connection.transport())
                let bytes = try await api.resource(sessionId: sessionID, itemId: itemID, path: resource.path)
                try Task.checkCancellation()
                let saved = try await Task.detached(priority: .userInitiated) {
                    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
                    let url = directory.appendingPathComponent(resource.fileName)
                    try bytes.write(to: url, options: [.atomic, .completeFileProtection])
                    return url
                }.value
                if Task.isCancelled { try? FileManager.default.removeItem(at: directory); return }
                localURL = saved
            } catch {
                try? FileManager.default.removeItem(at: directory)
                if !Task.isCancelled { failure = true }
            }
        }
        .onDisappear {
            if let localURL { try? FileManager.default.removeItem(at: localURL.deletingLastPathComponent()) }
        }
    }
}

struct PadResourceQuickLook: UIViewControllerRepresentable {
    let url: URL
    final class Coordinator: NSObject, QLPreviewControllerDataSource {
        let url: URL
        init(url: URL) { self.url = url }
        func numberOfPreviewItems(in controller: QLPreviewController) -> Int { 1 }
        func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> QLPreviewItem { url as NSURL }
    }
    func makeCoordinator() -> Coordinator { Coordinator(url: url) }
    func makeUIViewController(context: Context) -> QLPreviewController {
        let controller = QLPreviewController()
        controller.dataSource = context.coordinator
        return controller
    }
    func updateUIViewController(_ controller: QLPreviewController, context: Context) { }
}

/// Only decoded, bounded thumbnails are retained. Scope follows the reliable outbox identity.
@MainActor
enum PadOutgoingPreviews {
    private static let cache: NSCache<NSString, UIImage> = {
        let result = NSCache<NSString, UIImage>()
        result.totalCostLimit = 24 * 1024 * 1024
        result.countLimit = 192
        return result
    }()

    static func draft(_ image: ClientDraftImage) async -> UIImage? {
        let key = image.id.uuidString as NSString
        if let hit = cache.object(forKey: key) { return hit }
        let bitmap = await Task.detached(priority: .utility) {
            guard let source = CGImageSourceCreateWithData(image.data as CFData, nil) else { return nil as CGImage? }
            return CGImageSourceCreateThumbnailAtIndex(source, 0, [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceThumbnailMaxPixelSize: 480
            ] as CFDictionary)
        }.value
        guard let bitmap else { return nil }
        let preview = UIImage(cgImage: bitmap)
        cache.setObject(preview, forKey: key, cost: bitmap.bytesPerRow * bitmap.height)
        return preview
    }

    static func key(server: String, device: String, session: String, message: String, index: Int) -> NSString {
        [server, device, session, message, String(index)].joined(separator: "\u{0}") as NSString
    }

    static func bind(_ image: UIImage, to key: NSString) {
        cache.setObject(image, forKey: key, cost: image.cgImage.map { $0.bytesPerRow * $0.height } ?? 0)
    }

    static func get(_ key: NSString) -> UIImage? { cache.object(forKey: key) }
}

/// Message attachment thumbnails for the iPad timeline. Bytes are fetched once per
/// (session, managedPath), downsampled off the main actor, and the card reads a
/// ready `UIImage` (or a terminal "missing" mark). Same role as the desktop
/// `ChatTimelineImageLoader`; bounded so long conversations never grow memory.
@MainActor @Observable
final class PadMessageImageStore {
    enum Entry: Equatable { case loading, loaded(UIImage), missing }
    /// Server previews are capped at 1024px and never contain original bytes.
    nonisolated static let thumbnailEdge: CGFloat = 1024
    nonisolated static let capacity = 160

    private(set) var entries: [String: Entry] = [:]
    @ObservationIgnored private var order: [String] = []
    @ObservationIgnored private var inflight: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var scope = ""
    @ObservationIgnored private var pending: [(String, @MainActor () async -> UIImage?)] = []
    @ObservationIgnored private var byteCosts: [String: Int] = [:]
    @ObservationIgnored private var totalBytes = 0
    private static let maximumBytes = 64 * 1024 * 1024
    @ObservationIgnored private var geometryValues: [String: MessageImageGeometry] = [:]
    @ObservationIgnored private var geometryOrder: [String] = []
    @ObservationIgnored private var pendingGeometry: [String: MessageImageGeometry] = [:]
    /// The timeline may defer a geometry publication until a finger/scrollbar
    /// gesture ends, then reuse its existing one-shot reading-position restore.
    @ObservationIgnored var commitGeometry: ((@escaping @MainActor () -> Void) -> Void)?
    @ObservationIgnored var geometryOwner: UUID?

    // Reading entry first keeps observation scoped to this resource's readiness;
    // geometry survives thumbnail eviction and is never inferred from its size.
    func geometry(sessionID: String, managedPath: String, itemID: String? = nil, pin: ClientMessageImageResource.Pin? = nil) -> MessageImageGeometry? {
        _ = entry(sessionID: sessionID, managedPath: managedPath, itemID: itemID, pin: pin)
        return geometryValues[Self.key(sessionID, managedPath, itemID: itemID, pin: pin)]
    }

    func retry(sessionID: String, managedPath: String, connection: PadConnection, itemID: String? = nil) {
        let key = Self.key(sessionID, managedPath, itemID: itemID)
        guard entries[key] == .missing else { return }
        entries[key] = nil
        order.removeAll { $0 == key }
        ensure(sessionID: sessionID, managedPath: managedPath, connection: connection, itemID: itemID)
    }

    private static func key(_ sessionID: String, _ path: String, itemID: String? = nil,
                            pin: ClientMessageImageResource.Pin? = nil) -> String {
        let base = sessionID + "\u{0}" + (itemID ?? "") + "\u{0}" + path
        guard let pin else { return base }
        return base + "\u{0}" + pin.cacheIdentity
    }

    func entry(sessionID: String, managedPath: String, itemID: String? = nil,
               pin: ClientMessageImageResource.Pin? = nil) -> Entry? {
        entries[Self.key(sessionID, managedPath, itemID: itemID, pin: pin)]
    }

    func preview(for resource: ClientMessageImageResource) -> UIImage? {
        let key = resource.previewKey
        if case .loaded(let image) = entry(sessionID: resource.sessionID, managedPath: key.path,
                                            itemID: key.item, pin: resource.pin) { return image }
        return nil
    }

    /// Idempotent per (scope, session, path): safe to call from every card appearance.
    func ensure(sessionID: String, managedPath: String, connection: PadConnection, itemID: String? = nil,
                pin: ClientMessageImageResource.Pin? = nil, localPreview: UIImage? = nil) {
        let currentScope = connection.messageImageOwnerID
        if currentScope != scope {
            scope = currentScope
            for task in inflight.values { task.cancel() }
            inflight = [:]; order = []; pending = []; byteCosts = [:]; totalBytes = 0
            geometryValues = [:]; geometryOrder = []; pendingGeometry = [:]
            if !entries.isEmpty { entries = [:] }
        }
        let key = Self.key(sessionID, managedPath, itemID: itemID, pin: pin)
        guard entries[key] == nil else { return }
        entries[key] = .loading
        order.append(key)
        if order.count > Self.capacity {
            let evicted = order.removeFirst()
            inflight.removeValue(forKey: evicted)?.cancel()
            entries[evicted] = nil
            pendingGeometry[evicted] = nil
            pending.removeAll { $0.0 == evicted }
            totalBytes -= byteCosts.removeValue(forKey: evicted) ?? 0
        }
        let resource = Self.resource(sessionID: sessionID, path: managedPath, itemID: itemID, pin: pin)
        if case .publicRemote = resource.source { entries[key] = .missing; return }
        pending.append((key, {
                if let localPreview { return localPreview }
                do {
                    let data = try await connection.messageImageData(resource.withVariant(.preview))
                    return await self.decodeAndRemember(data, key: key)
                } catch { return nil }
        }))
        drain()
    }

    static func resource(sessionID: String, path: String, itemID: String?,
                         pin: ClientMessageImageResource.Pin? = nil) -> ClientMessageImageResource {
        let source: ClientMessageImageResource.Source
        if pin != nil { source = .managed(path: path) }
        else if let url = URL(string: path), ["http", "https"].contains(url.scheme?.lowercased() ?? "") {
            source = .publicRemote(url: url)
        } else if itemID != nil { source = .messageReference(destination: path) }
        else { source = .managed(path: path) }
        return .init(sessionID: sessionID, sourceItemID: itemID ?? "", source: source, pin: pin)
    }

    private func drain() {
        while inflight.count < 3, !pending.isEmpty {
            let (key, load) = pending.removeFirst()
            let generation = scope
            inflight[key] = Task { [weak self] in
                let image = await load()
                guard let self, !Task.isCancelled, self.entries[key] == .loading else { return }
                let publish: @MainActor () -> Void = { [weak self] in
                guard let self, self.scope == generation else { return }
                guard self.entries[key] == .loading else {
                    self.pendingGeometry[key] = nil
                    self.inflight[key] = nil
                    self.drain()
                    return
                }
                self.inflight[key] = nil
                if let geometry = self.pendingGeometry.removeValue(forKey: key) {
                    if self.geometryValues[key] == nil { self.geometryOrder.append(key) }
                    self.geometryValues[key] = geometry
                    if self.geometryOrder.count > 2048 { self.geometryValues.removeValue(forKey: self.geometryOrder.removeFirst()) }
                }
                let cost = image?.cgImage.map { $0.bytesPerRow * $0.height } ?? 0
                self.byteCosts[key] = cost
                self.totalBytes += cost
                self.entries[key] = image.map(Entry.loaded) ?? .missing
                while self.totalBytes > Self.maximumBytes, let evicted = self.order.first {
                    self.order.removeFirst()
                    self.inflight.removeValue(forKey: evicted)?.cancel()
                    self.pending.removeAll { $0.0 == evicted }
                    self.entries[evicted] = nil
                    self.totalBytes -= self.byteCosts.removeValue(forKey: evicted) ?? 0
                }
                self.drain()
                }
                if self.pendingGeometry[key] != nil && self.pendingGeometry[key] != self.geometryValues[key],
                   let commit = self.commitGeometry { commit(publish) }
                else { publish() }
            }
        }
    }

    private func decodeAndRemember(_ data: Data, key: String) async -> UIImage? {
        let decoded = await Self.decodePayload(data)
        guard !Task.isCancelled else { return nil }
        if let result = decoded.1 {
            pendingGeometry[key] = result
        }
        return decoded.0.map { UIImage(cgImage: $0) }
    }

    nonisolated static func decode(_ data: Data) async -> UIImage? {
        let decoded = await decodePayload(data)
        return decoded.0.map { UIImage(cgImage: $0) }
    }

    nonisolated private static func decodePayload(_ data: Data) async -> (CGImage?, MessageImageGeometry?) {
        await Task.detached(priority: .utility) { () -> (CGImage?, MessageImageGeometry?) in
            guard !data.isEmpty, data.count <= 300 * 1024,
                  let source = CGImageSourceCreateWithData(data as CFData, nil) else { return (nil, nil) }
            let geometry = MessageImageGeometry.read(source)
            guard let geometry, max(geometry.pixelWidth, geometry.pixelHeight) <= 1024 else { return (nil, nil) }
            let bitmap = CGImageSourceCreateThumbnailAtIndex(source, 0, [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceThumbnailMaxPixelSize: thumbnailEdge,
                kCGImageSourceShouldCacheImmediately: true
            ] as CFDictionary)
            return (bitmap, geometry)
        }.value
    }
}

extension ClientMessageImageResource {
    // Match the keys used by the message strip, including the pinned version.
    var previewKey: (path: String, item: String?) {
        switch source {
        case .managed(let path): (path, nil)
        case .messageReference(let path): (path, sourceItemID)
        case .publicRemote(let url): (url.absoluteString, sourceItemID)
        }
    }
}
