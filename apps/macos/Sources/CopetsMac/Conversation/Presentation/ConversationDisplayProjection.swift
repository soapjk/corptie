import AppKit
import CorptieClientCore
import CorptieConversation
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

typealias ChatDisplayEntry = ConversationEntry<CodexThreadItem>

extension ConversationEntry where Item == CodexThreadItem {
    /// The shortcut strip owns open checklists and deliveries. Neither takes
    /// a message slot from the transcript. Process groups already weigh zero.
    var transcriptWeight: Int {
        if case .message(let item) = kind {
            if let plan = item.executionPlan, plan.isExecutionChecklist, plan.closed != true { return 0 }
            if let kind = item.coordinationEvent?.kind, kind == "delivery" || kind == "failure" { return 0 }
        }
        return displayWeight
    }
}

/// Fold a complete turn before cutting the reading window. Cutting between
/// segments first would lose its primary process identity and count archived
/// commentary as if it were still visible.
func projectedDetailEntries(_ entries: [ChatDisplayEntry], errors: ConversationErrorProjection) -> [ChatDisplayEntry] {
    let rows = uniquedChatDisplayEntries(entries.filter { !errors.isErrorOnly($0) })
    return ConversationReplyProgressProjection.entries(ConversationAutomationGroup.grouping(rows))
}

struct DetailDisplayCache: Sendable {
    let sessionId: String
    let displayItems: [CodexThreadItem]
    let errors: ConversationErrorProjection
    let displayEntries: [ChatDisplayEntry]
    let totalDisplayEntryCount: Int
    let visibleMessageLimit: Int
    let signature: String
    let sourceSignature: String
    let isPresentationPrepared: Bool
    /// Non-nil only when the requested semantic viewport anchor was present
    /// in this bounded projection window.
    let restorationAnchorRowID: String?

    /// Saved positions from older clients can point at an error that still
    /// exists in history, but no longer has a row to restore or scroll to.
    func hidesErrorRow(_ rowID: String) -> Bool {
        if rowID.hasPrefix("message:") {
            return errors.hidesMessage(id: String(rowID.dropFirst("message:".count)))
        }
        guard rowID.hasPrefix("process:"), !displayEntries.contains(where: { $0.id == rowID }) else { return false }
        var turn = String(rowID.dropFirst("process:".count))
        if turn.hasPrefix("input:") {
            let input = turn.dropFirst("input:".count)
            guard let owner = displayItems.first(where: { $0.id == input }) else { return false }
            turn = owner.turnId
        }
        let items = displayItems.filter { $0.turnId == turn }
        return !items.isEmpty && makeChatDisplayEntriesForTurn(items).contains { $0.id == rowID && errors.isErrorOnly($0) }
    }

    func refreshesPreparedDisplay(currentSourceSignature: String,
                                  displayedSourceSignature: String,
                                  displayedSignature: String) -> Bool {
        // The source key includes Session, content revision, display limit and
        // viewport anchor. A different window must not restore an older source
        // or replace this window's reading range.
        sourceSignature == currentSourceSignature
            && (sourceSignature != displayedSourceSignature || signature != displayedSignature)
    }

    init(
        sessionId: String,
        displayItems: [CodexThreadItem],
        errors: ConversationErrorProjection = .init(),
        displayEntries: [ChatDisplayEntry],
        totalDisplayEntryCount: Int,
        visibleMessageLimit: Int,
        signature: String,
        sourceSignature: String,
        restorationAnchorRowID: String? = nil,
        isPresentationPrepared: Bool = false
    ) {
        self.sessionId = sessionId
        self.displayItems = displayItems
        self.errors = errors
        self.displayEntries = displayEntries
        self.totalDisplayEntryCount = totalDisplayEntryCount
        self.visibleMessageLimit = visibleMessageLimit
        self.signature = signature
        self.sourceSignature = sourceSignature
        self.isPresentationPrepared = isPresentationPrepared
        self.restorationAnchorRowID = restorationAnchorRowID
    }
}

func chatDisplayEntryTurnId(_ entry: ChatDisplayEntry) -> String {
    switch entry.kind {
    case .message(let item): item.turnId
    case .process(let turnId, let items): items.first?.turnId ?? turnId
    }
}

