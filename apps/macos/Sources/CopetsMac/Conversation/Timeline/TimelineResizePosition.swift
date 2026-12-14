import AppKit
@preconcurrency import TGUIKit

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
              let view = Self.textView(in: cell, list: list, at: top),
              let container = view.textContainer, let manager = view.layoutManager,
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
        if let text = view as? NSTextView, text.isFlipped, !text.visibleRect.isEmpty { return text }
        for child in view.subviews {
            if let text = textView(in: child, list: list, at: top) { return text }
        }
        return nil
    }

    private static func lineY(_ line: CGRect, in view: NSTextView, list: NSTableView) -> CGFloat {
        view.convert(NSPoint(x: 0, y: view.textContainerOrigin.y + line.minY), to: list).y
    }

    func restore(in table: TableView) {
        guard !table.liveScrolling, !table.clipView.isAnimateScrolling,
              let list = table.documentView as? NSTableView else { return }
        let clip = table.clipView
        var bounds = clip.bounds
        if let rowID {
            guard let item = table.item(stableId: rowID), let index = table.index(of: item) else { return }
            var top = list.rect(ofRow: index).maxY - rowOffset
            if let text, let character, character < (text.textStorage?.length ?? 0),
               let manager = text.layoutManager,
               let cell = list.view(atColumn: 0, row: index, makeIfNecessary: false),
               text.isDescendant(of: cell) {
                let glyph = manager.glyphIndexForCharacter(at: character)
                if glyph < manager.numberOfGlyphs {
                    let line = manager.lineFragmentRect(forGlyphAt: glyph, effectiveRange: nil)
                    top = Self.lineY(line, in: text, list: list) - lineOffset
                }
            }
            bounds.origin.y = top - bounds.height + table.contentInsets.top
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
