import SwiftUI
#if os(macOS)
import AppKit
private typealias TableFont = NSFont
#else
import UIKit
private typealias TableFont = UIFont
#endif

/// Public geometry and cell runs are frozen before publishing. The only
/// mutable data retained by a layout is the bounded, locked height memo.
public final class ConversationMarkdownTableLayout: @unchecked Sendable {
    private let measurements: [[CellMeasurement]]
    private let naturalColumnWidths: [CGFloat]
    private let typography: ConversationTypography
    public let cells: [[NSAttributedString]]
    public let columnWidths: [CGFloat]
    public let rowHeights: [CGFloat]
    public let textHeights: [[CGFloat]]
    public let viewportWidth: CGFloat
    public var contentWidth: CGFloat { columnWidths.reduce(0, +) }
    public let height: CGFloat
    public static let horizontalInset: CGFloat = 8
    public static let verticalInset: CGFloat = 8

    private final class CellMeasurement {
        let typography: ConversationTypography
        let text: NSAttributedString
        let naturalWidth: CGFloat
        private let lock = NSLock()
        private var heights: [(width: CGFloat, height: CGFloat)] = []
        #if os(macOS)
        @MainActor lazy var resizeSource = ConversationTextMeasurement.Source(text)
        #endif
        init(_ text: NSAttributedString, typography: ConversationTypography) {
            self.typography = typography
            self.text = text
            #if os(macOS)
            naturalWidth = ceil(text.boundingRect(with: CGSize(width: 10_000, height: 10_000),
                options: [.usesLineFragmentOrigin, .usesFontLeading]).width)
            #else
            naturalWidth = ceil(text.boundingRect(with: CGSize(width: 10_000, height: 10_000),
                options: [.usesLineFragmentOrigin, .usesFontLeading], context: nil).width)
            #endif
        }
        func cachedHeight(_ width: CGFloat) -> CGFloat? {
            lock.withLock { heights.last(where: { $0.width == width })?.height }
        }
        func remember(_ height: CGFloat, width: CGFloat) {
            lock.withLock {
                guard !heights.contains(where: { $0.width == width }) else { return }
                if heights.count == 8 { heights.removeFirst() }
                heights.append((width, height))
            }
        }
        func height(width: CGFloat) -> CGFloat {
            // Bounding-rect natural width and TextKit wrapping are not identical
            // at glyph boundaries. Cache the actual container width, not a
            // clamped estimate that can alias two different line layouts.
            let key = max(1, width)
            if let value = cachedHeight(key) { return value }
            let value = ConversationMarkdownTableLayout.textHeight(text, width: width)
            remember(value, width: key)
            return value
        }
    }
    // NSCache serializes lookup and eviction. No text system is shared.
    nonisolated(unsafe) private static let cellCache: NSCache<NSString, CellMeasurement> = {
        let value = NSCache<NSString, CellMeasurement>()
        value.countLimit = 2_048; value.totalCostLimit = 4 * 1_024 * 1_024
        return value
    }()

    nonisolated(unsafe) private static let cache: NSCache<NSString, ConversationMarkdownTableLayout> = {
        let value = NSCache<NSString, ConversationMarkdownTableLayout>()
        value.countLimit = 128
        value.totalCostLimit = 8 * 1_024 * 1_024
        return value
    }()

    @MainActor public static func measured(_ table: ConversationMarkdownTable, width: CGFloat,
                                style: MessageMarkdown.Style = .agent, typography: ConversationTypography = .classic) -> ConversationMarkdownTableLayout {
        measured(table, width: width, style: style, typography: typography, renderer: .native)
    }

    static func measured(_ table: ConversationMarkdownTable, width: CGFloat, style: MessageMarkdown.Style,
                         typography: ConversationTypography, renderer: MessageMarkdown.Renderer) -> ConversationMarkdownTableLayout {
        let normalized = width.isFinite ? max(20, floor(width)) : 320
        let key = "\(style):\(normalized):\(table.originalText)" as NSString
        if let value = cache.object(forKey: key), value.typography == typography { return value }
        let value = ConversationMarkdownTableLayout(table, width: normalized, style: style, typography: typography, renderer: renderer)
        let cost = table.originalText.utf16.count * 8 + value.cells.reduce(0) {
            $0 + $1.reduce(0) { $0 + $1.length * 16 + 128 }
        }
        if cost <= 8 * 1_024 * 1_024 { cache.setObject(value, forKey: key, cost: cost) }
        return value
    }

