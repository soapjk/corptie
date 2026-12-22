import AppKit
import CorptieClientCore
import CorptieConversation
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

private struct ComposerHeightLayoutKey: Equatable {
    let revision: UInt64
    let text: String
    let width: CGFloat
    let inset: NSSize
    let font: NSFont?
    let scale: CGFloat
}
private struct ComposerMentionLayoutKey: Equatable {
    let height: ComposerHeightLayoutKey
    let selection: NSRange
    let viewport: NSRect
    let marked: Bool
}

struct ComposerInputTextView: NSViewRepresentable {
    let controller: ComposerEditorController
    let placeholder: String
    let font: NSFont
    var textInsetHeight: CGFloat = 6
    var onFocusChange: (Bool) -> Void = { _ in }
    var onSendableTextChange: (Bool) -> Void = { _ in }
    var onContentHeightChange: (CGFloat) -> Void = { _ in }
    var onPasteImages: (NSPasteboard) -> Bool = { _ in false }
    var onDropAttachments: ((ComposerAttachmentInput) -> Void)? = nil
    var onMentionQueryChange: (ComposerMentionQuery?) -> Void = { _ in }
    var onMentionAnchorChange: (UnitPoint) -> Void = { _ in }
    var onMentionCommand: (ComposerMentionCommand) -> Bool = { _ in false }
    let onSubmit: (ComposerDraftBuffer.Submission) -> Void

    func makeNSView(context: Context) -> NSScrollView {
        let trace = SessionSwitchTrace.shared.start(.composerCreate, sessionID: controller.draft.sessionId)
        defer { SessionSwitchTrace.shared.finish(trace) }
        let scrollView = NSScrollView()
        scrollView.drawsBackground = false
        scrollView.hasVerticalScroller = true
        scrollView.hasHorizontalScroller = false
        scrollView.autohidesScrollers = true
        scrollView.scrollerStyle = .overlay
        scrollView.borderType = .noBorder
        scrollView.automaticallyAdjustsContentInsets = false
        scrollView.contentInsets = NSEdgeInsets(top: 0, left: 0, bottom: 0, right: 0)
        scrollView.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        scrollView.setContentHuggingPriority(.defaultLow, for: .horizontal)

        let textView = ComposerSubmitTextView()
        context.coordinator.beginProgrammaticUpdate(textView)
        textView.delegate = context.coordinator
        textView.placeholder = placeholder
        textView.font = font
        textView.drawsBackground = false
        textView.isRichText = false
        textView.isEditable = controller.isPresentationEnabled
        textView.isSelectable = true
        textView.isVerticallyResizable = true
        textView.isHorizontallyResizable = false
        textView.minSize = NSSize(width: 0, height: 0)
        textView.maxSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
        textView.textContainerInset = NSSize(width: 0, height: textInsetHeight)
        textView.textContainer?.lineFragmentPadding = 0
        textView.textContainer?.widthTracksTextView = true
        textView.autoresizingMask = [.width]
        textView.string = controller.draft.text
        textView.onFocusChange = onFocusChange
        textView.onSubmit = context.coordinator.submit
        textView.onPasteImages = onPasteImages
        textView.onDropAttachments = onDropAttachments
        textView.onMentionCommand = onMentionCommand

        scrollView.documentView = textView
        controller.attach(textView)
        context.coordinator.attach(textView)
        context.coordinator.endProgrammaticUpdate()
        return scrollView
    }

    func sizeThatFits(_ proposal: ProposedViewSize, nsView: NSScrollView, context: Context) -> CGSize? {
        // The containing row owns the width. Never let AppKit's document or
        // previous fitting width widen this bridge during a live window resize.
        guard let width = proposal.width, width.isFinite else { return nil }
        let height = proposal.height ?? ComposerShellMetrics.minimumInputHeight
        return CGSize(width: max(0, width),
                      height: height.isFinite ? max(0, height) : ComposerShellMetrics.minimumInputHeight)
    }

