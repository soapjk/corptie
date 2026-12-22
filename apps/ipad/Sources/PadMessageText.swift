import SwiftUI
import UIKit
import CorptieConversation
import CorptieClientCore

extension EnvironmentValues {
    @Entry var conversationLiveInsertionTime: CFTimeInterval? = nil
    @Entry var padResizeLane: PadTimelineLane? = nil
    @Entry var padUsesTemporarySize: Bool = false
    @Entry var padTailReader: StandardTimelineReader? = nil
    @Entry var padMessageRendering: PadMessageRendering = .fallback
}

/// UIKit is only the selectable/measurable leaf. Markdown and card styling are shared.
struct PadMessageText: UIViewRepresentable {
    let text: String
    let fromUser: Bool
    var steps: [ConversationExecutionStep]? = nil
    var boundary: MessageTextBoundary = .both
    var openLink: ((URL) -> Void)? = nil
    var animatedMessageID: String?
    let prepared: ConversationMessageRenderer.Fragment?
    let preparedWidth: CGFloat?
    let completedProse: Bool
    @Binding var isTextSelectionEnabled: Bool

    init(text: String, fromUser: Bool, steps: [ConversationExecutionStep]? = nil,
         isTextSelectionEnabled: Binding<Bool> = .constant(false), openLink: ((URL) -> Void)? = nil,
         boundary: MessageTextBoundary = .both, animatedMessageID: String? = nil,
         completedProse: Bool = false, prepared: ConversationMessageRenderer.Fragment? = nil,
         preparedWidth: CGFloat? = nil) {
        self.prepared = prepared
        self.preparedWidth = preparedWidth
        self.completedProse = completedProse
        self.text = text
        self.fromUser = fromUser
        self.steps = steps
        self.openLink = openLink
        self.animatedMessageID = animatedMessageID
        self.boundary = boundary
        _isTextSelectionEnabled = isTextSelectionEnabled
    }

    @MainActor final class Coordinator: NSObject, UITextViewDelegate {
        var languageCode: String?
        var skin: ConversationSkin?
        var animatedMessageID: String?
        var insertionTime: CFTimeInterval?
        var text: String?
        var fromUser: Bool?
        var preparedText: ConversationMessageRenderer.Text?
        var steps: [ConversationExecutionStep]?
        var boundary: MessageTextBoundary?
        var layoutEntry: PadMessageLayout.Entry?
        var initialEntry: PadMessageLayout.Entry?
        var isTextSelectionEnabled: Binding<Bool>?
        var openLink: ((URL) -> Void)?
        private(set) weak var lane: PadTimelineLane?
        private(set) weak var native: UITextView?
        private(set) weak var host: PadProseResizeHost?
        weak var tailReader: StandardTimelineReader?
        private(set) var revision: UInt64 = 0
        private var source: ConversationTextMeasurement.Source?
        private var rejected = false
        private var measured: (key: PadMessageLayout.MeasurementKey, size: CGSize)?
        var surface: UIView? {
            if let host { return host }
            return native
        }

        func bind(_ lane: PadTimelineLane, view: UITextView, host: PadProseResizeHost?) {
            guard let entry = layoutEntry, entry.attributed.length >= ConversationTextMeasurement.PreviewPolicy.minimumLength,
                  let view = view as? MathCopyTextView, view.appendStorage != nil else { return }
            guard self.lane !== lane || lane.target !== self || native !== view else { return }
            unbind()
            self.lane = lane
            self.host = host
            native = view
            lane.target = self
        }

        func unbind() {
            guard native != nil || lane != nil || source != nil || measured != nil else { return }
            if lane?.target === self { lane?.target = nil }
            lane = nil
            native = nil
            host?.finish(discard: true)
            host = nil
            revision &+= 1
            source = nil
            rejected = false
            clearMeasuredSize()
        }

        func clearMeasuredSize() { measured = nil }

