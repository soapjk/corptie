import Combine
import CorptieClientCore
import CorptieConversation
import AppKit
import SwiftUI

enum WorkerSessionScope: Equatable {
    case active
    case archived
}

enum WorkerSessionGroupingMode: String, CaseIterable, Identifiable {
    case project
    case none

    var id: String { rawValue }

    @MainActor var title: String {
        switch self {
        case .project: L10n("Group by Project")
        case .none: L10n("All")
        }
    }
}

enum SessionCategory: String, CaseIterable, Identifiable {
    case worker
    case project
    case assistant

    var id: String { rawValue }

    init(session: TaskSession) {
        switch session.resolvedSessionKind {
        case .worker: self = .worker
        case .projectChat: self = .project
        case .assistantChat, .legacy: self = .assistant
        }
    }

    @MainActor var title: String {
        switch self {
        case .worker: L10n("Worker")
        case .project: L10n("Project")
        case .assistant: L10n("Chat")
        }
    }

    var systemImage: String {
        switch self {
        case .worker: "hammer"
        case .project: "scope"
        case .assistant: "bubble.left.and.bubble.right"
        }
    }
}

/// The sidebar projection is expensive for large Session collections, but a
/// selection change does not alter any of its inputs. Keep the immutable
/// result behind an explicit revision key so SwiftUI may reevaluate
/// `UnifiedConsoleView.body` without repeating filtering, sorting, and grouping.
struct SessionGroupProjectionKey: Equatable {
    let groupingRevision: UInt64
    let filterRevision: UInt64
    let entityRevision: UInt64
    let category: SessionCategory
    let workerScope: WorkerSessionScope
    let workerGroupingMode: WorkerSessionGroupingMode
    let searchText: String
}

@MainActor
final class SessionGroupProjectionStore: ObservableObject {
    private var cachedKey: SessionGroupProjectionKey?
    private var cachedGroups: [SessionGroup] = []
    private(set) var computationCount = 0

    func groups(
        for key: SessionGroupProjectionKey,
        make: () -> [SessionGroup]
    ) -> [SessionGroup] {
        if cachedKey == key {
            return cachedGroups
        }
        let groups = make()
        cachedKey = key
        cachedGroups = groups
        computationCount += 1
        return groups
    }
}

@MainActor
func makeSessionGroups(
    rows: [SessionRowModel],
    roles: [Role],
    tasks: [CorptieWorkerSession],
    projects: [Project],
    category: SessionCategory,
    workerScope: WorkerSessionScope = .active,
    workerGroupingMode: WorkerSessionGroupingMode = .project
) -> [SessionGroup] {
    // Read each observable row exactly once. Repeated @Published property
    // access inside lazy filter + sort comparators dominated the 2,000-row
    // path even though the actual sort is cheap.
    var candidates: [(row: SessionRowModel, session: TaskSession, timestamp: String)] = []
    candidates.reserveCapacity(rows.count)
    for row in rows {
        let session = row.session
        guard session.isVisibleInSessionList, session.hasValidProductClassification,
              SessionCategory(session: session) == category else { continue }
        candidates.append((row, session, session.sortAt ?? ""))
    }
    candidates.sort { left, right in
        if (left.session.pinned == true) != (right.session.pinned == true) { return left.session.pinned == true }
        if left.timestamp != right.timestamp { return left.timestamp > right.timestamp }
        return left.row.id < right.row.id
    }
    let agentsByID = Dictionary(uniqueKeysWithValues: roles.map { ($0.roleId, $0) })
    let tasksByID = Dictionary(uniqueKeysWithValues: tasks.map { ($0.id, $0) })
    let projectsByID = Dictionary(uniqueKeysWithValues: projects.map { ($0.id, $0) })
    if category == .assistant {
        let chats = candidates.filter { $0.session.isPersonalChat }
        return BotChatGroup<SessionRowModel>.ordered(chats, key: { $0.session.botChatKey }, row: { $0.row }).map { group in
            let role = group.id.workspace == nil ? group.id.roleID.flatMap { agentsByID[$0] } : nil
            return SessionGroup(key: group.id.outlineID, title: role?.name ?? group.id.roleID ?? L10n("未绑定 BOT"),
                                rows: group.rows)
        }
    }
    var projectOrder: [String] = []
    var projectTitles: [String: String] = [:]
    var visibleWorkerRows: [SessionRowModel] = []
    var workerRows: [String: [SessionRowModel]] = [:]
    var workerProjectKeysByRowID: [String: String] = [:]
    var projectRows: [String: [SessionRowModel]] = [:]

    func registerProject(_ projectID: String?) -> String {
        let trimmedID = projectID?.trimmingCharacters(in: .whitespacesAndNewlines)
        let normalizedID = trimmedID.flatMap { $0.isEmpty ? nil : $0 }
        let key = normalizedID ?? "__no_project__"
        if projectTitles[key] == nil {
            projectOrder.append(key)
            projectTitles[key] = normalizedID.flatMap { projectsByID[$0]?.name }
                ?? (normalizedID == nil ? L10n("No Project") : L10n("Unknown Project"))
        }
        return key
    }

    for candidate in candidates {
        let row = candidate.row
        let session = candidate.session
        switch session.resolvedSessionKind {
        case .projectChat:
            let projectKey = registerProject(session.projectId)
            projectRows[projectKey, default: []].append(row)
        case .worker:
            let task = session.workerSessionId.flatMap { tasksByID[$0] }
            let isArchived = session.archived == true
            guard (workerScope == .archived) == isArchived else { continue }
            visibleWorkerRows.append(row)
            let projectKey = registerProject(task?.projectId ?? session.projectId)
            workerProjectKeysByRowID[row.id] = projectKey
            workerRows[projectKey, default: []].append(row)
        case .assistantChat, .legacy:
            continue
        }
    }

    var groups: [SessionGroup] = []
    if category == .worker,
       workerScope == .active,
       workerGroupingMode == .none,
       !visibleWorkerRows.isEmpty {
        let rowSubtitles: [String: String] = Dictionary(
            uniqueKeysWithValues: visibleWorkerRows.compactMap { row -> (String, String)? in
                guard let projectKey = workerProjectKeysByRowID[row.id],
                      let projectTitle = projectTitles[projectKey] else { return nil }
                return (row.id, projectTitle)
            }
        )
        groups.append(SessionGroup(
            key: "worker-ungrouped",
            title: "",
            rows: visibleWorkerRows,
            showsHeader: false,
            rowSubtitles: rowSubtitles
        ))
        return groups
    }
    for projectKey in projectOrder {
        if category == .worker,
           let rows = workerRows[projectKey],
           !rows.isEmpty {
            groups.append(SessionGroup(
                key: "worker-project:\(projectKey)",
                title: projectTitles[projectKey] ?? L10n("Unknown Project"),
                rows: rows
            ))
        } else if category == .project,
                  let rows = projectRows[projectKey],
                  !rows.isEmpty {
            groups.append(SessionGroup(
                key: "project:\(projectKey)",
                title: projectTitles[projectKey] ?? L10n("Unknown Project"),
                rows: rows
            ))
        }
    }
    return groups
}