    func updateNSView(_ scrollView: NSScrollView, context: Context) {
        let trace = SessionSwitchTrace.shared.start(.composerUpdate, sessionID: controller.draft.sessionId)
        defer { SessionSwitchTrace.shared.finish(trace) }
        guard let textView = scrollView.documentView as? ComposerSubmitTextView else {
            return
        }
        context.coordinator.beginProgrammaticUpdate(textView)
        context.coordinator.update(
            controller: controller,
            onFocusChange: onFocusChange,
            onSendableTextChange: onSendableTextChange,
            onContentHeightChange: onContentHeightChange,
            onMentionQueryChange: onMentionQueryChange,
            onMentionAnchorChange: onMentionAnchorChange,
            onMentionCommand: onMentionCommand,
            onSubmit: onSubmit
        )
        if textView.placeholder != placeholder { textView.placeholder = placeholder }
        if textView.font != font { textView.font = font }
        let inset = NSSize(width: 0, height: textInsetHeight)
        if textView.textContainerInset != inset { textView.textContainerInset = inset }
        textView.onFocusChange = onFocusChange
        textView.onSubmit = context.coordinator.submit
        textView.onPasteImages = onPasteImages
        textView.onDropAttachments = onDropAttachments
        textView.onMentionCommand = onMentionCommand
        controller.attach(textView)
        context.coordinator.endProgrammaticUpdate()
    }

    static func dismantleNSView(_ scrollView: NSScrollView, coordinator: Coordinator) {
        coordinator.detach()
        (scrollView.documentView as? NSTextView)?.delegate = nil
    }

    func makeCoordinator() -> Coordinator {
        Coordinator(
            controller: controller,
            onFocusChange: onFocusChange,
            onSendableTextChange: onSendableTextChange,
            onContentHeightChange: onContentHeightChange,
            onMentionQueryChange: onMentionQueryChange,
            onMentionAnchorChange: onMentionAnchorChange,
            onMentionCommand: onMentionCommand,
            onSubmit: onSubmit
        )
    }

    @MainActor
    final class Coordinator: NSObject, NSTextViewDelegate {
        private var controller: ComposerEditorController
        private var onFocusChange: (Bool) -> Void
        private var onSendableTextChange: (Bool) -> Void
        private var onContentHeightChange: (CGFloat) -> Void
        private var onMentionQueryChange: (ComposerMentionQuery?) -> Void
        private var onMentionAnchorChange: (UnitPoint) -> Void
        private var onMentionCommand: (ComposerMentionCommand) -> Bool
        private var onSubmit: (ComposerDraftBuffer.Submission) -> Void
        private var lastSendableState: Bool
        private weak var mountedTextView: ComposerSubmitTextView?
        private var isProgrammaticUpdate = false
        private var presentationGeneration: UInt = 0
        private var pendingPresentation: DispatchWorkItem?
        private var hasReportedMention = false
        private var lastMentionQuery: ComposerMentionQuery?
        private var lastMentionDraftRevision: UInt64?
        private var lastMentionAnchor: UnitPoint?
        private var lastContentHeight: CGFloat?
        private var lastHeightKey: ComposerHeightLayoutKey?
        private var lastMentionKey: ComposerMentionLayoutKey?
        private(set) var contentHeightMeasurementCount = 0

        func beginProgrammaticUpdate(_ textView: ComposerSubmitTextView) {
            isProgrammaticUpdate = true
            mountedTextView = textView
            presentationGeneration &+= 1
            pendingPresentation?.cancel()
            pendingPresentation = nil
        }

        func endProgrammaticUpdate() {
            isProgrammaticUpdate = false
            guard controller.isPresentationEnabled else { return }
            let generation = presentationGeneration
            let controllerGeneration = controller.presentationGeneration
            let report = DispatchWorkItem { [weak self] in
                guard let self, self.presentationGeneration == generation,
                      self.controller.isPresentationEnabled,
                      self.controller.presentationGeneration == controllerGeneration,
                      let textView = self.mountedTextView else { return }
                self.pendingPresentation = nil
                self.reportMentionPresentation(of: textView)
                self.reportContentHeight(of: textView)
                self.reportSendableState()
            }
            pendingPresentation = report
            DispatchQueue.main.async(execute: report)
        }

        func detach() {
            presentationGeneration &+= 1
            pendingPresentation?.cancel()
            pendingPresentation = nil
            mountedTextView = nil
        }

        init(
            controller: ComposerEditorController,
            onFocusChange: @escaping (Bool) -> Void,
            onSendableTextChange: @escaping (Bool) -> Void,
            onContentHeightChange: @escaping (CGFloat) -> Void,
            onMentionQueryChange: @escaping (ComposerMentionQuery?) -> Void,
            onMentionAnchorChange: @escaping (UnitPoint) -> Void,
            onMentionCommand: @escaping (ComposerMentionCommand) -> Bool,
            onSubmit: @escaping (ComposerDraftBuffer.Submission) -> Void
        ) {
            self.controller = controller
            self.onFocusChange = onFocusChange
            self.onSendableTextChange = onSendableTextChange
            self.onContentHeightChange = onContentHeightChange
            self.onMentionQueryChange = onMentionQueryChange
            self.onMentionAnchorChange = onMentionAnchorChange
            self.onMentionCommand = onMentionCommand
            self.onSubmit = onSubmit
            lastSendableState = controller.draft.hasSendableText
        }

