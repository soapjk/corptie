import Foundation

public enum ProjectOutlineSort: String, CaseIterable, Sendable {
    case standard, updated, name

    public var title: String {
        switch self {
        case .standard: "默认顺序"
        case .updated: "最近更新"
        case .name: "名称"
        }
    }

    public func ordered<Item>(_ items: [Item], id: (Item) -> String,
                              title: (Item) -> String, updatedAt: (Item) -> String,
                              activityAt: (Item) -> String? = { _ in nil },
                              prioritizesActivity: Bool = false) -> [Item] {
        guard self != .standard else { return items }
        let indexed = items.map { (item: $0, id: id($0), title: title($0),
                                   updatedAt: updatedAt($0), activityAt: activityAt($0)) }
        return indexed.sorted { left, right in
            if self == .updated {
                if prioritizesActivity, left.activityAt != right.activityAt {
                    return (left.activityAt ?? "") > (right.activityAt ?? "")
                }
                let lhs = left.activityAt ?? left.updatedAt
                let rhs = right.activityAt ?? right.updatedAt
                if lhs != rhs { return lhs > rhs }
                if prioritizesActivity, left.updatedAt != right.updatedAt {
                    return left.updatedAt > right.updatedAt
                }
            } else {
                let order = left.title.localizedStandardCompare(right.title)
                if order != .orderedSame { return order == .orderedAscending }
            }
            return left.id < right.id
        }.map(\.item)
    }
}

/// Keeps expanded Project groups compact until the user explicitly asks to see
/// the remaining active Tasks. Search and archive projections stay complete.
public enum ProjectOutlineTaskDisclosurePolicy {
    public static let defaultVisibleCount = 5

    public static func visibleCount(
        totalCount: Int,
        showsAll: Bool,
        isSearching: Bool,
        isShowingArchive: Bool
    ) -> Int {
        guard !showsAll, !isSearching, !isShowingArchive else {
            return max(0, totalCount)
        }
        return min(max(0, totalCount), defaultVisibleCount)
    }

    public static func hiddenCount(
        totalCount: Int,
        showsAll: Bool,
        isSearching: Bool,
        isShowingArchive: Bool
    ) -> Int {
        max(0, totalCount - visibleCount(
            totalCount: totalCount,
            showsAll: showsAll,
            isSearching: isSearching,
            isShowingArchive: isShowingArchive
        ))
    }
}

/// Both clients persist only explicit expansion: newly discovered groups stay folded.
public struct ProjectOutlineExpansionStore {
    private static let projectsKey = "corptie.projectOutline.expandedProjectIDs.v2"
    private static let chatKey = "corptie.projectOutline.chatExpanded.v2"
    private let defaults: UserDefaults

    public init(defaults: UserDefaults = .standard) { self.defaults = defaults }

    public func load() -> Set<String> {
        if let saved = defaults.stringArray(forKey: Self.projectsKey) { return Set(saved) }
        if let saved = defaults.stringArray(forKey: "corptie.workOutline.expandedWorkIDs.v2") { return Set(saved) }
        // Mobile already recorded explicit expansions; desktop's old inverse
        // preference cannot distinguish untouched groups from user expansions.
        return Set(defaults.stringArray(forKey: "corptie.mobile.expandedWorkIDs.v1") ?? [])
    }

    public func save(_ ids: Set<String>) {
        defaults.set(ids.sorted(), forKey: Self.projectsKey)
    }

    public func loadChat() -> Bool {
        if defaults.object(forKey: Self.chatKey) != nil { return defaults.bool(forKey: Self.chatKey) }
        if defaults.object(forKey: "corptie.workOutline.chatExpanded.v2") != nil {
            return defaults.bool(forKey: "corptie.workOutline.chatExpanded.v2")
        }
        if defaults.object(forKey: "console.workOutline.assistantCollapsed.v1") != nil {
            return !defaults.bool(forKey: "console.workOutline.assistantCollapsed.v1")
        }
        return false
    }

    public func saveChat(_ expanded: Bool) { defaults.set(expanded, forKey: Self.chatKey) }
}
