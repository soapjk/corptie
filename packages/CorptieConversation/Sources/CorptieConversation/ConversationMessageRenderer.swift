import Foundation
import CorptieClientCore

/// Each transcript owns a worker. The only values handed to views are immutable
/// strings, geometry and models. No NSTextStorage, layout manager or view crosses.
public actor ConversationMessageRenderer {
    public struct Request: Equatable, Sendable {
        public let sessionID: String
        public let messageID: String
        public let text: String
        public let style: MessageMarkdown.Style
        public let typography: ConversationTypography

        public init(sessionID: String, messageID: String, text: String,
                    style: MessageMarkdown.Style, typography: ConversationTypography) {
            self.sessionID = sessionID
            self.messageID = messageID
            self.text = text
            self.style = style
            self.typography = typography
        }

        public func belongsToSameMessage(as other: Self) -> Bool {
            sessionID == other.sessionID && messageID == other.messageID &&
                style == other.style && typography == other.typography
        }

        /// Only an append may leave the previous revision visible while work runs.
        public func canDisplayWhilePreparing(_ next: Self) -> Bool {
            belongsToSameMessage(as: next) && (text == next.text || next.text.hasPrefix(text))
        }
    }

    /// The backing store is copied once on publication. Consumers must install
    /// the runs into their own text storage, never edit an attachment in place.
    public final class Text: @unchecked Sendable {
        public let value: NSAttributedString
        fileprivate init(_ text: NSAttributedString) {
            value = NSAttributedString(attributedString: text)
        }
    }

    public struct Fragment: Identifiable, Sendable {
        public var id: String { block.id }
        public let block: ConversationLocatedContentBlock
        public let boundary: MessageTextBoundary
        public let text: Text?
        #if os(macOS)
        public fileprivate(set) var resizeSource: ConversationTextMeasurement.Source?
        #endif
        public fileprivate(set) var height: CGFloat = 0
        public fileprivate(set) var table: ConversationMarkdownTableLayout?
        public fileprivate(set) var plot: ConversationChartPlot?
    }

    public final class Content: Sendable {
        public let request: Request
        public let fullWidth: Bool
        public let naturalWidth: CGFloat
        public let fragments: [Fragment]
        fileprivate let cost: Int

        fileprivate init(_ request: Request, fullWidth: Bool, fragments: [Fragment]) {
            self.request = request
            self.fullWidth = fullWidth
            self.fragments = fragments
            naturalWidth = !fullWidth && fragments.count == 1
                ? fragments.first?.text.map { ConversationTextMeasurement.size(of: $0.value, width: 4096).width } ?? 0
                : 0
            cost = fragments.reduce(512 + request.text.utf16.count * 8) { total, fragment in
                guard let text = fragment.text?.value else { return total + 512 }
                return total + text.length * 32 + MessageMarkdown.mathImageCost(in: text) + 128
            }
        }
    }

    public struct Snapshot: Sendable {
        public let content: Content
        public let width: CGFloat
        public let fragments: [Fragment]
        public let images: MessageImageGalleryLayout.Layout
        fileprivate let geometries: [MessageImageGeometry?]
        fileprivate let tableWidth: CGFloat

        public func gallery(matching images: [MessageImageGeometry?], width: CGFloat) -> MessageImageGalleryLayout.Layout? {
            self.width == width && geometries == images ? self.images : nil
        }
    }

    private final class Entry {
        let content: Content
        var snapshot: Snapshot?
        init(_ content: Content) { self.content = content }
    }

    private let entries = NSCache<NSString, Entry>()
    private let formulas = NSCache<NSString, Text>()
    private var lines = MessageMarkdown.LineCache()
    private let prepareLinks: @Sendable (String) -> String

    public init(prepareLinks: @escaping @Sendable (String) -> String = { $0 }) {
        self.prepareLinks = prepareLinks
        entries.countLimit = 128
        entries.totalCostLimit = 12 * 1024 * 1024
        formulas.countLimit = 64
        formulas.totalCostLimit = 4 * 1024 * 1024
    }

    var reusedLineCount: Int { lines.hits }

    public func removeAll() {
        entries.removeAllObjects()
        formulas.removeAllObjects()
        lines = MessageMarkdown.LineCache()
    }

    /// One revision per message. A cache hit must also match the authoritative
    /// text, style and metrics. An offset alone cannot identify a streamed edit.
    public func prepare(_ request: Request) async throws -> Content {
        try Task.checkCancellation()
        let key = request.messageID as NSString
        let previous = entries.object(forKey: key)?.content
        if let previous, previous.request == request { return previous }
        let text = request.text
        let rich = text.contains("|") || text.contains("corptie-chart")
        let blocks = rich ? ConversationMarkdownTables.expanding(
            ConversationChartBlocks.parseLocated(text, messageID: request.messageID), messageID: request.messageID)
            : [ConversationLocatedContentBlock(messageID: request.messageID, startUTF16: 0, content: .markdown(text))]
        let reusable = previous?.request.belongsToSameMessage(as: request) == true ? previous : nil
        var result: [Fragment] = []
        for (index, block) in blocks.enumerated() {
            try Task.checkCancellation()
            let boundary = MessageTextBoundary.fragment(index: index, count: blocks.count)
            if let reusable, reusable.fragments.indices.contains(index),
               reusable.fragments[index].block == block, reusable.fragments[index].boundary == boundary {
                result.append(reusable.fragments[index])
                continue
            }
            let body: String?
            switch block.content {
            case .markdown(let raw): body = raw
            case .invalidChart(let raw, let reason):
                #if os(macOS)
                body = "> \(reason)\n\n\(raw)"
                #else
                body = raw
                #endif
            case .table, .chart: body = nil
            }
            var rendered: Text?
            if let body {
                let source = prepareLinks(body)
                let renderer = try await makeRenderer(for: [source], request: request, typography: request.typography)
                let value = MessageMarkdown.render(text: source, style: request.style, boundary: boundary,
                                                   typography: request.typography, renderer: renderer)
                rendered = Text(value)
            }
            var fragment = Fragment(block: block, boundary: boundary, text: rendered)
            #if os(macOS)
            if let rendered { fragment.resizeSource = ConversationTextMeasurement.Source(rendered: rendered) }
            #endif
            result.append(fragment)
        }
        try Task.checkCancellation()
        let fullWidth = MessageBubbleWidthPolicy.requiresFullWidthLayout(text) ||
            blocks.contains { if case .markdown = $0.content { return false }; return true }
        let content = Content(request, fullWidth: fullWidth, fragments: result)
        try Task.checkCancellation()
        if content.cost <= entries.totalCostLimit {
            entries.setObject(Entry(content), forKey: key, cost: content.cost)
        }
        return content
    }

    /// The host resolves the card width with its existing header, attachment and
    /// lane policy between prepare and layout. A width change reuses the runs.
    /// During a live resize tables can retain their last viewport while the
    /// surrounding text and images follow the new width.
    public func layout(_ content: Content, width proposed: CGFloat,
                       images: [MessageImageGeometry?] = [], tableWidth: CGFloat? = nil) async throws -> Snapshot {
        try Task.checkCancellation()
        let width = proposed.isFinite ? max(1, proposed) : MessageBubbleWidthPolicy.fullWidthBody
        let tableWidth = tableWidth.flatMap { $0.isFinite && $0 > 0 ? $0 : nil } ?? width
        let request = content.request
        let entry = entries.object(forKey: request.messageID as NSString)
        if let ready = entry?.snapshot, ready.content === content, ready.width == width,
           ready.tableWidth == tableWidth, ready.geometries == images { return ready }
        var fragments = content.fragments
        for index in fragments.indices {
            try Task.checkCancellation()
            switch fragments[index].block.content {
            case .markdown, .invalidChart:
                if let text = fragments[index].text {
                    fragments[index].height = ConversationTextMeasurement.size(of: text.value, width: width).height
                }
            case .table(let table):
                let sources = table.exceedsDisplayBudget ? [] : table.rows.flatMap { $0.map(\.markdown) }
                let renderer = try await makeRenderer(for: sources, request: request, typography: request.typography.table)
                let geometry = ConversationMarkdownTableLayout.measured(table, width: tableWidth, style: request.style,
                    typography: request.typography, renderer: renderer)
                fragments[index].table = geometry
                fragments[index].height = geometry.height
            case .chart(let spec, _):
                fragments[index].plot = ConversationChartPlot(spec)
                fragments[index].height = ConversationChartPlot.height
            }
        }
        try Task.checkCancellation()
        let ready = Snapshot(content: content, width: width, fragments: fragments,
            images: MessageImageGalleryLayout.layout(geometries: images, width: width), geometries: images,
            tableWidth: tableWidth)
        if entry?.content === content { entry?.snapshot = ready }
        return ready
    }

    private func makeRenderer(for sources: [String], request: Request,
                              typography: ConversationTypography) async throws -> MessageMarkdown.Renderer {
        var resolved: [String: Text] = [:]
        let user = request.style == .user
        for source in sources where source.contains("$") || source.contains("\\") {
            var expressions: [MessageMath.Formula] = []
            for block in MessageMath.blocks(source) {
                switch block {
                case .formula(let formula): expressions.append(formula)
                case .text(let plain):
                    var fenced = false
                    for line in plain.components(separatedBy: "\n") {
                        let trimmed = line.trimmingCharacters(in: .whitespaces)
                        if trimmed.hasPrefix("```") || trimmed.hasPrefix("~~~") { fenced.toggle() }
                        else if !fenced { expressions += MessageMath.inline(line).map(\.formula) }
                    }
                }
            }
            for formula in expressions where resolved[formula.source] == nil {
                try Task.checkCancellation()
                let key = "\(user)|\(typography)|\(formula.source)" as NSString
                if let cached = formulas.object(forKey: key) {
                    resolved[formula.source] = cached
                    continue
                }
                let value: Text?
                if let image = MessageMathRenderer.inlineImage(formula, user: user, typography: typography) {
                    value = Text(image)
                } else {
                    // SwiftMath's restored CJK tree and allocation guard require
                    // a native label. Yield between cold formulas, never wait on
                    // the actor from the main thread.
                    value = await MainActor.run {
                        MessageMathRenderer.attributed(formula, user: user, typography: typography).map(Text.init)
                    }
                }
                if let value {
                    resolved[formula.source] = value
                    formulas.setObject(value, forKey: key, cost: 256 + MessageMarkdown.mathImageCost(in: value.value))
                }
            }
        }
        return MessageMarkdown.Renderer(formula: { formula, _, _ in resolved[formula.source]?.value }, lines: lines)
    }
}
