import AppKit
import CorptieClientCore
import CorptieConversation
import SwiftUI

/// Value-only projection context; the View retains all cache, task and viewport ownership.
@MainActor
struct ConversationNativeRowBuilder {
    let sessionTitle: String?
    let workingDirectory: String?
    let allowsFork: Bool
    let forkUnavailableReason: String?
    let imageURL: (String) -> URL?
    var replyQuestions: [String: String] = [:]
    var executionTurn: ConversationExecutionTurn? = nil
    var replyIdentity: ConversationReplyIdentity? = nil

    func applyingReplyIdentity(to rows: [AppKitChatTimelineRow], entries: [ChatDisplayEntry]) -> [AppKitChatTimelineRow] {
        guard rows.count == entries.count else { return rows }
        var result = rows
        // Reused prefix rows may already have a header. Recompute ownership
        // without changing content revisions or invalidating text caches.
        var hasReply = false
        var activeTurnID: String?
        for index in entries.indices {
            let entry = entries[index]
            var isReply = true
            if case .message(let item) = entry.kind {
                let kind = ConversationPresentationKind.resolve(type: item.type, presentationRole: item.presentationRole)
                if kind == .userMessage {
                    hasReply = false
                    activeTurnID = nil
                }
                isReply = kind == .agentMessage && item.coordinationEvent == nil && item.messageOrigin != "scheduled_task"
            }
            var identity: ConversationReplyIdentity?
            if isReply {
                let turnID = chatDisplayEntryTurnId(entry)
                if !hasReply || (!turnID.isEmpty && activeTurnID != nil && activeTurnID != turnID) {
                    identity = replyIdentity
                }
                hasReply = true
                if !turnID.isEmpty { activeTurnID = turnID }
            }
            if result[index].replyIdentity != identity { result[index].replyIdentity = identity }
        }
        return result
    }

