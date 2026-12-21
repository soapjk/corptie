import CryptoKit
import Foundation

/// Use a stable server/account scope and a key from the platform credential
/// store. A checkpoint is authenticated as a whole, including its cursor.
public struct SessionSyncCache: Sendable {
    private let directory: URL
    private let key: SymmetricKey
    private let prefix: String

    public init(scope: String, key: SymmetricKey, directory: URL? = nil) throws {
        guard !scope.isEmpty, key.bitCount == 256 else { throw ClientConnectionError.invalidCredential }
        self.key = key
        self.prefix = SHA256.hash(data: Data(scope.utf8)).map { String(format: "%02x", $0) }.joined()
        self.directory = directory ?? ClientStoragePaths.directory?.appendingPathComponent("SessionSync-v1", isDirectory: true)
            ?? FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("Corptie/SessionSync-v1", isDirectory: true)
    }

    private func file(_ id: String) -> URL {
        let hash = SHA256.hash(data: Data(id.utf8)).map { String(format: "%02x", $0) }.joined()
        return directory.appendingPathComponent(prefix + "-" + hash + ".sync")
    }

    func remove(_ id: String) throws {
        do { try FileManager.default.removeItem(at: file(id)) }
        catch let error as CocoaError where error.code == .fileNoSuchFile { }
    }

    func load(_ id: String) throws -> SessionSyncProjection? {
        let url = file(id)
        do {
            let size = try url.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
            guard size <= 2 * 1024 * 1024 + 64 else { return nil }
            let box = try AES.GCM.SealedBox(combined: Data(contentsOf: url))
            let data = try AES.GCM.open(box, using: key, authenticating: Data(url.lastPathComponent.utf8))
            let checkpoint = try JSONDecoder().decode(SessionSyncCheckpoint.self, from: data)
            guard checkpoint.sessionID == id, checkpoint.queueFormat == 1 else { return nil }
            return try SessionSyncProjection(checkpoint: checkpoint)
        } catch let error as CocoaError where error.code == .fileReadNoSuchFile || error.code == .fileNoSuchFile { return nil }
    }

    func removeScope() throws {
        do {
            let files = try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)
            for url in files where url.lastPathComponent.hasPrefix(prefix + "-") && url.pathExtension == "sync" {
                try FileManager.default.removeItem(at: url)
            }
        } catch let error as CocoaError where error.code == .fileReadNoSuchFile || error.code == .fileNoSuchFile { }
    }

    func save(_ checkpoint: SessionSyncCheckpoint) throws {
        let url = file(checkpoint.sessionID)
        let clear = try JSONEncoder().encode(checkpoint)
        guard clear.count <= 2 * 1024 * 1024 else { try remove(checkpoint.sessionID); return }
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true,
                                                attributes: [.posixPermissions: 0o700])
        let sealed = try AES.GCM.seal(clear, using: key, authenticating: Data(url.lastPathComponent.utf8))
        guard let bytes = sealed.combined else { throw ClientConnectionError.invalidResponse }
        try bytes.write(to: url, options: [.atomic, .completeFileProtectionUnlessOpen])
        // Count whole files; eviction drops both objects and the recovery cursor.
        let files = try FileManager.default.contentsOfDirectory(at: directory,
            includingPropertiesForKeys: [.contentModificationDateKey, .fileSizeKey])
            .filter { $0.pathExtension == "sync" }
            .compactMap { url -> (URL, Date, Int)? in
                guard let values = try? url.resourceValues(forKeys: [.contentModificationDateKey, .fileSizeKey]) else { return nil }
                return (url, values.contentModificationDate ?? .distantPast, values.fileSize ?? 0)
            }.sorted { $0.1 > $1.1 }
        var total = 0
        for (i, entry) in files.enumerated() {
            total += entry.2
            if i >= 48 || total > 16 * 1024 * 1024 { try? FileManager.default.removeItem(at: entry.0) }
        }
    }
}

struct SessionSyncCheckpoint: Codable, Sendable {
    let sessionID: String
    let revision: String
    let messages: [ClientMessage]
    let turns: [String: SessionSyncTurn]
    let activeTurnID: String?
    let latestFinishedTurnID: String?
    let before: String?
    let deleted: Set<String>
    var messageQueue: ClientMessageQueueSummary? = nil
    var queueFormat: Int? = nil
}