    private convenience init(_ table: ConversationMarkdownTable, width: CGFloat, style: MessageMarkdown.Style,
                             typography: ConversationTypography, renderer: MessageMarkdown.Renderer) {
        let measuredCells: [[CellMeasurement]] = table.exceedsDisplayBudget ? [] : table.rows.enumerated().map { row, values in
            values.enumerated().map { column, cell in
                let alignment = table.alignments.indices.contains(column) ? table.alignments[column] : .left
                let key = "\(style):\(row == 0):\(alignment.rawValue):\(cell.markdown)" as NSString
                if let cached = Self.cellCache.object(forKey: key), cached.typography == typography { return cached }
                let value = NSMutableAttributedString(attributedString:
                    MessageMarkdown.render(text: cell.markdown, style: style, boundary: .both, typography: typography.table, renderer: renderer))
                let range = NSRange(location: 0, length: value.length)
                value.enumerateAttribute(.paragraphStyle, in: range) { attribute, range, _ in
                    let paragraph = (attribute as? NSParagraphStyle)?.mutableCopy() as? NSMutableParagraphStyle
                        ?? NSMutableParagraphStyle()
                    paragraph.alignment = alignment == .right ? .right : alignment == .center ? .center : .left
                    value.addAttribute(.paragraphStyle, value: paragraph, range: range)
                }
                if row == 0 {
                    value.enumerateAttribute(.font, in: range) { attribute, range, _ in
                        guard let font = attribute as? TableFont else { return }
                        #if os(macOS)
                        let bold = typography.isReading
                            ? (font.fontDescriptor.symbolicTraits.contains(.monoSpace)
                                ? NSFont.monospacedSystemFont(ofSize: font.pointSize, weight: .semibold)
                                : NSFont.systemFont(ofSize: font.pointSize, weight: .semibold))
                            : NSFont(descriptor: font.fontDescriptor.withSymbolicTraits(
                                font.fontDescriptor.symbolicTraits.union(.bold)), size: font.pointSize) ?? font
                        #else
                        let descriptor = font.fontDescriptor.withSymbolicTraits(
                            font.fontDescriptor.symbolicTraits.union(.traitBold)) ?? font.fontDescriptor
                        let bold = typography.isReading
                            ? (font.fontDescriptor.symbolicTraits.contains(.traitMonoSpace)
                                ? UIFont.monospacedSystemFont(ofSize: font.pointSize, weight: .semibold)
                                : UIFont.systemFont(ofSize: font.pointSize, weight: .semibold))
                            : UIFont(descriptor: descriptor, size: font.pointSize)
                        #endif
                        value.addAttribute(.font, value: bold, range: range)
                    }
                }
                let measured = CellMeasurement(value.copy() as! NSAttributedString, typography: typography)
                Self.cellCache.setObject(measured, forKey: key, cost: cell.markdown.utf16.count * 8 + value.length * 16 + 256)
                return measured
            }
        }
        let count = measuredCells.first?.count ?? 0
        let naturalWidths = (0..<count).map { column in
            let natural = measuredCells.map { row -> CGFloat in
                guard row.indices.contains(column) else { return 0 }
                return row[column].naturalWidth
            }.max() ?? 0
            return min(260, max(72, natural + Self.horizontalInset * 2))
        }
        self.init(width: width, typography: typography, measurements: measuredCells,
                  cells: measuredCells.map { $0.map(\.text) }, naturalWidths: naturalWidths)
    }

    public func resized(to width: CGFloat) -> ConversationMarkdownTableLayout {
        let normalized = width.isFinite ? max(20, floor(width)) : 320
        if normalized == viewportWidth { return self }
        return ConversationMarkdownTableLayout(width: normalized, typography: typography,
            measurements: measurements, cells: cells, naturalWidths: naturalColumnWidths)
    }

