import AppKit
import SwiftUI
import CorptieConversation
import CorptieClientCore

struct ConversationReplyIdentity: Equatable, Sendable {
    let roleID: String
    let name: String
    let avatarPath: String?
    /// Provider branding is captured as plain values when the page projects
    /// its rows. Native timeline cells must never observe the global catalog.
    var providerLabel: String? = nil
    var providerIconAsset: String? = nil
}

enum ReplyIdentityLayout {
    static let avatarSize: CGFloat = 32
    static let headerHeight: CGFloat = 36
    static let topSpacing: CGFloat = 2
    static let bottomSpacing: CGFloat = 0
}

/// Keep the variable-size disclosure and its projected children out of
/// ordinary text rows. The table creates cells only for visible children.
final class MacAutomationDisclosure {
    let control: ConversationAutomationRow
    let children: [AppKitChatTimelineRow]

    init(_ control: ConversationAutomationRow, children: [AppKitChatTimelineRow] = []) {
        self.control = control
        self.children = children
    }
}

struct AppKitChatTimelineRow: Identifiable {
    var memorySourceItemIDs: [String] = []
    var memoryMarkers: [MessageMemoryBadge] = []

    struct MessageMemoryBadge: Equatable {
        let itemID: String
        let count: Int

        @MainActor var action: Action {
            .init(id: "memory:" + itemID, label: L10nFormat("Related memories: %@", String(count)),
                  isDestructive: false, kind: .openMessageMemories(itemID: itemID))
        }
    }

    static let memoryMarkerInset: CGFloat = 20
    var needsMemoryInset: Bool { !memoryMarkers.isEmpty && (nativeStyle == .user || !showsReplyActions) }
    private var isReplyProse: Bool { nativeStyle == .agent && contentSurfaceRole == .assistant }
    var contentTopInset: CGFloat { isReplyProse ? 2 : MessageCardMetrics.contentInset }
    var isSystemNotice = false
    var topRowInset: CGFloat { isNestedCall ? 0 : isCoordinationCard || isSystemNotice ? MessageCardMetrics.eventRowInset : MessageCardMetrics.rowInset }
    var bottomRowInset: CGFloat { isReplyProse && !isCommentary ? 6 : topRowInset }
    var processParentID: String? = nil
    var processPhases: [ExecutionPhase] = []
    var processFailureDetail: String?
    var phaseButtonAction: (() -> Void)?
    var processLayout: ConversationProcessLayout = .turn
    var phaseButtonLabel: ExecutionToolLabel?
    var isNestedCall = false
    var processStep: NativeExecutionTimelineStep? = nil
    var hasVirtualProcessChildren = false
    var coordinationEvent: ConversationCoordinationEvent? = nil
    var isCoordinationCard: Bool { coordinationEvent != nil }
    var messageHandlers: [MessageHandler]? = nil
    var voice: (itemID: String, attachments: [ClientVoiceAttachment])?
    var coordinationProgress: ClientCoordinationProgress? = nil
    var scheduledTrigger: ScheduledTriggerPresentation? = nil
    var automationDisclosure: MacAutomationDisclosure?
    var replyIdentity: ConversationReplyIdentity? = nil
    var replyIdentityHeight: CGFloat { replyIdentity == nil ? 0 : ReplyIdentityLayout.topSpacing + ReplyIdentityLayout.headerHeight + ReplyIdentityLayout.bottomSpacing }
    var resourceItemID: String? = nil
    var forkItemID: String? = nil
    var queuedMessageTaskID: String? = nil
    var failedSubmissionID: String? = nil
    var deletableMessageID: String? = nil
    var withdrawableMessageID: String? = nil
    var withdrawnMessageID: String? = nil
    var scheduledMessageSource: String? = nil
    var forkUnavailableReason: String? = nil
    var timeSeparatorText: String? = nil
    var isWorkspaceCard = false
    var isStreamingReply = false
    var isCommentary = false
    var showsReplyActions = false
    var replyActionsHeight: CGFloat { showsReplyActions ? 26 : 0 }
    struct Approval {
        let itemID: String
        let status: String?
        let options: [ClientApprovalOption]
    }
    var approval: Approval?
    var hasInputCard: Bool { userInput != nil || approval != nil }
    var interaction: MessageInteraction? = nil
    var interactionSourceID: String? = nil
    var userInput: ConversationUserInput? = nil
    var userInputItemID: String? = nil
    var userInputStatus: String? = nil
    var executionPlan: ConversationExecutionPlan? = nil
    var sessionID: String? = nil
    typealias ProcessState = ConversationProcessState