        var canPrepare: Bool {
            guard let lane, lane.target === self, layoutEntry != nil, !rejected,
                  let view = native as? MathCopyTextView, view.appendStorage != nil,
                  !view.isRevealing, !view.isFirstResponder, view.selectedRange.length == 0,
                  !view.isScrollEnabled, view.textContainerInset == .zero,
                  view.textContainer.lineFragmentPadding == 0, view.textContainer.maximumNumberOfLines == 0,
                  view.textContainer.lineBreakMode == .byWordWrapping, !UIAccessibility.isVoiceOverRunning,
                  isTextSelectionEnabled?.wrappedValue != true, let surface, !surface.isHidden,
                  surface.window != nil, !surface.bounds.isEmpty, host?.hasPendingBand != true else { return false }
            return abs(surface.bounds.width - PadMessageLayout.fullLaneTextWidth(lane.width)) <= 0.5
        }

        func prepareMeasurement(key: PadMessageLayout.MeasurementKey) -> ConversationTextMeasurement.Source? {
            guard let entry = layoutEntry, key.width.isFinite, key.width > 0 else { return nil }
            if let cached = entry.cachedSize(for: key) {
                measured = (key, cached)
                return nil
            }
            guard entry.naturalWidth >= key.width else { return nil }
            if source == nil {
                source = ConversationTextMeasurement.Source(entry.attributed)
                rejected = source == nil
            }
            return source
        }

        func acceptMeasuredSize(_ size: CGSize, key: PadMessageLayout.MeasurementKey) -> Bool {
            guard size.height.isFinite, size.height > 0, size.width == key.width,
                  let native, key == PadMessageLayout.MeasurementKey(width: size.width, view: native) else { return false }
            measured = (key, size)
            return true
        }

        func acceptedSize(for entry: PadMessageLayout.Entry, width: CGFloat) -> CGSize? {
            guard let measured, measured.key.width == width, entry === layoutEntry,
                  let lane, lane.target === self, let native,
                  measured.key == PadMessageLayout.MeasurementKey(width: width, view: native) else { return nil }
            return measured.size
        }

        func placement(visible: CGRect, followsLatest: Bool) -> (ConversationTextMeasurement.Placement, CGFloat?)? {
            guard let surface else { return nil }
            if followsLatest { return (.bottom(distanceFromEnd: max(0, surface.bounds.maxY - visible.maxY)), nil) }
            if visible.minY <= 0.5 { return (.top, nil) }
            if let band = host?.displayed {
                guard let character = band.character, let line = band.lineTop else { return nil }
                return (.line(utf16Index: character, offsetFromVisibleTop: line - visible.minY), line)
            }
            guard let native, let line = Self.captureLine(in: native, visible: visible) else { return nil }
            return (.line(utf16Index: line.character, offsetFromVisibleTop: line.y - visible.minY), line.y)
        }

        static func captureLine(in native: UITextView, visible: CGRect) -> (character: Int, y: CGFloat)? {
            guard let view = native as? MathCopyTextView, let storage = view.appendStorage,
                  let manager = storage.layoutManagers.first, storage.length > 0 else { return nil }
            let glyph = manager.glyphIndex(for: CGPoint(x: 0, y: visible.minY), in: view.textContainer)
            guard glyph < manager.numberOfGlyphs else { return nil }
            var range = NSRange()
            let y = manager.lineFragmentRect(forGlyphAt: glyph, effectiveRange: &range).minY
            guard range.length > 0 else { return nil }
            return (manager.characterIndexForGlyph(at: range.location), y)
        }

        static func lineTop(in native: UITextView, utf16Index: Int) -> CGFloat? {
            guard let view = native as? MathCopyTextView, let storage = view.appendStorage,
                  let manager = storage.layoutManagers.first, utf16Index >= 0, utf16Index < storage.length else { return nil }
            let glyph = manager.glyphIndexForCharacter(at: utf16Index)
            guard glyph < manager.numberOfGlyphs else { return nil }
            return manager.lineFragmentRect(forGlyphAt: glyph, effectiveRange: nil).minY
        }

