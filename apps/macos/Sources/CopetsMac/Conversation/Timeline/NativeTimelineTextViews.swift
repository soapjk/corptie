import AppKit
import SwiftUI
import TGUIKit
import CorptieConversation
import CorptieClientCore

@MainActor
final class NativeTimelineTextView: NSTextView, NSTextViewDelegate {
    var usesIntrinsicHeight = false

    override var intrinsicContentSize: NSSize {
        guard usesIntrinsicHeight, let container = textContainer, let manager = layoutManager else {
            return super.intrinsicContentSize
        }
        guard (textStorage?.length ?? 0) > 0 else { return .init(width: NSView.noIntrinsicMetric, height: 0) }
        guard container.containerSize.width > 0 else {
            return .init(width: NSView.noIntrinsicMetric, height: NSView.noIntrinsicMetric)
        }
        manager.ensureLayout(for: container)
        return .init(width: NSView.noIntrinsicMetric, height: ceil(manager.usedRect(for: container).height))
    }

    func prepareIntrinsicWidth(_ width: CGFloat) {
        guard usesIntrinsicHeight, width > 0, let container = textContainer else { return }
        container.widthTracksTextView = false
        let size = NSSize(width: width, height: CGFloat.greatestFiniteMagnitude)
        guard container.containerSize != size else { return }
        container.containerSize = size
        invalidateIntrinsicContentSize()
    }

    override func setFrameSize(_ newSize: NSSize) {
        let widthChanged = frame.width != newSize.width
        // Update TextKit before AppKit asks for the height at the new width.
        if usesIntrinsicHeight && widthChanged && newSize.width > 0 {
            prepareIntrinsicWidth(newSize.width)
        }
        super.setFrameSize(newSize)

    }

    // The complete text remains available to TextKit for wrapping, selection and copy.
    final class AppendLayoutManager: NSLayoutManager {
        struct Fade {
            var characters: NSRange
            let start: CFTimeInterval
        }
        var fades: [Fade] = []
        var first = 0
        var started = 0
        var frameTime: CFTimeInterval = 0

        func schedule(_ text: NSString, from offset: Int, now: CFTimeInterval) {
            var index = offset
            while index < text.length {
                let cluster = text.rangeOfComposedCharacterSequence(at: index)
                if cluster.location < index {
                    if fades.last?.characters.location == cluster.location {
                        fades[fades.count - 1].characters = cluster
                    }
                } else {
                    let start = NativeTimelineTextView.nextAppendStart(after: fades.last?.start, now: now)
                    fades.append(Fade(characters: cluster, start: start))
                }
                index = NSMaxRange(cluster)
            }
        }

        func advance(to now: CFTimeInterval) {
            frameTime = now
            let oldFirst = first
            while started < fades.count, fades[started].start <= now { started += 1 }
            while first < started, now - fades[first].start >= NativeTimelineTextView.fadeDuration { first += 1 }
            if oldFirst < started {
                invalidateDisplay(forCharacterRange: NSUnionRange(fades[oldFirst].characters, fades[started - 1].characters))
            }
            if first > 256 && first >= fades.count / 2 {
                fades.removeFirst(first)
                started -= first
                first = 0
            }
        }

        override func drawGlyphs(forGlyphRange range: NSRange, at origin: NSPoint) {
            guard first < fades.count, let context = NSGraphicsContext.current?.cgContext else {
                super.drawGlyphs(forGlyphRange: range, at: origin)
                return
            }
            var cursor = range.location
            let boundary = glyphIndexForCharacter(at: fades[first].characters.location)
            let clearEnd = min(NSMaxRange(range), boundary)
            if clearEnd > cursor {
                super.drawGlyphs(forGlyphRange: NSRange(location: cursor, length: clearEnd - cursor), at: origin)
                cursor = clearEnd
            }
            for fade in fades[first..<started] {
                let glyphs = NSIntersectionRange(range, glyphRange(forCharacterRange: fade.characters, actualCharacterRange: nil))
                let start = max(cursor, glyphs.location)
                guard NSMaxRange(glyphs) > start else { continue }
                context.saveGState()
                context.setAlpha(NativeTimelineTextView.appendOpacity(elapsed: frameTime - fade.start))
                super.drawGlyphs(forGlyphRange: NSRange(location: start, length: NSMaxRange(glyphs) - start), at: origin)
                context.restoreGState()
                cursor = NSMaxRange(glyphs)
            }
        }
    }

