import AppKit
import Foundation
import CryptoKit
import CorptieClientCore
import CorptieConversation

enum ArtifactExportOutcome: Equatable {
    case success
    case repositoryConfirmationRequired
    case failed
}

@MainActor
final class ArtifactAPIClient: ObservableObject {
    static let shared = ArtifactAPIClient()

    @Published private(set) var artifactsByProject: [String: [ProjectArtifact]] = [:]
    @Published private(set) var artifactsByCorptieTask: [String: [ProjectArtifact]] = [:]
    @Published private(set) var projectLoadStates: [String: ArtifactCollectionLoadState] = [:]
    @Published private(set) var taskLoadStates: [String: ArtifactCollectionLoadState] = [:]
    @Published var errorMessage: String?

    private let baseURL: URL
    private let urlSession: URLSession
    private let resolveOwner: @MainActor (String) -> String?
    private let collectionCacheLimit: Int
    private var collectionRecency: [String] = []

    init(baseURL: URL = CorptieAppEnvironment.backendBaseURL, urlSession: URLSession = .shared,
         collectionCacheLimit: Int = 32,
         resolveOwner: @escaping @MainActor (String) -> String? = { EntityAPIClient.shared.task($0)?.logicalSessionId }) {
        self.baseURL = baseURL
        self.urlSession = urlSession
        self.resolveOwner = resolveOwner
        self.collectionCacheLimit = max(1, collectionCacheLimit)
    }

    /// Project and Task collections share one LRU budget. Eviction also invalidates
    /// in-flight responses, so a late request cannot resurrect an evicted list.
    private func touchCollection(_ key: String) {
        collectionRecency.removeAll { $0 == key }
        collectionRecency.append(key)
        while collectionRecency.count > collectionCacheLimit {
            let oldest = collectionRecency.removeFirst()
            requestTokens.removeValue(forKey: oldest)
            if oldest.hasPrefix("project:") {
                let id = String(oldest.dropFirst("project:".count))
                artifactsByProject.removeValue(forKey: id)
                projectLoadStates.removeValue(forKey: id)
                projectNextOffsets.removeValue(forKey: id)
            } else {
                let id = String(oldest.dropFirst(5))
                clearTaskCollection(id)
            }
        }
    }

    private var requestTokens: [String: UUID] = [:]
    private var pendingCreations: [SHA256.Digest: String] = [:]
    private var publishIdempotencyKeys: [SHA256.Digest: String] = [:]
    private var projectNextOffsets: [String: Int] = [:]
    private var taskNextOffsets: [String: Int] = [:]
    private var taskCollectionOwners: [String: String] = [:]
    private var externalRefreshTask: Task<Void, Never>?
    private static let requestTimeout: TimeInterval = 5

    func artifact(artifactId: String, projectId: String, workerSessionId: String?) -> ProjectArtifact? {
        let key = workerSessionId.map { "task:\($0)" } ?? "project:\(projectId)"
        if collectionRecency.contains(key) { touchCollection(key) }
        if let workerSessionId {
            guard let owner = try? logicalOwner(workerSessionId), taskCollectionOwners[workerSessionId] == owner else { return nil }
            return artifactsByCorptieTask[workerSessionId]?.first { $0.artifactId == artifactId && $0.projectId == projectId }
        }
        return artifactsByProject[projectId]?.first { $0.artifactId == artifactId }
    }

    private struct VisibleCollection: Hashable {
        let projectId: String
        let workerSessionId: String?
    }
    private var visibleCollections: [UUID: VisibleCollection] = [:]

    func showCollection(_ view: UUID, projectId: String, workerSessionId: String?) {
        visibleCollections[view] = VisibleCollection(projectId: projectId, workerSessionId: workerSessionId)
    }

    func hideCollection(_ view: UUID) {
        visibleCollections.removeValue(forKey: view)
    }