    func nativeAppKitRow(
        _ entry: ChatDisplayEntry,
        expandedTurnIds: Set<String>,
        recordRowID: String? = nil
    ) -> AppKitChatTimelineRow {
        if let group = entry.automationGroup {
            let controls = group.rows(expanded: expandedTurnIds)
            func button(_ control: ConversationAutomationRow, revision: Int) -> AppKitChatTimelineRow {
                var row = AppKitChatTimelineRow(id: control.id, contentRevision: revision, nativeText: "",
                    copyText: "", nativeStyle: .agent, title: "", metadata: "",
                    expandableTurnId: control.key, isExpanded: control.expanded)
                row.isSystemNotice = true
                return row
            }
            var header = button(controls[0], revision: appKitContentRevision(entry, expandedTurnIds: expandedTurnIds))
            let children = controls.dropFirst().map { control -> AppKitChatTimelineRow in
                var child: AppKitChatTimelineRow
                if case .record(let index) = control.content {
                    child = nativeAppKitRow(.init(kind: .message(group.items[index])),
                        expandedTurnIds: expandedTurnIds, recordRowID: control.id)
                } else {
                    var hash = Hasher()
                    hash.combine(AppLanguageController.shared.languageCode)
                    hash.combine(control)
                    child = button(control, revision: hash.finalize())
                    child.automationDisclosure = MacAutomationDisclosure(control)
                }
                child.processParentID = entry.id
                return child
            }
            header.automationDisclosure = MacAutomationDisclosure(controls[0], children: children)
            return header
        }
        if entry.mediaItems.count > 1 {
            let rows = entry.mediaItems.map { nativeAppKitRow(.init(kind: .message($0)), expandedTurnIds: expandedTurnIds) }
            var row = rows[0]
            row.images = rows.flatMap(\.images)
            row.memorySourceItemIDs = rows.flatMap(\.memorySourceItemIDs)
            row.contentRevision = rows.reduce(0) { $0 &+ $1.contentRevision }
            return row
        }
        let text: String
        let rawStatusText: String
        let copyText: String
        let style: AppKitChatTimelineRow.NativeStyle
        let title: String
        let metadata: String
        let expandableTurnId: String?
        let isExpanded: Bool
        var processSubagentCount = 0
        var processCount: Int?
        var processDuration: String?
        var processStartedAt: Date?
        var processState: AppKitChatTimelineRow.ProcessState = .completed
        var processSteps: [NativeExecutionTimelineStep] = []
        var processPlan: ConversationExecutionPlan?
        var processCurrentStepTitle: String?
        var showsHeader: Bool
        var contextTimestamp: String
        var messageDate: Date?
        let isCollaboration: Bool
        let collaborationRoute: NativeCollaborationRoutePresentation?
        var actions: [AppKitChatTimelineRow.Action]
        let isPendingInteraction: Bool
        let showsCollaborationSentStatus: Bool
        let messageStatus: UserMessageStatusPresentation?
        var images: [ChatTimelineImage] = []
        var scheduledTrigger: ScheduledTriggerPresentation?
        var isStreamingReply = false
        switch entry.kind {
        case .message(let item):
            let presentationKind = ConversationPresentationKind.resolve(type: item.type, presentationRole: item.presentationRole)
            let isCollaborationMessage = presentationKind == .collaborationMessage || presentationKind == .collaborationConfirmation
            if item.type == "agentMessage", !isCollaborationMessage {
                let active = ["running", "inprogress", "in_progress", "streaming"]
                isStreamingReply = active.contains(item.turnStatus.lowercased())
                    && (item.status.map { active.contains($0.lowercased()) } ?? true)
            }
            if item.sourceType == "local_delivery_failed" {
                messageStatus = UserMessageStatusPresentation(authoritativeStatus: nil, legacyStatus: nil, localDeliveryState: item.status == "unknown" ? "送达状态未确认" : "发送失败", processingError: item.processingError)
            } else {
                messageStatus = presentationKind == .userMessage && !item.timelineIsWithdrawn ? UserMessageStatusPresentation(
                    authoritativeStatus: item.userMessageStatus,
                    legacyStatus: item.status,
                    queuePosition: item.queuePosition,
                    processingError: item.processingError,
                    executionBlock: item.executionBlock
                ) : nil
            }
            images = (item.images ?? []).map { image in
                ChatTimelineImage(
                    managedPath: image.managedPath,
                    displayURL: imageURL(image.managedPath),
                    originalPath: image.originalPath,
                    geometry: MessageImageGeometry(pixelWidth: image.pixelWidth, pixelHeight: image.pixelHeight),
                    pin: image.pin
                )
            }
            if item.sourceType == "local_submission" || item.sourceType == "local_acknowledgement" || item.sourceType == "local_delivery_failed" {
                images += (item.localDraftImages ?? []).compactMap { image in
                    guard let local = image.local else { return nil }
                    return ChatTimelineImage(managedPath: "local-draft:" + image.id,
                        displayURL: local.fileURL, originalPath: nil, geometry: nil)
                }
            }
            let collaboration = nativeCollaborationCardPresentation(
                for: item,
                currentSessionTitle: sessionTitle
            )
            let collaborationPreview = collaboration.map { CollaborationBodyPreview($0.messageText) }
            let collaborationDisclosureID = collaborationPreview?.canExpand == true
                ? CollaborationBodyPreview.expansionID(for: item.id) : nil
            let collaborationExpanded = collaborationDisclosureID.map { expandedTurnIds.contains($0) } ?? false
            let collapsedCollaboration = collaborationDisclosureID != nil && !collaborationExpanded
            let specialEvent = nativeAutomationCardPresentation(for: item)
                ?? nativeSystemEventCardPresentation(for: item)
            if let specialEvent, specialEvent.detailsMarkdown != nil {
                let id = ScheduledTriggerPresentation.expansionID(for: item.id)
                scheduledTrigger = .init(text: specialEvent.receipt == nil ? specialEvent.messageText : "",
                    isExpanded: expandedTurnIds.contains(id), expansionID: id, receipt: specialEvent.receipt)
            }
            style = !isCollaborationMessage && specialEvent == nil && item.type == "userMessage" ? .user : .agent
            copyText = item.type == "userInput" && item.userInput?.schemaVersion == 1
                ? item.userInput.map(userInputCopyText) ?? ChatTimelineRowRouting.copyText(for: item)
                : collaboration?.messageText ?? specialEvent?.messageText
                    ?? AssistantIntroductionPresentation.localizedText(for: item)
                    ?? ChatTimelineRowRouting.copyText(for: item)
            let supplementalText = nativeTimelineSupplementalText(for: item)
            let displayedText = nativeTimelineText(for: item)
            let presentedText = collapsedCollaboration
                ? (collaborationPreview?.text ?? "")
                : collaboration?.bodyMarkdown ?? specialEvent?.detailsMarkdown ?? specialEvent?.bodyMarkdown ?? (supplementalText.isEmpty
                ? displayedText
                : "\(displayedText)\n\n\(supplementalText)")
            let existingImageURLs = Set(images.compactMap(\.displayURL))
            let parsedImages = collapsedCollaboration ? [] : ConversationMessageImageReferenceCache.shared.references(messageID: item.id, text: presentedText)
            let markdownImages = MessageMarkdownImageResolver.references(
                in: presentedText,
                baseDirectory: workingDirectory, parsed: parsedImages
            )
            let markdownImageSources = Set(markdownImages.map(\.source))
            images.append(contentsOf: markdownImages.compactMap { reference in
                guard !existingImageURLs.contains(reference.url) else { return nil }
                return ChatTimelineImage(
                    managedPath: "markdown:\(reference.url.absoluteString)",
                    displayURL: messageResourceURL(itemID: item.id, destination: reference.url.absoluteString),
                    originalPath: nil
                )
            })
            text = collapsedCollaboration ? presentedText : ClickableMessageText.markdown(
                from: MessageImageGalleryLayout.bodyText(ConversationMessageImageReference.removing(
                        parsedImages.filter { markdownImageSources.contains($0.source) },
                        from: presentedText), hasImages: !images.isEmpty),
                baseDirectory: workingDirectory, streaming: isStreamingReply
            )
            let isOrdinaryMessage = !isCollaborationMessage && specialEvent == nil
                && (item.type == "userMessage" || item.type == "agentMessage")
            let scheduledSource = item.messageOrigin == "scheduled_task"
                ? ConversationEventText(languageCode: AppLanguageController.shared.languageCode).messageSource(name: item.automationName) : nil
            title = scheduledSource ?? collaboration?.title ?? specialEvent?.title ?? (isOrdinaryMessage ? "" : item.title)
            metadata = collaboration?.metadata ?? specialEvent?.metadata ?? (isOrdinaryMessage ? "" : nativeTimelineMetadata(for: item))
            showsHeader = !isOrdinaryMessage || scheduledSource != nil
            contextTimestamp = isOrdinaryMessage ? nativeTimelineMetadata(for: item) : ""
            messageDate = isOrdinaryMessage
                ? item.createdAt.flatMap(ISO8601DateFormatter.corptieThreadItemDate(from:))
                : nil
            // Reuse the existing per-message disclosure key and revision path;
            // its historical helper name does not change checklist semantics.
            let checklistDisclosureID = item.executionPlan?.isExecutionChecklist != true ? nil
                : ScheduledTriggerPresentation.expansionID(for: item.id)
            let coordinationDisclosureID = item.coordinationEvent.map { _ in CoordinationSummaryContent.expansionID(for: item.id) }
            let triggerDisclosureID = scheduledTrigger?.receipt?.hasDetails == false
                ? nil : scheduledTrigger?.expansionID
            expandableTurnId = coordinationDisclosureID ?? collaborationDisclosureID ?? triggerDisclosureID ?? checklistDisclosureID
            isExpanded = coordinationDisclosureID.map { expandedTurnIds.contains($0) } ?? (collaborationDisclosureID != nil ? collaborationExpanded
                : checklistDisclosureID.map { expandedTurnIds.contains($0) } ?? false)
            processCount = nil
            processDuration = nil
            processStartedAt = nil
            if presentationKind == .agentMessage,
               let reply = item.renderedReplyAssociation {
                actions = [.init(id: item.id + ":original-question",
                    label: reply.label(question: replyQuestions[reply.replyToMessageId]),
                    isDestructive: false, kind: .locateMessage(messageID: reply.replyToMessageId))]
                    + nativeTimelineActions(for: item)
            } else {
                actions = nativeTimelineActions(for: item)
            }
            if item.type == "userMessage", ["preparing", "unknown"].contains(item.userMessageStatus ?? ""),
               ["PROVIDER_RECEIPT_PENDING", "PROVIDER_RECEIPT_PENDING_AFTER_RESTART"].contains(item.executionBlock?.code),
               let taskID = item.taskId {
                actions.append(.init(id: item.id + ":end-receipt-wait", label: L10n("结束等待"),
                    isDestructive: false, kind: .endReceiptWait(taskID: taskID)))
            }
            if let id = collaborationDisclosureID {
                actions.append(.init(id: id, label: isExpanded ? L10n("Collapse") : L10n("展开全文"),
                    isDestructive: false, kind: .toggleMessageExpansion(id: id)))
            }
            isPendingInteraction = (item.type == "choice" || item.type == "userInput")
                && item.status == "pending"
            showsCollaborationSentStatus = collaboration != nil
                && (item.collaborationConfirmationStatus ?? item.status ?? "").lowercased() == "confirmed"
            rawStatusText = ""
            isCollaboration = isCollaborationMessage
            collaborationRoute = collaboration?.route
        case .process(let turnId, let items):
            messageStatus = nil
            processPlan = items.last(where: { $0.executionPlan?.schemaVersion == 1 })?.executionPlan
            images = items.filter { $0.type != "imageView" }.flatMap { item in
                let managed = (item.images ?? []).map { image in
                    ChatTimelineImage(
                        managedPath: image.managedPath,
                        displayURL: imageURL(image.managedPath),
                        originalPath: image.originalPath, pin: image.pin
                    )
                }
                let local: [ChatTimelineImage] = (item.sourceType == "local_submission" || item.sourceType == "local_acknowledgement" || item.sourceType == "local_delivery_failed")
                    ? (item.localDraftImages ?? []).compactMap { image in
                        guard let local = image.local else { return nil }
                        return ChatTimelineImage(managedPath: "local-draft:" + image.id,
                            displayURL: local.fileURL, originalPath: nil)
                    } : []
                return managed + local
            }
            processSteps = NativeExecutionTimelineProjection.steps(for: items, isReplyTail: entry.isReplyTail)
            let hasProcessDetails = entry.processLayout.hasDetails(steps: processSteps, failureDetail: entry.processFailureDetail)
            let turn = ConversationExecutionTurn.resolve(entry, current: executionTurn)
            let disclosureID = entry.processDisclosureID(resolvedTurn: turn)
            let expanded = hasProcessDetails && expandedTurnIds.contains(disclosureID)
            if expanded {
                let needsNativeText = !images.isEmpty && !processSteps.isEmpty
                let processStepsText = needsNativeText ? NativeExecutionTimelineProjection.plainText(for: processSteps) : ""
                // Provider metadata is diagnostic data, not conversation content.
                // Keep the visible and copied process text on the same semantic projection.
                rawStatusText = ""
                // A reply that failed before it produced a single step has no
                // diagnostics of its own. The reported reason is then the whole
                // body; without it the card is advertised as expandable and
                // opens to nothing.
                let failureDetail = processSteps.isEmpty ? (entry.processFailureDetail ?? "") : processStepsText
                copyText = failureDetail
                text = failureDetail
            } else {
                rawStatusText = ""
                copyText = ""
                text = ""
            }
            style = .process
            title = ""
            metadata = ""
            expandableTurnId = hasProcessDetails ? disclosureID : nil
            isExpanded = expanded
            processSubagentCount = ConversationExecutionProjection.subagentCount(for: items)
            processCount = ConversationExecutionProjection.displayedCount(for: items)
            processDuration = entry.processLayout == .tools ? nil : executionProcessDurationText(for: items)
            processState = turn?.processState ?? entry.processReplyState
                ?? (entry.processReplyCompleted ? .completed : projectedProcessState(for: items))
            let replyStart = (turn?.startedAt ?? entry.replyStartedAt).flatMap(ISO8601DateFormatter.corptieThreadItemDate(from:))
                ?? ConversationProcessPresentation.startedAt(for: items)
            processStartedAt = entry.processLayout != .tools && processState == .running ? replyStart : nil
            if entry.processLayout != .tools, turn != nil || entry.processReplyState != nil, let start = replyStart {
                // Segment end times do not stop the aggregate reply clock.
                let end = processState == .running ? Date() : turn?.endedAt.flatMap(ISO8601DateFormatter.corptieThreadItemDate(from:)) ?? items.flatMap { [$0.processEndedAt, $0.createdAt] }
                    .compactMap { $0.flatMap(ISO8601DateFormatter.corptieThreadItemDate(from:)) }.max()
                processDuration = end.flatMap { ConversationProcessPresentation.durationText(
                    startedAt: start, endingAt: $0, showSeconds: processState == .running) }
            }
            if processState == .running, let action = processSteps.last?.currentActionTitle {
                processCurrentStepTitle = L10n(action)
            }
            showsHeader = false
            contextTimestamp = ""
            messageDate = nil
            actions = []
            isPendingInteraction = false
            showsCollaborationSentStatus = false
            isCollaboration = false
            collaborationRoute = nil
        }
        if case .message(let item) = entry.kind, item.coordinationEvent != nil {
            actions = []
            showsHeader = false
        }
        var row = AppKitChatTimelineRow(
            id: recordRowID ?? entry.id,
            contentRevision: appKitContentRevision(entry, expandedTurnIds: expandedTurnIds),
            nativeText: text,
            rawStatusText: rawStatusText,
            copyText: copyText,
            nativeStyle: style,
            title: title,
            metadata: metadata,
            isCollaboration: isCollaboration,
            collaborationRoute: collaborationRoute,
            expandableTurnId: expandableTurnId,
            isExpanded: isExpanded,
            processSubagentCount: processSubagentCount,
            processCount: processCount,
            processDuration: processDuration,
            processStartedAt: processStartedAt,
            processState: processState,
            processSteps: processSteps,
            processPlan: processPlan,
            processCurrentStepTitle: processCurrentStepTitle,
            showsHeader: showsHeader,
            contextTimestamp: contextTimestamp,
            messageDate: messageDate,
            actions: actions,
            isPendingInteraction: isPendingInteraction,
            showsCollaborationSentStatus: showsCollaborationSentStatus,
            messageStatus: messageStatus,
            images: images
        )
        if case .message(let item) = entry.kind, item.type == "userMessage" {
            row.messageHandlers = item.messageHandlers
            if let audio = item.audio, !item.timelineIsWithdrawn {
                row.voice = (item.id, audio)
            }
        }
        if case .message(let item) = entry.kind, let progress = item.coordinationProgress {
            row.coordinationProgress = progress
            row.contentRevision = progress.revision
        }
        if case .message(let item) = entry.kind, let event = item.coordinationEvent {
            row.coordinationEvent = event
        }
        if case .message(let item) = entry.kind {
            row.resourceItemID = item.timelineIsWithdrawn ? nil : item.id
            row.interaction = item.interaction
            row.interactionSourceID = item.interaction == nil ? nil : item.id
            row.failedSubmissionID = item.sourceType == "local_delivery_failed" ? item.id : item.localRetryMessageID
        }
        row.forkItemID = forkItemID(for: entry)
        row.scheduledTrigger = scheduledTrigger
        if case .message(let item) = entry.kind, item.messageOrigin == "scheduled_task" {
            row.scheduledMessageSource = ConversationEventText(languageCode: AppLanguageController.shared.languageCode)
                .messageSource(name: item.automationName)
        }
        if case .message(let item) = entry.kind, item.type == "userMessage",
           item.deletionAvailable == true {
            row.deletableMessageID = item.id
        }
        let isQueuedOrPaused = messageStatus?.kind == .queued || messageStatus?.kind == .processingPaused
        if case .message(let item) = entry.kind, item.type == "userMessage", isQueuedOrPaused {
            row.queuedMessageTaskID = item.taskId
        }
        if row.nativeStyle == .process {
            row.processLayout = entry.processLayout
            row.processPhases = ExecutionPhase.project(processSteps)
            row.processLanguageCode = AppLanguageController.shared.languageCode
            row.processFailureDetail = entry.processFailureDetail
        }
        if case .message(let item) = entry.kind, item.type == "userMessage" {
            if item.timelineIsWithdrawn {
                row.withdrawnMessageID = item.id
                row.nativeText = L10n("已撤回")
                row.forkItemID = nil
                row.deletableMessageID = nil
                row.queuedMessageTaskID = nil
            } else if item.withdrawalAvailable == true || item.deletionAvailable == true || isQueuedOrPaused {
                row.withdrawableMessageID = item.id
            }
        }
        row.forkUnavailableReason = forkUnavailableReason(for: entry)
        if case .message(let item) = entry.kind {
            row.isSystemNotice = item.type == "system"
            if item.coordinationEvent == nil, item.coordinationProgress == nil,
               !item.timelineIsWithdrawn, !item.id.isEmpty, !isCollaboration, scheduledTrigger == nil,
               item.type == "userMessage" || item.type == "agentMessage" {
                row.memorySourceItemIDs = [item.id]
            }
            row.isStreamingReply = isStreamingReply
            row.showsReplyActions = item.coordinationEvent == nil && item.type == "agentMessage" && item.presentationRole == "final_answer"
                && item.messageOrigin != "scheduled_task"
                && ["complete", "completed", "interrupted", "cancelled", "canceled", "failed"].contains(item.turnStatus)
            row.isCommentary = ConversationPresentationKind.isCommentary(
                type: item.type, presentationRole: item.presentationRole)
            if item.type == "choice", row.collaborationRoute == nil, !row.isCollaboration {
                row.approval = .init(itemID: item.id, status: item.status, options: (item.options ?? []).map {
                    .init(id: $0.id, label: $0.label, role: $0.role, selected: $0.selected)
                })
            } else if item.type == "userInput", item.userInput?.schemaVersion == 1 {
                row.userInput = item.userInput
                row.userInputItemID = item.id
                row.userInputStatus = item.status
            } else if (item.type == "executionPlan" || item.type == "plan" || item.type == "executionChecklist"),
                      let plan = item.executionPlan, plan.schemaVersion == 1 {
                row.executionPlan = plan
            }
        }
        return row
    }

