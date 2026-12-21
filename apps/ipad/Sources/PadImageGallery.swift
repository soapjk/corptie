import SwiftUI
import UIKit
import Photos
import ImageIO
import Observation
import OSLog
import CorptieClientCore
import CorptieClientSecurity
import CorptieConversation

extension PadConnection {
    func messageImageData(_ resource: ClientMessageImageResource,
                          progress: @escaping @MainActor (ClientImageProgress) -> Void = { _ in },
                          recovering: @escaping @MainActor (Int) -> Void = { _ in }) async throws -> Data {
        let owner = messageImageOwnerID
        let transfer = ClientImageTransfer(resource: resource)
        for attempt in 0..<3 {
            do {
                try Task.checkCancellation()
                let transport = try await transport()
                try Task.checkCancellation()
                guard owner == messageImageOwnerID else { throw CancellationError() }
                let result = try await messageImageRepository.data(resource, fetch: { callback in
                    try await ClientSessionAPI(transport: transport).messageImage(resource, transfer: transfer, progress: callback)
                }, progress: progress)
                guard owner == messageImageOwnerID else { throw CancellationError() }
                return result
            } catch {
                ClientFailureDiagnostics.log(error, operation: "image.download.attempt.\(attempt + 1)")
                let code = (error as NSError)
                guard !Task.isCancelled, owner == messageImageOwnerID, attempt < 2,
                      ((code.domain == NSURLErrorDomain &&
                      [NSURLErrorTimedOut, NSURLErrorNetworkConnectionLost, NSURLErrorNotConnectedToInternet].contains(code.code))
                       || (error as? CloudRelayTransportError) == .disconnected)
                else { throw error }
                recovering(attempt + 1)
                try await Task.sleep(for: .seconds(attempt + 1))
            }
        }
        throw URLError(.networkConnectionLost)
    }
}

@MainActor @Observable final class PadImageGallerySession {
    typealias Download = @MainActor (ClientMessageImageResource, @escaping @MainActor (ClientImageProgress) -> Void) async throws -> Data
    @ObservationIgnored private let download: Download?
    let resources: [ClientMessageImageResource]
    var selection: Int {
        didSet {
            guard oldValue != selection else { return }
            cancel()
            original = nil; bytes = nil; failure = nil; progress = nil
        }
    }
    private let preview: (Int) -> UIImage?
    private var request: Task<Void, Never>?
    private var requestID = UUID()
    private(set) var loading = false
    var canSave: Bool { bytes != nil && !loading }
    var visibleIndices: Range<Int> {
        PadGalleryNavigation.previewIndices(selection: selection, count: resources.count)
    }
    var image: UIImage? { original ?? preview(selection) }
    func image(at index: Int) -> UIImage? { index == selection ? image : preview(index) }
    func move(by offset: Int) {
        let target = selection + offset
        if resources.indices.contains(target) { selection = target }
    }

