import SwiftUI
import CorptieConversation
import CorptieClientCore

/// Value-only identity; timeline rows never subscribe to the global Agent store.
struct MacReplyIdentityHeader: View {
    let identity: ConversationReplyIdentity
    var skin: ConversationSkin = .codexFlat
    var body: some View {
        HStack(spacing: 8) {
            RoleAvatarPicture(roleID: identity.roleID, path: identity.avatarPath, animates: false)
            .frame(width: ReplyIdentityLayout.avatarSize, height: ReplyIdentityLayout.avatarSize)
            .clipShape(Circle())
            .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(identity.name).font(WorkbenchTypography.font(for: .conversationMetadata))
                    .foregroundStyle(skin == .codexFlat ? Color.secondary : Color.primary).lineLimit(1)
                if let label = identity.providerLabel, !label.isEmpty {
                    ProviderBrandLabel(iconAsset: identity.providerIconAsset, label: label,
                        iconSize: 11, foreground: Color.secondary, showsLabel: false)
                        .accessibilityIdentifier("chat.timeline.reply-provider")
                }
            }
        }
        .frame(maxWidth: .infinity, minHeight: ReplyIdentityLayout.headerHeight, maxHeight: ReplyIdentityLayout.headerHeight, alignment: .leading)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("chat.timeline.reply-identity")
    }
}

/// Local pointer tracking redraws only the hovered native button.
final class ReplyActionIconButton: NSButton {
    private var pointerArea: NSTrackingArea?
    private var pointerInside = false
    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        guard pointerArea == nil else { return }
        let area = NSTrackingArea(rect: .zero,
            options: [.mouseEnteredAndExited, .activeInActiveApp, .inVisibleRect], owner: self)
        addTrackingArea(area)
        pointerArea = area
    }
    override func mouseEntered(with event: NSEvent) {
        guard isEnabled else { return }
        pointerInside = true
        contentTintColor = .labelColor
        needsDisplay = true
    }
    override func mouseExited(with event: NSEvent) { clearHover() }
    override var isEnabled: Bool {
        didSet { if !isEnabled { clearHover() } }
    }
    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window == nil { clearHover() }
    }
    override func draw(_ dirtyRect: NSRect) {
        if pointerInside && isEnabled {
            NSColor.labelColor.withAlphaComponent(0.12).setFill()
            NSBezierPath(roundedRect: bounds.insetBy(dx: 2, dy: 2), xRadius: 4, yRadius: 4).fill()
        }
        super.draw(dirtyRect)
    }
    private func clearHover() {
        pointerInside = false
        contentTintColor = .secondaryLabelColor
        needsDisplay = true
    }
}

final class MessageSourceBrainButton: NSButton {
    private var markers: [AppKitChatTimelineRow.MessageMemoryBadge] = []
    private var performAction: ((AppKitChatTimelineRow.Action) -> Void)?

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        target = self
        action = #selector(openSource)
        title = ""
        isBordered = false
        imagePosition = .imageOnly
        image = NSImage(systemSymbolName: "brain.head.profile", accessibilityDescription: nil)
        symbolConfiguration = .init(pointSize: 12, weight: .regular)
        contentTintColor = .controlAccentColor
        identifier = .init("chat.timeline.memory-marker")
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    func configure(_ markers: [AppKitChatTimelineRow.MessageMemoryBadge], action: @escaping (AppKitChatTimelineRow.Action) -> Void) {
        self.markers = markers
        performAction = markers.isEmpty ? nil : action
        isHidden = markers.isEmpty
        let label = L10nFormat("Related memories: %@", String(markers.reduce(0) { $0 + $1.count }))
        toolTip = label
        setAccessibilityLabel(label)
    }

    @objc private func openSource() {
        guard let first = markers.first else { return }
        if markers.count == 1 { performAction?(first.action); return }
        let menu = NSMenu()
        for (index, marker) in markers.enumerated() {
            let item = NSMenuItem(title: L10nFormat("Source message %@ · %@", String(index + 1), marker.action.label),
                                  action: #selector(openMenuSource(_:)), keyEquivalent: "")
            item.tag = index
            item.target = self
            menu.addItem(item)
        }
        menu.popUp(positioning: nil, at: .init(x: 0, y: bounds.height), in: self)
    }

    @objc private func openMenuSource(_ item: NSMenuItem) {
        if markers.indices.contains(item.tag) { performAction?(markers[item.tag].action) }
    }
}

/// Fixed native controls shared by both timeline renderers; no hover observation.
final class ReplyActionBar: NSStackView {
    private let copyButton = ReplyActionIconButton()
    private let timeButton = NSButton()
    private let branchButton = ReplyActionIconButton()
    private var memoryButton: MessageSourceBrainButton?
    private var copyMessage: () -> Void = {}
    private var copyIdentity: MessageTextSelectionIdentity?
    private var copyReset: Task<Void, Never>?
    private var branch: () -> Void = {}
    private var timestamp = ""

    /// Measure once with exactly the configuration used by the real copy button.
    static let leadingImageInset: CGFloat = {
        let button = ReplyActionIconButton(frame: NSRect(x: 0, y: 0, width: 22, height: 22))
        configureIcon(button, symbol: "doc.on.doc")
        return button.cell?.imageRect(forBounds: button.bounds).minX ?? 0
    }()

