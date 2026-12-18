import Foundation
import CorptieClientCore

/// Per-client in-memory submission/acknowledgement overlay, not a second timeline cache.
/// Authoritative snapshots and observable publication remain in
/// SessionTimelineRepository. This owner retains only the temporary inputs
/// needed to reconcile delayed server snapshots, with the existing lifetime.
@MainActor
final class SessionTimelineLocalOverlay {
    private var pendingUserMessagesBySessionID: [String: [CodexThreadItem]] = [:]
    private var handledChoiceIds = Set<String>()

    private var failuresBySession: [String: [CodexThreadItem]] = [:]

    func recordFailure(_ reason: String, for session: TaskSession, detail: SessionTimelineSnapshot?,
                       messageID: String? = nil, createdAt: String? = nil, outcomeUnknown: Bool = false) -> SessionTimelineSnapshot {
        let now = createdAt ?? Date.now.formatted(.iso8601.year().month().day().time(includingFractionalSeconds: true).timeZone(separator: .omitted))
        let id = "turn-failure:local:" + (messageID ?? UUID().uuidString)
        let item = CodexThreadItem(id: id, turnId: id, turnStatus: "failed", type: "error",
            title: "", text: reason, options: nil, status: outcomeUnknown ? "unknown" : "failed", createdAt: now,
            clientMessageId: messageID, sourceType: "local_session_error")
        failuresBySession[session.id, default: []].removeAll { $0.id == id }
        failuresBySession[session.id, default: []].append(item)
        return applyingFailures(to: detail ?? optimisticDetail(for: session,
            threadId: session.external?.threadId ?? session.id, now: now), sessionID: session.id)
    }

    func applyingFailures(to detail: SessionTimelineSnapshot, sessionID: String) -> SessionTimelineSnapshot {
        guard let failures = failuresBySession[sessionID], !failures.isEmpty else { return detail }
        var result = detail
        result.items.removeAll { $0.sourceType == "local_session_error" }
        for failure in failures {
            if let id = failure.clientMessageId, let index = result.items.firstIndex(where: {
                $0.type == "userMessage" && ($0.id == id || $0.clientMessageId == id)
            }) {
                let input = result.items[index]
                if (input.userMessageStatus ?? input.status) == "failed" {
                    if input.sourceType == "local_delivery_failed" || input.timelineFailureDetail == nil {
                        result.items[index].processingError = failure.text
                    }
                    continue
                }
                if input.sourceType != "local_submission", ["processing", "consumed"].contains(input.userMessageStatus) {
                    failuresBySession[sessionID]?.removeAll { $0.id == failure.id }
                    continue
                }
            }
            let next = failure.createdAt.flatMap(ConversationTimestampText.date).flatMap { date in
                result.items.firstIndex { $0.createdAt.flatMap(ConversationTimestampText.date).map { $0 > date } ?? false }
            }
            result.items.insert(failure, at: next ?? result.items.endIndex)
        }
        return result
    }

    func acknowledge(
        _ text: String,
        images: [ChatImageReference] = [],
        localImages: [ComposerDraftImage] = [],
        messageID: String,
        deliveryID: String,
        to session: TaskSession,
        residentDetail: SessionTimelineSnapshot?,
        now: String,
        submitting: Bool = false, failed: Bool = false, outcomeUnknown: Bool = false, failureReason: String? = nil
    ) -> SessionTimelineSnapshot {
        let threadId = session.external?.threadId ?? session.id
        let item = CodexThreadItem(
            id: messageID,
            turnId: "delivery:\(deliveryID)",
            turnStatus: "running",
            type: "userMessage",
            title: "User",
            text: text,
            options: nil,
            status: outcomeUnknown ? "unknown" : failed ? "failed" : "queued",
            createdAt: pendingUserMessagesBySessionID[session.id]?.first(where: { $0.id == messageID })?.createdAt ?? now,
            images: images,
            localDraftImages: localImages,
            processingError: failureReason,
            sourceType: failed ? "local_delivery_failed" : submitting ? "local_submission" : "local_acknowledgement"
        )
        if let index = pendingUserMessagesBySessionID[session.id]?.firstIndex(where: { $0.id == messageID }) {
            pendingUserMessagesBySessionID[session.id]?[index] = item
        } else {
            pendingUserMessagesBySessionID[session.id, default: []].append(item)
        }

        guard let residentDetail else {
            return optimisticDetail(for: session, threadId: threadId, now: now)
        }
        var snapshot = SessionTimelineBindingReconciler.rebind(residentDetail, to: session)
        if !failed { snapshot.updatedAt = now }
        snapshot.items = mergedItems(serverItems: snapshot.items, pendingItems: pendingUserMessagesBySessionID[session.id] ?? [])
        return snapshot
    }