        func textView(_ textView: UITextView, primaryActionFor textItem: UITextItem,
                      defaultAction: UIAction) -> UIAction? {
            guard case .link(let url) = textItem.content, let openLink else { return defaultAction }
            return UIAction { _ in openLink(url) }
        }

        func textViewDidEndEditing(_ textView: UITextView) {
            guard isTextSelectionEnabled?.wrappedValue == true else { return }
            isTextSelectionEnabled?.wrappedValue = false
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    private func entry(skin: ConversationSkin) -> PadMessageLayout.Entry {
        if let value = prepared?.text {
            return PadMessageLayout.Entry(attributed: value.value, naturalWidth: preparedWidth ?? 0)
        }
        return PadMessageLayout.entry(text: text, style: fromUser ? .user : .agent, boundary: boundary, skin: skin)
    }

    func makeUIView(context: Context) -> UIView {
        let view: MathCopyTextView
        if animatedMessageID != nil {
            let storage = NSTextStorage()
            let manager = ConversationAppendLayoutManager()
            let container = NSTextContainer(size: .zero)
            container.widthTracksTextView = true
            storage.addLayoutManager(manager)
            manager.addTextContainer(container)
            view = MathCopyTextView(frame: .zero, textContainer: container)
            view.appendStorage = storage
        } else {
            view = MathCopyTextView()
        }
        view.isEditable = false
        view.isSelectable = true
        view.isScrollEnabled = false
        view.backgroundColor = .clear
        view.textContainerInset = .zero
        view.textContainer.lineFragmentPadding = 0
        view.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        view.delegate = context.coordinator
        if completedProse, !fromUser, steps == nil, view.appendStorage != nil,
           let lane = context.environment.padResizeLane, lane.allowsPreview {
            let entry = self.entry(skin: context.environment.conversationSkin)
            context.coordinator.initialEntry = entry
            if entry.attributed.length >= ConversationTextMeasurement.PreviewPolicy.minimumLength {
                return PadProseResizeHost(textView: view)
            }
        }
        return view
    }

    static func dismantleUIView(_ uiView: UIView, coordinator: Coordinator) {
        if coordinator.tailReader?.tailText === uiView { coordinator.tailReader?.tailText = nil }
        coordinator.unbind()
    }

    func updateUIView(_ uiView: UIView, context: Context) {
        let host = uiView as? PadProseResizeHost
        guard let view = host?.textView ?? (uiView as? UITextView) else { return }
        let reader = !fromUser && animatedMessageID != nil && boundary == .both && !isTextSelectionEnabled
            ? context.environment.padTailReader : nil
        if reader !== context.coordinator.tailReader {
            if context.coordinator.tailReader?.tailText === view { context.coordinator.tailReader?.tailText = nil }
            context.coordinator.tailReader = reader
            reader?.tailText = view
        }
        let lane = completedProse && !isTextSelectionEnabled && !fromUser && steps == nil
            ? context.environment.padResizeLane : nil
        if lane == nil, context.coordinator.lane != nil {
            host?.yieldToInput()
            context.coordinator.unbind()
        }
        defer {
            if let lane { context.coordinator.bind(lane, view: view, host: host) }
        }
        context.coordinator.openLink = openLink
        context.coordinator.isTextSelectionEnabled = $isTextSelectionEnabled
        configureTextSelection(view, enabled: isTextSelectionEnabled)
        // Width changes and unrelated workspace updates must not reparse Markdown.
        let skin = context.environment.conversationSkin
        let sameMessage = animatedMessageID != nil && context.coordinator.animatedMessageID == animatedMessageID
        let insertion = animatedMessageID == nil ? nil : context.environment.conversationLiveInsertionTime
        let newInsertion = insertion != nil && insertion != context.coordinator.insertionTime
        // The renderer can publish new font runs for the same text on a size change.
        guard newInsertion || context.coordinator.preparedText !== prepared?.text
            || context.coordinator.animatedMessageID != animatedMessageID || context.coordinator.skin != skin
            || context.coordinator.text != text || context.coordinator.fromUser != fromUser
            || (steps != nil && context.coordinator.languageCode != context.environment.locale.identifier)
            || context.coordinator.steps != steps || context.coordinator.boundary != boundary else { return }
        context.coordinator.unbind()
        context.coordinator.languageCode = context.environment.locale.identifier
        context.coordinator.insertionTime = insertion
        context.coordinator.animatedMessageID = animatedMessageID
        context.coordinator.skin = skin
        context.coordinator.text = text
        context.coordinator.fromUser = fromUser
        context.coordinator.preparedText = prepared?.text
        context.coordinator.steps = steps
        context.coordinator.boundary = boundary
        if let steps {
            context.coordinator.layoutEntry = nil
            view.attributedText = ExecutionTimelineAttributedText.make(steps: steps, localize: { key in
                guard context.environment.locale.identifier.lowercased().hasPrefix("zh") else { return key }
                return ["Subagent started": "子 agent 已启动", "Subagent follow-up sent": "已发送后续指令", "Subagent completed": "子 agent 已完成", "Subagent status unknown": "子 agent 状态待确认"][key] ?? key
            })
        } else {
            let entry: PadMessageLayout.Entry
            if let preparedText = prepared?.text, let installed = context.coordinator.layoutEntry,
               installed.attributed === preparedText.value {
                entry = installed
            } else {
                entry = context.coordinator.initialEntry ?? self.entry(skin: skin)
            }
            context.coordinator.initialEntry = nil
            if let streaming = view as? MathCopyTextView, streaming.appendStorage != nil {
                let trackingLine = reader?.textAnchor?.view == ObjectIdentifier(view)
                let keepsPrefix = streaming.replaceText(entry.attributed, canAnimate: sameMessage,
                                                        checkingPrefix: trackingLine)
                if trackingLine {
                    if !sameMessage || !keepsPrefix { reader?.textAnchor = nil }
                    reader?.bodyDidChange()
                }
                if newInsertion, let insertion { streaming.revealInsertion(at: insertion) }
            } else {
                view.attributedText = entry.attributed
            }
            context.coordinator.layoutEntry = entry
        }
        view.invalidateIntrinsicContentSize()
        host?.invalidateIntrinsicContentSize()
    }

    private func configureTextSelection(_ view: UITextView, enabled: Bool) {
        // Keep UITextView selectable so links continue to work, but suppress its
        // long-press recognizers until the user explicitly chooses “选择文本”.
        // The ancestor MessageTextCard context menu then owns the default long press.
        for case let recognizer as UILongPressGestureRecognizer in view.gestureRecognizers ?? [] {
            if recognizer.isEnabled != enabled { recognizer.isEnabled = enabled }
        }
        if !enabled, view.selectedRange.length > 0 {
            view.selectedRange = NSRange(location: 0, length: 0)
        }
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: UIView, context: Context) -> CGSize? {
        let host = uiView as? PadProseResizeHost
        guard let textView = host?.textView ?? (uiView as? UITextView) else { return nil }
        let maxAllowedWidth = MessageBubbleWidthPolicy.maximumWidth - MessageBubbleWidthPolicy.horizontalPadding
        let nativeProse = !fromUser && prepared?.text != nil
        // SwiftUI may ask about the next revision before updateUIView installs it.
        // Never cache the previous view's size under a new fragment.
        if nativeProse {
            guard let width = proposal.width, width.isFinite, width > 0,
                  let current = prepared?.text,
                  context.coordinator.layoutEntry?.attributed === current.value else { return nil }
        }
        let targetWidth: CGFloat
        if let width = proposal.width, width.isFinite, width > 0 {
            targetWidth = min(width, maxAllowedWidth)
        } else {
            targetWidth = maxAllowedWidth
        }
        if let entry = context.coordinator.layoutEntry {
            if fromUser, let prepared, let value = prepared.text, entry.attributed === value.value,
               preparedWidth == targetWidth, prepared.height.isFinite, prepared.height > 0 {
                return CGSize(width: targetWidth, height: prepared.height)
            }
            if completedProse, context.environment.padUsesTemporarySize, !isTextSelectionEnabled,
               let accepted = context.coordinator.acceptedSize(for: entry, width: targetWidth),
               context.coordinator.animatedMessageID == animatedMessageID, context.coordinator.boundary == boundary,
               context.coordinator.skin == context.environment.conversationSkin, context.coordinator.text == text {
                return accepted
            }
            let fitted = entry.size(width: targetWidth, view: textView)
            return nativeProse ? CGSize(width: targetWidth, height: fitted.height) : fitted
        }
        let size = textView.sizeThatFits(CGSize(width: targetWidth, height: .greatestFiniteMagnitude))
        return CGSize(width: min(targetWidth, ceil(size.width)), height: ceil(size.height))
    }
}

/// Retain the original selectable view and its append manager. Views backed
/// by UIKit's default text engine are never wrapped or asked for glyphs.
@MainActor
final class PadProseResizeHost: UIView {
    typealias Measurement = ConversationTextMeasurement
    let textView: UITextView
    private(set) var revision: UInt64 = 0
    private(set) var displayed: Measurement.VisibleBand?
    private var pending: Measurement.VisibleBand?
    private var artwork: CALayer?
    var hasPendingBand: Bool { pending != nil }
    var onInput: (() -> Void)?
    var onInstall: (() -> Void)?
    var isPresenting: Bool { pending != nil || displayed != nil }

