import Foundation
import CryptoKit
import Security
import CorptieClientCore

public struct ReliableOutgoingMessage: Codable, Sendable, Identifiable {
    public enum State: String, Codable, Sendable { case waiting, blocked, rejected, accepted, cancelled }
    public let id: String
    public let serverID: String
    public let deviceID: String
    public let sessionID: String
    public let displaySessionID: String
    // Older runtime IDs are opaque. A retired Task key alone is never a delivery
    // address, even if the display row is still present in the current inventory.
    static func isSessionTarget(_ id: String) -> Bool { !id.isEmpty && !id.hasPrefix("task:") }
    public var hasSessionTarget: Bool { Self.isSessionTarget(sessionID) }
    /// Only a pause observed at submission can be resumed by this message's receipt.
    public let resumeQueueGeneration: Int?
    public let createdAt: String
    public let enqueuedAt: Date
    public let text: String
    public let images: [ClientDraftImage]
    private let fileAttachments: [ClientDraftFile]?
    public var files: [ClientDraftFile] { fileAttachments ?? [] }
    private let voice: VoicePayload?
    public var voices: [ClientVoiceClip] { voice?.clips ?? [] }

    private struct VoicePayload: Codable, Sendable {
        let clips: [ClientVoiceClip]
        init(_ clips: [ClientVoiceClip]) { self.clips = clips }
        init(from decoder: Decoder) throws {
            let value = try decoder.singleValueContainer()
            // Preserve a pending recording sealed before multi-clip drafts.
            if let single = try? value.decode(ClientVoiceClip.self) { clips = [single] }
            else { clips = try value.decode([ClientVoiceClip].self) }
        }
        func encode(to encoder: Encoder) throws {
            var value = encoder.singleValueContainer()
            try value.encode(clips)
        }
    }
    public let mentions: [ClientDraftMention]
    public var state: State = .waiting
    public var submissionStartedAt: Date?
    public var nextAttemptAt: Date = .distantPast
    public var errorCode: String?
    public var failureDetail: String?
    public var deliveryFailureReason: String {
        if let detail = failureDetail?.trimmingCharacters(in: .whitespacesAndNewlines), !detail.isEmpty { return detail }
        let code = errorCode?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let reason = switch code {
        case "QUEUE_PAUSE_UNCONFIRMED": "未确认队列暂停，消息已留在本机。"
        case "COMMAND_OUTCOME_UNCERTAIN": "发送后未能确认回执，消息已留在本机。"
        case "SESSION_BINDING_CHANGED": "发送前会话绑定已变化。"
        case "": "本机发件箱保留了未完成的发送记录，原始异常未保存。"
        default: "消息发送受阻。"
        }
        return reason + (code.isEmpty ? "" : " " + code) + "\nID " + id
    }
    /// Nil on pre-fix records: their remote ownership may be ambiguous.
    public let messageIdentityVersion: Int?
    /// Absent on records persisted before the Session Sync cutover.
    public var sessionSyncVersion: Int?
    public var retryRejectedAt: String?
    public var authoritativeMessageID: String?
    // Set by resumeFailedMessage only. The immutable payload and the status
    // sidecar never carry this permission across an app restart.
    fileprivate var manuallyResumed: Bool?

    public mutating func prepareBindingRetry(_ receipt: ClientCommandReceipt) -> Bool {
        guard manuallyResumed == true, sessionSyncVersion == 1, submissionStartedAt != nil,
              receipt.matchesSend(requestID: id, sessionID: sessionID), receipt.status == "rejected",
              receipt.errorCode == "SESSION_BINDING_CHANGED", !receipt.updatedAt.isEmpty else { return false }
        manuallyResumed = nil
        retryRejectedAt = receipt.updatedAt
        submissionStartedAt = nil
        return true
    }

