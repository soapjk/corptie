import Foundation
import CryptoKit

public struct ClientResourceSummary: Decodable, Sendable, Identifiable, Equatable {
    public struct Owner: Decodable, Sendable, Equatable { public let type: String; public let id: String? }
    public private(set) var id: String
    public let type: String
    public let title: String
    public let summary: String
    public let owner: Owner
    public let retainedAfterDeletion: Bool?
    public private(set) var projectId: String?
    public private(set) var projectName: String

    /// Only a catalog copy uses presentation IDs. Details and commands use the
    /// original identifiers on the authenticated connection.
    public func catalogCopy(id: String, projectId: String?, projectName: String) -> Self {
        var copy = self
        copy.id = id
        copy.projectId = projectId
        copy.projectName = projectName
        return copy
    }
    public let sourceSessionId: String?
    public let sourceTitle: String
    public let updatedAt: String
    public let createdAt: String
    public let revision: Int
    public let status: String
    public let currentVersion: Int
    public let approvedVersion: Int?
    public let previewHash: String?
    public let previewState: String?
    /// The matched pin for kept/delivered results, otherwise the current version.
    public let previewMime: String?
    public let previewByteLength: Int?
    public let previewKept: Bool?
    public let capabilities: [String]
    public var matchedVersion: Int? = nil
    public var matchedHash: String? = nil
}

public struct ClientResourcePage: Decodable, Sendable {
    public let schemaVersion: Int
    public let items: [ClientResourceSummary]
    public let hasMore: Bool
    public let nextCursor: String?
    public let invalidItemCount: Int
    public let counts: [String: Int]?
    public let capabilities: [String]
    private struct Item: Decodable {
        let value: ClientResourceSummary?
        init(from decoder: Decoder) throws {
            let candidate = try? ClientResourceSummary(from: decoder)
            guard let candidate, candidate.type == "artifact", candidate.revision > 0,
                  ["session", "project", "task"].contains(candidate.owner.type) else { value = nil; return }
            // Deleting the source Session clears its ID even when the user keeps the artifact.
            let retained = candidate.owner.type == "session" && candidate.retainedAfterDeletion == true
                && candidate.owner.id == nil
            value = retained || candidate.owner.id?.isEmpty == false ? candidate : nil
        }
    }
    private enum CodingKeys: CodingKey { case schemaVersion, items, hasMore, nextCursor, capabilities, counts }
    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        schemaVersion = try values.decode(Int.self, forKey: .schemaVersion)
        let rows = try values.decode([Item].self, forKey: .items)
        items = rows.compactMap(\.value); invalidItemCount = rows.count - items.count
        hasMore = try values.decode(Bool.self, forKey: .hasMore)
        nextCursor = try values.decodeIfPresent(String.self, forKey: .nextCursor)
        capabilities = try values.decodeIfPresent([String].self, forKey: .capabilities) ?? []
        counts = try values.decodeIfPresent([String: Int].self, forKey: .counts)?.filter { $0.value >= 0 }
        guard schemaVersion == 1, rows.count <= 100, hasMore == (nextCursor != nil),
              nextCursor?.isEmpty != true else { throw ClientConnectionError.invalidResponse }
    }
}

public struct ClientResourceDetail: Decodable, Sendable {
    public struct Target: Decodable, Sendable, Identifiable {
        public let id: String; public let title: String; public let workerSessionId: String?
        public var logicalSessionId: String? = nil
    }
    public struct Version: Decodable, Sendable, Identifiable {
        public var id: Int { version }
        public let version: Int
        public var contentHash: String?
        public let byteLength: Int
        public let mimeType: String
        public let approvalStatus: String
        public let createdAt: String
        public var isKept: Bool? = nil
        public var isHTML: Bool {
            mimeType.prefix { $0 != ";" }.trimmingCharacters(in: .whitespaces).lowercased() == "text/html"
        }
    }
    public struct Reference: Decodable, Sendable, Identifiable {
        public let id: String; public let sessionId: String?
        public var logicalSessionId: String? = nil
        public var revokedAt: String? = nil
        public let version: Int; public let hash: String?; public let policy: String
    }
    public let schemaVersion: Int
    public let resource: ClientResourceSummary
    public let versions: [Version]
    public let references: [Reference]
    public let targets: [Target]
    public let versionsTruncated: Bool
    public let referencesTruncated: Bool

