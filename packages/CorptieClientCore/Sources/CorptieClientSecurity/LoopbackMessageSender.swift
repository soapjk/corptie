import Foundation
import CryptoKit
import CorptieClientCore

public enum LoopbackSubmissionError: Error { case awaitingConfirmation }

/// Desktop transport adapter for the same durable, encrypted outbox used by
/// remote clients. A transport failure never creates a new message identity.
public actor LoopbackMessageSender {
    public typealias SynchronizedSend = @Sendable (ReliableOutgoingMessage, String, @Sendable () async throws -> Void) async throws -> String
    public typealias SynchronizedReceipt = @Sendable (ReliableOutgoingMessage) async throws -> ClientCommandReceipt
    private let synchronizedReceipt: SynchronizedReceipt?
    private let synchronizedSend: SynchronizedSend?
    private let makeOutbox: @Sendable () async throws -> ReliableMessageOutbox
    private var loadedOutbox: ReliableMessageOutbox?
    private let transport: @Sendable (URLRequest) async throws -> (Data, URLResponse)

    public init(outbox: ReliableMessageOutbox, synchronizedSend: SynchronizedSend? = nil, synchronizedReceipt: SynchronizedReceipt? = nil,
                transport: @escaping @Sendable (URLRequest) async throws -> (Data, URLResponse) = { try await URLSession.shared.data(for: $0) }) {
        self.synchronizedReceipt = synchronizedReceipt
        self.synchronizedSend = synchronizedSend
        self.makeOutbox = { outbox }
        self.loadedOutbox = outbox
        self.transport = transport
    }

    #if os(macOS)
    public init(directory: URL, credentialStore: MacAppCredentialStore, synchronizedSend: SynchronizedSend? = nil, synchronizedReceipt: SynchronizedReceipt? = nil,
                transport: @escaping @Sendable (URLRequest) async throws -> (Data, URLResponse) = { try await URLSession.shared.data(for: $0) }) {
        self.synchronizedReceipt = synchronizedReceipt
        self.synchronizedSend = synchronizedSend
        self.makeOutbox = {
            let key = try await credentialStore.cacheKey(purpose: "message-outbox", legacyDirectories: [directory])
            return ReliableMessageOutbox(directory: directory, key: key)
        }
        self.transport = transport
    }
    #endif

    private var active: Set<String> = []
    private var recovery: Task<Void, Never>?

    public func send(_ request: URLRequest, baseURL: URL, sessionID: String, messageID: String,
                     images: [ClientDraftImage] = [],
                     onPersisted: @escaping @Sendable () async -> Void = {}) async throws -> (Data, URLResponse) {
        guard let body = request.httpBody, let text = String(data: body, encoding: .utf8),
              let id = messageID.split(separator: ":").last, UUID(uuidString: String(id)) != nil else { throw ReliableOutboxError.invalidIdentity }
        var candidate = ReliableOutgoingMessage(serverID: baseURL.absoluteString, deviceID: identity,
            sessionID: sessionID, displaySessionID: sessionID, text: text, images: images, id: String(id))
        if synchronizedSend != nil, request.value(forHTTPHeaderField: "X-Corptie-Session-Sync") == "1" {
            candidate.sessionSyncVersion = 1
        }
        let outbox = try await resolveOutbox()
        let record: ReliableOutgoingMessage
        let previous = try await outbox.record(id: candidate.id)
        if let previous {
            guard previous.serverID == candidate.serverID, previous.deviceID == candidate.deviceID,
                  previous.sessionID == candidate.sessionID, Self.samePayload(previous.text, candidate.text),
                  previous.images.count == images.count,
                  zip(previous.images, images).allSatisfy({ pair in pair.0.fileName == pair.1.fileName && pair.0.data == pair.1.data }) else {
                throw ReliableOutboxError.invalidIdentity
            }
            record = previous
        } else { record = candidate; try await outbox.save(record) }
        await onPersisted()
        defer { scheduleRecovery(baseURL) }
        do { return try await deliver(record, request: request, baseURL: baseURL, outbox: outbox, fresh: previous == nil) }
        catch {
            // Cancellation or a lost response after persistence cannot return
            // ownership to an editable draft while recovery may still deliver.
            if let current = try? await outbox.record(id: record.id), current.state == .rejected {
                throw error
            }
            throw LoopbackSubmissionError.awaitingConfirmation
        }
    }

    public func sendInitialMessage(baseURL: URL, sessionID: String, messageID: String,
                                   deliveryID: String, text: String, managedPaths: [String],
                                   images: [ClientDraftImage]) async throws -> (Data, URLResponse) {
        let endpoint = try BackendEndpoint(baseURL)
        guard endpoint.isLoopback else { throw ClientConnectionError.outsideEndpoint }
        var request = try endpoint.request(path: ["sessions", sessionID, "messages"])
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        if managedPaths.isEmpty && !text.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("/") {
            request.setValue("1", forHTTPHeaderField: "X-Corptie-Session-Sync")
        }
        request.httpBody = try JSONSerialization.data(withJSONObject: [
            "text": text, "messageId": messageID, "deliveryId": deliveryID,
            "images": managedPaths.map { ["managedPath": $0] }, "mentions": [], "isChoiceSelection": false
        ])
        return try await send(request, baseURL: baseURL, sessionID: sessionID, messageID: messageID, images: images)
    }

    public func resume(baseURL: URL) { scheduleRecovery(baseURL) }

    public func stopRecovery() async {
        let task = recovery
        task?.cancel()
        await task?.value
    }

    private func resolveOutbox() async throws -> ReliableMessageOutbox {
        if let loadedOutbox { return loadedOutbox }
        let candidate = try await makeOutbox()
        // A send and launch recovery can both await the credential store.
        if let loadedOutbox { return loadedOutbox }
        loadedOutbox = candidate
        return candidate
    }

    private static func samePayload(_ first: String, _ second: String) -> Bool {
        guard let left = try? JSONSerialization.jsonObject(with: Data(first.utf8)) as? NSDictionary,
              let right = try? JSONSerialization.jsonObject(with: Data(second.utf8)) as? NSDictionary else { return false }
        return left == right
    }

    private var identity: String {
        "desktop:" + SHA256.hash(data: Data((Bundle.main.executableURL?.path ?? "desktop").utf8)).map { String(format: "%02x", $0) }.joined()
    }
    private func scheduleRecovery(_ baseURL: URL) {
        guard recovery == nil else { return }
        recovery = Task {
            defer { recovery = nil }
            guard let outbox = try? await resolveOutbox() else { return }
            while !Task.isCancelled {
                let pending = (try? await outbox.all())?.filter { $0.serverID == baseURL.absoluteString && $0.deviceID == identity && $0.state == .waiting } ?? []
                if pending.isEmpty { break }
                for record in pending where !active.contains(record.id) {
                    var request = URLRequest(url: baseURL.appending(path: "sessions/\(record.sessionID)/messages"))
                    request.httpMethod = "POST"
                    request.setValue("application/json", forHTTPHeaderField: "content-type")
                    request.httpBody = Data(record.text.utf8)
                    _ = try? await deliver(record, request: request, baseURL: baseURL, outbox: outbox)
                }
                try? await Task.sleep(for: .seconds(5))
            }
        }
    }
    private func deliver(_ record: ReliableOutgoingMessage, request: URLRequest, baseURL: URL,
                         outbox: ReliableMessageOutbox, fresh: Bool = false) async throws -> (Data, URLResponse) {
        guard active.insert(record.id).inserted else { throw LoopbackSubmissionError.awaitingConfirmation }
        defer { active.remove(record.id) }
        let payload = try JSONSerialization.jsonObject(with: Data(record.text.utf8)) as? [String: Any]
        guard let messageID = payload?["messageId"] as? String else { throw ReliableOutboxError.invalidIdentity }
        guard var current = try await outbox.record(id: record.id), current.state == .waiting else {
            throw LoopbackSubmissionError.awaitingConfirmation
        }
        if current.submissionStartedAt != nil, record.sessionSyncVersion == 1 {
            guard let synchronizedReceipt else { throw LoopbackSubmissionError.awaitingConfirmation }
            let receipt = try await synchronizedReceipt(record)
            guard receipt.requestId == record.id, receipt.sessionId == record.sessionID,
                  receipt.kind == "send", receipt.status == "accepted", let id = receipt.messageId else {
                throw LoopbackSubmissionError.awaitingConfirmation
            }
            let data = try JSONEncoder().encode(["messageId": id])
            try await outbox.remove(record.id)
            return (data, HTTPURLResponse(url: baseURL, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }
        if current.submissionStartedAt == nil, record.sessionSyncVersion == 1 {
            guard let synchronizedSend else { throw LoopbackSubmissionError.awaitingConfirmation }
            do {
                let acceptedID = try await synchronizedSend(record, messageID) {
                    var submitting = record
                    submitting.submissionStartedAt = Date()
                    try await outbox.save(submitting)
                }
                let data = try JSONEncoder().encode(["messageId": acceptedID])
                try await outbox.remove(record.id)
                return (data, HTTPURLResponse(url: baseURL, statusCode: 202, httpVersion: nil, headerFields: nil)!)
            } catch let error as ClientServiceFailure where (400..<500).contains(error.statusCode) {
                var rejected = record
                rejected.state = .rejected
                try await outbox.save(rejected)
                throw error
            }
        }
        for attempt in 0..<3 {
            do {
                if current.submissionStartedAt != nil || !fresh || attempt > 0 {
                    var receipt = URLRequest(url: baseURL.appending(path: "sessions/\(record.sessionID)/messages/\(messageID)/receipt"))
                    receipt.timeoutInterval = 10
                    let (data, response) = try await transport(receipt)
                    guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
                    let receiptBody = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
                    if http.statusCode == 200, receiptBody?["accepted"] as? Bool == true,
                       receiptBody?["messageId"] as? String == messageID,
                       receiptBody?["sessionId"] as? String == record.sessionID {
                        try await outbox.remove(record.id)
                        removeStagedImages(record)
                        return (data, response)
                    }
                    guard current.submissionStartedAt == nil, http.statusCode == 404, receiptBody?["code"] as? String == "MESSAGE_NOT_RECEIVED" else { throw LoopbackSubmissionError.awaitingConfirmation }
                }
                let outgoing = try await importingImages(record, request: request, baseURL: baseURL)
                current.submissionStartedAt = Date()
                try await outbox.save(current)
                let result = try await transport(outgoing)
                guard let received = result.1 as? HTTPURLResponse else { throw LoopbackSubmissionError.awaitingConfirmation }
                do {
                    if (200..<300).contains(received.statusCode) {
                        try await outbox.remove(record.id)
                        removeStagedImages(record)
                    }
                    else if (400..<500).contains(received.statusCode), ![408,429].contains(received.statusCode) {
                        var rejected = record; rejected.state = .rejected
                        try await outbox.save(rejected)
                    } else { throw LoopbackSubmissionError.awaitingConfirmation }
                }
                return result
            } catch let failure as LoopbackImageImportFailure {
                if failure.permanent {
                    var rejected = record; rejected.state = .rejected
                    try await outbox.save(rejected)
                    throw failure
                }
                if attempt == 2 { throw LoopbackSubmissionError.awaitingConfirmation }
                try await Task.sleep(for: .milliseconds(250 * (attempt + 1)))
            } catch {
                if attempt == 2 { throw LoopbackSubmissionError.awaitingConfirmation }
                try await Task.sleep(for: .milliseconds(250 * (attempt + 1)))
            }
        }
        throw LoopbackSubmissionError.awaitingConfirmation
    }
    /// Attachments stay in the encrypted outbox until an authoritative receipt.
    /// A stable import identity makes a lost import reply safe to repeat.
    private func importingImages(_ record: ReliableOutgoingMessage, request: URLRequest, baseURL: URL) async throws -> URLRequest {
        guard !record.images.isEmpty else { return request }
        var payload = try JSONSerialization.jsonObject(with: Data(record.text.utf8)) as? [String: Any] ?? [:]
        var references = payload["images"] as? [[String: Any]] ?? []
        let staging = stagingDirectory(record)
        try FileManager.default.createDirectory(at: staging, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        for (index, image) in record.images.enumerated() {
            let importID = record.id + "-" + String(index)
            let ext = URL(fileURLWithPath: image.fileName).pathExtension
            let source = staging.appendingPathComponent(String(index) + "." + (ext.isEmpty ? "png" : ext))
            try image.data.write(to: source, options: .atomic)
            try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: source.path)
            var upload = URLRequest(url: baseURL.appending(path: "sessions/\(record.sessionID)/images"))
            upload.httpMethod = "POST"; upload.timeoutInterval = 15
            upload.setValue("application/json", forHTTPHeaderField: "content-type")
            upload.httpBody = try JSONSerialization.data(withJSONObject: [
                "sourcePath": source.path, "preserveOriginal": false, "importId": importID,
                "sha256": SHA256.hash(data: image.data).map { String(format: "%02x", $0) }.joined()
            ])
            let (data, response) = try await transport(upload)
            guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
            guard (200..<300).contains(http.statusCode) else {
                throw LoopbackImageImportFailure(status: http.statusCode)
            }
            let body = try JSONSerialization.jsonObject(with: data) as? [String: Any]
            let reference = body?["image"] as? [String: Any] ?? body
            guard let reference, reference["managedPath"] is String else { throw URLError(.cannotParseResponse) }
            references.append(reference)
        }
        payload["images"] = references
        var outgoing = request
        outgoing.httpBody = try JSONSerialization.data(withJSONObject: payload)
        return outgoing
    }
    private func stagingDirectory(_ record: ReliableOutgoingMessage) -> URL {
        FileManager.default.temporaryDirectory.appendingPathComponent("CorptieMessageImages", isDirectory: true)
            .appendingPathComponent(record.id, isDirectory: true)
    }
    private func removeStagedImages(_ record: ReliableOutgoingMessage) {
        try? FileManager.default.removeItem(at: stagingDirectory(record))
    }

}

private struct LoopbackImageImportFailure: LocalizedError {
    let status: Int
    var permanent: Bool { (400..<500).contains(status) && ![408, 429].contains(status) }
    var errorDescription: String? { "Image import failed (HTTP \(status)). The local attachment is retained." }
}