    private func messageResourceURL(itemID: String, destination: String) -> URL? {
        if let url = URL(string: destination), ["http", "https"].contains(url.scheme?.lowercased() ?? "") { return url }
        guard let base = imageURL(""), var parts = URLComponents(url: base, resolvingAgainstBaseURL: false),
              parts.path.hasSuffix("/images") else { return nil }
        parts.path = String(parts.path.dropLast("images".count)) + "resources"
        parts.queryItems = [.init(name: "itemId", value: itemID), .init(name: "path", value: destination)]
        return parts.url
    }

    private func userInputCopyText(_ request: ConversationUserInput) -> String {
        request.questions.map { question in
            let heading = [question.header, question.question].filter { !$0.isEmpty }.joined(separator: "\n")
            let options = (question.options ?? []).map { option in
                option.description.isEmpty ? option.label : "\(option.label) — \(option.description)"
            }
            return ([heading] + options).joined(separator: "\n")
        }.joined(separator: "\n\n")
    }

    func forkItemID(for entry: ChatDisplayEntry) -> String? {
        if case .message(let item) = entry.kind,
           ClientSessionForkAPI.isForkPoint(type: item.type, role: item.presentationRole, turnStatus: item.turnStatus),
           allowsFork {
            return item.id
        }
        return nil
    }