    struct Action: Identifiable {
        enum Kind {
            case toggleMessageExpansion(id: String)
            case dismissDeliveryNotice(rowID: String)
            case endReceiptWait(taskID: String)
            case cancelQueuedMessage(taskID: String)
            case deleteUnreceivedMessage(messageID: String)
            case withdrawMessage(messageID: String)
            case editWithdrawnMessage(messageID: String)
            case locateMessage(messageID: String)
            case openMessageMemories(itemID: String)
            case forkMessage(itemID: String)
            case codexApproval(CodexApprovalOption)
            case sendMessage(String)
            case collaborationConfirmation(id: String, approve: Bool)
            case reviewChanges(turnID: String)
            case undoChanges(turnID: String)
        }

        let id: String
        let label: String
        let isDestructive: Bool
        let kind: Kind
    }

    let id: String
    var contentRevision: Int
    var nativeText: String
    let rawStatusText: String
    private let storedCopyText: String
    var copyText: String {
        if storedCopyText.isEmpty && isExpanded && !processSteps.isEmpty {
            return ConversationExecutionProjection.plainText(for: processSteps)
        }
        return storedCopyText
    }
    let nativeStyle: NativeStyle
    let title: String
    let metadata: String
    let isCollaboration: Bool
    let collaborationRoute: NativeCollaborationRoutePresentation?
    let expandableTurnId: String?
    var isExpanded: Bool
    let processSubagentCount: Int
    let processCount: Int?
    let processDuration: String?
    let processStartedAt: Date?
    let processState: ProcessState
    var processSteps: [NativeExecutionTimelineStep]
    let processPlan: ConversationExecutionPlan?
    let processCurrentStepTitle: String?
    let showsHeader: Bool
    let contextTimestamp: String
    let messageDate: Date?
    let actions: [Action]
    let isPendingInteraction: Bool
    let showsCollaborationSentStatus: Bool
    let messageStatus: UserMessageStatusPresentation?
    var images: [ChatTimelineImage]
    // Only the first four thumbnails participate in the gallery's geometry.
    @MainActor var imageGeometries: [MessageImageGeometry?] { images.prefix(4).map(\.resolvedGeometry) }

    var showsMessageStatusBar: Bool {
        !showsHeader
            && messageStatus != nil
            && (nativeStyle == .user || nativeStyle == .agent)
    }

    var timeSeparatorHeight: CGFloat { timeSeparatorText == nil ? 0 : 28 }

    /// Source-labelled events retain a surface in flat skins. Ordinary replies
    /// and execution traces keep their existing reading presentation.
    var contentSurfaceRole: ConversationSurfaceRole {
        if isCoordinationCard { return .structured }
        if isPendingInteraction || isCollaboration || collaborationRoute != nil { return .interaction }
        if nativeStyle == .user { return .user }
        if nativeStyle == .process { return .process }
        return showsHeader || scheduledMessageSource != nil ? .interaction : .assistant
    }

    init(
        id: String,
        contentRevision: Int,
        nativeText: String,
        rawStatusText: String = "",
        copyText: String,
        nativeStyle: NativeStyle,
        title: String,
        metadata: String,
        isCollaboration: Bool = false,
        collaborationRoute: NativeCollaborationRoutePresentation? = nil,
        expandableTurnId: String?,
        isExpanded: Bool,
        processSubagentCount: Int = 0,
        processCount: Int? = nil,
        processDuration: String? = nil,
        processStartedAt: Date? = nil,
        processState: ProcessState = .completed,
        processSteps: [NativeExecutionTimelineStep] = [],
        processPlan: ConversationExecutionPlan? = nil,
        processCurrentStepTitle: String? = nil,
        showsHeader: Bool = true,
        contextTimestamp: String = "",
        messageDate: Date? = nil,
        actions: [Action] = [],
        isPendingInteraction: Bool = false,
        showsCollaborationSentStatus: Bool = false,
        messageStatus: UserMessageStatusPresentation? = nil,
        images: [ChatTimelineImage] = []
    ) {
        self.id = id
        self.contentRevision = contentRevision
        self.nativeText = nativeText
        self.rawStatusText = rawStatusText
        self.storedCopyText = copyText
        self.nativeStyle = nativeStyle
        self.title = title
        self.metadata = metadata
        self.isCollaboration = isCollaboration
        self.collaborationRoute = collaborationRoute
        self.expandableTurnId = expandableTurnId
        self.isExpanded = isExpanded
        self.processSubagentCount = processSubagentCount
        self.processCount = processCount
        self.processDuration = processDuration
        self.processStartedAt = processStartedAt
        self.processState = processState
        self.processSteps = processSteps
        self.processPlan = processPlan
        self.processCurrentStepTitle = processCurrentStepTitle
        self.showsHeader = showsHeader
        self.contextTimestamp = contextTimestamp
        self.messageDate = messageDate
        self.actions = actions
        self.isPendingInteraction = isPendingInteraction
        self.showsCollaborationSentStatus = showsCollaborationSentStatus
        self.messageStatus = messageStatus
        self.images = images
    }