// Serialize full rebuilds per mounted timeline. A newer revision cancels its
// predecessor, but synchronous grouping can take time to reach a cancellation point.
actor SessionTimelineProjectionWorker {
    func project(_ detail: SessionTimelineSnapshot, sessionID: String, limit: Int,
                 anchor: String?, sourceSignature: String) -> DetailDisplayCache {
        ChatPerformanceTrace.measure("timeline.display.project.background") {
            makeDetailDisplayCache(for: detail, sessionId: sessionID, visibleMessageLimit: limit,
                                   restorationAnchorRowID: anchor, preparedSourceSignature: sourceSignature)
        }
    }
}

func makeDetailDisplayCache(
    for detail: SessionTimelineSnapshot,
    sessionId: String,
    visibleMessageLimit: Int,
    restorationAnchorRowID: String? = nil,
    preparedSourceSignature: String? = nil
) -> DetailDisplayCache {
    if Task.isCancelled {
        return DetailDisplayCache(sessionId: sessionId, displayItems: [], displayEntries: [],
            totalDisplayEntryCount: 0, visibleMessageLimit: visibleMessageLimit,
            signature: preparedSourceSignature ?? "cancelled", sourceSignature: preparedSourceSignature ?? "cancelled")
    }
    let preparedDisplay = makeVisibleDetailDisplay(
        for: detail,
        visibleMessageLimit: visibleMessageLimit,
        restorationAnchorRowID: restorationAnchorRowID,
        preparedSourceSignature: preparedSourceSignature
    )
    return DetailDisplayCache(
        sessionId: sessionId,
        displayItems: preparedDisplay.displayItems,
        errors: preparedDisplay.errors,
        displayEntries: preparedDisplay.visibleEntries,
        totalDisplayEntryCount: preparedDisplay.totalCount,
        visibleMessageLimit: visibleMessageLimit,
        signature: preparedDisplay.signature,
        sourceSignature: preparedDisplay.sourceSignature,
        restorationAnchorRowID: preparedDisplay.resolvedRestorationAnchorRowID,
        isPresentationPrepared: true
    )
}

private func makeVisibleDetailDisplay(
    for detail: SessionTimelineSnapshot,
    visibleMessageLimit: Int,
    restorationAnchorRowID: String?, preparedSourceSignature: String?
) -> (displayItems: [CodexThreadItem], errors: ConversationErrorProjection, visibleEntries: [ChatDisplayEntry], totalCount: Int, signature: String, sourceSignature: String, resolvedRestorationAnchorRowID: String?) {
    let displayItems = Array(detail.items.lazy.prefix { _ in !Task.isCancelled }
        .filter { !isLowSignalDetailProcessItem($0) })
    let errors = ConversationErrorProjection(items: displayItems)
    let displayEntries = PerfStopwatch.measure("timeline.makeChatDisplayEntries") {
        ConversationTimeline.makeEntries(from: displayItems, showsPendingInputAsProcessing: true,
                                         isCancelled: { Task.isCancelled })
    }
    let projected = projectedDetailEntries(displayEntries, errors: errors)
    let total = projected.reduce(0) { $0 + $1.transcriptWeight }
    let anchor = restorationAnchorRowID.map { rowID in
        ConversationReplyProgressProjection.containingRow(forRowID: rowID, in: projected)?.id ?? rowID
    }
    let anchoredWindow = anchor.flatMap { anchorRowID in
        restorationDetailEntries(
            from: projected,
            anchorRowID: anchorRowID,
            historyLimit: visibleMessageLimit
        )
    }
    let visibleEntries = anchoredWindow
        ?? visibleDetailEntries(from: projected, limit: visibleMessageLimit, totalWeight: total)
    return (
        displayItems: displayItems,
        errors: errors,
        visibleEntries: visibleEntries,
        totalCount: total,
        signature: preparedSourceSignature ?? detailDisplaySignature(for: visibleEntries, visibleMessageLimit: visibleMessageLimit),
        sourceSignature: preparedSourceSignature ?? makeDetailSourceSignature(
            for: detail,
            visibleMessageLimit: visibleMessageLimit,
            restorationAnchorRowID: restorationAnchorRowID
        ),
        resolvedRestorationAnchorRowID: anchoredWindow == nil ? nil : anchor
    )
}

