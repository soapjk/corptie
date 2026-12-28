/// Device identity is opaque and must include the authenticated route. A nil
/// project while switching a task to a different device never implies chat.
public struct CreationTarget: Equatable, Sendable {
    public enum Mode: Equatable, Sendable {
        case chat
        case awaitingProject
        case task(String)
        case child(project: String, parent: String)
    }

    public private(set) var hostID: String
    public private(set) var mode: Mode
    public private(set) var requestedRoleID: String?
    // A chat preset comes from navigation. Only a choice in the current
    // composer can carry over to the first project the user picks.
    private var pickedInComposer = false

    public init(hostID: String, mode: Mode, requestedRoleID: String? = nil) {
        self.hostID = hostID
        self.mode = mode
        self.requestedRoleID = requestedRoleID
    }

    public var projectID: String? {
        switch mode {
        case .chat, .awaitingProject: nil
        case .task(let id), .child(let id, _): id
        }
    }

    public var isChild: Bool {
        if case .child = mode { return true }
        return false
    }

    public mutating func selectHost(_ host: String) {
        guard host != hostID, !isChild else { return }
        hostID = host
        requestedRoleID = nil
        pickedInComposer = false
        if mode != .chat { mode = .awaitingProject }
    }

    public mutating func selectRole(_ id: String, on host: String) {
        selectHost(host)
        guard host == hostID else { return }
        requestedRoleID = id
        pickedInComposer = true
    }

    public mutating func selectProject(_ project: String?, on host: String) {
        guard !isChild else { return }
        selectHost(host)
        if let project {
            if projectID != project && (projectID != nil || !pickedInComposer) {
                requestedRoleID = nil
                pickedInComposer = false
            }
            mode = .task(project)
        } else {
            // A pick made for a project must not follow a detour through chat
            // into another project. A new explicit chat pick can still carry over.
            if projectID != nil { pickedInComposer = false }
            mode = .chat
        }
    }

    public func resolvedRole(in roles: [ClientWorkerSessionCreationOptions.Resource],
                             defaultRoleID: String?) -> String? {
        guard let id = requestedRoleID ?? defaultRoleID else { return nil }
        return roles.contains { $0.id == id } ? id : nil
    }

    static func validate(_ id: String?, in roles: [ClientWorkerSessionCreationOptions.Resource]) throws {
        if let id, id.isEmpty || !roles.contains(where: { $0.id == id }) {
            throw ClientConnectionError.invalidResponse
        }
    }
}

extension ClientControlAPI {
    /// The realtime first page replaces all previous rows. Never splice a
    /// different authorization scope or an earlier stream into the new page.
    public func completeRolePage(_ first: ClientControlUpdate) async throws -> ClientControlUpdate {
        guard first.kind == .roles, first.nextCursor != nil else { return first }
        return ClientControlUpdate(kind: .roles, items: try await roleDirectory(first),
                                   nextCursor: nil, resourceRevision: first.resourceRevision)
    }

    public func roleDirectory(_ first: ClientControlUpdate) async throws -> [ClientControlItem] {
        guard first.kind == .roles else { throw ClientConnectionError.invalidResponse }
        var items = first.items
        var cursor = first.nextCursor
        var seen = Set<String>()
        while let token = cursor {
            try Task.checkCancellation()
            guard seen.insert(token).inserted else { throw ClientConnectionError.invalidResponse }
            let page = try await list(.roles, cursor: token)
            items.append(contentsOf: page.items)
            cursor = page.nextCursor
        }
        return items
    }
}
