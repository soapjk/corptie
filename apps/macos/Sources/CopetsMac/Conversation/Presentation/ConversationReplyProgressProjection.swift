import CorptieClientCore

/// Desktop compatibility facade; all grouping is shared with mobile.
enum ConversationReplyProgressProjection {
    static func entries(_ entries: [ChatDisplayEntry]) -> [ChatDisplayEntry] {
        CorptieClientCore.ConversationReplyProgressProjection.entries(entries)
    }
    static func archivedProcess(forRowID rowID: String, in entries: [ChatDisplayEntry]) -> ChatDisplayEntry? {
        CorptieClientCore.ConversationReplyProgressProjection.archivedProcess(forRowID: rowID, in: entries)
    }

    static func containingRow(forRowID rowID: String, in entries: [ChatDisplayEntry]) -> ChatDisplayEntry? {
        archivedProcess(forRowID: rowID, in: entries) ?? entries.first {
            $0.automationGroup?.contains(rowID: rowID) == true ||
                $0.coordinationFailures.contains { "message:" + $0.id == rowID }
        }
    }
}

extension DetailDisplayCache {
    func projectingReplyProgress() -> Self {
        guard !isPresentationPrepared else { return self }
        let projected = uniquedChatDisplayEntries(ConversationReplyProgressProjection.entries(displayEntries))
        let removedWeight = displayEntries.reduce(0) { $0 + $1.transcriptWeight }
            - projected.reduce(0) { $0 + $1.transcriptWeight }
        let anchor = restorationAnchorRowID.map { rowID in
            ConversationReplyProgressProjection.containingRow(forRowID: rowID, in: projected)?.id ?? rowID
        }
        return .init(sessionId: sessionId, displayItems: displayItems, errors: errors, displayEntries: projected,
            totalDisplayEntryCount: max(0, totalDisplayEntryCount - removedWeight),
            visibleMessageLimit: visibleMessageLimit, signature: signature, sourceSignature: sourceSignature,
            restorationAnchorRowID: anchor, isPresentationPrepared: true)
    }
}