    private static func columns(_ naturalWidths: [CGFloat], fitting width: CGFloat) -> [CGFloat] {
        var widths = naturalWidths
        // Shrink spacious columns evenly, but never crush all columns merely
        // to avoid horizontal scrolling on a phone.
        var excess = widths.reduce(0, +) - width
        while excess > 0.5 {
            let candidates = widths.indices.filter { widths[$0] > 72.5 }
            guard !candidates.isEmpty else { break }
            let share = excess / CGFloat(candidates.count)
            for index in candidates {
                let reduction = min(share, widths[index] - 72)
                widths[index] -= reduction; excess -= reduction
            }
        }
        // Let fitting tables use the prose lane; retain horizontal overflow
        // when the columns' readable minimum widths exceed the viewport.
        let spareWidth = width - widths.reduce(0, +)
        if spareWidth > 0, !widths.isEmpty {
            let share = spareWidth / CGFloat(widths.count)
            widths = widths.map { $0 + share }
        }
        return widths
    }

    #if os(macOS)
    /// Indices refer to the owning timeline's single batch. A plan is only
    /// consumed with its original immutable layout and exact proposed width.
    @MainActor public struct ResizePlan {
        fileprivate let original: ConversationMarkdownTableLayout
        fileprivate let width: CGFloat
        fileprivate let columns: [CGFloat]
        fileprivate let changed: [(row: Int, column: Int, request: Int)]
        fileprivate let cached: [[CGFloat]]

        public var changesColumns: Bool { columns != original.columnWidths }

        public func resolve(heights: [CGFloat]) -> ConversationMarkdownTableLayout {
            if original.viewportWidth == width { return original }
            var sizes = cached
            for entry in changed {
                guard heights.indices.contains(entry.request) else { return original.resized(to: width) }
                let value = max(14, heights[entry.request])
                sizes[entry.row][entry.column] = value
                original.measurements[entry.row][entry.column].remember(value,
                    width: columns[entry.column] - ConversationMarkdownTableLayout.horizontalInset * 2)
            }
            return ConversationMarkdownTableLayout(width: width, typography: original.typography,
                measurements: original.measurements, cells: original.cells, naturalWidths: original.naturalColumnWidths,
                preparedColumns: columns, preparedHeights: sizes)
        }
    }

    @MainActor public func prepareResize(to proposedWidth: CGFloat, requests: inout [ConversationTextMeasurement.Request]) -> ResizePlan {
        let width = proposedWidth.isFinite ? max(20, floor(proposedWidth)) : 320
        let columns = Self.columns(naturalColumnWidths, fitting: width)
        var sizes = textHeights
        var changed: [(row: Int, column: Int, request: Int)] = []
        for column in columns.indices where columns[column] != columnWidths[column] {
            let textWidth = columns[column] - Self.horizontalInset * 2
            for row in measurements.indices where measurements[row].indices.contains(column) {
                let cell = measurements[row][column]
                if let cached = cell.cachedHeight(textWidth) {
                    sizes[row][column] = cached
                } else if let source = cell.resizeSource {
                    changed.append((row, column, requests.count))
                    requests.append(.init(source, width: textWidth))
                } else {
                    sizes[row][column] = cell.height(width: textWidth)
                }
            }
        }
        return ResizePlan(original: self, width: width, columns: columns, changed: changed, cached: sizes)
    }
    #endif

    private init(width: CGFloat, typography: ConversationTypography, measurements: [[CellMeasurement]],
                 cells: [[NSAttributedString]], naturalWidths: [CGFloat],
                 preparedColumns: [CGFloat]? = nil, preparedHeights: [[CGFloat]]? = nil) {
        self.typography = typography
        self.measurements = measurements
        self.cells = cells
        self.naturalColumnWidths = naturalWidths
        viewportWidth = width
        guard !measurements.isEmpty else {
            columnWidths = []; rowHeights = [44]; textHeights = []; height = 56; return
        }
        let widths = preparedColumns ?? Self.columns(naturalWidths, fitting: width)
        columnWidths = widths
        let textHeights = preparedHeights ?? measurements.map { row in
            row.enumerated().map { column, cell in
                cell.height(width: widths[column] - Self.horizontalInset * 2)
            }
        }
        self.textHeights = textHeights
        rowHeights = textHeights.map { max(26, ($0.max() ?? 0) + Self.verticalInset * 2) }
        height = rowHeights.reduce(0, +) + 12
    }