    private weak var scrollingTable: TableView?
    nonisolated static func nextAppendStart(after last: CFTimeInterval?, now: CFTimeInterval) -> CFTimeInterval {
        max(now, last.map { $0 + 0.020 } ?? now)
    }

    private var revealLink: CADisplayLink?
    nonisolated private static let fadeDuration: CFTimeInterval = 0.18

    nonisolated static func appendOpacity(elapsed: CFTimeInterval) -> CGFloat {
        let progress = min(1, max(0, elapsed / fadeDuration))
        return progress * progress * (3 - 2 * progress)
    }

    private var pendingInsertion: CFTimeInterval?

    func revealLiveInsertion(at time: CFTimeInterval?) {
        pendingInsertion = nil
        guard let time, CACurrentMediaTime() - time < Self.fadeDuration else { return }
        if window == nil { pendingInsertion = time } else { presentAppend(from: 0) }
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window != nil, let pendingInsertion { revealLiveInsertion(at: pendingInsertion) }
    }

    func replaceMessageText(_ text: NSAttributedString, animateAppend: Bool) {
        let previousLength = textStorage?.length ?? 0
        let appended = animateAppend && text.length > previousLength
            && (previousLength == 0 || (text.string as NSString).compare(string, options: .literal,
                range: NSRange(location: 0, length: previousLength)) == .orderedSame)
        if !appended && (!animateAppend || text.string != string) { finishAppend() }
        textStorage?.setAttributedString(text)
        if appended { presentAppend(from: previousLength) }
    }

