import AppKit
import SwiftUI
import CorptieConversation
import CorptieClientCore

// Position the full hover target, including the space AppKit normally
// excludes when aligning a button's bezel with adjacent controls.
private final class CornerStatusButton: NSButton {
    override func hitTest(_ point: NSPoint) -> NSView? { super.hitTest(point) == nil ? nil : self }
    override var alignmentRectInsets: NSEdgeInsets { .init() }
}

/** TextKit owns this bounded diagnostic leaf's height. */
private final class IntrinsicTimelineRawStatusView: NSScrollView {
    var usesIntrinsicHeight = false
    override var intrinsicContentSize: NSSize {
        guard usesIntrinsicHeight, let text = documentView as? NSTextView,
              let container = text.textContainer, let manager = text.layoutManager else {
            return super.intrinsicContentSize
        }
        container.widthTracksTextView = false
        container.containerSize = .init(width: max(1, bounds.width - 8), height: .greatestFiniteMagnitude)
        manager.ensureLayout(for: container)
        return .init(width: NSView.noIntrinsicMetric, height: min(160, max(48, ceil(manager.usedRect(for: container).height) + 8)))
    }
    override func setFrameSize(_ newSize: NSSize) {
        let widthChanged = frame.width != newSize.width
        super.setFrameSize(newSize)
        if usesIntrinsicHeight && widthChanged { invalidateIntrinsicContentSize() }
    }
}

private final class IntrinsicTimelineProcessButton: NSButton {
    var usesIntrinsicHeight = false
    override var intrinsicContentSize: NSSize {
        guard usesIntrinsicHeight, let cell else { return super.intrinsicContentSize }
        let size = cell.cellSize(forBounds: .init(x: 0, y: 0,
            width: max(1, bounds.width), height: .greatestFiniteMagnitude))
        return .init(width: NSView.noIntrinsicMetric, height: max(22, ceil(size.height)))
    }
    override func setFrameSize(_ newSize: NSSize) {
        let widthChanged = frame.width != newSize.width
        super.setFrameSize(newSize)
        if usesIntrinsicHeight && widthChanged { invalidateIntrinsicContentSize() }
    }
}

@MainActor
final class AppKitChatNativeTextCell: NSTableCellView, AppKitChatRowRendering {
    var onImageGeometryChanged: (() -> Void)?
    private var representedImageGeometries: [MessageImageGeometry?] = []
    private var representedImageLayout = MessageImageGalleryLayout.layout(geometries: [], width: 0)
    private let cardView = NativeContentCardSurface(frame: .zero)
    private var skin = ConversationSkin.codexFlat
    private var renderedRow: AppKitChatTimelineRow?
    private var measuredLayout: NativeTimelineLayoutCache.Layout?
    private var renderedWidth: CGFloat = 0
    private var measuredTypography = ConversationTypography.classic
    private var measuredSkin = ConversationSkin.codexFlat
    private var surfaceRole = ConversationSurfaceRole.structured
    private let timeSeparatorLabel = NSTextField(labelWithString: "")
    private let titleLabel = NSTextField(labelWithString: "")
    private let metadataLabel = NSTextField(labelWithString: "")
    private var movingStatus: NSHostingView<LiveUserMessageStatusGlyph>?
    private let messageStatusButton = CornerStatusButton()
    private let withdrawnEditButton = NSButton()
    private let label = NativeTimelineTextView()
    private let imageStack = NSStackView()
    private let rawStatusScrollView = IntrinsicTimelineRawStatusView()
    private let rawStatusTextView = NSTextView()
    private let disclosureButton = NSButton()
    private var forkItemID: String?
    private var queuedMessageTaskID: String?
    private var deletableMessageID: String?
    private var forkUnavailableReason: String?
    private var memoryMarkerButton: MessageSourceBrainButton?
    private var memoryMarkerConstraints: [NSLayoutConstraint] = []
    private var titleTopConstraint: NSLayoutConstraint!
    private var headerSeparation: NSLayoutConstraint!
    private let messageActionBar = ReplyActionBar(frame: .zero)
    private let actionStack = NSStackView()
    private var footerConstraints: [NSLayoutConstraint] = []
    private let collaborationSentStatus = NSStackView()
    private let collaborationSentStatusIcon = NSImageView()
    // This footer acknowledges confirmation, not transport delivery.
    private let collaborationSentStatusLabel = NSTextField(labelWithString: L10n("已确认"))
    private let processSeparator = NSView()
    private let processButton = IntrinsicTimelineProcessButton()
    private var processSeparatorHeight: NSLayoutConstraint!
    private var processButtonHeight: NSLayoutConstraint!
    private var processButtonTopConstraint: NSLayoutConstraint!
    private var processButtonBottomConstraint: NSLayoutConstraint!
    private var actionStackHeight: NSLayoutConstraint!
    private var collaborationSentStatusHeight: NSLayoutConstraint!
    private var collaborationSentStatusBottomConstraint: NSLayoutConstraint!
    private var collaborationSentStatusBottomToActionsConstraint: NSLayoutConstraint!
    private var cardWidthConstraint: NSLayoutConstraint!
    private var cardLeadingConstraint: NSLayoutConstraint!
    private var cardTrailingConstraint: NSLayoutConstraint!
    private var cardTopConstraint: NSLayoutConstraint!
    private var cardBottomStandardConstraint: NSLayoutConstraint!
    private var cardBottomWithMessageActionsConstraint: NSLayoutConstraint!
    private var messageActionBarLeadingConstraint: NSLayoutConstraint!
    private var messageActionBarTrailingConstraint: NSLayoutConstraint!
    private var labelTopToTitleConstraint: NSLayoutConstraint!
    private var labelTopToCardConstraint: NSLayoutConstraint!
    private var imageTopToTitleConstraint: NSLayoutConstraint!
    private var imageTopToCardConstraint: NSLayoutConstraint!
    private var labelTopToImagesConstraint: NSLayoutConstraint!
    private var imageStackHeightConstraint: NSLayoutConstraint!
    private var labelBottomToProcessConstraint: NSLayoutConstraint!
    private var labelBottomToActionsConstraint: NSLayoutConstraint!
    private var labelBottomToSentStatusConstraint: NSLayoutConstraint!
    private var labelTopToProcessButtonConstraint: NSLayoutConstraint!
    private var labelBottomToCardConstraint: NSLayoutConstraint!
    private var rawStatusTopConstraint: NSLayoutConstraint!
    private var rawStatusBottomConstraint: NSLayoutConstraint!
    private var collaborationSummaryView: NativeCollaborationRouteSummaryView?
    private var collaborationSummaryTopToTitleConstraint: NSLayoutConstraint?
    private var collaborationSummaryTopToCardConstraint: NSLayoutConstraint?
    private var labelTopToCollaborationSummaryConstraint: NSLayoutConstraint?
    private var expandableTurnId: String?
    private var onToggleExpansion: ((String) -> Void)?
    private var timelineActions: [AppKitChatTimelineRow.Action] = []
    private var onAction: ((AppKitChatTimelineRow.Action) -> Void)?
    private var contextTimestamp = ""
    private var messageStatusDetail = ""
    private var representedRowID: String?
    private var replyHeader: NSHostingView<MacReplyIdentityHeader>?
    private var representedReplyIdentity: ConversationReplyIdentity?
    private var representedContentRevision: Int?
    private var representedProcessRow: AppKitChatTimelineRow?
    private var representedImages: [ChatTimelineImage] = []
    private var failedImageIndices: Set<Int> = []
    private(set) var contentConfigurationCount = 0
    private(set) var widthLayoutUpdateCount = 0

