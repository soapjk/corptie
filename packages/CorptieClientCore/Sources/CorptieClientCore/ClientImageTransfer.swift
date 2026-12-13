import Foundation
import CryptoKit

public enum ClientAttachmentIntegrity {
    public static func verify(_ data: Data, hash: String?) throws {
        guard let hash else { return }
        let digest = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
        guard digest == hash else { throw URLError(.cannotDecodeContentData) }
    }
}

extension ClientMessageImageResource {
    /// Mirrors messageResourceLinks. A bare historical link is resolved by the
    /// server at the message timestamp. A malformed pin must never become bare.
    func artifactHash() throws -> String? {
        guard case .messageReference(let destination) = source,
              destination.hasPrefix("artifact:") else { return nil }
        guard let url = URLComponents(string: destination), url.host == nil, url.fragment == nil,
              !url.path.isEmpty, url.percentEncodedPath.utf8.allSatisfy({
                  (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) || [45, 58, 95].contains($0)
              }) else { throw URLError(.badURL) }
        guard let items = url.queryItems, !items.isEmpty else { return nil }
        let reference = items.first { $0.name == "referenceId" }?.value
        if let reference {
            guard reference.range(of: #"^artifact_reference:[A-Za-z0-9:_-]{1,240}$"#, options: .regularExpression) != nil
            else { throw URLError(.badURL) }
        }
        guard items.count == (reference == nil ? 2 : 3),
              let raw = items.first(where: { $0.name == "version" })?.value,
              let version = Int(raw), version > 0, version <= 9_007_199_254_740_991, String(version) == raw,
              let hash = items.first(where: { $0.name == "hash" })?.value,
              hash.utf8.count == 64, hash.allSatisfy({ "0123456789abcdef".contains($0) })
        else { throw URLError(.badURL) }
        return hash
    }
}

/// In-memory partial bytes scoped to one immutable Artifact and one download owner.
/// Calls are serialized by the download; the lock also protects transport callbacks.
public final class ClientImageTransfer: @unchecked Sendable {
    private let lock = NSLock()
    private var bytes = Data()
    private var expectedTotal: Int64?
    private let hash: String
    let owner: ClientMessageImageResource
    public init?(resource: ClientMessageImageResource) {
        guard resource.variant == .original, let hash = try? resource.artifactHash() else { return nil }
        owner = resource
        self.hash = hash
    }
    func discard() {
        lock.lock(); defer { lock.unlock() }
        bytes = Data()
        expectedTotal = nil
    }
    func prepare(_ input: URLRequest) -> URLRequest {
        lock.lock(); defer { lock.unlock() }
        if expectedTotal == Int64(bytes.count) { bytes = Data(); expectedTotal = nil }
        var request = input
        if !bytes.isEmpty {
            request.setValue("bytes=\(bytes.count)-", forHTTPHeaderField: "Range")
            request.setValue("\"\(hash)\"", forHTTPHeaderField: "If-Range")
        }
        return request
    }
    func begin(_ response: HTTPURLResponse) throws -> Int64 {
        lock.lock(); defer { lock.unlock() }
        if response.statusCode == 200 {
            bytes = Data()
            expectedTotal = response.expectedContentLength > 0 ? response.expectedContentLength : nil
            return 0
        }
        guard response.statusCode == 206,
              response.value(forHTTPHeaderField: "ETag") == "\"\(hash)\"",
              let range = response.value(forHTTPHeaderField: "Content-Range"),
              range.hasPrefix("bytes \(bytes.count)-"),
              let total = range.split(separator: "/").last.flatMap({ Int($0) }),
              total > bytes.count, total <= 20 * 1024 * 1024,
              !bytes.isEmpty, expectedTotal == nil || expectedTotal == Int64(total),
              range == "bytes \(bytes.count)-\(total - 1)/\(total)",
              response.expectedContentLength == total - bytes.count else { throw URLError(.badServerResponse) }
        expectedTotal = Int64(total)
        return Int64(bytes.count)
    }
    func append(_ chunk: Data) throws {
        lock.lock(); defer { lock.unlock() }
        guard chunk.count <= 20 * 1024 * 1024 - bytes.count else { throw URLError(.dataLengthExceedsMaximum) }
        bytes.append(chunk)
    }
    func complete() -> Data { lock.lock(); defer { lock.unlock() }; return bytes }
}