    func removeSubmission(messageID: String, sessionID: String, from detail: SessionTimelineSnapshot?) -> SessionTimelineSnapshot? {
        pendingUserMessagesBySessionID[sessionID]?.removeAll { $0.id == messageID }
        failuresBySession[sessionID]?.removeAll { $0.clientMessageId == messageID }
        guard let detail else { return nil }
        return Self.detailWithItems(detail, items: detail.items.filter {
            !($0.id == messageID && ($0.sourceType == "local_submission" || $0.sourceType == "local_delivery_failed"))
                && !($0.sourceType == "local_session_error" && $0.clientMessageId == messageID)
        }.map { item in
            var value = item
            if value.localRetryMessageID == messageID { value.localRetryMessageID = nil }
            return value
        })
    }

    private static func detailWithItems(_ detail: SessionTimelineSnapshot, items: [CodexThreadItem]) -> SessionTimelineSnapshot {
        var snapshot = detail
        snapshot.items = items
        return snapshot
    }

    private func optimisticDetail(for session: TaskSession, threadId: String, now: String) -> SessionTimelineSnapshot {
        SessionTimelineSnapshot(
            id: threadId,
            title: session.title,
            source: session.external?.source,
            cwd: session.external?.cwd,
            createdAt: session.updatedAt,
            updatedAt: now,
            turnCount: 0,
            items: mergedItems(serverItems: [], pendingItems: pendingUserMessagesBySessionID[session.id] ?? []),
            lastAgentMessageSequence: nil
        )
    }

    func markChoiceHandled(choiceId: String, selectedOptionId: String, in detail: SessionTimelineSnapshot?) -> SessionTimelineSnapshot? {
        handledChoiceIds.insert(choiceId)
        guard let detail else { return nil }
        return Self.detailReplacingItems(detail) { item in
            guard item.id == choiceId, item.type == "choice" else {
                return item
            }
            return CodexThreadItem(
                id: item.id,
                turnId: item.turnId,
                turnStatus: item.turnStatus,
                type: item.type,
                title: item.title,
                text: item.text,
                options: item.options?.map { option in
                    CodexApprovalOption(
                        id: option.id,
                        label: option.label,
                        role: option.role,
                        index: option.index,
                        selected: option.id == selectedOptionId
                    )
                },
                status: "selected",
                createdAt: item.createdAt,
                fileChanges: item.fileChanges,
                turnDiff: item.turnDiff
            )
        }
    }

    func applyingHandledChoices(to detail: SessionTimelineSnapshot) -> SessionTimelineSnapshot {
        guard detail.items.contains(where: { handledChoiceIds.contains($0.id) && $0.status != "selected" }) else {
            return detail
        }
        return Self.detailReplacingItems(detail) { item in
            guard handledChoiceIds.contains(item.id), item.type == "choice", item.status != "selected" else {
                return item
            }
            return CodexThreadItem(
                id: item.id,
                turnId: item.turnId,
                turnStatus: item.turnStatus,
                type: item.type,
                title: item.title,
                text: item.text,
                options: item.options,
                status: "selected",
                createdAt: item.createdAt,
                fileChanges: item.fileChanges,
                turnDiff: item.turnDiff
            )
        }
    }

