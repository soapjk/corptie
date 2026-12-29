import AppKit
import SwiftUI
import TGUIKit
import CorptieConversation
import CorptieClientCore

/// Only a mounted, long, single-block message gets this wrapper. The native
/// view keeps its exact last frame while a sampled width is being displayed.
@MainActor
final class ProseResizeHost: NSView {
    typealias Band = ConversationTextMeasurement.VisibleBand
    let textView: NativeTimelineTextView
    weak var binding: MountedMessageLayout?
    weak var owner: TelegramTimelineTableView?
    private var artwork: CALayer?
    private var pending: Band?
    private(set) var displayed: Band?
    private(set) var revision: UInt64 = 0
    var isPresenting: Bool { displayed != nil || pending != nil }
    var canPrepare: Bool {
        window != nil && !isHiddenOrHasHiddenAncestor && pending == nil &&
            !textView.isRevealingAppend && window?.firstResponder !== textView && textView.selectedRange().length == 0 &&
            !textView.usesNativeTextMenu && !NSWorkspace.shared.isVoiceOverEnabled &&
            textView.textContainer?.maximumNumberOfLines == 0 && !bounds.isEmpty
    }

    init(_ text: NativeTimelineTextView) {
        textView = text
        super.init(frame: .zero)
        addSubview(text)
        text.autoresizingMask = []
        clipsToBounds = true
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }
    override var isFlipped: Bool { true }

    func bind(_ next: MountedMessageLayout?) {
        guard binding !== next else { return }
        discard()
        if binding?.proseHost === self { binding?.proseHost = nil }
        binding = next
        next?.proseHost = self
    }

    func stage(_ band: Band) {
        pending = band
        if matches(band) { applyIfReady() } else { needsLayout = true }
    }

    private func matches(_ band: Band) -> Bool {
        let tolerance = 0.5 / band.scale
        return abs(bounds.width - band.size.width) <= tolerance &&
            abs(bounds.height - band.size.height) <= tolerance
    }

    private func applyIfReady() {
        guard let band = pending, matches(band) else { return }
        #if CORPTIE_RESIZE_PROFILE
        let installation = TimelineResizeTimer()
        #endif
        wantsLayer = true
        guard let layer else { finish(); return }
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        let tile = artwork ?? CALayer()
        if artwork == nil {
            tile.contentsGravity = .topLeft
            layer.addSublayer(tile)
            artwork = tile
        }
        tile.contentsScale = band.scale
        tile.frame = band.rect
        tile.contents = band.image
        textView.alphaValue = 0
        displayed = band
        pending = nil
        CATransaction.commit()
        owner?.didInstallPreview(self)
        #if CORPTIE_RESIZE_PROFILE
        installation.finish(.layerInstall, in: window)
        #endif
    }

    override func layout() {
        super.layout()
        if pending != nil { applyIfReady() }
        if !isPresenting, textView.frame != bounds { textView.frame = bounds }
    }

    func validateCoverage() {
        guard isPresenting else { return }
        if pending != nil {
            // A changed SwiftUI frame may not yet have been installed.
            if needsLayout { return }
            applyIfReady()
            if pending != nil { finish(); return }
        }
        if let displayed, !displayed.covers(visibleRect.intersection(bounds)) { finish() }
    }

    func yieldToInput() {
        guard owner != nil || isPresenting else { return }
        owner?.endProseInteraction()
        finish()
    }

    override func hitTest(_ point: NSPoint) -> NSView? {
        if displayed != nil, !isHidden, bounds.contains(convert(point, from: superview)) { return textView }
        return super.hitTest(point)
    }

    func finish() {
        guard isPresenting || owner != nil else { return }
        #if CORPTIE_RESIZE_PROFILE
        let timer = isPresenting ? TimelineResizeTimer() : nil
        defer { timer?.finish(.nativeHandoff, in: window) }
        #endif
        if isPresenting, textView.frame != bounds { textView.frame = bounds }
        discard()
    }

    func discard() {
        #if CORPTIE_RESIZE_PROFILE
        let handoff = displayed != nil ? TimelineResizeTimer() : nil
        defer { handoff?.finish(.handoff, in: window) }
        #endif
        if isPresenting { needsLayout = true }
        revision &+= 1
        owner = nil
        pending = nil
        displayed = nil
        if let artwork {
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            textView.alphaValue = 1
            artwork.contents = nil
            artwork.removeFromSuperlayer()
            self.artwork = nil
            CATransaction.commit()
        }
    }

    override func viewWillMove(toWindow newWindow: NSWindow?) {
        if window !== newWindow { discard(); needsLayout = true }
        super.viewWillMove(toWindow: newWindow)
    }

    override func viewDidChangeBackingProperties() {
        super.viewDidChangeBackingProperties()
        finish()
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        finish()
    }
}

@MainActor
final class NativeTimelineTextView: NSTextView, NSTextViewDelegate {
    var usesIntrinsicHeight = false
    var isRevealingAppend: Bool { revealLink != nil }