func makeDetailSourceSignature(
    for detail: SessionTimelineSnapshot,
    visibleMessageLimit: Int,
    restorationAnchorRowID: String? = nil
) -> String {
    // The final assistant message is often followed by multiple execution
    // items in the same turn. Signing only the last two raw items can therefore
    // miss the final text/status mutation and leave the rendered reply stale.
    // Bound the work to the current tail turn: this covers the whole active
    // response without hashing historical messages on every stream update.
    let tailTurnID = detail.items.last?.turnId
    let items: [CodexThreadItem] = tailTurnID.map { turnID in
        Array(detail.items.reversed().prefix { $0.turnId == turnID }.reversed())
    } ?? []
    let itemSignatures = items.map(detailSourceItemSignature).joined(separator: "|")
    return "\(visibleMessageLimit)|\(restorationAnchorRowID ?? "latest")|\(detail.items.count)|\(detail.updatedAt)|\(itemSignatures)"
}

private func detailSourceItemSignature(_ item: CodexThreadItem) -> String {
    let presentationText = item.presentationText ?? ""
    var signatureParts: [String] = [
            item.id,
            item.type,
            item.status ?? "",
            item.userMessageStatus ?? "",
            item.messageHandlers.map { String($0.hashValue) } ?? "",
            item.audio.map { "voice:\($0.map(\.sampleCount))" } ?? "",
            item.withdrawalAvailable == true ? "withdrawable" : "",
            item.timelineIsWithdrawn ? "withdrawn" : "",
            item.queuePosition.map(String.init) ?? "",
            item.turnStatus,
            item.presentationRole ?? "",
            item.collaborationConfirmationStatus ?? "",
            item.collaborationAuthorizationKind ?? "",
            item.collaborationChannelId ?? "",
            item.collaborationProcessingStatus ?? "",
            item.collaborationSenderName ?? "",
            item.collaborationRecipientName ?? "",
            item.collaborationInitiatorSessionId ?? "",
            item.collaborationRecipientSessionId ?? "",
            item.collaborationRecipientSessionTitle ?? "",
            item.collaborationTaskTitle ?? "",
            item.collaborationSourceWorkerSessionId ?? "",
            item.collaborationTargetWorkerSessionId ?? "",
            item.collaborationRelation ?? "",
            item.collaborationRouteStatus ?? "",
            item.collaborationRoutingVersion.map(String.init) ?? "",
            item.automationId ?? "",
            item.automationName ?? "",
            item.automationTriggerType ?? "",
            item.automationEventType ?? "",
            item.automationEventSource ?? "",
            item.automationRunId ?? ""
    ]
    signatureParts.append(item.automationEventOccurredAt ?? "")
    signatureParts.append(item.messageOrigin ?? "")
    signatureParts.append(item.automationRunStatus ?? "")
    signatureParts.append(item.automationReceipt?.revision ?? "")
    signatureParts.append(item.automationRunError ?? "")
    signatureParts.append(item.automationScheduleType ?? "")
    signatureParts.append(item.automationRunAt ?? "")
    signatureParts.append(item.automationNextRunAt ?? "")
    signatureParts.append(item.automationIntervalSeconds.map { String($0) } ?? "")
    signatureParts.append(item.automationConditionCheckIntervalSeconds.map { String($0) } ?? "")
    signatureParts.append(item.automationProcessPollIntervalSeconds.map { String($0) } ?? "")
    signatureParts.append(item.automationExpiresAt ?? "")
    signatureParts.append(contentsOf: [
            item.systemEventKind ?? "",
            item.systemEventReason ?? "",
            String(item.text.count),
            String(item.text.suffix(96)),
            String(presentationText.count),
            String(presentationText.suffix(96)),
            fileChangesSignature(item)
    ])
    return signatureParts.joined(separator: ":")
}

/// Builds a bounded semantic window around a saved row identity. Keeping a
/// small look-ahead makes the restored first frame useful while avoiding the
/// cost of materializing every row between a deep-history anchor and latest.
func restorationDetailEntries(
    from displayEntries: [ChatDisplayEntry],
    anchorRowID: String,
    historyLimit: Int,
    lookAhead: Int = 12
) -> [ChatDisplayEntry]? {
    guard let anchorIndex = displayEntries.firstIndex(where: {
        $0.id == anchorRowID || $0.automationGroup?.contains(rowID: anchorRowID) == true
    }) else {
        return nil
    }
    let lowerBound = max(displayEntries.startIndex, anchorIndex - max(0, historyLimit - 1))
    let upperBound = min(displayEntries.index(before: displayEntries.endIndex), anchorIndex + max(0, lookAhead))
    return Array(displayEntries[lowerBound...upperBound])
}