    init(textView: UITextView) {
        self.textView = textView
        super.init(frame: .zero)
        clipsToBounds = true
        addSubview(textView)
        textView.autoresizingMask = []
        registerForTraitChanges([UITraitUserInterfaceStyle.self, UITraitAccessibilityContrast.self,
            UITraitDisplayScale.self, UITraitPreferredContentSizeCategory.self, UITraitLayoutDirection.self]) {
            (host: PadProseResizeHost, _: UITraitCollection) in
            host.yieldToInput()
        }
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    func hasUncoveredContent(in visible: CGRect) -> Bool {
        if pending != nil { return false }
        return displayed?.covers(visible) == false
    }

    func stage(_ band: Measurement.VisibleBand) {
        pending = band
        setNeedsLayout()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        if let band = pending, abs(bounds.width - band.size.width) <= 0.5 / band.scale {
            guard abs(bounds.height - band.size.height) <= 0.5 / band.scale else {
                yieldToInput()
                return
            }
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            let tile = artwork ?? CALayer()
            if artwork == nil {
                layer.addSublayer(tile)
                artwork = tile
            }
            tile.contentsScale = band.scale
            tile.frame = band.rect
            tile.contents = band.image
            textView.alpha = 0
            displayed = band
            pending = nil
            CATransaction.commit()
            onInstall?()
        }
        if !isPresenting, textView.frame != bounds { textView.frame = bounds }
    }

    func finish(discard: Bool = false) {
        revision &+= 1
        onInput = nil
        onInstall = nil
        guard isPresenting else { return }
        pending = nil
        displayed = nil
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        if !discard, textView.frame != bounds { textView.frame = bounds }
        textView.alpha = 1
        artwork?.contents = nil
        artwork?.removeFromSuperlayer()
        artwork = nil
        CATransaction.commit()
        if discard { setNeedsLayout() }
    }

    func yieldToInput() {
        if let onInput { onInput() }
        else if isPresenting { finish() }
    }

    override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
        if onInput != nil, event?.type == .touches, bounds.contains(point) { yieldToInput() }
        return super.hitTest(point, with: event)
    }