        func attach(_ textView: ComposerSubmitTextView) {
            textView.onFocusChange = onFocusChange
            textView.onSubmit = submit
            textView.onMentionCommand = onMentionCommand
            installResumeCallback()
        }

        private func installResumeCallback() {
            let owner = controller
            owner.onPresentationResume = { [weak self, weak owner] in
                guard let self, let owner, self.controller === owner else { return }
                self.endProgrammaticUpdate()
            }
        }

        func update(
            controller: ComposerEditorController,
            onFocusChange: @escaping (Bool) -> Void,
            onSendableTextChange: @escaping (Bool) -> Void,
            onContentHeightChange: @escaping (CGFloat) -> Void,
            onMentionQueryChange: @escaping (ComposerMentionQuery?) -> Void,
            onMentionAnchorChange: @escaping (UnitPoint) -> Void,
            onMentionCommand: @escaping (ComposerMentionCommand) -> Bool,
            onSubmit: @escaping (ComposerDraftBuffer.Submission) -> Void
        ) {
            if self.controller !== controller {
                hasReportedMention = false
                lastMentionQuery = nil
                lastMentionAnchor = nil
                lastContentHeight = nil
                lastHeightKey = nil; lastMentionKey = nil
            }
            self.controller = controller
            self.onFocusChange = onFocusChange
            self.onSendableTextChange = onSendableTextChange
            self.onContentHeightChange = onContentHeightChange
            self.onMentionQueryChange = onMentionQueryChange
            self.onMentionAnchorChange = onMentionAnchorChange
            self.onMentionCommand = onMentionCommand
            self.onSubmit = onSubmit
            installResumeCallback()
        }

        func textDidChange(_ notification: Notification) {
            guard !isProgrammaticUpdate,
                  let textView = notification.object as? NSTextView,
                  textView === mountedTextView else {
                return
            }
            controller.recordEditorText(textView.string)
            guard controller.isPresentationEnabled else { return }
            reportMentionPresentation(of: textView)
            reportContentHeight(of: textView)
            reportSendableState()
        }

        private func reportSendableState() {
            let nextSendableState = controller.draft.hasSendableText
            guard nextSendableState != lastSendableState else {
                return
            }
            lastSendableState = nextSendableState
            onSendableTextChange(nextSendableState)
        }

        func textViewDidChangeSelection(_ notification: Notification) {
            guard controller.isPresentationEnabled, !isProgrammaticUpdate,
                  let textView = notification.object as? NSTextView,
                  textView === mountedTextView else { return }
            reportMentionPresentation(of: textView)
        }

        private func reportMentionPresentation(of textView: NSTextView) {
            guard controller.isPresentationEnabled else { return }
            let key = ComposerMentionLayoutKey(height: heightLayoutKey(textView), selection: textView.selectedRange(),
                viewport: textView.enclosingScrollView?.contentView.bounds ?? textView.visibleRect,
                marked: textView.hasMarkedText())
            guard key != lastMentionKey else { return }
            lastMentionKey = key
            let query = textView.hasMarkedText() ? nil : ComposerMentionQuery.resolve(
                in: textView.string,
                selection: textView.selectedRange()
            )
            if !hasReportedMention || lastMentionQuery != query
                || (query != nil && lastMentionDraftRevision != controller.draft.revision) {
                hasReportedMention = true
                lastMentionQuery = query
                lastMentionDraftRevision = controller.draft.revision
                onMentionQueryChange(query)
            }
            guard let query,
                  let anchor = mentionAnchorPoint(for: query, in: textView) else {
                lastMentionAnchor = nil
                return
            }
            guard lastMentionAnchor != anchor else { return }
            lastMentionAnchor = anchor
            onMentionAnchorChange(anchor)
        }

