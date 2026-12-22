import Foundation

public struct ClientChildDelivery: Decodable, Sendable, Identifiable {
    public struct Artifact: Codable, Sendable, Equatable, Identifiable {
        public let artifactId: String
        public let title: String
        public let version: Int
        public var contentHash: String? = nil
        public var referenceId: String? = nil
        public var id: String { "\(artifactId)@\(version)" }
        public var focus: ClientResourceFocus { .init(id: artifactId, version: version, hash: contentHash, referenceId: referenceId) }
    }
    public struct GitReceipt: Decodable, Sendable {
        public let headOid: String
        public let targetBranch: String?
    }
    public struct MessageBlocker: Decodable, Sendable {
        public let messageId: String
        public let status: String
        public let attempts: Int
        public let receiptPending: Bool
    }
    public var messageBlocker: MessageBlocker? = nil
    public var purpose: String? = nil
    public var deliveredGit: GitReceipt? = nil
    public let operationId: String
    public var logicalSessionId: String? = nil
    public let workerSessionId: String
    public let parentWorkerSessionId: String
    public let title: String
    public let state: String
    public let phase: String
    public let errorMessage: String?
    public var errorCode: String? = nil
    public var preservableStartupId: String? = nil
    public var gitJobId: String? = nil
    public let canRetry: Bool
    public var withdrawalVersion: String? = nil
    public var cleanupPending: Bool? = nil
    public let artifacts: [Artifact]
    public var id: String { operationId }
}
public struct ClientChildDeliveryPage: Decodable, Sendable {
    public let items: [ClientChildDelivery]
    public let nextCursor: String?
}
public struct ClientChildDeliveryStatus: Decodable, Sendable {
    public var logicalSessionId: String? = nil
    public let workerSessionId: String
    public let title: String
    public var parentLogicalSessionId: String? = nil
    public let parentWorkerSessionId: String?
    public let operation: ClientChildDelivery?
    public var retryReviewId: String? = nil
    public var canPreviewArtifacts: Bool? = nil

    func checked(for child: String?) throws -> Self {
        guard workerSessionId == child, logicalSessionId == nil || logicalSessionId == child,
              parentLogicalSessionId == nil || parentLogicalSessionId == parentWorkerSessionId,
              parentWorkerSessionId != child else { throw ClientConnectionError.invalidResponse }
        if let operation {
            guard operation.workerSessionId == child, operation.parentWorkerSessionId == parentWorkerSessionId,
                  operation.logicalSessionId == nil || operation.logicalSessionId == child else {
                throw ClientConnectionError.invalidResponse
            }
        }
        return self
    }

    public init(workerSessionId: String,title: String,parentWorkerSessionId: String?,operation: ClientChildDelivery?, logicalSessionId: String? = nil, parentLogicalSessionId: String? = nil) {
        self.workerSessionId=workerSessionId; self.title=title; self.parentWorkerSessionId=parentWorkerSessionId; self.operation=operation
        self.logicalSessionId=logicalSessionId; self.parentLogicalSessionId=parentLogicalSessionId
    }
}
public struct ClientChildArtifactPreview: Decodable, Sendable {
    public let counts: [String: Int]
    public let deliverables: [ClientChildDelivery.Artifact]
}
public struct ClientChildCompletionIntent: Codable, Sendable {
    public let intentToken: String
    public let requestId: String
    public var logicalSessionId: String? = nil
    public let workerSessionId: String
}

public struct ClientReclamationHistory: Decodable, Sendable {
    public struct Item: Decodable, Sendable, Identifiable {
        public var logicalSessionId: String? = nil
        public let workerSessionId: String
        public var createId: String? = nil
        public var createUpdatedAt: String? = nil
        public var amendmentId: String? = nil
        public var amendmentUpdatedAt: String? = nil
        public var amendmentPreview: String? = nil
        public let title: String
        public let disposition: String
        public let operationId: String?
        public let requestId: String?
        public let gitJobId: String?
        public let mailboxId: String?
        public let reason: String?
        public var id: String { workerSessionId }
    }
    public let items: [Item]
    public let nextCursor: String?
}

extension ClientWorkerSessionHierarchyAPI {
    public func reclamationHistory(logicalSessionID: String?, cursor: String? = nil) async throws -> ClientReclamationHistory {
        var query = [URLQueryItem(name:"preview",value:"history")]
        if let cursor { query.append(.init(name:"cursor",value:cursor)) }
        return try await deliveryRequest(path:ClientSessionOwnershipContract.path(logicalSessionID, operation:"child-deliveries", paired:false),query:query)
    }
    public enum PendingChildAction: String, Sendable {
        case retryCreation = "retry_creation"
        case cancelAmendment = "cancel_amendment"
    }

    public func resolvePendingChildRequest(logicalSessionID: String?, action: PendingChildAction,
                                           dispatchID: String, updatedAt: String) async throws {
        struct Receipt: Decodable { let dispatchId: String }
        let result: Receipt = try await deliveryRequest(path: ClientSessionOwnershipContract.path(logicalSessionID,
            operation: "child-deliveries", paired: false), body: JSONEncoder().encode([
                "action": action.rawValue, "dispatchId": dispatchID, "updatedAt": updatedAt]))
        guard result.dispatchId == dispatchID else { throw ClientConnectionError.invalidResponse }
    }

