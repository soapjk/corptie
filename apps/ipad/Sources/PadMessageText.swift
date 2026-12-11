import SwiftUI
import UIKit
import CorptieConversation
import CorptieClientCore

extension EnvironmentValues {
    @Entry var conversationLiveInsertionTime: CFTimeInterval? = nil
}

/// UIKit is only the selectable/measurable leaf. Markdown and card styling are shared.
struct PadMessageText: UIViewRepresentable {
    let text: String
    let fromUser: Bool
    var steps: [ConversationExecutionStep]? = nil
    var boundary: MessageTextBoundary = .both
    var openLink: ((URL) -> Void)? = nil
    var animatedMessageID: String?
    @Binding var isTextSelectionEnabled: Bool

    init(text: String, fromUser: Bool, steps: [ConversationExecutionStep]? = nil,
         isTextSelectionEnabled: Binding<Bool> = .constant(false), openLink: ((URL) -> Void)? = nil,
         boundary: MessageTextBoundary = .both, animatedMessageID: String? = nil) {
        self.text = text
        self.fromUser = fromUser
        self.steps = steps
        self.openLink = openLink
        self.animatedMessageID = animatedMessageID
        self.boundary = boundary
        _isTextSelectionEnabled = isTextSelectionEnabled
    }

    final class Coordinator: NSObject, UITextViewDelegate {
        var languageCode: String?
        var skin: ConversationSkin?
        var animatedMessageID: String?
        var insertionTime: CFTimeInterval?
        var text: String?
        var fromUser: Bool?
        var steps: [ConversationExecutionStep]?
        var boundary: MessageTextBoundary?
        var layoutEntry: PadMessageLayout.Entry?
        var isTextSelectionEnabled: Binding<Bool>?
        var openLink: ((URL) -> Void)?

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

    func makeUIView(context: Context) -> UITextView {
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
        return view
    }

    func updateUIView(_ view: UITextView, context: Context) {
        context.coordinator.openLink = openLink
        context.coordinator.isTextSelectionEnabled = $isTextSelectionEnabled
        configureTextSelection(view, enabled: isTextSelectionEnabled)
        // Width changes and unrelated workspace updates must not reparse Markdown.
        let skin = context.environment.conversationSkin
        let sameMessage = animatedMessageID != nil && context.coordinator.animatedMessageID == animatedMessageID
        let insertion = animatedMessageID == nil ? nil : context.environment.conversationLiveInsertionTime
        let newInsertion = insertion != nil && insertion != context.coordinator.insertionTime
        guard newInsertion || context.coordinator.animatedMessageID != animatedMessageID || context.coordinator.skin != skin || context.coordinator.text != text || context.coordinator.fromUser != fromUser
            || (steps != nil && context.coordinator.languageCode != context.environment.locale.identifier)
            || context.coordinator.steps != steps || context.coordinator.boundary != boundary else { return }
        context.coordinator.languageCode = context.environment.locale.identifier
        context.coordinator.insertionTime = insertion
        context.coordinator.animatedMessageID = animatedMessageID
        context.coordinator.skin = skin
        context.coordinator.text = text
        context.coordinator.fromUser = fromUser
        context.coordinator.steps = steps
        context.coordinator.boundary = boundary
        if let steps {
            context.coordinator.layoutEntry = nil
            view.attributedText = ExecutionTimelineAttributedText.make(steps: steps, localize: { key in
                guard context.environment.locale.identifier.lowercased().hasPrefix("zh") else { return key }
                return ["Subagent started": "子 agent 已启动", "Subagent follow-up sent": "已发送后续指令", "Subagent completed": "子 agent 已完成", "Subagent status unknown": "子 agent 状态待确认"][key] ?? key
            })
        } else {
            let entry = PadMessageLayout.entry(text: text, style: fromUser ? .user : .agent, boundary: boundary, skin: skin)
            context.coordinator.layoutEntry = entry
            if let streaming = view as? MathCopyTextView, streaming.appendStorage != nil {
                streaming.replaceText(entry.attributed, canAnimate: sameMessage)
                if newInsertion, let insertion { streaming.revealInsertion(at: insertion) }
            } else {
                view.attributedText = entry.attributed
            }
        }
        view.invalidateIntrinsicContentSize()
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

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: UITextView, context: Context) -> CGSize? {
        let maxAllowedWidth = MessageBubbleWidthPolicy.maximumWidth - MessageBubbleWidthPolicy.horizontalPadding
        let targetWidth: CGFloat
        if let width = proposal.width, width.isFinite, width > 0 {
            targetWidth = min(width, maxAllowedWidth)
        } else {
            targetWidth = maxAllowedWidth
        }
        if let entry = context.coordinator.layoutEntry {
            return entry.size(width: targetWidth, view: uiView)
        }
        let size = uiView.sizeThatFits(CGSize(width: targetWidth, height: .greatestFiniteMagnitude))
        return CGSize(width: min(targetWidth, ceil(size.width)), height: ceil(size.height))
    }
}

private final class MathCopyTextView: UITextView {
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

    func replaceText(_ next: NSAttributedString, canAnimate: Bool) {
        guard let storage = appendStorage, let manager = storage.layoutManagers.first as? ConversationAppendLayoutManager else { return }
        let length = storage.length
        let appended = canAnimate && window != nil && !timelineMoving && !UIAccessibility.isReduceMotionEnabled
            && selectedRange.length == 0 && length > 0 && next.length > length
            && (next.string as NSString).compare(storage.string, options: .literal,
                range: NSRange(location: 0, length: length)) == .orderedSame
        if !appended { stopReveal() }
        storage.setAttributedString(next)
        guard appended else { return }
        manager.schedule(next.string as NSString, from: length, now: CACurrentMediaTime())
        startReveal()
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
