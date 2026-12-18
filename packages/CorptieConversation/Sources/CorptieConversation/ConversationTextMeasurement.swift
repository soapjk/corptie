#if os(macOS) || os(iOS)
#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// Only immutable attributed values cross isolation. The actor never receives
/// the displayed NSTextStorage, a text view, or a live attachment.
public actor ConversationTextMeasurement {
    /// Each mounted timeline owns its workspaces. Independent windows can
    /// measure concurrently without sharing a TextKit object graph.
    public init() {}

    /// A short-lived, unattached TextKit graph for the cold render. Never
    /// borrow the text storage or layout manager of a displayed view.
    nonisolated static func size(of text: NSAttributedString, width: CGFloat) -> CGSize {
        guard text.length > 0 else { return .zero }
        let storage = NSTextStorage(attributedString: text)
        let manager = NSLayoutManager()
        #if os(macOS)
        manager.backgroundLayoutEnabled = false
        #endif
        manager.usesFontLeading = true
        let container = NSTextContainer(size: CGSize(width: max(1, width), height: .greatestFiniteMagnitude))
        container.lineFragmentPadding = 0
        container.lineBreakMode = .byWordWrapping
        manager.addTextContainer(container)
        storage.addLayoutManager(manager)
        manager.ensureLayout(for: container)
        let bounds = manager.usedRect(for: container)
        return CGSize(width: ceil(bounds.width), height: ceil(bounds.height))
    }

    public final class Source: Sendable {
        fileprivate enum Storage: Sendable {
            case snapshot(AttributedString)
            #if os(macOS)
            case rendered(ConversationMessageRenderer.Text)
            #endif
        }
        fileprivate let storage: Storage
        fileprivate let length: Int

        private static func canMeasure(_ text: NSAttributedString) -> Bool {
            guard text.length > 0, text.length <= 200_000 else { return false }
            var attachment = false
            text.enumerateAttribute(.attachment, in: NSRange(location: 0, length: text.length)) { value, _, stop in
                if value != nil { attachment = true; stop.pointee = true }
            }
            return !attachment
        }

        #if os(macOS)
        // Only the renderer can supply these frozen runs. Reuse them without
        // bridging every character through AttributedString at drag start.
        init?(rendered text: ConversationMessageRenderer.Text) {
            guard Self.canMeasure(text.value) else { return nil }
            storage = .rendered(text)
            length = text.value.length
        }
        #endif

        @MainActor public init?(_ text: NSAttributedString) {
            guard Self.canMeasure(text) else { return nil }
            #if os(macOS)
            guard let snapshot = try? AttributedString(text, including: \.appKit) else { return nil }
            #else
            guard let snapshot = try? AttributedString(text, including: \.uiKit) else { return nil }
            #endif
            storage = .snapshot(snapshot)
            length = text.length
        }
    }

    /// Only supplied when the body is the sole width-dependent part of the row.
    public struct BodyGeometry: Sendable {
        public let previousHeight: CGFloat
        let maximumBodyHeight: CGFloat?

        public init(previousHeight: CGFloat, maximumBodyHeight: CGFloat? = nil) {
            self.previousHeight = previousHeight
            self.maximumBodyHeight = maximumBodyHeight
        }

        fileprivate func effect(at height: CGFloat) -> RowEffect {
            guard previousHeight.isFinite, previousHeight > 0, height.isFinite, height > 0 else {
                return .systemFitting
            }
            if let cap = maximumBodyHeight {
                // Crossing ViewThatFits' scroll threshold can replace the content subtree.
                guard cap.isFinite, cap > 0, previousHeight != cap, height != cap,
                      (previousHeight > cap) == (height > cap) else { return .systemFitting }
                if height > cap { return .unchangedHeight }
            }
            let delta = height - previousHeight
            return delta == 0 ? .unchangedHeight : .heightChanged(delta)
        }
    }

    public enum RowEffect: Sendable, Equatable {
        case systemFitting, unchangedHeight, heightChanged(CGFloat)
    }

    public struct LinePosition: Sendable {
        public let requestIndex: Int
        public let width: CGFloat
        public let character: Int
        public let top: CGFloat
    }

    public struct Request: Sendable {
        let source: Source
        public let width: CGFloat
        let bodyGeometry: BodyGeometry?
        let lineAnchor: Int?
        public init(_ source: Source, width: CGFloat, bodyGeometry: BodyGeometry? = nil, lineAnchor: Int? = nil) {
            self.source = source
            self.width = width
            self.bodyGeometry = bodyGeometry
            self.lineAnchor = lineAnchor
        }
    }

    /// Read once at mounting time. Preview remains opt-in until device sign-off.
    public enum ResizeMode: String, Sendable {
        case baseline, geometry, preview
        public static let configured: Self = {
            if let name = ProcessInfo.processInfo.environment["CORPTIE_RESIZE_MODE"],
               let mode = Self(rawValue: name) { return mode }
            #if os(macOS)
            return .preview
            #else
            return .geometry
            #endif
        }()
    }

    public enum Placement: Sendable {
        case top
        case bottom(distanceFromEnd: CGFloat)
        case line(utf16Index: Int, offsetFromVisibleTop: CGFloat)
    }

    public struct PreviewRequest: Sendable {
        public let requestIndex: Int
        let placement: Placement
        let viewportHeight: CGFloat
        let scale: CGFloat
        #if os(macOS)
        let appearance: String

        public init(index: Int, placement: Placement, viewportHeight: CGFloat, scale: CGFloat,
                    appearance: NSAppearance.Name) {
            requestIndex = index
            self.placement = placement
            self.viewportHeight = viewportHeight
            self.scale = scale
            self.appearance = appearance.rawValue
        }
        #else
        let style: UIUserInterfaceStyle
        let contrast: UIAccessibilityContrast

        @MainActor public init(index: Int, placement: Placement, viewportHeight: CGFloat, scale: CGFloat,
                               traits: UITraitCollection) {
            requestIndex = index
            self.placement = placement
            self.viewportHeight = viewportHeight
            self.scale = scale
            style = traits.userInterfaceStyle
            contrast = traits.accessibilityContrast
        }
        #endif
    }

    public struct VisibleBand: Sendable {
        public let image: CGImage
        public let rect: CGRect
        public let size: CGSize
        public let scale: CGFloat
        public let character: Int?
        public let lineTop: CGFloat?

        public func covers(_ visible: CGRect) -> Bool {
            !visible.isEmpty && rect.insetBy(dx: -0.5 / scale, dy: -0.5 / scale).contains(visible)
        }
    }

    public enum PreviewFailure: Sendable {
        case invalidGeometry, inactiveLayout, invalidAnchor, overBudget, appearance, context, image
    }

    public enum PreviewOutcome: Sendable {
        case notRequested
        case ready(VisibleBand)
        case native(PreviewFailure)
    }

    public struct BatchResult: Sendable {
        public let heights: [CGFloat]
        public let preview: PreviewOutcome
        /// Lazily populated only for batches that have a confirmed row baseline.
        public let rowEffects: [RowEffect]
        public let linePosition: LinePosition?
        #if os(macOS) && CORPTIE_RESIZE_PROFILE
        // Sum synchronous sections only. A batch can yield and resume on a different thread.
        public let layoutCPU: UInt64
        public let renderCPU: UInt64
        #endif
    }

    public enum PreviewPolicy {
        public static let interval: Duration = .milliseconds(100)
        public static let minimumLength = 1_024
        #if os(macOS)
        public static let byteLimit = 16 * 1024 * 1024
        #else
        public static let byteLimit = 12 * 1024 * 1024
        #endif

        public static func accepts(width: CGFloat, displayed: CGFloat, latest: CGFloat) -> Bool {
            width != displayed && width >= min(displayed, latest) && width <= max(displayed, latest)
        }

        /// Bound each operand before converting to Int. Align one RGBA row to 64 bytes.
        public static func allocation(width: CGFloat, height: CGFloat, scale: CGFloat)
            -> (width: Int, height: Int, rowBytes: Int)? {
            let w = ceil(width * scale), h = ceil(height * scale)
            guard scale > 0, w > 0, h > 0, w <= CGFloat(byteLimit / 4), h <= CGFloat(byteLimit / 64) else { return nil }
            let stride = ((Int(w) * 4 + 63) / 64) * 64
            guard Int(h) <= byteLimit / stride else { return nil }
            return (Int(w), Int(h), stride)
        }
    }

    private final class Workspace {
        let source: Source
        let storage: NSTextStorage
        let manager = NSLayoutManager()
        #if os(macOS)
        let container = NSTextContainer(containerSize: NSSize(width: 1, height: CGFloat.greatestFiniteMagnitude))
        #else
        let container = NSTextContainer(size: CGSize(width: 1, height: CGFloat.greatestFiniteMagnitude))
        #endif
        var lastUse: UInt64 = 0
        var previous: (width: CGFloat, height: CGFloat)?
        var current: (width: CGFloat, height: CGFloat)?

        init(source: Source) {
            self.source = source
            switch source.storage {
            case .snapshot(let value):
                storage = NSTextStorage(attributedString: NSAttributedString(value))
            #if os(macOS)
            case .rendered(let text):
                storage = NSTextStorage(attributedString: text.value)
            #endif
            }
            #if os(macOS)
            manager.backgroundLayoutEnabled = false
            #endif
            manager.usesFontLeading = true
            container.lineFragmentPadding = 0
            container.widthTracksTextView = false
            container.heightTracksTextView = false
            container.lineBreakMode = .byWordWrapping
            manager.addTextContainer(container)
            storage.addLayoutManager(manager)
        }

        func height(width: CGFloat) -> CGFloat {
            if let current, current.width == width { return current.height }
            if let previous, previous.width == width { return previous.height }
            #if os(macOS)
            container.containerSize = NSSize(width: width, height: .greatestFiniteMagnitude)
            #else
            container.size = CGSize(width: width, height: .greatestFiniteMagnitude)
            #endif
            manager.ensureLayout(for: container)
            let height = ceil(manager.usedRect(for: container).height)
            previous = current
            current = (width, height)
            return height
        }

        // A previous-height hit leaves the glyphs at the current width. Never
        // reactivate that older layout just to generate a transient image.
        func linePosition(for character: Int, width: CGFloat, requestIndex: Int) -> LinePosition? {
            guard current?.width == width, character >= 0, character < storage.length else { return nil }
            let glyph = manager.glyphIndexForCharacter(at: character)
            guard glyph < manager.numberOfGlyphs else { return nil }
            let top = manager.lineFragmentRect(forGlyphAt: glyph, effectiveRange: nil).minY
            guard top.isFinite else { return nil }
            return LinePosition(requestIndex: requestIndex, width: width, character: character, top: top)
        }

        func render(_ request: PreviewRequest, width: CGFloat, height: CGFloat,
                    line: LinePosition?) -> PreviewOutcome {
            guard current?.width == width else { return .native(.inactiveLayout) }
            let viewport = request.viewportHeight, scale = request.scale
            guard width.isFinite, width > 0, height.isFinite, height > 0,
                  viewport.isFinite, viewport > 0, scale.isFinite, scale > 0 else {
                return .native(.invalidGeometry)
            }
            let y: CGFloat
            var character: Int?
            var lineTop: CGFloat?
            switch request.placement {
            case .top:
                y = 0
            case .bottom(let distance):
                y = height - distance - viewport
            case let .line(index, offset):
                guard let line, line.character == index else { return .native(.invalidAnchor) }
                lineTop = line.top
                character = index
                y = line.top - offset
            }
            guard y.isFinite else { return .native(.invalidGeometry) }
            let origin = min(max(0, y), max(0, height - viewport))
            let start = floor(max(0, origin - 32) * scale) / scale
            let end = min(height, origin + viewport + 32)
            guard let pixels = PreviewPolicy.allocation(width: width, height: end - start, scale: scale) else {
                return .native(.overBudget)
            }
            let rect = CGRect(x: 0, y: start, width: CGFloat(pixels.width) / scale,
                              height: CGFloat(pixels.height) / scale)
            let range = manager.glyphRange(forBoundingRect: rect.insetBy(dx: 0, dy: -8), in: container)
            guard let space = CGColorSpace(name: CGColorSpace.sRGB),
                  let context = CGContext(data: nil, width: pixels.width, height: pixels.height,
                    bitsPerComponent: 8, bytesPerRow: pixels.rowBytes, space: space,
                    bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return .native(.context) }
            context.translateBy(x: 0, y: CGFloat(pixels.height))
            context.scaleBy(x: scale, y: -scale)
            context.translateBy(x: 0, y: -start)
            func draw() {
                manager.drawBackground(forGlyphRange: range, at: .zero)
                manager.drawGlyphs(forGlyphRange: range, at: .zero)
            }
            #if os(macOS)
            guard let appearance = NSAppearance(named: NSAppearance.Name(rawValue: request.appearance)) else {
                return .native(.appearance)
            }
            NSGraphicsContext.saveGraphicsState()
            defer { NSGraphicsContext.restoreGraphicsState() }
            NSGraphicsContext.current = NSGraphicsContext(cgContext: context, flipped: true)
            appearance.performAsCurrentDrawingAppearance { draw() }
            #else
            let traits = UITraitCollection { settings in
                settings.userInterfaceStyle = request.style
                settings.accessibilityContrast = request.contrast
                settings.displayScale = scale
            }
            UIGraphicsPushContext(context)
            defer { UIGraphicsPopContext() }
            traits.performAsCurrent { draw() }
            #endif
            guard let image = context.makeImage() else { return .native(.image) }
            return .ready(VisibleBand(image: image, rect: rect, size: CGSize(width: width, height: height),
                                      scale: scale, character: character, lineTop: lineTop))
        }
    }

    #if os(macOS)
    private var workspaces: [ObjectIdentifier: Workspace] = [:]
    private var retainedCharacters = 0
    private var sequence: UInt64 = 0

    private func workspace(for request: Request) -> Workspace {
        let key = ObjectIdentifier(request.source)
        let workspace: Workspace
        if let cached = workspaces[key] {
            workspace = cached
        } else {
            workspace = Workspace(source: request.source)
            workspaces[key] = workspace
            retainedCharacters += request.source.length
        }
        sequence &+= 1
        workspace.lastUse = sequence
        while workspaces.count > 192 || retainedCharacters > 200_000 {
            guard let oldest = workspaces.min(by: { $0.value.lastUse < $1.value.lastUse }) else { break }
            workspaces.removeValue(forKey: oldest.key)
            retainedCharacters -= oldest.value.source.length
        }
        return workspace
    }
    #else
    private var active: Workspace?

    private func workspace(for request: Request) -> Workspace {
        if let active, active.source === request.source { return active }
        let workspace = Workspace(source: request.source)
        active = workspace
        return workspace
    }
    #endif

    public func layoutBatch(_ requests: [Request], preview: PreviewRequest?) async -> BatchResult? {
        var result: [CGFloat] = []
        var outcome = PreviewOutcome.notRequested
        var effects: [RowEffect] = []
        var anchor: LinePosition?
        #if os(macOS) && CORPTIE_RESIZE_PROFILE
        var layoutCPU: UInt64 = 0, renderCPU: UInt64 = 0
        #endif
        result.reserveCapacity(requests.count)
        for (index, request) in requests.enumerated() {
            if index > 0, index.isMultiple(of: 16) { await Task.yield() }
            guard !Task.isCancelled, request.width.isFinite, request.width > 0 else { return nil }
            let height = autoreleasepool {
                let workspace = workspace(for: request)
                #if os(macOS) && CORPTIE_RESIZE_PROFILE
                let start = clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID)
                #endif
                let height = workspace.height(width: request.width)
                if let geometry = request.bodyGeometry {
                    if effects.isEmpty { effects = Array(repeating: .systemFitting, count: requests.count) }
                    effects[index] = geometry.effect(at: height)
                }
                var character = request.lineAnchor
                if let preview, preview.requestIndex == index, case .line(let index, _) = preview.placement {
                    character = index
                }
                let line = character.flatMap { workspace.linePosition(for: $0, width: request.width, requestIndex: index) }
                if let line { anchor = line }
                #if os(macOS) && CORPTIE_RESIZE_PROFILE
                layoutCPU += clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID) - start
                #endif
                if let preview, preview.requestIndex == index, !Task.isCancelled {
                    #if os(macOS) && CORPTIE_RESIZE_PROFILE
                    let drawStart = clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID)
                    #endif
                    outcome = workspace.render(preview, width: request.width, height: height, line: line)
                    #if os(macOS) && CORPTIE_RESIZE_PROFILE
                    renderCPU += clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID) - drawStart
                    #endif
                }
                return height
            }
            result.append(height)
        }
        guard !Task.isCancelled else { return nil }
        #if os(macOS) && CORPTIE_RESIZE_PROFILE
        return BatchResult(heights: result, preview: outcome, rowEffects: effects, linePosition: anchor,
                           layoutCPU: layoutCPU, renderCPU: renderCPU)
        #else
        return BatchResult(heights: result, preview: outcome, rowEffects: effects, linePosition: anchor)
        #endif
    }

    public func heights(for requests: [Request]) async -> [CGFloat] {
        await layoutBatch(requests, preview: nil)?.heights ?? []
    }
}
#endif