    func forkUnavailableReason(for entry: ChatDisplayEntry) -> String? {
        guard !allowsFork, forkUnavailableReason != nil else { return nil }
        if case .message(let item) = entry.kind,
           ClientSessionForkAPI.isForkPoint(type: item.type, role: item.presentationRole, turnStatus: item.turnStatus) {
            return forkUnavailableReason
        }
        return nil
    }

    private func nativeTimelineMetadata(for item: CodexThreadItem) -> String {
        nativeTimelineTimestampText(createdAt: item.createdAt)
    }

    private func nativeTimelineText(for item: CodexThreadItem) -> String {
        AssistantIntroductionPresentation.localizedText(for: item) ?? ChatTimelineRowRouting.displayText(for: item)
    }

    private func nativeTimelineSupplementalText(for item: CodexThreadItem) -> String {
        var sections: [String] = []
        if item.type == "userInput" {
            switch item.status {
            case "submitted": sections.append("已提交，等待会话更新")
            case "dispatching": sections.append("正在提交，等待确认")
            case "unknown": sections.append("提交结果待同步，请勿重复提交")
            case "expired": sections.append("此问题已失效")
            case "cancelled": sections.append("已取消请求")
            default: break
            }
        }
        if let fileChanges = item.fileChanges, !fileChanges.isEmpty {
            let paths = fileChanges.map { change in
                let marker = switch change.kind {
                case "add": "+"
                case "delete": "−"
                default: "•"
                }
                return "\(marker) `\(change.path)`"
            }
            sections.append((["**Changed Files**"] + paths).joined(separator: "\n"))
        }
        return sections.joined(separator: "\n\n")
    }