    private static func configureIcon(_ button: NSButton, symbol: String) {
        button.isBordered = false
        button.image = symbol.isEmpty ? nil : NSImage(systemSymbolName: symbol, accessibilityDescription: nil)
        button.imagePosition = .imageOnly
        button.symbolConfiguration = .init(pointSize: 12, weight: .regular)
        button.contentTintColor = .secondaryLabelColor
    }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        orientation = .horizontal
        alignment = .centerY
        spacing = 6
        identifier = .init("chat.timeline.reply-actions")
        for (button, symbol, name, selector) in [
            (copyButton, "doc.on.doc", "copy", #selector(copyReply)),
            (branchButton, "arrow.triangle.branch", "fork", #selector(createBranch)),
            (timeButton, "", "timestamp", #selector(copyTimestamp))
        ] {
            Self.configureIcon(button, symbol: symbol)
            button.identifier = .init("chat.timeline.reply-actions." + name)
            button.target = self
            button.action = selector
            addArrangedSubview(button)
            if button !== timeButton { button.widthAnchor.constraint(equalToConstant: 22).isActive = true }
            button.heightAnchor.constraint(equalToConstant: 22).isActive = true
        }
        timeButton.imagePosition = .noImage
        timeButton.font = .systemFont(ofSize: 10.5)
        timeButton.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        timeButton.cell?.lineBreakMode = .byTruncatingTail
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    static func width(for row: AppKitChatTimelineRow) -> CGFloat {
        let timestampWidth = ceil((row.contextTimestamp as NSString).size(withAttributes: [
            .font: NSFont.systemFont(ofSize: 10.5)
        ]).width) + 8
        return 56 + (row.contextTimestamp.isEmpty ? 0 : timestampWidth) + (row.memoryMarkers.isEmpty ? 0 : 28)
    }

    func configure(_ row: AppKitChatTimelineRow, fork: @escaping () -> Void) {
        let identity = MessageTextSelectionIdentity(sessionID: row.sessionID, rowID: row.id, itemID: row.resourceItemID)
        if copyIdentity != identity || !row.showsReplyActions {
            copyIdentity = row.showsReplyActions ? identity : nil
            if let reset = copyReset {
                reset.cancel()
                copyReset = nil
                setCopyIcon(false, animated: false)
            }
        }
        if row.showsReplyActions {
            copyMessage = { [weak self] in
                MessageClipboard.copy(row) { [weak self] in
                    guard let self, self.copyIdentity == identity, self.window != nil else { return }
                    self.showCopyConfirmation()
                }
            }
        } else {
            copyMessage = {}
        }
        branch = fork
        timestamp = row.contextTimestamp
        timeButton.title = timestamp
        copyButton.isEnabled = row.canCopyMessage
        copyButton.toolTip = L10n("Copy Message")
        timeButton.isHidden = timestamp.isEmpty
        timeButton.toolTip = L10nFormat("Time: %@", timestamp) + " · " + L10n("Copy")
        branchButton.isHidden = row.forkItemID == nil && row.forkUnavailableReason == nil
        branchButton.isEnabled = row.forkItemID != nil
        branchButton.toolTip = row.forkUnavailableReason ?? L10n("Create Branch")
        for button in [copyButton, timeButton, branchButton] { button.setAccessibilityLabel(button.toolTip) }
    }
    func configureMemories(_ row: AppKitChatTimelineRow, action: @escaping (AppKitChatTimelineRow.Action) -> Void) {
        let markers = row.nativeStyle == .agent && row.showsReplyActions ? row.memoryMarkers : []
        guard !markers.isEmpty || memoryButton != nil else { return }
        let button = memoryButton ?? MessageSourceBrainButton(frame: .zero)
        if memoryButton == nil {
            insertArrangedSubview(button, at: 2)
            button.widthAnchor.constraint(equalToConstant: 22).isActive = true
            button.heightAnchor.constraint(equalToConstant: 22).isActive = true
            memoryButton = button
        }
        button.configure(markers, action: action)
    }

    @objc private func copyReply() { copyMessage() }

    private func showCopyConfirmation() {
        if copyReset == nil { setCopyIcon(true, animated: true) }
        copyReset?.cancel()
        copyReset = Task { [weak self] in
            do { try await Task.sleep(for: .milliseconds(950)) } catch { return }
            self?.setCopyIcon(false, animated: true)
            self?.copyReset = nil
        }
    }

    private func setCopyIcon(_ confirmed: Bool, animated: Bool) {
        if animated, window?.isVisible == true, !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
            let fade = CATransition()
            fade.type = .fade
            fade.duration = 0.12
            copyButton.layer?.add(fade, forKey: "corptie.copy")
        } else {
            copyButton.layer?.removeAnimation(forKey: "corptie.copy")
        }
        copyButton.image = NSImage(systemSymbolName: confirmed ? "checkmark" : "doc.on.doc",
                                   accessibilityDescription: nil)
    }
    @objc private func copyTimestamp() {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(timestamp, forType: .string)
    }
    @objc private func createBranch() { branch() }
}

private struct ReplyActions: NSViewRepresentable {
    let row: AppKitChatTimelineRow
    let performAction: (AppKitChatTimelineRow.Action) -> Void
    func makeNSView(context: Context) -> ReplyActionBar { ReplyActionBar(frame: .zero) }
    func updateNSView(_ view: ReplyActionBar, context: Context) {
        view.configureMemories(row, action: performAction)
        view.configure(row, fork: {
            guard let itemID = row.forkItemID else { return }
            performAction(.init(id: "fork:" + itemID, label: L10n("Create Branch"),
                isDestructive: false, kind: .forkMessage(itemID: itemID)))
        })
    }
}

/// Production adapter: cached attributed content and the existing TextKit
/// selection/link view, with SDK-owned intrinsic card and row heights.
private struct MessageTextSelectionIdentity: Equatable {
    let sessionID: String?
    let rowID: String
    let itemID: String?
}
private struct MessageTextSelectionKey: EnvironmentKey {
    static let defaultValue: MessageTextSelectionIdentity? = nil
}
private struct MessageTextMenuKey: EnvironmentKey {
    static var defaultValue: NSMenu? { nil }
}
private extension EnvironmentValues {
    var messageTextContextMenu: NSMenu? {
        get { self[MessageTextMenuKey.self] }
        set { self[MessageTextMenuKey.self] = newValue }
    }
    var messageTextSelectionIdentity: MessageTextSelectionIdentity? {
        get { self[MessageTextSelectionKey.self] }
        set { self[MessageTextSelectionKey.self] = newValue }
    }
}

struct MacSharedMessageTextCard: View {
    static let estimatedHeight: CGFloat = 60
    var skin: ConversationSkin = .codexFlat
    let row: AppKitChatTimelineRow
    let layout: NativeTimelineLayoutCache.Layout
    var mountedLayout: MountedMessageLayout? = nil
    var processElapsedOverride: ProcessElapsedTime? = nil
    var baseDirectory: String?
    var copy: () -> Void = {}
    var toggle: () -> Void = {}
    var performAction: (AppKitChatTimelineRow.Action) -> Void = { _ in }
    var selectText: () -> Void = {}
    var contextMenu: NSMenu? = nil
    var onImageGeometryChanged: () -> Void = {}

    var presentedMessageStatus: UserMessageStatusPresentation? {
        row.nativeStyle == .user ? row.messageStatus : nil
    }

    static func supports(_ row: AppKitChatTimelineRow) -> Bool {
        row.interaction != nil || row.automationDisclosure != nil || row.failedSubmissionID != nil || row.withdrawnMessageID == nil && (row.voice != nil || row.messageHandlers?.isEmpty == false || row.phaseButtonLabel != nil || row.processStep != nil || row.isCoordinationCard || row.coordinationProgress != nil || row.scheduledTrigger != nil || row.hasInputCard || row.executionPlan != nil || supportsProcess(row) || (row.nativeStyle != .process && (!row.showsHeader || row.scheduledMessageSource != nil) && !row.isCollaboration
            && row.collaborationRoute == nil && row.processCount == nil && row.expandableTurnId == nil
            && (row.actions.allSatisfy { switch $0.kind { case .locateMessage, .sendMessage: return true; default: return false } } || (row.nativeStyle == .agent
                && (row.nativeText.contains("```corptie-chart") || row.nativeText.contains("|"))))
            && !row.showsCollaborationSentStatus
            && (row.images.isEmpty || row.nativeStyle == .user || row.nativeStyle == .agent)
            && row.rawStatusText.isEmpty))
    }

    static func supportsProcess(_ row: AppKitChatTimelineRow) -> Bool {
        row.nativeStyle == .process && row.processCount != nil
            && !row.isCollaboration && row.collaborationRoute == nil
            && row.actions.isEmpty && row.images.isEmpty && !row.showsCollaborationSentStatus
    }

    var body: some View {
        let layout = mountedLayout?.value ?? self.layout
        VStack(spacing: 0) {
            if layout.timeSeparatorHeight > 0, let timeSeparatorText = row.timeSeparatorText {
                Text(timeSeparatorText)
                    .font(.system(size: 10.5, weight: .medium))
                    .foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, minHeight: 28, maxHeight: 28)
                    .accessibilityLabel(L10nFormat("Time: %@", timeSeparatorText))
                    .accessibilityIdentifier("chat.timeline.time-separator")
            }
            if let identity = row.replyIdentity {
                MacReplyIdentityHeader(identity: identity, skin: skin)
                    .padding(.horizontal, ReplyLeadingLayout.contentLeading)
                    .padding(.top, ReplyIdentityLayout.topSpacing + MessageCardMetrics.rowInset)
                    .padding(.bottom, ReplyIdentityLayout.bottomSpacing)
            }
            Group {
                if layout.awaitingBody && row.images.isEmpty && row.voice == nil {
                    // Reuse the initial page estimate until TextKit returns.
                    // A collapsed empty card would mount dozens of extra rows.
                    Color.clear.frame(width: layout.cardWidth, height: Self.estimatedHeight)
                        .accessibilityHidden(true)
                } else if let title = row.phaseButtonLabel {
                    ExecutionPhaseButton(title, expanded: row.isExpanded, action: toggle)
                        .padding(.leading, row.isNestedCall ? 16 : 0)
                        .frame(width: layout.cardWidth, alignment: .leading)
                } else if let step = row.processStep, ExecutionToolFields.supports(step) {
                    ExecutionToolFields(step: step)
                        .padding(.leading, row.isNestedCall ? 42 : 22)
                        .frame(width: layout.cardWidth, alignment: .leading)
                } else if row.processStep != nil, let block = layout.processBlocks.first {
                    MacProcessBlockView(block: block, cardWidth: layout.cardWidth, baseDirectory: baseDirectory)
                }
                else if let event = row.coordinationEvent {
                    MacCoordinationSummaryCard(event: event, text: row.nativeText,
                        expanded: row.isExpanded, occurredAt: row.messageDate, toggle: toggle,
                        dismiss: {
                            performAction(.init(id: "dismiss-delivery-notice", label: L10n("关闭交付通知"),
                                isDestructive: false, kind: .dismissDeliveryNotice(rowID: row.id)))
                        })
                        .frame(width: layout.cardWidth, alignment: .leading)
                }
                else if let progress = row.coordinationProgress {
                    MacCoordinationProgressCard(sessionID: row.sessionID, progress: progress)
                }
                else if let disclosure = row.automationDisclosure {
                    ConversationAutomationDisclosure(row: disclosure.control, laneWidth: layout.cardWidth, toggle: toggle)
                        .environment(\.locale, AppLanguageController.shared.locale)
                        .frame(width: layout.cardWidth, alignment: .leading)
                }
                else if let trigger = row.scheduledTrigger, let receipt = trigger.receipt {
                    ConversationAutomationReceiptCard(receipt, messageExpanded: Binding(
                        get: { trigger.isExpanded }, set: { _ in toggle() }))
                        .id(row.id)
                        .environment(\.locale, AppLanguageController.shared.locale)
                        .frame(width: layout.cardWidth, alignment: .leading)
                        .accessibilityIdentifier("chat.timeline.scheduled-task")
                }
                else if let trigger = row.scheduledTrigger {
                    MacScheduledTriggerCard(trigger: trigger, title: row.title, metadata: row.metadata,
                        cardWidth: layout.cardWidth,
                        text: layout.attributedText,
                        triggerText: layout.triggerText,
                        triggerCanExpand: layout.triggerCanExpand, baseDirectory: baseDirectory, toggle: toggle)
                }
                else if let approval = row.approval {
                    ConversationInlineApproval(title: row.title, text: row.nativeText, status: approval.status,
                                               options: approval.options) { optionID in
                        guard let sessionID = row.sessionID else {
                            throw BackendError.message("会话不可用，无法提交选择。")
                        }
                        try await BackendClient.shared.sessionChoiceController.respondToApproval(
                            sessionID: sessionID, itemID: approval.itemID, optionID: optionID)
                    }
                    .id(row.id)
                    .accessibilityActions { Button(L10n("Copy Message"), action: copy) }
                    .padding(14)
                    .frame(width: layout.cardWidth, alignment: .topLeading)
                    .conversationInputCardSurface()
                }
                else if let input = row.userInput {
                    MacUserInputCard(request: input, status: row.userInputStatus, sessionID: row.sessionID,
                        itemID: row.userInputItemID, cardWidth: layout.cardWidth, copy: copy)
                        .id(row.id)
                }
                else if let plan = row.executionPlan {
                    MacExecutionPlanCard(plan: plan, sessionID: row.sessionID, cardWidth: layout.cardWidth,
                        expanded: row.isExpanded, toggle: toggle, copy: copy)
                        .environment(\.locale, AppLanguageController.shared.locale)
                }
                else if row.nativeStyle == .process {
                    MacProcessCardRegion(row: row, elapsedOverride: processElapsedOverride,
                        blocks: layout.processBlocks, text: layout.attributedText,
                        rawStatusText: layout.rawStatusText, cardWidth: layout.cardWidth,
                        baseDirectory: baseDirectory, toggle: row.expandableTurnId == nil ? nil : toggle)
                        .environment(\.locale, AppLanguageController.shared.locale)
                }
                else {
                    MacOrdinaryMessageCardRegion(messageID: row.id, sessionID: row.sessionID, style: row.nativeStyle,
                        isCommentary: row.isCommentary, isStreamingReply: row.isStreamingReply, surfaceRole: row.contentSurfaceRole,
                        contentTopInset: row.contentTopInset,
                        cardWidth: layout.cardWidth, text: layout.attributedText, textHeight: layout.textHeight, blocks: layout.richBlocks,
                        chartPlots: layout.chartPlots, heldTableWidth: layout.heldTableWidth,
                        imageLayout: layout.imageLayout, images: row.images, actions: row.actions,
                        memoryMarkers: row.showsReplyActions && row.nativeStyle == .agent ? [] : row.memoryMarkers,
                        source: row.scheduledMessageSource, handlers: row.messageHandlers, voice: row.voice,
                        canCopy: row.canCopyMessage,
                        forkItemID: row.forkItemID, scrollsUserContent: layout.scrollsUserContent,
                        resend: row.failedSubmissionID.flatMap { messageID in row.sessionID.map { sessionID in
                            { () -> Void in Task { await BackendClient.shared.messageController.resend(sessionID: sessionID, messageID: messageID) } }
                        } }, presentedMessageStatus: presentedMessageStatus, baseDirectory: baseDirectory,
                        copy: copy, performAction: performAction, selectText: selectText,
                        contextMenu: contextMenu, onImageGeometryChanged: onImageGeometryChanged,
                        resizeBinding: mountedLayout)
                }
            }
            .overlay(alignment: .leading) {
                if row.isNestedCall {
                    Rectangle().fill(Color.secondary.opacity(0.25))
                        .frame(width: 1).padding(.leading, 7).allowsHitTesting(false)
                }
            }
            .frame(minWidth: layout.canClipTableToLane ? 0 : nil, maxWidth: .infinity, maxHeight: nil,
                alignment: row.nativeStyle == .user ? .topTrailing : .topLeading)
            .padding(.leading, ReplyLeadingLayout.cardLeading(for: row, skin: skin))
            .padding(.trailing, row.nativeStyle == .user ? ReplyLeadingLayout.contentLeading : 2)
            .padding(.top, row.replyIdentity != nil ? 0 : row.topRowInset)
            .padding(.bottom, row.showsReplyActions ? MessageCardMetrics.rowInset : row.bottomRowInset)
            if let interaction = row.interaction, let messageID = row.interactionSourceID, let session = row.sessionID {
                ConversationInteractionCard(messageID:messageID, definition:interaction, resized:onImageGeometryChanged) {
                    try await DesktopSessionSync.interactionEndpoint(for:session)
                }
                .frame(width:layout.cardWidth)
                .frame(maxWidth:.infinity,alignment:.leading)
                .padding(.leading,ReplyLeadingLayout.cardLeading(for:row,skin:skin))
                .padding(.bottom,6)
                .id(session + messageID + interaction.definitionKey)
            }
            if row.showsReplyActions {
                ReplyActions(row: row, performAction: performAction)
                    .frame(width: min(ReplyActionBar.width(for: row), layout.cardWidth - 4), height: 22)
                    .frame(maxWidth: .infinity, minHeight: 26, maxHeight: 26, alignment: .topLeading)
                    .padding(.leading, ReplyLeadingLayout.cardLeading(for: row, skin: skin) + MessageCardMetrics.contentInset - ReplyActionBar.leadingImageInset)
                    .padding(.bottom, row.bottomRowInset - MessageCardMetrics.rowInset)
            }
        }
        .frame(height: layout.awaitingBody && layout.cardHeight > 0 ? layout.cardHeight : nil, alignment: .top)
        .environment(\.conversationSkin, skin)
        .environment(\.messageTextSelectionIdentity, MessageTextSelectionIdentity(
            sessionID: row.sessionID, rowID: row.id, itemID: row.resourceItemID))
        .environment(\.messageTextContextMenu, contextMenu)
    }

}

private struct MacOrdinaryMessageCardRegion: View {
    let messageID: String
    let sessionID: String?
    let style: AppKitChatTimelineRow.NativeStyle
    let isCommentary: Bool
    let isStreamingReply: Bool
    let surfaceRole: ConversationSurfaceRole
    let contentTopInset: CGFloat
    let cardWidth: CGFloat
    let text: NSAttributedString
    let textHeight: CGFloat
    let blocks: [NativeTimelineLayoutCache.Layout.RichBlock]
    let chartPlots: [String: ConversationChartPlot]
    let heldTableWidth: CGFloat?
    let imageLayout: MessageImageGalleryLayout.Layout
    let images: [ChatTimelineImage]
    let actions: [AppKitChatTimelineRow.Action]
    let memoryMarkers: [AppKitChatTimelineRow.MessageMemoryBadge]
    let source: String?
    let handlers: [MessageHandler]?
    let voice: (itemID: String, attachments: [ClientVoiceAttachment])?
    let canCopy: Bool
    let forkItemID: String?
    let scrollsUserContent: Bool
    let resend: (() -> Void)?
    let presentedMessageStatus: UserMessageStatusPresentation?
    let baseDirectory: String?
    let copy: () -> Void
    let performAction: (AppKitChatTimelineRow.Action) -> Void
    let selectText: () -> Void
    let contextMenu: NSMenu?
    let onImageGeometryChanged: () -> Void
    let resizeBinding: MountedMessageLayout?

