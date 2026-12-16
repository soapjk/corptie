import AppKit
import CorptieConversation
@preconcurrency import TGUIKit

extension TableView {
    /// Merges can temporarily clear an index or replace the item with a
    /// different object carrying the same stable ID.
    @MainActor func timelineIndex(of item: TableRowItem) -> Int? {
        let cached = item.index
        if optionalItem(at: cached) === item { return cached }
        guard let resolved = index(of: item), optionalItem(at: resolved) === item else { return nil }
        return resolved
    }
}

/// The document grows upwards, but TextKit's line fragments run downwards.
/// Keep a character on the same screen line even if the preceding paragraphs
/// wrap differently. No reference to a row or text view keeps it mounted.
@MainActor
final class TimelineResizePosition {
    private let rowID: AnyHashable?
    private let rowOffset: CGFloat
    private weak var text: NSTextView?
    private var character: Int?
    private var lineOffset: CGFloat = 0
    private(set) var expectedOrigin: CGFloat
    var followsLatest: Bool { rowID == nil }
    var hasTextAnchor: Bool { character != nil && text != nil }

    init?(in table: TableView) {
        guard let list = table.documentView as? NSTableView, !table.liveScrolling,
              !table.clipView.isAnimateScrolling else { return nil }
        let viewport = table.clipView.bounds
        expectedOrigin = viewport.minY
        if table.isAtBottom {
            rowID = nil
            rowOffset = 0
            return
        }
        let top = viewport.maxY - table.contentInsets.top
        let index = list.row(at: NSPoint(x: viewport.midX, y: top - 0.5))
        guard index > 0, let item = table.optionalItem(at: index) else { return nil }
        rowID = item.stableId
        rowOffset = list.rect(ofRow: index).maxY - top
        guard let cell = list.view(atColumn: 0, row: index, makeIfNecessary: false),
              let view = Self.textView(in: cell, list: list, at: top) else { return }
        if let host = view.superview as? ProseResizeHost, let band = host.displayed {
            guard let index = band.character, let line = band.lineTop else { return }
            text = view
            character = index
            lineOffset = host.convert(NSPoint(x: 0, y: line), to: list).y - top
            return
        }
        guard let container = view.textContainer, let manager = view.layoutManager,
              let length = view.textStorage?.length, length > 0 else { return }
        let local = view.convert(NSPoint(x: 0, y: top), from: list)
        let point = NSPoint(x: 0, y: max(0, local.y - view.textContainerOrigin.y))
        let glyph = manager.glyphIndex(for: point, in: container)
        guard glyph < manager.numberOfGlyphs else { return }
        var range = NSRange()
        let line = manager.lineFragmentRect(forGlyphAt: glyph, effectiveRange: &range)
        guard range.length > 0 else { return }
        text = view
        character = manager.characterIndexForGlyph(at: range.location)
        lineOffset = Self.lineY(line, in: view, list: list) - top
    }

    private static func textView(in view: NSView, list: NSTableView, at top: CGFloat) -> NSTextView? {
        guard !view.isHidden, !view.bounds.isEmpty else { return nil }
        let rect = view.convert(view.bounds, to: list)
        guard rect.minY < top, rect.maxY >= top else { return nil }
        if let host = view as? ProseResizeHost, host.displayed != nil { return host.textView }
        if let text = view as? NSTextView, text.isFlipped, !text.visibleRect.isEmpty { return text }
        for child in view.subviews {
            if let text = textView(in: child, list: list, at: top) { return text }
        }
        return nil
    }

    func lineAnchor(for view: NSTextView?) -> Int? {
        guard let view, view === text else { return nil }
        return character
    }

    func placement(for host: ProseResizeHost, visible: CGRect) -> ConversationTextMeasurement.Placement? {
        if followsLatest { return .bottom(distanceFromEnd: max(0, host.bounds.maxY - visible.maxY)) }
        if text === host.textView, let character {
            // The table and the text host have opposite Y axes.
            return .line(utf16Index: character, offsetFromVisibleTop: -lineOffset)
        }
        return visible.minY <= 0.5 ? .top : nil
    }

    private static func lineY(_ line: CGRect, in view: NSTextView, list: NSTableView) -> CGFloat {
        view.convert(NSPoint(x: 0, y: view.textContainerOrigin.y + line.minY), to: list).y
    }

    // Resolve an absolute target so streaming and resizing use the same line
    // without applying a second, relative scroll correction. Rebinding a rich
    // block can replace its text view; in that case keep the row fallback.
    func textOrigin(in table: TableView) -> CGFloat? {
        guard text != nil, let rowID, let list = table.documentView as? NSTableView,
              let item = table.item(stableId: rowID), let index = table.timelineIndex(of: item) else { return nil }
        return textOrigin(in: table, list: list, index: index)
    }

    private func textOrigin(in table: TableView, list: NSTableView, index: Int,
                            measuredLine: ConversationTextMeasurement.LinePosition? = nil) -> CGFloat? {
        guard let text, let character, character < (text.textStorage?.length ?? 0),
              let cell = list.view(atColumn: 0, row: index, makeIfNecessary: false),
              text.isDescendant(of: cell) else { return nil }
        if let host = text.superview as? ProseResizeHost, host.isPresenting {
            // The installed band owns the anchor. A pending result can still refer
            // to a different height and must not be converted in the old bounds.
            guard let band = host.displayed, band.character == character, let line = band.lineTop else { return nil }
            return host.convert(NSPoint(x: 0, y: line), to: list).y - lineOffset
                - table.clipView.bounds.height + table.contentInsets.top
        }
        // The caller validated the target width. A width-only change can still have
        // the old native bounds here, but its vertical origin is unchanged.
        if let measuredLine, measuredLine.character == character {
            let y = text.convert(NSPoint(x: 0, y: text.textContainerOrigin.y + measuredLine.top), to: list).y
            return y - lineOffset - table.clipView.bounds.height + table.contentInsets.top
        }
        guard let manager = text.layoutManager else { return nil }
        let glyph = manager.glyphIndexForCharacter(at: character)
        guard glyph < manager.numberOfGlyphs else { return nil }
        let line = manager.lineFragmentRect(forGlyphAt: glyph, effectiveRange: nil)
        let top = Self.lineY(line, in: text, list: list) - lineOffset
        return top - table.clipView.bounds.height + table.contentInsets.top
    }

    func restore(in table: TableView, measuredLine: ConversationTextMeasurement.LinePosition? = nil) {
        guard !table.liveScrolling, !table.clipView.isAnimateScrolling,
              let list = table.documentView as? NSTableView else { return }
        let clip = table.clipView
        var bounds = clip.bounds
        if let rowID {
            guard let item = table.item(stableId: rowID), let index = table.timelineIndex(of: item) else { return }
            bounds.origin.y = textOrigin(in: table, list: list, index: index, measuredLine: measuredLine)
                ?? (list.rect(ofRow: index).maxY - rowOffset - bounds.height + table.contentInsets.top)
        } else {
            bounds.origin.y = 0
        }
        let origin = clip.constrainBoundsRect(bounds).origin
        if abs(origin.y - clip.bounds.minY) >= 0.5 {
            clip.updateBounds(to: origin)
            table.reflectScrolledClipView(clip)
        }
        expectedOrigin = clip.bounds.minY
    }
}
