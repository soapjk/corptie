import AppKit
import SwiftUI
import CorptieConversation
import CorptieClientCore
import ImageIO
import Quartz
import UniformTypeIdentifiers

@MainActor
final class ChatTimelineImageLoader {
    static let shared = ChatTimelineImageLoader(transport: CorptieAppEnvironment.backendTransport)
    private let transport: BackendTransport
    private let cache = NSCache<NSURL, NSImage>()
    private var waiting: [URL: [(NSImage?) -> Void]] = [:]
    private var pending: [(url: URL, key: URL, pin: ClientMessageImageResource.Pin?)] = []
    private var active = 0
    private var geometries: [URL: MessageImageGeometry] = [:]
    private var geometryOrder: [URL] = []
    private let repository = ConversationImageRepository()
    func geometry(for url: URL) -> MessageImageGeometry? { geometries[url] }

    init(transport: BackendTransport) {
        self.transport = transport
        cache.totalCostLimit = 64 * 1_024 * 1_024
        cache.countLimit = 160
    }

    func data(for url: URL, pin: ClientMessageImageResource.Pin? = nil,
              progress: @escaping @MainActor (ClientImageProgress) -> Void = { _ in }) async throws -> Data {
        if url.isFileURL {
            guard pin == nil else { throw URLError(.badURL) }
            return try await ComposerDraftImageStore.shared.previewData(at: url)
        }
        let resource: ClientMessageImageResource
        let baseURL = transport.endpoint.baseURL
        if url.scheme == baseURL.scheme, url.host == baseURL.host, url.port == baseURL.port {
            let parts = url.pathComponents
            guard parts.count == 4, parts[1] == "sessions",
                  let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems,
                  let path = query.first(where: { $0.name == "path" })?.value else { throw URLError(.badURL) }
            let source: ClientMessageImageResource.Source
            if parts[3] == "images" { source = .managed(path: path) }
            else if parts[3] == "resources" { source = .messageReference(destination: path) }
            else { throw URLError(.unsupportedURL) }
            resource = .init(sessionID: parts[2], sourceItemID: query.first(where: { $0.name == "itemId" })?.value ?? "",
                             source: source, pin: pin)
        } else {
            guard pin == nil, ["https", "http"].contains(url.scheme?.lowercased() ?? "") else { throw URLError(.unsupportedURL) }
            resource = .init(sessionID: "public", sourceItemID: "", source: .publicRemote(url: url))
        }
        if ClientWorkspaceScope.isScoped(resource.sessionID) {
            let route = try DesktopSessionSync.workspace(resource.sessionID)
            let source = ClientMessageImageResource(sessionID: route.owner, sourceItemID: resource.sourceItemID,
                source: resource.source, pin: resource.pin)
            // Cache by the scoped resource, fetch with the authenticated owner.
            return try await repository.data(resource, fetch: { callback in
                try await ClientSessionAPI(transport: route.transport).messageImage(source, route: .paired, progress: callback)
            }, progress: progress)
        }
        return try await repository.data(resource, fetch: { [transport] callback in
            try await ClientSessionAPI(transport: transport).messageImage(resource, route: .desktop, progress: callback)
        }, progress: progress)
    }

    func load(_ url: URL, pin: ClientMessageImageResource.Pin? = nil, completion: @escaping (NSImage?) -> Void) {
        // This cache key is local. Only the original URL is used for transport.
        let key = pin.map { url.appending(queryItems: [.init(name: "pin", value: $0.cacheIdentity)]) } ?? url
        if let image = cache.object(forKey: key as NSURL) {
            completion(image)
            return
        }
        if waiting[key] != nil { waiting[key]?.append(completion); return }
        waiting[key] = [completion]
        pending.append((url, key, pin))
        drain()
    }