func visibleDetailEntries(from displayEntries: [ChatDisplayEntry], limit: Int, totalWeight: Int? = nil) -> [ChatDisplayEntry] {
    guard (totalWeight ?? displayEntries.reduce(0) { $0 + $1.transcriptWeight }) > limit else {
        return displayEntries
    }
    var remainingWeight = limit
    var startIndex = displayEntries.endIndex
    while startIndex > displayEntries.startIndex {
        let candidateIndex = displayEntries.index(before: startIndex)
        let candidateWeight = displayEntries[candidateIndex].transcriptWeight
        remainingWeight -= candidateWeight
        startIndex = candidateIndex
        if remainingWeight <= 0 {
            break
        }
    }
    return Array(displayEntries[startIndex...])
}

/// Timeline identity is stable across optimistic and authoritative updates.
/// Preserve the first position while letting the latest value replace stale
/// content so transient reconciliation overlap cannot escape into renderer
/// state or identity-indexed callbacks.
func uniquedChatDisplayEntries(_ entries: [ChatDisplayEntry]) -> [ChatDisplayEntry] {
    var indexesByID: [String: Int] = [:]
    indexesByID.reserveCapacity(entries.count)
    var result: [ChatDisplayEntry] = []
    result.reserveCapacity(entries.count)
    for entry in entries {
        if let index = indexesByID[entry.id] {
            result[index] = entry
        } else {
            indexesByID[entry.id] = result.count
            result.append(entry)
        }
    }
    return result
}

/// The incremental fast path is valid only when both sides have disjoint,
/// unique identities. Any overlap needs a full projection so optimistic and
/// authoritative versions are reconciled from the source timeline.
func canIncrementallyAppendChatDisplayEntries(
    cached: [ChatDisplayEntry],
    appended: [ChatDisplayEntry]
) -> Bool {
    var ids = Set<String>()
    ids.reserveCapacity(cached.count + appended.count)
    for entry in cached where !ids.insert(entry.id).inserted { return false }
    for entry in appended where !ids.insert(entry.id).inserted { return false }
    return true
}

func makeChatDisplayEntries(from items: [CodexThreadItem]) -> [ChatDisplayEntry] {
    ConversationTimeline.makeEntries(from: items, showsPendingInputAsProcessing: true)
}

func stableChronologicalChatItems(_ items: [CodexThreadItem]) -> [CodexThreadItem] {
    ConversationTimeline.orderedItems(items)
}

func makeChatDisplayEntriesForTurn(
    _ items: [CodexThreadItem], displayTurnId: String? = nil
) -> [ChatDisplayEntry] {
    ConversationTimeline.entriesForTurn(items, displayTurnId: displayTurnId, showsPendingInputAsProcessing: true)
}

/// Projects the state of the whole execution card from the turn lifecycle.
/// An individual command can fail and still be followed by a successful
/// recovery, so its item-level `status` must not determine the turn outcome.
func projectedProcessState(for items: [CodexThreadItem]) -> AppKitChatTimelineRow.ProcessState {
    ConversationProcessPresentation.state(for: items)
}

/// Formats the elapsed time for the complete execution lifecycle. Prefer the
/// turn bounds projected onto the process group; fall back to execution item
/// timestamps only for older cached entries. A single timestamp is not a
/// duration and must never be presented as a fabricated "<1s" result.
func executionProcessDurationText(for items: [CodexThreadItem], now: Date = Date()) -> String? {
    ConversationProcessPresentation.durationText(for: items, now: now)
}

struct NativeCollaborationCardPresentation: Equatable {
    let title: String
    let metadata: String
    let bodyMarkdown: String
    let messageText: String
    let route: NativeCollaborationRoutePresentation?
}

struct CollaborationBodyPreview {
    let text: String
    let canExpand: Bool
    static func expansionID(for itemID: String) -> String { "collaboration-body:" + itemID }