        private func mentionAnchorPoint(
            for query: ComposerMentionQuery,
            in textView: NSTextView
        ) -> UnitPoint? {
            guard let layoutManager = textView.layoutManager,
                  let textContainer = textView.textContainer,
                  let scrollView = textView.enclosingScrollView,
                  query.replacementRange.location < textView.string.utf16.count else {
                return nil
            }
            let characterRange = NSRange(location: query.replacementRange.location, length: 1)
            let glyphRange = layoutManager.glyphRange(
                forCharacterRange: characterRange,
                actualCharacterRange: nil
            )
            layoutManager.ensureLayout(for: textContainer)
            var characterRect = layoutManager.boundingRect(
                forGlyphRange: glyphRange,
                in: textContainer
            )
            characterRect.origin.x += textView.textContainerOrigin.x
            characterRect.origin.y += textView.textContainerOrigin.y
            let viewportRect = textView.convert(characterRect, to: scrollView)
            return ComposerMentionAnchorPolicy.point(
                for: viewportRect,
                in: scrollView.bounds,
                viewportIsFlipped: scrollView.isFlipped
            )
        }

        func submit() {
            guard controller.isPresentationEnabled else { return }
            guard let submission = controller.submission(allowingImageOnly: true) else {
                return
            }
            onSubmit(submission)
        }

        func reportContentHeight(of textView: NSTextView) {
            guard controller.isPresentationEnabled else { return }
            let key = heightLayoutKey(textView)
            guard key != lastHeightKey else { return }
            // Clearing can precede TextKit's next layout. Never let the old
            // multiline usedRect expand an empty editor after submission.
            if textView.string.isEmpty {
                lastHeightKey = key
                publishContentHeight(ComposerInputLayout.minimumHeight)
                return
            }
            guard let layoutManager = textView.layoutManager,
                  let textContainer = textView.textContainer else {
                return
            }
            lastHeightKey = key
            contentHeightMeasurementCount += 1
            layoutManager.ensureLayout(for: textContainer)
            let usedHeight = layoutManager.usedRect(for: textContainer).height
            let contentHeight = usedHeight + (textView.textContainerInset.height * 2)
            publishContentHeight(ComposerInputLayout.resolvedHeight(text: textView.string, measuredHeight: contentHeight))
        }

        private func heightLayoutKey(_ textView: NSTextView) -> ComposerHeightLayoutKey {
            .init(revision: controller.draft.revision, text: textView.string, width: textView.bounds.width,
                  inset: textView.textContainerInset, font: textView.font,
                  scale: textView.window?.backingScaleFactor ?? 1)
        }

        private func publishContentHeight(_ height: CGFloat) {
            guard lastContentHeight != height else { return }
            lastContentHeight = height
            onContentHeightChange(height)
        }
    }

    final class ComposerSubmitTextView: ComposerPasteTextView {
        var onSubmit: (() -> Void)?
        var onMentionCommand: ((ComposerMentionCommand) -> Bool)?
        var onFocusChange: ((Bool) -> Void)?
        var placeholder = "" {
            didSet {
                needsDisplay = true
            }
        }

        override func keyDown(with event: NSEvent) {
            if event.keyCode == 125, onMentionCommand?(.move(1)) == true { return }
            if event.keyCode == 126, onMentionCommand?(.move(-1)) == true { return }
            if event.keyCode == 53, onMentionCommand?(.dismiss) == true { return }
            let isReturn = event.keyCode == 36 || event.keyCode == 76
            let wantsNewline = event.modifierFlags.contains(.shift)
            if isReturn, hasMarkedText() {
                super.keyDown(with: event)
                return
            }
            if isReturn, !wantsNewline, onMentionCommand?(.select) == true { return }
            if isReturn && !wantsNewline {
                onSubmit?()
                return
            }
            super.keyDown(with: event)
        }

        override func becomeFirstResponder() -> Bool {
            let result = super.becomeFirstResponder()
            if result {
                onFocusChange?(true)
            }
            return result
        }

        override func resignFirstResponder() -> Bool {
            let result = super.resignFirstResponder()
            if result {
                onFocusChange?(false)
            }
            return result
        }

        override func draw(_ dirtyRect: NSRect) {
            super.draw(dirtyRect)
            guard string.isEmpty, !placeholder.isEmpty else {
                return
            }
            let attributes: [NSAttributedString.Key: Any] = [
                .font: font ?? WorkbenchTypography.nativeFont(for: .composerInput),
                .foregroundColor: NSColor.secondaryLabelColor
            ]
            // Match the first input line, regardless of the editor's height.
            let origin = NSPoint(x: textContainerOrigin.x + (textContainer?.lineFragmentPadding ?? 0),
                                 y: textContainerOrigin.y)
            placeholder.draw(at: origin, withAttributes: attributes)
        }
    }
}

