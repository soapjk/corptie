import Foundation

/// Exactly one lookup key, always relative to the device providing the transport.
public enum ClientProjectGitLocation: Encodable, Hashable, Sendable {
    case workspace(String)
    case directory(String)
    case project(String)

    fileprivate var fields: [String: String] {
        switch self {
        case .workspace(let id): ["workspaceId": id]
        case .directory(let path): ["directoryPath": path]
        case .project(let id): ["projectId": id]
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(fields)
    }
}

public struct ClientProjectGitOptions: Decodable, Sendable {
    public struct Branch: Decodable, Sendable, Identifiable {
        public let name: String
        public let headOid: String
        public let owner: String?
        public let disabledReason: String?
        public var id: String { name }
        public var available: Bool { owner == nil && disabledReason == nil }
    }

    public let schemaVersion: Int
    public let git: Bool
    public let repositoryName: String?
    public let defaultName: String
    public let currentBranch: String?
    public let maintenanceBranch: String?
    public let revision: Int?
    public let branches: [Branch]
    public let remoteBranches: [String]
    public let remotes: [String]
    public let remoteTips: [String: String]?
    public let taskBranches: [String]?
}

public struct ClientProjectMaintenance: Encodable, Sendable, Equatable {
    public enum Mode: String, Encodable, CaseIterable, Sendable {
        case local, remote, create, publish
    }
    public let mode: Mode
    public let branch: String
    public internal(set) var remote: String?
    public internal(set) var remoteBranch: String?
    public internal(set) var base: String?
    public internal(set) var expectedHead: String?
    public internal(set) var confirmPublish: Bool?
}

public struct ClientProjectPort: Encodable, Equatable, Sendable {
    public enum Mode: String, Encodable, Sendable {
        case merge
        case cherryPick = "cherry-pick"
    }
    public let projectId: String
    public let targetBranch: String
    public let sourceBranch: String
    public let mode: Mode
    public let commits: [String]?
    public struct Resolution: Encodable, Equatable, Sendable {
        public enum Side: String, Encodable, Sendable { case source, target }
        public let key: String
        public let side: Side
        public init(key: String, side: Side) {
            self.key = key
            self.side = side
        }
    }
    public let resolutions: [Resolution]

    public init(projectId: String, targetBranch: String, sourceBranch: String, mode: Mode,
                commits: [String]? = nil, resolutions: [Resolution] = []) {
        self.resolutions = resolutions
        self.projectId = projectId
        self.targetBranch = targetBranch
        self.sourceBranch = sourceBranch
        self.mode = mode
        self.commits = commits
    }
}

public struct ClientProjectSwitchPreview: Decodable, Sendable {
    public let schemaVersion: Int
    public let previewId: String
    public let from: String
    public let to: String
    public let sessionCount: Int
    public let followCount: Int?
    public let planCount: Int?
    public let revision: Int
}

public struct ClientProjectPortPreview: Decodable, Sendable {
    public struct Commit: Decodable, Identifiable, Sendable {
        public let oid: String
        public let subject: String
        public var id: String { oid }
    }
    public let schemaVersion: Int
    public let previewId: String
    public let commits: [Commit]
    public let files: [String]
    public let patch: String?
    public struct Conflict: Decodable, Sendable, Identifiable {
        public let key: String
        public let file: String
        public let step: String
        public let sourceDeleted: Bool
        public let targetDeleted: Bool
        public var id: String { key }
    }
    public let conflicts: [Conflict]?
}

/// The write and every retry reuse the exact reviewed inputs and a single request ID.
/// A cherry-pick candidate list is never an executable review.
public struct ClientProjectGitReview: Sendable {
    public enum Preview: Sendable {
        case change(ClientProjectMaintenance, ClientProjectSwitchPreview)
        case port(ClientProjectPort, ClientProjectPortPreview)
    }
    public let preview: Preview
    public let projectId: String
    public let requestId: String
    fileprivate init(projectId: String, preview: Preview) {
        self.projectId = projectId
        self.preview = preview
        self.requestId = UUID().uuidString
    }

    public var canExecute: Bool {
        switch preview {
        case .change: true
        case let .port(input, result):
            result.conflicts?.isEmpty != false && !result.commits.isEmpty && (input.mode == .merge || input.commits != nil)
        }
    }
}

public struct ClientProjectGitAPI: Sendable {
    public enum Route: Sendable { case desktop, pairedDevice }
    private let transport: BackendTransport
    private let route: Route

    public init(transport: BackendTransport, route: Route = .pairedDevice) {
        self.transport = transport
        self.route = route
    }

    private struct Change: Encodable {
        let projectId: String
        let maintenance: ClientProjectMaintenance
        var previewId: String?
        var requestId: String?
    }

    private struct PortWrite: Encodable {
        let input: ClientProjectPort
        let previewId: String
        let requestId: String

        func encode(to encoder: Encoder) throws {
            try input.encode(to: encoder)
            enum Key: CodingKey { case previewId, requestId }
            var container = encoder.container(keyedBy: Key.self)
            try container.encode(previewId, forKey: .previewId)
            try container.encode(requestId, forKey: .requestId)
        }
    }