    enum NativeStyle: Hashable {
        case user
        case agent
        case process
    }

    var processLanguageCode: String?

    func processSummaryText(now: Date = Date(), advancing: Bool = false, includesCurrentStep: Bool = true,
                            languageCode: String? = nil) -> String {
        let duration = advancing && processState == .running
            ? processStartedAt.flatMap { ConversationProcessPresentation.durationText(
                startedAt: $0, endingAt: now, showSeconds: true, fractionDigits: 0) }
                ?? processDuration
            : processDuration
        let language = languageCode ?? processLanguageCode ?? "en"
        if processLayout == .elapsed, processState == .running, let duration {
            return (language.hasPrefix("zh") ? "已工作 " : "Working for ")
                + ConversationProcessPresentation.elapsedLabel(duration, languageCode: language)
        }
        if processLayout == .tools, let label = ExecutionToolLabel.summary(processSteps[...], live: processState == .running, language: language) {
            return [label.title, label.preview].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " ")
        }
        return ConversationProcessPresentation(state: processState, count: processCount ?? 0,
            duration: duration, currentStepTitle: includesCurrentStep ? processCurrentStepTitle : nil, subagentCount: processSubagentCount)
            .summary(languageCode: languageCode ?? processLanguageCode ?? "en")
    }

    var processSummary: String { processSummaryText() }

    var processPrimarySummary: String {
        processSummaryText(includesCurrentStep: false)
    }

    var processPlanProgressLabel: String? {
        guard let processPlan, processPlan.completionFraction != nil else { return nil }
        return processPlan.progressLabel(locale: Locale(identifier: processLanguageCode ?? "en"))
    }

    var processPresentation: ConversationProcessPresentation {
        ConversationProcessPresentation(state: processState, count: processCount ?? 0,
            duration: processDuration, currentStepTitle: processCurrentStepTitle, subagentCount: processSubagentCount)
    }
}

struct ChatTimelineImage: Hashable {
    let managedPath: String
    let displayURL: URL?
    let originalPath: String?
    var geometry: MessageImageGeometry? = nil
    var pin: ClientMessageImageResource.Pin? = nil
    @MainActor var resolvedGeometry: MessageImageGeometry? {
        displayURL.flatMap { ChatTimelineImageLoader.shared.geometry(for: $0) } ?? geometry
    }
}

struct AppKitChatRowReuseIdentity: Equatable {
    let id: String
    let contentRevision: Int
}

@MainActor
enum ConversationTimeSeparatorPolicy {
    static func applying(
        to rows: [AppKitChatTimelineRow],
        now: Date = Date(),
        calendar: Calendar = .current,
        locale: Locale = .current
    ) -> [AppKitChatTimelineRow] {
        var previousMessageDate: Date?
        return rows.map { row in
            var decorated = row
            decorated.timeSeparatorText = nil
            guard let date = row.messageDate else { return decorated }
            defer { previousMessageDate = date }
            guard let text = ConversationTimeSeparatorText.label(
                for: date, after: previousMessageDate, now: now,
                calendar: calendar, locale: locale
            ) else { return decorated }
            decorated.timeSeparatorText = text
            var hasher = Hasher()
            hasher.combine(row.contentRevision)
            hasher.combine(text)
            decorated.contentRevision = hasher.finalize()
            return decorated
        }
    }
}

enum AppKitChatRowReusePolicy {
    static func commonPrefixCount(
        previous: [AppKitChatRowReuseIdentity],
        next: [AppKitChatRowReuseIdentity]
    ) -> Int {
        zip(previous, next).prefix(while: ==).count
    }
}