    var body: some View {
        if style == .user && !memoryMarkers.isEmpty {
            contentCard.overlay(alignment: .topTrailing) {
                memoryMarkerControl.padding(.trailing, MessageCardMetrics.contentInset).padding(.top, 4)
            }
        } else { contentCard }
    }

    private var contentCard: some View {
        let reply = actions.first.flatMap { action -> AppKitChatTimelineRow.Action? in
            if case .locateMessage = action.kind { return action }
            return nil
        }
        let remaining = actions.dropFirst(reply == nil ? 0 : 1)
        return ConversationOrdinaryMessageCard(id: messageID, fromUser: style == .user, commentary: isCommentary,
            width: cardWidth, status: presentedMessageStatus, resend: resend, surface: surfaceRole, scrollsContent: scrollsUserContent,
            topInset: contentTopInset + (style == .user && !memoryMarkers.isEmpty ? AppKitChatTimelineRow.memoryMarkerInset : 0),
            source: source, copy: copy) {
            if let reply { ConversationMessageReplySummary(label: reply.label) { performAction(reply) } }
        } images: {
            if !images.isEmpty {
                MacMessageAttachmentStrip(sessionID: sessionID, images: images, layout: imageLayout, geometryChanged: onImageGeometryChanged)
            }
        } prose: { _ in
            if let voice, let sessionID {
                ConversationVoiceAttachments(sessionID: sessionID, clips: voice.attachments) { index, clip in
                    let route = try await DesktopSessionSync.route(sessionID)
                    return try await ClientSessionAPI(transport: route.transport).voice(sessionId: route.owner, itemId: voice.itemID, index: index, attachment: clip)
                }
                .id([sessionID, voice.itemID])
            }
            MacMessageProseRegion(text: text, textHeight: textHeight, blocks: blocks, chartPlots: chartPlots, animatesAppend: isStreamingReply,
                width: cardWidth - ChatBubbleWidthPolicy.horizontalPadding, heldTableWidth: heldTableWidth,
                baseDirectory: baseDirectory, contextMenu: contextMenu,
                resizeBinding: !isStreamingReply && !scrollsUserContent && blocks.isEmpty &&
                    images.isEmpty && voice == nil && handlers?.isEmpty != false && actions.isEmpty &&
                    source == nil ? resizeBinding : nil)
                .fixedSize(horizontal: false, vertical: true)
                // Configure the overflow scroller inside a tall card. A
                // probe outside the card can only see the whole timeline.
                .background { if style == .user { ConsoleOverlayScroller() } }
        } handlers: {
                if let handlers, !handlers.isEmpty {
                    MessageHandlerControl(handlers: handlers) { handler in
                        guard let id = handler.sessionId else { return }
                        if let job = handler.decisionJobId {
                            AppDelegate.shared?.openProcessing(session: id, message: handler.decisionMessageId,
                                title: handler.title, reason: handler.reason ?? "", jobID: job, sourceSessionID: sessionID)
                        } else if let destination = AppStateStore.shared.deviceProjects.presentationID(id, from: sessionID) {
                            AppTabRouter.shared.openSession(destination, source: .userSelection)
                        }
                    }
                }
        } resources: {
            if style != .user && !memoryMarkers.isEmpty { memoryMarkerControl }
        } actions: {
                if !remaining.isEmpty {
                    ConversationMessageActions(remaining, label: \.label, destructive: \.isDestructive,
                        identifier: { "chat.timeline.action." + $0.id }, perform: performAction)
                    .frame(width: cardWidth - 20, height: 30, alignment: .leading)
                    .padding(.top, 4)
                }
        }
        .accessibilityActions {
            if canCopy {
                Button(L10n("Copy Message"), action: copy)
            }
            if let itemID = forkItemID {
                Button(L10n("Create Branch")) {
                    performAction(.init(id: "fork:\(itemID)", label: L10n("Create Branch"),
                                        isDestructive: false, kind: .forkMessage(itemID: itemID)))
                }
            }
            Button(L10n("Select Text"), action: selectText)
        }
    }

    @ViewBuilder private var memoryMarkerControl: some View {
        if let marker = memoryMarkers.first {
            let count = memoryMarkers.reduce(0) { $0 + $1.count }
            let label = L10nFormat("Related memories: %@", String(count))
            Group {
                if memoryMarkers.count == 1 {
                    Button { performAction(marker.action) } label: {
                        Image(systemName: "brain.head.profile")
                    }
                    .buttonStyle(.corptieInline)
                } else {
                    Menu {
                        ForEach(Array(memoryMarkers.enumerated()), id: \.element.itemID) { index, item in
                            Button(L10nFormat("Source message %@ · %@", String(index + 1), item.action.label)) {
                                performAction(item.action)
                            }
                        }
                    } label: { Image(systemName: "brain.head.profile") }
                    .corptieIconMenuStyle()
                    .fixedSize()
                }
            }
            .font(.system(size: 11, weight: .medium))
            .foregroundStyle(Color.accentColor)
            .frame(height: AppKitChatTimelineRow.memoryMarkerInset)
            .help(label)
            .accessibilityLabel(label)
            .accessibilityIdentifier("chat.timeline.memory-marker")
        }
    }

}

private struct MacMessageAttachmentStrip: View {
    let sessionID: String?
    let images: [ChatTimelineImage]
    let layout: MessageImageGalleryLayout.Layout
    let geometryChanged: () -> Void

    var body: some View {
        ZStack(alignment: .topLeading) {
            ForEach(Array(layout.frames.enumerated()), id: \.offset) { index, frame in
                MacMessageImageThumbnail(displayURL: images[index].displayURL,
                    pin: images[index].pin,
                    initialGeometry: images[index].geometry, index: index,
                    size: frame.size, fits: true,
                    extraCount: index == 3 ? max(0, images.count - 4) : 0,
                    open: { ChatImageGalleryViewer.shared.show(images, selected: index, sessionID: sessionID) },
                    geometryChanged: geometryChanged)
                    .offset(x: frame.minX, y: frame.minY)
            }
        }
        .frame(width: layout.size.width, height: layout.size.height, alignment: .topLeading)
    }
}

private struct MacScheduledTriggerCard: View {
    let trigger: ScheduledTriggerPresentation
    let title: String
    let metadata: String
    let cardWidth: CGFloat
    let text: NSAttributedString
    let triggerText: NSAttributedString?
    let triggerCanExpand: Bool
    let baseDirectory: String?
    let toggle: () -> Void

    var body: some View {
        let width = cardWidth - 20
        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Text(title).font(.system(size: 13, weight: .bold)).lineLimit(1).layoutPriority(1)
                Spacer(minLength: 0)
                Text(metadata).font(.system(size: 10, weight: .semibold)).foregroundStyle(.secondary).lineLimit(1)
            }
            .frame(height: 16)
            if text.length > 0 {
                MeasuredMessageText(text: text,
                    size: nil, baseDirectory: baseDirectory)
                    .frame(width: width, height: nil)
            }
            if !trigger.text.isEmpty, let message = triggerText {
                Text(L10n("触发消息")).font(.system(size: 11, weight: .bold)).frame(minHeight: 14)
                MeasuredMessageText(text: message, size: nil,
                    baseDirectory: baseDirectory, maximumLines: trigger.isExpanded ? 0 : 3)
                    .frame(width: width, height: nil)
                if triggerCanExpand {
                    Button(L10n(trigger.isExpanded ? "收起消息" : "展开消息"), action: toggle)
                    .buttonStyle(.corptieInline).font(.system(size: 11, weight: .semibold)).foregroundStyle(.tint)
                    .frame(height: 20)
                    .accessibilityIdentifier("chat.timeline.scheduled-trigger-toggle")
                }
            }
        }
        .frame(width: width, alignment: .leading)
        .padding(10)
        .frame(width: cardWidth, height: nil, alignment: .topLeading)
        .modifier(ConversationContentSurface(cornerRadius: 14,
            tint: Color(nsColor: MessageTextCardPalette.agentNativeBackground),
            fallback: Color(nsColor: MessageTextCardPalette.agentNativeBackground),
            isMessage: true, role: .interaction))
        .accessibilityIdentifier("chat.timeline.scheduled-task")
    }
}

private struct MacUserInputCard: View {
    let request: ConversationUserInput
    let status: String?
    let sessionID: String?
    let itemID: String?
    let cardWidth: CGFloat
    let copy: () -> Void