// 按搜索词筛选会话（匹配标题/摘要/Agent/工作目录，大小写不敏感）。
@MainActor
func filteredSessionRows(_ rows: [SessionRowModel], query: String) -> [SessionRowModel] {
    let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return rows }
    return rows.filter { matchesSessionSearch($0.session, trimmedQuery: trimmed) }
}

func matchesSessionSearch(_ session: TaskSession, trimmedQuery: String) -> Bool {
    trimmedQuery.isEmpty || [session.title, session.summary, session.agent, session.external?.cwd ?? ""]
        .contains { $0.localizedCaseInsensitiveContains(trimmedQuery) }
}

// 解析某个 Tab（SessionCategory）下应选中的会话 id：
//  - 当前选择仍属于该 Tab 且存在 → 保留；
//  - 否则若该 Tab 记住的上次选择仍存在 → 恢复；
//  - 否则回退到该 Tab 的第一个会话；
//  - 该 Tab 无会话时返回 nil。
@MainActor
func resolvedSessionSelection(
    category: SessionCategory,
    rows: [SessionRowModel],
    selectedSessionId: String?,
    lastSelectedId: String?,
    workerScope: WorkerSessionScope = .active
) -> String? {
    let visibleRows = rows.filter { row in
        guard row.session.hasValidProductClassification else { return false }
        guard SessionCategory(session: row.session) == category else { return false }
        guard category == .worker else { return true }
        return (workerScope == .archived) == isArchivedWorkerSession(row.session)
    }
    if let selectedSessionId,
       visibleRows.contains(where: { $0.id == selectedSessionId }) {
        return selectedSessionId
    }
    guard let first = visibleRows.first else { return nil }
    if let lastSelectedId, visibleRows.contains(where: { $0.id == lastSelectedId }) {
        return lastSelectedId
    }
    return first.id
}

func isArchivedWorkerSession(_ session: TaskSession) -> Bool {
    session.resolvedSessionKind == .worker && session.archived == true
}

enum SessionSelectionRecoveryPolicy {
    private static let historyLimit = 50

    static func restoring(recentSessionIDs: [String], sessions: [TaskSession]) -> String? {
        recentSessionIDs.first { id in
            sessions.contains { $0.id == id && $0.archived != true && $0.hasValidProductClassification }
        }
    }

    static func recording(_ sessionID: String, in recentSessionIDs: [String]) -> [String] {
        var result = recentSessionIDs.filter { $0 != sessionID }
        result.insert(sessionID, at: 0)
        return Array(result.prefix(historyLimit))
    }

}

// 会话详细信息面板：对话区右侧一条固定竖列（参考 Rudder 的 IssueDetail rail）。
//   固定在右侧，常驻展示，无收起/展开按钮；竖向排列详情字段。
//   Rudder 契约：rail 固定 280px，sticky 顶部，仅 <48rem 移动端才隐藏。
