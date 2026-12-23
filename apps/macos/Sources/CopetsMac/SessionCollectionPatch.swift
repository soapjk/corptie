import Foundation

struct SessionChangedFields: OptionSet, Equatable, Sendable {
    let rawValue: UInt16

    static let identity = Self(rawValue: 1 << 0)
    static let summary = Self(rawValue: 1 << 1)
    static let status = Self(rawValue: 1 << 2)
    static let activity = Self(rawValue: 1 << 3)
    static let connection = Self(rawValue: 1 << 4)
    static let capabilities = Self(rawValue: 1 << 5)
    static let workspace = Self(rawValue: 1 << 6)
    static let suggestedOptions = Self(rawValue: 1 << 7)
    static let ordering = Self(rawValue: 1 << 8)
    static let metadata = Self(rawValue: 1 << 9)
    static let attention = Self(rawValue: 1 << 10)
    static let replyPreview = Self(rawValue: 1 << 11)
}

struct SessionContentPatch: Equatable, Sendable {
    let sessionID: String
    let changedFields: SessionChangedFields
    let session: TaskSession
}

struct SessionInsertion: Equatable, Sendable {
    let index: Int
    let session: TaskSession
}

struct SessionMove: Equatable, Sendable {
    let sessionID: String
    let fromIndex: Int
    let toIndex: Int
}

struct SessionCollectionPatch: Equatable, Sendable {
    let revision: UInt64
    let orderedIDs: [String]
    let inserted: [SessionInsertion]
    let removedIDs: [String]
    let moved: [SessionMove]
    let updated: [SessionContentPatch]

    var hasStructuralChanges: Bool {
        !inserted.isEmpty || !removedIDs.isEmpty || !moved.isEmpty
    }

    var isEmpty: Bool {
        !hasStructuralChanges && updated.isEmpty
    }
}

enum SessionCollectionDiffer {
    static func patch(
        from previous: [TaskSession],
        to next: [TaskSession],
        revision: UInt64
    ) -> SessionCollectionPatch {
        // A stream delta commonly changes one row without touching the order.
        // Skip all hash tables in that case, preserving the synchronous commit
        // observed by selection, completion notifications and reordering.
        let orderedIDs = next.map(\.id)
        let stable = previous.count == next.count && previous.lazy.map(\.id).elementsEqual(orderedIDs)
        let previousIndex = stable ? [:] : Dictionary(uniqueKeysWithValues:
            previous.enumerated().map { ($0.element.id, $0.offset) })
        var inserted: [SessionInsertion] = []
        var moved: [SessionMove] = []
        var updated: [SessionContentPatch] = []
        for (index, session) in next.enumerated() {
            guard let oldIndex = stable ? index : previousIndex[session.id] else {
                inserted.append(.init(index: index, session: session))
                continue
            }
            if oldIndex != index {
                moved.append(.init(sessionID: session.id, fromIndex: oldIndex, toIndex: index))
            }
            let old = previous[oldIndex]
            if old != session {
                updated.append(.init(sessionID: session.id,
                                     changedFields: changedFields(from: old, to: session), session: session))
            }
        }
        var removedIDs: [String] = []
        if previous.count + inserted.count > next.count {
            let retained = Set(orderedIDs)
            removedIDs = previous.compactMap { retained.contains($0.id) ? nil : $0.id }
        }
        return SessionCollectionPatch(revision: revision, orderedIDs: orderedIDs, inserted: inserted,
                                      removedIDs: removedIDs, moved: moved, updated: updated)
    }

    static func changedFields(from previous: TaskSession, to next: TaskSession) -> SessionChangedFields {
        var fields: SessionChangedFields = []
        if previous.title != next.title
            || previous.agent != next.agent
            || previous.accent != next.accent {
            fields.insert(.identity)
        }
        if previous.replyPreview != next.replyPreview { fields.insert(.replyPreview) }
        if previous.summary != next.summary { fields.insert(.summary) }
        if previous.status != next.status
            || previous.executionStatus != next.executionStatus
            || previous.executionTurn != next.executionTurn
            || previous.deliveryStatus != next.deliveryStatus
            || previous.progress != next.progress {
            fields.insert(.status)
        }
        if previous.activityStatus != next.activityStatus || previous.updatedAt != next.updatedAt {
            fields.insert(.activity)
        }
        if previous.providerConnectionStatus != next.providerConnectionStatus
            || previous.syncHealth != next.syncHealth
            || previous.external?.connectionStatus != next.external?.connectionStatus
            || previous.external?.agentSessionId != next.external?.agentSessionId {
            fields.insert(.connection)
        }
        if previous.capabilities != next.capabilities || previous.actions != next.actions {
            fields.insert(.capabilities)
        }
        if previous.external?.workspace != next.external?.workspace
            || previous.external?.cwd != next.external?.cwd
            || previous.external?.threadId != next.external?.threadId
            || previous.external?.routingVersion != next.external?.routingVersion {
            fields.insert(.workspace)
        }
        if previous.attention != next.attention || previous.hasPendingScheduledWake != next.hasPendingScheduledWake
            || previous.activeScheduledTaskCount != next.activeScheduledTaskCount {
            fields.insert(.attention)
        }
        if previous.suggestedOptions != next.suggestedOptions
            || previous.suggestedPrompt != next.suggestedPrompt {
            fields.insert(.suggestedOptions)
        }
        if previous.pinned != next.pinned
            || previous.sortOrder != next.sortOrder
            || previous.sortAt != next.sortAt
            || previous.archived != next.archived
            || previous.lastMessageAt != next.lastMessageAt {
            fields.insert(.ordering)
        }
        if previous.logicalSessionId != next.logicalSessionId
            || previous.parentLogicalSessionId != next.parentLogicalSessionId
            || previous.bindingId != next.bindingId
            || previous.routingVersion != next.routingVersion
            || previous.lifecycleState != next.lifecycleState
            || previous.external != next.external
            || previous.roleId != next.roleId
            || previous.sessionKind != next.sessionKind
            || previous.projectId != next.projectId
            || previous.superAgentEnabled != next.superAgentEnabled
            || previous.runningRequestShadowCount != next.runningRequestShadowCount
            || previous.shadowOwnerSessionId != next.shadowOwnerSessionId
            || previous.sessionPurpose != next.sessionPurpose
            || previous.processingSource != next.processingSource
            || previous.awaitingStartupBinding != next.awaitingStartupBinding
            || previous.workerSessionId != next.workerSessionId
            || previous.lastAgentMessageSequence != next.lastAgentMessageSequence
            || previous.lastReadMessageSequence != next.lastReadMessageSequence
            || previous.timelineRevision != next.timelineRevision {
            fields.insert(.metadata)
        }
        return fields
    }
}