    override func mouseDown(with event: NSEvent) {
        (superview as? ProseResizeHost)?.yieldToInput()
        super.mouseDown(with: event)
    }

    override func becomeFirstResponder() -> Bool {
        (superview as? ProseResizeHost)?.yieldToInput()
        return super.becomeFirstResponder()
    }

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
        #if CORPTIE_RESIZE_PROFILE
        let native = widthChanged ? TimelineResizeTimer() : nil
        defer { native?.finish(.nativeWidth, in: window) }
        #endif
        // Update TextKit before AppKit asks for the height at the new width.
        if usesIntrinsicHeight && widthChanged && newSize.width > 0 {
            prepareIntrinsicWidth(newSize.width)
        }
        super.setFrameSize(newSize)

    }

    typealias AppendLayoutManager = ConversationAppendLayoutManager
    private weak var scrollingTable: TableView?
    private var revealLink: CADisplayLink?
    private var messageSource: NSAttributedString?

    func replaceMessageText(_ text: NSAttributedString, animateAppend: Bool) {
        guard let storage = textStorage else { return }
        let previousLength = storage.length
        let appended = animateAppend && previousLength > 0 && text.length > previousLength
            && (text.string as NSString).compare(string, options: .literal,
                range: NSRange(location: 0, length: previousLength)) == .orderedSame
        if !appended && (!animateAppend || previousLength != text.length || text.string != string) {
            finishAppend()
        }
        // TextKit substitutes fonts for CJK and emoji in its own storage.
        // Compare the two source revisions before those substitutions.
        if appended, let source = messageSource, source.length == previousLength,
           preservesAttributes(of: source, in: text) {
            let suffix = NSRange(location: previousLength, length: text.length - previousLength)
            storage.append(text.attributedSubstring(from: suffix))
        } else {
            let selection = appended && selectedRange().length > 0 ? selectedRanges : nil
            storage.setAttributedString(text)
            if let selection { selectedRanges = selection }
        }
        messageSource = text is NSMutableAttributedString ? NSAttributedString(attributedString: text) : text
        if appended { presentAppend(from: previousLength) }
    }

    // Completing Markdown can restyle characters already on screen. Check runs
    // without copying the prefix or invalidating its TextKit layout.
    private func preservesAttributes(of previous: NSAttributedString, in next: NSAttributedString) -> Bool {
        var index = 0
        while index < previous.length {
            var oldRange = NSRange()
            var newRange = NSRange()
            let old = previous.attributes(at: index, effectiveRange: &oldRange)
            let new = next.attributes(at: index, effectiveRange: &newRange)
            guard (old as NSDictionary).isEqual(to: new) else { return false }
            index = min(NSMaxRange(oldRange), NSMaxRange(newRange))
        }
        return true
    }

    private var canAnimateAppend: Bool {
        guard let window else { return false }
        return window.occlusionState.contains(.visible) && !ConsoleNativeSplitView.isResizing(self)
            && scrollingTable?.liveScrolling != true && !isHiddenOrHasHiddenAncestor
            && !visibleRect.isEmpty && selectedRange().length == 0
            && !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
    }

    private func presentAppend(from start: Int) {
        scrollingTable = enclosingScrollView as? TableView
        guard let storage = textStorage, start < storage.length,
              let manager = layoutManager as? AppendLayoutManager,
              canAnimateAppend else {
            finishAppend()
            return
        }
        manager.schedule(storage.string as NSString, from: start, now: CACurrentMediaTime())
        guard manager.first < manager.fades.count else { return }
        if revealLink == nil {
            revealLink = displayLink(target: self, selector: #selector(advanceAppend(_:)))
            revealLink?.add(to: .main, forMode: .common)
        }
    }

    @objc private func advanceAppend(_ link: CADisplayLink) {
        guard let manager = layoutManager as? AppendLayoutManager,
              canAnimateAppend else {
            finishAppend()
            return
        }
        manager.advance(to: link.targetTimestamp)
        if manager.first == manager.fades.count { finishAppend() }
    }

    func finishAppend() {
        guard let link = revealLink else { return }
        link.invalidate()
        revealLink = nil
        if let manager = layoutManager as? AppendLayoutManager {
            let pending = manager.first < manager.fades.count
            manager.reset()
            if pending { needsDisplay = true }
        }
    }

    override func viewWillMove(toWindow newWindow: NSWindow?) {
        if window !== newWindow { finishAppend() }
        super.viewWillMove(toWindow: newWindow)
    }

    var linkBaseDirectory: String?
    var linkSessionID: String?
    var linkItemID: String?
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
        (superview as? ProseResizeHost)?.yieldToInput()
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
        if let linkSessionID, ClientWorkspaceScope.isScoped(linkSessionID) {
            return MessageLinkOpener.handle(url, baseDirectory: nil, sourceSessionID: linkSessionID, sourceItemID: linkItemID)
        }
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
