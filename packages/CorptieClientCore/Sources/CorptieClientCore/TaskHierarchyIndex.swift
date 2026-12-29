import Foundation

/// Resolve list edges using logical owners, retaining the original row IDs.
/// This is a display index only. Missing, cross-project and cyclic links must
/// never remove a row or authorize an action on its proposed parent.
public struct SessionListHierarchy: Sendable {
    public let parentByID: [String: String]
    public let childrenByID: [String: [String]]

    public init<Row: Identifiable>(_ rows: [Row], project: (Row) -> String?,
                                   owner: (Row) -> String?, parent: (Row) -> String?) where Row.ID == String {
        guard rows.contains(where: { parent($0) != nil }) else {
            parentByID = [:]
            childrenByID = [:]
            return
        }
        var owners: [String: (id: String, project: String?)] = [:]
        for row in rows {
            if let key = owner(row), owners[key] == nil { owners[key] = (row.id, project(row)) }
        }
        var links: [String: String] = [:]
        for row in rows {
            guard let key = parent(row), let target = owners[key],
                  target.project == project(row), target.id != row.id else { continue }
            links[row.id] = target.id
        }
        // Break one edge per cycle. Each chain is visited once, including
        // when a child arrives on an earlier page than its parent.
        var visited: [String: String] = [:]
        for row in rows where links[row.id] != nil && visited[row.id] == nil {
            var id = row.id
            while let next = links[id], visited[id] == nil {
                visited[id] = row.id
                if visited[next] == row.id {
                    links[id] = nil
                    break
                }
                id = next
            }
        }
        var children: [String: [String]] = [:]
        for row in rows {
            if let id = links[row.id] { children[id, default: []].append(row.id) }
        }
        parentByID = links
        childrenByID = children
    }
}

/// A single O(n) projection per inventory change. Never scans a whole Project in
/// each row body and never treats unloaded children as a server-side count.
public struct TaskHierarchyIndex: Sendable {
    public static func visibleOrder(nodes: [Node], expanded: Set<String>) -> [String] {
        let index=TaskHierarchyIndex(nodes:nodes)
        var result:[String]=[]
        var seen = Set<String>()
        var stack = nodes.filter { $0.parentWorkerSessionId == nil && !index.invalidNodeIDs.contains($0.id) }.map(\.id).reversed().map { $0 }
        while let id = stack.popLast() {
            guard seen.insert(id).inserted else { continue }
            result.append(id)
            if expanded.contains(id) { stack.append(contentsOf: (index.childrenByParentID[id] ?? []).reversed()) }
        }
        return result
    }
    public struct Node: Sendable, Equatable {
        public let id: String
        public let projectId: String
        public let parentWorkerSessionId: String?

        public init(id: String, projectId: String, parentWorkerSessionId: String?) {
            self.id = id; self.projectId = projectId; self.parentWorkerSessionId = parentWorkerSessionId
        }
    }
    public private(set) var rootIDsByProject: [String: [String]] = [:]
    public private(set) var childrenByParentID: [String: [String]] = [:]
    public private(set) var parentByWorkerSessionID: [String: String] = [:]
    public private(set) var unresolvedParentIDs: Set<String> = []
    public private(set) var invalidNodeIDs: Set<String> = []
    public private(set) var depthByWorkerSessionID: [String: Int] = [:]
    public private(set) var rootByWorkerSessionID: [String: String] = [:]

    public init(nodes: [Node], ancestors: [Node] = []) {
        var byID: [String: Node] = [:]
        var order: [String] = []
        for node in nodes + ancestors {
            if let prior = byID[node.id] {
                if prior != node { invalidNodeIDs.insert(node.id) }
                continue
            }
            byID[node.id] = node
            order.append(node.id)
        }
        for id in order {
            guard let node = byID[id], !invalidNodeIDs.contains(id) else { continue }
            guard let parentID = node.parentWorkerSessionId else {
                rootIDsByProject[node.projectId, default: []].append(id)
                continue
            }
            parentByWorkerSessionID[id] = parentID
            guard let parent = byID[parentID] else {
                unresolvedParentIDs.insert(parentID)
                continue
            }
            guard id != parentID, parent.projectId == node.projectId,
                  !invalidNodeIDs.contains(parentID) else {
                invalidNodeIDs.insert(id)
                continue
            }
            childrenByParentID[parentID, default: []].append(id)
        }
        // Resolve each chain once. Invalid cycles and cross-Project edges never
        // masquerade as roots, and depth lookups in a row stay O(1).
        for id in order where depthByWorkerSessionID[id] == nil && !invalidNodeIDs.contains(id) {
            var path: [String] = []
            var visiting = Set<String>()
            var cursor = id
            var baseDepth = -1
            var root = cursor
            var valid = true
            var unresolved = false
            while depthByWorkerSessionID[cursor] == nil {
                guard !invalidNodeIDs.contains(cursor), visiting.insert(cursor).inserted,
                      let node = byID[cursor] else { valid = false; break }
                path.append(cursor)
                guard let parentID = node.parentWorkerSessionId else { root = cursor; break }
                guard let parent = byID[parentID] else { unresolved = true; valid = false; break }
                guard parent.projectId == node.projectId else { valid = false; break }
                cursor = parentID
            }
            if let known = depthByWorkerSessionID[cursor] { baseDepth = known; root = rootByWorkerSessionID[cursor] ?? cursor }
            if valid {
                for member in path.reversed() { baseDepth += 1; depthByWorkerSessionID[member] = baseDepth; rootByWorkerSessionID[member] = root }
            } else if !unresolved { invalidNodeIDs.formUnion(path) }
        }
        for (parent, children) in childrenByParentID {
            childrenByParentID[parent] = children.filter { !invalidNodeIDs.contains($0) }
        }

    }
}