    var body: some View {
        ConversationInlineUserInput(request: request, status: status) { answers, action in
            guard let sessionID = sessionID else {
                throw BackendError.message("会话不可用，无法提交答案。")
            }
            guard let itemID = itemID else {
                throw BackendError.message("问题标识不可用，无法提交答案。")
            }
            try await BackendClient.shared.respondToUserInput(
                sessionID: sessionID, itemID: itemID, answers: answers, action: action)
        }
        .accessibilityActions {
            Button(L10n("Copy Message"), action: copy)
        }
        .padding(14)
        .frame(width: cardWidth, alignment: .topLeading)
        .conversationInputCardSurface()
    }
}

private struct MacExecutionPlanCard: View {
    let plan: ConversationExecutionPlan
    let sessionID: String?
    let cardWidth: CGFloat
    let expanded: Bool
    let toggle: () -> Void
    let copy: () -> Void

    var body: some View {
        Group {
            if plan.isExecutionChecklist {
                let session = sessionID.flatMap { BackendClient.shared.appState.session($0) }
                let owner = session?.logicalSessionId ?? session?.external?.logicalSessionId ?? sessionID
                let checklistOwner = owner.flatMap { ClientWorkspaceScope.parse($0)?.resource } ?? owner
                DesktopExecutionChecklistContent(plan: plan, workerSessionID: session?.workerSessionId, columns: TaskExecutionChecklist.columns(for: cardWidth - 28),
                    canEdit: session?.isCoordinationShadow == false && session?.archived != true
                        && plan.closed != true && plan.logicalSessionId == checklistOwner,
                    isExpanded: expanded, onToggleExpansion: toggle,
                    observesAssignments: plan.closed != true && plan.logicalSessionId == checklistOwner, target: owner)
            } else {
                IntrinsicCappedContent(maximumHeight: 300, content: ExecutionPlanChecklist(plan: plan))
            }
        }
            .accessibilityActions {
                Button(L10n("Copy Message"), action: copy)
            }
            .padding(14)
            .frame(width: cardWidth, alignment: .topLeading)
            .modifier(ConversationSkinSurface(role: .plan, radius: 14,
                legacyFill: Color.secondary.opacity(0.06)))
    }
}

private struct MacProcessCardRegion: View {
    let row: AppKitChatTimelineRow
    let elapsedOverride: ProcessElapsedTime?
    let blocks: [NativeTimelineLayoutCache.Layout.ProcessBlock]
    let text: NSAttributedString
    let rawStatusText: NSAttributedString?
    let cardWidth: CGFloat
    let baseDirectory: String?
    let toggle: (() -> Void)?

    var body: some View {
        if row.isExpanded {
            card.frame(width: cardWidth, alignment: .topLeading)
        } else {
            ProcessCardLayout(expanded: false, laneWidth: cardWidth) { card }
        }
    }

    private var card: some View {
        ProcessCard(presentation: row.processPresentation, phases: row.processPhases,
                    languageCode: row.processLanguageCode ?? AppLanguageController.shared.languageCode,
                    layout: row.processLayout, steps: row.processSteps,
                    failureDetail: row.processFailureDetail, elapsedOverride: elapsedOverride,
                    expanded: row.isExpanded, progressLabel: row.processPlanProgressLabel, toggle: toggle) {
            if !row.hasVirtualProcessChildren || rawStatusText != nil {
                VStack(alignment: .leading, spacing: 8) {
                    if blocks.isEmpty && !row.hasVirtualProcessChildren {
                        MeasuredMessageText(text: text,
                            size: nil,
                            baseDirectory: baseDirectory)
                            .frame(width: cardWidth - 20, height: nil)
                    } else {
                        VStack(alignment: .leading, spacing: 6) {
                            ForEach(blocks, id: \.step.id) { block in
                                MacProcessBlockView(block: block, cardWidth: cardWidth,
                                                    baseDirectory: baseDirectory)
                            }
                        }
                        .frame(width: cardWidth - 20, height: nil,
                               alignment: .topLeading)
                    }
                    if let rawStatusText, rawStatusText.length > 0 {
                        IntrinsicCappedContent(maximumHeight: 160, content:
                            MeasuredMessageText(text: rawStatusText, identifier: .init("chat.timeline.raw-status"))
                                .padding(4))
                            .frame(width: cardWidth - 20).frame(minHeight: 48)
                            .background(Color.black.opacity(0.035), in: RoundedRectangle(cornerRadius: 6))
                    }
                }
            }
        }
    }
}

/// Receives cached rendering inputs only; it never parses Markdown or measures text.
private struct MacMessageProseRegion: View {
    @Environment(\.messageTextSelectionIdentity) private var selectionIdentity
    let text: NSAttributedString
    let textHeight: CGFloat
    let blocks: [NativeTimelineLayoutCache.Layout.RichBlock]
    let chartPlots: [String: ConversationChartPlot]
    let animatesAppend: Bool
    let width: CGFloat
    let heldTableWidth: CGFloat?
    let baseDirectory: String?
    let contextMenu: NSMenu?
    let resizeBinding: MountedMessageLayout?

    private func prose(_ text: NSAttributedString, height: CGFloat, animate: Bool) -> some View {
        // prepareResize measures at a minimum width of 20. Only pin a height
        // when it describes this exact frame. Zero means SDK sizing is needed.
        let size = width >= 20 && width.isFinite && height > 0 && height.isFinite
            ? CGSize(width: width, height: height) : nil
        return MeasuredMessageText(text: text, size: size, baseDirectory: baseDirectory,
            contextMenu: contextMenu, animatesAppend: animate, resizeBinding: resizeBinding)
            .frame(width: width, height: size?.height)
    }

    var body: some View {
        if blocks.isEmpty && (text.length > 0) {
            prose(text, height: textHeight, animate: animatesAppend)
        } else if !blocks.isEmpty {
            VStack(alignment: .leading, spacing: 0) {
                ForEach(blocks, id: \.id) { block in
                    switch block {
                    case .markdown(_, let text, let height):
                        prose(text, height: height, animate: animatesAppend && block.id == blocks.last?.id)
                    case .chart(_, let spec, _):
                        ConversationChartView(spec: spec, plot: chartPlots[block.id])
                            .frame(width: width,
                                   height: nil)
                    case .table(_, let table, let tableLayout):
                        // Keep the native scroller as well as the text views
                        // at their settled size. Only this outer clip moves.
                        let viewport = max(20, floor(width))
                        ConversationMarkdownTableView(table: table, layout: tableLayout,
                            viewportWidth: heldTableWidth ?? viewport,
                            openLink: { _ = MessageLinkOpener.handle($0, baseDirectory: baseDirectory, sourceSessionID: selectionIdentity?.sessionID, sourceItemID: selectionIdentity?.itemID) })
                            .frame(width: viewport, height: tableLayout.height, alignment: .topLeading)
                            .clipped()
                            .contentShape(Rectangle())
                    }
                }
            }
            .frame(width: width, height: nil,
                   alignment: .topLeading)
        }
    }
}

private struct MessageImageLoadKey: Equatable {
    let url: URL?
    let pin: ClientMessageImageResource.Pin?
}

private struct MacMessageImageThumbnail: View {
    let displayURL: URL?
    let pin: ClientMessageImageResource.Pin?
    let initialGeometry: MessageImageGeometry?
    let index: Int
    let size: CGSize
    let fits: Bool
    let extraCount: Int
    let open: () -> Void
    let geometryChanged: () -> Void
    @State private var loadedImage: NSImage?
    @State private var loadFailed = false
    @State private var requestID = UUID()

    var body: some View {
        Button(action: open) {
            MessageImageThumbnail(state: loadedImage.map { .loaded(Image(nsImage: $0)) } ?? (loadFailed ? .missing : .loading),
                index: index, size: size, fits: fits, extraCount: extraCount)
        }
        .buttonStyle(.corptieContainer)
        .help(L10n("打开图片"))
        .accessibilityLabel(L10nFormat("附加图片 %lld", index + 1))
        .task(id: MessageImageLoadKey(url: displayURL, pin: pin)) {
            let request = UUID()
            requestID = request
            let oldGeometry = displayURL.flatMap { ChatTimelineImageLoader.shared.geometry(for: $0) } ?? initialGeometry
            loadedImage = nil
            loadFailed = false
            guard let url = displayURL else {
                loadFailed = true
                return
            }
            ChatTimelineImageLoader.shared.load(url, pin: pin) { image in
                guard requestID == request else { return }
                loadedImage = image
                loadFailed = image == nil
                if oldGeometry != (ChatTimelineImageLoader.shared.geometry(for: url) ?? initialGeometry) { geometryChanged() }
            }
        }
        .onDisappear { requestID = UUID() }
    }

}

private struct MacProcessBlockView: View {
    let block: NativeTimelineLayoutCache.Layout.ProcessBlock
    let cardWidth: CGFloat
    let baseDirectory: String?
    var body: some View {
        ExecutionStepCard(step: block.step, isCommentary: block.step.isCommentary, structuredPresentation: block.structured,
                          hasOverflow: block.hasOverflow) {
            MeasuredMessageText(text: block.attributedText, size: nil, baseDirectory: baseDirectory)
        }
        .frame(width: max(1, cardWidth - 20), alignment: .leading)
    }
}

enum TimelineCellReflow {
    case unchanged, widthOnly, resized, needsContent
}

@MainActor
protocol AppKitChatRowRendering: AnyObject {
    var onImageGeometryChanged: (() -> Void)? { get set }
    func updateAppearance(skin: ConversationSkin)
    func updateCallbacks(onToggleExpansion: @escaping (String) -> Void,
                         onAction: @escaping (AppKitChatTimelineRow.Action) -> Void)
    func updateLinkContext(baseDirectory: String?)
    func setContent(_ row: AppKitChatTimelineRow, availableWidth: CGFloat, baseDirectory: String?,
                    onToggleExpansion: @escaping (String) -> Void,
                    onAction: @escaping (AppKitChatTimelineRow.Action) -> Void)
    func reflow(_ row: AppKitChatTimelineRow, availableWidth: CGFloat) -> TimelineCellReflow
    func refreshProcessElapsed(now: Date)
    /// Drop the SwiftUI hosting tree and the row-bound callbacks of a cell
    /// that has left both the reuse cache and the view hierarchy. Evicted
    /// offscreen cells otherwise keep an NSHostingView, its constraints, its
    /// KVO dependencies and an AttributeGraph subgraph reachable forever.
    func releaseRenderingResources()
}

extension AppKitChatRowRendering {
    @discardableResult
    func updateLayoutIfContentUnchanged(_ row: AppKitChatTimelineRow, availableWidth: CGFloat) -> Bool {
        reflow(row, availableWidth: availableWidth) != .needsContent
    }

    func releaseRenderingResources() {}
}

@Observable @MainActor
final class MountedMessageLayout {
    @ObservationIgnored weak var proseHost: ProseResizeHost?
    @ObservationIgnored weak var proseView: NativeTimelineTextView?
    // The first layout is sized by SwiftUI before we have a worker result.
    // Keep its reply without invalidating the hosting tree during measurement.
    @ObservationIgnored var nativeProse: (text: NSAttributedString, size: CGSize)?
    @ObservationIgnored var allowsProsePreview = false
    var value: NativeTimelineLayoutCache.Layout?
}

