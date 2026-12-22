import Foundation
import CorptieClientCore

enum ArtifactVisibility: String, Codable, CaseIterable, Identifiable, Sendable {
    case projectPrivate = "project_private"
    case taskPrivate = "task_private"
    case sessionPrivate = "session_private"
    case repositoryTracked = "repository_tracked"
    var id: String { rawValue }

}

struct ProjectArtifact: Identifiable, Codable, Hashable, Sendable {
    var id: String { artifactId }
    let artifactId: String
    let projectId: String
    let title: String
    let summary: String
    let visibility: ArtifactVisibility
    let boundSessionId: String?

    /// A migrated attachment keeps the public runtime row as its binding.
    /// The same reference must also identify the requested logical owner.
    func isBound(to owner: String, through reference: ArtifactReference) -> Bool {
        guard let boundSessionId, !boundSessionId.isEmpty,
              (reference.logicalSessionId ?? reference.sessionId) == owner else { return false }
        return boundSessionId == (reference.sessionId ?? owner)
    }

    let repositoryLocator: String?
    let currentVersion: Int
    let approvedVersion: Int?
    let status: String
    let sourceSessionId: String?
    let sourceEventId: String?
    let createdByActorId: String
    let createdAt: String
    let updatedAt: String
    let resourceVersion: Int
    let versions: [ArtifactVersion]
    let references: [ArtifactReference]
    let audit: [ArtifactAuditEvent]
    let availableActions: [String]?
    var referenceId: String? = nil
    var version: Int? = nil
    var contentHash: String? = nil

    private enum CodingKeys: String, CodingKey {
        case artifactId, projectId, title, summary, visibility
        case boundSessionId, repositoryLocator, currentVersion, approvedVersion
        case status, sourceSessionId, sourceEventId, createdByActorId, createdAt
        case updatedAt, resourceVersion, versions, references, audit
        case availableActions, referenceId, version, contentHash
    }

}

extension ProjectArtifact {
    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        artifactId = try values.decode(String.self, forKey: .artifactId)
        projectId = try values.decode(String.self, forKey: .projectId)
        title = try values.decode(String.self, forKey: .title)
        summary = try values.decode(String.self, forKey: .summary)
        visibility = try values.decode(ArtifactVisibility.self, forKey: .visibility)
        boundSessionId = try values.decodeIfPresent(String.self, forKey: .boundSessionId)
        repositoryLocator = try values.decodeIfPresent(String.self, forKey: .repositoryLocator)
        currentVersion = try values.decode(Int.self, forKey: .currentVersion)
        approvedVersion = try values.decodeIfPresent(Int.self, forKey: .approvedVersion)
        status = try values.decode(String.self, forKey: .status)
        sourceSessionId = try values.decodeIfPresent(String.self, forKey: .sourceSessionId)
        sourceEventId = try values.decodeIfPresent(String.self, forKey: .sourceEventId)
        createdByActorId = try values.decode(String.self, forKey: .createdByActorId)
        createdAt = try values.decode(String.self, forKey: .createdAt)
        updatedAt = try values.decode(String.self, forKey: .updatedAt)
        resourceVersion = try values.decode(Int.self, forKey: .resourceVersion)
        versions = try values.decode([ArtifactVersion].self, forKey: .versions)
        references = try values.decode([ArtifactReference].self, forKey: .references)
        audit = try values.decode([ArtifactAuditEvent].self, forKey: .audit)
        availableActions = try values.decodeIfPresent([String].self, forKey: .availableActions)
        referenceId = try values.decodeIfPresent(String.self, forKey: .referenceId)
        version = try values.decodeIfPresent(Int.self, forKey: .version)
        contentHash = try values.decodeIfPresent(String.self, forKey: .contentHash)
    }
}

enum ArtifactCollectionLoadState: Equatable, Sendable {
    case idle
    case loading(previousValue: [ProjectArtifact]?)
    case loaded([ProjectArtifact])
    case failed(message: String, previousValue: [ProjectArtifact]?)

