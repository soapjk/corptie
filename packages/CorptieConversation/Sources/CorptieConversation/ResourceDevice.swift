import Foundation
import CorptieClientCore

/// The key identifies an authenticated principal, never a display name or a list position.
@MainActor public struct ResourceDevice {
    public let key: String
    public let name: String
    public let badge: ProjectTitleDevice?
    let local: Bool
    let issue: String?
    let api: @MainActor () async throws -> ClientResourceAPI
    let openSession: @MainActor (String) -> Void
    let projects: [(id: String, name: String)]
    private let prefix: String

    public init(key: String, name: String, badge: ProjectTitleDevice? = nil, local: Bool = false,
                issue: String? = nil, projects: [(id: String, name: String)] = [],
                api: @escaping @MainActor () async throws -> ClientResourceAPI,
                openSession: @escaping @MainActor (String) -> Void) {
        self.key = key
        self.name = name
        self.badge = badge
        self.local = local
        self.issue = issue
        self.api = api
        self.openSession = openSession
        self.projects = projects
        prefix = key.isEmpty ? "" : Data(key.utf8).base64EncodedString() + "|"
    }

    public func scoped(_ id: String) -> String { id.isEmpty ? "" : prefix + id }
    public func raw(_ id: String) -> String? {
        guard !id.isEmpty, id.hasPrefix(prefix), id.count > prefix.count else { return nil }
        return String(id.dropFirst(prefix.count))
    }
    public func scoped(_ focus: ClientResourceFocus) -> ClientResourceFocus {
        .init(id: scoped(focus.id), version: focus.version, hash: focus.hash,
              projectId: focus.projectId.map(scoped), referenceId: focus.referenceId)
    }
    public func raw(_ focus: ClientResourceFocus) -> ClientResourceFocus? {
        guard let id = raw(focus.id), focus.projectId == nil || focus.projectId.flatMap(raw) != nil else { return nil }
        return .init(id: id, version: focus.version, hash: focus.hash,
                     projectId: focus.projectId.flatMap(raw), referenceId: focus.referenceId)
    }
    func project(_ id: String, _ title: String) -> (id: String, name: String) {
        (scoped(id), name.isEmpty ? title : "\(name) · \(title)")
    }
    func display(_ item: ClientResourceSummary) -> ClientResourceSummary {
        item.catalogCopy(id: scoped(item.id), projectId: item.projectId.map(scoped), projectName: item.projectName)
    }
    func original(_ item: ClientResourceSummary) throws -> ClientResourceSummary {
        guard let id = raw(item.id), item.projectId == nil || item.projectId.flatMap(raw) != nil else {
            throw ClientConnectionError.outsideEndpoint
        }
        return item.catalogCopy(id: id, projectId: item.projectId.flatMap(raw), projectName: item.projectName)
    }
}

@MainActor extension Array where Element == ResourceDevice {
    func device(for id: String) -> ResourceDevice? {
        first { $0.issue == nil && $0.raw(id) != nil }
    }
}