    private struct Result: Decodable {
        let maintenanceBranchIsMain: Bool?
        let schemaVersion: Int
        let ok: Bool
    }

    private func post<Body: Encodable, Value: Decodable>(_ action: String, _ body: Body) async throws -> Value {
        guard route == .pairedDevice || transport.endpoint.isLoopback else { throw ClientConnectionError.outsideEndpoint }
        let prefix = route == .desktop ? [] : ["client", "v1"]
        var request = try transport.endpoint.request(path: prefix + ["projects", "git", action])
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        request.httpBody = try encoder.encode(body)
        let (data, _) = try await transport.data(for: request)
        return try ClientDecodingDiagnostics.decode(Value.self, from: data, context: "projects/git/" + action)
    }

    public func options(_ location: ClientProjectGitLocation, refreshRemote: String? = nil) async throws -> ClientProjectGitOptions {
        var fields = location.fields
        fields["remote"] = refreshRemote
        let value: ClientProjectGitOptions = try await post(refreshRemote == nil ? "options" : "refresh", fields)
        guard value.schemaVersion == 1,
              Set(value.branches.map(\.name)).count == value.branches.count,
              Set(value.remoteBranches).count == value.remoteBranches.count,
              Set(value.remotes).count == value.remotes.count else { throw ClientConnectionError.invalidResponse }
        return value
    }

    public func maintenanceDraft(_ location: ClientProjectGitLocation, refreshRemote: String? = nil) async throws -> ClientProjectMaintenanceDraft {
        ClientProjectMaintenanceDraft(options: try await options(location, refreshRemote: refreshRemote))
    }

    /// A missing endpoint on an older host allows legacy creation. Never downgrade
    /// on authorization, repository, network or response validation failures.
    public static func isUnsupported(_ error: Error) -> Bool {
        if let failure = error as? ClientServiceFailure {
            guard failure.statusCode != 401, failure.statusCode != 403 else { return false }
            return ["ROUTE_NOT_AVAILABLE", "CAPABILITY_UNSUPPORTED", "ROUTE_NOT_FOUND"].contains(failure.code)
                || (failure.statusCode == 404 && failure.code == "NOT_FOUND")
        }
        guard let connection = error as? ClientConnectionError, case .httpStatus(let status) = connection else { return false }
        return status == 404 || status == 405
    }

    public func previewSwitch(projectId: String, maintenance: ClientProjectMaintenance) async throws -> ClientProjectGitReview {
        let input = Change(projectId: projectId, maintenance: maintenance)
        let value: ClientProjectSwitchPreview = try await post("switch-preview", input)
        guard value.schemaVersion == 1, !value.previewId.isEmpty, value.to == maintenance.branch,
              value.from != value.to, value.sessionCount >= 0 else { throw ClientConnectionError.invalidResponse }
        return .init(projectId: projectId, preview: .change(maintenance, value))
    }

    public func previewPort(_ input: ClientProjectPort) async throws -> ClientProjectGitReview {
        guard !input.targetBranch.isEmpty, !input.sourceBranch.isEmpty, input.targetBranch != input.sourceBranch,
              input.mode == .cherryPick || input.commits == nil else { throw ClientConnectionError.invalidResponse }
        if let ids = input.commits {
            guard !ids.isEmpty, !ids.contains(""), Set(ids).count == ids.count else {
                throw ClientConnectionError.invalidResponse
            }
        }
        let value: ClientProjectPortPreview = try await post("port-preview", input)
        guard value.schemaVersion == 1, !value.previewId.isEmpty,
              Set(value.commits.map(\.oid)).count == value.commits.count,
              !value.commits.contains(where: { $0.oid.isEmpty }),
              input.commits == nil || input.commits == value.commits.map(\.oid) else {
            throw ClientConnectionError.invalidResponse
        }
        if let conflicts = value.conflicts {
            guard Set(conflicts.map(\.key)).count == conflicts.count,
                  !conflicts.contains(where: { $0.file.isEmpty || $0.key.isEmpty }) else {
                throw ClientConnectionError.invalidResponse
            }
        }
        return .init(projectId: input.projectId, preview: .port(input, value))
    }

    @discardableResult
    public func execute(_ review: ClientProjectGitReview) async throws -> ClientProjectBranch? {
        guard review.canExecute else { throw ClientConnectionError.invalidResponse }
        let result: Result
        switch review.preview {
        case let .change(maintenance, preview):
            result = try await post("switch", Change(projectId: review.projectId, maintenance: maintenance,
                previewId: preview.previewId, requestId: review.requestId))
        case let .port(input, preview):
            result = try await post("port", PortWrite(input: input, previewId: preview.previewId, requestId: review.requestId))
        }
        guard result.schemaVersion == 1, result.ok else { throw ClientConnectionError.invalidResponse }
        if case .change(_, let preview) = review.preview {
            guard let isMain = result.maintenanceBranchIsMain else { throw ClientConnectionError.invalidResponse }
            return ClientProjectBranch(name: preview.to, isMain: isMain)
        }
        return nil
    }
}