    private func drain() {
        while active < 3, !pending.isEmpty {
            let (url, key, pin) = pending.removeFirst()
            active += 1
            Task { [weak self] in
                let data = try? await self?.data(for: url, pin: pin)
                let decoded = await Task.detached(priority: .utility) { data.flatMap(Self.decode) }.value
                guard let self else { return }
                if let geometry = decoded?.1, self.geometries[url] != geometry {
                    if self.geometries[url] == nil { self.geometryOrder.append(url) }
                    self.geometries[url] = geometry
                    if self.geometryOrder.count > 2048 { self.geometries.removeValue(forKey: self.geometryOrder.removeFirst()) }
                }
                let image = decoded.map { NSImage(cgImage: $0.0, size: .zero) }
                self.store(image, for: key)
                self.active -= 1
                let callbacks = self.waiting.removeValue(forKey: key) ?? []
                callbacks.forEach { $0(image) }
                self.drain()
            }
        }
    }

    nonisolated private static func decode(_ data: Data) -> (CGImage, MessageImageGeometry?)? {
        let maximum = 20 * 1024 * 1024
            guard !data.isEmpty, data.count <= maximum,
                  let source = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
            let geometry = MessageImageGeometry.read(source)
            guard let bitmap = CGImageSourceCreateThumbnailAtIndex(source, 0, [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceThumbnailMaxPixelSize: 1024,
                kCGImageSourceShouldCacheImmediately: true
            ] as CFDictionary) else { return nil }
            return (bitmap, geometry)
    }

    private func store(_ image: NSImage?, for url: URL) {
        guard let image else { return }
        let bitmap = image.cgImage(forProposedRect: nil, context: nil, hints: nil)
        cache.setObject(image, forKey: url as NSURL, cost: bitmap.map { $0.bytesPerRow * $0.height } ?? 0)
    }
}

/// AppKit keeps small documents centered while allowing larger, magnified
/// documents to pan normally. No image redraw or resize observation is needed.
@MainActor private final class ChatImagePreviewClipView: NSClipView {
    override func constrainBoundsRect(_ proposedBounds: NSRect) -> NSRect {
        var constrained = super.constrainBoundsRect(proposedBounds)
        guard let documentView else { return constrained }
        if documentView.frame.width < constrained.width {
            constrained.origin.x = (documentView.frame.width - constrained.width) / 2
        }
        if documentView.frame.height < constrained.height {
            constrained.origin.y = (documentView.frame.height - constrained.height) / 2
        }
        return constrained
    }
}

/// One stable image document, with NSScrollView as the only zoom engine.
@MainActor private final class ChatImagePreviewScrollView: NSScrollView {
    private let picture = NSImageView()
    private var fitsWindow = true
    private var previousViewportSize = CGSize.zero
    private var applyingFit = false

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        contentView = ChatImagePreviewClipView()
        allowsMagnification = true
        minMagnification = 0.01
        maxMagnification = 8
        hasHorizontalScroller = true
        hasVerticalScroller = true
        autohidesScrollers = true
        scrollerStyle = .overlay
        borderType = .noBorder
        picture.imageScaling = .scaleNone
        picture.animates = true
        picture.autoresizingMask = []
        documentView = picture
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    func setImage(_ image: NSImage?) {
        picture.image = image
        picture.setFrameOrigin(.zero)
        picture.setFrameSize(image?.size ?? CGSize(width: 1, height: 1))
        fitsWindow = true
        previousViewportSize = .zero
        needsLayout = true
        fitImage()
    }

    override func layout() {
        super.layout()
        let viewport = contentView.frame.size
        guard !applyingFit, viewport != previousViewportSize else { return }
        previousViewportSize = viewport
        if fitsWindow { fitImage() }
    }

    func fitImage() {
        fitsWindow = true
        guard let image = picture.image, image.size.width > 0, image.size.height > 0,
              contentView.frame.width > 0, contentView.frame.height > 0 else { return }
        applyingFit = true
        defer { applyingFit = false }
        let available = contentView.frame.size
        let scale = min(1, max(1, available.width - 16) / image.size.width,
                        max(1, available.height - 16) / image.size.height)
        minMagnification = min(0.05, scale)
        setMagnification(scale, centeredAt: CGPoint(x: image.size.width / 2, y: image.size.height / 2))
        contentView.scroll(to: CGPoint(x: (image.size.width - contentView.bounds.width) / 2,
                                      y: (image.size.height - contentView.bounds.height) / 2))
        reflectScrolledClipView(contentView)
        previousViewportSize = contentView.frame.size
    }