    override func willMove(toWindow newWindow: UIWindow?) {
        if newWindow !== window { finish(discard: true) }
        super.willMove(toWindow: newWindow)
    }
}

private final class MathCopyTextView: UITextView {
    var isRevealing: Bool { link != nil || pendingInsertion != nil }

    override func becomeFirstResponder() -> Bool {
        (superview as? PadProseResizeHost)?.yieldToInput()
        return super.becomeFirstResponder()
    }

    var appendStorage: NSTextStorage?
    private var pendingInsertion: CFTimeInterval?
    private var link: CADisplayLink?

    func revealInsertion(at time: CFTimeInterval) {
        guard CACurrentMediaTime() - time < ConversationAppendLayoutManager.fadeDuration,
              !UIAccessibility.isReduceMotionEnabled, let storage = appendStorage, storage.length > 0,
              let manager = storage.layoutManagers.first as? ConversationAppendLayoutManager else { return }
        guard window != nil else { pendingInsertion = time; return }
        guard !timelineMoving else { stopReveal(); return }
        manager.reset()
        manager.schedule(storage.string as NSString, from: 0, now: time)
        startReveal()
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        if window != nil, let time = pendingInsertion {
            pendingInsertion = nil
            revealInsertion(at: time)
        }
    }
    private weak var timeline: UIScrollView?