    private func nativeTimelineActions(for item: CodexThreadItem) -> [AppKitChatTimelineRow.Action] {
        if ConversationPresentationKind.resolve(
            type: item.type, presentationRole: item.presentationRole) == .collaborationConfirmation,
           item.displayedConfirmationStatus == "pending",
           let confirmationID = item.collaborationConfirmationId?.trimmingCharacters(in: .whitespacesAndNewlines),
           !confirmationID.isEmpty {
            return [
                .init(
                    id: "\(item.id):confirm",
                    label: L10n("确认发送"),
                    isDestructive: false,
                    kind: .collaborationConfirmation(id: confirmationID, approve: true)
                ),
                .init(
                    id: "\(item.id):cancel",
                    label: L10n("取消"),
                    isDestructive: true,
                    kind: .collaborationConfirmation(id: confirmationID, approve: false)
                )
            ]
        }

        if item.type == "choice" { return [] }
        if nativeTimelineAllowsChoiceActions(type: item.type, status: item.status),
           let options = item.options, !options.isEmpty {
            return options.map { option in
                .init(id: "\(item.id):\(option.id)", label: option.label,
                      isDestructive: option.role?.localizedCaseInsensitiveContains("deny") == true,
                      kind: .sendMessage(option.label))
            }
        }

        guard !(item.fileChanges ?? []).isEmpty else { return [] }
        return [
            .init(
                id: "\(item.id):review",
                label: L10n("Review"),
                isDestructive: false,
                kind: .reviewChanges(turnID: item.turnId)
            ),
            .init(
                id: "\(item.id):undo",
                label: L10n("Undo"),
                isDestructive: true,
                kind: .undoChanges(turnID: item.turnId)
            )
        ]
    }