    private static func textHeight(_ text: NSAttributedString, width: CGFloat) -> CGFloat {
        max(14, ConversationTextMeasurement.size(of: text, width: width).height)
    }
}

public struct ConversationMarkdownTableView: View {
    @Environment(\.conversationStrings) private var strings
    public let table: ConversationMarkdownTable
    public let layout: ConversationMarkdownTableLayout
    // The scroll viewport can follow the message without changing its document.
    private let viewportWidth: CGFloat
    public var allowsSelection: Bool
    @Environment(\.openURL) private var openURL
    public var openLink: ((URL) -> Void)?
    public var selectText: (() -> Void)?

    public init(table: ConversationMarkdownTable, layout: ConversationMarkdownTableLayout,
                viewportWidth: CGFloat? = nil,
                allowsSelection: Bool = true, openLink: ((URL) -> Void)? = nil,
                selectText: (() -> Void)? = nil) {
        self.table = table; self.layout = layout
        self.viewportWidth = viewportWidth ?? layout.viewportWidth
        self.allowsSelection = allowsSelection; self.openLink = openLink
        self.selectText = selectText
    }

    #if !os(macOS)
    private var tableContent: some View {
        VStack(spacing: 0) {
            ForEach(layout.cells.indices, id: \.self) { row in
                HStack(alignment: .top, spacing: 0) {
                    ForEach(layout.cells[row].indices, id: \.self) { column in
                        TableNativeText(text: layout.cells[row][column],
                            size: CGSize(width: layout.columnWidths[column] - 16,
                                         height: layout.textHeights[row][column]),
                            allowsSelection: allowsSelection, openLink: { url in
                                if let openLink { openLink(url) } else { openURL(url) }
                            })
                            .frame(width: layout.columnWidths[column] - 16,
                                   height: layout.textHeights[row][column])
                            .padding(.horizontal, ConversationMarkdownTableLayout.horizontalInset)
                            .padding(.vertical, ConversationMarkdownTableLayout.verticalInset)
                            .frame(width: layout.columnWidths[column], height: layout.rowHeights[row],
                                   alignment: .topLeading)
                            .accessibilityLabel("\(row == 0 ? "表头" : "第\(row)行")，\(table.rows[0][column].plainText)：\(table.rows[row][column].plainText)")
                    }
                }
                .overlay(alignment: .bottom) {
                    if row < layout.cells.count - 1 {
                        Rectangle().fill(Color.primary.opacity(row == 0 ? 0.14 : 0.06))
                            .frame(height: 0.5)
                    }
                }
            }
        }
        .frame(width: layout.contentWidth)
    }
    #endif

    public var body: some View {
        Group {
            if table.exceedsDisplayBudget {
                Text("表格过大，暂不展开；可复制完整 Markdown 表格。", bundle: .module)
                    .font(.caption).foregroundStyle(.secondary)
                    .frame(width: viewportWidth, height: layout.height, alignment: .leading)
            } else {
                Group {
                #if os(macOS)
                ClickActivatedTableScroll(table: table, layout: layout, allowsSelection: allowsSelection) { url in
                    if let openLink { openLink(url) } else { openURL(url) }
                }
                #else
                ScrollView(.horizontal) { tableContent }
                #endif
                }
                .frame(width: viewportWidth, height: layout.height, alignment: .topLeading)
            }
        }
        .contextMenu {
            Button(table.exceedsDisplayBudget ? strings("复制完整 Markdown 表格") : strings("复制表格")) {
                let value = table.exceedsDisplayBudget ? table.originalText : table.tabSeparatedText
                #if os(macOS)
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(value, forType: .string)
                #else
                UIPasteboard.general.string = value
                #endif
            }
            if let selectText { Button(strings("选择文本"), action: selectText) }
        }
        .accessibilityIdentifier("message-markdown-table")
    }
}

