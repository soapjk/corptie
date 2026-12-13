import Foundation

/// Shared desktop/iPad rules; UI layout and platform file pickers stay outside this module.
public enum ConversationInspectorPolicy {
    /// A historical session ID is useful only if the reference has no canonical owner.
    /// Neither a missing ID nor the Task associated with a former owner is a match.
    public static func matchesArtifactOwner(logicalID: String?, sessionID: String,
                                            referenceLogicalID: String?, referenceSessionID: String?) -> Bool {
        if let owner = referenceLogicalID { return !owner.isEmpty && owner == logicalID }
        guard let owner = referenceSessionID, !owner.isEmpty else { return false }
        return owner == logicalID || owner == sessionID
    }

    public static func artifactFocus(_ artifact: ClientInspectorValue, logicalID: String?,
                                     sessionID: String) -> ClientResourceFocus? {
        guard let id = artifact["artifactId"].text, !id.isEmpty, artifact["status"].text != "revoked" else { return nil }
        let references = artifact["references"].items
        let reference = references.first {
            $0["revokedAt"] == .null && matchesArtifactOwner(logicalID: logicalID, sessionID: sessionID,
                referenceLogicalID: $0["logicalSessionId"].text, referenceSessionID: $0["sessionId"].text)
        }
        if reference == nil, ["session_private", "task_private"].contains(artifact["visibility"].text ?? ""),
           !matchesArtifactOwner(logicalID: logicalID, sessionID: sessionID,
                                 referenceLogicalID: artifact["logicalSessionId"].text,
                                 referenceSessionID: artifact["boundSessionId"].text) { return nil }
        let number = reference?["pinnedVersion"].number ?? artifact["approvedVersion"].number ?? artifact["currentVersion"].number
        guard let number, let version = Int(exactly: number), version > 0 else { return nil }
        if let reference, reference["pinnedVersion"].number == nil || reference["referenceId"].text?.isEmpty != false {
            return nil
        }
        let stored = artifact["versions"].items.first { $0["version"].number == number }?["contentHash"].text
        let pinned = reference?["pinnedHash"].text
        guard pinned == nil || stored == nil || pinned == stored else { return nil }
        return .init(id: id, version: version, hash: pinned ?? stored, projectId: artifact["projectId"].text,
                     referenceId: reference?["referenceId"].text)
    }

    public static func preferredArtifactVersion(pinned: Int?, approved: Int?, current: Int) -> Int {
        pinned ?? approved ?? current
    }
    public static func spanDurationMilliseconds(start: String, end: String) -> Double {
        guard let start = Decimal(string: start), let end = Decimal(string: end) else { return 0 }
        return NSDecimalNumber(decimal: end - start).doubleValue / 1_000_000
    }
}