/// Indices in the window's batch, scoped to this content and card width.
struct MessageResizePlan {
    let generation: UInt64
    let cardWidth: CGFloat
    var baseline: CGSize?
    var hasStableBody = false
    var prose: Int?
    var markdown: [String: Int] = [:]
    var tables: [String: ConversationMarkdownTableLayout.ResizePlan] = [:]
}

/// One hosting tree per reusable native row; no duplicate legacy view tree.
final class AppKitSharedMessageTextCell: NSTableCellView, AppKitChatRowRendering {
    var messageRenderer: ConversationMessageRenderer?
    var scheduleBodyCommit: (() -> Void)?
    private var bodyCommitPending = false
    var isPreparingBody: Bool { renderTask != nil || bodyCommitPending }
    // The worker may already have replaced measuredLayout while the host still
    // displays its initial estimate. A rewrite keeps the previous card height.
    var hasEstimatedBodyHeight: Bool {
        guard let displayed = mountedLayout.value else { return false }
        return displayed.awaitingBody && displayed.cardHeight == 0
    }
    private var renderTask: Task<Void, Never>?
    private var renderedRequest: ConversationMessageRenderer.Request?
    private var renderGeneration: UInt64 = 0
    var onImageGeometryChanged: (() -> Void)?
    private var representedImageGeometries: [MessageImageGeometry?] = []
    private var host: NSHostingView<MacSharedMessageTextCard>?
    private enum HostAlignment { case leading, trailing, fill, textLeading, textTrailing }
    private var hostAlignment: HostAlignment?
    private var hostEdges: [NSLayoutConstraint] = []
    private var skin = ConversationSkin.codexFlat
    private var row: AppKitChatTimelineRow?
    private var measuredLayout: NativeTimelineLayoutCache.Layout?
    var hasDeferredTables: Bool { measuredLayout?.hasDeferredTables == true }
    var canClipTableToLane: Bool { measuredLayout?.canClipTableToLane == true }
    private var baseDirectory: String?
    private(set) var measuredWidth: CGFloat?
    private let mountedLayout = MountedMessageLayout()
    private var resizeGeneration: UInt64 = 0
    // Remember a rejected source for this binding, too (e.g. an inline attachment).
    private var resizeSources: [ObjectIdentifier: ConversationTextMeasurement.Source?] = [:]

    var allowsProsePreview: Bool {
        get { mountedLayout.allowsProsePreview }
        set { mountedLayout.allowsProsePreview = newValue }
    }

    func previewCandidate(for row: AppKitChatTimelineRow, plan: MessageResizePlan) -> ProseResizeHost? {
        guard plan.generation == resizeGeneration, plan.prose != nil,
              !row.isStreamingReply, Self.isTextOnly(row), let layout = measuredLayout,
              layout.richBlocks.isEmpty, !layout.scrollsUserContent,
              row.nativeStyle != .user || (layout.textHeight > 0 && layout.textHeight < Self.userBodyLimit(row)),
              layout.attributedText.length >= ConversationTextMeasurement.PreviewPolicy.minimumLength,
              let host = mountedLayout.proseHost, host.canPrepare,
              !host.visibleRect.isEmpty else { return nil }
        return host
    }

    private func invalidateResizeSources() {
        mountedLayout.proseHost?.finish()
        mountedLayout.nativeProse = nil
        resizeGeneration &+= 1
        resizeSources.removeAll(keepingCapacity: true)
    }
    private let elapsedTime = ProcessElapsedTime()
    var displayedProcessElapsed: String? { elapsedTime.text }
    var processClockActive: Bool {
        get { elapsedTime.isActive }
        set { elapsedTime.isActive = newValue }
    }
    private var onToggleExpansion: (String) -> Void = { _ in }
    private var onAction: (AppKitChatTimelineRow.Action) -> Void = { _ in }
    private(set) var contentConfigurationCount = 0
    private(set) var widthLayoutUpdateCount = 0
    private(set) var hostUpdateCount = 0