    public func selection(for focus: ClientResourceFocus) throws -> Version {
        let version = focus.version ?? resource.currentVersion
        guard schemaVersion == 1, resource.id == focus.id, resource.status != "revoked",
              resource.capabilities.contains("read"),
              focus.projectId?.isEmpty != false || focus.projectId == resource.projectId,
              version > 0, var selected = versions.first(where: { $0.version == version }),
              focus.hash == nil || selected.contentHash == nil || focus.hash == selected.contentHash
        else { throw ClientConnectionError.invalidResponse }
        selected.contentHash = focus.hash ?? selected.contentHash
        if let id = focus.referenceId {
            guard !id.isEmpty, let reference = references.first(where: { $0.id == id && $0.version == version && $0.revokedAt == nil }),
                  reference.hash == nil || selected.contentHash == nil || reference.hash == selected.contentHash
            else { throw ClientConnectionError.invalidResponse }
            selected.contentHash = selected.contentHash ?? reference.hash
        }
        return selected
    }

    public func fileFocus(for selected: Version, original: ClientResourceFocus) -> ClientResourceFocus {
        // Only the originating selection can pin a reference. The bounded list of
        // related sessions neither grants nor limits catalog access.
        let sameVersion = (original.version ?? resource.currentVersion) == selected.version
        if sameVersion, let referenceId = original.referenceId {
            return .init(id: original.id, version: selected.version, hash: original.hash ?? selected.contentHash,
                         projectId: original.projectId ?? resource.projectId, referenceId: referenceId)
        }
        return .init(id: resource.id, version: selected.version, hash: selected.contentHash,
                     projectId: resource.projectId)
    }
}

/// The verified file is only retained for the lifetime of the export or preview.
public final class ClientResourceExport: Sendable {
    public let fileName: String
    public let mimeType: String
    public let url: URL
    public static func temporaryFile(_ data: Data, named name: String, mimeType: String) async throws -> ClientResourceExport {
        guard !name.isEmpty, ![".", ".."].contains(name), !name.contains(where: { "/\\:\0".contains($0) })
        else { throw ClientConnectionError.invalidResponse }
        try Task.checkCancellation()
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false,
                                                attributes: [.posixPermissions: 0o700])
        let file = ClientResourceExport(url: directory.appendingPathComponent(name, isDirectory: false), mimeType: mimeType)
        #if os(iOS)
        try data.write(to: file.url, options: [.withoutOverwriting, .completeFileProtection])
        #else
        try data.write(to: file.url, options: .withoutOverwriting)
        #endif
        try Task.checkCancellation()
        return file
    }
    fileprivate init(url: URL, mimeType: String) {
        self.url = url
        self.fileName = url.lastPathComponent
        self.mimeType = mimeType
    }
    deinit { try? FileManager.default.removeItem(at: url.deletingLastPathComponent()) }
}

private struct ResourceDownloadChunk: Decodable {
    let schemaVersion: Int, version: Int, offset: Int, totalBytes: Int, nextOffset: Int?
    let artifactId: String, referenceId: String?, contentHash: String, mimeType: String, fileName: String
    let dataBase64: Data
}

public struct ClientResourceRead: Decodable, Sendable {
    public struct Range: Decodable, Sendable { public let offset: Int; public let nextOffset: Int? }
    public let artifactId: String; public let version: Int; public let contentHash: String?
    public let mimeType: String; public let content: String?; public let encoding: String?
    public let range: Range; public let complete: Bool; public let referenceId: String?
}

