import Foundation
import CryptoKit
import CorptieClientCore

public enum LoopbackSubmissionError: LocalizedError {
    case awaitingConfirmation
    case rejected(String)

    public var errorDescription: String? {
        switch self {
        case .awaitingConfirmation: "未收到有效的发送回执，送达状态待确认。"
        case let .rejected(code): "后端拒绝了这次发送（\(code)）。"
        }
    }
}

private extension ReliableOutgoingMessage {
    mutating func reject(_ error: any Error, stage: String, file: StaticString = #fileID, line: UInt = #line) {
        let failure = MessageDeliveryFailure(error, stage: stage, requestID: id, file: file, line: line)
        state = .rejected
        errorCode = (failure.cause as? ClientServiceFailure)?.code
        if errorCode == "QUEUE_PAUSE_UNCONFIRMED" { submissionStartedAt = nil }
        failureDetail = failure.detail
    }

    var needsReceiptCheck: Bool {
        guard sessionSyncVersion == 1, state == .rejected else { return false }
        // Old clients persisted only "rejected", even after losing a successful ACK.
        return errorCode == "COMMAND_OUTCOME_UNCERTAIN"
            || (errorCode?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty != false && failureDetail == nil)
    }
}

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
    private var liveFailures: [String: (record: ReliableOutgoingMessage, saved: Bool)] = [:]
    private var failureWrites: [String: Task<Void, Never>] = [:]

    public func send(_ request: URLRequest, baseURL: URL, sessionID: String, logicalSessionID: String? = nil, messageID: String,
                     images: [ClientDraftImage] = [], voices: [ClientVoiceClip] = [], files: [ClientDraftFile] = [],
                     onPersisted: @escaping @Sendable () async -> Void = {}) async throws -> (Data, URLResponse) {
        guard let body = request.httpBody, let text = String(data: body, encoding: .utf8),
              let id = messageID.split(separator: ":").last, UUID(uuidString: String(id)) != nil else { throw ReliableOutboxError.invalidIdentity }
        var candidate = ReliableOutgoingMessage(serverID: baseURL.absoluteString, deviceID: identity,
            sessionID: logicalSessionID ?? sessionID, displaySessionID: sessionID, text: text, images: images, voices: voices, files: files, id: String(id))
        if synchronizedSend != nil, request.value(forHTTPHeaderField: "X-Corptie-Session-Sync") == "1" {
            candidate.sessionSyncVersion = 1
        }
        guard (voices.isEmpty && files.isEmpty) || candidate.sessionSyncVersion == 1 else { throw ReliableOutboxError.invalidIdentity }
        let outbox = try await resolveOutbox()
        let record: ReliableOutgoingMessage
        let previous = try await outbox.record(id: candidate.id)
        if let previous {
            guard previous.serverID == candidate.serverID, previous.deviceID == candidate.deviceID,
                  previous.sessionID == candidate.sessionID, previous.displaySessionID == candidate.displaySessionID,
                  Self.samePayload(previous.text, candidate.text),
                  previous.voices == voices, previous.files == files, previous.images.count == images.count,
                  zip(previous.images, images).allSatisfy({ pair in pair.0.fileName == pair.1.fileName && pair.0.data == pair.1.data }) else {
                throw ReliableOutboxError.invalidIdentity
            }
            record = previous
        } else { record = candidate; try await outbox.save(record) }
        await onPersisted()
        guard record.hasSessionTarget else { throw ReliableOutboxError.invalidIdentity }
        var routedRequest = request
        routedRequest.url = baseURL.appending(path: "sessions/\(record.sessionID)/messages")
        do { return try await deliver(record, request: routedRequest, baseURL: baseURL, outbox: outbox, fresh: previous == nil) }
        catch {
            if var current = try await outbox.record(id: record.id), current.state == .waiting {
                current.reject(error, stage: "发送消息")
                try await outbox.save(current)
            }
            throw error
        }
    }

    public func sendInitialMessage(baseURL: URL, sessionID: String, logicalSessionID: String? = nil, messageID: String,
                                   deliveryID: String, text: String, managedPaths: [String],
                                   images: [ClientDraftImage], files: [ClientDraftFile] = [],
                                   managedReferences: [ClientImportedImage] = []) async throws -> (Data, URLResponse) {
        try await submitMessage(baseURL: baseURL, sessionID: sessionID, logicalSessionID: logicalSessionID, messageID: messageID,
            deliveryID: deliveryID, text: text, managedImages: managedPaths.map { ($0, nil) }, images: images, files: files, managedReferences: managedReferences,
            initial: true)
    }

    public func submitMessage(baseURL: URL, sessionID: String, logicalSessionID: String? = nil, messageID: String, deliveryID: String,
                              text: String, managedImages: [(path: String, original: String?)],
                              images: [ClientDraftImage], voices: [ClientVoiceClip] = [], files: [ClientDraftFile] = [],
                              managedReferences: [ClientImportedImage] = [], mentions: [ClientDraftMention] = [],
                              choice: Bool = false, ordinary: Bool = true, initial: Bool = false, freshlyAllocated: Bool = false,
                              trace: (id: String, clicked: Int64, started: Int64)? = nil,
                              onPersisted: @escaping @Sendable () async -> Void = {}) async throws -> (Data, URLResponse) {
        let targetSessionID = logicalSessionID ?? sessionID
        let scoped = ClientWorkspaceScope.isScoped(sessionID)
        if scoped {
            guard synchronizedSend != nil, ClientWorkspaceScope.parse(sessionID)?.resource == targetSessionID,
                  !choice else { throw ClientConnectionError.outsideEndpoint }
        }
        // Preserve attachment order even when two references share the same stored file.
        guard managedReferences.isEmpty || (managedReferences.count == managedImages.count &&
            zip(managedReferences, managedImages).allSatisfy({ $0.0.managedPath == $0.1.path })) else {
            throw ReliableOutboxError.invalidIdentity
        }
        let fixedPins = try managedImages.enumerated().map { index, image in
            let reference = managedReferences.isEmpty
                ? ClientImportedImage(managedPath: image.path, originalPath: nil) : managedReferences[index]
            return try reference.validatedPin()
        }
        let endpoint = try BackendEndpoint(baseURL)
        guard endpoint.isLoopback else { throw ClientConnectionError.outsideEndpoint }
        var request = try endpoint.request(path: ["sessions", targetSessionID, "messages"])
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let ordinaryText = ordinary && !text.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("/")
        if scoped || (!choice && ordinaryText) {
            request.setValue("1", forHTTPHeaderField: "X-Corptie-Session-Sync")
        }
        if let trace {
            request.setValue(trace.id, forHTTPHeaderField: "x-corptie-message-trace-id")
            request.setValue(String(trace.clicked), forHTTPHeaderField: "x-corptie-message-clicked-at-ms")
            request.setValue(String(trace.started), forHTTPHeaderField: "x-corptie-message-request-started-at-ms")
        }
        request.httpBody = try JSONSerialization.data(withJSONObject: [
            "text": text, "messageId": messageID, "deliveryId": deliveryID, "isChoiceSelection": choice,
            "images": managedImages.enumerated().map { index, image -> [String: Any] in
                var value: [String: Any] = ["managedPath": image.path]
                if !initial && fixedPins[index] == nil { value["originalPath"] = image.original as Any? ?? NSNull() }
                if let fixed = fixedPins[index] {
                    if let id = fixed.referenceId { value["referenceId"] = id }
                    if let id = fixed.artifactId { value["artifactId"] = id }
                    if let version = fixed.version { value["version"] = version }
                    if let hash = fixed.contentHash { value["contentHash"] = hash }
                }
                return value
            },
            "mentions": mentions.map { ["targetType": $0.targetType, "targetId": $0.targetId, "displayName": $0.displayName] }
        ])
        if !voices.isEmpty || !files.isEmpty, !ordinaryText || choice {
            throw ReliableOutboxError.invalidIdentity
        }
        let hasTarget = ReliableOutgoingMessage.isSessionTarget(targetSessionID)
        if hasTarget, voices.isEmpty, files.isEmpty, freshlyAllocated, let synchronizedSend, request.value(forHTTPHeaderField: "X-Corptie-Session-Sync") == "1",
           let id = messageID.split(separator: ":").last.map(String.init), UUID(uuidString: id) != nil,
           let body = request.httpBody, let payload = String(data: body, encoding: .utf8) {
            // Only the composer that just allocated this UUID can take this path.
            // Retries continue to use the original durable identity and reconcile its receipt.
            var outgoing = ReliableOutgoingMessage(serverID: baseURL.absoluteString, deviceID: identity,
                sessionID: targetSessionID, displaySessionID: sessionID, text: payload, images: images, id: id)
            outgoing.sessionSyncVersion = 1
            outgoing.submissionStartedAt = Date()
            let record = outgoing
            guard active.insert(id).inserted else { throw ReliableOutboxError.invalidIdentity }
            defer { active.remove(id) }
            do {
                let accepted = try await synchronizedSend(record, messageID, {})
                await onPersisted()
                return (try JSONEncoder().encode(["messageId": accepted]),
                    HTTPURLResponse(url: request.url!, statusCode: 202, httpVersion: nil, headerFields: nil)!)
            } catch {
                var rejected = record
                rejected.reject(error, stage: "提交消息")
                let failure = rejected
                liveFailures[id] = (failure, false)
                failureWrites[id] = Task {
                    defer { failureWrites[id] = nil }
                    do {
                        try await resolveOutbox().save(failure)
                        liveFailures[id]?.saved = true
                    }
                    catch { ClientFailureDiagnostics.log(error, operation: "outbox.retainFailed", sessionID: sessionID) }
                }
                throw (error as? MessageDeliveryFailure)?.cause ?? error
            }
        }
        if !hasTarget || scoped || initial || ordinaryText || !images.isEmpty {
            return try await send(request, baseURL: baseURL, sessionID: sessionID, logicalSessionID: targetSessionID, messageID: messageID,
                                  images: images, voices: voices, files: files, onPersisted: onPersisted)
        }
        await onPersisted()
        return try await transport(request)
    }

    public struct FailedSubmission: Sendable {
        public let messageID: String
        public let text: String
        public let createdAt: String
        public let errorCode: String?
        public let failureReason: String
        public let outcomeUnknown: Bool
    }

    private func failure(_ record: ReliableOutgoingMessage) throws -> FailedSubmission {
        struct Payload: Decodable { let messageId: String; let text: String }
        let payload = try JSONDecoder().decode(Payload.self, from: Data(record.text.utf8))
        let text = payload.text.isEmpty ? record.voices.map(\.label).joined(separator: " ") : payload.text
        let display = ([text] + record.files.map { "📎 " + $0.fileName }).filter { !$0.isEmpty }.joined(separator: "\n")
        return FailedSubmission(messageID: payload.messageId, text: display, createdAt: record.createdAt,
            errorCode: record.errorCode, failureReason: record.deliveryFailureReason, outcomeUnknown: record.needsReceiptCheck)
    }

    public func removeDeletedSession(baseURL: URL, sessionID: String) async throws {
        let ids = liveFailures.compactMap { id, entry in
            entry.record.serverID == baseURL.absoluteString && entry.record.displaySessionID == sessionID ? id : nil
        }
        for id in ids {
            await failureWrites[id]?.value
            liveFailures[id] = nil
        }
        let outbox = try await resolveOutbox()
        for record in try await outbox.pendingRecords(serverID: baseURL.absoluteString, deviceID: identity)
            where record.displaySessionID == sessionID {
            removeStagedImages(record)
        }
        try await outbox.removeDeletedSession(serverID: baseURL.absoluteString, deviceID: identity, displaySessionID: sessionID)
    }

    public func failedSubmission(baseURL: URL, sessionID: String, messageID: String) async throws -> FailedSubmission? {
        if let id = messageID.split(separator: ":").last, let record = liveFailures[String(id)]?.record,
           record.serverID == baseURL.absoluteString, record.displaySessionID == sessionID {
            return try failure(record)
        }
        return try await failedSubmissions(baseURL: baseURL, sessionID: sessionID).first { $0.messageID == messageID }
    }

    public func failedSubmissions(baseURL: URL, sessionID: String) async throws -> [FailedSubmission] {
        let outbox = try await resolveOutbox()
        let records = try await outbox.pendingRecords(serverID: baseURL.absoluteString, deviceID: identity)
        var byID = Dictionary(uniqueKeysWithValues: records.filter { $0.state == .rejected }.map { ($0.id, $0) })
        for (id, entry) in liveFailures where entry.record.serverID == baseURL.absoluteString { byID[id] = entry.record }
        return try byID.values.filter { $0.displaySessionID == sessionID }.sorted { $0.createdAt < $1.createdAt }.map(failure)
    }

    private func ensureFailureSaved(id: String, server: URL, sessionID: String) async throws {
        await failureWrites[id]?.value
        if let entry = liveFailures[id], entry.record.serverID == server.absoluteString, entry.record.displaySessionID == sessionID {
            if !entry.saved { try await resolveOutbox().save(entry.record) }
            liveFailures[id] = nil
        }
    }

    /// Receipt recovery never dispatches a message, including when the backend has no record.
    public func confirmedAfterRestart(baseURL: URL, sessionID: String, messageID: String) async throws -> Bool {
        guard let synchronizedReceipt, let id = messageID.split(separator: ":").last.map(String.init) else { return false }
        try await ensureFailureSaved(id: id, server: baseURL, sessionID: sessionID)
        let outbox = try await resolveOutbox()
        guard let record = try await outbox.record(id: id), record.serverID == baseURL.absoluteString,
              record.deviceID == identity, record.displaySessionID == sessionID, record.hasSessionTarget, record.needsReceiptCheck,
              try failure(record).messageID == messageID else { return false }
        let receipt = try await synchronizedReceipt(record)
        guard receipt.matchesSend(requestID: id, sessionID: record.sessionID) else { throw ClientConnectionError.invalidResponse }
        if receipt.status == "rejected" { throw LoopbackSubmissionError.rejected(receipt.errorCode ?? "COMMAND_REJECTED") }
        guard receipt.status == "accepted", receipt.messageId?.isEmpty == false else { return false }
        guard !active.contains(id), let latest = try await outbox.record(id: id), latest.needsReceiptCheck,
              latest.enqueuedAt == record.enqueuedAt else { return false }
        try await outbox.remove(id)
        return true
    }

    public func resend(baseURL: URL, sessionID: String, messageID: String) async throws -> String {
        guard let id = messageID.split(separator: ":").last.map(String.init), !active.contains(id) else {
            throw ReliableOutboxError.invalidIdentity
        }
        let outbox = try await resolveOutbox()
        try await ensureFailureSaved(id: id, server: baseURL, sessionID: sessionID)
        guard let record = try await outbox.record(id: id), record.serverID == baseURL.absoluteString,
              record.displaySessionID == sessionID, record.deviceID == identity,
              try failure(record).messageID == messageID,
              let resumed = try await outbox.resumeFailedMessage(serverID: record.serverID, deviceID: record.deviceID,
                  sessionID: sessionID, messageID: record.messageID) else { throw ReliableOutboxError.invalidIdentity }
        var request = URLRequest(url: baseURL.appending(path: "sessions/\(record.sessionID)/messages"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = Data(record.text.utf8)
        do {
            let (data, response) = try await deliver(resumed, request: request, baseURL: baseURL,
                outbox: outbox, confirmed: true)
            guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
                throw ClientConnectionError.invalidResponse
            }
            struct Result: Decodable { let messageId: String? }
            return try JSONDecoder().decode(Result.self, from: data).messageId ?? messageID
        } catch {
            // deliver may have saved a newer submission marker or already reconciled
            // the receipt. Never roll it back to the pre-attempt copy.
            if var latest = try await outbox.record(id: id), latest.state == .waiting {
                latest.reject(error, stage: "重试发送")
                try await outbox.save(latest)
            }
            throw error
        }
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
    private func deliver(_ record: ReliableOutgoingMessage, request: URLRequest, baseURL: URL,
                         outbox: ReliableMessageOutbox, fresh: Bool = false, confirmed: Bool = false) async throws -> (Data, URLResponse) {
        guard active.insert(record.id).inserted else { throw LoopbackSubmissionError.awaitingConfirmation }
        defer { active.remove(record.id) }
        let payload = try JSONSerialization.jsonObject(with: Data(record.text.utf8)) as? [String: Any]
        guard let messageID = payload?["messageId"] as? String else { throw ReliableOutboxError.invalidIdentity }
        guard var current = try await outbox.record(id: record.id), current.state == .waiting else {
            throw LoopbackSubmissionError.awaitingConfirmation
        }
        if current.submissionStartedAt != nil, record.sessionSyncVersion == 1 {
            guard let synchronizedReceipt else { throw LoopbackSubmissionError.awaitingConfirmation }
            do {
                let receipt = try await synchronizedReceipt(record)
                if !confirmed || !current.prepareBindingRetry(receipt) {
                    if receipt.matchesSend(requestID: record.id, sessionID: record.sessionID), receipt.status == "rejected" {
                        throw ClientServiceFailure(statusCode: 409, code: receipt.errorCode ?? "COMMAND_REJECTED",
                                                   message: "已查到后端拒绝发送的回执。")
                    }
                    guard receipt.matchesSend(requestID: record.id, sessionID: record.sessionID),
                          receipt.status == "accepted", let id = receipt.messageId, !id.isEmpty else {
                        throw LoopbackSubmissionError.awaitingConfirmation
                    }
                    let data = try JSONEncoder().encode(["messageId": id])
                    try await outbox.remove(record.id)
                    return (data, HTTPURLResponse(url: baseURL, statusCode: 200, httpVersion: nil, headerFields: nil)!)
                }
            } catch let failure as ClientServiceFailure where confirmed && failure.statusCode == 404 && failure.code == "COMMAND_NOT_FOUND" {
                current.submissionStartedAt = nil
            }
        }
        if current.submissionStartedAt == nil, record.sessionSyncVersion == 1 {
            guard let synchronizedSend else { throw LoopbackSubmissionError.awaitingConfirmation }
            do {
                let submission = current
                let acceptedID = try await synchronizedSend(submission, messageID) {
                    var submitting = submission
                    submitting.submissionStartedAt = Date()
                    try await outbox.save(submitting)
                }
                let data = try JSONEncoder().encode(["messageId": acceptedID])
                try await outbox.remove(record.id)
                return (data, HTTPURLResponse(url: baseURL, statusCode: 202, httpVersion: nil, headerFields: nil)!)
            } catch {
                var rejected = try await outbox.record(id: record.id) ?? record
                rejected.reject(error, stage: "提交消息")
                try await outbox.save(rejected)
                throw (error as? MessageDeliveryFailure)?.cause ?? error
            }
        }
        guard record.voices.isEmpty, record.files.isEmpty, !ClientWorkspaceScope.isScoped(record.displaySessionID) else {
            throw LoopbackSubmissionError.awaitingConfirmation
        }
        func readOriginalReceipt() async throws -> (Data, URLResponse, Bool) {
            var receipt = URLRequest(url: baseURL.appending(path: "sessions/\(record.sessionID)/messages/\(messageID)/receipt"))
            receipt.timeoutInterval = 10
            let (data, response) = try await transport(receipt)
            guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
            let body = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
            let accepted = http.statusCode == 200 && body?["accepted"] as? Bool == true
                && body?["messageId"] as? String == messageID && body?["sessionId"] as? String == record.sessionID
            if accepted {
                try await outbox.remove(record.id)
                removeStagedImages(record)
            }
            let missing = http.statusCode == 404 && body?["code"] as? String == "MESSAGE_NOT_RECEIVED"
            guard accepted || missing else {
                if http.statusCode >= 400 { throw BackendTransport.serviceFailure(data, status: http.statusCode) }
                throw ClientConnectionError.invalidResponse
            }
            return (data, response, missing)
        }
        var submitted = false
        var stage = "查询发送回执"
        do {
            if current.submissionStartedAt != nil || !fresh {
                let (data, response, missing) = try await readOriginalReceipt()
                if (response as? HTTPURLResponse)?.statusCode == 200 { return (data, response) }
                guard missing, current.submissionStartedAt == nil || confirmed else {
                    throw LoopbackSubmissionError.awaitingConfirmation
                }
            }
            stage = "导入附件"
            let outgoing = try await importingImages(record, request: request, baseURL: baseURL)
            stage = "保存发送状态"
            current.submissionStartedAt = Date()
            try await outbox.save(current)
            submitted = true
            stage = "提交消息"
            let result = try await transport(outgoing)
            guard let received = result.1 as? HTTPURLResponse else { throw ClientConnectionError.invalidResponse }
            if (200..<300).contains(received.statusCode) {
                try await outbox.remove(record.id)
                removeStagedImages(record)
            } else {
                let failure = BackendTransport.serviceFailure(result.0, status: received.statusCode)
                guard (400..<500).contains(received.statusCode), ![408,429].contains(received.statusCode) else { throw failure }
                var rejected = record
                rejected.reject(failure, stage: stage)
                try await outbox.save(rejected)
            }
            return result
        } catch let failure as LoopbackImageImportFailure {
            var rejected = record
            rejected.reject(ClientConnectionError.httpStatus(failure.status), stage: stage)
            try await outbox.save(rejected)
            if failure.permanent { throw failure }
            throw LoopbackSubmissionError.awaitingConfirmation
        } catch {
            if submitted, let (data, response, _) = try? await readOriginalReceipt(),
               (response as? HTTPURLResponse)?.statusCode == 200 {
                return (data, response)
            }
            if var rejected = try await outbox.record(id: record.id), rejected.state == .waiting {
                rejected.reject(error, stage: stage)
                try await outbox.save(rejected)
            }
            throw LoopbackSubmissionError.awaitingConfirmation
        }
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
            let digest = SHA256.hash(data: image.data).map { String(format: "%02x", $0) }.joined()
            upload.httpBody = try JSONSerialization.data(withJSONObject: [
                "sourcePath": source.path, "preserveOriginal": false, "importId": importID,
                "sha256": digest
            ])
            let data: Data, response: URLResponse
            do {
                (data, response) = try await transport(upload)
            } catch let error as URLError where error.code == .networkConnectionLost {
                // The host persists the import receipt with the file under the
                // same importId and digest. Never retry a message POST here.
                try Task.checkCancellation()
                (data, response) = try await transport(upload)
            }
            guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
            guard (200..<300).contains(http.statusCode) else {
                throw LoopbackImageImportFailure(status: http.statusCode)
            }
            let body = try JSONSerialization.jsonObject(with: data) as? [String: Any]
            let reference = body?["image"] as? [String: Any] ?? body
            guard let reference, let path = reference["managedPath"] as? String, !path.isEmpty else { throw URLError(.cannotParseResponse) }
            let imported = try JSONDecoder().decode(ClientImportedImage.self, from: JSONSerialization.data(withJSONObject: reference))
            let pin = try imported.validatedPin()
            guard pin == nil || pin?.contentHash == digest else { throw URLError(.cannotDecodeContentData) }
            var safe: [String: Any] = ["managedPath": path]
            safe["pixelWidth"] = imported.pixelWidth
            safe["pixelHeight"] = imported.pixelHeight
            safe["artifactId"] = pin?.artifactId
            safe["referenceId"] = pin?.referenceId
            safe["version"] = pin?.version
            safe["contentHash"] = pin?.contentHash
            references.append(safe)
        }
        payload["images"] = references
        var outgoing = request
        outgoing.httpBody = try JSONSerialization.data(withJSONObject: payload)
        return outgoing
    }
    private func stagingDirectory(_ record: ReliableOutgoingMessage) -> URL {
        ClientStoragePaths.temporaryDirectory.appendingPathComponent("CorptieMessageImages", isDirectory: true)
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