    var value: [ProjectArtifact]? {
        switch self {
        case .idle: nil
        case .loading(let previous), .failed(_, let previous): previous
        case .loaded(let artifacts): artifacts
        }
    }
}

struct ArtifactVersion: Identifiable, Codable, Hashable, Sendable {
    var id: String { "\(artifactId):\(version)" }
    let artifactId: String
    let version: Int
    let contentHash: String?
    let byteLength: Int
    let mimeType: String
    let storageKey: String?
    let sourceSessionId: String?
    let sourceEventId: String?
    let supersedesVersion: Int?
    let approvalStatus: String
    let createdByActorId: String
    let createdAt: String
}

struct ArtifactReference: Identifiable, Codable, Hashable, Sendable {
    var id: String { referenceId }
    let referenceId: String
    let artifactId: String
    let projectId: String
    let sessionId: String?
    var logicalSessionId: String? = nil
    let relation: String
    let required: Bool
    let versionPolicy: String
    let pinnedVersion: Int
    let pinnedHash: String?
    let pendingVersion: Int?
    let pendingHash: String?
    let authorizedByActorId: String
    let authorizedAt: String
    let revokedAt: String?
    let revokedByActorId: String?
    let revocationReason: String?
    let resourceVersion: Int

    private enum CodingKeys: String, CodingKey {
        case referenceId, artifactId, projectId, sessionId, logicalSessionId
        case relation, required, versionPolicy, pinnedVersion, pinnedHash
        case pendingVersion, pendingHash, authorizedByActorId, authorizedAt, revokedAt
        case revokedByActorId, revocationReason, resourceVersion
    }

}

extension ArtifactReference {
    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        referenceId = try values.decode(String.self, forKey: .referenceId)
        artifactId = try values.decode(String.self, forKey: .artifactId)
        projectId = try values.decode(String.self, forKey: .projectId)
        sessionId = try values.decodeIfPresent(String.self, forKey: .sessionId)
        logicalSessionId = try values.decodeIfPresent(String.self, forKey: .logicalSessionId)
        relation = try values.decode(String.self, forKey: .relation)
        required = try values.decode(Bool.self, forKey: .required)
        versionPolicy = try values.decode(String.self, forKey: .versionPolicy)
        pinnedVersion = try values.decode(Int.self, forKey: .pinnedVersion)
        pinnedHash = try values.decodeIfPresent(String.self, forKey: .pinnedHash)
        pendingVersion = try values.decodeIfPresent(Int.self, forKey: .pendingVersion)
        pendingHash = try values.decodeIfPresent(String.self, forKey: .pendingHash)
        authorizedByActorId = try values.decode(String.self, forKey: .authorizedByActorId)
        authorizedAt = try values.decode(String.self, forKey: .authorizedAt)
        revokedAt = try values.decodeIfPresent(String.self, forKey: .revokedAt)
        revokedByActorId = try values.decodeIfPresent(String.self, forKey: .revokedByActorId)
        revocationReason = try values.decodeIfPresent(String.self, forKey: .revocationReason)
        resourceVersion = try values.decode(Int.self, forKey: .resourceVersion)
    }
}

struct ArtifactAuditEvent: Identifiable, Codable, Hashable, Sendable {
    var id: String { auditId }
    let auditId: String
    let artifactId: String?
    let projectId: String
    let action: String
    let actorId: String
    let sessionId: String?
    let workerSessionId: String?
    let fromVersion: Int?
    let toVersion: Int?
    let createdAt: String

    private enum CodingKeys: String, CodingKey {
        case auditId, artifactId, projectId, action, actorId
        case sessionId, workerSessionId, fromVersion, toVersion, createdAt
    }

}