    init(identifier: NSUserInterfaceItemIdentifier) {
        super.init(frame: .zero)
        self.identifier = identifier
        clipsToBounds = false
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    func releaseRenderingResources() {
        // A cell still owned by AppKit may be returned by the table without
        // another delegate call; only fully detached offscreen cells can be
        // stripped without risking a blank row.
        guard window == nil, superview == nil else { return }
        cancelPreparation()
        renderedRequest = nil
        messageRenderer = nil
        scheduleBodyCommit = nil
        NSLayoutConstraint.deactivate(hostEdges)
        hostEdges.removeAll(keepingCapacity: true)
        hostAlignment = nil
        host?.removeFromSuperview()
        host = nil
        invalidateResizeSources()
        menu = nil
        menuIdentity = nil
        row = nil
        measuredLayout = nil
        measuredWidth = nil
        representedImageGeometries.removeAll(keepingCapacity: true)
        elapsedTime.text = nil
        mountedLayout.value = nil
        onToggleExpansion = { _ in }
        onAction = { _ in }
        onImageGeometryChanged = nil
    }

    func updateAppearance(skin: ConversationSkin) {
        guard self.skin != skin else { return }
        invalidateResizeSources()
        self.skin = skin
        guard let row, let measuredWidth else { return }
        let typography = row.readingTypography(skin.typography(for: row.nativeStyle == .user ? .user : .assistant))
        if measuredLayout?.typography != typography || measuredLayout?.timeSeparatorHeight != (skin.showsTimelineTimeSeparators ? row.timeSeparatorHeight : 0) {
            if prepareBody(row, width: measuredWidth, retaining: true) { return }
            measuredLayout = NativeTimelineLayoutCache.shared.intrinsicContent(for: row, columnWidth: measuredWidth, skin: skin)
            updateHost()
        } else { updateHost(needsLayout: false) }
    }

    func updateCallbacks(onToggleExpansion: @escaping (String) -> Void,
                         onAction: @escaping (AppKitChatTimelineRow.Action) -> Void) {
        self.onToggleExpansion = onToggleExpansion
        self.onAction = onAction
    }

    func updateLinkContext(baseDirectory: String?) {
        guard self.baseDirectory != baseDirectory else { return }
        self.baseDirectory = baseDirectory
        updateHost()
    }

    private func cancelPreparation() {
        bodyCommitPending = false
        renderTask?.cancel()
        renderTask = nil
        renderGeneration &+= 1
    }

    /// The table captures its reading anchor before this mutates the host's
    /// intrinsic size. A recycled cell cancels any commit still in the queue.
    @discardableResult
    func commitPreparedBody() -> Bool {
        guard bodyCommitPending else { return false }
        bodyCommitPending = false
        updateHost()
        return true
    }

    private var liveTableWidth: CGFloat? {
        guard let layout = measuredLayout, !layout.richBlocks.isEmpty,
              ConsoleNativeSplitView.isResizing(self) else { return nil }
        for case let .table(_, table, _) in layout.richBlocks where !table.exceedsDisplayBudget {
            return layout.tableViewportWidth
        }
        return nil
    }

    static func bodyRequest(for row: AppKitChatTimelineRow, skin: ConversationSkin) -> ConversationMessageRenderer.Request? {
        guard row.nativeStyle != .process, row.processStep == nil,
              row.phaseButtonLabel == nil, row.scheduledTrigger == nil,
              row.coordinationProgress == nil, !row.isCoordinationCard, row.executionPlan == nil,
              row.interaction == nil, !row.hasInputCard, row.withdrawnMessageID == nil, !row.nativeText.isEmpty else { return nil }
        return .init(sessionID: row.sessionID ?? "", messageID: row.id, text: row.nativeText,
                     style: row.nativeStyle == .user ? .user : .agent,
                     typography: row.readingTypography(skin.typography(for: row.nativeStyle == .user ? .user : .assistant)))
    }

    static func bodyMetrics(for row: AppKitChatTimelineRow, content: ConversationMessageRenderer.Content?)
        -> ChatBubbleWidthPolicy.NaturalWidthMetrics {
        .init(fullWidth: content?.fullWidth ?? true, bodyWidth: content?.naturalWidth ?? 0,
              title: row.showsHeader ? row.title : "", metadata: row.showsHeader ? row.metadata : "")
    }

    /// A replacement can arrive while a previous revision or width is being
    /// laid out. Keep the committed body only for the same conversation item.
    @discardableResult
    private func prepareBody(_ row: AppKitChatTimelineRow, width: CGFloat, retaining: Bool) -> Bool {
        cancelPreparation()
        guard let worker = messageRenderer, let request = Self.bodyRequest(for: row, skin: skin) else {
            renderedRequest = nil
            return false
        }
        let typography = request.typography
        let generation = renderGeneration
        let geometry = representedImageGeometries
        let cache = NativeTimelineLayoutCache.shared
        if !retaining || measuredLayout == nil || renderedRequest?.canDisplayWhilePreparing(request) != true {
            // A rewrite must drop the old text and hit targets immediately, but
            // collapsing a tall reply to a page estimate would clamp the scroll
            // position to the bottom before the replacement could be installed.
            let heldHeight = retaining && row.nativeStyle == .agent && Self.isTextOnly(row)
                ? host?.bounds.height ?? 0 : 0
            let seed = Self.bodyMetrics(for: row, content: nil)
            let card = cache.cardWidth(for: row, columnWidth: width, skin: skin, typography: typography,
                                       metrics: seed, imageGeometries: geometry)
            measuredLayout = cache.preparedBody(for: row, skin: skin, typography: typography,
                                                width: card, metrics: seed, snapshot: nil)
            measuredLayout?.cardHeight = heldHeight
            renderedRequest = nil
        } else if renderedRequest == request, let layout = measuredLayout,
                  layout.cardWidth == resizeWidth(for: row, lane: width, layout: layout),
                  layout.timeSeparatorHeight == (skin.showsTimelineTimeSeparators ? row.timeSeparatorHeight : 0) {
            updateHost()
            return true
        }
        // An append retains the already installed prefix. Rebinding that same
        // text with new header/footer flags before the worker returns would move
        // the reading anchor twice. Replacements and controls still update now.
        if renderedRequest == nil || renderedRequest?.text == request.text ||
            row.nativeStyle != .agent || !Self.isTextOnly(row) {
            updateHost()
        }
        renderTask = Task { @MainActor [weak self] in
            guard let content = try? await worker.prepare(request), !Task.isCancelled else { return }
            let natural = Self.bodyMetrics(for: row, content: content)
            while !Task.isCancelled {
                guard let lane = self?.measuredWidth, let appearance = self?.skin,
                      self?.renderGeneration == generation else { return }
                let card = cache.cardWidth(for: row, columnWidth: lane, skin: appearance, typography: typography,
                                           metrics: natural, imageGeometries: geometry)
                let textWidth = max(20, card - ChatBubbleWidthPolicy.horizontalPadding)
                let tableWidth = self?.liveTableWidth
                guard let snapshot = try? await worker.layout(content, width: textWidth, images: geometry,
                                                               tableWidth: tableWidth),
                      !Task.isCancelled, let self, self.renderGeneration == generation else { return }
                // Mouse-up can release a held table without changing the lane.
                guard self.measuredWidth == lane, self.skin == appearance,
                      self.liveTableWidth == tableWidth else { continue }
                self.invalidateResizeSources()
                for fragment in snapshot.fragments {
                    if let text = fragment.text {
                        self.resizeSources.updateValue(fragment.resizeSource, forKey: ObjectIdentifier(text.value))
                    }
                }
                self.measuredLayout = cache.preparedBody(for: row, skin: appearance, typography: typography,
                                                         width: card, metrics: natural, snapshot: snapshot)
                self.renderedRequest = request
                self.renderTask = nil
                self.bodyCommitPending = true
                if let schedule = self.scheduleBodyCommit { schedule() }
                else { self.commitPreparedBody() }
                return
            }
        }
        return true
    }

    func setContent(_ row: AppKitChatTimelineRow, availableWidth: CGFloat, baseDirectory: String? = nil,
                    onToggleExpansion: @escaping (String) -> Void,
                    onAction: @escaping (AppKitChatTimelineRow.Action) -> Void = { _ in }) {
        let trace = SessionSwitchTrace.shared.start(.cardContent, sessionID: row.sessionID)
        defer { SessionSwitchTrace.shared.finish(trace) }
        invalidateResizeSources()
        precondition(MacSharedMessageTextCard.supports(row))
        // An identity-only update retains the same cached prose. Do not clear
        // its selection as if the cell had been rebound to another message.
        let keepTables = self.row?.nativeStyle == row.nativeStyle && measuredLayout?.richBlocks.isEmpty == false
            && ConsoleNativeSplitView.isResizing(self)
        let retaining = self.row?.id == row.id && self.row?.sessionID == row.sessionID
            && self.row?.nativeStyle == row.nativeStyle && representedImageGeometries == row.imageGeometries
        self.row = row; self.baseDirectory = baseDirectory
        representedImageGeometries = row.imageGeometries
        elapsedTime.text = nil
        self.onToggleExpansion = onToggleExpansion
        self.onAction = onAction
        measuredWidth = availableWidth
        contentConfigurationCount += 1
        configureContextMenu(for: row)
        if prepareBody(row, width: availableWidth, retaining: retaining) { return }
        measuredLayout = NativeTimelineLayoutCache.shared.intrinsicContent(for: row, columnWidth: availableWidth,
            skin: skin, holdingTablesFrom: keepTables ? measuredLayout : nil, imageGeometries: representedImageGeometries)
        updateHost()
    }

    func reflow(_ row: AppKitChatTimelineRow, availableWidth: CGFloat) -> TimelineCellReflow {
        reflow(row, availableWidth: availableWidth, plan: nil, heights: [])
    }

    private func resizeWidth(for row: AppKitChatTimelineRow, lane: CGFloat, layout: NativeTimelineLayoutCache.Layout) -> CGFloat {
        NativeTimelineLayoutCache.shared.cardWidth(for: row, columnWidth: lane, skin: skin,
            typography: layout.typography, metrics: layout.naturalWidthMetrics, imageGeometries: representedImageGeometries,
            previousCardWidth: layout.cardWidth)
    }

    // Do not trust a requested SwiftUI frame until the mounted leaf has accepted it.
    // A preview keeps its text view frozen, so its real container is the reference.
    private func confirmAppliedGeometry(_ layout: NativeTimelineLayoutCache.Layout) -> CGSize? {
        guard let text = mountedLayout.proseView, text.window != nil,
              text.textContainer?.maximumNumberOfLines == 0, !text.isRevealingAppend else { return nil }
        let width = layout.cardWidth - ChatBubbleWidthPolicy.horizontalPadding
        guard width >= 20, width.isFinite else { return nil }
        if layout.textHeight == 0 {
            // Only accept a native measurement actually installed for this
            // text and width. A speculative proposal alone proves nothing.
            guard let native = mountedLayout.nativeProse, native.text === layout.attributedText,
                  native.size.width == width, native.size.height > 0, native.size.height.isFinite,
                  mountedLayout.proseHost?.isPresenting != true, text.bounds.size == native.size else { return nil }
            return native.size
        }
        guard layout.textHeight > 0, layout.textHeight.isFinite else { return nil }
        let size = CGSize(width: width, height: layout.textHeight)
        if let host = mountedLayout.proseHost, host.isPresenting {
            guard host.displayed?.size == size, host.canPrepare else { return nil }
        } else if text.bounds.size != size { return nil }
        return size
    }

    private static func userBodyLimit(_ row: AppKitChatTimelineRow) -> CGFloat {
        MessageCardMetrics.maximumUserCardHeight - MessageCardMetrics.contentInset - row.contentTopInset
    }

    private static func hasStableBody(_ row: AppKitChatTimelineRow, layout: NativeTimelineLayoutCache.Layout) -> Bool {
        isTextOnly(row) && !row.isStreamingReply && row.replyIdentity == nil && row.messageStatus == nil
            && row.failedSubmissionID == nil && row.scheduledTrigger == nil && !row.hasInputCard
            && row.executionPlan == nil && !row.isCoordinationCard && row.coordinationProgress == nil
            && row.rawStatusText.isEmpty && layout.richBlocks.isEmpty
            && layout.processBlocks.isEmpty && !layout.scrollsUserContent && layout.attributedText.length > 0
    }

    func validatedRowEffect(_ effects: [ConversationTextMeasurement.RowEffect], plan: MessageResizePlan?,
                            row: AppKitChatTimelineRow) -> ConversationTextMeasurement.RowEffect {
        guard let plan, let baseline = plan.baseline, let slot = plan.prose, effects.indices.contains(slot),
              plan.generation == resizeGeneration, let layout = measuredLayout,
              self.row?.sessionID == row.sessionID, self.row?.id == row.id,
              self.row?.contentRevision == row.contentRevision, self.row?.showsReplyActions == row.showsReplyActions,
              self.row?.contentTopInset == row.contentTopInset, self.row?.topRowInset == row.topRowInset,
              self.row?.bottomRowInset == row.bottomRowInset, Self.hasStableBody(row, layout: layout),
              layout.typography == row.readingTypography(skin.typography(for: row.nativeStyle == .user ? .user : .assistant)),
              layout.timeSeparatorHeight == (skin.showsTimelineTimeSeparators ? row.timeSeparatorHeight : 0),
              confirmAppliedGeometry(layout) == baseline else { return .systemFitting }
        return effects[slot]
    }

    func readingCharacter(_ position: TimelineResizePosition?) -> Int? {
        position?.lineAnchor(for: mountedLayout.proseView)
    }

    /// Return false when position alone changed. In that case no plan, row
    /// lookup, reading anchor, measurement or height notification is needed.
    func prepareResize(_ row: AppKitChatTimelineRow, width: CGFloat, deferTables: Bool, measure: Bool,
                       plan output: inout MessageResizePlan?, requests: inout [ConversationTextMeasurement.Request],
                       position: TimelineResizePosition? = nil, useGeometry: Bool = true,
                       useInitialSize: Bool = true) -> Bool {
        guard let layout = measuredLayout, self.row?.id == row.id, self.row?.sessionID == row.sessionID,
              self.row?.contentRevision == row.contentRevision,
              representedImageGeometries == row.imageGeometries else { return true }
        let settleTables = !deferTables && layout.hasDeferredTables
        if !settleTables, measuredWidth == width { return false }
        let card = resizeWidth(for: row, lane: width, layout: layout)
        let resizeProse = card != layout.cardWidth
        if !resizeProse, !settleTables, row.coordinationProgress == nil {
            measuredWidth = width
            return false
        }
        var plan = MessageResizePlan(generation: resizeGeneration, cardWidth: card)
        defer { output = plan }
        guard measure, row.nativeStyle != .process, row.scheduledTrigger == nil, row.automationDisclosure == nil else { return true }
        let textWidth = max(20, card - ChatBubbleWidthPolicy.horizontalPadding)
        func append(_ text: NSAttributedString, geometry: ConversationTextMeasurement.BodyGeometry? = nil,
                    anchor: Int? = nil) -> Int? {
            guard text.length > 0 else { return nil }
            let key = ObjectIdentifier(text)
            let source: ConversationTextMeasurement.Source?
            if let cached = resizeSources[key] { source = cached }
            else {
                source = ConversationTextMeasurement.Source(text)
                resizeSources.updateValue(source, forKey: key)
            }
            guard let source else { return nil }
            requests.append(.init(source, width: textWidth, bodyGeometry: geometry, lineAnchor: anchor))
            return requests.count - 1
        }
        if resizeProse {
            var geometry: ConversationTextMeasurement.BodyGeometry?
            plan.hasStableBody = useGeometry && card - ChatBubbleWidthPolicy.horizontalPadding == textWidth
                && Self.hasStableBody(row, layout: layout)
            if plan.hasStableBody, useInitialSize || layout.textHeight > 0,
               let baseline = confirmAppliedGeometry(layout) {
                plan.baseline = baseline
                let cap: CGFloat? = row.nativeStyle == .user ? Self.userBodyLimit(row) : nil
                geometry = .init(previousHeight: baseline.height, maximumBodyHeight: cap)
            }
            plan.prose = append(layout.attributedText, geometry: geometry,
                                anchor: useGeometry ? readingCharacter(position) : nil)
        }
        for block in layout.richBlocks {
            switch block {
            case .markdown(let id, let text, _):
                if resizeProse { plan.markdown[id] = append(text) }
            case .table(let id, let data, let table):
                guard !deferTables, !data.exceedsDisplayBudget, table.viewportWidth != floor(textWidth) else { continue }
                plan.tables[id] = table.prepareResize(to: textWidth, requests: &requests)
            case .chart: break
            }
        }
        return true
    }

    func reflow(_ row: AppKitChatTimelineRow, availableWidth: CGFloat,
                plan: MessageResizePlan?, heights: [CGFloat], deferTables: Bool = false,
                preview: ConversationTextMeasurement.VisibleBand? = nil) -> TimelineCellReflow {
        guard self.row?.id == row.id, self.row?.sessionID == row.sessionID,
              self.row?.contentRevision == row.contentRevision, self.row?.replyIdentity == row.replyIdentity,
              self.row?.isStreamingReply == row.isStreamingReply, self.row?.memoryMarkers == row.memoryMarkers,
              representedImageGeometries == row.imageGeometries else { return .needsContent }
        let typography = row.readingTypography(skin.typography(for: row.nativeStyle == .user ? .user : .assistant))
        let sameStyle = measuredLayout?.typography == typography
            && measuredLayout?.timeSeparatorHeight == (skin.showsTimelineTimeSeparators ? row.timeSeparatorHeight : 0)
        let settleTables = !deferTables && hasDeferredTables
        if sameStyle, !settleTables, measuredWidth == availableWidth { return .unchanged }
        measuredWidth = availableWidth
        // The in-flight worker reads measuredWidth on every pass. Never rebuild
        // a placeholder (or a stale streamed revision) synchronously on resize.
        if renderTask != nil { return .unchanged }
        let prepared = sameStyle && plan?.generation == resizeGeneration ? plan : nil
        var resolvedWidth: CGFloat?
        if sameStyle, let measuredLayout {
            let width = prepared?.cardWidth ?? resizeWidth(for: row, lane: availableWidth, layout: measuredLayout)
            if !settleTables, width == measuredLayout.cardWidth {
                // The progress view wraps directly against its host.
                return row.coordinationProgress == nil ? .unchanged : .resized
            }
            resolvedWidth = width
        }
        let previousTextHeight = measuredLayout?.textHeight
        let layout = NativeTimelineLayoutCache.shared.intrinsicContent(for: row, columnWidth: availableWidth,
            skin: skin, reusing: measuredLayout, holdingTablesFrom: deferTables ? measuredLayout : nil,
            resize: prepared, heights: heights, resolvedCardWidth: resolvedWidth, imageGeometries: representedImageGeometries)
        if let host = mountedLayout.proseHost {
            if let preview, prepared?.prose != nil, !layout.scrollsUserContent,
               row.nativeStyle != .user || preview.size.height < Self.userBodyLimit(row),
               preview.size.height == layout.textHeight,
               preview.size.width == layout.cardWidth - ChatBubbleWidthPolicy.horizontalPadding {
                host.stage(preview)
            } else if host.isPresenting {
                // The next frame belongs to the native view. Do not lay it out
                // at the previous preview width on the way to the new frame.
                host.discard()
                host.needsLayout = true
            }
        }
        measuredLayout = layout
        widthLayoutUpdateCount += 1
        ChatPerformanceRecorder.shared.increment(.appKitRowWidthUpdates)
        mountedLayout.value = layout
        // A positive height comes from the exact TextKit measurement used by
        // MeasuredMessageText. Only skip fitting when prose is the sole
        // width-dependent content. Zero means the native host still has to size it.
        if layout.textHeight > 0, layout.textHeight == previousTextHeight,
           Self.hasStableBody(row, layout: layout) {
            return .widthOnly
        }
        return .resized
    }

    private static func isTextOnly(_ row: AppKitChatTimelineRow) -> Bool {
        row.interaction == nil && (row.nativeStyle == .agent || row.nativeStyle == .user)
            && row.images.isEmpty && row.actions.isEmpty && row.voice == nil
            && row.messageHandlers?.isEmpty != false && row.scheduledMessageSource == nil
            && row.phaseButtonLabel == nil && row.processStep == nil && row.automationDisclosure == nil
            && row.memoryMarkers.isEmpty
    }

    private func alignHost(_ host: NSView, row: AppKitChatTimelineRow, layout: NativeTimelineLayoutCache.Layout) {
        let alignment: HostAlignment
        if layout.timeSeparatorHeight > 0 || row.coordinationProgress != nil {
            alignment = .fill
        } else if layout.naturalWidthMetrics?.fullWidth == false && layout.richBlocks.isEmpty {
            if row.replyIdentity == nil, !row.showsReplyActions, row.messageStatus == nil,
               layout.attributedText.length > 0, Self.isTextOnly(row) {
                alignment = row.nativeStyle == .user ? .textTrailing : .textLeading
            } else {
                alignment = row.nativeStyle == .user ? .trailing : .leading
            }
        } else if !row.isExpanded, row.processState != .running, MacSharedMessageTextCard.supportsProcess(row) {
            alignment = .leading
        } else {
            alignment = .fill
        }
        let clips = layout.canClipTableToLane || alignment == .textLeading || alignment == .textTrailing
        if clipsToBounds != clips { clipsToBounds = clips }
        guard alignment != hostAlignment else { return }
        NSLayoutConstraint.deactivate(hostEdges)
        // MessageTextCard already supplies a measured width. A constraint to
        // the opposite edge would squeeze its hosting view on every window
        // frame between measurements. Keep titles and controls bounded.
        switch alignment {
        case .textLeading:
            hostEdges = [host.leadingAnchor.constraint(equalTo: leadingAnchor)]
        case .textTrailing:
            hostEdges = [host.trailingAnchor.constraint(equalTo: trailingAnchor)]
        case .leading, .trailing, .fill:
            hostEdges = [
                alignment == .trailing ? host.leadingAnchor.constraint(greaterThanOrEqualTo: leadingAnchor)
                    : host.leadingAnchor.constraint(equalTo: leadingAnchor),
                alignment == .leading ? host.trailingAnchor.constraint(lessThanOrEqualTo: trailingAnchor)
                    : host.trailingAnchor.constraint(equalTo: trailingAnchor)
            ]
        }
        NSLayoutConstraint.activate(hostEdges)
        hostAlignment = alignment
    }

    private func updateHost(needsLayout: Bool = true) {
        guard let row, let measuredLayout else { return }
        let trace = SessionSwitchTrace.shared.start(.cardHost, sessionID: row.sessionID)
        defer { SessionSwitchTrace.shared.finish(trace) }
        hostUpdateCount += 1
        mountedLayout.value = measuredLayout
        let root = MacSharedMessageTextCard(skin: skin, row: row, layout: measuredLayout, mountedLayout: mountedLayout,
            processElapsedOverride: elapsedTime, baseDirectory: baseDirectory,
            copy: { [weak self] in self?.copyRepresentedMessage() },
            toggle: { [weak self] in self?.toggleRepresentedProcess() },
            performAction: { [weak self] action in self?.onAction(action) },
            selectText: { [weak self] in self?.beginTextSelection() }, contextMenu: menu,
            onImageGeometryChanged: { [weak self] in self?.onImageGeometryChanged?() })
        if let host {
            SessionSwitchTrace.shared.recordCell(.hostAssigned, sessionID: row.sessionID, rowID: row.id)
            host.rootView = root
        } else {
            SessionSwitchTrace.shared.recordCell(.hostCreated, sessionID: row.sessionID, rowID: row.id)
            let host = NSHostingView(rootView: root)
            // The transcript and its scroll view already own the window insets.
            // A row only needs its lane, even when partly outside the viewport.
            host.safeAreaRegions = []
            host.sizingOptions = [.intrinsicContentSize]
            host.translatesAutoresizingMaskIntoConstraints = false
            host.setContentHuggingPriority(.required, for: .vertical)
            host.setContentCompressionResistancePriority(.required, for: .vertical)
            addSubview(host)
            NSLayoutConstraint.activate([
                host.topAnchor.constraint(equalTo: topAnchor),
                host.bottomAnchor.constraint(equalTo: bottomAnchor)
            ])
            self.host = host
        }
        guard let host else { return }
        alignHost(host, row: row, layout: measuredLayout)
        host.menu = menu
        // Reconcile the new width/content proposal before NSTableView asks
        // its SDK-owned row height. Invalidate the host, not a second height
        // cache; only a mounted cell's tree participates in this transaction.
        if needsLayout {
            host.needsLayout = true
            host.invalidateIntrinsicContentSize()
            invalidateIntrinsicContentSize()
        }

        if needsLayout { self.needsLayout = true }
    }

    func refreshProcessElapsed(now: Date) {
        guard let row, row.nativeStyle == .process, row.processState == .running,
              let start = row.processStartedAt,
              let duration = ConversationProcessPresentation.durationText(
                startedAt: start, endingAt: now, showSeconds: true) else { return }
        let label = ConversationProcessPresentation.elapsedLabel(duration, languageCode: row.processLanguageCode ?? "en")
        guard elapsedTime.text != label else { return }
        elapsedTime.text = label
    }

    @objc func copyRepresentedMessage() {
        guard let row else { return }
        MessageClipboard.copy(row)
    }

    @objc private func forkRepresentedMessage() {
        guard let itemID = row?.forkItemID else { return }
        onAction(.init(id: "fork:\(itemID)", label: L10n("Create Branch"),
                       isDestructive: false, kind: .forkMessage(itemID: itemID)))
    }

    @objc private func cancelRepresentedQueuedMessage() {
        guard let taskID = row?.queuedMessageTaskID else { return }
        onAction(.init(id: "cancel-queued:\(taskID)", label: L10n("Cancel"),
                       isDestructive: true, kind: .cancelQueuedMessage(taskID: taskID)))
    }
    @objc private func withdrawRepresentedMessage() {
        guard let id = row?.withdrawableMessageID else { return }
        onAction(.init(id: "withdraw:" + id, label: L10n("撤回"), isDestructive: false, kind: .withdrawMessage(messageID: id)))
    }
    @objc private func deleteRepresentedMessage() {
        guard let id = row?.deletableMessageID else { return }
        onAction(.init(id: "delete:\(id)", label: L10n("删除"), isDestructive: true,
            kind: .deleteUnreceivedMessage(messageID: id)))
    }

    @objc private func beginTextSelection() {
        guard row?.nativeStyle != .process else { return }
        guard let host else { return }
        func firstTextView(in view: NSView) -> NativeTimelineTextView? {
            if let textView = view as? NativeTimelineTextView { return textView }
            return view.subviews.lazy.compactMap(firstTextView).first
        }
        mountedLayout.proseHost?.yieldToInput()
        firstTextView(in: host)?.beginTextSelection()
    }

    private struct MenuIdentity: Equatable {
        let isProcess: Bool
        let withdrawal: String?
        let deletion: String?
        let queuedTask: String?
        let fork: String?
        let forkReason: String?
        let timestamp: String
        let hasCopy: Bool
        let hasInput: Bool
        let language: String
    }
    private var menuIdentity: MenuIdentity?

    private func configureContextMenu(for row: AppKitChatTimelineRow) {
        let hasCopy = row.canCopyMessage
        let identity = MenuIdentity(isProcess: row.nativeStyle == .process,
            withdrawal: row.withdrawableMessageID, deletion: row.deletableMessageID, queuedTask: row.queuedMessageTaskID,
            fork: row.forkItemID, forkReason: row.forkUnavailableReason,
            timestamp: row.contextTimestamp, hasCopy: hasCopy, hasInput: row.hasInputCard,
            language: AppLanguageController.shared.languageCode)
        guard menuIdentity != identity else { return }
        menuIdentity = identity
        guard row.nativeStyle != .process else {
            menu = nil
            setAccessibilityCustomActions([])
            return
        }
        let menu = NSMenu()
        if row.withdrawableMessageID != nil {
            let withdraw = NSMenuItem(title: L10n("撤回"), action: #selector(withdrawRepresentedMessage), keyEquivalent: "")
            withdraw.target = self
            withdraw.identifier = NSUserInterfaceItemIdentifier("chat.timeline.context.withdraw")
            menu.addItem(withdraw)
        }
        if !row.contextTimestamp.isEmpty {
            let timestamp = NSMenuItem(title: L10nFormat("Time: %@", row.contextTimestamp), action: nil, keyEquivalent: "")
            timestamp.image = NSImage(systemSymbolName: "clock", accessibilityDescription: nil)
            timestamp.isEnabled = false
            timestamp.identifier = NSUserInterfaceItemIdentifier("chat.timeline.context.timestamp")
            menu.addItem(timestamp)
        }
        if !menu.items.isEmpty { menu.addItem(.separator()) }
        if hasCopy {
            let copy = NSMenuItem(title: L10n("Copy Message"), action: #selector(copyRepresentedMessage), keyEquivalent: "")
            copy.target = self
            copy.image = NSImage(systemSymbolName: "doc.on.doc", accessibilityDescription: nil)
            copy.identifier = NSUserInterfaceItemIdentifier("chat.timeline.context.copy")
            menu.addItem(copy)
        }
        if row.forkItemID != nil {
            let fork = NSMenuItem(title: L10n("Create Branch"), action: #selector(forkRepresentedMessage), keyEquivalent: "")
            fork.target = self
            fork.image = NSImage(systemSymbolName: "arrow.triangle.branch", accessibilityDescription: nil)
            fork.identifier = NSUserInterfaceItemIdentifier("chat.timeline.context.fork")
            menu.addItem(fork)
        } else if let reason = row.forkUnavailableReason {
            let fork = NSMenuItem(title: L10n("Create Branch"), action: nil, keyEquivalent: "")
            fork.image = NSImage(systemSymbolName: "arrow.triangle.branch", accessibilityDescription: nil)
            fork.isEnabled = false
            fork.identifier = NSUserInterfaceItemIdentifier("chat.timeline.context.fork")
            menu.addItem(fork)
            let reasonItem = NSMenuItem(title: reason, action: nil, keyEquivalent: "")
            reasonItem.isEnabled = false
            reasonItem.indentationLevel = 1
            reasonItem.identifier = NSUserInterfaceItemIdentifier("chat.timeline.context.fork-reason")
            menu.addItem(reasonItem)
        }
        self.menu = menu
        var actions: [NSAccessibilityCustomAction] = !row.hasInputCard ? [
            NSAccessibilityCustomAction(name: L10n("Select Text"), target: self,
                                        selector: #selector(beginTextSelection))
        ] : []
        if hasCopy {
            actions.insert(NSAccessibilityCustomAction(
                name: L10n("Copy Message"), target: self, selector: #selector(copyRepresentedMessage)
            ), at: 0)
        }
        if row.forkItemID != nil {
            actions.append(NSAccessibilityCustomAction(
                name: L10n("Create Branch"), target: self, selector: #selector(forkRepresentedMessage)
            ))
        }
        if row.withdrawableMessageID != nil {
            actions.append(NSAccessibilityCustomAction(name: L10n("撤回"), target: self, selector: #selector(withdrawRepresentedMessage)))
        }
        setAccessibilityCustomActions(actions)
    }

    func toggleRepresentedProcess() {
        guard let turnID = row?.expandableTurnId else { return }
        onToggleExpansion(turnID)
    }
}

struct IntrinsicCappedContent<Content: View>: View {
    let maximumHeight: CGFloat
    let content: Content
    var body: some View {
        ViewThatFits(in: .vertical) {
            content.fixedSize(horizontal: false, vertical: true)
            ScrollView { content.frame(maxWidth: .infinity, alignment: .leading) }
                .frame(height: maximumHeight)
        }
        .frame(maxHeight: maximumHeight)
        .fixedSize(horizontal: false, vertical: true)
    }
}

/// TextKit consumes the SDK width proposal and supplies the native text height.
struct MeasuredMessageText: NSViewRepresentable {
    @Environment(\.messageTextSelectionIdentity) private var selectionIdentity
    @Environment(\.messageTextContextMenu) private var inheritedMenu
    let text: NSAttributedString
    var size: CGSize? = nil
    var baseDirectory: String? = nil
    var contextMenu: NSMenu? = nil
    var animatesAppend = false
    var resizeBinding: MountedMessageLayout? = nil
    var maximumLines = 0
    var identifier = NSUserInterfaceItemIdentifier("chat.timeline.body")
    final class Coordinator {
        var text: NSAttributedString?
        fileprivate var selectionIdentity: MessageTextSelectionIdentity?
        weak var binding: MountedMessageLayout?
    }
    func makeCoordinator() -> Coordinator { Coordinator() }
    private var previewBinding: MountedMessageLayout? {
        guard let resizeBinding, resizeBinding.allowsProsePreview, maximumLines == 0, !animatesAppend,
              text.length >= ConversationTextMeasurement.PreviewPolicy.minimumLength else { return nil }
        return resizeBinding
    }

    func makeNSView(context: Context) -> NSView {
        let textView = NativeTimelineTextView()
        guard let previewBinding else { return textView }
        let host = ProseResizeHost(textView)
        host.bind(previewBinding)
        return host
    }

    static func dismantleNSView(_ nsView: NSView, coordinator: Coordinator) {
        let host = nsView as? ProseResizeHost
        if let view = host?.textView ?? (nsView as? NativeTimelineTextView),
           coordinator.binding?.proseView === view {
            coordinator.binding?.proseView = nil
            coordinator.binding?.nativeProse = nil
        }
        host?.bind(nil)
    }

    func updateNSView(_ nsView: NSView, context: Context) {
        let host = nsView as? ProseResizeHost
        guard let view = host?.textView ?? (nsView as? NativeTimelineTextView) else { return }
        if context.coordinator.binding !== resizeBinding {
            if context.coordinator.binding?.proseView === view {
                context.coordinator.binding?.proseView = nil
                context.coordinator.binding?.nativeProse = nil
            }
            context.coordinator.binding = resizeBinding
            resizeBinding?.proseView = view
        }
        if let host {
            if context.coordinator.text !== text || context.coordinator.selectionIdentity != selectionIdentity {
                host.finish()
            }
            host.bind(previewBinding)
        }
        view.identifier = identifier
        view.linkBaseDirectory = baseDirectory
        view.linkSessionID = selectionIdentity?.sessionID
        view.linkItemID = selectionIdentity?.itemID
        view.cardContextMenu = contextMenu ?? inheritedMenu
        if view.textContainer?.maximumNumberOfLines != maximumLines { view.textContainer?.maximumNumberOfLines = maximumLines }
        let mode: NSLineBreakMode = maximumLines > 0 ? .byTruncatingTail : .byWordWrapping
        if view.textContainer?.lineBreakMode != mode { view.textContainer?.lineBreakMode = mode }
        let canAnimate = animatesAppend && selectionIdentity != nil && context.coordinator.selectionIdentity == selectionIdentity
        if !canAnimate { view.finishAppend() }
        if context.coordinator.text !== text {
            let selection = view.selectedRanges
            let previous = view.string as NSString
            let next = text.string as NSString
            // Streaming completion may replace attributed storage on the same
            // retained message. Preserve a real selection while its selected
            // characters are unchanged; a different message identity still
            // clears it below. Inspect only selected ranges, not the full body.
            let sameText = previous.length == next.length && view.string == text.string
            let unchangedSelection = selection.contains { $0.rangeValue.length > 0 }
                && selection.allSatisfy {
                    let range = $0.rangeValue
                    return range.location != NSNotFound && NSMaxRange(range) <= previous.length
                        && NSMaxRange(range) <= next.length
                        && previous.substring(with: range) == next.substring(with: range)
                }
            view.replaceMessageText(text, animateAppend: canAnimate)
            view.invalidateIntrinsicContentSize()
            if sameText || unchangedSelection { view.selectedRanges = selection }
            context.coordinator.text = text
        }
        if context.coordinator.selectionIdentity != selectionIdentity {
            view.endTextSelection()
            context.coordinator.selectionIdentity = selectionIdentity
        }
    }
    func sizeThatFits(_ proposal: ProposedViewSize, nsView: NSView, context: Context) -> CGSize? {
        if let host = nsView as? ProseResizeHost {
            if host.isPresenting, let size, maximumLines == 0, context.coordinator.text === text { return size }
            return fittingSize(for: proposal, in: host.textView, installedText: context.coordinator.text)
        }
        guard let textView = nsView as? NativeTimelineTextView else { return nil }
        return fittingSize(for: proposal, in: textView, installedText: context.coordinator.text)
    }

    func fittingSize(for proposal: ProposedViewSize, in nsView: NativeTimelineTextView,
                     installedText: @autoclosure () -> NSAttributedString?) -> CGSize? {
        let width = proposal.width.flatMap { $0.isFinite && $0 > 0 ? $0 : nil }
        // Prose with a measured size has a fixed frame. An ideal/min/max
        // probe must not lay out the text again at the previous view width.
        if let size, maximumLines == 0, width == nil || width == size.width { return size }
        guard let container = nsView.textContainer else { return nil }
        // The SDK also asks for a natural size with an unspecified proposal.
        // Returning nil would collapse NSTextView's non-intrinsic height.
        let previousWidth = container.containerSize.width
        let naturalWidth = previousWidth > 0 && previousWidth < .greatestFiniteMagnitude
            ? previousWidth : nsView.bounds.width
        guard width != nil || naturalWidth > 0 else { return nil }
        let proposedSize = NSSize(width: width ?? naturalWidth, height: CGFloat.greatestFiniteMagnitude)
        // Proposals are speculative. Keep the displayed TextKit container tied
        // to the installed frame and measure other widths in the sizing workspace.
        // SwiftUI may measure a new value before updateNSView has installed it.
        // Measure the current input, never the retained view's previous message.
        let measured: CGSize
        if container.containerSize == proposedSize,
           installedText() === text, container.maximumNumberOfLines == maximumLines,
           let manager = nsView.layoutManager {
            manager.ensureLayout(for: container)
            let used = manager.usedRect(for: container)
            measured = CGSize(width: ceil(used.width), height: ceil(used.height))
        } else {
            measured = NativeTextKitLayout.size(of: text, width: proposedSize.width, maximumLines: maximumLines)
        }
        let result = CGSize(width: width ?? measured.width, height: measured.height)
        if size == nil, maximumLines == 0, width != nil, let binding = resizeBinding,
           binding.proseView === nsView, installedText() === text {
            binding.nativeProse = (text, result)
        }
        return result
    }
}

private struct MacCoordinationProgressCard: View {
    let sessionID: String?
    let progress: ClientCoordinationProgress
    @ObservedObject private var language = AppLanguageController.shared
    var body: some View {
        CoordinationProgressCard(progress: progress, api: {
            try DesktopSessionSync.detailAPI(for: sessionID)
        }, openArtifact: { AppTabRouter.shared.openResource($0, from: sessionID) }, openSession: { AppTabRouter.shared.openRelatedSession($0, from: sessionID) })
        .environment(\.locale, language.locale)
    }
}

private struct MacCoordinationSummaryCard: View {
    let event: ConversationCoordinationEvent
    let text: String
    let expanded: Bool
    let occurredAt: Date?
    let toggle: () -> Void
    let dismiss: () -> Void
    @ObservedObject private var language = AppLanguageController.shared
    var body: some View {
        CoordinationSummaryCard(event: event, text: text, api: {
            ClientDetailAPI(transport: try BackendTransport(endpoint: BackendEndpoint(CorptieAppEnvironment.backendBaseURL)), route: .desktop)
        }, expanded: expanded, toggle: toggle, occurredAt: occurredAt, dismiss: dismiss)
        .environment(\.locale, language.locale)
    }
}