    public init(serverID: String, deviceID: String, sessionID: String, displaySessionID: String,
                text: String, images: [ClientDraftImage] = [], voices: [ClientVoiceClip] = [], files: [ClientDraftFile] = [],
                mentions: [ClientDraftMention] = [],
                id: String = UUID().uuidString, createdAt: String = Date().ISO8601Format(),
                messageIdentityVersion: Int? = 2, resumeQueueGeneration: Int? = nil) {
        self.id = id; self.serverID = serverID; self.deviceID = deviceID
        self.sessionID = sessionID; self.displaySessionID = displaySessionID
        self.voice = voices.isEmpty ? nil : VoicePayload(voices)
        self.fileAttachments = files.isEmpty ? nil : files
        self.createdAt = createdAt; self.text = text; self.images = images; self.mentions = mentions
        enqueuedAt = Date()
        self.messageIdentityVersion = messageIdentityVersion
        self.resumeQueueGeneration = resumeQueueGeneration
    }
    public var messageID: String { ClientSessionAPI.messageID(deviceID: deviceID, requestID: id) }
}

/// Compact encrypted identity journal, independent of attachment ownership.
public struct ReliableMessageAcknowledgement: Codable, Sendable {
    public let requestID: String
    public let serverID: String
    public let deviceID: String
    public let sessionID: String
    public let localMessageID: String
    public let messageID: String
    public let acceptedAt: Date
    public init(_ message: ReliableOutgoingMessage, messageID: String) {
        requestID = message.id; serverID = message.serverID; deviceID = message.deviceID
        sessionID = message.displaySessionID; localMessageID = message.messageID
        self.messageID = messageID; acceptedAt = Date()
    }
}

public enum ReliableOutboxError: LocalizedError, SafeDeliveryError {
    case full, corrupt, keychain(OSStatus), invalidIdentity

    public var errorDescription: String? {
        switch self {
        case .full: "本机发件箱已达容量上限。"
        case .corrupt: "本机发件箱中的记录损坏，无法读取。"
        case .keychain(let status): "无法访问发件箱的钥匙串密钥（OSStatus \(status)）。"
        case .invalidIdentity: "发送记录的标识或附件引用无效。"
        }
    }
}