    static func detailReplacingItems(_ detail: SessionTimelineSnapshot, transform: (CodexThreadItem) -> CodexThreadItem) -> SessionTimelineSnapshot {
        detailWithItems(detail, items: detail.items.map(transform))
    }

    func reconcile(_ detail: SessionTimelineSnapshot, for sessionID: String) -> SessionTimelineSnapshot {
        let pending = pendingUserMessagesBySessionID[sessionID] ?? []
        let merged = mergedItems(serverItems: detail.items, pendingItems: pending)
        pendingUserMessagesBySessionID[sessionID] = remainingPendingItems(
            afterMerging: detail.items,
            pendingItems: pending
        )

        guard merged != detail.items else {
            return detail
        }

        return Self.detailWithItems(detail, items: merged)
    }

    private func mergedItems(serverItems: [CodexThreadItem], pendingItems: [CodexThreadItem]) -> [CodexThreadItem] {
        // Incremental snapshots may contain our own overlay. It is not a server
        // acknowledgement and must not consume or duplicate the pending row.
        var items = serverItems.filter { !isLocalOverlay($0) }
        var unmatched: [CodexThreadItem] = []
        for pendingItem in pendingItems {
            if let index = firstMatchingServerUserIndex(for: pendingItem, in: items, excluding: []) {
                items[index].localRetryMessageID = ownsFailedEcho(pendingItem, items[index]) ? pendingItem.id : nil
                if items[index].localRetryMessageID != nil, items[index].timelineFailureDetail == nil {
                    items[index].processingError = pendingItem.processingError
                }
            } else {
                unmatched.append(pendingItem)
            }
        }
        for item in unmatched {
            if item.sourceType == "local_delivery_failed", let sentAt = item.createdAt.flatMap(ConversationTimestampText.date) {
                let next = items.firstIndex { $0.createdAt.flatMap(ConversationTimestampText.date).map { $0 > sentAt } ?? false }
                items.insert(item, at: next ?? items.endIndex)
            } else {
                items.append(item)
            }
        }
        return items
    }

    private func remainingPendingItems(afterMerging serverItems: [CodexThreadItem], pendingItems: [CodexThreadItem]) -> [CodexThreadItem] {
        var matchedServerIndexes = Set<Int>()
        return pendingItems.filter { pendingItem in
            if let index = firstMatchingServerUserIndex(for: pendingItem, in: serverItems, excluding: matchedServerIndexes) {
                if ownsFailedEcho(pendingItem, serverItems[index]) { return true }
                matchedServerIndexes.insert(index)
                let local = pendingItem.localDraftImages ?? []
                Task { for image in local { try? await ComposerDraftImageStore.shared.remove(image) } }
                return false
            }
            return true
        }
    }

    private func ownsFailedEcho(_ pending: CodexThreadItem, _ server: CodexThreadItem) -> Bool {
        pending.sourceType == "local_delivery_failed" && (server.userMessageStatus ?? server.status) == "failed"
    }

    private func firstMatchingServerUserIndex(for pendingItem: CodexThreadItem, in serverItems: [CodexThreadItem], excluding matchedIndexes: Set<Int>) -> Int? {
        return serverItems.indices.first { index in
            !matchedIndexes.contains(index)
                && serverItems[index].type == "userMessage"
                && !isLocalOverlay(serverItems[index])
                && (serverItems[index].id == pendingItem.id || serverItems[index].clientMessageId == pendingItem.id)
        }
    }

    private func isLocalOverlay(_ item: CodexThreadItem) -> Bool {
        item.sourceType == "local_delivery_failed" || item.sourceType == "local_submission" || item.sourceType == "local_acknowledgement"
    }
}