    func replaceText(_ next: NSAttributedString, canAnimate: Bool, checkingPrefix: Bool) -> Bool {
        guard let storage = appendStorage, let manager = storage.layoutManagers.first as? ConversationAppendLayoutManager else { return false }
        let length = storage.length
        let animate = canAnimate && window != nil && !timelineMoving && !UIAccessibility.isReduceMotionEnabled
            && selectedRange.length == 0 && next.length > length
        let preservesPrefix = (animate || checkingPrefix) && length > 0 && next.length >= length
            && (next.string as NSString).compare(storage.string, options: .literal,
                range: NSRange(location: 0, length: length)) == .orderedSame
        let appended = animate && preservesPrefix
        if !appended { stopReveal() }
        storage.setAttributedString(next)
        guard appended else { return preservesPrefix }
        manager.schedule(next.string as NSString, from: length, now: CACurrentMediaTime())
        startReveal()
        return true
    }

    private var timelineMoving: Bool {
        if timeline == nil {
            var ancestor = superview
            while let view = ancestor {
                if let scroll = view as? UIScrollView, scroll.isScrollEnabled {
                    timeline = scroll
                    break
                }
                ancestor = view.superview
            }
        }
        guard let timeline else { return false }
        return timeline.isTracking || timeline.isDragging || timeline.isDecelerating
    }

    private func startReveal() {
        guard link == nil else { return }
        let clock = CADisplayLink(target: self, selector: #selector(advanceReveal(_:)))
        link = clock
        clock.add(to: .main, forMode: .common)
    }

    @objc private func advanceReveal(_ clock: CADisplayLink) {
        guard let manager = appendStorage?.layoutManagers.first as? ConversationAppendLayoutManager,
              window?.windowScene?.activationState == .foregroundActive, !isHidden,
              !UIAccessibility.isReduceMotionEnabled, selectedRange.length == 0 else { stopReveal(); return }
        if let timeline {
            guard convert(bounds, to: timeline).intersects(timeline.bounds) else { stopReveal(); return }
            if timelineMoving { stopReveal(); return }
        }
        manager.advance(to: clock.targetTimestamp)
        if manager.first == manager.fades.count { stopReveal() }
    }

    private func stopReveal() {
        guard let link else { return }
        link.invalidate()
        self.link = nil
        if let manager = appendStorage?.layoutManagers.first as? ConversationAppendLayoutManager {
            let range = manager.first < manager.fades.count
                ? NSUnionRange(manager.fades[manager.first].characters, manager.fades[manager.fades.count - 1].characters) : nil
            manager.reset()
            if let range { manager.invalidateDisplay(forCharacterRange: range) }
        }
    }

    override func willMove(toWindow newWindow: UIWindow?) {
        if newWindow !== window { stopReveal() }
        if newWindow == nil { pendingInsertion = nil; timeline = nil }
        super.willMove(toWindow: newWindow)
    }

    override func copy(_ sender: Any?) {
        guard selectedRange.length > 0, let value = attributedText,
              let source = MessageMarkdown.mathCopyText(from: value.attributedSubstring(from: selectedRange)) else {
            super.copy(sender); return
        }
        UIPasteboard.general.string = source
    }
}
