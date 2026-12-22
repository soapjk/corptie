import CorptieClientCore

/// Chooses the Session actor used to authorize Task creation and companion
/// Session recovery. The actor must belong to the same Project; global UI
/// selection is only a preference and may never leak across Project boundaries.
enum CorptieTaskSessionSourcePolicy {
    static func resolve(
        projectId: String,
        preferred: TaskSession?,
        sessions: [TaskSession]
    ) -> TaskSession? {
        let candidates = sessions.filter {
            $0.projectId == projectId
                && $0.archived != true
                && sourceSessionId(for: $0) != nil
        }
        if let preferred, let current = candidates.first(where: { $0.id == preferred.id }) {
            return current
        }
        return candidates.first(where: { $0.resolvedSessionKind == .projectChat })
            ?? candidates.first(where: { $0.resolvedSessionKind == .worker })
            ?? candidates.first
    }

    static func sourceSessionId(for session: TaskSession) -> String? {
        guard !session.isCoordinationShadow else { return nil }
        return try? ClientSessionOwnershipContract.requireLogicalID(session.logicalSessionId)
    }
}