@MainActor
extension AppKitChatTimelineRow {
    func readingTypography(_ requested: ConversationTypography) -> ConversationTypography {
        guard !isCoordinationCard, contentSurfaceRole != .interaction, nativeStyle != .process, !isWorkspaceCard, !isCollaboration,
              collaborationRoute == nil, !hasInputCard, executionPlan == nil else { return .classic }
        return requested
    }
}

/// Shared leading coordinates for the native and hosted macOS reply renderers.
enum ReplyLeadingLayout {
    static var contentLeading: CGFloat { cardLeading + MessageCardMetrics.contentInset }
    static let cardLeading: CGFloat = 2
    static var processLeadingAdjustment: CGFloat { contentLeading - cardLeading }

    static func cardLeading(for row: AppKitChatTimelineRow, skin: ConversationSkin) -> CGFloat {
        if row.nativeStyle == .user {
            return contentLeading + (skin.surface(for: .assistant) == .legacy ? MessageCardMetrics.contentInset : 0)
        }
        if row.nativeStyle == .process { return contentLeading }
        if row.nativeStyle == .agent, skin.surface(for: row.contentSurfaceRole) == .legacy {
            return contentLeading
        }
        return cardLeading
    }

    static func additionalCardInset(for row: AppKitChatTimelineRow, skin: ConversationSkin) -> CGFloat {
        // Process widths already reserve their leading adjustment in the width policy.
        if row.nativeStyle == .user { return cardLeading(for: row, skin: skin) - cardLeading + MessageCardMetrics.contentInset }
        return row.nativeStyle == .agent ? cardLeading(for: row, skin: skin) - cardLeading : 0
    }
}

/// AppKit measurement on top of the shared `MessageBubbleWidthPolicy` clamp.
@MainActor
enum ChatBubbleWidthPolicy {
    static let titleFont = NSFont.systemFont(ofSize: 13, weight: .bold)
    static let metadataFont = NSFont.systemFont(ofSize: 10, weight: .semibold)
    static let headerGap: CGFloat = 12
    static let functionalCardMaximumWidth: CGFloat = 480
    static let maximumWidth = MessageBubbleWidthPolicy.maximumWidth
    static let minimumWidth = MessageBubbleWidthPolicy.minimumWidth
    static let horizontalPadding = MessageBubbleWidthPolicy.horizontalPadding
    static let collapsedProcessWidth = MessageBubbleWidthPolicy.collapsedProcessWidth

    /// Content-only measurement retained by the cell's existing Layout.
    @MainActor
    final class NaturalWidthMetrics {
        let fullWidth: Bool
        let bodyWidth: CGFloat
        let headerWidth: CGFloat
        let title: String
        let metadata: String

        convenience init(text: String, style: AppKitChatTimelineRow.NativeStyle, title: String,
             metadata: String, typography: ConversationTypography) {
            let fullWidth = MessageBubbleWidthPolicy.requiresFullWidthLayout(text)
            let bodyWidth: CGFloat
            if fullWidth {
                bodyWidth = 0
            } else {
                let attributed = NativeMarkdownTextCache.shared.value(text: text, style: style, typography: typography)
                // Use the body's TextKit configuration, not NSStringDrawing
                // plus a spare character. A finite probe above the card ceiling
                // measures short content tightly while long content still clamps.
                // The existing bounded workspace and row metrics retain this work.
                bodyWidth = NativeTextKitLayout.size(of: attributed, width: 4096).width
            }
            self.init(fullWidth: fullWidth, bodyWidth: bodyWidth, title: title, metadata: metadata)
        }

        init(fullWidth: Bool, bodyWidth: CGFloat, title: String, metadata: String) {
            self.fullWidth = fullWidth
            self.bodyWidth = bodyWidth
            self.title = title
            self.metadata = metadata
            let titleWidth = ceil((title as NSString).size(withAttributes: [.font: titleFont]).width)
            let metadataWidth = ceil((metadata as NSString).size(withAttributes: [.font: metadataFont]).width)
            headerWidth = titleWidth + metadataWidth + headerGap
        }
    }