    func presentAppend(from start: Int) {
        guard let storage = textStorage, start < storage.length,
              let manager = layoutManager as? AppendLayoutManager,
              let window, window.occlusionState.contains(.visible),
              !isHiddenOrHasHiddenAncestor, !visibleRect.isEmpty, selectedRange().length == 0,
              !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion else {
            finishAppend()
            return
        }
        manager.schedule(storage.string as NSString, from: start, now: CACurrentMediaTime())
        guard manager.first < manager.fades.count else { return }
        if revealLink == nil {
            scrollingTable = enclosingScrollView as? TableView
            revealLink = displayLink(target: self, selector: #selector(advanceAppend(_:)))
            revealLink?.add(to: .main, forMode: .common)
        }
    }

    @objc private func advanceAppend(_ link: CADisplayLink) {
        guard let manager = layoutManager as? AppendLayoutManager,
              let window, window.occlusionState.contains(.visible),
              !isHiddenOrHasHiddenAncestor, !visibleRect.isEmpty, selectedRange().length == 0,
              !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion else {
            finishAppend()
            return
        }
        guard !window.inLiveResize, scrollingTable?.liveScrolling != true else { return }
        manager.advance(to: link.targetTimestamp)
        if manager.first == manager.fades.count { finishAppend() }
    }

    func finishAppend() {
        guard let link = revealLink else { return }
        link.invalidate()
        revealLink = nil
        if let manager = layoutManager as? AppendLayoutManager {
            let pending = manager.first < manager.fades.count
            manager.fades.removeAll()
            manager.first = 0
            manager.started = 0
            if pending { needsDisplay = true }
        }
    }

    override func viewWillMove(toWindow newWindow: NSWindow?) {
        if window !== newWindow { finishAppend() }
        if newWindow == nil { pendingInsertion = nil }
        super.viewWillMove(toWindow: newWindow)
    }

    var linkBaseDirectory: String?
    var cardContextMenu: NSMenu?
    // Read AppKit's selection only when routing a menu; no selection observer or
    // extra view invalidation is needed for ordinary mouse/keyboard selection.
    var usesNativeTextMenu: Bool { selectedRanges.contains { $0.rangeValue.length > 0 } }
    var linkHandler: @MainActor (URL, String?) -> Bool = { url, baseDirectory in
        MessageLinkOpener.handle(url, baseDirectory: baseDirectory)
    }

    init() {
        let textStorage = NSTextStorage()
        let layoutManager = AppendLayoutManager()
        let textContainer = NSTextContainer(containerSize: NSSize(
            width: 0,
            height: CGFloat.greatestFiniteMagnitude
        ))
        textContainer.lineFragmentPadding = 0
        textContainer.lineBreakMode = .byWordWrapping
        textContainer.widthTracksTextView = true
        textContainer.heightTracksTextView = false
        layoutManager.addTextContainer(textContainer)
        textStorage.addLayoutManager(layoutManager)
        super.init(frame: .zero, textContainer: textContainer)
        drawsBackground = false
        isEditable = false
        isSelectable = true
        isRichText = true
        delegate = self
        importsGraphics = false
        textContainerInset = .zero
        isHorizontallyResizable = false
        isVerticallyResizable = false
        maxSize = NSSize(
            width: CGFloat.greatestFiniteMagnitude,
            height: CGFloat.greatestFiniteMagnitude
        )
        identifier = NSUserInterfaceItemIdentifier("chat.timeline.body")
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func menu(for event: NSEvent) -> NSMenu? {
        guard usesNativeTextMenu else { return cardContextMenu }
        // AppKit may select the word under the click while constructing its
        // menu. Keep the user's existing range so Copy copies that selection.
        let selection = selectedRanges
        let menu = super.menu(for: event)
        if selectedRanges != selection { selectedRanges = selection }
        return menu
    }

    func beginTextSelection() {
        window?.makeFirstResponder(self)
    }

    override func copy(_ sender: Any?) {
        guard let textStorage, usesNativeTextMenu else { super.copy(sender); return }
        let parts = selectedRanges.map { textStorage.attributedSubstring(from: $0.rangeValue) }
        guard parts.contains(where: { MessageMarkdown.mathCopyText(from: $0) != nil }) else {
            super.copy(sender); return
        }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(parts.map { MessageMarkdown.mathCopyText(from: $0) ?? $0.string }.joined(separator: "\n"), forType: .string)
    }

    func endTextSelection() {
        guard usesNativeTextMenu else { return }
        setSelectedRange(NSRange(location: 0, length: 0))
    }

    override func cancelOperation(_ sender: Any?) {
        if usesNativeTextMenu {
            endTextSelection()
        } else {
            super.cancelOperation(sender)
        }
    }

    func textView(_ textView: NSTextView, clickedOnLink link: Any, at charIndex: Int) -> Bool {
        let url: URL?
        if let value = link as? URL {
            url = value
        } else if let value = link as? String {
            url = URL(string: value)
        } else {
            url = nil
        }
        guard let url else { return false }
        return linkHandler(url, linkBaseDirectory)
    }

    override func layout() {
        super.layout()
        // Shared SwiftUI leaves own their proposal width in sizeThatFits.
        // Only the native intrinsic-height renderer uses bounds as authority.
        guard usesIntrinsicHeight, let textContainer, bounds.width > 0 else { return }
        let expectedSize = NSSize(
            width: max(1, bounds.width),
            height: CGFloat.greatestFiniteMagnitude
        )
        if abs(textContainer.containerSize.width - expectedSize.width) >= 0.5
            || textContainer.containerSize.height != expectedSize.height {
            textContainer.containerSize = expectedSize
            layoutManager?.ensureLayout(for: textContainer)
            invalidateIntrinsicContentSize()
        }
    }

    var laidOutCharacterRange: NSRange {
        guard let layoutManager, let textContainer else { return NSRange(location: 0, length: 0) }
        layoutManager.ensureLayout(for: textContainer)
        let glyphRange = layoutManager.glyphRange(for: textContainer)
        return layoutManager.characterRange(forGlyphRange: glyphRange, actualGlyphRange: nil)
    }
}

@MainActor
final class NativeCollaborationRouteSummaryView: NSView {
    static let height: CGFloat = 92
    private var presentation: NativeCollaborationRoutePresentation?

    override var isFlipped: Bool { true }
    override var isOpaque: Bool { false }

    func configure(_ presentation: NativeCollaborationRoutePresentation) {
        guard self.presentation != presentation else { return }
        self.presentation = presentation
        setAccessibilityElement(true)
        setAccessibilityLabel(
            "\(presentation.routeLabel)。\(presentation.sourceLabel)：\(presentation.sourceSession)，\(presentation.sourceProject)。\(presentation.targetLabel)：\(presentation.targetName)，\(presentation.targetProject)"
        )
        needsDisplay = true
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        super.draw(dirtyRect)
        guard let presentation, bounds.width > 80 else { return }

        let accent: NSColor = presentation.destinationKind == .existingSession
            ? .systemBlue
            : .systemOrange
        let badgeFont = NSFont.systemFont(ofSize: 9, weight: .bold)
        let badgeText = presentation.routeLabel as NSString
        let badgeWidth = min(bounds.width, ceil(badgeText.size(withAttributes: [.font: badgeFont]).width) + 22)
        let badgeRect = NSRect(x: 0, y: 0, width: badgeWidth, height: 20)
        accent.withAlphaComponent(0.12).setFill()
        NSBezierPath(roundedRect: badgeRect, xRadius: 10, yRadius: 10).fill()
        badgeText.draw(
            in: badgeRect.insetBy(dx: 11, dy: 4),
            withAttributes: [.font: badgeFont, .foregroundColor: accent]
        )

        let panelY: CGFloat = 28
        let panelHeight: CGFloat = 64
        let arrowLane: CGFloat = 30
        let panelWidth = max(20, (bounds.width - arrowLane) / 2)
        let sourceRect = NSRect(x: 0, y: panelY, width: panelWidth, height: panelHeight)
        let targetRect = NSRect(x: panelWidth + arrowLane, y: panelY, width: panelWidth, height: panelHeight)
        drawPanel(
            sourceRect,
            caption: presentation.sourceLabel,
            primary: presentation.sourceSession,
            secondary: presentation.sourceProject,
            accent: .systemBlue
        )
        drawPanel(
            targetRect,
            caption: presentation.targetLabel,
            primary: presentation.targetName,
            secondary: presentation.targetProject,
            accent: accent
        )

        if let arrow = NSImage(systemSymbolName: "arrow.right", accessibilityDescription: nil) {
            let arrowRect = NSRect(
                x: panelWidth + 7,
                y: panelY + (panelHeight - 16) / 2,
                width: 16,
                height: 16
            )
            arrow.draw(in: arrowRect)
        }
    }

    private func drawPanel(
        _ rect: NSRect,
        caption: String,
        primary: String,
        secondary: String,
        accent: NSColor
    ) {
        NSColor.labelColor.withAlphaComponent(0.045).setFill()
        NSBezierPath(roundedRect: rect, xRadius: 9, yRadius: 9).fill()

        let content = rect.insetBy(dx: 9, dy: 7)
        drawTruncated(
            caption,
            in: NSRect(x: content.minX, y: content.minY, width: content.width, height: 12),
            font: .systemFont(ofSize: 8.5, weight: .bold),
            color: accent
        )
        drawTruncated(
            primary,
            in: NSRect(x: content.minX, y: content.minY + 17, width: content.width, height: 16),
            font: .systemFont(ofSize: 11, weight: .semibold),
            color: .labelColor
        )
        drawTruncated(
            secondary,
            in: NSRect(x: content.minX, y: content.minY + 36, width: content.width, height: 14),
            font: .systemFont(ofSize: 9.5, weight: .medium),
            color: .secondaryLabelColor
        )
    }

    private func drawTruncated(_ text: String, in rect: NSRect, font: NSFont, color: NSColor) {
        let paragraph = NSMutableParagraphStyle()
        paragraph.lineBreakMode = .byTruncatingTail
        (text as NSString).draw(
            in: rect,
            withAttributes: [
                .font: font,
                .foregroundColor: color,
                .paragraphStyle: paragraph
            ]
        )
    }
}