    init(_ body: String) {
        let prefix = Array(body.prefix(161))
        canExpand = prefix.count > 160 || prefix.contains(where: \.isNewline)
        text = String(prefix.prefix(160)).split(whereSeparator: \.isWhitespace).joined(separator: " ")
            + (prefix.count > 160 ? "…" : "")
    }
}

struct NativeSpecialEventCardPresentation: Equatable {
    let title: String
    let metadata: String
    let bodyMarkdown: String
    let messageText: String
    var detailsMarkdown: String? = nil
    var receipt: ConversationAutomationReceipt.Presentation? = nil
}

struct ScheduledTriggerPresentation: Equatable {
    let text: String
    let isExpanded: Bool
    let expansionID: String
    var receipt: ConversationAutomationReceipt.Presentation? = nil
    static func expansionID(for itemID: String) -> String { ConversationAutomationRow.detailKey(itemID) }
}

@MainActor
func nativeCollaborationCardPresentation(
    for item: CodexThreadItem,
    currentSessionTitle: String?
) -> NativeCollaborationCardPresentation? {
    let presentationKind = ConversationPresentationKind.resolve(
        type: item.type, presentationRole: item.presentationRole)
    let isConfirmation = presentationKind == .collaborationConfirmation
    let isMessage = presentationKind == .collaborationMessage
    guard isConfirmation || isMessage else { return nil }

    func nonEmpty(_ source: String?) -> String? {
        guard let value = source?.trimmingCharacters(in: .whitespacesAndNewlines), !value.isEmpty else {
            return nil
        }
        return value
    }
    func markdownEscaped(_ source: String) -> String {
        source
            .replacingOccurrences(of: "\\", with: "\\\\")
            .replacingOccurrences(of: "*", with: "\\*")
            .replacingOccurrences(of: "_", with: "\\_")
            .replacingOccurrences(of: "`", with: "\\`")
            .replacingOccurrences(of: "[", with: "\\[")
    }
    func readableName(_ source: String?, id: String?, fallback: String) -> String {
        guard let value = nonEmpty(source) else { return fallback }
        let normalizedID = nonEmpty(id)
        let lowercased = value.lowercased()
        guard value != normalizedID,
              !lowercased.hasPrefix("session:"),
              !lowercased.hasPrefix("project:"), !lowercased.hasPrefix("work:"),
              !lowercased.hasPrefix("task:") else { return fallback }
        return value
    }

    let kind: String = switch item.collaborationMessageKind?.lowercased() {
    case "question": L10n("请求")
    default: L10n("协作消息")
    }
    let statusSource = isConfirmation ? item.displayedConfirmationStatus
        : (item.collaborationProcessingStatus ?? item.status ?? "queued").lowercased()
    let hasTargetSession = nonEmpty(item.collaborationRecipientSessionId) != nil
    let status: String = switch statusSource {
    case "pending" where isConfirmation && item.collaborationAuthorizationKind == "session_channel" && !hasTargetSession:
        L10n("等待你确认创建会话")
    case "sent", "delivered": L10n("已发送")
    case "confirmed": isConfirmation ? L10n("已发送") : L10n("已处理")
    case "submitting", "rejecting": L10n("正在提交…")
    case "completed", "complete": L10n("已处理")
    case "running", "processing": L10n("处理中")
    case "failed": isConfirmation ? L10n("未发送") : L10n("处理失败")
    case "rejected", "cancelled", "canceled": L10n("已取消")
    default: isConfirmation ? L10n("等待确认") : L10n("等待处理")
    }
    let hasSourceSession = nonEmpty(item.collaborationInitiatorSessionId) != nil
    let direction = item.collaborationDirection?.lowercased()
    let directionLabel: String? = switch direction {
    case "inbound": L10n("收到")
    case "outbound": L10n("发出")
    default: nil
    }
    let sourceSession = readableName(
        item.collaborationInitiatorSessionTitle ?? (direction == "outbound" ? currentSessionTitle : nil),
        id: item.collaborationInitiatorSessionId,
        fallback: L10n("来源会话信息不可用")
    )
    let targetSession = readableName(
        item.collaborationRecipientSessionTitle,
        id: item.collaborationRecipientSessionId,
        fallback: L10n("目标会话信息不可用")
    )
    let sourceProject = readableName(
        item.collaborationSourceProjectName,
        id: item.collaborationSourceProjectId,
        fallback: nonEmpty(item.collaborationSourceProjectId) == nil ? L10n("未关联项目") : L10n("来源项目")
    )
    let targetProject = readableName(
        item.collaborationTargetProjectName,
        id: item.collaborationTargetProjectId,
        fallback: nonEmpty(item.collaborationTargetProjectId) == nil ? L10n("未关联项目") : L10n("目标项目")
    )
    let message = nonEmpty(item.presentationText)
        ?? nonEmpty(item.text)
        ?? L10n("协作消息正文不可用")
    let targetCorptieTask = readableName(
        item.collaborationTaskTitle,
        id: item.collaborationTargetWorkerSessionId,
        fallback: L10n("目标 Task")
    )
    var lines = ["**\(L10n("消息"))**", message]
    // Project is optional metadata. Missing Session endpoints only suppress the
    // route diagram, never the collaboration card or its authored message.
    let hasRoute = (hasSourceSession && hasTargetSession)
        || (hasSourceSession && isConfirmation && item.collaborationAuthorizationKind == "session_channel")
    if isMessage && !hasRoute {
        lines.append(L10n("部分协作来源或目标信息不可用。"))
    }
    if isConfirmation, item.collaborationAuthorizationKind == "session_channel", statusSource == "pending" {
        lines.insert(L10n("确认后将创建新任务和会话，并发送这条消息。"), at: 0)
    }
    if let route = nonEmpty(item.collaborationRouteStatus) {
        lines.append("")
        lines.append("**\(L10n("路由状态"))**  \(markdownEscaped(route)) · v\(item.collaborationRoutingVersion ?? 0)")
    }
    if let relation = nonEmpty(item.collaborationRelation) {
        lines.append("**\(L10n("CorptieTask 关系"))**  \(markdownEscaped(relation))")
    }
    let timestamp = item.createdAt
        .flatMap(ISO8601DateFormatter.corptieThreadItemDate(from:))
        .map { $0.formatted(.dateTime.month(.twoDigits).day(.twoDigits).hour().minute()) }
    return NativeCollaborationCardPresentation(
        title: isConfirmation && item.collaborationAuthorizationKind == "session_channel" && statusSource == "pending"
            ? L10n("创建会话并发送") : "\(L10n("跨会话协作")) · \(kind)",
        metadata: [directionLabel, status, timestamp].compactMap { $0 }.joined(separator: " · "),
        bodyMarkdown: lines.joined(separator: "\n"),
        messageText: message,
        route: hasRoute ? NativeCollaborationRoutePresentation(
            destinationKind: hasTargetSession ? .existingSession : .newCorptieTask,
            routeLabel: hasTargetSession ? L10n("发送到现有会话") : L10n("将创建新的 CorptieTask"),
            sourceLabel: L10n("来源"),
            sourceSession: "Session · \(sourceSession)",
            sourceProject: "Project · \(sourceProject)",
            targetLabel: L10n("目标"),
            targetName: hasTargetSession
                ? "Session · \(targetSession)"
                : "CorptieTask · \(targetCorptieTask)",
            targetProject: "Project · \(targetProject)"
        ) : nil
    )
}