public struct ClientResourceFocus: Hashable, Sendable {
    public let id: String
    public let version: Int?
    public let hash: String?
    public let projectId: String?
    public let referenceId: String?
    /// Links carry immutable resource selectors. The authenticated message supplies the device separately.
    public init?(artifactLink url: URL) {
        guard let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
              parts.scheme?.lowercased() == "artifact", parts.host == nil, parts.fragment == nil,
              let identifier = parts.percentEncodedPath.removingPercentEncoding,
              !identifier.split(separator: ":", omittingEmptySubsequences: false).contains(where: \.isEmpty),
              identifier.range(of: #"^[a-zA-Z0-9:_-]+\z"#, options: .regularExpression) != nil else { return nil }
        let id = "artifact:" + identifier
        guard parts.query != nil else { self.init(id: id); return }
        var fields: [String: String] = [:]
        for field in parts.queryItems ?? [] {
            guard ["version", "hash", "referenceId"].contains(field.name), fields[field.name] == nil,
                  let value = field.value, !value.isEmpty else { return nil }
            fields[field.name] = value
        }
        guard let raw = fields["version"], raw.utf8.allSatisfy({ (48...57).contains($0) }),
              let version = Int(raw), version > 0 else { return nil }
        if let hash = fields["hash"],
           hash.utf8.count != 64 || !hash.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }) { return nil }
        if let ref = fields["referenceId"],
           ref.utf8.count > 512 || ref.range(of: #"^[A-Za-z0-9:_-]+\z"#, options: .regularExpression) == nil { return nil }
        self.init(id: id, version: version, hash: fields["hash"], referenceId: fields["referenceId"])
    }

    public init(id: String, version: Int? = nil, hash: String? = nil, projectId: String? = nil, referenceId: String? = nil) {
        self.id = id; self.version = version; self.hash = hash; self.projectId = projectId
        self.referenceId = referenceId
    }
}