    func appKitContentRevision(
        _ entry: ChatDisplayEntry,
        expandedTurnIds: Set<String>
    ) -> Int {
        var hasher = Hasher()
        if let group = entry.automationGroup {
            hasher.combine(group.revision)
            hasher.combine(AppLanguageController.shared.languageCode)
            hasher.combine(group.disclosureKeys(in: expandedTurnIds))
            return hasher.finalize()
        }
        if case .message(let item) = entry.kind,
           let reply = item.renderedReplyAssociation {
            hasher.combine(reply.requestId)
            hasher.combine(reply.replyToMessageId)
            hasher.combine(reply.sourceSessionId)
            hasher.combine(replyQuestions[reply.replyToMessageId])
        }
        hasher.combine(entry.id)
        hasher.combine(AppLanguageController.shared.languageCode)
        hasher.combine(forkItemID(for: entry))
        hasher.combine(forkUnavailableReason(for: entry))
        switch entry.kind {
        case .message(let item):
            hasher.combine(itemSignature(item))
            hasher.combine(expandedTurnIds.contains(CoordinationSummaryContent.expansionID(for: item.id)))
            hasher.combine(expandedTurnIds.contains(ScheduledTriggerPresentation.expansionID(for: item.id)))
            hasher.combine(expandedTurnIds.contains(CollaborationBodyPreview.expansionID(for: item.id)))
        case .process(let turnId, let items):
            let turn = ConversationExecutionTurn.resolve(entry, current: executionTurn)
            let expanded = (!items.isEmpty || !(entry.processFailureDetail ?? "").isEmpty)
                && expandedTurnIds.contains(entry.processDisclosureID(resolvedTurn: turn))
            hasher.combine(turn)
            hasher.combine(entry.processLayout)
            hasher.combine(entry.isReplyTail)
            hasher.combine(entry.processReplyCompleted)
            hasher.combine(entry.processReplyState)
            hasher.combine(entry.processFailureDetail)
            hasher.combine(entry.replyStartedAt)
            hasher.combine(AppLanguageController.shared.languageCode)
            hasher.combine(turnId)
            hasher.combine(expanded)
            hasher.combine(items.count)
            hasher.combine(items.first?.processStartedAt)
            hasher.combine(items.first?.processEndedAt)
            if let last = items.last {
                hasher.combine(last.turnStatus)
                hasher.combine(last.status)
                hasher.combine(last.id)
                hasher.combine(last.title)
                hasher.combine(last.type)
                hasher.combine(last.toolExecution?.name)
                if last.type == "contextCompaction" { hasher.combine(last.durationMs) }
                // A collapsed plan keeps the same row and title while its
                // progress changes. Invalidate that one row so the compact
                // current-step summary does not remain on the old revision.
                hasher.combine(last.executionPlan?.revision)
                hasher.combine(last.executionPlan?.continuation)
            }
            if expanded {
                items.forEach { hasher.combine(itemSignature($0)) }
            } else if entry.processLayout == .tools {
                // A parallel command can finish while the last call is unchanged.
                for item in items {
                    hasher.combine(item.id)
                    hasher.combine(item.status)
                    hasher.combine(item.toolExecution?.status)
                    hasher.combine(item.toolExecution?.name)
                    hasher.combine(item.toolExecution?.input)
                    if item.toolExecution?.status == "failed" { hasher.combine(item.toolExecution?.result) }
                }
            }
        }
        return hasher.finalize()
    }