    func preparePreviews(in store: PadMessageImageStore, connection: PadConnection) {
        for index in visibleIndices {
            let resource = resources[index]
            let key = resource.previewKey
            store.ensure(sessionID: resource.sessionID, managedPath: key.path, connection: connection,
                         itemID: key.item, pin: resource.pin)
        }
    }
    func cancel() {
        request?.cancel(); request = nil; requestID = UUID()
        loading = false; decoding = false
    }
    func requestOriginal(connection: PadConnection) {
        guard !loading, !canSave else { return }
        loading = true
        let token = UUID(); requestID = token
        request = Task {
            await load(connection: connection, token: token)
            if requestID == token { loading = false; request = nil }
        }
    }
    private var original: UIImage?
    private(set) var progress: ClientImageProgress?
    private(set) var failure: String?
    private(set) var saving = false
    private(set) var decoding = false
    private(set) var retryAttempt = 0
    private static let log = Logger(subsystem: "com.corptie.client", category: "ImageGallery")
    var saveMessage: String?
    private var bytes: Data?
    init(resources: [ClientMessageImageResource], selected: Int,
         preview: @escaping (Int) -> UIImage? = { _ in nil }, download: Download? = nil) {
        self.download = download
        self.preview = preview
        self.resources = resources; selection = selected
    }
    private func load(connection: PadConnection, token: UUID) async {
        guard !Task.isCancelled, requestID == token, resources.indices.contains(selection) else { return }
        let owner = connection.messageImageOwnerID
        let current = selection
        bytes = nil; progress = nil; failure = nil; decoding = false; retryAttempt = 0
        let traceID = UUID().uuidString
        Self.log.info("Image load started: request=\(traceID, privacy: .public)")
        do {
            let receive: @MainActor (ClientImageProgress) -> Void = { [weak self] value in
                guard self?.requestID == token, self?.selection == current, connection.messageImageOwnerID == owner else { return }
                self?.retryAttempt = 0
                self?.progress = value
            }
            let data: Data
            if let download {
                data = try await download(resources[current], receive)
            } else {
                data = try await connection.messageImageData(resources[current].withVariant(.original),
                    progress: receive, recovering: { [weak self] attempt in
                        guard self?.requestID == token, self?.selection == current,
                              connection.messageImageOwnerID == owner else { return }
                        self?.retryAttempt = attempt
                        self?.progress = nil
                    })
            }
            try Task.checkCancellation()
            guard requestID == token else { return }
            decoding = true
            Self.log.info("Image download completed: request=\(traceID, privacy: .public) bytes=\(data.count)")
            let decodeTask = Task.detached(priority: .userInitiated) { try Self.decode(data) }
            let decoded = try await withTaskCancellationHandler { try await decodeTask.value } onCancel: { decodeTask.cancel() }
            try Task.checkCancellation()
            guard requestID == token, current == selection, owner == connection.messageImageOwnerID else { return }
            decoding = false
            Self.log.info("Image decode completed: request=\(traceID, privacy: .public)")
            bytes = data; original = decoded
        } catch {
            guard requestID == token else { return }
            decoding = false
            ClientFailureDiagnostics.log(error, operation: "image.gallery.\(traceID)")
            if !Task.isCancelled, current == selection {
                if let error = error as? URLError {
                    switch error.code {
                    case .timedOut: failure = "图片传输长时间没有进展，请重试。"
                    case .networkConnectionLost, .notConnectedToInternet: failure = "连接中断，自动重试未完成，请重试。"
                    case .cannotDecodeContentData: failure = "图片校验或解码失败，请重试。"
                    case .dataLengthExceedsMaximum: failure = "图片超出大小或解码内存限制。"
                    default: failure = "图片暂时无法打开，请重试。"
                    }
                } else if let error = error as? ClientServiceFailure, [403, 404].contains(error.statusCode) {
                    failure = "图片已移除或当前会话无权访问。"
                } else { failure = "图片暂时无法打开，请重试。" }
            }
        }
    }
    nonisolated private static func decode(_ data: Data) throws -> UIImage {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil) else { throw URLError(.cannotDecodeContentData) }
        let count = CGImageSourceGetCount(source)
        // Retain animation rather than silently turning it into its first frame.
        guard count <= 60 else { throw URLError(.dataLengthExceedsMaximum) }
        var frames: [UIImage] = [], cost = 0, duration: Double = 0
        for index in 0..<count {
            try Task.checkCancellation()
            let edge = count > 1 ? 1024 : 3456
            guard cost <= 48 * 1024 * 1024 - edge * edge * 4 else { throw URLError(.dataLengthExceedsMaximum) }
            guard let bitmap = CGImageSourceCreateThumbnailAtIndex(source, index, [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceThumbnailMaxPixelSize: edge,
                kCGImageSourceShouldCacheImmediately: true
            ] as CFDictionary) else { throw URLError(.cannotDecodeContentData) }
            cost += bitmap.bytesPerRow * bitmap.height
            guard cost <= 48 * 1024 * 1024 else { throw URLError(.dataLengthExceedsMaximum) }
            frames.append(UIImage(cgImage: bitmap))
            let props = CGImageSourceCopyPropertiesAtIndex(source, index, nil) as? [CFString: Any]
            let gif = props?[kCGImagePropertyGIFDictionary] as? [CFString: Any]
            duration += max(0.02, (gif?[kCGImagePropertyGIFUnclampedDelayTime] as? Double)
                ?? (gif?[kCGImagePropertyGIFDelayTime] as? Double) ?? 0.1)
        }
        guard let first = frames.first else { throw URLError(.cannotDecodeContentData) }
        return count > 1 ? (UIImage.animatedImage(with: frames, duration: duration) ?? first) : first
    }
    func save() async {
        guard canSave, !saving, let bytes else { return }
        saving = true
        defer { saving = false }
        let status = await PHPhotoLibrary.requestAuthorization(for: .addOnly)
        guard status == .authorized || status == .limited else {
            saveMessage = "未获相册添加权限。可在系统设置中允许 Corptie 添加照片。"; return
        }
        do {
            // Photos invokes this block on its own queue. Do not inherit MainActor:
            // Swift 6 otherwise inserts an executor assertion and terminates the app.
            try await PHPhotoLibrary.shared().performChanges { @Sendable in
                PHAssetCreationRequest.forAsset().addResource(with: .photo, data: bytes, options: nil)
            }
            saveMessage = "已保存原图到相册。"
        } catch {
            ClientFailureDiagnostics.log(error, operation: "image.save")
            saveMessage = "保存失败，请检查相册权限及设备可用空间后重试。"
        }
    }
}

