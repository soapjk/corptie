/// A navigation key only. A BOT never owns a session or supplies its permissions.
public struct BotChatKey: Hashable, Sendable {
    public let workspace: ClientWorkspaceScope?
    public let roleID: String?

    public init(roleID: String?, workspace: ClientWorkspaceScope? = nil) {
        self.workspace = workspace
        self.roleID = roleID?.isEmpty == false ? roleID : nil
    }

    public init(scopedRoleID: String) {
        let parsed = ClientWorkspaceScope.parse(scopedRoleID)
        self.init(roleID: parsed?.resource ?? scopedRoleID, workspace: parsed?.scope)
    }

    public var scopedRoleID: String? {
        roleID.map { workspace?.scopedID($0) ?? $0 }
    }

    public var outlineID: String {
        "bot:" + (workspace?.key ?? "local") + (roleID.map { ":role:" + $0 } ?? ":unbound")
    }
}

public struct BotChatGroup<Row>: Identifiable {
    public let id: BotChatKey
    public private(set) var rows: [Row]

    /// Keep the existing chat order within each group. A BOT with no history
    /// still has a creation entry outside search and archive views.
    public static func ordered<Chat>(_ chats: [Chat], availableRoleIDs: [String] = [],
                                     key: (Chat) -> BotChatKey, row: (Chat) -> Row) -> [Self] {
        var groups: [Self] = []
        var indices: [BotChatKey: Int] = [:]
        func index(for id: BotChatKey) -> Int {
            if let index = indices[id] { return index }
            let index = groups.count
            indices[id] = index
            groups.append(Self(id: id, rows: []))
            return index
        }
        for chat in chats {
            let position = index(for: key(chat))
            groups[position].rows.append(row(chat))
        }
        for id in availableRoleIDs where !id.isEmpty {
            _ = index(for: .init(scopedRoleID: id))
        }
        return groups
    }
}

extension BotChatGroup: Sendable where Row: Sendable {}

extension ClientSession {
    public var isPersonalChat: Bool {
        projectId == nil && workerSessionId == nil && (sessionPurpose ?? .ordinary) == .ordinary
            && (sessionKind == "assistantChat" || sessionKind == nil)
    }
}

extension ClientChatCreationOptions {
    /// A removed or disabled BOT must never silently send a new chat to a peer.
    public func initialRoleID(requested: String?) -> String? {
        guard let requested else { return defaultRoleId }
        return roles.contains(where: { $0.id == requested }) ? requested : nil
    }
}

/// Limit the initial preview, never the underlying device inventory.
public enum BotChatPreview {
    public static let limit = 5
    public static func visibleCount(total: Int, showsAll: Bool) -> Int {
        showsAll ? max(0, total) : min(limit, max(0, total))
    }
}