    public func reconcileHistory(logicalSessionID:String?,requestIDs:[String]) async throws -> [String] {
        struct Request: Encodable { let action: String; let requestIds:[String] }
        struct Response: Decodable {
            struct Item: Decodable { let id:String; let handled:Bool; let reason:String? }
            let results:[Item]
        }
        let result:Response = try await deliveryRequest(path:ClientSessionOwnershipContract.path(logicalSessionID, operation:"child-deliveries", paired:false),
            body:JSONEncoder().encode(Request(action:"reconcile_history",requestIds:requestIDs)))
        return result.results.filter { !$0.handled }.map { [$0.id,$0.reason].compactMap { $0 }.joined(separator:" · ") }
    }
    public func retryReview(logicalSessionID: String?,dispatchID: String) async throws {
        struct Receipt: Decodable { let workerSessionId: String }
        let result: Receipt = try await deliveryRequest(path:ClientSessionOwnershipContract.path(logicalSessionID, operation:"child-delivery", paired:false),
            body:JSONEncoder().encode(["action":"retry_review","dispatchId":dispatchID]))
        guard result.workerSessionId == logicalSessionID else { throw ClientConnectionError.invalidResponse }
    }
    public func reclaimFromHistory(logicalSessionID: String?,parentLogicalSessionID:String?) async throws {
        struct Receipt: Decodable { let workerSessionId: String }
        let result: Receipt = try await deliveryRequest(path:ClientSessionOwnershipContract.path(logicalSessionID, operation:"child-delivery", paired:false),
            body:JSONEncoder().encode(["action":"request_reclamation","parentLogicalSessionId":try ClientSessionOwnershipContract.requireLogicalID(parentLogicalSessionID)]))
        guard result.workerSessionId == logicalSessionID else { throw ClientConnectionError.invalidResponse }
    }
    public func childArtifactPreview(logicalSessionID: String?) async throws -> ClientChildArtifactPreview {
        try await deliveryRequest(path: ClientSessionOwnershipContract.path(logicalSessionID, operation:"child-delivery", paired:false), query: [.init(name: "preview", value: "artifacts")])
    }
    public func childDelivery(logicalSessionID: String?) async throws -> ClientChildDeliveryStatus {
        let result: ClientChildDeliveryStatus = try await deliveryRequest(
            path: ClientSessionOwnershipContract.path(logicalSessionID, operation: "child-delivery", paired: false))
        return try result.checked(for: logicalSessionID)
    }
    public func childDeliveries(logicalSessionID: String?, cursor: String? = nil) async throws -> ClientChildDeliveryPage {
        let page: ClientChildDeliveryPage = try await deliveryRequest(
            path: ClientSessionOwnershipContract.path(logicalSessionID, operation: "child-deliveries", paired: false),
            query: cursor.map { [URLQueryItem(name: "cursor", value: $0)] } ?? [])
        guard page.items.allSatisfy({ $0.parentWorkerSessionId == logicalSessionID && $0.workerSessionId != logicalSessionID
            && ($0.logicalSessionId == nil || $0.logicalSessionId == $0.workerSessionId) }) else {
            throw ClientConnectionError.invalidResponse
        }
        return page
    }
    public func withdrawChildReclamation(_ delivery: ClientChildDelivery) async throws -> ClientChildDelivery {
        guard let version = delivery.withdrawalVersion else { throw ClientConnectionError.invalidResponse }
        return try await deliveryRequest(path: ["child-deliveries", delivery.operationId, "withdraw"],
            body: JSONEncoder().encode(["withdrawalVersion": version]))
    }
    public func retryChildDelivery(operationID: String) async throws -> ClientChildDelivery {
        try await deliveryRequest(path:["child-deliveries",operationID,"retry"],body:Data("{}".utf8))
    }
    public func prepareChildAcceptance(logicalSessionID: String?, workerSessionID: String, title: String, requestID: String) async throws -> ClientChildCompletionIntent {
        struct Body: Encodable {
            let requestId: String; let interactionId: String; let uiSurface = "child_delivery_confirmation"
            let displayedWorkerSessionId: String; let displayedTaskTitle: String
        }
        guard workerSessionID == logicalSessionID else { throw ClientConnectionError.invalidResponse }
        let intent: ClientChildCompletionIntent = try await deliveryRequest(path:ClientSessionOwnershipContract.path(logicalSessionID, operation:"child-acceptance-intents", paired:false),body:JSONEncoder().encode(
            Body(requestId:requestID,interactionId:requestID,displayedWorkerSessionId:workerSessionID,displayedTaskTitle:title)))
        guard intent.requestId == requestID, !intent.intentToken.isEmpty, intent.logicalSessionId == (try ClientSessionOwnershipContract.requireLogicalID(logicalSessionID)), intent.workerSessionId == workerSessionID else {
            throw ClientConnectionError.invalidResponse
        }
        return intent
    }
    public func acceptChild(_ intent: ClientChildCompletionIntent) async throws -> ClientChildDelivery {
        struct Body: Encodable { let intentToken: String; let requestId: String; let idempotencyKey: String }
        struct Envelope: Decodable { let childDelivery: ClientChildDelivery }
        guard intent.logicalSessionId == intent.workerSessionId, !intent.intentToken.isEmpty else {
            throw ClientConnectionError.invalidResponse
        }
        let result: Envelope = try await deliveryRequest(path:ClientSessionOwnershipContract.path(intent.logicalSessionId, operation:"child-acceptance-confirmations", paired:false),body:JSONEncoder().encode(
            Body(intentToken:intent.intentToken,requestId:intent.requestId,idempotencyKey:"child-acceptance:\(intent.requestId)")))
        guard result.childDelivery.workerSessionId == intent.workerSessionId,
              result.childDelivery.parentWorkerSessionId != intent.workerSessionId,
              result.childDelivery.logicalSessionId == nil || result.childDelivery.logicalSessionId == intent.workerSessionId else { throw ClientConnectionError.invalidResponse }
        return result.childDelivery
    }
}