    private func itemSignature(_ item: CodexThreadItem) -> String {
        let text = item.text.trimmingCharacters(in: .whitespacesAndNewlines)
        let presentationText = item.presentationText?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let managed = (item.images ?? []).map { $0.managedPath + ($0.pin?.cacheIdentity ?? "") }
        let imageSignature = (managed + (item.localDraftImages ?? []).map(\.id)).joined(separator: ",")
        var collaborationParts: [String] = []
        collaborationParts.append(item.collaborationProcessingStatus ?? "")
        collaborationParts.append(item.collaborationSenderName ?? "")
        collaborationParts.append(item.collaborationRecipientName ?? "")
        collaborationParts.append(item.collaborationInitiatorSessionId ?? "")
        collaborationParts.append(item.collaborationRecipientSessionId ?? "")
        collaborationParts.append(item.collaborationRecipientSessionTitle ?? "")
        collaborationParts.append(item.collaborationTaskTitle ?? "")
        collaborationParts.append(item.collaborationSourceWorkerSessionId ?? "")
        collaborationParts.append(item.collaborationTargetWorkerSessionId ?? "")
        collaborationParts.append(item.collaborationRelation ?? "")
        collaborationParts.append(item.collaborationRouteStatus ?? "")
        collaborationParts.append(item.collaborationRoutingVersion.map(String.init) ?? "")
        let collaborationSignature = collaborationParts.joined(separator: ":") + ":" + imageSignature
        var signatureParts: [String] = []
        signatureParts.append(item.id)
        if let card = item.interaction {
            signatureParts.append(card.definitionKey)
            signatureParts.append(card.spec["presentation"].text ?? "")
        }
        signatureParts.append(item.type)
        signatureParts.append(item.status ?? "")
        signatureParts.append(item.userMessageStatus ?? "")
        signatureParts.append(item.sourceType ?? "")
        signatureParts.append(item.localRetryMessageID ?? "")
        signatureParts.append(item.messageHandlers.map { String($0.hashValue) } ?? "")
        signatureParts.append(item.audio.map { "voice:\($0.map(\.sampleCount))" } ?? "")
        signatureParts.append(item.processingError ?? "")
        signatureParts.append(item.executionBlock?.code ?? "")
        signatureParts.append(item.executionBlock?.message ?? "")
        signatureParts.append(item.withdrawalAvailable == true ? "withdrawable" : "")
        signatureParts.append(item.timelineIsWithdrawn ? "withdrawn" : "")
        signatureParts.append(item.messageOrigin ?? "")
        signatureParts.append(item.automationId ?? "")
        signatureParts.append(item.automationName ?? "")
        signatureParts.append(item.automationRunStatus ?? "")
        signatureParts.append(item.automationReceipt?.revision ?? "")
        signatureParts.append(item.automationRunError ?? "")
        signatureParts.append(item.queuePosition.map(String.init) ?? "")
        signatureParts.append(item.turnStatus)
        signatureParts.append(item.executionPlan.map { "plan:\($0.revision)" } ?? "")
        if let owner = item.executionPlan?.logicalSessionId { signatureParts.append(owner) }
        signatureParts.append(item.executionPlan?.continuation.map { "continuation:\($0.state):\($0.generation):\($0.reason ?? "")" } ?? "")
        signatureParts.append(item.coordinationProgress.map { "coordination:\($0.revision)" } ?? "")
        signatureParts.append(item.toolExecution.map { "tool:\($0.hashValue)" } ?? "")
        if let duration = item.durationMs { signatureParts.append("duration:\(duration)") }
        signatureParts.append(item.changeSet.map { "changes:\($0.hashValue)" } ?? "")
        if item.type == "choice" { signatureParts.append(String(item.options.hashValue)) }
        signatureParts.append(item.userInput.map { "input:\($0.hashValue)" } ?? "")
        signatureParts.append(item.presentationRole ?? "")
        signatureParts.append(collaborationSignature)
        signatureParts.append("\(text.count)")
        signatureParts.append(String(text.suffix(96)))
        signatureParts.append("\(presentationText.count)")
        signatureParts.append(String(presentationText.suffix(96)))
        signatureParts.append(fileChangesSignature(item))
        return signatureParts.joined(separator: ":")
    }
}