@MainActor
func nativeAutomationCardPresentation(for item: CodexThreadItem) -> NativeSpecialEventCardPresentation? {
    guard ConversationPresentationKind.resolve(type: item.type, presentationRole: item.presentationRole) == .automationEvent else { return nil }
    let eventType = item.automationEventType ?? ""
    let words = ConversationEventText(languageCode: AppLanguageController.shared.languageCode)
    let name = nonEmptyPresentationValue(item.automationName) ?? words.automationTitle
    if let receipt = item.automationReceipt {
        let content = receipt.presentation(title: name, words: words,
            conditionInterval: item.automationConditionCheckIntervalSeconds,
            processInterval: item.automationProcessPollIntervalSeconds)
        return NativeSpecialEventCardPresentation(title: content.title, metadata: content.status,
            bodyMarkdown: "", messageText: content.copyText, detailsMarkdown: "", receipt: content)
    }
    let message = [item.presentationText, item.text].compactMap { $0 }
        .first { nonEmptyPresentationValue($0) != nil } ?? ""
    let state = item.automationRunId == nil ? automationEventLabel(eventType) : words.runStatus(item.automationRunStatus)
    var lines = ["**\(L10n("事件类型"))**  \(state)"]
    if item.automationRunError != nil {
        lines.append(words.text("本次运行失败，请查看执行记录。", "This run failed. Check its execution history."))
    }
    if let eventTime = AutomationTimelinePresentation.eventTime(for: item) {
        let timeLabel = item.automationRunId == nil ? AutomationTimelinePresentation.eventTimeLabel(for: eventType)
            : words.text("触发时间", "Triggered at")
        lines.append("**\(timeLabel)**  \(eventTime)")
    }
    if let plan = AutomationTimelinePresentation.executionPlan(for: item) {
        lines.append("**\(L10n("执行计划"))**  \(plan)")
    }
    if let expiresAt = AutomationTimelinePresentation.localizedDate(item.automationExpiresAt) {
        lines.append("**\(L10n("过期时间"))**  \(expiresAt)")
    }
    let detailsMarkdown = lines.joined(separator: "\n")
    if !message.isEmpty {
        lines.append(contentsOf: ["", "**\(L10n("触发消息"))**", automationMarkdownEscaped(message)])
    }
    return NativeSpecialEventCardPresentation(
        title: name,
        metadata: state,
        bodyMarkdown: lines.joined(separator: "\n"),
        messageText: message,
        detailsMarkdown: detailsMarkdown
    )
}