#if os(macOS)
/// Native focus is the activation state, so clicking another table or the
/// transcript automatically gives the wheel back without global event monitors.
final class ClickActivatedTableScrollView: NSScrollView {
    override var acceptsFirstResponder: Bool { true }
    override func becomeFirstResponder() -> Bool { true }
    var handlesTableScroll: Bool {
        guard let responder = window?.firstResponder else { return false }
        return responder === self || (responder as? NSView)?.isDescendant(of: self) == true
    }
    func activateScrolling() { window?.makeFirstResponder(self) }
    override func hitTest(_ point: NSPoint) -> NSView? {
        let target = super.hitTest(point)
        if target != nil, NSApp.currentEvent?.type == .leftMouseDown { activateScrolling() }
        return target
    }
    override func scrollWheel(with event: NSEvent) {
        if handlesTableScroll { super.scrollWheel(with: event) }
        else { enclosingScrollView?.scrollWheel(with: event) }
    }
    override func keyDown(with event: NSEvent) {
        if event.keyCode == 53 { window?.makeFirstResponder(enclosingScrollView) }
        else { super.keyDown(with: event) }
    }
}

private struct ClickActivatedTableScroll: NSViewRepresentable {
    @Environment(\.detailScrollRouter) private var detailRouter
    let table: ConversationMarkdownTable
    let layout: ConversationMarkdownTableLayout
    let allowsSelection: Bool
    let openLink: (URL) -> Void

    func makeNSView(context: Context) -> ClickActivatedTableScrollView {
        let scroll = ClickActivatedTableScrollView()
        scroll.drawsBackground = false
        scroll.hasHorizontalScroller = true
        scroll.hasVerticalScroller = false
        scroll.autohidesScrollers = true
        scroll.scrollerStyle = .overlay
        scroll.verticalScrollElasticity = .none
        scroll.documentView = MarkdownTableDocument(frame: .zero)
        return scroll
    }

    func updateNSView(_ scroll: ClickActivatedTableScrollView, context: Context) {
        detailRouter?.register(scroll)
        guard let document = scroll.documentView as? MarkdownTableDocument else { return }
        document.openLink = openLink
        document.apply(table, geometry: layout, selectable: allowsSelection)
    }
}

/// Keep the native selectable text views and move them in one pass. Updating
/// a nested hosting view for each new width used to lay out every stack,
/// accessibility label, padding and divider a second time.
private final class MarkdownTableDocument: NSView, NSTextViewDelegate {
    override var isFlipped: Bool { true }
    var openLink: (URL) -> Void = { _ in }
    private var geometry: ConversationMarkdownTableLayout?
    private var appliedSelectionEnabled = false
    private var views: [[NSTextView]] = []
    private var separators: [CGFloat] = []

    func apply(_ table: ConversationMarkdownTable, geometry next: ConversationMarkdownTableLayout, selectable: Bool) {
        guard geometry !== next || selectable != appliedSelectionEnabled else { return }
        let old = geometry
        geometry = next
        appliedSelectionEnabled = selectable
        let size = CGSize(width: next.contentWidth, height: next.height)
        if frame.size != size { setFrameSize(size) }
        let changedShape = views.count != next.cells.count ||
            zip(views, next.cells).contains { $0.count != $1.count }
        if changedShape {
            for row in views { for view in row { view.removeFromSuperview() } }
            views = next.cells.map { row in row.map { _ in makeTextView() } }
        }
        let headersChanged = changedShape || old?.cells.first?.indices.contains {
            old?.cells[0][$0] !== next.cells[0][$0]
        } == true
        let padX = ConversationMarkdownTableLayout.horizontalInset
        let padY = ConversationMarkdownTableLayout.verticalInset
        var y: CGFloat = 6
        separators.removeAll(keepingCapacity: true)
        for row in views.indices {
            var x: CGFloat = 0
            for column in views[row].indices {
                let view = views[row][column]
                let text = next.cells[row][column]
                let updated = changedShape || old?.cells[row][column] !== text
                let rect = CGRect(x: x + padX, y: y + padY,
                                  width: next.columnWidths[column] - 2 * padX, height: next.textHeights[row][column])
                if view.isSelectable != selectable { view.isSelectable = selectable }
                if view.textContainer?.containerSize.width != rect.width {
                    view.textContainer?.containerSize = CGSize(width: rect.width, height: .greatestFiniteMagnitude)
                }
                if updated { view.textStorage?.setAttributedString(text) }
                if updated || headersChanged {
                    view.setAccessibilityLabel("\(row == 0 ? "表头" : "第\(row)行")，\(table.rows[0][column].plainText)：\(table.rows[row][column].plainText)")
                }
                if view.frame != rect { view.frame = rect }
                x += next.columnWidths[column]
            }
            y += next.rowHeights[row]
            if row + 1 < views.count { separators.append(y) }
        }
        needsDisplay = true
    }