struct ChatInputTextView: NSViewRepresentable {
    @Binding var text: String
    let placeholder: String
    let font: NSFont
    var isEditable = true
    var autoFocus = false
    var textInsetHeight: CGFloat = 6
    var onFocusChange: (Bool) -> Void = { _ in }
    let onSubmit: () -> Void

    func makeNSView(context: Context) -> NSScrollView {
        let scrollView = NSScrollView()
        scrollView.drawsBackground = false
        scrollView.hasVerticalScroller = false
        scrollView.hasHorizontalScroller = false
        scrollView.borderType = .noBorder
        scrollView.automaticallyAdjustsContentInsets = false
        scrollView.contentInsets = NSEdgeInsets(top: 0, left: 0, bottom: 0, right: 0)

        let textView = SubmitTextView()
        textView.delegate = context.coordinator
        textView.onSubmit = onSubmit
        textView.onFocusChange = onFocusChange
        textView.placeholder = placeholder
        textView.font = font
        textView.drawsBackground = false
        textView.isRichText = false
        textView.isEditable = isEditable
        textView.isSelectable = true
        textView.isVerticallyResizable = true
        textView.isHorizontallyResizable = false
        textView.minSize = NSSize(width: 0, height: 0)
        textView.maxSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
        textView.textContainerInset = NSSize(width: 0, height: textInsetHeight)
        textView.textContainer?.lineFragmentPadding = 0
        textView.textContainer?.widthTracksTextView = true
        textView.autoresizingMask = [.width]
        textView.string = text

        scrollView.documentView = textView
        context.coordinator.textView = textView

        if autoFocus {
            DispatchQueue.main.async {
                textView.window?.makeFirstResponder(textView)
            }
        }

        return scrollView
    }

    func updateNSView(_ scrollView: NSScrollView, context: Context) {
        guard let textView = scrollView.documentView as? SubmitTextView else {
            return
        }
        textView.onSubmit = onSubmit
        textView.onFocusChange = onFocusChange
        textView.placeholder = placeholder
        textView.font = font
        textView.isEditable = isEditable
        textView.textContainerInset = NSSize(width: 0, height: textInsetHeight)
        if !textView.hasMarkedText(), textView.string != text {
            textView.string = text
        }
        if autoFocus, textView.window?.firstResponder !== textView {
            DispatchQueue.main.async {
                textView.window?.makeFirstResponder(textView)
            }
        }
    }

    func makeCoordinator() -> Coordinator {
        Coordinator(text: $text)
    }

    final class Coordinator: NSObject, NSTextViewDelegate {
        @Binding var text: String
        weak var textView: SubmitTextView?

        init(text: Binding<String>) {
            _text = text
        }

        func textDidChange(_ notification: Notification) {
            guard let textView = notification.object as? NSTextView else {
                return
            }
            text = textView.string
        }
    }

    final class SubmitTextView: NSTextView {
        var onSubmit: (() -> Void)?
        var onFocusChange: ((Bool) -> Void)?
        var placeholder = "" {
            didSet {
                needsDisplay = true
            }
        }

        override func keyDown(with event: NSEvent) {
            let isReturn = event.keyCode == 36 || event.keyCode == 76
            let wantsNewline = event.modifierFlags.contains(.shift)
            if isReturn, hasMarkedText() {
                super.keyDown(with: event)
                return
            }
            if isReturn && !wantsNewline {
                onSubmit?()
                return
            }
            super.keyDown(with: event)
        }

        override func becomeFirstResponder() -> Bool {
            let result = super.becomeFirstResponder()
            if result {
                onFocusChange?(true)
            }
            return result
        }

        override func resignFirstResponder() -> Bool {
            let result = super.resignFirstResponder()
            if result {
                onFocusChange?(false)
            }
            return result
        }

        override func draw(_ dirtyRect: NSRect) {
            super.draw(dirtyRect)
            guard string.isEmpty, !placeholder.isEmpty else {
                return
            }
            let attributes: [NSAttributedString.Key: Any] = [
                .font: font ?? WorkbenchTypography.nativeFont(for: .composerInput),
                .foregroundColor: NSColor.secondaryLabelColor
            ]
            // Match the first input line, regardless of the editor's height.
            let origin = NSPoint(x: textContainerOrigin.x + (textContainer?.lineFragmentPadding ?? 0),
                                 y: textContainerOrigin.y)
            placeholder.draw(at: origin, withAttributes: attributes)
        }
    }
}