private func automationMarkdownEscaped(_ source: String) -> String {
    source
        .replacingOccurrences(of: "\\", with: "\\\\")
        .replacingOccurrences(of: "*", with: "\\*")
        .replacingOccurrences(of: "_", with: "\\_")
        .replacingOccurrences(of: "`", with: "\\`")
        .replacingOccurrences(of: "[", with: "\\[")
}

@MainActor
func nativeSystemEventCardPresentation(for item: CodexThreadItem) -> NativeSpecialEventCardPresentation? {
    guard ConversationPresentationKind.resolve(type: item.type, presentationRole: item.presentationRole) == .systemEvent else { return nil }
    let reason = item.systemEventReason
    let words = ConversationEventText(languageCode: AppLanguageController.shared.languageCode)
    if item.systemEventKind == "child_task_result" {
        let body = item.presentationText ?? words.text("子任务已返回执行结果。", "Child task results are available.")
        return NativeSpecialEventCardPresentation(title: words.systemKind(item.systemEventKind),
            metadata: nativeEventTimestamp(item.createdAt), bodyMarkdown: body, messageText: body)
    }
    let source = words.source(item.systemEventSource)
    let workerSessionID = nonEmptyPresentationValue(item.collaborationWorkerSessionId)
    var lines = [
        "**\(L10n("事件类型"))**  \(words.systemKind(item.systemEventKind))",
        "**\(L10n("事件来源"))**  \(source)",
        "**\(words.reasonLabel)**  \(words.reason(reason))"
    ]
    if let workerSessionID { lines.append("**\(words.text("任务 ID", "Task ID"))**  \(workerSessionID)") }
    lines.append("\n\(words.systemNotice)")
    return NativeSpecialEventCardPresentation(
        title: words.systemKind(item.systemEventKind),
        metadata: nativeEventTimestamp(item.createdAt),
        bodyMarkdown: lines.joined(separator: "\n"),
        messageText: item.presentationText ?? item.text
    )
}

private func nonEmptyPresentationValue(_ value: String?) -> String? {
    guard let value = value?.trimmingCharacters(in: .whitespacesAndNewlines), !value.isEmpty else { return nil }
    return value
}

private func nativeEventTimestamp(_ value: String?) -> String {
    value.flatMap(ISO8601DateFormatter.corptieThreadItemDate(from:))
        .map { $0.formatted(.dateTime.month(.twoDigits).day(.twoDigits).hour().minute()) } ?? ""
}

@MainActor
private func automationEventLabel(_ type: String) -> String {
    ConversationEventText(languageCode: AppLanguageController.shared.languageCode).eventLabel(type)
}

func nativeTimelineAllowsChoiceActions(type: String, status: String?) -> Bool {
    switch TimelineItemType(wrappedValue: type).wrappedValue {
    case "choice":
        // A historical or uncertain approval must never offer a second submission.
        return status == "pending"
    case "agentMessage":
        return status != "selected"
    default:
        return false
    }
}