    /// A row container reset can resign the text view even when the cell is retained.
    func selectionRestorerForResize() -> (() -> Void)? {
        guard label.selectedRange().length > 0 else { return nil }
        let ranges = label.selectedRanges
        let focused = window?.firstResponder === label
        return { [label] in
            if focused, let window = label.window, window.firstResponder !== label {
                window.makeFirstResponder(label)
            }
            if label.selectedRanges != ranges { label.selectedRanges = ranges }
        }
    }

    init(identifier: NSUserInterfaceItemIdentifier) {
        super.init(frame: .zero)
        label.usesIntrinsicHeight = true
        rawStatusScrollView.usesIntrinsicHeight = true
        self.identifier = identifier
        clipsToBounds = false
        cardView.translatesAutoresizingMaskIntoConstraints = false
        cardView.identifier = NSUserInterfaceItemIdentifier("chat.timeline.card")
        cardView.wantsLayer = true
        cardView.layer?.cornerCurve = .continuous
        cardView.layer?.cornerRadius = 14
        cardView.layer?.borderWidth = 0
        cardView.layer?.masksToBounds = false
        cardView.layer?.shadowOpacity = 0
        timeSeparatorLabel.translatesAutoresizingMaskIntoConstraints = false
        timeSeparatorLabel.font = .systemFont(ofSize: 10.5, weight: .medium)
        timeSeparatorLabel.textColor = NativeTimelineCardPalette.mutedText
        timeSeparatorLabel.alignment = .center
        timeSeparatorLabel.maximumNumberOfLines = 1
        timeSeparatorLabel.identifier = NSUserInterfaceItemIdentifier("chat.timeline.time-separator")
        titleLabel.translatesAutoresizingMaskIntoConstraints = false
        metadataLabel.translatesAutoresizingMaskIntoConstraints = false
        titleLabel.font = ChatBubbleWidthPolicy.titleFont
        metadataLabel.font = ChatBubbleWidthPolicy.metadataFont
        for field in [titleLabel, metadataLabel] {
            field.lineBreakMode = .byTruncatingTail
            field.setContentCompressionResistancePriority(.required, for: .vertical)
        }
        metadataLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        headerSeparation = metadataLabel.leadingAnchor.constraint(greaterThanOrEqualTo: titleLabel.trailingAnchor,
            constant: ChatBubbleWidthPolicy.headerGap)
        label.translatesAutoresizingMaskIntoConstraints = false
        imageStack.translatesAutoresizingMaskIntoConstraints = false
        imageStack.orientation = .horizontal
        imageStack.alignment = .centerY
        imageStack.spacing = 7
        rawStatusScrollView.translatesAutoresizingMaskIntoConstraints = false
        disclosureButton.translatesAutoresizingMaskIntoConstraints = false
        messageActionBar.translatesAutoresizingMaskIntoConstraints = false
        messageActionBar.orientation = .horizontal
        messageActionBar.alignment = .centerY
        messageActionBar.spacing = 6
        actionStack.translatesAutoresizingMaskIntoConstraints = false
        actionStack.orientation = .horizontal
        actionStack.alignment = .centerY
        actionStack.spacing = 8
        collaborationSentStatus.translatesAutoresizingMaskIntoConstraints = false
        collaborationSentStatus.orientation = .horizontal
        collaborationSentStatus.alignment = .centerY
        collaborationSentStatus.spacing = 5
        collaborationSentStatusIcon.image = NSImage(
            systemSymbolName: "checkmark.circle.fill",
            accessibilityDescription: L10n("已确认")
        )
        collaborationSentStatusIcon.contentTintColor = .systemGreen
        collaborationSentStatusIcon.identifier = NSUserInterfaceItemIdentifier("chat.timeline.collaboration-sent-icon")
        collaborationSentStatusLabel.font = .systemFont(ofSize: 10, weight: .semibold)
        collaborationSentStatusLabel.textColor = .systemGreen
        collaborationSentStatusLabel.identifier = NSUserInterfaceItemIdentifier("chat.timeline.collaboration-sent-label")
        collaborationSentStatus.addArrangedSubview(collaborationSentStatusIcon)
        collaborationSentStatus.addArrangedSubview(collaborationSentStatusLabel)
        collaborationSentStatus.identifier = NSUserInterfaceItemIdentifier("chat.timeline.collaboration-sent")
        processSeparator.translatesAutoresizingMaskIntoConstraints = false
        processSeparator.wantsLayer = true
        processButton.translatesAutoresizingMaskIntoConstraints = false
        label.isSelectable = true
        rawStatusScrollView.identifier = NSUserInterfaceItemIdentifier("chat.timeline.raw-status")
        rawStatusScrollView.drawsBackground = true
        rawStatusScrollView.backgroundColor = NSColor.black.withAlphaComponent(0.035)
        rawStatusScrollView.borderType = .noBorder
        rawStatusScrollView.hasVerticalScroller = true
        rawStatusScrollView.autohidesScrollers = true
        rawStatusScrollView.scrollerStyle = .overlay
        rawStatusScrollView.wantsLayer = true
        rawStatusScrollView.layer?.cornerRadius = 6
        rawStatusTextView.isEditable = false
        rawStatusTextView.isSelectable = true
        rawStatusTextView.isRichText = false
        rawStatusTextView.drawsBackground = false
        rawStatusTextView.font = .monospacedSystemFont(ofSize: 9.5, weight: .regular)
        rawStatusTextView.textColor = NativeTimelineCardPalette.mutedText
        rawStatusTextView.textContainerInset = NSSize(width: 4, height: 4)
        rawStatusTextView.isHorizontallyResizable = false
        rawStatusTextView.isVerticallyResizable = true
        rawStatusTextView.autoresizingMask = [.width]
        rawStatusTextView.textContainer?.widthTracksTextView = true
        rawStatusTextView.textContainer?.containerSize = NSSize(
            width: 0,
            height: CGFloat.greatestFiniteMagnitude
        )
        rawStatusScrollView.documentView = rawStatusTextView
        disclosureButton.isBordered = false
        disclosureButton.identifier = NSUserInterfaceItemIdentifier("chat.timeline.disclosure")
        disclosureButton.imagePosition = .imageOnly
        disclosureButton.target = self
        disclosureButton.action = #selector(toggleDisclosure)
        disclosureButton.isHidden = true
        messageStatusButton.isBordered = false
        messageStatusButton.title = ""
        messageStatusButton.translatesAutoresizingMaskIntoConstraints = false
        messageStatusButton.isHidden = true
        messageStatusButton.target = self
        messageStatusButton.action = #selector(showMessageStatusDetail)
        messageStatusButton.identifier = NSUserInterfaceItemIdentifier("chat.timeline.message-status")
        messageActionBar.identifier = NSUserInterfaceItemIdentifier("chat.timeline.message-actions")
        processButton.isBordered = false
        processButton.alignment = .left
        processButton.imagePosition = .imageLeading
        processButton.imageHugsTitle = true
        processButton.cell?.usesSingleLineMode = false
        processButton.cell?.wraps = true
        processButton.cell?.lineBreakMode = .byWordWrapping
        processButton.target = self
        processButton.action = #selector(toggleDisclosure)
        processButton.identifier = NSUserInterfaceItemIdentifier("chat.timeline.process")
        titleLabel.identifier = NSUserInterfaceItemIdentifier("chat.timeline.title")
        metadataLabel.identifier = NSUserInterfaceItemIdentifier("chat.timeline.metadata")
        addSubview(timeSeparatorLabel)
        addSubview(cardView)
        addSubview(messageActionBar)
        [
            titleLabel,
            metadataLabel,
            imageStack,
            label,
            disclosureButton
        ].forEach(cardView.addSubview)
        addSubview(messageStatusButton)
        NSLayoutConstraint.activate([
            messageStatusButton.leadingAnchor.constraint(equalTo: cardView.leadingAnchor, constant: -UserMessageStatusIcon.leadingOverhang),
            messageStatusButton.bottomAnchor.constraint(equalTo: cardView.bottomAnchor, constant: UserMessageStatusIcon.bottomOverhang),
            messageStatusButton.widthAnchor.constraint(equalToConstant: UserMessageStatusIcon.targetSize),
            messageStatusButton.heightAnchor.constraint(equalToConstant: UserMessageStatusIcon.targetSize)
        ])
        withdrawnEditButton.translatesAutoresizingMaskIntoConstraints = false
        withdrawnEditButton.title = L10n("编辑")
        withdrawnEditButton.isBordered = false
        withdrawnEditButton.font = .systemFont(ofSize: 12)
        withdrawnEditButton.contentTintColor = .controlAccentColor
        withdrawnEditButton.target = self
        withdrawnEditButton.action = #selector(editWithdrawnMessage)
        withdrawnEditButton.identifier = NSUserInterfaceItemIdentifier("chat.timeline.withdrawn.edit")
        withdrawnEditButton.setAccessibilityLabel(L10n("编辑已撤回的消息"))
        withdrawnEditButton.isHidden = true
        cardView.addSubview(withdrawnEditButton)
        NSLayoutConstraint.activate([
            withdrawnEditButton.trailingAnchor.constraint(equalTo: cardView.trailingAnchor, constant: -12),
            withdrawnEditButton.centerYAnchor.constraint(equalTo: label.centerYAnchor),
            withdrawnEditButton.widthAnchor.constraint(equalToConstant: 44),
            withdrawnEditButton.heightAnchor.constraint(equalToConstant: 24)
        ])
        processSeparatorHeight = processSeparator.heightAnchor.constraint(equalToConstant: 0)
        processButtonHeight = processButton.heightAnchor.constraint(equalToConstant: 0)
        processButtonTopConstraint = processButton.topAnchor.constraint(equalTo: cardView.topAnchor, constant: 3)
        processButtonBottomConstraint = processButton.bottomAnchor.constraint(equalTo: cardView.bottomAnchor, constant: -3)
        actionStackHeight = actionStack.heightAnchor.constraint(equalToConstant: 0)
        collaborationSentStatusHeight = collaborationSentStatus.heightAnchor.constraint(equalToConstant: 0)
        collaborationSentStatusBottomConstraint = collaborationSentStatus.bottomAnchor.constraint(equalTo: processSeparator.topAnchor, constant: -4)
        collaborationSentStatusBottomToActionsConstraint = collaborationSentStatus.bottomAnchor.constraint(equalTo: actionStack.topAnchor, constant: -4)
        cardWidthConstraint = cardView.widthAnchor.constraint(equalToConstant: ChatBubbleWidthPolicy.maximumWidth)
        cardLeadingConstraint = cardView.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 2)
        cardTrailingConstraint = cardView.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -ReplyLeadingLayout.contentLeading)
        cardTopConstraint = cardView.topAnchor.constraint(equalTo: topAnchor, constant: 1)
        cardBottomStandardConstraint = cardView.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -1)
        cardBottomWithMessageActionsConstraint = cardView.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -27)
        messageActionBarLeadingConstraint = messageActionBar.leadingAnchor.constraint(equalTo: cardView.leadingAnchor, constant: 2)
        messageActionBarTrailingConstraint = messageActionBar.trailingAnchor.constraint(equalTo: cardView.trailingAnchor, constant: -2)
        labelTopToTitleConstraint = label.topAnchor.constraint(equalTo: titleLabel.bottomAnchor, constant: 6)
        labelTopToCardConstraint = label.topAnchor.constraint(equalTo: cardView.topAnchor, constant: 10)
        imageTopToTitleConstraint = imageStack.topAnchor.constraint(equalTo: titleLabel.bottomAnchor, constant: 7)
        imageTopToCardConstraint = imageStack.topAnchor.constraint(equalTo: cardView.topAnchor, constant: 10)
        labelTopToImagesConstraint = label.topAnchor.constraint(equalTo: imageStack.bottomAnchor, constant: MessageCardMetrics.contentSpacing)
        imageStackHeightConstraint = imageStack.heightAnchor.constraint(equalToConstant: 0)
        labelBottomToProcessConstraint = label.bottomAnchor.constraint(lessThanOrEqualTo: processSeparator.topAnchor, constant: -5)
        labelBottomToActionsConstraint = label.bottomAnchor.constraint(lessThanOrEqualTo: actionStack.topAnchor, constant: -4)
        labelBottomToSentStatusConstraint = label.bottomAnchor.constraint(
            lessThanOrEqualTo: collaborationSentStatus.topAnchor,
            constant: -4
        )
        labelTopToProcessButtonConstraint = label.topAnchor.constraint(equalTo: processButton.bottomAnchor, constant: 8)
        labelBottomToCardConstraint = label.bottomAnchor.constraint(lessThanOrEqualTo: cardView.bottomAnchor, constant: -10)
        rawStatusTopConstraint = rawStatusScrollView.topAnchor.constraint(equalTo: label.bottomAnchor, constant: 8)
        rawStatusBottomConstraint = rawStatusScrollView.bottomAnchor.constraint(equalTo: cardView.bottomAnchor, constant: -10)
        titleTopConstraint = titleLabel.topAnchor.constraint(equalTo: cardView.topAnchor, constant: MessageCardMetrics.contentInset)
        NSLayoutConstraint.activate([
            cardWidthConstraint,
            cardLeadingConstraint,
            cardTopConstraint,
            cardBottomStandardConstraint,
            timeSeparatorLabel.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 12),
            timeSeparatorLabel.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -12),
            timeSeparatorLabel.topAnchor.constraint(equalTo: topAnchor, constant: 3),
            timeSeparatorLabel.heightAnchor.constraint(equalToConstant: 18),
            disclosureButton.leadingAnchor.constraint(equalTo: cardView.leadingAnchor, constant: 10),
            disclosureButton.topAnchor.constraint(equalTo: cardView.topAnchor, constant: 8),
            disclosureButton.widthAnchor.constraint(equalToConstant: 16),
            disclosureButton.heightAnchor.constraint(equalToConstant: 16),
            titleLabel.leadingAnchor.constraint(equalTo: cardView.leadingAnchor, constant: 10),
            titleTopConstraint,
            metadataLabel.trailingAnchor.constraint(equalTo: cardView.trailingAnchor, constant: -10),
            metadataLabel.centerYAnchor.constraint(equalTo: titleLabel.centerYAnchor),
            messageActionBar.topAnchor.constraint(equalTo: cardView.bottomAnchor, constant: 2),
            messageActionBar.heightAnchor.constraint(equalToConstant: 22),
            label.leadingAnchor.constraint(equalTo: cardView.leadingAnchor, constant: 10),
            label.trailingAnchor.constraint(equalTo: cardView.trailingAnchor, constant: -10),
            imageStack.leadingAnchor.constraint(equalTo: cardView.leadingAnchor, constant: 10),
            imageStack.trailingAnchor.constraint(lessThanOrEqualTo: cardView.trailingAnchor, constant: -10),
            imageStackHeightConstraint,
            labelTopToTitleConstraint
        ])
        footerConstraints = [
            actionStack.leadingAnchor.constraint(equalTo: cardView.leadingAnchor, constant: 10),
            actionStack.trailingAnchor.constraint(lessThanOrEqualTo: cardView.trailingAnchor, constant: -10),
            actionStack.bottomAnchor.constraint(equalTo: processSeparator.topAnchor, constant: -4),
            actionStackHeight,
            collaborationSentStatus.leadingAnchor.constraint(equalTo: cardView.leadingAnchor, constant: 10),
            collaborationSentStatusBottomConstraint,
            collaborationSentStatusHeight,
            processSeparator.leadingAnchor.constraint(equalTo: cardView.leadingAnchor, constant: 10),
            processSeparator.trailingAnchor.constraint(equalTo: cardView.trailingAnchor, constant: -10),
            processSeparator.bottomAnchor.constraint(equalTo: processButton.topAnchor),
            processSeparatorHeight,
            processButton.leadingAnchor.constraint(equalTo: cardView.leadingAnchor, constant: 10),
            processButton.trailingAnchor.constraint(equalTo: cardView.trailingAnchor, constant: -10),
            processButtonBottomConstraint,
            processButtonHeight
        ]
        label.setContentHuggingPriority(.required, for: .vertical)
        label.setContentCompressionResistancePriority(.required, for: .vertical)

        updateTrackingAreas()
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    func releaseRenderingResources() {
        guard window == nil, superview == nil else { return }
        updateReplyIdentityHeader(nil)
        onToggleExpansion = nil
        onAction = nil
        onImageGeometryChanged = nil
        timelineActions.removeAll(keepingCapacity: true)
        representedImages.removeAll(keepingCapacity: true)
        failedImageIndices.removeAll(keepingCapacity: true)
        representedImageGeometries.removeAll(keepingCapacity: true)
        representedProcessRow = nil
        renderedRow = nil
        measuredLayout = nil
        renderedWidth = 0
        representedRowID = nil
        representedContentRevision = nil
        representedReplyIdentity = nil
        expandableTurnId = nil
        contextTimestamp = ""
    }

    func updateCallbacks(
        onToggleExpansion: @escaping (String) -> Void,
        onAction: @escaping (AppKitChatTimelineRow.Action) -> Void
    ) {
        self.onToggleExpansion = onToggleExpansion
        self.onAction = onAction
    }

    func updateAppearance(skin: ConversationSkin) {
        guard self.skin != skin else { return }
        self.skin = skin
        cardView.updateSkin(skin, role: surfaceRole)
        if let row = renderedRow {
            configureMessageStatus(row.messageStatus)
            if let identity = row.replyIdentity { replyHeader?.rootView = MacReplyIdentityHeader(identity: identity, skin: skin) }
            _ = updateLayoutIfContentUnchanged(row, availableWidth: renderedWidth)
        }
    }

    private func updateReplyIdentityHeader(_ identity: ConversationReplyIdentity?) {
        if let identity {
            if let replyHeader { replyHeader.rootView = MacReplyIdentityHeader(identity: identity, skin: skin) }
            else {
                let header = NSHostingView(rootView: MacReplyIdentityHeader(identity: identity, skin: skin))
                header.sizingOptions = []
                header.translatesAutoresizingMaskIntoConstraints = false
                addSubview(header)
                NSLayoutConstraint.activate([
                    header.leadingAnchor.constraint(equalTo: leadingAnchor, constant: ReplyLeadingLayout.contentLeading),
                    header.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -12),
                    header.bottomAnchor.constraint(equalTo: cardView.topAnchor, constant: -ReplyIdentityLayout.bottomSpacing),
                    header.heightAnchor.constraint(equalToConstant: ReplyIdentityLayout.headerHeight)
                ])
                replyHeader = header
            }
        } else {
            replyHeader?.removeFromSuperview()
            replyHeader = nil
        }
    }

    func setContent(
        _ row: AppKitChatTimelineRow,
        availableWidth: CGFloat,
        baseDirectory: String? = nil,
        onToggleExpansion: @escaping (String) -> Void,
        onAction: @escaping (AppKitChatTimelineRow.Action) -> Void = { _ in }
    ) {
        if !row.isStreamingReply { label.finishAppend() }
        if representedRowID == row.id, renderedRow?.sessionID == row.sessionID,
           representedContentRevision == row.contentRevision, representedImageGeometries == row.imageGeometries,
           (representedReplyIdentity != row.replyIdentity || renderedRow?.memoryMarkers != row.memoryMarkers),
           renderedWidth == availableWidth, let measuredLayout {
            // Update chrome without rebinding the message's text or attachments.
            let markerChanged = renderedRow?.memoryMarkers != row.memoryMarkers
            renderedRow = row
            if representedReplyIdentity != row.replyIdentity {
                representedReplyIdentity = row.replyIdentity
                updateReplyIdentityHeader(row.replyIdentity)
            }
            if markerChanged { configureMemoryMarkers(row) }
            apply(layout: measuredLayout)
            updateCallbacks(onToggleExpansion: onToggleExpansion, onAction: onAction)
            updateLinkContext(baseDirectory: baseDirectory)
            needsLayout = true
            return
        }
        let layout = NativeTimelineLayoutCache.shared.intrinsicContent(for: row, columnWidth: availableWidth, skin: skin, reusing: measuredLayout)
        // Retire the old topology before resizing a reused image canvas. Leaving
        // its fixed width/height attached while shrinking the bubble generates
        // intermediate Auto Layout conflicts before the new topology is installed.
        NSLayoutConstraint.deactivate([
            labelTopToTitleConstraint, labelTopToCardConstraint, imageTopToTitleConstraint,
            imageTopToCardConstraint, labelTopToImagesConstraint, labelTopToProcessButtonConstraint,
            labelBottomToCardConstraint, rawStatusTopConstraint, rawStatusBottomConstraint,
            processButtonTopConstraint, processButtonBottomConstraint
        ])
        imageStack.arrangedSubviews.forEach { imageStack.removeArrangedSubview($0); $0.removeFromSuperview() }
        let animateAppend = row.isStreamingReply
            && renderedRow?.sessionID == row.sessionID && representedRowID == row.id
            && label.selectedRange().length == 0
        label.endTextSelection()
        renderedRow = row
        renderedWidth = availableWidth
        measuredTypography = layout.typography
        measuredSkin = skin
        representedRowID = row.id
        representedReplyIdentity = row.replyIdentity
        updateReplyIdentityHeader(row.replyIdentity)
        representedContentRevision = row.contentRevision
        representedProcessRow = row.nativeStyle == .process ? row : nil
        contentConfigurationCount += 1
        updateLinkContext(baseDirectory: baseDirectory)
        let isCollaborationPreview = row.isCollaboration && row.expandableTurnId != nil && !row.isExpanded
        label.textContainer?.maximumNumberOfLines = isCollaborationPreview ? 2 : 0
        label.textContainer?.lineBreakMode = isCollaborationPreview ? .byTruncatingTail : .byWordWrapping
        label.replaceMessageText(layout.attributedText, animateAppend: animateAppend)
        if !row.rawStatusText.isEmpty && rawStatusScrollView.superview == nil {
            cardView.addSubview(rawStatusScrollView)
            NSLayoutConstraint.activate([
                rawStatusScrollView.leadingAnchor.constraint(equalTo: cardView.leadingAnchor, constant: 10),
                rawStatusScrollView.trailingAnchor.constraint(equalTo: cardView.trailingAnchor, constant: -10)
            ])
        }
        let needsFooter = row.processCount != nil || row.nativeStyle == .process
            || !row.actions.isEmpty || row.showsCollaborationSentStatus
        if needsFooter && processButton.superview == nil {
            [actionStack, collaborationSentStatus, processSeparator, processButton].forEach(cardView.addSubview)
            NSLayoutConstraint.activate(footerConstraints)
        }
        if rawStatusTextView.string != row.rawStatusText {
            rawStatusTextView.string = row.rawStatusText
            rawStatusScrollView.invalidateIntrinsicContentSize()
        }
        apply(layout: layout)
        titleLabel.stringValue = row.title
        metadataLabel.stringValue = row.metadata
        metadataLabel.textColor = NativeTimelineCardPalette.mutedText
        titleLabel.textColor = row.isCollaboration
            ? NativeTimelineCardPalette.collaborationText
            : (row.nativeStyle == .user
                ? NativeTimelineCardPalette.userText
                : NativeTimelineCardPalette.agentText)
        disclosureButton.isHidden = true
        disclosureButton.image = NSImage(
            systemSymbolName: row.isExpanded ? "chevron.down" : "chevron.right",
            accessibilityDescription: row.isExpanded ? "Collapse process" : "Expand process"
        )
        expandableTurnId = row.expandableTurnId
        self.onToggleExpansion = onToggleExpansion
        self.onAction = onAction
        if processButton.superview != nil { configureActions(row.actions) }
        configureMemoryMarkers(row)
        if processButton.superview != nil { configureCollaborationSentStatus(row.showsCollaborationSentStatus) }
        configureImages(row.images, rowID: row.id, galleryLayout: layout.imageLayout)
        labelTopToImagesConstraint.constant = row.nativeText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? 0 : 7
        contextTimestamp = row.contextTimestamp
        forkItemID = row.forkItemID
        queuedMessageTaskID = row.queuedMessageTaskID
        deletableMessageID = row.deletableMessageID
        forkUnavailableReason = row.forkUnavailableReason
        withdrawnEditButton.isHidden = row.withdrawnMessageID == nil
        configureContextMenu()
        configureMessageStatus(row.messageStatus)
        messageActionBar.configure(row, fork: { [weak self] in self?.forkMessage() })
        let showsMessageStatus = row.showsReplyActions
        NSLayoutConstraint.deactivate([
            cardBottomStandardConstraint,
            cardBottomWithMessageActionsConstraint,
            messageActionBarLeadingConstraint,
            messageActionBarTrailingConstraint
        ])
        if showsMessageStatus {
            cardBottomWithMessageActionsConstraint.isActive = true
            if row.nativeStyle == .user {
                messageActionBarTrailingConstraint.isActive = true
            } else {
                messageActionBarLeadingConstraint.isActive = true
            }
        } else {
            cardBottomStandardConstraint.isActive = true
        }
        messageActionBar.isHidden = !showsMessageStatus
        messageActionBar.alphaValue = 1
        timeSeparatorLabel.stringValue = row.timeSeparatorText ?? ""
        timeSeparatorLabel.isHidden = layout.timeSeparatorHeight == 0
        cardTopConstraint.constant = layout.timeSeparatorHeight + row.replyIdentityHeight + row.topRowInset
        cardLeadingConstraint.constant = ReplyLeadingLayout.cardLeading(for: row, skin: skin)
        messageActionBarLeadingConstraint.constant = MessageCardMetrics.contentInset - ReplyActionBar.leadingImageInset
        cardLeadingConstraint.isActive = row.nativeStyle != .user
        cardTrailingConstraint.isActive = row.nativeStyle == .user
        let hasProcess = row.processCount != nil
        let isStandaloneProcess = row.nativeStyle == .process
        let showsHeader = row.showsHeader && !isStandaloneProcess
        headerSeparation.isActive = showsHeader
        titleLabel.isHidden = !showsHeader
        metadataLabel.isHidden = !showsHeader
        NSLayoutConstraint.deactivate([
            labelTopToTitleConstraint,
            labelTopToCardConstraint,
            imageTopToTitleConstraint,
            imageTopToCardConstraint,
            labelTopToImagesConstraint,
            labelTopToProcessButtonConstraint,
            labelBottomToCardConstraint,
            rawStatusTopConstraint,
            rawStatusBottomConstraint,
            processButtonTopConstraint,
            processButtonBottomConstraint
        ])
        collaborationSummaryTopToTitleConstraint?.isActive = false
        collaborationSummaryTopToCardConstraint?.isActive = false
        labelTopToCollaborationSummaryConstraint?.isActive = false
        if let route = row.collaborationRoute {
            let summary = ensureCollaborationSummaryView()
            summary.configure(route)
            summary.isHidden = false
            if showsHeader {
                collaborationSummaryTopToTitleConstraint?.isActive = true
            } else {
                collaborationSummaryTopToCardConstraint?.isActive = true
            }
            labelTopToCollaborationSummaryConstraint?.isActive = true
        } else {
            collaborationSummaryView?.isHidden = true
        }
        if isStandaloneProcess {
            NSLayoutConstraint.deactivate([labelBottomToProcessConstraint, labelBottomToActionsConstraint])
            processButtonTopConstraint.isActive = true
            if row.isExpanded {
                labelTopToProcessButtonConstraint.isActive = true
                if !row.rawStatusText.isEmpty {
                    rawStatusTopConstraint.isActive = true
                    rawStatusBottomConstraint.isActive = true
                } else {
                    labelBottomToCardConstraint.isActive = true
                }
            } else {
                processButtonBottomConstraint.isActive = true
            }
        } else {
            if row.collaborationRoute == nil {
                if row.images.isEmpty {
                    (showsHeader ? labelTopToTitleConstraint : labelTopToCardConstraint).isActive = true
                } else {
                    (showsHeader ? imageTopToTitleConstraint : imageTopToCardConstraint).isActive = true
                    labelTopToImagesConstraint.isActive = true
                }
            }
            processButtonBottomConstraint.isActive = processButton.superview != nil
        }
        if !isStandaloneProcess, !hasProcess, row.actions.isEmpty, !row.showsCollaborationSentStatus {
            // A hidden zero-height process footer leaves only an 8pt gap.
            // Ordinary bodies close directly against their 10pt card inset.
            labelBottomToProcessConstraint.isActive = false
            labelBottomToCardConstraint.isActive = true
        }
        label.isHidden = isStandaloneProcess && !row.isExpanded
        processSeparator.isHidden = !hasProcess || isStandaloneProcess
        processButton.isHidden = !hasProcess
        processButton.cell?.wraps = row.isExpanded
        processButton.cell?.lineBreakMode = row.isExpanded ? .byWordWrapping : .byClipping
        processSeparatorHeight.constant = hasProcess && !isStandaloneProcess ? 1 : 0
        processButton.usesIntrinsicHeight = hasProcess
        processButtonHeight.isActive = !processButton.usesIntrinsicHeight
        if !hasProcess { processButtonHeight.constant = 0 }
        if row.processCount != nil {
            processButton.image = NSImage(
                systemSymbolName: row.processState.symbolName,
                accessibilityDescription: row.processSummary
            )
            processButton.contentTintColor = row.processState.color
            processButton.isEnabled = row.expandableTurnId != nil
            processButton.setAccessibilityRole(processButton.isEnabled ? .button : .staticText)
            processButton.toolTip = processButton.isEnabled ? (L10n(row.isExpanded ? "Collapse execution details" : "Expand execution details")) : nil
            setProcessSummary(row.processSummary, expanded: row.isExpanded)
        }
        if row.isPendingInteraction {
            let tint = NSColor.systemOrange
            cardView.configure(tint: tint, opacity: 0.065)
            titleLabel.textColor = tint
        } else if row.isCollaboration {
            cardView.configure(tint: MessageTextCardPalette.collaborationNativeBackground)
        } else {
            switch row.nativeStyle {
            case .user:
                cardView.configure(tint: NativeTimelineCardPalette.userBackground)
            case .agent:
                cardView.configure(tint: row.isCommentary
                    ? MessageTextCardPalette.adaptiveCommentaryNativeBackground
                    : MessageTextCardPalette.agentNativeBackground)
            case .process:
                let tint = row.processState.color
                cardView.configure(tint: tint, opacity: row.isExpanded ? 0.08 : 0.06,
                    radius: row.isExpanded ? 12 : 10, isMessage: false)
            }
        }
        surfaceRole = row.contentSurfaceRole
        cardView.updateSkin(skin, role: surfaceRole)
        processSeparator.layer?.backgroundColor = NSColor.separatorColor.cgColor
        needsLayout = true
    }

    func refreshProcessElapsed(now: Date) {
        guard let row = representedProcessRow, row.processState == .running,
              row.processStartedAt != nil else { return }
        let summary = row.processSummaryText(now: now, advancing: true)
        guard processButton.accessibilityLabel() != summary else { return }
        setProcessSummary(summary, expanded: row.isExpanded)
    }

    private func setProcessSummary(_ summary: String, expanded: Bool) {
        processButton.setAccessibilityLabel(summary)
        let paragraph = NSMutableParagraphStyle()
        paragraph.lineBreakMode = expanded ? .byWordWrapping : .byClipping
        processButton.attributedTitle = NSAttributedString(
            string: "  " + summary + (expandableTurnId == nil ? "" : (expanded ? "    ⌄" : "    ›")),
            attributes: [
                .font: NSFont.monospacedDigitSystemFont(ofSize: 10.5, weight: .medium),
                .foregroundColor: NativeTimelineCardPalette.secondaryText,
                .paragraphStyle: paragraph
            ]
        )
    }

    func updateLinkContext(baseDirectory: String?) {
        label.linkBaseDirectory = baseDirectory
        label.linkSessionID = renderedRow?.sessionID
        label.linkItemID = renderedRow?.resourceItemID
    }

    private func ensureCollaborationSummaryView() -> NativeCollaborationRouteSummaryView {
        if let collaborationSummaryView { return collaborationSummaryView }
        let summary = NativeCollaborationRouteSummaryView()
        summary.translatesAutoresizingMaskIntoConstraints = false
        summary.identifier = NSUserInterfaceItemIdentifier("chat.timeline.collaboration-route")
        cardView.addSubview(summary)
        collaborationSummaryTopToTitleConstraint = summary.topAnchor.constraint(
            equalTo: titleLabel.bottomAnchor,
            constant: 8
        )
        collaborationSummaryTopToCardConstraint = summary.topAnchor.constraint(
            equalTo: cardView.topAnchor,
            constant: 10
        )
        labelTopToCollaborationSummaryConstraint = label.topAnchor.constraint(
            equalTo: summary.bottomAnchor,
            constant: 10
        )
        NSLayoutConstraint.activate([
            summary.leadingAnchor.constraint(equalTo: cardView.leadingAnchor, constant: 10),
            summary.trailingAnchor.constraint(equalTo: cardView.trailingAnchor, constant: -10),
            summary.heightAnchor.constraint(equalToConstant: NativeCollaborationRouteSummaryView.height)
        ])
        collaborationSummaryView = summary
        return summary
    }

    /// Width-only resize updates keep the existing attributed content, action
    /// buttons, and constraint topology. TextKit still receives the quantized
    /// width-derived height, while expensive content configuration is reserved
    /// for an actual row/revision change.
    func reflow(
        _ row: AppKitChatTimelineRow,
        availableWidth: CGFloat
    ) -> TimelineCellReflow {
        guard representedRowID == row.id, renderedRow?.sessionID == row.sessionID,
              representedContentRevision == row.contentRevision,
              representedReplyIdentity == row.replyIdentity,
              renderedRow?.isStreamingReply == row.isStreamingReply, renderedRow?.memoryMarkers == row.memoryMarkers,
              representedImageGeometries == row.imageGeometries else { return .needsContent }
        let typography = row.readingTypography(skin.typography(for: row.nativeStyle == .user ? .user : .assistant))
        let sameStyle = measuredTypography == typography && measuredSkin == skin
        if sameStyle, renderedWidth == availableWidth { return .unchanged }
        renderedWidth = availableWidth
        var resolvedWidth: CGFloat?
        if sameStyle, let measuredLayout {
            let width = NativeTimelineLayoutCache.shared.cardWidth(for: row, columnWidth: availableWidth, skin: skin,
                typography: typography, metrics: measuredLayout.naturalWidthMetrics, imageGeometries: representedImageGeometries,
                previousCardWidth: measuredLayout.cardWidth)
            if width == measuredLayout.cardWidth { return .unchanged }
            resolvedWidth = width
        }
        measuredSkin = skin
        let layout = NativeTimelineLayoutCache.shared.intrinsicContent(for: row, columnWidth: availableWidth, skin: skin,
            reusing: measuredLayout, resolvedCardWidth: resolvedWidth, imageGeometries: representedImageGeometries)
        if measuredTypography != layout.typography {
            let selection = label.selectedRanges
            label.replaceMessageText(layout.attributedText, animateAppend: false)
            label.selectedRanges = selection
            measuredTypography = layout.typography
        }
        if layout.imageLayout.size.width < representedImageLayout.size.width { resizeImages(layout.imageLayout) }
        apply(layout: layout)
        if representedImageLayout != layout.imageLayout { resizeImages(layout.imageLayout) }
        widthLayoutUpdateCount += 1
        ChatPerformanceRecorder.shared.increment(.appKitRowWidthUpdates)
        return .resized
    }

    private func apply(layout: NativeTimelineLayoutCache.Layout) {
        measuredLayout = layout
        if let row = renderedRow {
            cardLeadingConstraint.constant = ReplyLeadingLayout.cardLeading(for: row, skin: skin)
        }
        timeSeparatorLabel.isHidden = layout.timeSeparatorHeight == 0
        cardTopConstraint.constant = layout.timeSeparatorHeight + (renderedRow?.replyIdentityHeight ?? 0) + (renderedRow?.topRowInset ?? MessageCardMetrics.rowInset)
        cardBottomStandardConstraint.constant = -(renderedRow?.bottomRowInset ?? MessageCardMetrics.rowInset)
        cardBottomWithMessageActionsConstraint.constant = -26 - (renderedRow?.bottomRowInset ?? MessageCardMetrics.rowInset)
        let markerInset = renderedRow?.needsMemoryInset == true ? AppKitChatTimelineRow.memoryMarkerInset : 0
        let topInset = renderedRow?.nativeStyle == .user ? markerInset : 0
        let bottomInset = renderedRow?.nativeStyle == .user ? 0 : markerInset
        let proseInset = renderedRow?.contentTopInset ?? MessageCardMetrics.contentInset
        labelTopToCardConstraint.constant = proseInset + topInset
        imageTopToCardConstraint.constant = MessageCardMetrics.contentInset + topInset
        titleTopConstraint.constant = MessageCardMetrics.contentInset + topInset
        labelBottomToCardConstraint.constant = -MessageCardMetrics.contentInset - bottomInset
        rawStatusBottomConstraint.constant = -MessageCardMetrics.contentInset - bottomInset
        processButtonBottomConstraint.constant = -3 - bottomInset
        label.prepareIntrinsicWidth(max(20, layout.cardWidth - ChatBubbleWidthPolicy.horizontalPadding))

        labelTopToImagesConstraint.constant = (layout.attributedText.length > 0) ? MessageCardMetrics.contentSpacing : 0
        rawStatusScrollView.isHidden = renderedRow?.rawStatusText.isEmpty != false
        cardWidthConstraint.constant = layout.cardWidth
    }

    private func configureMemoryMarkers(_ row: AppKitChatTimelineRow) {
        let action: (AppKitChatTimelineRow.Action) -> Void = { [weak self] in self?.onAction?($0) }
        messageActionBar.configureMemories(row, action: action)
        guard row.needsMemoryInset else {
            if let button = memoryMarkerButton, !button.isHidden { button.configure([], action: action) }
            return
        }
        let button = memoryMarkerButton ?? MessageSourceBrainButton(frame: .zero)
        if memoryMarkerButton == nil {
            button.translatesAutoresizingMaskIntoConstraints = false
            cardView.addSubview(button)
            button.heightAnchor.constraint(equalToConstant: AppKitChatTimelineRow.memoryMarkerInset).isActive = true
            button.widthAnchor.constraint(equalToConstant: AppKitChatTimelineRow.memoryMarkerInset).isActive = true
            memoryMarkerButton = button
        }
        NSLayoutConstraint.deactivate(memoryMarkerConstraints)
        memoryMarkerConstraints = row.nativeStyle == .user ? [
            button.topAnchor.constraint(equalTo: cardView.topAnchor, constant: 4),
            button.trailingAnchor.constraint(equalTo: cardView.trailingAnchor, constant: -10)
        ] : [
            button.bottomAnchor.constraint(equalTo: cardView.bottomAnchor, constant: -4),
            button.leadingAnchor.constraint(equalTo: cardView.leadingAnchor, constant: 10)
        ]
        NSLayoutConstraint.activate(memoryMarkerConstraints)
        button.configure(row.memoryMarkers, action: action)
    }

    private func configureActions(_ actions: [AppKitChatTimelineRow.Action]) {
        timelineActions = actions
        actionStack.arrangedSubviews.forEach {
            actionStack.removeArrangedSubview($0)
            $0.removeFromSuperview()
        }
        NSLayoutConstraint.deactivate([labelBottomToProcessConstraint, labelBottomToActionsConstraint])
        if actions.isEmpty {
            actionStackHeight.constant = 0
            actionStack.isHidden = true
            labelBottomToProcessConstraint.isActive = true
            return
        }
        actionStack.isHidden = false
        actionStackHeight.constant = 28
        labelBottomToActionsConstraint.isActive = true
        for (index, action) in actions.enumerated() {
            let button = NSButton(title: action.label, target: self, action: #selector(performTimelineAction(_:)))
            button.tag = index
            button.identifier = NSUserInterfaceItemIdentifier("chat.timeline.action.\(action.id)")
            button.bezelStyle = .rounded
            button.controlSize = .small
            button.contentTintColor = action.isDestructive ? .systemRed : .controlAccentColor
            button.toolTip = action.label
            actionStack.addArrangedSubview(button)
        }
    }

    private func configureCollaborationSentStatus(_ isVisible: Bool) {
        collaborationSentStatus.isHidden = !isVisible
        collaborationSentStatusHeight.constant = isVisible ? 22 : 0
        let hasActions = isVisible && !timelineActions.isEmpty
        if hasActions {
            collaborationSentStatusBottomConstraint.isActive = false
            collaborationSentStatusBottomToActionsConstraint.isActive = true
        } else {
            collaborationSentStatusBottomToActionsConstraint.isActive = false
            collaborationSentStatusBottomConstraint.isActive = true
        }
        labelBottomToSentStatusConstraint.isActive = isVisible
        if isVisible {
            labelBottomToProcessConstraint.isActive = false
        }
    }

    private func configureImages(_ images: [ChatTimelineImage], rowID: String, galleryLayout: MessageImageGalleryLayout.Layout) {
        representedImages = images
        failedImageIndices = []
        imageStack.arrangedSubviews.forEach {
            imageStack.removeArrangedSubview($0)
            $0.removeFromSuperview()
        }
        let visible = Array(images.prefix(4))
        representedImageGeometries = visible.map(\.resolvedGeometry)
        representedImageLayout = galleryLayout
        let frames = galleryLayout.frames
        imageStack.isHidden = visible.isEmpty
        imageStackHeightConstraint.constant = frames.map(\.maxY).max() ?? 0
        let gallery = NativeImageGalleryCanvas(frame: CGRect(x: 0, y: 0,
            width: frames.map(\.maxX).max() ?? 0, height: imageStackHeightConstraint.constant))
        gallery.translatesAutoresizingMaskIntoConstraints = false
        gallery.widthAnchor.constraint(equalToConstant: gallery.frame.width).isActive = true
        gallery.heightAnchor.constraint(equalToConstant: gallery.frame.height).isActive = true
        if !visible.isEmpty { imageStack.addArrangedSubview(gallery) }
        for (index, attachment) in visible.enumerated() {
            let button = NSButton(frame: frames[index])
            button.isBordered = false
            button.imagePosition = .imageOnly
            button.imageScaling = .scaleProportionallyUpOrDown
            button.wantsLayer = true
            button.layer?.cornerRadius = 9
            button.layer?.masksToBounds = true
            button.tag = index
            button.target = self
            button.action = #selector(openImage(_:))
            button.toolTip = L10n("Open image gallery")
            button.setAccessibilityLabel(L10nFormat("附加图片 %lld", index + 1))
            button.image = NSImage(systemSymbolName: "photo", accessibilityDescription: nil)
            gallery.addSubview(button)
            if index == 3, images.count > 4 {
                button.imagePosition = .imageOverlaps
                button.attributedTitle = NSAttributedString(string: "+\(images.count - 4)", attributes: [
                    .font: NSFont.systemFont(ofSize: 22, weight: .bold), .foregroundColor: NSColor.white,
                    .backgroundColor: NSColor.black.withAlphaComponent(0.55)
                ])
            }
            guard let url = attachment.displayURL else { continue }
            ChatTimelineImageLoader.shared.load(url, pin: attachment.pin) { [weak self, weak button] image in
                guard let self, self.representedRowID == rowID,
                      self.representedImages == images else { return }
                if image == nil { self.failedImageIndices.insert(index) }
                button?.image = image ?? NSImage(
                    systemSymbolName: "exclamationmark.triangle",
                    accessibilityDescription: "Image is missing"
                )
                if self.representedImageGeometries != images.prefix(4).map(\.resolvedGeometry) { self.onImageGeometryChanged?() }
            }
        }
    }

    private func resizeImages(_ layout: MessageImageGalleryLayout.Layout) {
        representedImageLayout = layout
        imageStackHeightConstraint.constant = layout.size.height
        guard let canvas = imageStack.arrangedSubviews.first else { return }
        for constraint in canvas.constraints {
            if constraint.firstAttribute == .width { constraint.constant = layout.size.width }
            if constraint.firstAttribute == .height { constraint.constant = layout.size.height }
        }
        for case let button as NSButton in canvas.subviews where layout.frames.indices.contains(button.tag) {
            button.frame = layout.frames[button.tag]
            for badge in button.subviews { badge.setFrameSize(CGSize(width: button.frame.width, height: badge.frame.height)) }
        }
    }

    @objc private func openImage(_ sender: NSButton) {
        // The represented row is reconfigured atomically, so the visible button
        // index always maps to the current row's attachment.
        guard sender.tag < representedImages.count else { return }
        ChatImageGalleryViewer.shared.show(representedImages, selected: sender.tag, sessionID: renderedRow?.sessionID)
    }

    // One raster per status symbol and tone, shared by recycled cells.
    private static let statusImages = NSCache<NSString, NSImage>()

    private func configureMessageStatus(_ status: UserMessageStatusPresentation?) {
        messageStatusButton.isHidden = status == nil
        if status.map(LiveUserMessageStatusGlyph.hasMotion) != true {
            movingStatus?.removeFromSuperview()
            movingStatus = nil
        }
        guard let status else {
            messageStatusButton.toolTip = nil
            messageStatusDetail = ""
            return
        }
        let language = Locale.current.language.languageCode?.identifier ?? "en"
        messageStatusDetail = status.detail(languageCode: language)
        let key = "\(status.symbolName)-\(status.tone)" as NSString
        if LiveUserMessageStatusGlyph.hasMotion(status) {
            if let movingStatus {
                if movingStatus.rootView.status.kind != status.kind {
                    movingStatus.rootView = LiveUserMessageStatusGlyph(status: status)
                }
            } else {
                let host = NSHostingView(rootView: LiveUserMessageStatusGlyph(status: status))
                host.frame = messageStatusButton.bounds
                host.autoresizingMask = [.width, .height]
                messageStatusButton.addSubview(host)
                movingStatus = host
            }
            messageStatusButton.image = nil
        } else if let image = Self.statusImages.object(forKey: key) {
            messageStatusButton.image = image
        } else {
            let renderer = ImageRenderer(content: UserMessageStatusGlyph(status: status))
            renderer.scale = 3
            let image = renderer.nsImage
            if let image { Self.statusImages.setObject(image, forKey: key) }
            messageStatusButton.image = image
        }
        messageStatusButton.imagePosition = .imageOnly
        messageStatusButton.toolTip = messageStatusDetail
        messageStatusButton.setAccessibilityLabel(messageStatusDetail)
    }

    @objc private func showMessageStatusDetail() {
        guard !messageStatusDetail.isEmpty else { return }
        ConversationCardPanel().show(ScrollView {
            Text(messageStatusDetail).font(.system(size: 12)).textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading).padding(10)
        }.frame(width: 300, height: 90), at: messageStatusButton, above: true)
    }

    @objc private func forkMessage() {
        guard let forkItemID else { return }
        onAction?(.init(id: "fork:\(forkItemID)", label: L10n("Create Branch"), isDestructive: false,
                        kind: .forkMessage(itemID: forkItemID)))
    }

    @objc private func withdrawMessage() {
        guard let id = renderedRow?.withdrawableMessageID else { return }
        onAction?(.init(id: "withdraw:" + id, label: L10n("撤回"), isDestructive: false, kind: .withdrawMessage(messageID: id)))
    }

    @objc private func editWithdrawnMessage() {
        guard let id = renderedRow?.withdrawnMessageID else { return }
        onAction?(.init(id: "edit-withdrawn:" + id, label: L10n("编辑"), isDestructive: false, kind: .editWithdrawnMessage(messageID: id)))
    }

    @objc private func deleteUnreceivedMessage() {
        guard let id = deletableMessageID else { return }
        onAction?(.init(id: "delete:\(id)", label: L10n("删除"), isDestructive: true,
            kind: .deleteUnreceivedMessage(messageID: id)))
    }

    @objc private func cancelQueuedMessage() {
        guard let taskID = queuedMessageTaskID else { return }
        onAction?(.init(id: "cancel-queued:\(taskID)", label: L10n("Cancel"),
                        isDestructive: true, kind: .cancelQueuedMessage(taskID: taskID)))
    }

    private func configureContextMenu() {
        guard representedProcessRow == nil else {
            self.menu = nil
            cardView.menu = nil
            label.cardContextMenu = nil
            label.endTextSelection()
            setAccessibilityCustomActions([])
            return
        }
        let menu = NSMenu()
        if renderedRow?.withdrawableMessageID != nil {
            let withdraw = NSMenuItem(title: L10n("撤回"), action: #selector(withdrawMessage), keyEquivalent: "")
            withdraw.target = self
            withdraw.identifier = NSUserInterfaceItemIdentifier("chat.timeline.context.withdraw")
            menu.addItem(withdraw)
        }
        if !contextTimestamp.isEmpty {
            let timestamp = NSMenuItem(title: L10nFormat("Time: %@", contextTimestamp), action: nil, keyEquivalent: "")
            timestamp.image = NSImage(systemSymbolName: "clock", accessibilityDescription: nil)
            timestamp.isEnabled = false
            timestamp.identifier = NSUserInterfaceItemIdentifier("chat.timeline.context.timestamp")
            menu.addItem(timestamp)
        }
        let hasCopy = renderedRow?.canCopyMessage == true
        if !menu.items.isEmpty { menu.addItem(.separator()) }
        if hasCopy {
            let copy = NSMenuItem(title: L10n("Copy Message"), action: #selector(copyText), keyEquivalent: "")
            copy.target = self
            copy.image = NSImage(systemSymbolName: "doc.on.doc", accessibilityDescription: nil)
            copy.identifier = NSUserInterfaceItemIdentifier("chat.timeline.context.copy")
            menu.addItem(copy)
        }
        if forkItemID != nil {
            let fork = NSMenuItem(title: L10n("Create Branch"), action: #selector(forkMessage), keyEquivalent: "")
            fork.target = self
            fork.image = NSImage(systemSymbolName: "arrow.triangle.branch", accessibilityDescription: nil)
            fork.identifier = NSUserInterfaceItemIdentifier("chat.timeline.context.fork")
            menu.addItem(fork)
        } else if let forkUnavailableReason {
            let fork = NSMenuItem(title: L10n("Create Branch"), action: nil, keyEquivalent: "")
            fork.image = NSImage(systemSymbolName: "arrow.triangle.branch", accessibilityDescription: nil)
            fork.isEnabled = false
            fork.identifier = NSUserInterfaceItemIdentifier("chat.timeline.context.fork")
            menu.addItem(fork)
            let reason = NSMenuItem(title: forkUnavailableReason, action: nil, keyEquivalent: "")
            reason.isEnabled = false
            reason.indentationLevel = 1
            reason.identifier = NSUserInterfaceItemIdentifier("chat.timeline.context.fork-reason")
            menu.addItem(reason)
        }
        self.menu = menu.items.isEmpty ? nil : menu
        cardView.menu = self.menu
        label.cardContextMenu = self.menu
        var accessibilityActions: [NSAccessibilityCustomAction] = []
        if hasCopy {
            accessibilityActions.append(NSAccessibilityCustomAction(
                name: L10n("Copy Message"), target: self, selector: #selector(copyText)
            ))
        }
        accessibilityActions.append(NSAccessibilityCustomAction(
            name: L10n("Select Text"), target: self, selector: #selector(selectText)
        ))
        if forkItemID != nil {
            accessibilityActions.append(NSAccessibilityCustomAction(
                name: L10n("Create Branch"), target: self, selector: #selector(forkMessage)
            ))
        }
        if renderedRow?.withdrawableMessageID != nil {
            accessibilityActions.append(NSAccessibilityCustomAction(name: L10n("撤回"), target: self, selector: #selector(withdrawMessage)))
        }
        setAccessibilityCustomActions(accessibilityActions)
    }

    @objc private func selectText() {
        label.beginTextSelection()
    }

    @objc private func toggleDisclosure() {
        guard let expandableTurnId else { return }
        onToggleExpansion?(expandableTurnId)
    }

    @objc private func copyText() {
        guard let renderedRow else { return }
        MessageClipboard.copy(renderedRow)
    }

    @objc private func performTimelineAction(_ sender: NSButton) {
        guard timelineActions.indices.contains(sender.tag) else { return }
        onAction?(timelineActions[sender.tag])
    }
}

private final class NativeImageGalleryCanvas: NSView {
    override var isFlipped: Bool { true }
}

private enum NativeTimelineCardPalette {
    static let secondaryText = NSColor.labelColor
    static let mutedText = NSColor.secondaryLabelColor
    static let userText = MessageTextCardPalette.userNativeForeground
    static let agentText = NSColor.labelColor
    static let collaborationText = NSColor.labelColor
    static let userBackground = MessageTextCardPalette.userNativeBackground
    static let agentBackground = NSColor(calibratedRed: 0.952, green: 0.961, blue: 0.941, alpha: 1)
    static let userBorder = NSColor(calibratedRed: 0.45, green: 0.58, blue: 0.76, alpha: 0.22)
}