    static func prepareWidth(for row: AppKitChatTimelineRow, typography: ConversationTypography,
                             reusing previous: NaturalWidthMetrics?) -> NaturalWidthMetrics? {
        guard !row.isWorkspaceCard, row.scheduledTrigger == nil, row.automationDisclosure == nil, row.nativeStyle != .process,
              row.collaborationRoute == nil, row.interaction == nil, !row.hasInputCard, row.executionPlan == nil, !row.isCoordinationCard else { return nil }
        let title = row.showsHeader ? row.title : ""
        let metadata = row.showsHeader ? row.metadata : ""
        if let previous, previous.title == title, previous.metadata == metadata { return previous }
        return NaturalWidthMetrics(text: row.nativeText, style: row.nativeStyle,
            title: title, metadata: metadata, typography: typography)
    }

    static func preferredWidth(
        text: String,
        style: AppKitChatTimelineRow.NativeStyle,
        title: String,
        metadata: String,
        processWidth: CGFloat = 0,
        availableWidth: CGFloat = maximumWidth,
        typography: ConversationTypography = .classic,
        prepared: NaturalWidthMetrics? = nil
    ) -> CGFloat {
        let metrics = prepared ?? NaturalWidthMetrics(text: text, style: style,
            title: title, metadata: metadata, typography: typography)
        let widthCeiling = (style == .agent || style == .user) ? availableWidth : maximumWidth
        return MessageBubbleWidthPolicy.preferredWidth(
            bodyWidth: metrics.fullWidth ? widthCeiling - horizontalPadding : metrics.bodyWidth,
            headerWidth: metrics.headerWidth, processWidth: processWidth,
            availableWidth: availableWidth, widthCeiling: widthCeiling)
    }

    static func cardWidth(for row: AppKitChatTimelineRow, availableWidth: CGFloat, typography: ConversationTypography = .classic,
                          prepared: NaturalWidthMetrics? = nil, imageGeometries: [MessageImageGeometry?]? = nil,
                          previousCardWidth: CGFloat? = nil) -> CGFloat {
        if row.interaction != nil { return min(functionalCardMaximumWidth, MessageBubbleWidthPolicy.fullAvailableWidth(laneWidth: availableWidth)) }
        if row.isCoordinationCard { return min(780, MessageBubbleWidthPolicy.fullAvailableWidth(laneWidth: availableWidth)) }
        if row.isWorkspaceCard {
            return WorkspaceMessageCardLayout.cardWidth(in: availableWidth)
        }
        let contentLaneWidth = row.nativeStyle == .user ? availableWidth * (2.0 / 3.0) : availableWidth
        let laneWidth = MessageBubbleWidthPolicy.fullAvailableWidth(laneWidth: contentLaneWidth)
        let isFunctionalCard = row.nativeStyle == .agent
            && (row.contentSurfaceRole != .assistant || row.hasInputCard || row.executionPlan != nil)
        let fullAvailableWidth = isFunctionalCard ? min(laneWidth, functionalCardMaximumWidth) : laneWidth
        if row.scheduledTrigger?.receipt != nil || row.automationDisclosure != nil {
            return min(fullAvailableWidth, ConversationAutomationReceiptCard.maximumWidth)
        }
        if row.scheduledTrigger != nil { return fullAvailableWidth }
        if row.nativeStyle == .process {
            if row.processStep != nil || row.phaseButtonLabel != nil ||
                (row.processLayout == .tools && row.processSteps.count == 1) {
                return MessageBubbleWidthPolicy.fullAvailableWidth(laneWidth: availableWidth - ReplyLeadingLayout.processLeadingAdjustment)
            }
            if row.isExpanded {
                return MessageBubbleWidthPolicy.processCardWidth(summaryWidth: 0, expanded: true,
                    laneWidth: availableWidth - ReplyLeadingLayout.processLeadingAdjustment)
            }
            // On width-only updates the completed heading has no lane-dependent
            // inputs. Rebuilding its progress label would also walk the plan.
            if row.processState != .running, row.messageHandlers?.isEmpty != false, let previousCardWidth {
                return previousCardWidth
            }
            let summaryWidth = ceil((row.processPrimarySummary as NSString).size(withAttributes: [
                .font: NSFont.monospacedDigitSystemFont(ofSize: 12, weight: .medium)
            ]).width)
            let secondaryWidth = row.processCurrentStepTitle.map {
                ceil(($0 as NSString).size(withAttributes: [
                    .font: NSFont.systemFont(ofSize: 12)
                ]).width)
            } ?? 0
            let progressWidth = row.processPlanProgressLabel.map {
                ceil(($0 as NSString).size(withAttributes: [
                    .font: NSFont.systemFont(ofSize: 12, weight: .semibold)
                ]).width)
            } ?? 0
            // Preserve the complete collapsed single-line heading.
            return max(MessageBubbleWidthPolicy.minimumWidth,
                summaryWidth + (progressWidth > 0 ? progressWidth + 8 : 0) + 66,
                secondaryWidth > 0 ? secondaryWidth + 40 : 0)
        }
        if row.collaborationRoute != nil {
            return fullAvailableWidth
        }
        let preferred = preferredWidth(
            text: row.nativeText,
            style: row.nativeStyle,
            title: row.showsHeader ? row.title : "",
            metadata: row.showsHeader ? row.metadata : "",
            processWidth: row.processCount == nil ? 0 : collapsedProcessWidth,
            availableWidth: fullAvailableWidth,
            typography: typography,
            prepared: prepared
        )
        return row.images.isEmpty ? preferred : max(preferred, MessageImageGalleryLayout.cardWidth(
            bodyWidth: max(0, preferred - horizontalPadding), geometries: imageGeometries ?? row.imageGeometries, laneWidth: contentLaneWidth))
    }
}