    func zoom(by factor: CGFloat) {
        fitsWindow = false
        zoom(to: magnification * factor)
    }

    func actualSize() {
        fitsWindow = false
        zoom(to: 1)
    }

    private func zoom(to scale: CGFloat) {
        guard picture.image != nil else { return }
        setMagnification(min(maxMagnification, max(minMagnification, scale)),
                         centeredAt: CGPoint(x: contentView.bounds.midX, y: contentView.bounds.midY))
    }

    override func magnify(with event: NSEvent) {
        fitsWindow = false
        super.magnify(with: event)
    }

    override func smartMagnify(with event: NSEvent) {
        fitsWindow = false
        super.smartMagnify(with: event)
    }
}

/// Keep key handling in the preview window, including when a zoom button has focus.
@MainActor final class ChatImageGalleryViewer: NSWindow {
    static let shared = ChatImageGalleryViewer()
    private let loader: ChatTimelineImageLoader
    private let pasteboard: NSPasteboard
    private let preview = ChatImagePreviewScrollView()
    private let counter = NSTextField(labelWithString: "")
    private let status = NSTextField(labelWithString: "")
    private lazy var previous = button("chevron.left", "上一张", #selector(previousImage))
    private lazy var next = button("chevron.right", "下一张", #selector(nextImage))
    private lazy var retry = button("arrow.clockwise", "重试", #selector(displayImage))
    private lazy var more = button("ellipsis.circle", "图片操作", #selector(showMenu(_:)))
    private let actions = NSMenu()
    private var zoomControls: [NSButton] = []
    private var images: [ChatTimelineImage] = []
    private var sessionID: String?
    private var requestID = UUID()
    private(set) var index = 0
    private(set) var original: Data?
    private(set) var loadTask: Task<Void, Never>?

    init(loader: ChatTimelineImageLoader = .shared, pasteboard: NSPasteboard = .general) {
        self.loader = loader
        self.pasteboard = pasteboard
        super.init(contentRect: CGRect(x: 0, y: 0, width: 950, height: 658),
                   styleMask: [.titled, .closable, .resizable, .miniaturizable], backing: .buffered, defer: false)
        isReleasedWhenClosed = false
        collectionBehavior.insert(.fullScreenPrimary)
        contentMinSize = CGSize(width: 480, height: 280)
        backgroundColor = .textBackgroundColor
        let zoomOut = button("minus.magnifyingglass", "缩小", #selector(zoomOutImage))
        let zoomIn = button("plus.magnifyingglass", "放大", #selector(zoomInImage))
        let fit = button(nil, "适应窗口", #selector(fitImage))
        let actual = button(nil, "100%", #selector(actualSizeImage))
        for (button, key) in [(zoomOut, "-"), (zoomIn, "="), (fit, "0"), (actual, "1")] {
            button.keyEquivalent = key
            button.keyEquivalentModifierMask = .command
        }
        zoomControls = [zoomOut, zoomIn, fit, actual]
        counter.font = .monospacedDigitSystemFont(ofSize: 13, weight: .medium)
        let controls = NSStackView(views: [counter as NSView] + zoomControls)
        controls.spacing = 10
        let row = NSStackView(views: [previous, preview, next])
        row.alignment = .centerY
        let notice = NSStackView(views: [status, retry])
        status.textColor = .secondaryLabelColor
        let content = NSView()
        contentView = content
        for view in [row, controls, notice] {
            view.translatesAutoresizingMaskIntoConstraints = false
            content.addSubview(view)
        }
        NSLayoutConstraint.activate([
            row.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 14),
            row.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -14),
            row.topAnchor.constraint(equalTo: content.topAnchor, constant: 4),
            row.bottomAnchor.constraint(equalTo: controls.topAnchor, constant: -6),
            preview.heightAnchor.constraint(equalTo: row.heightAnchor),
            controls.centerXAnchor.constraint(equalTo: content.centerXAnchor),
            controls.bottomAnchor.constraint(equalTo: content.bottomAnchor, constant: -12),
            notice.centerXAnchor.constraint(equalTo: preview.centerXAnchor),
            notice.centerYAnchor.constraint(equalTo: preview.centerYAnchor)
        ])

        actions.autoenablesItems = false
        let copy = actions.addItem(withTitle: L10n("复制图片"), action: #selector(copyImage), keyEquivalent: "c")
        copy.image = NSImage(systemSymbolName: "doc.on.doc", accessibilityDescription: nil)
        let open = actions.addItem(withTitle: L10n("使用默认应用打开"), action: #selector(openExternally), keyEquivalent: "")
        open.image = NSImage(systemSymbolName: "arrow.up.right.square", accessibilityDescription: nil)
        for item in actions.items { item.target = self }
        preview.documentView?.menu = actions
        preview.menu = actions
        let accessory = NSTitlebarAccessoryViewController()
        accessory.layoutAttribute = .right
        more.frame = NSRect(x: 0, y: 0, width: 42, height: 28)
        accessory.view = more
        addTitlebarAccessoryViewController(accessory)
        center()
    }

    func show(_ images: [ChatTimelineImage], selected: Int, sessionID: String? = nil) {
        guard images.indices.contains(selected) else { return }
        loadGallery(images, selected: selected, sessionID: sessionID)
        makeKeyAndOrderFront(nil)
    }

    func loadGallery(_ images: [ChatTimelineImage], selected: Int, sessionID: String?) {
        self.sessionID = sessionID
        self.images = images
        index = selected
        displayImage()
    }

    private func clearCurrent() {
        requestID = UUID()
        loadTask?.cancel()
        loadTask = nil
        original = nil
        preview.setImage(nil)
        zoomControls.forEach { $0.isEnabled = false }
        actions.items.forEach { $0.isEnabled = false }
        more.isEnabled = false
    }

    @objc private func displayImage() {
        guard images.indices.contains(index) else { return }
        clearCurrent()
        previous.isHidden = images.count == 1
        next.isHidden = previous.isHidden
        counter.isHidden = previous.isHidden
        previous.isEnabled = index > 0
        next.isEnabled = index + 1 < images.count
        counter.stringValue = "\(index + 1) / \(images.count)"
        let item = images[index]
        if item.pin != nil || item.managedPath.hasPrefix("local-draft:") || item.managedPath.hasPrefix("markdown:") {
            title = L10n("图片")
        } else {
            title = URL(fileURLWithPath: item.originalPath ?? item.managedPath).lastPathComponent
        }
        guard let url = item.displayURL else { showFailure(); return }
        retry.isHidden = true
        status.stringValue = L10n("加载中…")
        let token = requestID
        loadTask = Task { [weak self, loader] in
            do {
                let data = try await loader.data(for: url, pin: item.pin) { [weak self] progress in
                    guard self?.requestID == token, let fraction = progress.fraction else { return }
                    self?.status.stringValue = "\(Int(fraction * 100))%"
                }
                try Task.checkCancellation()
                let image = try await Task.detached(priority: .userInitiated) {
                    guard let source = CGImageSourceCreateWithData(data as CFData, nil) else { throw URLError(.cannotDecodeContentData) }
                    let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any]
                    let width = properties?[kCGImagePropertyPixelWidth] as? Int ?? 0
                    let height = properties?[kCGImagePropertyPixelHeight] as? Int ?? 0
                    let frames = CGImageSourceGetCount(source)
                    if frames == 1 {
                        guard let bitmap = CGImageSourceCreateThumbnailAtIndex(source, 0, [
                            kCGImageSourceCreateThumbnailFromImageAlways: true,
                            kCGImageSourceCreateThumbnailWithTransform: true,
                            kCGImageSourceThumbnailMaxPixelSize: 3456,
                            kCGImageSourceShouldCacheImmediately: true
                        ] as CFDictionary) else { throw URLError(.cannotDecodeContentData) }
                        return NSImage(cgImage: bitmap, size: .zero)
                    }
                    guard width > 0, height > 0, Double(width) * Double(height) * 4 * Double(frames) <= 64 * 1024 * 1024
                    else { throw URLError(.dataLengthExceedsMaximum) }
                    guard let image = NSImage(data: data) else { throw URLError(.cannotDecodeContentData) }
                    return image
                }.value
                try Task.checkCancellation()
                guard let self else { return }
                self.original = data
                self.preview.setImage(image)
                self.zoomControls.forEach { $0.isEnabled = true }
                self.actions.items.forEach { $0.isEnabled = true }
                self.more.isEnabled = true
                self.status.stringValue = ""
            } catch {
                if !Task.isCancelled { self?.showFailure() }
            }
        }
    }

    private func showFailure() {
        status.stringValue = L10n("图片暂时无法打开")
        retry.isHidden = false
    }

    @objc private func showMenu(_ sender: NSButton) {
        actions.popUp(positioning: nil, at: .zero, in: sender)
    }

    @objc private func copyImage() {
        guard let original else { return }
        do { try MessageClipboard.copyImage(original, to: pasteboard) }
        catch { NSApp.presentError(error) }
    }

    @objc private func openExternally() {
        guard let original, let url = images[index].displayURL else { return }
        ChatImageExternalOpener.shared.open(original, source: url, sessionID: sessionID)
    }

    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        if event.modifierFlags.intersection([.command, .option, .shift, .control]) == .command,
           event.charactersIgnoringModifiers == "c" {
            copyImage()
            return true
        }
        return super.performKeyEquivalent(with: event)
    }

    override func sendEvent(_ event: NSEvent) {
        if event.type == .keyDown, event.modifierFlags.intersection([.command, .option, .shift, .control]).isEmpty {
            switch event.specialKey {
            case .leftArrow: previousImage(); return
            case .rightArrow: nextImage(); return
            default:
                if event.charactersIgnoringModifiers == "\u{1b}" { performClose(nil); return }
            }
        }
        super.sendEvent(event)
    }

    @objc private func previousImage() { if index > 0 { index -= 1; displayImage() } }
    @objc private func nextImage() { if index + 1 < images.count { index += 1; displayImage() } }
    @objc private func zoomOutImage() { preview.zoom(by: 1 / 1.25) }
    @objc private func zoomInImage() { preview.zoom(by: 1.25) }
    @objc private func fitImage() { preview.fitImage() }
    @objc private func actualSizeImage() { preview.actualSize() }

    private func button(_ symbol: String?, _ label: String, _ action: Selector) -> NSButton {
        let title = L10n(label)
        let button = GalleryButton(title: title, target: self, action: action)
        button.focusRingType = .none
        button.isBordered = false
        button.arrow = symbol == "chevron.left" || symbol == "chevron.right"
        if let symbol, let image = NSImage(systemSymbolName: symbol, accessibilityDescription: title) {
            button.image = image
            button.imagePosition = .imageOnly
        }
        button.toolTip = title
        button.setAccessibilityLabel(title)
        return button
    }

    override func close() {
        clearCurrent()
        images = []
        sessionID = nil
        super.close()
    }
}

private final class GalleryButton: NSButton {
    var arrow = false
    override var intrinsicContentSize: NSSize {
        let side: CGFloat = arrow ? 38 : 30
        return NSSize(width: max(side, super.intrinsicContentSize.width + 14), height: side)
    }
    override func becomeFirstResponder() -> Bool { needsDisplay = true; return super.becomeFirstResponder() }
    override func resignFirstResponder() -> Bool { needsDisplay = true; return super.resignFirstResponder() }
    override func draw(_ dirtyRect: NSRect) {
        let emphasized = window?.firstResponder === self || isHighlighted
        if emphasized || arrow {
            NSColor.labelColor.withAlphaComponent(emphasized ? 0.16 : 0.07).setFill()
            let radius: CGFloat = arrow ? bounds.height / 2 : 6
            NSBezierPath(roundedRect: bounds, xRadius: radius, yRadius: radius).fill()
        }
        super.draw(dirtyRect)
    }
}
