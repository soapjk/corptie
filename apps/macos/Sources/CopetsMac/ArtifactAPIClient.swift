import AppKit
import Foundation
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
    private let collectionCacheLimit: Int
    private var collectionRecency: [String] = []

    init(baseURL: URL = CorptieAppEnvironment.backendBaseURL, urlSession: URLSession = .shared,
         collectionCacheLimit: Int = 32) {
        self.baseURL = baseURL
        self.urlSession = urlSession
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
                artifactsByCorptieTask.removeValue(forKey: id)
                taskLoadStates.removeValue(forKey: id)
                taskNextOffsets.removeValue(forKey: id)
            }
        }
    }

    private var requestTokens: [String: UUID] = [:]
    private var publishIdempotencyKeys: [String: String] = [:]
    private var projectNextOffsets: [String: Int] = [:]
    private var taskNextOffsets: [String: Int] = [:]
    private var externalRefreshTask: Task<Void, Never>?
    private static let requestTimeout: TimeInterval = 5

    func artifact(artifactId: String, projectId: String, taskId: String?) -> ProjectArtifact? {
        let key = taskId.map { "task:\($0)" } ?? "project:\(projectId)"
        if collectionRecency.contains(key) { touchCollection(key) }
        let artifacts = taskId.flatMap { artifactsByCorptieTask[$0] }
            ?? artifactsByProject[projectId]
            ?? []
        return artifacts.first { $0.artifactId == artifactId }
    }

    private struct VisibleCollection: Hashable {
        let projectId: String
        let taskId: String?
    }
    private var visibleCollections: [UUID: VisibleCollection] = [:]

    func showCollection(_ view: UUID, projectId: String, taskId: String?) {
        visibleCollections[view] = VisibleCollection(projectId: projectId, taskId: taskId)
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
                if let taskId = collection.taskId { await self.refresh(taskId: taskId) }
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
            projectLoadStates[projectId] = .failed(message: Self.displayMessage(for: error), previousValue: previous)
        }
    }

    private func logicalOwner(_ taskId: String) throws -> String {
        try ClientSessionOwnershipContract.requireLogicalID(EntityAPIClient.shared.task(taskId)?.logicalSessionId)
    }

    func refresh(taskId: String) async {
        let key = "task:\(taskId)"
        touchCollection(key)
        let token = UUID()
        requestTokens[key] = token
        let previous = taskLoadStates[taskId]?.value ?? artifactsByCorptieTask[taskId]
        taskLoadStates[taskId] = .loading(previousValue: previous)
        do {
            var components = URLComponents(
                url: Self.endpointURL(baseURL: baseURL, path: "sessions/\(try logicalOwner(taskId))/artifacts"),
                resolvingAgainstBaseURL: false
            )!
            components.queryItems = [URLQueryItem(name: "includeTotal", value: "false"), URLQueryItem(name: "limit", value: "100")]
            let envelope: ArtifactListEnvelope = try await get(components.url!)
            try Self.validateArtifactEnvelope(envelope)
            try Task.checkCancellation()
            guard requestTokens[key] == token else { return }
            artifactsByCorptieTask[taskId] = envelope.artifacts
            taskNextOffsets[taskId] = envelope.nextOffset
            taskLoadStates[taskId] = .loaded(envelope.artifacts)
        } catch is CancellationError {
            return
        } catch {
            guard requestTokens[key] == token else { return }
            taskLoadStates[taskId] = .failed(message: Self.displayMessage(for: error), previousValue: previous)
        }
    }

    func cancelRefresh(taskId: String) {
        requestTokens.removeValue(forKey: "task:\(taskId)")
    }

    func hasMore(projectId: String, taskId: String?) -> Bool {
        if let taskId { return taskNextOffsets[taskId] != nil }
        return projectNextOffsets[projectId] != nil
    }

    func loadMore(projectId: String, taskId: String?) async {
        guard !Task.isCancelled else { return }
        let key = taskId.map { "task:\($0)" } ?? "project:\(projectId)"
        guard collectionRecency.contains(key) else { return }
        touchCollection(key)
        let token = requestTokens[key]
        let offset: Int?
        if let taskId { offset = taskNextOffsets[taskId] }
        else { offset = projectNextOffsets[projectId] }
        guard let offset else { return }
        do {
            let path = try taskId.map { "sessions/\(try logicalOwner($0))/artifacts" } ?? "projects/\(projectId)/artifacts"
            var components = URLComponents(
                url: Self.endpointURL(baseURL: baseURL, path: path),
                resolvingAgainstBaseURL: false
            )!
            components.queryItems = [
                URLQueryItem(name: "includeTotal", value: "false"), URLQueryItem(name: "limit", value: "100"),
                URLQueryItem(name: "offset", value: String(offset))
            ]
            let envelope: ArtifactListEnvelope = try await get(components.url!)
            try Self.validateArtifactEnvelope(envelope)
            try Task.checkCancellation()
            guard requestTokens[key] == token else { return }
            if let taskId {
                guard taskNextOffsets[taskId] == offset else { return }
                var known = Set((artifactsByCorptieTask[taskId] ?? []).map(\.artifactId))
                artifactsByCorptieTask[taskId, default: []].append(
                    contentsOf: envelope.artifacts.filter { known.insert($0.artifactId).inserted }
                )
                taskNextOffsets[taskId] = envelope.nextOffset
                taskLoadStates[taskId] = .loaded(artifactsByCorptieTask[taskId] ?? [])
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
            errorMessage = Self.displayMessage(for: error)
        }
    }

    func loadRemainingTaskReferences(projectId: String, taskId: String) async {
        while !Task.isCancelled, let offset = taskNextOffsets[taskId] {
            await loadMore(projectId: projectId, taskId: taskId)
            // Errors and superseded requests must not become a retry loop.
            guard let next = taskNextOffsets[taskId], next > offset else { return }
        }
    }

    func detail(artifact: ProjectArtifact, version: Int, offset: Int = 0, turnExecutionId: String) async -> ArtifactDetailEnvelope? {
        guard let pinnedVersion = artifact.versions.first(where: { $0.version == version }) else {
            errorMessage = "The selected immutable Artifact version is unavailable."
            return nil
        }
        let reference = artifact.references.first(where: {
            $0.revokedAt == nil && $0.pinnedVersion == version
        })
        var components = URLComponents(url: Self.endpointURL(baseURL: baseURL, path: "artifacts/\(artifact.artifactId)"), resolvingAgainstBaseURL: false)!
        components.queryItems = [
            URLQueryItem(name: "version", value: String(pinnedVersion.version)),
            URLQueryItem(name: "offset", value: String(offset)),
            URLQueryItem(name: "limit", value: String(ArtifactContentPagingPolicy.pageBytes)),
            URLQueryItem(name: "turnExecutionId", value: turnExecutionId)
        ]
        if let reference {
            components.queryItems?.append(URLQueryItem(name: "referenceId", value: reference.referenceId))
        }
        do {
            let (data, response) = try await urlSession.data(from: components.url!)
            try Self.validate(response: response, data: data)
            return try await decode(ArtifactDetailEnvelope.self, data: data)
        } catch { errorMessage = error.localizedDescription; return nil }
    }

    func create(projectId: String, title: String, summary: String, content: String, visibility: ArtifactVisibility, boundTaskId: String?) async -> ProjectArtifact? {
        var body: [String: Any] = [
            "title": title, "summary": summary, "content": content, "visibility": visibility.rawValue
        ]
        if let boundTaskId {
            guard let owner = try? logicalOwner(boundTaskId) else {
                errorMessage = "会话归属数据需要更新，原内容已保留。"; return nil
            }
            body["logicalSessionId"] = owner
        }
        return await mutate("projects/\(projectId)/artifacts", method: "POST", body: body)
    }

    func importFile(projectId: String, fileURL: URL, visibility: ArtifactVisibility, boundTaskId: String?) async -> ArtifactImportEnvelope? {
        var body: [String: Any] = ["importPath": fileURL.path, "title": fileURL.lastPathComponent, "visibility": visibility.rawValue]
        if let boundTaskId {
            guard let owner = try? logicalOwner(boundTaskId) else {
                errorMessage = "会话归属数据需要更新，原内容已保留。"; return nil
            }
            body["logicalSessionId"] = owner
        }
        let result: ArtifactImportEnvelope? = await mutate(
            "projects/\(projectId)/artifacts", method: "POST", body: body)
        return result
    }

    func publish(artifact: ProjectArtifact, taskId: String?, content: String, summary: String) async -> Bool {
        guard let taskId,
              artifact.availableActions?.contains("publish_and_repin") == true else {
            guard taskId == nil || artifact.availableActions?.contains("publish") == true else {
                errorMessage = L10n("This Artifact is read-only in this task.")
                return false
            }
            let result: ArtifactPublicationEnvelope? = await mutate(
                "artifacts/\(artifact.artifactId)/versions", method: "POST",
                body: ["content": content, "summary": summary, "approvalStatus": "approved"])
            return result != nil
        }
        guard let logicalSessionId = try? logicalOwner(taskId) else {
            errorMessage = "会话归属数据需要更新，内容已保留。"
            return false
        }
        guard let reference = artifact.references.first(where: {
                  $0.sessionId == logicalSessionId && $0.revokedAt == nil && $0.versionPolicy == "fixed"
              }) else {
            errorMessage = L10n("This Artifact is read-only in this task.")
            return false
        }
        let requestIdentity = [artifact.artifactId, String(artifact.resourceVersion),
                               reference.referenceId, String(reference.pinnedVersion),
                               summary, content].joined(separator: "\u{0}")
        let idempotencyKey = publishIdempotencyKeys[requestIdentity] ?? UUID().uuidString
        publishIdempotencyKeys[requestIdentity] = idempotencyKey
        let result: ArtifactPublicationEnvelope? = await mutate(
            "sessions/\(logicalSessionId)/artifacts/\(artifact.artifactId)/publish", method: "POST",
            body: [
                "content": content, "summary": summary, "approvalStatus": "approved",
                "referenceId": reference.referenceId,
                "expectedResourceVersion": artifact.resourceVersion,
                "expectedPinnedVersion": reference.pinnedVersion,
                "idempotencyKey": idempotencyKey
            ])
        if result != nil {
            publishIdempotencyKeys.removeValue(forKey: requestIdentity)
            await refresh(taskId: taskId)
        }
        return result != nil
    }

    func reference(artifactId: String, taskId: String, relation: String, required: Bool, versionPolicy: String) async -> Bool {
        guard let logicalSessionId = try? logicalOwner(taskId) else {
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
            request.httpBody = try JSONSerialization.data(withJSONObject: [
                "destinationPath": destinationURL.path, "version": version,
                "referenceId": pin, "confirmed": true,
                "confirmedRepositoryWrite": confirmRepositoryWrite, "confirmedOverwrite": confirmOverwrite
            ])
            let (data, response) = try await urlSession.data(for: request)
            if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
                let payload = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
                if payload?["code"] as? String == "ARTIFACT_REPOSITORY_WRITE_CONFIRMATION_REQUIRED" {
                    return .repositoryConfirmationRequired
                }
                throw EntityLaunchError(message: payload?["error"] as? String ?? "Artifact export failed", code: payload?["code"] as? String)
            }
            _ = try await decode(ArtifactExportReceipt.self, data: data)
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
        var components = URLComponents(
            url: Self.endpointURL(baseURL: baseURL, path: "artifacts/\(artifact.artifactId)/local-file"),
            resolvingAgainstBaseURL: false
        )!
        components.queryItems = [
            URLQueryItem(name: "version", value: String(version)),
            URLQueryItem(name: "referenceId", value: pin)
        ]
        let (data, response) = try await urlSession.data(from: components.url!)
        try Self.validate(response: response, data: data)
        return try await decode(ArtifactLocalFileReceipt.self, data: data)
    }

    /// Resource management acts as the local user; the host resolves and
    /// authorizes the selected immutable version, never a client-provided path.
    func localFile(artifactID: String, version: Int) async throws -> ArtifactLocalFileReceipt {
        var detailURL = URLComponents(url: Self.endpointURL(baseURL: baseURL,
            path: "resources/\(artifactID)"), resolvingAgainstBaseURL: false)!
        detailURL.queryItems = [.init(name: "version", value: String(version))]
        let detail: ClientResourceDetail = try await get(detailURL.url!)
        guard detail.resource.id == artifactID, detail.resource.capabilities.contains("read"),
              let reference = detail.references.first(where: { $0.version == version }) else {
            throw EntityLaunchError(message: "此版本没有有效的文件访问引用，无法打开所在文件夹。", code: "ARTIFACT_NOT_FOUND_OR_FORBIDDEN")
        }
        var components = URLComponents(url: Self.endpointURL(baseURL: baseURL,
            path: "artifacts/\(artifactID)/local-file"), resolvingAgainstBaseURL: false)!
        components.queryItems = [.init(name: "version", value: String(version)),
                                 .init(name: "referenceId", value: reference.id)]
        let receipt: ArtifactLocalFileReceipt = try await get(components.url!)
        guard receipt.artifactId == artifactID, receipt.version == version else {
            throw EntityLaunchError(message: "文档位置与所选版本不匹配。", code: "ARTIFACT_VERSION_HASH_MISMATCH")
        }
        return receipt
    }

    private func pinnedReference(artifact: ProjectArtifact, version: Int) throws -> String {
        guard let reference = artifact.references.first(where: { $0.revokedAt == nil && $0.pinnedVersion == version }),
              artifact.versions.contains(where: { $0.version == version }) else {
            throw EntityLaunchError(message: "Artifact content requires an active Reference pinned to this exact version and hash.", code: "ARTIFACT_NOT_FOUND_OR_FORBIDDEN")
        }
        return reference.referenceId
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
            let payload = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
            throw EntityLaunchError(message: payload?["error"] as? String ?? "Artifact request failed", code: payload?["code"] as? String)
        }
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