public struct ClientResourceAPI: Sendable {
    public struct Project: Decodable, Sendable, Identifiable, ClientProjectNaming {
        public let id: String
        public let name: String
        public var maintenanceBranch: String? = nil
        public var maintenanceBranchIsMain: Bool? = nil
    }
    public enum Route: Sendable { case desktop, pairedDevice }
    private let transport: BackendTransport
    private let prefix: [String]
    public init(transport: BackendTransport, route: Route) {
        self.transport = transport; prefix = route == .desktop ? ["resources"] : ["client", "v1", "resources"]
    }
    public func list(query: String = "", projectId: String? = nil, status: String = "all", sort: String = "updated", cursor: String? = nil) async throws -> ClientResourcePage {
        var parameters = [URLQueryItem(name: "query", value: query), .init(name: "status", value: status), .init(name: "sort", value: sort), .init(name: "limit", value: "50")]
        if let projectId { parameters.append(.init(name: "projectId", value: projectId)) }
        if let cursor { parameters.append(.init(name: "cursor", value: cursor)) }
        let page: ClientResourcePage = try await get([], query: parameters)
        guard !page.hasMore || page.nextCursor != cursor else { throw ClientConnectionError.invalidResponse }
        return page
    }
    public func detail(_ id: String, version: Int? = nil, referenceId: String? = nil) async throws -> ClientResourceDetail {
        var query: [URLQueryItem] = version.map { [.init(name: "version", value: String($0))] } ?? []
        if let referenceId { query.append(.init(name: "referenceId", value: referenceId)) }
        let detail: ClientResourceDetail = try await get([id], query: query)
        if let referenceId { _ = try detail.selection(for: .init(id: id, version: version, referenceId: referenceId)) }
        return detail
    }
    public func projects(cursor: String? = nil) async throws -> ClientInventoryPage<Project> {
        let page: ClientInventoryPage<Project> = try await get(["projects"], query: cursor.map { [.init(name: "cursor", value: $0)] } ?? [])
        guard page.schemaVersion == 1, page.items.count <= 100, page.hasMore == (page.nextCursor != nil) else { throw ClientConnectionError.invalidResponse }
        return page
    }
    public func create(projectId: String, title: String, summary: String, content: String, requestId: String,
                       importedBytes: Data? = nil, mimeType: String = "text/markdown") async throws -> ClientResourceDetail {
        var input: [String: ClientInspectorValue] = ["projectId": .string(projectId), "title": .string(title), "summary": .string(summary), "requestId": .string(requestId), "mimeType": .string(mimeType)]
        if let importedBytes { input["dataBase64"] = .string(importedBytes.base64EncodedString()) }
        else { input["content"] = .string(content) }
        let data = try await post([], input: input)
        return try JSONDecoder().decode(ClientResourceDetail.self, from: data)
    }
    public func export(_ resource: ClientResourceSummary, selected: ClientResourceDetail.Version,
                       referenceId: String? = nil) async throws -> ClientResourceExport {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false,
                                                attributes: [.posixPermissions: 0o700])
        var result: ClientResourceExport?
        var output: FileHandle?
        defer {
            try? output?.close()
            if result == nil { try? FileManager.default.removeItem(at: directory) }
        }
        var digest = SHA256()
        var offset = 0
        var expected = selected.contentHash
        var destination: URL?
        repeat {
            try Task.checkCancellation()
            var input: [String: ClientInspectorValue] = [
                "action": .string("export_chunk"), "expectedRevision": .number(Double(resource.revision)),
                "version": .number(Double(selected.version)), "confirmed": .bool(true), "offset": .number(Double(offset))
            ]
            if let expected { input["hash"] = .string(expected) }
            if let referenceId { input["referenceId"] = .string(referenceId) }
            let data = try await post([resource.id, "commands"], input: input)
            try Task.checkCancellation()
            guard data.count <= 1_100_000 else { throw ClientConnectionError.invalidResponse }
            let page = try JSONDecoder().decode(ResourceDownloadChunk.self, from: data)
            let count = page.dataBase64.count
            guard page.schemaVersion == 2, page.artifactId == resource.id, page.version == selected.version,
                  page.referenceId == referenceId, page.mimeType == selected.mimeType, page.offset == offset,
                  expected == nil || page.contentHash == expected, page.contentHash.utf8.count == 64,
                  page.totalBytes == selected.byteLength, count <= 768 * 1024, count <= selected.byteLength - offset,
                  count > 0 || selected.byteLength == 0,
                  page.nextOffset == (offset + count == selected.byteLength ? nil : offset + count),
                  !page.fileName.isEmpty, ![".", ".."].contains(page.fileName),
                  !page.fileName.contains(where: { "/\\:\0".contains($0) })
            else { throw ClientConnectionError.invalidResponse }
            expected = page.contentHash
            if destination == nil {
                let url = directory.appendingPathComponent(page.fileName)
                try Data().write(to: url, options: .withoutOverwriting)
                output = try FileHandle(forWritingTo: url)
                destination = url
            }
            guard let output, destination?.lastPathComponent == page.fileName else { throw ClientConnectionError.invalidResponse }
            try output.write(contentsOf: page.dataBase64)
            digest.update(data: page.dataBase64)
            offset += count
        } while offset < selected.byteLength
        guard let destination, digest.finalize().map({ String(format: "%02x", $0) }).joined() == expected
        else { throw URLError(.cannotDecodeContentData) }
        try output?.close()
        output = nil
        try Task.checkCancellation()
        let verified = ClientResourceExport(url: destination, mimeType: selected.mimeType)
        result = verified
        return verified
    }
    public func read(_ id: String, version: Int, hash: String? = nil, referenceId: String? = nil, offset: Int, readId: String) async throws -> ClientResourceRead {
        try await readPage(id, version: version, hash: hash, referenceId: referenceId, offset: offset, readId: readId, verifyingBytes: false)
    }
    private func readPage(_ id: String, version: Int, hash: String?, referenceId: String?, offset: Int, readId: String,
                          verifyingBytes: Bool) async throws -> ClientResourceRead {
        var query = [URLQueryItem(name: "version", value: String(version)), .init(name: "offset", value: String(offset)), .init(name: "readId", value: readId)]
        if let hash { query.append(.init(name: "hash", value: hash)) }
        if let referenceId { query.append(.init(name: "referenceId", value: referenceId)) }
        let result: ClientResourceRead = try await get([id, "read"], query: query)
        guard result.artifactId == id, result.version == version, result.range.offset == offset,
              referenceId == nil || referenceId == result.referenceId,
              result.complete == (result.range.nextOffset == nil), result.range.nextOffset.map({ $0 > offset }) ?? true,
              hash == nil || result.contentHash == hash || (verifyingBytes && result.contentHash == nil)
        else { throw ClientConnectionError.invalidResponse }
        return result
    }
    public static let previewByteLimit = 2 * 1024 * 1024

    public func readImage(_ id: String, version: ClientResourceDetail.Version, referenceId: String? = nil, readId: String) async throws -> Data {
        try await readPreview(id, version: version, referenceId: referenceId, readId: readId, encoding: "base64").data
    }

    public func readHTML(_ id: String, version: ClientResourceDetail.Version, referenceId: String? = nil, readId: String) async throws
        -> (text: String, hash: String?, referenceId: String?) {
        guard version.isHTML else { throw ClientConnectionError.invalidResponse }
        let result = try await readPreview(id, version: version, referenceId: referenceId, readId: readId, encoding: "utf-8")
        return (String(decoding: result.data, as: UTF8.self), result.hash, result.referenceId)
    }

    /// One read identity across all 64 KiB pages. Never render a partial preview.
    private func readPreview(_ id: String, version: ClientResourceDetail.Version, referenceId: String?, readId: String, encoding: String) async throws
        -> (data: Data, hash: String?, referenceId: String?) {
        guard (1...Self.previewByteLimit).contains(version.byteLength) else { throw ClientConnectionError.invalidResponse }
        var expectedHash = version.contentHash
        var expectedReference = referenceId
        var data = Data()
        data.reserveCapacity(version.byteLength)
        for _ in 0..<32 {
            try Task.checkCancellation()
            let page = try await readPage(id, version: version.version, hash: expectedHash, referenceId: expectedReference,
                                          offset: data.count, readId: readId, verifyingBytes: true)
            try Task.checkCancellation()
            expectedHash = expectedHash ?? page.contentHash
            expectedReference = expectedReference ?? page.referenceId
            guard expectedReference?.isEmpty != true, page.mimeType == version.mimeType, page.encoding == encoding, let content = page.content,
                  let bytes = encoding == "utf-8" ? Data(content.utf8) : Data(base64Encoded: content),
                  !bytes.isEmpty, bytes.count <= version.byteLength - data.count
            else { throw ClientConnectionError.invalidResponse }
            data.append(bytes)
            guard page.range.nextOffset == (data.count == version.byteLength ? nil : data.count)
            else { throw ClientConnectionError.invalidResponse }
            if page.complete {
                try ClientAttachmentIntegrity.verify(data, hash: expectedHash)
                return (data, expectedHash, expectedReference)
            }
        }
        throw ClientConnectionError.invalidResponse
    }
    public func command(_ resource: ClientResourceSummary, action: String, fields: [String: ClientInspectorValue] = [:]) async throws {
        var input = fields; input["action"] = .string(action); input["expectedRevision"] = .number(Double(resource.revision))
        _ = try await post([resource.id, "commands"], input: input)
    }
    private func post(_ suffix: [String], input: [String: ClientInspectorValue]) async throws -> Data {
        var request = try transport.endpoint.request(path: prefix + suffix)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(input)
        let (data, _) = try await transport.data(for: request)
        return data
    }
    private func get<T: Decodable & Sendable>(_ suffix: [String], query: [URLQueryItem] = []) async throws -> T {
        let request = try transport.endpoint.request(path: prefix + suffix, query: query)
        let (data, _) = try await transport.data(for: request)
        guard data.count <= 524288 else { throw ClientConnectionError.invalidResponse }
        return try JSONDecoder().decode(T.self, from: data)
    }
}