    /// State change sets can contain several rows for one atomic publish and
    /// fixed-reference repin. Debounce the burst and refresh only collections
    /// with a visible view; this is event-driven cache repair,
    /// not a polling loop.
    func refreshLoadedCollectionsAfterExternalChange() {
        NotificationCenter.default.post(name: .corptieResourceCatalogChanged, object: nil)
        externalRefreshTask?.cancel()
        externalRefreshTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(80))
            guard !Task.isCancelled, let self else { return }
            for collection in Set(self.visibleCollections.values) {
                guard !Task.isCancelled else { return }
                guard self.visibleCollections.values.contains(collection) else { continue }
                if let workerSessionId = collection.workerSessionId { await self.refresh(workerSessionId: workerSessionId) }
                else { await self.refresh(projectId: collection.projectId) }
            }
        }
    }

    func refresh(projectId: String) async {
        let key = "project:\(projectId)"
        touchCollection(key)
        let token = UUID()
        requestTokens[key] = token
        let previous = projectLoadStates[projectId]?.value ?? artifactsByProject[projectId]
        projectLoadStates[projectId] = .loading(previousValue: previous)
        do {
            var components = URLComponents(
                url: Self.endpointURL(baseURL: baseURL, path: "projects/\(projectId)/artifacts"),
                resolvingAgainstBaseURL: false
            )!
            components.queryItems = [URLQueryItem(name: "includeTotal", value: "false"), URLQueryItem(name: "limit", value: "100")]
            let envelope: ArtifactListEnvelope = try await get(components.url!)
            try envelope.validatePage(owner: nil, offset: 0, projectID: projectId)
            try Self.validateArtifactEnvelope(envelope)
            try Task.checkCancellation()
            guard requestTokens[key] == token else { return }
            artifactsByProject[projectId] = envelope.artifacts
            projectNextOffsets[projectId] = envelope.nextOffset
            projectLoadStates[projectId] = .loaded(envelope.artifacts)
        } catch is CancellationError {
            return
        } catch {
            guard requestTokens[key] == token else { return }
            if Self.invalidatesAccess(error) {
                artifactsByProject[projectId] = nil
                projectNextOffsets[projectId] = nil
            }
            projectLoadStates[projectId] = .failed(message: Self.displayMessage(for: error),
                previousValue: Self.invalidatesAccess(error) ? nil : previous)
        }
    }

    private func logicalOwner(_ workerSessionId: String) throws -> String {
        try ClientSessionOwnershipContract.requireLogicalID(resolveOwner(workerSessionId))
    }

    func refresh(workerSessionId: String) async {
        let key = "task:\(workerSessionId)"
        touchCollection(key)
        let token = UUID()
        requestTokens[key] = token
        let requestedOwner = resolveOwner(workerSessionId)
        if taskCollectionOwners[workerSessionId] != requestedOwner {
            clearTaskCollection(workerSessionId)
        }
        let previous = taskLoadStates[workerSessionId]?.value ?? artifactsByCorptieTask[workerSessionId]
        taskLoadStates[workerSessionId] = .loading(previousValue: previous)
        do {
            let owner = try ClientSessionOwnershipContract.requireLogicalID(requestedOwner)
            var components = URLComponents(
                url: Self.endpointURL(baseURL: baseURL, path: "sessions/\(owner)/artifacts"),
                resolvingAgainstBaseURL: false
            )!
            components.queryItems = [URLQueryItem(name: "includeTotal", value: "false"), URLQueryItem(name: "limit", value: "100")]
            let envelope: ArtifactListEnvelope = try await get(components.url!)
            try envelope.validatePage(owner: owner, offset: 0)
            try Self.validateArtifactEnvelope(envelope)
            try Task.checkCancellation()
            guard requestTokens[key] == token else { return }
            guard try logicalOwner(workerSessionId) == owner else { throw ClientConnectionError.invalidResponse }
            taskCollectionOwners[workerSessionId] = owner
            artifactsByCorptieTask[workerSessionId] = envelope.artifacts
            taskNextOffsets[workerSessionId] = envelope.nextOffset
            taskLoadStates[workerSessionId] = .loaded(envelope.artifacts)
        } catch is CancellationError {
            return
        } catch {
            guard requestTokens[key] == token else { return }
            let retained = (try? logicalOwner(workerSessionId)) == requestedOwner && (error is URLError) ? previous : nil
            if retained == nil { clearTaskCollection(workerSessionId) }
            taskLoadStates[workerSessionId] = .failed(message: Self.displayMessage(for: error), previousValue: retained)
        }
    }

    private func clearTaskCollection(_ workerSessionId: String) {
        artifactsByCorptieTask[workerSessionId] = nil
        taskNextOffsets[workerSessionId] = nil
        taskLoadStates[workerSessionId] = nil
        taskCollectionOwners[workerSessionId] = nil
    }

    func cancelRefresh(workerSessionId: String) {
        requestTokens.removeValue(forKey: "task:\(workerSessionId)")
    }

    func hasMore(projectId: String, workerSessionId: String?) -> Bool {
        if let workerSessionId { return taskNextOffsets[workerSessionId] != nil }
        return projectNextOffsets[projectId] != nil
    }

    func loadMore(projectId: String, workerSessionId: String?) async {
        guard !Task.isCancelled else { return }
        let key = workerSessionId.map { "task:\($0)" } ?? "project:\(projectId)"
        guard collectionRecency.contains(key) else { return }
        touchCollection(key)
        let token = requestTokens[key]
        let offset: Int?
        if let workerSessionId { offset = taskNextOffsets[workerSessionId] }
        else { offset = projectNextOffsets[projectId] }
        guard let offset else { return }
        do {
            let owner = try workerSessionId.map { try logicalOwner($0) }
            if let workerSessionId, taskCollectionOwners[workerSessionId] != owner { clearTaskCollection(workerSessionId); return }
            let path = owner.map { "sessions/\($0)/artifacts" } ?? "projects/\(projectId)/artifacts"
            var components = URLComponents(
                url: Self.endpointURL(baseURL: baseURL, path: path),
                resolvingAgainstBaseURL: false
            )!
            components.queryItems = [
                URLQueryItem(name: "includeTotal", value: "false"), URLQueryItem(name: "limit", value: "100"),
                URLQueryItem(name: "offset", value: String(offset))
            ]
            let envelope: ArtifactListEnvelope = try await get(components.url!)
            try envelope.validatePage(owner: owner, offset: offset, projectID: workerSessionId == nil ? projectId : nil)
            try Self.validateArtifactEnvelope(envelope)
            try Task.checkCancellation()
            guard requestTokens[key] == token else { return }
            if let workerSessionId {
                guard taskNextOffsets[workerSessionId] == offset, taskCollectionOwners[workerSessionId] == owner else { return }
                guard try logicalOwner(workerSessionId) == owner else { throw ClientConnectionError.invalidResponse }
                var known = Set((artifactsByCorptieTask[workerSessionId] ?? []).map(\.artifactId))
                artifactsByCorptieTask[workerSessionId, default: []].append(
                    contentsOf: envelope.artifacts.filter { known.insert($0.artifactId).inserted }
                )
                taskNextOffsets[workerSessionId] = envelope.nextOffset
                taskLoadStates[workerSessionId] = .loaded(artifactsByCorptieTask[workerSessionId] ?? [])
            } else {
                guard projectNextOffsets[projectId] == offset else { return }
                var known = Set((artifactsByProject[projectId] ?? []).map(\.artifactId))
                artifactsByProject[projectId, default: []].append(
                    contentsOf: envelope.artifacts.filter { known.insert($0.artifactId).inserted }
                )
                projectNextOffsets[projectId] = envelope.nextOffset
                projectLoadStates[projectId] = .loaded(artifactsByProject[projectId] ?? [])
            }
        } catch is CancellationError {
            return
        } catch {
            guard requestTokens[key] == token, collectionRecency.contains(key) else { return }
            if Self.invalidatesAccess(error) {
                let failure = ArtifactCollectionLoadState.failed(message: Self.displayMessage(for: error), previousValue: nil)
                if let workerSessionId {
                    clearTaskCollection(workerSessionId)
                    taskLoadStates[workerSessionId] = failure
                } else {
                    artifactsByProject[projectId] = nil
                    projectNextOffsets[projectId] = nil
                    projectLoadStates[projectId] = failure
                }
            }
            errorMessage = Self.displayMessage(for: error)
        }
    }

    func loadRemainingTaskReferences(projectId: String, workerSessionId: String) async {
        while !Task.isCancelled, let offset = taskNextOffsets[workerSessionId] {
            await loadMore(projectId: projectId, workerSessionId: workerSessionId)
            // Errors and superseded requests must not become a retry loop.
            guard let next = taskNextOffsets[workerSessionId], next > offset else { return }
        }
    }

    func detail(artifact: ProjectArtifact, version: Int, offset: Int = 0, turnExecutionId: String) async -> ArtifactDetailEnvelope? {
        guard let pinnedVersion = artifact.versions.first(where: { $0.version == version && $0.artifactId == artifact.artifactId }) else {
            errorMessage = "The selected immutable Artifact version is unavailable."
            return nil
        }
        let reference = activeReference(artifact, version: version)
        guard artifact.version != version || artifact.referenceId == nil || reference != nil else {
            errorMessage = "原引用已失效，无法打开此版本。"
            return nil
        }
        var components = URLComponents(url: Self.endpointURL(baseURL: baseURL, path: "artifacts/\(artifact.artifactId)"), resolvingAgainstBaseURL: false)!
        components.queryItems = [
            URLQueryItem(name: "version", value: String(pinnedVersion.version)),
            URLQueryItem(name: "offset", value: String(offset)),
            URLQueryItem(name: "limit", value: String(ArtifactContentPagingPolicy.pageBytes)),
            URLQueryItem(name: "turnExecutionId", value: turnExecutionId)
        ]
        if let reference {
            guard reference.pinnedHash == nil || pinnedVersion.contentHash == nil || reference.pinnedHash == pinnedVersion.contentHash else {
                errorMessage = "文档位置与所选版本不匹配。"
                return nil
            }
            components.queryItems?.append(URLQueryItem(name: "referenceId", value: reference.referenceId))
        }
        let hash = reference?.pinnedHash ?? pinnedVersion.contentHash
        if let hash { components.queryItems?.append(.init(name: "contentHash", value: hash)) }
        do {
            let (data, response) = try await urlSession.data(from: components.url!)
            try Self.validate(response: response, data: data)
            let page = try await decode(ArtifactDetailEnvelope.self, data: data)
            guard page.artifactId == artifact.artifactId, page.version == version,
                  reference == nil || page.referenceId == reference?.referenceId,
                  page.range.offset == offset, hash == nil || page.contentHash == hash else {
                throw ClientConnectionError.invalidResponse
            }
            return page
        } catch { errorMessage = error.localizedDescription; return nil }
    }

    func create(projectId: String, title: String, summary: String, content: String, visibility: ArtifactVisibility,
                workerSessionId: String?, relation: String = "implementation_spec", required: Bool = false,
                versionPolicy: String = "fixed") async -> ProjectArtifact? {
        await createAttachment(projectId: projectId, workerSessionId: workerSessionId, visibility: visibility,
            fields: ["title": title, "summary": summary, "content": content],
            relation: relation, required: required, versionPolicy: versionPolicy) { ($0, nil) }
    }

    func importFile(projectId: String, fileURL: URL, visibility: ArtifactVisibility, workerSessionId: String?) async -> ArtifactImportEnvelope? {
        await createAttachment(projectId: projectId, workerSessionId: workerSessionId, visibility: visibility,
            fields: ["importPath": fileURL.path, "title": fileURL.lastPathComponent],
            relation: "implementation_spec", required: false, versionPolicy: "fixed") { ($0.artifact, $0.receipt.contentHash) }
    }

    private static func contentDigest(_ content: String) -> String {
        SHA256.hash(data: Data(content.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    private func createAttachment<Response: Decodable & Sendable>(
        projectId: String, workerSessionId: String?, visibility: ArtifactVisibility, fields: [String: String],
        relation: String, required: Bool, versionPolicy: String,
        unpack: (Response) -> (ProjectArtifact, String?)
    ) async -> Response? {
        var body: [String: Any] = fields
        var target: String?
        if let workerSessionId {
            guard let owner = try? logicalOwner(workerSessionId) else {
                errorMessage = "会话归属数据需要更新，原内容已保留。"
                return nil
            }
            target = owner
            body["logicalSessionId"] = owner
            body["relation"] = relation
            body["required"] = required
            body["versionPolicy"] = versionPolicy
        } else if visibility == .sessionPrivate || visibility == .taskPrivate {
            errorMessage = "缺少会话归属，原内容已保留。"
            return nil
        }
        body["visibility"] = target == nil ? visibility.rawValue : ArtifactVisibility.sessionPrivate.rawValue
        // Retain only a digest and request key across an uncertain response.
        guard let bytes = try? JSONSerialization.data(withJSONObject: [projectId, body] as [Any], options: .sortedKeys) else {
            errorMessage = "无法编码附件请求，原内容已保留。"
            return nil
        }
        let identity = SHA256.hash(data: bytes)
        let key = pendingCreations[identity] ?? UUID().uuidString
        pendingCreations[identity] = key
        body["idempotencyKey"] = key
        guard let response: Response = await mutate("projects/\(projectId)/artifacts", method: "POST", body: body) else { return nil }
        let (artifact, importHash) = unpack(response)
        guard artifact.projectId == projectId, artifact.status == "active" else {
            errorMessage = "附件归属不符，原内容已保留。"
            return nil
        }
        if let target {
            let submittedHash = fields["content"].map { Self.contentDigest($0) }
            guard artifact.visibility == .sessionPrivate,
                  let version = artifact.versions.first(where: { $0.version == 1 && $0.artifactId == artifact.artifactId }),
                  let hash = version.contentHash, hash.utf8.count == 64, hash.allSatisfy({ "0123456789abcdef".contains($0) }),
                  artifact.version == 1, artifact.contentHash == hash, importHash == nil || importHash == hash,
                  submittedHash == nil || submittedHash == hash,
                  let ref = artifact.references.first(where: {
                      $0.referenceId == artifact.referenceId && artifact.isBound(to: target, through: $0)
                          && $0.revokedAt == nil && $0.pinnedVersion == 1
                  }), !ref.referenceId.isEmpty, ref.artifactId == artifact.artifactId, ref.projectId == projectId,
                  ref.pinnedHash == hash, ref.relation == relation, ref.required == required, ref.versionPolicy == versionPolicy else {
                errorMessage = "附件的固定版本或引用不符，原内容已保留。"
                return nil
            }
        }
        if pendingCreations[identity] == key { pendingCreations.removeValue(forKey: identity) }
        return response
    }

    func publish(artifact: ProjectArtifact, workerSessionId: String?, content: String, summary: String,
                 selection: ArtifactDetailEnvelope? = nil) async -> Bool {
        if let selection, selection.artifactId != artifact.artifactId {
            errorMessage = "所选版本与附件不匹配，内容已保留。"
            return false
        }
        guard let workerSessionId,
              artifact.availableActions?.contains("publish_and_repin") == true else {
            guard workerSessionId == nil || artifact.availableActions?.contains("publish") == true else {
                errorMessage = L10n("This Artifact is read-only in this task.")
                return false
            }
            var body: [String: Any] = ["content": content, "summary": summary, "approvalStatus": "approved",
                                       "expectedResourceVersion": artifact.resourceVersion]
            if let selection, let referenceID = selection.referenceId {
                body["referenceId"] = referenceID
                body["expectedPinnedVersion"] = selection.version
                body["expectedPinnedHash"] = selection.contentHash
            }
            let result: ArtifactPublicationEnvelope? = await mutate(
                "artifacts/\(artifact.artifactId)/versions", method: "POST", body: body)
            guard let result else { return false }
            return result.artifact.artifactId == artifact.artifactId && result.artifact.projectId == artifact.projectId
                && result.version.artifactId == artifact.artifactId && result.version.version == artifact.currentVersion + 1
        }
        guard let logicalSessionId = try? logicalOwner(workerSessionId) else {
            errorMessage = "会话归属数据需要更新，内容已保留。"
            return false
        }
        let selectedID = selection?.referenceId ?? artifact.referenceId
        let candidates = artifact.references.filter {
            artifact.isBound(to: logicalSessionId, through: $0) && $0.revokedAt == nil && $0.versionPolicy == "fixed"
                && $0.artifactId == artifact.artifactId && $0.projectId == artifact.projectId
                && (selectedID == nil || $0.referenceId == selectedID)
                && (selection == nil || $0.pinnedVersion == selection?.version)
        }
        guard candidates.count == 1, let reference = candidates.first else {
            errorMessage = L10n("This Artifact is read-only in this task.")
            return false
        }
        let versionHash = artifact.versions.first { $0.version == reference.pinnedVersion }?.contentHash
        let knownHashes = [reference.pinnedHash, versionHash, selection?.contentHash].compactMap { $0 }
        guard Set(knownHashes).count <= 1 else {
            errorMessage = "引用与固定版本不匹配，内容已保留。"
            return false
        }
        let digest = Self.contentDigest(content)
        let parts = [logicalSessionId, artifact.projectId, artifact.artifactId, String(artifact.resourceVersion),
                     reference.referenceId, String(reference.pinnedVersion), knownHashes.first ?? "", summary, digest]
        guard let identityBytes = try? JSONEncoder().encode(parts) else { return false }
        let requestIdentity = SHA256.hash(data: identityBytes)
        let idempotencyKey = publishIdempotencyKeys[requestIdentity] ?? UUID().uuidString
        publishIdempotencyKeys[requestIdentity] = idempotencyKey
        var fields: [String: Any] = [
            "content": content, "summary": summary, "approvalStatus": "approved",
            "referenceId": reference.referenceId, "expectedResourceVersion": artifact.resourceVersion,
            "expectedPinnedVersion": reference.pinnedVersion, "idempotencyKey": idempotencyKey
        ]
        fields["expectedPinnedHash"] = knownHashes.first
        let result: ArtifactPublicationEnvelope? = await mutate(
            "sessions/\(logicalSessionId)/artifacts/\(artifact.artifactId)/publish", method: "POST", body: fields)
        guard let result else { return false }
        guard result.logicalSessionId == logicalSessionId,
              result.artifact.artifactId == artifact.artifactId, result.version.artifactId == artifact.artifactId,
              result.referenceId == reference.referenceId, let repinned = result.reference,
              repinned.referenceId == reference.referenceId, repinned.artifactId == artifact.artifactId,
              result.artifact.isBound(to: logicalSessionId, through: repinned),
              result.artifact.projectId == artifact.projectId, result.artifact.boundSessionId == artifact.boundSessionId,
              result.artifact.status == "active", result.artifact.visibility == .sessionPrivate,
              repinned.projectId == artifact.projectId, repinned.revokedAt == nil, repinned.versionPolicy == "fixed",
              repinned.pinnedVersion == result.version.version,
              result.version.version == artifact.currentVersion + 1, result.version.byteLength == content.utf8.count,
              repinned.pinnedHash == digest, result.contentHash == digest, result.version.contentHash == digest
        else {
            errorMessage = "发布回执与原会话或引用不匹配，已保留原请求。"
            return false
        }
        publishIdempotencyKeys.removeValue(forKey: requestIdentity)
        await refresh(workerSessionId: workerSessionId)
        return true
    }

    func reference(artifactId: String, workerSessionId: String, relation: String, required: Bool, versionPolicy: String) async -> Bool {
        guard let logicalSessionId = try? logicalOwner(workerSessionId) else {
            errorMessage = "会话归属数据需要更新。"
            return false
        }
        let result: ArtifactReference? = await mutate("artifacts/\(artifactId)/references", method: "POST", body: [
            "logicalSessionId": logicalSessionId, "relation": relation, "required": required, "versionPolicy": versionPolicy
        ])
        return result != nil
    }

    func markSuperseded(artifactId: String) async -> Bool {
        let result: ProjectArtifact? = await mutate("artifacts/\(artifactId)", method: "PATCH", body: ["status": "superseded"])
        return result != nil
    }

    func revoke(referenceId: String, reason: String) async -> Bool {
        let result: ArtifactReference? = await mutate("artifacts/references/\(referenceId)/revoke", method: "POST", body: ["reason": reason])
        return result != nil
    }

    func acknowledge(referenceId: String) async -> Bool {
        let result: ArtifactReference? = await mutate("artifacts/references/\(referenceId)/acknowledge-update", method: "POST", body: ["confirmed": true])
        return result != nil
    }

    func export(artifact: ProjectArtifact, version: Int, destinationURL: URL, confirmRepositoryWrite: Bool, confirmOverwrite: Bool) async -> ArtifactExportOutcome {
        do {
            let pin = try pinnedReference(artifact: artifact, version: version)
            var request = URLRequest(url: Self.endpointURL(baseURL: baseURL, path: "artifacts/\(artifact.artifactId)/export"))
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            var fields: [String: Any] = [
                "destinationPath": destinationURL.path, "version": version,
                "referenceId": pin.referenceId, "confirmed": true,
                "confirmedRepositoryWrite": confirmRepositoryWrite, "confirmedOverwrite": confirmOverwrite
            ]
            fields["contentHash"] = pin.hash
            request.httpBody = try JSONSerialization.data(withJSONObject: fields)
            let (data, response) = try await urlSession.data(for: request)
            if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
                let payload = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
                if payload?["code"] as? String == "ARTIFACT_REPOSITORY_WRITE_CONFIRMATION_REQUIRED" {
                    return .repositoryConfirmationRequired
                }
                throw EntityLaunchError(message: payload?["error"] as? String ?? "Artifact export failed", code: payload?["code"] as? String)
            }
            let receipt = try await decode(ArtifactExportReceipt.self, data: data)
            guard receipt.artifactId == artifact.artifactId, receipt.version == version,
                  receipt.referenceId == pin.referenceId, pin.hash == nil || receipt.contentHash == pin.hash else { throw ClientConnectionError.invalidResponse }
            errorMessage = nil
            return .success
        } catch {
            ClientFailureDiagnostics.log(error, operation: "ArtifactAPIClient." + #function)
            errorMessage = error.localizedDescription
            return .failed
        }
    }

    func localFile(artifact: ProjectArtifact, version: Int) async throws -> ArtifactLocalFileReceipt {
        let pin = try pinnedReference(artifact: artifact, version: version)
        return try await localFile(artifactID: artifact.artifactId, version: version,
                                   referenceID: pin.referenceId, hash: pin.hash)
    }

    // The browser already holds an authorized detail page. Keep its exact
    // reference and let the host reauthorize it on the local-file request.
    func localFile(artifactID: String, version: Int, referenceID: String?, hash: String?) async throws -> ArtifactLocalFileReceipt {
        guard let referenceID, !referenceID.isEmpty else {
            throw EntityLaunchError(message: "此版本没有有效的文件访问引用，无法打开所在文件夹。", code: "ARTIFACT_NOT_FOUND_OR_FORBIDDEN")
        }
        var components = URLComponents(url: Self.endpointURL(baseURL: baseURL,
            path: "artifacts/\(artifactID)/local-file"), resolvingAgainstBaseURL: false)!
        components.queryItems = [.init(name: "version", value: String(version)),
                                 .init(name: "referenceId", value: referenceID)]
        if let hash { components.queryItems?.append(.init(name: "contentHash", value: hash)) }
        let receipt: ArtifactLocalFileReceipt
        do { receipt = try await get(components.url!) }
        catch let error as EntityLaunchError where ["ARTIFACT_NOT_FOUND_OR_FORBIDDEN", "ARTIFACT_VERSION_NOT_PINNED",
            "ARTIFACT_VERSION_HASH_MISMATCH", "ARTIFACT_SESSION_BINDING_INVALID"].contains(error.code ?? "") {
            throw ClientConnectionError.invalidResponse
        }
        guard receipt.artifactId == artifactID, receipt.version == version, receipt.referenceId == referenceID,
              hash == nil || receipt.contentHash == hash else {
            throw EntityLaunchError(message: "文档位置与所选版本不匹配。", code: "ARTIFACT_VERSION_HASH_MISMATCH")
        }
        return receipt
    }

    private func activeReference(_ artifact: ProjectArtifact, version: Int) -> ArtifactReference? {
        let preferredID = artifact.version == version ? artifact.referenceId : nil
        return artifact.references.first {
            $0.revokedAt == nil && $0.pinnedVersion == version && $0.artifactId == artifact.artifactId
                && $0.projectId == artifact.projectId && (preferredID == nil || $0.referenceId == preferredID)
        }
    }

    private func pinnedReference(artifact: ProjectArtifact, version: Int) throws -> (referenceId: String, hash: String?) {
        guard let reference = activeReference(artifact, version: version),
              let selected = artifact.versions.first(where: { $0.version == version && $0.artifactId == artifact.artifactId }),
              reference.pinnedHash == nil || selected.contentHash == nil || reference.pinnedHash == selected.contentHash else {
            throw EntityLaunchError(message: "Artifact content requires an active Reference pinned to this exact version and hash.", code: "ARTIFACT_NOT_FOUND_OR_FORBIDDEN")
        }
        return (reference.referenceId, reference.pinnedHash ?? selected.contentHash)
    }

    private func get<T: Decodable & Sendable>(_ path: String) async throws -> T {
        try await get(Self.endpointURL(baseURL: baseURL, path: path))
    }

    private func get<T: Decodable & Sendable>(_ url: URL) async throws -> T {
        var request = URLRequest(url: url)
        request.timeoutInterval = Self.requestTimeout
        let (data, response) = try await urlSession.data(for: request)
        try Self.validate(response: response, data: data)
        return try await decode(T.self, data: data)
    }

    private func mutate<T: Decodable & Sendable>(_ path: String, method: String, body: [String: Any]) async -> T? {
        do {
            var request = URLRequest(url: Self.endpointURL(baseURL: baseURL, path: path))
            request.httpMethod = method
            request.timeoutInterval = Self.requestTimeout
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONSerialization.data(withJSONObject: body)
            let (data, response) = try await urlSession.data(for: request)
            try Self.validate(response: response, data: data)
            let result = try await decode(T.self, data: data)
            errorMessage = nil
            return result
        } catch { errorMessage = error.localizedDescription; return nil }
    }

    private func decode<T: Decodable & Sendable>(_ type: T.Type, data: Data) async throws -> T {
        return try await Task.detached(priority: .userInitiated) {
            let decoder = JSONDecoder()
            decoder.keyDecodingStrategy = .convertFromSnakeCase
            return try decoder.decode(type, from: data)
        }.value
    }

    private static func validate(response: URLResponse, data: Data) throws {
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            if let status = (response as? HTTPURLResponse)?.statusCode, [401, 403, 410].contains(status) {
                throw ClientConnectionError.httpStatus(status)
            }
            let payload = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
            throw EntityLaunchError(message: payload?["error"] as? String ?? "Artifact request failed", code: payload?["code"] as? String)
        }
    }

    private static func invalidatesAccess(_ error: Error) -> Bool {
        if error is ClientConnectionError || error is ClientServiceFailure { return true }
        return ["ARTIFACT_NOT_FOUND_OR_FORBIDDEN", "ARTIFACT_SESSION_BINDING_INVALID", "SESSION_NOT_FOUND",
                "SESSION_OWNERSHIP_UPGRADE_REQUIRED"].contains((error as? EntityLaunchError)?.code ?? "")
    }

    private static func displayMessage(for error: Error) -> String {
        if let urlError = error as? URLError, urlError.code == .timedOut {
            return "Artifact request timed out. Check the backend and retry."
        }
        return error.localizedDescription
    }

    private static func validateArtifactEnvelope(_ envelope: ArtifactListEnvelope) throws {
        let statuses = Set(["active", "superseded", "revoked"])
        let policies = Set(["fixed", "latest_approved"])
        for artifact in envelope.artifacts {
            guard statuses.contains(artifact.status) else {
                throw EntityLaunchError(
                    message: "Artifact \(artifact.artifactId) has unsupported status \(artifact.status).",
                    code: "ARTIFACT_STATUS_UNKNOWN"
                )
            }
            if let reference = artifact.references.first(where: { !policies.contains($0.versionPolicy) }) {
                throw EntityLaunchError(
                    message: "Artifact Reference \(reference.referenceId) has unsupported version policy \(reference.versionPolicy).",
                    code: "ARTIFACT_VERSION_POLICY_UNKNOWN"
                )
            }
        }
    }

    nonisolated static func endpointURL(baseURL: URL, path: String) -> URL {
        path.split(separator: "/").reduce(baseURL) { partial, component in
            partial.appendingPathComponent(String(component))
        }
    }
}