extension ArtifactAuditEvent {
    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        auditId = try values.decode(String.self, forKey: .auditId)
        artifactId = try values.decodeIfPresent(String.self, forKey: .artifactId)
        projectId = try values.decode(String.self, forKey: .projectId)
        action = try values.decode(String.self, forKey: .action)
        actorId = try values.decode(String.self, forKey: .actorId)
        sessionId = try values.decodeIfPresent(String.self, forKey: .sessionId)
        workerSessionId = try values.decodeIfPresent(String.self, forKey: .workerSessionId)
        fromVersion = try values.decodeIfPresent(Int.self, forKey: .fromVersion)
        toVersion = try values.decodeIfPresent(Int.self, forKey: .toVersion)
        createdAt = try values.decode(String.self, forKey: .createdAt)
    }
}

struct ArtifactListEnvelope: Codable, Sendable {
    var schemaVersion: Int? = nil
    var logicalSessionId: String? = nil
    let artifacts: [ProjectArtifact]
    let totalCount: Int?
    let nextOffset: Int?

    func validatePage(owner: String?, offset: Int, projectID: String? = nil) throws {
        guard schemaVersion == nil || schemaVersion == 1, logicalSessionId == owner,
              artifacts.count <= 100, nextOffset.map({ $0 > offset }) ?? true,
              artifacts.allSatisfy({ artifact in
                  (projectID == nil || artifact.projectId == projectID) && artifact.references.allSatisfy {
                      $0.artifactId == artifact.artifactId && (owner == nil || ($0.logicalSessionId ?? $0.sessionId) == owner)
                  }
              }) else { throw ClientConnectionError.invalidResponse }
    }
}

struct ArtifactDetailEnvelope: Codable, Sendable {
    var referenceId: String? = nil
    let artifactId: String
    let version: Int
    let contentHash: String?
    let mimeType: String
    let totalBytes: Int
    let encoding: String?
    let content: String?
    let range: ArtifactReadRange
    let complete: Bool
    let pendingUpdate: ArtifactPendingUpdate?
    let readReceiptId: String
    let deduplicated: Bool
    let turnBudget: ArtifactTurnReadBudget
}

struct ArtifactReadRange: Codable, Sendable {
    let offset: Int
    let byteLength: Int
    let nextOffset: Int?
}

struct ArtifactPendingUpdate: Codable, Sendable {
    let version: Int
    let contentHash: String?
}

struct ArtifactTurnReadBudget: Codable, Sendable {
    let uniqueBytesUsed: Int
    let uniqueBytesLimit: Int
    let uniquePagesUsed: Int
    let uniquePagesLimit: Int
}

struct ArtifactImportReceipt: Codable, Sendable {
    let sourcePath: String
    let sourcePreserved: Bool
    let byteLength: Int
    let contentHash: String
    let remoteWrite: Bool
}

struct ArtifactImportEnvelope: Codable, Sendable {
    let artifact: ProjectArtifact
    let receipt: ArtifactImportReceipt
}

struct ArtifactPublicationEnvelope: Codable, Sendable {
    var logicalSessionId: String? = nil
    var contentHash: String? = nil
    var referenceId: String? = nil
    let artifact: ProjectArtifact
    let version: ArtifactVersion
    let reference: ArtifactReference?
    let operationStatus: String?
    let idempotentReplay: Bool?
}

struct ArtifactExportReceipt: Codable, Sendable {
    var referenceId: String? = nil
    let artifactId: String
    let version: Int
    let contentHash: String?
    let destinationPath: String
    let repositoryWrite: Bool
}

struct ArtifactLocalFileReceipt: Codable, Sendable, Equatable {
    var referenceId: String? = nil
    var contentHash: String? = nil
    let artifactId: String
    let version: Int
    let path: String
    let suggestedFilename: String
    let mimeType: String

    var fileURL: URL { URL(fileURLWithPath: path) }

    var applicationLookupURL: URL {
        fileURL.deletingLastPathComponent()
            .appendingPathComponent(suggestedFilename, isDirectory: false)
    }
}

enum ArtifactContentPagingPolicy {
    static let pageBytes = 64 * 1024

    static func previousOffset(currentOffset: Int) -> Int? {
        currentOffset > 0 ? max(0, currentOffset - pageBytes) : nil
    }
}