/// Bounded, encrypted, crash-safe local ownership. UI and network work never run
/// on this actor. Each atomic file is one message; unrelated retries cannot
/// rewrite the whole queue. Test callers can inject a directory and key.
public actor ReliableMessageOutbox {
    private struct Status: Codable {
        let state: ReliableOutgoingMessage.State
        let submissionStartedAt: Date?
        let nextAttemptAt: Date
        let errorCode: String?
        let failureDetail: String?
        let authoritativeMessageID: String?
        let retryRejectedAt: String?
        init(_ message: ReliableOutgoingMessage) {
            state = message.state
            submissionStartedAt = message.submissionStartedAt
            nextAttemptAt = message.nextAttemptAt; errorCode = message.errorCode
            failureDetail = message.failureDetail
            authoritativeMessageID = message.authoritativeMessageID
            retryRejectedAt = message.retryRejectedAt
        }
    }
    private let directory: URL
    private let injectedKey: SymmetricKey?
    private var key: SymmetricKey?
    private var records: [String: ReliableOutgoingMessage] = [:]
    private var sizes: [String: Int] = [:]
    private var statusSizes: [String: Int] = [:]
    // Only the currently connected device needs an ordered delivery list.
    private var deliveryScope: (serverID: String, deviceID: String)?
    private var deliveryRecords: [ReliableOutgoingMessage] = []
    private var loaded = false
    private var acknowledgements: [String: ReliableMessageAcknowledgement] = [:]
    private var acknowledgementsLoaded = false
    public static let maximumAcknowledgements = 1000
    public static let maximumMessages = 100
    public static let maximumBytes = 48 * 1024 * 1024

    public init(directory: URL? = nil, key: SymmetricKey? = nil) {
        self.directory = directory ?? FileManager.default.urls(for: .applicationSupportDirectory,
            in: .userDomainMask)[0].appendingPathComponent("Corptie/MessageOutbox", isDirectory: true)
        injectedKey = key
    }

    func record(id: String) throws -> ReliableOutgoingMessage? {
        try load()
        return records[id]
    }

    public func all() throws -> [ReliableOutgoingMessage] {
        try load()
        return records.values.sorted(by: Self.precedes)
    }

    private static func precedes(_ lhs: ReliableOutgoingMessage, _ rhs: ReliableOutgoingMessage) -> Bool {
        lhs.enqueuedAt == rhs.enqueuedAt ? lhs.id < rhs.id : lhs.enqueuedAt < rhs.enqueuedAt
    }

    public func pendingRecords(serverID: String, deviceID: String) throws -> [ReliableOutgoingMessage] {
        try load()
        if deliveryScope?.serverID != serverID || deliveryScope?.deviceID != deviceID {
            deliveryRecords = records.values.filter { $0.serverID == serverID && $0.deviceID == deviceID }
                .sorted(by: Self.precedes)
            deliveryScope = (serverID, deviceID)
        }
        return deliveryRecords
    }

    /// A stop without a confirmed pause must not release a later local
    /// submission on foreground/reconnect. Only the encrypted status changes.
    public func requireConfirmationForUnsent(serverID: String, deviceID: String, displaySessionID: String) throws {
        for var record in try pendingRecords(serverID: serverID, deviceID: deviceID)
        where record.displaySessionID == displaySessionID && record.state == .waiting
            && record.authoritativeMessageID == nil {
            // A cancelled worker may have saved its submission marker but
            // never received the ACK. Reconnect must not submit it on a 404.
            record.state = .rejected
            record.errorCode = record.submissionStartedAt == nil ? "QUEUE_PAUSE_UNCONFIRMED" : "COMMAND_OUTCOME_UNCERTAIN"
            try save(record)
        }
    }

    public func resumeFailedMessage(serverID: String, deviceID: String, sessionID: String,
                                    messageID: String) throws -> ReliableOutgoingMessage? {
        guard var message = try pendingRecords(serverID: serverID, deviceID: deviceID).first(where: {
            $0.displaySessionID == sessionID && $0.messageID == messageID
        }), message.hasSessionTarget, message.state == .rejected || message.state == .blocked else { return nil }
        message.state = .waiting
        message.errorCode = nil
        message.failureDetail = nil
        message.manuallyResumed = true
        try save(message)
        return message
    }

    public func save(_ message: ReliableOutgoingMessage) throws {
        try load()
        guard UUID(uuidString: message.id) != nil, !message.serverID.isEmpty, !message.deviceID.isEmpty else {
            throw ReliableOutboxError.invalidIdentity
        }
        if let previous = records[message.id] {
            guard previous.serverID == message.serverID, previous.deviceID == message.deviceID,
                  previous.sessionID == message.sessionID, previous.createdAt == message.createdAt,
                  previous.displaySessionID == message.displaySessionID, previous.enqueuedAt == message.enqueuedAt,
                  previous.resumeQueueGeneration == message.resumeQueueGeneration,
                  previous.text == message.text, previous.voices == message.voices, previous.files == message.files,
                  previous.messageIdentityVersion == message.messageIdentityVersion,
                  previous.images.count == message.images.count,
                  zip(previous.images, message.images).allSatisfy({ pair in
                      pair.0.fileName == pair.1.fileName && pair.0.data == pair.1.data
                  }),
                  previous.mentions == message.mentions else {
                throw ReliableOutboxError.invalidIdentity
            }
            // Original text/attachments are immutable and written once. Retry
            // bookkeeping must not base64-encode and rewrite megabytes of images.
            let status = try AES.GCM.seal(JSONEncoder().encode(Status(message)), using: key!,
                authenticating: Data((message.id + ":state").utf8)).combined!
            let delta = status.count - (statusSizes[message.id] ?? 0)
            guard status.count <= 4096, sizes.values.reduce(0, +) + delta <= Self.maximumBytes else { throw ReliableOutboxError.full }
            try write(status, to: directory.appendingPathComponent(message.id + ".state"))
            sizes[message.id, default: 0] += delta; statusSizes[message.id] = status.count
            records[message.id] = message
            if let index = deliveryRecords.firstIndex(where: { $0.id == message.id }) {
                deliveryRecords[index] = message
            }
            return
        } else if records.count >= Self.maximumMessages { throw ReliableOutboxError.full }
        let data = try AES.GCM.seal(JSONEncoder().encode(message), using: key!,
            authenticating: Data(message.id.utf8)).combined!
        guard sizes.values.reduce(0, +) - (sizes[message.id] ?? 0) + data.count <= Self.maximumBytes else {
            throw ReliableOutboxError.full
        }
        let url = directory.appendingPathComponent(message.id + ".sealed")
        try write(data, to: url)
        records[message.id] = message; sizes[message.id] = data.count
        if deliveryScope?.serverID == message.serverID && deliveryScope?.deviceID == message.deviceID {
            let index = deliveryRecords.firstIndex { Self.precedes(message, $0) } ?? deliveryRecords.endIndex
            deliveryRecords.insert(message, at: index)
        }
    }

    private func write(_ data: Data, to url: URL) throws {
        #if os(iOS)
        try data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        #else
        try data.write(to: url, options: .atomic)
        #endif
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
    }

    public func remove(_ id: String) throws {
        try load()
        guard records[id] != nil else { return }
        let state = directory.appendingPathComponent(id + ".state")
        if FileManager.default.fileExists(atPath: state.path) { try FileManager.default.removeItem(at: state) }
        try FileManager.default.removeItem(at: directory.appendingPathComponent(id + ".sealed"))
        deliveryRecords.removeAll { $0.id == id }
        records.removeValue(forKey: id); sizes.removeValue(forKey: id)
        statusSizes.removeValue(forKey: id)
    }

    public func removeDeletedSession(serverID: String, deviceID: String, displaySessionID: String) throws {
        for message in try pendingRecords(serverID: serverID, deviceID: deviceID)
            where message.displaySessionID == displaySessionID {
            try remove(message.id)
        }
        for ack in try acceptedIdentities()
            where ack.serverID == serverID && ack.deviceID == deviceID && ack.sessionID == displaySessionID {
            try FileManager.default.removeItem(at: directory.appendingPathComponent(ack.requestID + ".ack"))
            acknowledgements[ack.requestID] = nil
        }
    }

    /// Called only after an authoritative deletion response or timeline delta.
    public func removeDeletedMessages(serverID: String, deviceID: String, sessionID: String,
                                      messageIDs: Set<String>) throws {
        guard !messageIDs.isEmpty else { return }
        try load()
        let ids = records.values.filter {
            $0.serverID == serverID && $0.deviceID == deviceID
                && ($0.sessionID == sessionID || $0.displaySessionID == sessionID)
                && (messageIDs.contains($0.messageID)
                    || $0.authoritativeMessageID.map(messageIDs.contains) == true)
        }.map(\.id)
        for id in ids { try remove(id) }
    }

    /// Atomic terminal-state check: UI deletion must never discard a waiting,
    /// ambiguous or accepted record after a stale menu was presented.
    public func discardTerminal(_ id: String) throws -> Bool {
        try load()
        guard let record = records[id], record.state == .rejected || record.state == .cancelled else { return false }
        try remove(id)
        return true
    }

    public func acceptedIdentities() throws -> [ReliableMessageAcknowledgement] {
        try load(); try loadAcknowledgements()
        return Array(acknowledgements.values)
    }

    public func acknowledge(_ message: ReliableOutgoingMessage, messageID: String) throws {
        try load(); try loadAcknowledgements()
        guard UUID(uuidString: message.id) != nil, messageID.hasPrefix("client:"), messageID.count <= 200 else {
            throw ReliableOutboxError.invalidIdentity
        }
        let acknowledgement = ReliableMessageAcknowledgement(message, messageID: messageID)
        if let previous = acknowledgements[message.id] {
            guard previous.serverID == message.serverID, previous.deviceID == message.deviceID,
                  previous.localMessageID == message.messageID, previous.messageID == messageID else {
                throw ReliableOutboxError.invalidIdentity
            }
            return
        }
        // Bound this journal separately; it never retains prompt text or images.
        while acknowledgements.count >= Self.maximumAcknowledgements,
              let oldest = acknowledgements.values.min(by: { $0.acceptedAt < $1.acceptedAt }) {
            try FileManager.default.removeItem(at: directory.appendingPathComponent(oldest.requestID + ".ack"))
            acknowledgements.removeValue(forKey: oldest.requestID)
        }
        let data = try AES.GCM.seal(JSONEncoder().encode(acknowledgement), using: key!,
            authenticating: Data((message.id + ":ack").utf8)).combined!
        try write(data, to: directory.appendingPathComponent(message.id + ".ack"))
        acknowledgements[message.id] = acknowledgement
    }

    private func loadAcknowledgements() throws {
        guard !acknowledgementsLoaded else { return }
        let files = try FileManager.default.contentsOfDirectory(at: directory,
            includingPropertiesForKeys: [.fileSizeKey]).filter { $0.pathExtension == "ack" }
        guard files.count <= Self.maximumAcknowledgements else { throw ReliableOutboxError.corrupt }
        var recovered: [String: ReliableMessageAcknowledgement] = [:]
        for file in files {
            let id = file.deletingPathExtension().lastPathComponent
            guard UUID(uuidString: id) != nil,
                  (try file.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0) <= 4096 else {
                throw ReliableOutboxError.corrupt
            }
            let data = try Data(contentsOf: file)
            let clear = try AES.GCM.open(AES.GCM.SealedBox(combined: data), using: key!,
                authenticating: Data((id + ":ack").utf8))
            let acknowledgement = try JSONDecoder().decode(ReliableMessageAcknowledgement.self, from: clear)
            guard acknowledgement.requestID == id else { throw ReliableOutboxError.corrupt }
            if Date().timeIntervalSince(acknowledgement.acceptedAt) > 7 * 86400 {
                try FileManager.default.removeItem(at: file)
            } else { recovered[id] = acknowledgement }
        }
        acknowledgements = recovered; acknowledgementsLoaded = true
    }

    private func load() throws {
        guard !loaded else { return }
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true,
            attributes: [.posixPermissions: 0o700])
        var protectedDirectory = directory
        var values = URLResourceValues(); values.isExcludedFromBackup = true
        try protectedDirectory.setResourceValues(values)
        key = try injectedKey ?? loadKey()
        let files = try FileManager.default.contentsOfDirectory(at: directory,
            includingPropertiesForKeys: [.fileSizeKey]).filter { $0.pathExtension == "sealed" }
        guard files.count <= Self.maximumMessages else { throw ReliableOutboxError.full }
        var recovered: [String: ReliableOutgoingMessage] = [:], recoveredSizes: [String: Int] = [:]
        var recoveredStatusSizes: [String: Int] = [:]
        for file in files {
            let id = file.deletingPathExtension().lastPathComponent
            guard UUID(uuidString: id) != nil else { throw ReliableOutboxError.corrupt }
            let size = try file.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
            guard recoveredSizes.values.reduce(0, +) + size <= Self.maximumBytes else { throw ReliableOutboxError.full }
            let data = try Data(contentsOf: file)
            let clear = try AES.GCM.open(AES.GCM.SealedBox(combined: data), using: key!, authenticating: Data(id.utf8))
            var record = try JSONDecoder().decode(ReliableOutgoingMessage.self, from: clear)
            guard record.id == id else { throw ReliableOutboxError.corrupt }
            let stateURL = directory.appendingPathComponent(id + ".state")
            var stateSize = 0
            if FileManager.default.fileExists(atPath: stateURL.path) {
                stateSize = try stateURL.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
                guard stateSize <= 4096, recoveredSizes.values.reduce(0, +) + size + stateSize <= Self.maximumBytes else {
                    throw ReliableOutboxError.corrupt
                }
                let stateData = try Data(contentsOf: stateURL)
                let stateClear = try AES.GCM.open(AES.GCM.SealedBox(combined: stateData), using: key!,
                    authenticating: Data((id + ":state").utf8))
                let status = try JSONDecoder().decode(Status.self, from: stateClear)
                record.state = status.state
                record.submissionStartedAt = status.submissionStartedAt ?? record.submissionStartedAt
                record.nextAttemptAt = status.nextAttemptAt; record.errorCode = status.errorCode
                record.failureDetail = status.failureDetail
                record.authoritativeMessageID = status.authoritativeMessageID
                record.retryRejectedAt = status.retryRejectedAt ?? record.retryRejectedAt
            }
            // Only an explicit user retry may reclaim an interrupted submission.
            // Project this in memory; merely opening the app never rewrites its payload.
            if record.state == .waiting || record.state == .blocked {
                if record.sessionSyncVersion == 1 && record.submissionStartedAt != nil {
                    record.errorCode = "COMMAND_OUTCOME_UNCERTAIN"
                }
                record.state = .rejected
            }
            if record.errorCode == "QUEUE_PAUSE_UNCONFIRMED" {
                record.submissionStartedAt = nil
            } else if record.state == .rejected {
                // An older status sidecar cannot establish that nothing reached the server.
                record.submissionStartedAt = record.submissionStartedAt ?? record.enqueuedAt
            }
            recovered[id] = record; recoveredSizes[id] = data.count + stateSize
            recoveredStatusSizes[id] = stateSize
        }
        records = recovered; sizes = recoveredSizes; statusSizes = recoveredStatusSizes; loaded = true
    }

    /// Local cache encryption shares the device-only key, with distinct AAD.
    public func timelinePersistenceKey() throws -> SymmetricKey {
        if key == nil {
            if let injectedKey { key = injectedKey }
            else {
                // The mobile Keychain provider may need to create its first
                // key before any message has initialized the outbox directory.
                try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true,
                    attributes: [.posixPermissions: 0o700])
                var url = directory, values = URLResourceValues()
                values.isExcludedFromBackup = true
                try url.setResourceValues(values)
                key = try loadKey()
            }
        }
        return key!
    }

    private func loadKey() throws -> SymmetricKey {
        #if os(macOS)
        // Mac hosts must inject their local key. Never prompt implicitly.
        throw ReliableOutboxError.invalidIdentity
        #else
        let query: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "com.corptie.client.message-outbox",
            kSecAttrAccount as String: "encryption-v1", kSecAttrSynchronizable as String: false]
        var read = query; read[kSecReturnData as String] = true; read[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(read as CFDictionary, &result)
        if status == errSecSuccess, let data = result as? Data, data.count == 32 { return SymmetricKey(data: data) }
        guard status == errSecItemNotFound else { throw ReliableOutboxError.keychain(status) }
        // Never replace a missing key if ciphertext exists: preserve recovery evidence.
        let files = try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)
        guard !files.contains(where: { $0.pathExtension == "sealed" }) else { throw ReliableOutboxError.corrupt }
        let generated = SymmetricKey(size: .bits256)
        let data = generated.withUnsafeBytes { Data($0) }
        var insert = query; insert[kSecValueData as String] = data
        insert[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let added = SecItemAdd(insert as CFDictionary, nil)
        if added == errSecDuplicateItem { return try loadKey() }
        guard added == errSecSuccess else { throw ReliableOutboxError.keychain(added) }
        return generated
        #endif
    }
}
