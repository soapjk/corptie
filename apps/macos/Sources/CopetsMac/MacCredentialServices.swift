import Foundation
import Security
import CorptieClientSecurity
import CorptieClientCore

@MainActor
enum MacCredentialServices {
    static let store = MacAppCredentialStore(directory: CorptieAppEnvironment.credentialDirectory,
                                            environmentId: CorptieAppEnvironment.credentialEnvironmentID)
    static let loopbackMessageSender = LoopbackMessageSender(
        directory: CorptieAppEnvironment.credentialDirectory.deletingLastPathComponent()
            .appendingPathComponent("LoopbackMessageOutbox", isDirectory: true),
        credentialStore: store, synchronizedSend: { record, messageID, beforeSubmission in
            struct Body: Decodable { let text: String; let mentions: [ClientDraftMention]?; let images: [ClientImportedImage]? }
            var stage = "decodeDraft"
            do {
                let body = try JSONDecoder().decode(Body.self, from: Data(record.text.utf8))
                stage = "authenticate"
                let transport = try await DesktopSessionSync.transport(for: record.displaySessionID)
                let api = ClientSessionAPI(transport: transport)
                stage = "resolveManagedImages"
                var images: [ClientDraftImage] = []
                var pins: [ClientMessageImageResource.Pin?] = []
                for image in body.images ?? [] {
                    let pin = try image.validatedPin()
                    guard let resource = try await api.image(sessionId: record.sessionID, managedPath: image.managedPath, pin: pin) else {
                        throw ClientServiceFailure(statusCode: 404, code: "IMAGE_NOT_FOUND")
                    }
                    pins.append(pin)
                    let name = pin == nil ? URL(fileURLWithPath: image.managedPath).lastPathComponent : "image"
                    images.append(ClientDraftImage(fileName: name, data: resource.data))
                }
                pins.append(contentsOf: repeatElement(nil, count: record.images.count))
                images.append(contentsOf: record.images)
                stage = "submit"
                let receipt = try await api.sendSynchronized(using: DesktopSessionSync.client(for: record.displaySessionID),
                    sessionID: record.sessionID, commandID: record.id, messageID: messageID, createdAt: record.createdAt,
                    text: body.text, images: images, mentions: body.mentions ?? [], voices: record.voices, imagePins: pins,
                    retryRejectedAt: record.retryRejectedAt, beforeSubmission: beforeSubmission)
                stage = "validateReceipt"
                guard let id = receipt.messageId else { throw ClientConnectionError.invalidResponse }
                return id
            } catch {
                ClientFailureDiagnostics.log(error, operation: "desktop.send.\(stage) request=\(record.id)", sessionID: record.sessionID)
                let label = switch stage {
                case "decodeDraft": "读取待发消息"
                case "authenticate": "验证后端连接"
                case "resolveManagedImages": "读取图片附件"
                case "validateReceipt": "验证发送回执"
                default: "提交消息"
                }
                throw MessageDeliveryFailure(error, stage: label, requestID: record.id)
            }
        }, synchronizedReceipt: { record in
            let transport = try await DesktopSessionSync.transport(for: record.displaySessionID)
            return try await ClientSessionAPI(transport: transport).synchronizedReceipt(commandID: record.id)
        }
    )
    static var legacyRecoveryDirectories: [URL] {
        // Development must never inspect or import production recovery data.
        let root = CorptieAppEnvironment.credentialDirectory.deletingLastPathComponent()
        return ["DetailActionRecovery", "MessageOutbox", "TimelineCache"].map {
            root.appendingPathComponent($0, isDirectory: true)
        }
    }
    /// Invoked only by the explicit migration button. No function Object() { [native code] }/startup I/O.
    static func importLegacyCacheKey() async throws {
        guard CorptieAppEnvironment.canManageProductionBackend else { throw LocalCredentialError.unavailable }
        let data = try await Task.detached {
            let query: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
                kSecAttrService as String: "com.corptie.client.message-outbox",
                kSecAttrAccount as String: "encryption-v1", kSecReturnData as String: true,
                kSecMatchLimit as String: kSecMatchLimitOne]
            var result: CFTypeRef?
            guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess,
                  let data = result as? Data, data.count == 32 else { throw LocalCredentialError.migrationRequired }
            return data
        }.value
        try await store.importCacheKey(data, purposes: ["detail-action-recovery", "message-outbox", "timeline-cache"])
    }
}