func isLowSignalDetailProcessItem(_ item: CodexThreadItem) -> Bool {
    // Every suppressed marker has empty content. Stop at the first visible
    // scalar, before scanning the title or decoding metadata on a stream tick.
    guard item.text.unicodeScalars.allSatisfy(CharacterSet.whitespacesAndNewlines.contains) else { return false }
    if item.type == "agentMessage" { return item.coordinationEvent?.kind != "failure" }
    if item.type == "taskComplete" {
        return item.status != "failed" && item.turnStatus != "failed"
    }
    return item.title.localizedCaseInsensitiveContains("turn completed")
}

private func detailDisplaySignature(for visibleEntries: [ChatDisplayEntry], visibleMessageLimit: Int) -> String {
    let entrySignatures = visibleEntries.flatMap { entry -> [ChatDisplayEntry] in
        entry.mediaItems.count > 1 ? entry.mediaItems.map { .init(kind: .message($0)) } : [entry]
    }.map { entry in
        if let group = entry.automationGroup { return "automation:\(group.revision)" }
        switch entry.kind {
        case .message(let item):
            return detailItemSignature(item)
        case .process(let turnId, let items):
            return turnId + ":" + items.map(detailItemSignature).joined(separator: ",")
        }
    }.joined(separator: "|")
    return "\(visibleMessageLimit)|\(entrySignatures)"
}

func detailItemSignature(_ item: CodexThreadItem) -> String {
    let text = item.text.trimmingCharacters(in: .whitespacesAndNewlines)
    let presentationText = item.presentationText?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let rawMetadata = item.rawMetadataJSON ?? ""
    let rawMetadataCount = String(rawMetadata.count)
    let rawMetadataSuffix = String(rawMetadata.suffix(96))
    let imageSignature = (item.images ?? []).map(\.managedPath).joined(separator: ",")
    var collaborationParts: [String] = []
    collaborationParts.append(item.collaborationConfirmationStatus ?? "")
    collaborationParts.append(item.collaborationAuthorizationKind ?? "")
    collaborationParts.append(item.collaborationChannelId ?? "")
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
    let collaborationSignature = collaborationParts.joined(separator: ":")
    var signatureParts: [String] = []
    signatureParts.append(item.id)
    signatureParts.append(item.type)
    signatureParts.append(item.status ?? "")
    signatureParts.append(item.userMessageStatus ?? "")
    signatureParts.append(item.messageHandlers.map { String($0.hashValue) } ?? "")
    signatureParts.append(item.audio.map { "voice:\($0.map(\.sampleCount))" } ?? "")
    signatureParts.append(item.withdrawalAvailable == true ? "withdrawable" : "")
    signatureParts.append(item.timelineIsWithdrawn ? "withdrawn" : "")
    signatureParts.append(item.queuePosition.map(String.init) ?? "")
    signatureParts.append(item.processingError ?? "")
    signatureParts.append(item.executionBlock?.code ?? "")
    signatureParts.append(item.executionBlock?.message ?? "")
    signatureParts.append(item.turnStatus)
    signatureParts.append(item.processStartedAt ?? "")
    signatureParts.append(item.processEndedAt ?? "")
    signatureParts.append(item.presentationRole ?? "")
    signatureParts.append(imageSignature)
    signatureParts.append(collaborationSignature)
    signatureParts.append("\(text.count)")
    signatureParts.append(String(text.suffix(96)))
    signatureParts.append("\(presentationText.count)")
    signatureParts.append(String(presentationText.suffix(96)))
    signatureParts.append(item.subagentActivity.map { "\($0.childId):\($0.event):\($0.status):\($0.name)" } ?? "")
    signatureParts.append(rawMetadataCount)
    signatureParts.append(rawMetadataSuffix)
    signatureParts.append(fileChangesSignature(item))
    return signatureParts.joined(separator: ":")
}

func timelineTailContentRevision(for items: [CodexThreadItem]) -> String {
    items.suffix(2).map(detailItemSignature).joined(separator: "|")
}

func fileChangesSignature(_ item: CodexThreadItem) -> String {
    (item.fileChanges ?? []).map { "\($0.kind):\($0.path)" }.joined(separator: ",")
}