struct NativeCollaborationRoutePresentation: Hashable {
    enum DestinationKind: Hashable {
        case existingSession
        case newSession
    }

    let destinationKind: DestinationKind
    let routeLabel: String
    let sourceLabel: String
    let sourceSession: String
    let sourceProject: String
    let targetLabel: String
    let targetName: String
    let targetProject: String
}

typealias AppKitChatTimelinePosition = ConversationViewportPosition

enum LiveResizeRowReflowPolicy {
    static func indexes(
        rowCount: Int,
        visibleRows: NSRange
    ) -> IndexSet {
        guard rowCount > 0 else { return [] }
        guard visibleRows.location != NSNotFound else { return [] }
        let lowerBound = min(rowCount, visibleRows.location)
        let upperBound = min(rowCount, visibleRows.location + visibleRows.length)
        return IndexSet(integersIn: lowerBound..<upperBound)
    }
}

/// Preserve native containers for provably plain suffix additions. Rich changes,
/// replacement/shrink, attachments and disclosure transitions keep SDK reset.
enum SDKRowContainerResetPolicy {
    static func canRetainForAppend(previous: AppKitChatTimelineRow, next: AppKitChatTimelineRow) -> Bool {
        guard previous.id == next.id, previous.nativeStyle == next.nativeStyle,
              next.nativeStyle == .agent,
              previous.isPendingInteraction == next.isPendingInteraction,
              previous.isWorkspaceCard == next.isWorkspaceCard,
              previous.isCommentary == next.isCommentary,
              previous.showsMessageStatusBar == next.showsMessageStatusBar,
              previous.timeSeparatorHeight == next.timeSeparatorHeight,
              previous.scheduledMessageSource == nil, next.scheduledMessageSource == nil,
              previous.title == next.title, previous.metadata == next.metadata,
              previous.showsHeader == next.showsHeader, previous.isExpanded == next.isExpanded,
              previous.showsReplyActions == next.showsReplyActions,
              (previous.replyIdentity == nil) == (next.replyIdentity == nil),
              previous.images.isEmpty, next.images.isEmpty,
              previous.actions.isEmpty, next.actions.isEmpty,
              previous.executionPlan == nil, next.executionPlan == nil,
              previous.interaction == nil, next.interaction == nil,
              !previous.hasInputCard, !next.hasInputCard,
              !previous.isCoordinationCard, !next.isCoordinationCard,
              previous.coordinationProgress == nil, next.coordinationProgress == nil,
              previous.scheduledTrigger == nil, next.scheduledTrigger == nil,
              previous.collaborationRoute == nil, next.collaborationRoute == nil,
              !previous.isCollaboration, !next.isCollaboration,
              previous.rawStatusText.isEmpty, next.rawStatusText.isEmpty,
              !previous.nativeText.isEmpty,
              next.nativeText.utf8.count > previous.nativeText.utf8.count,
              next.nativeText.utf8.starts(with: previous.nativeText.utf8) else { return false }
        // Check only newly appended bytes, not the complete Markdown document.
        // Formatting delimiters can shrink/restructure an earlier fragment.
        return !next.nativeText.utf8.dropFirst(previous.nativeText.utf8.count).contains { byte in
            switch byte {
            case 9, 10, 13, 35, 36, 40, 41, 42, 45, 46, 58, 60, 62, 91, 92, 93, 95, 96, 124, 126: true
            default: false
            }
        }
    }
}