    private func makeTextView() -> NSTextView {
        let storage = NSTextStorage()
        let manager = NSLayoutManager()
        let container = NSTextContainer(size: CGSize(width: 1, height: CGFloat.greatestFiniteMagnitude))
        container.lineFragmentPadding = 0
        container.widthTracksTextView = false
        manager.usesFontLeading = true
        manager.addTextContainer(container)
        storage.addLayoutManager(manager)
        let view = NSTextView(frame: .zero, textContainer: container)
        view.isEditable = false
        view.drawsBackground = false
        view.textContainerInset = .zero
        view.isHorizontallyResizable = false
        view.isVerticallyResizable = false
        view.delegate = self
        addSubview(view)
        return view
    }

    override func draw(_ dirtyRect: NSRect) {
        for (index, y) in separators.enumerated() where y >= dirtyRect.minY && y - 0.5 <= dirtyRect.maxY {
            NSColor.labelColor.withAlphaComponent(index == 0 ? 0.14 : 0.06).setFill()
            NSRect(x: 0, y: y - 0.5, width: bounds.width, height: 0.5).fill()
        }
    }

    func textView(_ view: NSTextView, clickedOnLink link: Any, at charIndex: Int) -> Bool {
        guard let url = (link as? URL) ?? (link as? String).flatMap(URL.init(string:)) else { return false }
        openLink(url)
        return true
    }
}
#else
private struct TableNativeText: UIViewRepresentable {
    let text: NSAttributedString
    let size: CGSize
    let allowsSelection: Bool
    let openLink: (URL) -> Void
    final class Coordinator: NSObject, UITextViewDelegate {
        var openLink: (URL) -> Void = { _ in }
        func textView(_ view: UITextView, primaryActionFor textItem: UITextItem,
                      defaultAction: UIAction) -> UIAction? {
            guard case .link(let url) = textItem.content else { return defaultAction }
            return UIAction { [weak self] _ in self?.openLink(url) }
        }
    }
    func makeCoordinator() -> Coordinator { Coordinator() }
    func makeUIView(context: Context) -> UITextView {
        let storage = NSTextStorage(); let manager = NSLayoutManager()
        let container = NSTextContainer(size: CGSize(width: 0, height: CGFloat.greatestFiniteMagnitude))
        container.lineFragmentPadding = 0; container.widthTracksTextView = false
        manager.usesFontLeading = true
        manager.addTextContainer(container); storage.addLayoutManager(manager)
        let view = UITextView(frame: .zero, textContainer: container)
        view.isEditable = false; view.isScrollEnabled = false; view.backgroundColor = .clear
        view.textContainerInset = .zero; view.delegate = context.coordinator
        return view
    }
    func updateUIView(_ view: UITextView, context: Context) {
        context.coordinator.openLink = openLink
        view.textContainer.size = CGSize(width: size.width, height: .greatestFiniteMagnitude)
        view.isSelectable = true
        for case let recognizer as UILongPressGestureRecognizer in view.gestureRecognizers ?? [] {
            recognizer.isEnabled = allowsSelection
        }
        if !allowsSelection { view.selectedRange = NSRange(location: 0, length: 0) }
        if !view.attributedText.isEqual(to: text) { view.attributedText = text }
    }
    func sizeThatFits(_ proposal: ProposedViewSize, uiView: UITextView, context: Context) -> CGSize? { size }
}
#endif