/// Only this layer observes continuous drag updates. The controls and message
/// timeline do not need to redraw as the user pulls the image down.
@MainActor @Observable final class GalleryPull {
    var progress: CGFloat = 0
    var active = false
}

struct PadImagePager: UIViewRepresentable {
    let gallery: PadImageGallerySession
    let pull: GalleryPull
    let toggleControls: () -> Void
    let dismiss: () -> Void

    func makeUIView(context: Context) -> Pager { Pager() }

    func updateUIView(_ view: Pager, context: Context) {
        view.select = { [gallery] in gallery.selection = $0 }
        view.toggleControls = toggleControls
        view.dismiss = dismiss
        view.update(gallery, pull: pull)
    }

    final class Pager: UIScrollView, UIScrollViewDelegate {
        var select: ((Int) -> Void)?
        var toggleControls: (() -> Void)?
        var dismiss: (() -> Void)?
        private var pull: GalleryPull?
        private var pages: [Int: ImageScrollView] = [:]
        private var current: ImageScrollView? { pages[selection] }
        private var count = 0
        private var selection = 0
        private var lastSize = CGSize.zero
        private let down = UIPanGestureRecognizer()

        override init(frame: CGRect) {
            super.init(frame: frame)
            delegate = self
            isPagingEnabled = true
            showsHorizontalScrollIndicator = false
            contentInsetAdjustmentBehavior = .never
            panGestureRecognizer.maximumNumberOfTouches = 1
            down.maximumNumberOfTouches = 1
            down.addTarget(self, action: #selector(dragDown))
            addGestureRecognizer(down)
            panGestureRecognizer.require(toFail: down)
            let tap = UITapGestureRecognizer(target: self, action: #selector(tapped))
            let doubleTap = UITapGestureRecognizer(target: self, action: #selector(zoomAtTap))
            doubleTap.numberOfTapsRequired = 2
            tap.require(toFail: doubleTap)
            addGestureRecognizer(tap)
            addGestureRecognizer(doubleTap)
        }
        required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

        func update(_ gallery: PadImageGallerySession, pull: GalleryPull) {
            self.pull = pull
            let moved = selection != gallery.selection || count != gallery.resources.count
            selection = gallery.selection
            count = gallery.resources.count
            let indices = gallery.visibleIndices
            for index in pages.keys where !indices.contains(index) {
                pages.removeValue(forKey: index)?.removeFromSuperview()
            }
            for index in indices {
                let page = pages[index] ?? ImageScrollView()
                if page.superview == nil { addSubview(page); pages[index] = page }
                if moved { page.accessibilityElementsHidden = index != selection }
                page.setImage(gallery.image(at: index))
                if moved && index != selection { page.setZoomScale(1, animated: false) }
            }
            if moved { layoutPages() }
        }

        override func layoutSubviews() {
            super.layoutSubviews()
            if bounds.size != lastSize { layoutPages() }
        }

        private func layoutPages() {
            lastSize = bounds.size
            contentSize = CGSize(width: CGFloat(count) * bounds.width, height: bounds.height)
            for (index, page) in pages {
                page.bounds.size = bounds.size
                page.center = CGPoint(x: (CGFloat(index) + 0.5) * bounds.width, y: bounds.height / 2)
            }
            contentOffset = CGPoint(x: CGFloat(selection) * bounds.width, y: 0)
        }

        func scrollViewDidEndDecelerating(_ scrollView: UIScrollView) { finishPaging() }
        func scrollViewDidEndDragging(_ scrollView: UIScrollView, willDecelerate decelerate: Bool) {
            if !decelerate { finishPaging() }
        }
        private func finishPaging() {
            guard bounds.width > 0 else { return }
            let page = Int((contentOffset.x / bounds.width).rounded())
            if page != selection, (0..<count).contains(page) { select?(page) }
        }

        @objc private func tapped() { toggleControls?() }
        @objc private func zoomAtTap(_ tap: UITapGestureRecognizer) { current?.toggleZoom(at: tap) }

        override func gestureRecognizerShouldBegin(_ recognizer: UIGestureRecognizer) -> Bool {
            if let pan = recognizer as? UIPanGestureRecognizer, pan === down || pan === panGestureRecognizer {
                let gesture = PadGalleryNavigation.gesture(velocity: pan.velocity(in: self), zoomed: current?.zoomed == true)
                if pan === down { return gesture == .dismiss && !isDecelerating }
                guard gesture == .page, count > 1 else { return false }
            }
            return super.gestureRecognizerShouldBegin(recognizer)
        }

        @objc private func dragDown() {
            guard let current, let pull else { return }
            let distance = max(0, down.translation(in: self).y)
            switch down.state {
            case .began:
                pull.active = true
                clipsToBounds = false
            case .changed:
                let fraction = min(1, distance / 250)
                let scale = UIAccessibility.isReduceMotionEnabled ? 1 : 1 - 0.3 * fraction
                current.transform = CGAffineTransform(translationX: 0, y: distance).scaledBy(x: scale, y: scale)
                pull.progress = fraction
            case .ended where PadGalleryNavigation.shouldDismiss(distance: distance, velocity: down.velocity(in: self).y):
                dismiss?()
            case .ended, .cancelled, .failed:
                clipsToBounds = true
                pull.active = false
                let duration = UIAccessibility.isReduceMotionEnabled ? 0 : 0.18
                UIView.animate(withDuration: duration, delay: 0, options: [.beginFromCurrentState, .curveEaseOut]) {
                    current.transform = .identity
                }
                withAnimation(.easeOut(duration: duration)) { pull.progress = 0 }
            default: break
            }
        }
    }

    final class ImageScrollView: UIScrollView, UIScrollViewDelegate {
        private let picture = UIImageView()
        private let placeholder = UILabel()
        private var previousBounds: CGSize = .zero
        var zoomed: Bool { isZooming || zoomScale > minimumZoomScale + 0.001 }

        override init(frame: CGRect) {
            super.init(frame: frame)
            delegate = self
            maximumZoomScale = 8
            contentInsetAdjustmentBehavior = .never
            showsHorizontalScrollIndicator = false
            showsVerticalScrollIndicator = false
            picture.contentMode = .scaleAspectFit
            picture.isAccessibilityElement = true
            picture.accessibilityLabel = PadL10n("图片预览，可双指缩放")
            addSubview(picture)
            placeholder.text = PadL10n("暂无预览，可点击底部按钮加载原图。")
            placeholder.font = .preferredFont(forTextStyle: .body)
            placeholder.adjustsFontForContentSizeCategory = true
            placeholder.textColor = .secondaryLabel
            placeholder.numberOfLines = 0
            placeholder.textAlignment = .center
            addSubview(placeholder)
        }
        required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }
        override func gestureRecognizerShouldBegin(_ recognizer: UIGestureRecognizer) -> Bool {
            if recognizer === panGestureRecognizer && !zoomed { return false }
            return super.gestureRecognizerShouldBegin(recognizer)
        }
        func setImage(_ image: UIImage?) {
            guard picture.image !== image else { return }
            zoomScale = 1
            picture.image = image
            picture.isHidden = image == nil
            placeholder.isHidden = image != nil
            previousBounds = .zero
            setNeedsLayout()
        }
        override func layoutSubviews() {
            super.layoutSubviews()
            guard bounds.width > 0, bounds.height > 0 else { return }
            if previousBounds != bounds.size {
                previousBounds = bounds.size
                placeholder.frame = bounds.insetBy(dx: 16, dy: 0)
                guard let size = picture.image?.size, size.width > 0, size.height > 0 else {
                    picture.bounds.size = .zero
                    contentSize = .zero
                    return
                }
                let fit = min(bounds.width / size.width, bounds.height / size.height)
                picture.bounds.size = CGSize(width: size.width * fit, height: size.height * fit)
                contentSize = picture.frame.size
            }
            picture.center = CGPoint(x: max(contentSize.width, bounds.width) / 2,
                                     y: max(contentSize.height, bounds.height) / 2)
        }
        func viewForZooming(in scrollView: UIScrollView) -> UIView? { picture.image == nil ? nil : picture }
        func scrollViewDidZoom(_ scrollView: UIScrollView) { setNeedsLayout() }
        func toggleZoom(at tap: UITapGestureRecognizer) {
            guard picture.image != nil else { return }
            if zoomed { setZoomScale(minimumZoomScale, animated: true); return }
            let point = tap.location(in: picture)
            let size = CGSize(width: bounds.width / 2.5, height: bounds.height / 2.5)
            zoom(to: CGRect(x: point.x - size.width / 2, y: point.y - size.height / 2,
                            width: size.width, height: size.height), animated: true)
        }
    }
}
