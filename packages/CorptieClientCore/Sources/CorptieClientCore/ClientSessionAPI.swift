import Foundation
import CryptoKit

public struct ClientMessage: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public let turnId: String?
    public var clientMessageId: String? = nil
    public let type: String
    public var text: String
    public internal(set) var status: String?
    public let createdAt: String?
    public var executionBlock: ClientExecutionBlock? = nil
    public internal(set) var userMessageStatus: String?
    public let queuePosition: Int?
    public let deletionAvailable: Bool?
    public var withdrawalAvailable: Bool? = nil
    public var withdrawn: Bool? = nil
    public private(set) var audio: [ClientVoiceAttachment]? = nil
    public var receiptWaitOperationId: String? = nil
    public private(set) var queuedMessageOperationId: String? = nil
    private enum CachedQueueKeys: CodingKey { case queuedMessageTaskId, receiptWaitTaskId }
    public var cancellableQueuedMessageOperationID: String? {
        guard type == "userMessage", ["queued","paused"].contains(userMessageStatus ?? ""),
              let queuedMessageOperationId, !queuedMessageOperationId.isEmpty else { return nil }
        return queuedMessageOperationId
    }
    /// Additive timeline presentation fields. Older backends may omit them.
    public internal(set) var turnStatus: String?
    public let title: String?
    public let presentationRole: String?
    public let presentationText: String?
    public let sourceType: String?
    public let localVisibility: String?
    public internal(set) var processingError: String?
    public let collaborationDirection: String?
    public let collaborationSenderAgentId: String?
    public let collaborationSenderName: String?
    public let collaborationRecipientAgentId: String?
    public let collaborationRecipientName: String?
    public let collaborationInitiatorSessionId: String?
    public let collaborationInitiatorSessionTitle: String?
    public let collaborationInitiatorSessionKind: String?
    public let collaborationRecipientSessionId: String?
    public let collaborationRecipientSessionTitle: String?
    public let collaborationRecipientSessionKind: String?
    public let collaborationSourceProjectId: String?
    public let collaborationSourceProjectName: String?
    public let collaborationTargetProjectId: String?
    public let collaborationTargetProjectName: String?
    public let collaborationSourceWorkerSessionId: String?
    public let collaborationTargetWorkerSessionId: String?
    public let collaborationRelation: String?
    public let collaborationRouteStatus: String?
    public let collaborationRoutingVersion: Int?
    public let collaborationRequestTitle: String?
    public let collaborationMessageKind: String?
    public let collaborationProcessingStatus: String?
    public let collaborationConfirmationId: String?
    public let collaborationConfirmationStatus: String?
    public let collaborationAuthorizationKind: String?
    public let collaborationChannelId: String?
    public var automationId: String? = nil
    public let automationName: String?
    public var automationReceipt: ConversationAutomationReceipt? = nil
    public var messageOrigin: String? = nil
    public var automationRunId: String? = nil
    public var automationRunStatus: String? = nil
    public var automationRunError: String? = nil
    public var automationTriggerType: String? = nil
    public var automationScheduleType: String? = nil
    public var automationIntervalSeconds: Double? = nil
    public var automationConditionCheckIntervalSeconds: Double? = nil
    public var automationProcessPollIntervalSeconds: Double? = nil
    public let automationEventType: String?
    public let automationEventOccurredAt: String?
    public let automationRunAt: String?
    public let automationNextRunAt: String?
    public let automationExpiresAt: String?
    public let systemEventKind: String?
    public let systemEventReason: String?
    public let systemEventSource: String?
    public var executionTurn: ConversationExecutionTurn? = nil
    public var processStartedAt: String?
    public var processEndedAt: String?
    /// Managed attachments (additive; older backends omit them). Bytes come from `ClientSessionAPI.image`.
    public let images: [ClientMessageImage]
    public var rawMetadataJSON: String? = nil
    public var replyAssociation: ConversationMessageReply? = nil
    public var coordinationEvent: ConversationCoordinationEvent? = nil
    public var messageHandlers: [MessageHandler]? = nil
    public var coordinationProgress: ClientCoordinationProgress? = nil
    public let executionPlan: ConversationExecutionPlan?
    public var subagentActivity: ConversationSubagentActivity? = nil
    public let toolExecution: ConversationToolExecution?
    public let changeSet: ConversationChangeSet?
    public let interaction: MessageInteraction?
    public let userInput: ConversationUserInput?
    public let options: [ClientApprovalOption]?

    enum CodingKeys: String, CodingKey {
        case clientMessageId, withdrawn, executionBlock, audio
        case id, turnId, type, text, status, createdAt, userMessageStatus, queuePosition, receiptWaitOperationId, queuedMessageOperationId, deletionAvailable, withdrawalAvailable
        case turnStatus, title, presentationRole, presentationText, sourceType, localVisibility, processingError
        case collaborationDirection, collaborationSenderAgentId, collaborationSenderName
        case collaborationRecipientAgentId, collaborationRecipientName
        case collaborationInitiatorSessionId, collaborationInitiatorSessionTitle, collaborationInitiatorSessionKind
        case collaborationRecipientSessionId, collaborationRecipientSessionTitle, collaborationRecipientSessionKind
        case collaborationSourceProjectId, collaborationSourceProjectName, collaborationTargetProjectId, collaborationTargetProjectName
        case collaborationSourceWorkerSessionId, collaborationTargetWorkerSessionId, collaborationRelation, collaborationRouteStatus
        case collaborationRoutingVersion, collaborationRequestTitle, collaborationMessageKind
        case collaborationProcessingStatus, collaborationConfirmationId, collaborationConfirmationStatus
        case collaborationAuthorizationKind, collaborationChannelId
        case automationId, automationName, automationReceipt, automationEventType, automationEventOccurredAt, automationRunAt, automationNextRunAt
        case messageOrigin, automationRunId, automationRunStatus, automationRunError
        case automationTriggerType, automationScheduleType, automationIntervalSeconds, automationConditionCheckIntervalSeconds, automationProcessPollIntervalSeconds
        case automationExpiresAt, systemEventKind, systemEventReason, systemEventSource
        case executionTurn, subagentActivity, rawMetadataJSON, replyAssociation, messageHandlers, coordinationEvent, coordinationProgress, processStartedAt, processEndedAt, images, executionPlan, toolExecution, changeSet, userInput, interaction, options
    }
    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        messageHandlers = try? container.decodeIfPresent([MessageHandler].self, forKey: .messageHandlers)
        coordinationProgress = try? container.decodeIfPresent(ClientCoordinationProgress.self, forKey: .coordinationProgress)
        rawMetadataJSON = try? container.decodeIfPresent(String.self, forKey: .rawMetadataJSON)
        coordinationEvent = (try? container.decodeIfPresent(ConversationCoordinationEvent.self, forKey: .coordinationEvent)) ?? ConversationCoordinationEvent(rawMetadataJSON: rawMetadataJSON)
        replyAssociation = ConversationMessageReply(rawMetadataJSON: rawMetadataJSON)
            ?? (try? container.decodeIfPresent(ConversationMessageReply.self, forKey: .replyAssociation))
        id = try container.decode(String.self, forKey: .id)
        turnId = try container.decodeIfPresent(String.self, forKey: .turnId)
        clientMessageId = try container.decodeIfPresent(String.self, forKey: .clientMessageId)
        type = try container.decode(String.self, forKey: .type)
        text = try container.decode(String.self, forKey: .text)
        status = try container.decodeIfPresent(String.self, forKey: .status)
        createdAt = try container.decodeIfPresent(String.self, forKey: .createdAt)
        executionBlock = try container.decodeIfPresent(ClientExecutionBlock.self, forKey: .executionBlock)
        userMessageStatus = try container.decodeIfPresent(String.self, forKey: .userMessageStatus)
        queuePosition = try container.decodeIfPresent(Int.self, forKey: .queuePosition)
        withdrawalAvailable = try container.decodeIfPresent(Bool.self, forKey: .withdrawalAvailable)
        deletionAvailable = try container.decodeIfPresent(Bool.self, forKey: .deletionAvailable)
        withdrawn = try container.decodeIfPresent(Bool.self, forKey: .withdrawn)
        if type == "userMessage", withdrawn != true {
            if let clips = try? container.decode([ClientVoiceAttachment].self, forKey: .audio),
               (1...8).contains(clips.count) { audio = clips }
        }
        receiptWaitOperationId = try container.decodeIfPresent(String.self, forKey: .receiptWaitOperationId)
        queuedMessageOperationId = try container.decodeIfPresent(String.self, forKey: .queuedMessageOperationId)
        // Historical message caches predate the queue rename. An explicit
        // null in a live projection must always retire the cached action.
        if type == "userMessage", !container.contains(.queuedMessageOperationId),
           !container.contains(.receiptWaitOperationId) {
            let cached = try decoder.container(keyedBy: CachedQueueKeys.self)
            queuedMessageOperationId = try cached.decodeIfPresent(String.self, forKey: .queuedMessageTaskId)
            receiptWaitOperationId = try cached.decodeIfPresent(String.self, forKey: .receiptWaitTaskId)
        }
        turnStatus = try container.decodeIfPresent(String.self, forKey: .turnStatus)
        title = try container.decodeIfPresent(String.self, forKey: .title)
        presentationRole = try container.decodeIfPresent(String.self, forKey: .presentationRole)
        presentationText = try container.decodeIfPresent(String.self, forKey: .presentationText)
        sourceType = try container.decodeIfPresent(String.self, forKey: .sourceType)
        localVisibility = try container.decodeIfPresent(String.self, forKey: .localVisibility)
        processingError = try container.decodeIfPresent(String.self, forKey: .processingError)
        collaborationDirection = try container.decodeIfPresent(String.self, forKey: .collaborationDirection)
        collaborationSenderAgentId = try container.decodeIfPresent(String.self, forKey: .collaborationSenderAgentId)
        collaborationSenderName = try container.decodeIfPresent(String.self, forKey: .collaborationSenderName)
        collaborationRecipientAgentId = try container.decodeIfPresent(String.self, forKey: .collaborationRecipientAgentId)
        collaborationRecipientName = try container.decodeIfPresent(String.self, forKey: .collaborationRecipientName)
        collaborationInitiatorSessionId = try container.decodeIfPresent(String.self, forKey: .collaborationInitiatorSessionId)
        collaborationInitiatorSessionTitle = try container.decodeIfPresent(String.self, forKey: .collaborationInitiatorSessionTitle)
        collaborationInitiatorSessionKind = try container.decodeIfPresent(String.self, forKey: .collaborationInitiatorSessionKind)
        collaborationRecipientSessionId = try container.decodeIfPresent(String.self, forKey: .collaborationRecipientSessionId)
        collaborationRecipientSessionTitle = try container.decodeIfPresent(String.self, forKey: .collaborationRecipientSessionTitle)
        collaborationRecipientSessionKind = try container.decodeIfPresent(String.self, forKey: .collaborationRecipientSessionKind)
        collaborationSourceProjectId = try container.decodeIfPresent(String.self, forKey: .collaborationSourceProjectId)
        collaborationSourceProjectName = try container.decodeIfPresent(String.self, forKey: .collaborationSourceProjectName)
        collaborationTargetProjectId = try container.decodeIfPresent(String.self, forKey: .collaborationTargetProjectId)
        collaborationTargetProjectName = try container.decodeIfPresent(String.self, forKey: .collaborationTargetProjectName)
        collaborationSourceWorkerSessionId = try container.decodeIfPresent(String.self, forKey: .collaborationSourceWorkerSessionId)
        collaborationTargetWorkerSessionId = try container.decodeIfPresent(String.self, forKey: .collaborationTargetWorkerSessionId)
        collaborationRelation = try container.decodeIfPresent(String.self, forKey: .collaborationRelation)
        collaborationRouteStatus = try container.decodeIfPresent(String.self, forKey: .collaborationRouteStatus)
        collaborationRoutingVersion = try container.decodeIfPresent(Int.self, forKey: .collaborationRoutingVersion)
        collaborationRequestTitle = try container.decodeIfPresent(String.self, forKey: .collaborationRequestTitle)
        collaborationMessageKind = try container.decodeIfPresent(String.self, forKey: .collaborationMessageKind)
        collaborationProcessingStatus = try container.decodeIfPresent(String.self, forKey: .collaborationProcessingStatus)
        collaborationConfirmationId = try container.decodeIfPresent(String.self, forKey: .collaborationConfirmationId)
        collaborationConfirmationStatus = try container.decodeIfPresent(String.self, forKey: .collaborationConfirmationStatus)
        collaborationAuthorizationKind = try container.decodeIfPresent(String.self, forKey: .collaborationAuthorizationKind)
        collaborationChannelId = try container.decodeIfPresent(String.self, forKey: .collaborationChannelId)
        automationId = try container.decodeIfPresent(String.self, forKey: .automationId)
        automationName = try container.decodeIfPresent(String.self, forKey: .automationName)
        if type == "automationEvent" {
            automationReceipt = try container.decodeIfPresent(ConversationAutomationReceipt.self, forKey: .automationReceipt)
        }
        messageOrigin = try container.decodeIfPresent(String.self, forKey: .messageOrigin)
        automationRunId = try container.decodeIfPresent(String.self, forKey: .automationRunId)
        automationRunStatus = try container.decodeIfPresent(String.self, forKey: .automationRunStatus)
        automationRunError = try container.decodeIfPresent(String.self, forKey: .automationRunError)
        automationTriggerType = try container.decodeIfPresent(String.self, forKey: .automationTriggerType)
        automationScheduleType = try container.decodeIfPresent(String.self, forKey: .automationScheduleType)
        automationIntervalSeconds = try container.decodeIfPresent(Double.self, forKey: .automationIntervalSeconds)
        automationConditionCheckIntervalSeconds = try container.decodeIfPresent(Double.self, forKey: .automationConditionCheckIntervalSeconds)
        automationProcessPollIntervalSeconds = try container.decodeIfPresent(Double.self, forKey: .automationProcessPollIntervalSeconds)
        automationEventType = try container.decodeIfPresent(String.self, forKey: .automationEventType)
        automationEventOccurredAt = try container.decodeIfPresent(String.self, forKey: .automationEventOccurredAt)
        automationRunAt = try container.decodeIfPresent(String.self, forKey: .automationRunAt)
        automationNextRunAt = try container.decodeIfPresent(String.self, forKey: .automationNextRunAt)
        automationExpiresAt = try container.decodeIfPresent(String.self, forKey: .automationExpiresAt)
        systemEventKind = try container.decodeIfPresent(String.self, forKey: .systemEventKind)
        systemEventReason = try container.decodeIfPresent(String.self, forKey: .systemEventReason)
        systemEventSource = try container.decodeIfPresent(String.self, forKey: .systemEventSource)
        executionTurn = try container.decodeIfPresent(ConversationExecutionTurn.self, forKey: .executionTurn)
        processStartedAt = try container.decodeIfPresent(String.self, forKey: .processStartedAt)
        processEndedAt = try container.decodeIfPresent(String.self, forKey: .processEndedAt)
        images = try container.decodeIfPresent([ClientMessageImage].self, forKey: .images) ?? []
        executionPlan = try? container.decodeIfPresent(ConversationExecutionPlan.self, forKey: .executionPlan)
        subagentActivity = try? container.decodeIfPresent(ConversationSubagentActivity.self, forKey: .subagentActivity)
        toolExecution = try? container.decodeIfPresent(ConversationToolExecution.self, forKey: .toolExecution)
        changeSet = try? container.decodeIfPresent(ConversationChangeSet.self, forKey: .changeSet)
        interaction = try container.decodeIfPresent(MessageInteraction.self, forKey: .interaction)
        userInput = try? container.decodeIfPresent(ConversationUserInput.self, forKey: .userInput)
        options = try? container.decodeIfPresent([ClientApprovalOption].self, forKey: .options)
    }

    public init(id: String, text: String, submissionState: ConversationProcessState? = nil, createdAt: String? = nil,
                processingError: String? = nil) {
        self.id = id; self.text = text; type = "userMessage"
        turnId = submissionState == nil ? nil : "delivery:local:" + id
        status = nil; self.createdAt = createdAt; queuePosition = nil
        switch submissionState {
        case .sending, .waiting: userMessageStatus = "queued"
        case .confirmingDelivery:
            userMessageStatus = "preparing"
            executionBlock = ClientExecutionBlock(code: "PROVIDER_RECEIPT_PENDING", kind: "waiting",
                message: "正在确认投递结果", instructionId: nil, sessionId: nil)
        case .running: userMessageStatus = "processing"
        case .completed: userMessageStatus = "consumed"
        case .failed: userMessageStatus = "failed"
        case .cancelled: userMessageStatus = "cancelled"
        case nil: userMessageStatus = nil
        }
        queuedMessageOperationId = nil; deletionAvailable = nil
        turnStatus = nil; title = nil; presentationRole = nil; presentationText = nil
        sourceType = submissionState == .sending ? "local_submission" : nil; localVisibility = nil; self.processingError = processingError
        collaborationDirection = nil; collaborationSenderAgentId = nil; collaborationSenderName = nil
        collaborationRecipientAgentId = nil; collaborationRecipientName = nil
        collaborationInitiatorSessionId = nil; collaborationInitiatorSessionTitle = nil; collaborationInitiatorSessionKind = nil
        collaborationRecipientSessionId = nil; collaborationRecipientSessionTitle = nil; collaborationRecipientSessionKind = nil
        collaborationSourceProjectId = nil; collaborationSourceProjectName = nil; collaborationTargetProjectId = nil; collaborationTargetProjectName = nil
        collaborationSourceWorkerSessionId = nil; collaborationTargetWorkerSessionId = nil; collaborationRelation = nil; collaborationRouteStatus = nil
        collaborationRoutingVersion = nil; collaborationRequestTitle = nil; collaborationMessageKind = nil
        collaborationProcessingStatus = nil; collaborationConfirmationId = nil; collaborationConfirmationStatus = nil
        collaborationAuthorizationKind = nil; collaborationChannelId = nil
        automationName = nil; automationEventType = nil; automationEventOccurredAt = nil; automationRunAt = nil
        automationNextRunAt = nil; automationExpiresAt = nil; systemEventKind = nil; systemEventReason = nil; systemEventSource = nil
        processStartedAt = nil; processEndedAt = nil; images = []; executionPlan = nil; toolExecution = nil; changeSet = nil; userInput = nil; interaction = nil; options = nil
    }
    public init(commandMessageID: String, result: ClientConversationCommandResult) {
        id = commandMessageID; text = result.text; type = "commandExecution"
        turnId = commandMessageID; status = "completed"; createdAt = nil
        userMessageStatus = nil; queuePosition = nil; queuedMessageOperationId = nil; deletionAvailable = nil
        turnStatus = nil; title = nil; presentationRole = nil; presentationText = nil
        sourceType = nil; localVisibility = nil; processingError = nil
        collaborationDirection = nil; collaborationSenderAgentId = nil; collaborationSenderName = nil
        collaborationRecipientAgentId = nil; collaborationRecipientName = nil
        collaborationInitiatorSessionId = nil; collaborationInitiatorSessionTitle = nil; collaborationInitiatorSessionKind = nil
        collaborationRecipientSessionId = nil; collaborationRecipientSessionTitle = nil; collaborationRecipientSessionKind = nil
        collaborationSourceProjectId = nil; collaborationSourceProjectName = nil; collaborationTargetProjectId = nil; collaborationTargetProjectName = nil
        collaborationSourceWorkerSessionId = nil; collaborationTargetWorkerSessionId = nil; collaborationRelation = nil; collaborationRouteStatus = nil
        collaborationRoutingVersion = nil; collaborationRequestTitle = nil; collaborationMessageKind = nil
        collaborationProcessingStatus = nil; collaborationConfirmationId = nil; collaborationConfirmationStatus = nil
        collaborationAuthorizationKind = nil; collaborationChannelId = nil
        automationName = nil; automationEventType = nil; automationEventOccurredAt = nil; automationRunAt = nil
        automationNextRunAt = nil; automationExpiresAt = nil; systemEventKind = nil; systemEventReason = nil; systemEventSource = nil
        processStartedAt = nil; processEndedAt = nil; images = []; executionPlan = nil; toolExecution = nil; changeSet = nil; userInput = nil; interaction = nil; options = nil
    }
}
public struct ClientApprovalOption: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let label: String
    public let role: String?
    public let selected: Bool?

    public init(id: String, label: String, role: String?, selected: Bool?) {
        self.id = id
        self.label = label
        self.role = role
        self.selected = selected
    }
}

public struct ClientApprovalResponse: Decodable, Sendable {
    public let schemaVersion: Int
    public let sessionId: String
    public let itemId: String
    public let status: String
}
public struct ClientCollaborationConfirmationResponse: Decodable, Sendable {
    public let schemaVersion: Int
    public let sessionId: String
    public let itemId: String
    public let status: String
}
public struct ClientUserInputResponse: Decodable, Sendable {
    public let schemaVersion: Int
    public let sessionId: String
    public let itemId: String
    /// Submitted means transport acknowledgement, not Provider execution.
    public let status: String
}
/// One managed attachment of a message. `managedPath` is an opaque host token, never a device path.
public struct ClientMessageImage: Codable, Sendable, Equatable, Identifiable {
    public var id: String { managedPath }
    public let managedPath: String
    public let fileName: String?
    public let mimeType: String?
    public let byteLength: Int?
    public var pixelWidth: Int? = nil
    public var pixelHeight: Int? = nil
    public var referenceId: String? = nil
    public var artifactId: String? = nil
    public var version: Int? = nil
    public var contentHash: String? = nil
    public var geometry: MessageImageGeometry? { .init(pixelWidth: pixelWidth, pixelHeight: pixelHeight) }
}
extension ClientMessage: ConversationExecutionItem, ConversationAutomationItem {
    public var timelineReplyToMessageID: String? { replyAssociation?.replyToMessageId }
    public var timelineLegacyMessageStatus: String? { status }
    public var timelineIsLocalSubmission: Bool { sourceType == "local_submission" }
    public var timelineIsWithdrawn: Bool { withdrawn == true }
    public var timelineHasImages: Bool { !images.isEmpty }
    public var timelineMessageOrigin: String? { messageOrigin }
    public var executionTitle: String { title ?? "" }
    public var timelineTurnID: String { turnId ?? "" }
    public var timelineTurnStatus: String { turnStatus ?? "" }
}

public struct ClientMessagePage: Decodable, Sendable {
    public let schemaVersion: Int
    public let sessionId: String
    public let items: [ClientMessage]
    public let authoritativeItemIds: [String]?
    public let supplementalItemIds: [String]?
    public let hasEarlier: Bool
    public let nextBefore: String?
    public let revision: Int?
}
public struct SessionChannelConfirmationReceipt: Codable, Sendable {
    public let requestId: String
    public let status: String
}

public struct ClientCommandReceipt: Decodable, Sendable {
    public let schemaVersion: Int
    public let requestId: String
    public let sessionId: String
    public let kind: String
    /// accepted is queue acceptance, not model completion. unknown must not be auto-replayed.
    public let status: String
    public let errorCode: String?
    public let updatedAt: String
    public let messageId: String?
    public var confirmation: SessionChannelConfirmationReceipt? = nil
    public let commandResult: ClientConversationCommandResult?
    public let taskResult: ClientWorkerSessionCreationResult?
    public let workerSessionResult: ClientWorkerSessionCreationResult?
    public let entityResult: ClientEntityCommandResult?

    /// Match the original wire envelope. An ambiguous receipt cannot supply a delivery target.
    public var creationResult: ClientWorkerSessionCreationResult? {
        switch kind {
        case "create_worker_session" where taskResult == nil: return workerSessionResult
        case "create_task" where workerSessionResult == nil: return taskResult
        default: return nil
        }
    }

    /// Pending management commands retain their original local journal keys.
    public var journalKind: String {
        let prefix = "worker_session_"
        guard kind.hasPrefix(prefix),
              let command = ClientWorkerSessionCommand(rawValue: String(kind.dropFirst(prefix.count))) else { return kind }
        return command.kind
    }

    public func matchesWorkerSessionCreation(_ input: ClientWorkerSessionCreation, sourceSessionID: String) -> Bool {
        guard schemaVersion == 1, requestId == input.requestId, sessionId == sourceSessionID,
              kind == "create_task" || kind == "create_worker_session" else { return false }
        if (taskResult != nil || workerSessionResult != nil) && creationResult == nil { return false }
        // A direct project receipt may arrive via POST, a later lookup, or a pushed event.
        if sourceSessionID.isEmpty, status == "completed" {
            return completedWorkerSession(in: input.projectId) != nil
        }
        return true
    }

    public func completedWorkerSession(in projectID: String) -> ClientWorkerSessionCreationResult? {
        guard status == "completed", let taskResult = creationResult, taskResult.projectId == projectID,
              (try? ClientSessionOwnershipContract.requireLogicalID(taskResult.workerSessionId)) != nil,
              !taskResult.sessionId.isEmpty else { return nil }
        return taskResult
    }

    public func matchesSend(requestID: String, sessionID: String) -> Bool {
        schemaVersion == 1 && kind == "send" && requestId == requestID && sessionId == sessionID
    }
}
public struct ClientSessionCapabilities: Decodable, Sendable {
    public let providerId: String?
    public let logicalSessionId: String?
    public struct ExecutionWait: Decodable, Equatable, Sendable {
        public let reason: String
        public let jobId: String
        public let worktreeId: String
        public let message: String
    }
    public let executionWait: ExecutionWait?
    public let cancelQueuedMessage: Bool?
    public let messageQueue: Bool?
    public let deleteUnreceivedMessage: Bool?
    public struct ImageUploads: Decodable, Sendable {
        public let version: Int
        public let maximumImages: Int
        public let maximumBytes: Int
        public let chunkBytes: Int
        public let maximumAgeSeconds: Int
    }
    public struct ReliableMessages: Decodable, Sendable {
        public let version: Int
        public let maximumAgeSeconds: Int
        public let messageIdentityVersion: Int?
    }
    public struct Action: Decodable, Equatable, Sendable {
        public let available: Bool
        public let reason: String?
        public let retryable: Bool?
    }
    /// Optional on older hosts. Only the authenticated target can advertise its controls.
    public struct Workspace: Decodable, Equatable, Sendable {
        public struct Provider: Decodable, Equatable, Sendable {
            public let id: String
            public let name: String
            public let available: Bool
            public let capabilities: [String]
        }
        public let providers: [Provider]
        public let roleId: String?
        public let roleName: String?
        public let switchProvider: Action
        public let providerSwitchInFlight: Bool?
        public let prepareExecution: Action?
        public let approve: Action?
        public let workerSessionId: String?
        public let superAgentEnabled: Bool?
        public let superAgentRevision: Int?
    }
    public let workspace: Workspace?
    public let routingVersion: Int?
    public private(set) var sandbox: String?
    public private(set) var approvalPolicy: String?
    public var permissionChoice: ComposerPermissionChoice? {
        guard let sandbox, let approvalPolicy else { return nil }
        return .init(sandbox: sandbox, approval: approvalPolicy)
    }

    public mutating func acceptPermissions(_ choice: ComposerPermissionChoice) {
        sandbox = choice.sandbox
        approvalPolicy = choice.approval
    }
    public let schemaVersion: Int
    public let sessionId: String
    public let readMessages: Bool
    public let send: Action
    public let stop: Action
    public let modelCatalogScope: String?
    public let fork: Action?
    public let switchModel: Action?
    public let switchReasoning: Action?
    public let switchServiceTier: Action?
    public let composer: Bool?
    public let sendImages: Bool?
    public let sendFiles: Bool?
    public let sendAudio: Bool?
    public let imageUploads: ImageUploads?
    public let sendMentions: Bool?
    public let reliableMessages: ReliableMessages?
    public let scheduleMessage: Bool?
    public let createTask: Action?
    public let taskStartupRecovery: Action?
    public let collaborationConfirmation: Action?
    public private(set) var currentModel: String?
    public private(set) var currentReasoningLevel: String?
    public private(set) var currentServiceTier: String?

    /// Shared catalog reads combine this session snapshot with reusable model metadata.
    public mutating func acceptComposerSelection(_ result: ClientComposerConfiguration) {
        guard result.sessionId == sessionId, result.modelCatalogScope == modelCatalogScope else { return }
        currentModel = result.currentModel
        currentReasoningLevel = result.currentReasoningLevel
        currentServiceTier = result.currentServiceTier
    }

    /// Host readiness of the Session ("ready" / "not_ready"); absent on older hosts.
    public let readiness: String?
    /// Present only while `readiness == "not_ready"`.
    public let notReadyReason: ClientSessionNotReadyReason?
    /// Async Session preparation support, absent on older hosts.
    public let preparation: Bool?
}

/// Why the host reports a Session as not ready; codes mirror the desktop `SessionNotReadyReason`.
public struct ClientSessionNotReadyReason: Decodable, Equatable, Sendable {
    public let code: String
    public let message: String
    public let retryable: Bool?
    public init(code: String, message: String, retryable: Bool? = nil) {
        self.code = code; self.message = message; self.retryable = retryable
    }
}

/// Read-only usage projection of one Session (context window plus provider rate limits).
public struct ClientSessionUsage: Decodable, Equatable, Sendable {
    public struct Route: Decodable, Equatable, Sendable {
        public let providerId: String
        public let modelId: String?
        public let bindingId: String?
        public let routingVersion: Int?
        public init(providerId: String, modelId: String?, bindingId: String?, routingVersion: Int?) {
            self.providerId = providerId; self.modelId = modelId
            self.bindingId = bindingId; self.routingVersion = routingVersion
        }
    }
    public struct Context: Decodable, Equatable, Sendable {
        public var displayValues: (used: Double, window: Double, percent: Double)? {
            ClientHostContextUsage(usedTokens: usedTokens.map(Double.init), contextWindow: contextWindow.map(Double.init),
                remainingTokens: remainingTokens.map(Double.init), usedPercent: usedPercent).displayValues
        }

        public let usedTokens: Int?
        public let contextWindow: Int?
        public let remainingTokens: Int?
        public let usedPercent: Double?
        public init(usedTokens: Int?, contextWindow: Int?, remainingTokens: Int?, usedPercent: Double?) {
            self.usedTokens = usedTokens; self.contextWindow = contextWindow
            self.remainingTokens = remainingTokens; self.usedPercent = usedPercent
        }
    }
    public struct Window: Decodable, Equatable, Sendable {
        public let usedPercent: Double?
        public let windowDurationMins: Int?
        public let resetsAt: Double?
        public init(usedPercent: Double?, windowDurationMins: Int?, resetsAt: Double?) {
            self.usedPercent = usedPercent; self.windowDurationMins = windowDurationMins; self.resetsAt = resetsAt
        }
    }
    public struct RateLimit: Decodable, Equatable, Sendable {
        public let limitId: String?
        public let limitName: String?
        public let primary: Window?
        public let secondary: Window?
        public init(limitId: String?, limitName: String?, primary: Window?, secondary: Window?) {
            self.limitId = limitId; self.limitName = limitName; self.primary = primary; self.secondary = secondary
        }
    }
    public struct Account: Decodable, Equatable, Sendable {
        public let accountScope: String?
        public let available: Bool?
        public let provider: String?
        public let model: String?
        public let rateLimits: RateLimit?
        public let rateLimitsByLimitId: [String: RateLimit]?
        public let rateLimitResetCredits: RateLimitResetCredits?
        public init(available: Bool?, provider: String?, model: String?, rateLimits: RateLimit?, rateLimitsByLimitId: [String: RateLimit]?, rateLimitResetCredits: RateLimitResetCredits? = nil, accountScope: String? = nil) {
            self.accountScope = accountScope
            self.available = available; self.provider = provider; self.model = model
            self.rateLimits = rateLimits; self.rateLimitsByLimitId = rateLimitsByLimitId
            self.rateLimitResetCredits = rateLimitResetCredits
        }
    }
    public struct RateLimitResetCredits: Decodable, Equatable, Sendable {
        public let availableCount: Int?
        public let credits: [RateLimitResetCredit]?
    }
    public struct RateLimitResetCredit: Decodable, Equatable, Sendable {
        public let id: String?
        public let resetType: String?
        public let status: String?
        public let grantedAt: Double?
        public let expiresAt: Double?
        public let title: String?
        public let description: String?
    }
    public let schemaVersion: Int
    public let sessionId: String
    /// Authoritative active Binding identity. Account usage is valid only when
    /// its provider/model matches this route.
    public let route: Route?
    public let accountFresh: Bool?
    public let context: Context?
    public let account: Account?
    public init(schemaVersion: Int = 1, sessionId: String, route: Route? = nil,
                context: Context?, account: Account?, accountFresh: Bool? = nil) {
        self.schemaVersion = schemaVersion; self.sessionId = sessionId; self.accountFresh = accountFresh
        self.route = route; self.context = context; self.account = account
    }
}

public struct ClientMessageSchedule: Encodable, Sendable {
    public let runAt: String
    public let expiresAt: String?
    public let intervalSeconds: Int?
    public init(runAt: Date, expiresAt: Date? = nil, intervalSeconds: Int? = nil) {
        self.runAt = runAt.ISO8601Format()
        self.expiresAt = expiresAt?.ISO8601Format()
        self.intervalSeconds = intervalSeconds
    }
}

/// Opaque, immutable upload bytes. Only the display name crosses the device boundary.
public struct ClientDraftFile: Codable, Equatable, Sendable {
    public let fileName: String
    public let data: Data

    public init(fileName: String, data: Data) {
        self.fileName = fileName
        self.data = data
    }
}

public struct ClientDraftImage: Codable, Sendable, Identifiable {
    public let id: UUID
    public let fileName: String
    public let data: Data
    public init(fileName: String, data: Data) { id = UUID(); self.fileName = fileName; self.data = data }
    enum CodingKeys: String, CodingKey { case fileName, dataBase64 }
    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let encoded = try container.decode(String.self, forKey: .dataBase64)
        guard let data = Data(base64Encoded: encoded) else {
            throw DecodingError.dataCorruptedError(forKey: .dataBase64, in: container, debugDescription: "Invalid image")
        }
        self.init(fileName: try container.decode(String.self, forKey: .fileName), data: data)
    }
    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(fileName, forKey: .fileName)
        try container.encode(data.base64EncodedString(), forKey: .dataBase64)
    }
}
public struct ClientDraftMention: Codable, Equatable, Sendable, Identifiable {
    public var id: String { targetType + ":" + targetId }
    public let targetType: String
    public let targetId: String
    public let displayName: String
    public init(targetType: String, targetId: String, displayName: String) {
        self.targetType = targetType; self.targetId = targetId; self.displayName = displayName
    }
}

public struct ClientComposerConfiguration: Decodable, Sendable {
    public struct Model: Decodable, Sendable, Identifiable {
        public let id: String
        public let name: String
        public let reasoningLevels: [String]
        public let defaultReasoningLevel: String?
        public let audioInput: Bool?
        public let serviceTiers: [ClientModelServiceTier]?
    }
    public let modelCatalogScope: String?
    public var providerId: String? = nil
    public var routingVersion: Int? = nil
    public let defaultModel: String?
    public let defaultReasoningLevel: String?
    public let schemaVersion: Int
    public let sessionId: String
    public let currentModel: String?
    public let currentReasoningLevel: String?
    public let currentServiceTier: String?
    public let models: [Model]
    public let switchModel: ClientSessionCapabilities.Action
    public let switchReasoning: ClientSessionCapabilities.Action
    public let switchServiceTier: ClientSessionCapabilities.Action?

    public var fastMode: ComposerServiceTier? {
        guard let action = switchServiceTier else { return nil }
        return ComposerServiceTier(tiers: models.first { $0.id == currentModel }?.serviceTiers,
            current: currentServiceTier, available: action.available, reason: action.reason)
    }
}

struct UsageReadKey: Hashable, Sendable {
    let sessionID: String
    let freshAccount: Bool
}

/// No automatic retry. Persist requestId before sending and reuse it to query/retry the same intent.
public struct ClientSessionAPI: Sendable {
    /// Matches the existing durable device-command message identity on the server.
    public static func messageID(deviceID: String, requestID: String) -> String {
        "client:" + SHA256.hash(data: Data("\(deviceID):\(requestID)".utf8)).map { String(format: "%02x", $0) }.joined()
    }
    private struct Version: Decodable { let schemaVersion: Int }
    let transport: BackendTransport
    public init(transport: BackendTransport) { self.transport = transport }
    public enum LocalControl: Sendable {
        case disconnect, reconnect, resume, restart
    }

    public func localControl(_ action: LocalControl, sessionID: String) async throws -> (Data, HTTPURLResponse) {
        guard transport.endpoint.isLoopback else { throw ClientConnectionError.outsideEndpoint }
        let path: [String]
        var body: [String: Any] = [:]
        switch action {
        case .disconnect: path = ["actions", "disconnect"]
        case .reconnect: path = ["actions", "reconnect"]
        case .resume: path = ["actions", "resume"]
        case .restart:
            path = ["restart"]
            body["idempotencyKey"] = "session-restart:" + UUID().uuidString.lowercased()
        }
        var request = try transport.endpoint.request(path: ["sessions", sessionID] + path)
        request.httpMethod = "POST"
        if !body.isEmpty {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONSerialization.data(withJSONObject: body)
        }
        return try await transport.httpResponse(for: request)
    }

    public func warmLocalSession(_ sessionID: String) async throws {
        guard transport.endpoint.isLoopback else { throw ClientConnectionError.outsideEndpoint }
        var request = try transport.endpoint.request(path: ["sessions", sessionID, "actions", "warm-message"])
        request.httpMethod = "POST"
        _ = try await transport.data(for: request)
    }

    public func withdrawMessage(sessionID: String, messageID: String) async throws {
        struct Receipt: Decodable { let messageId: String; let status: String }
        var request = try transport.endpoint.request(path: ["client", "v1", "sessions", sessionID, "messages", messageID, "withdraw"])
        request.httpMethod = "POST"
        let result: Receipt = try await read(request)
        guard result.messageId == messageID, result.status == "withdrawn" else { throw ClientConnectionError.invalidResponse }
    }

    public func withdrawnMessage(sessionID: String, messageID: String) async throws -> (text: String, images: [ClientImportedImage]) {
        struct Content: Decodable { let messageId: String; let text: String; let images: [ClientImportedImage] }
        let request = try transport.endpoint.request(path: ["client", "v1", "sessions", sessionID, "messages", messageID, "withdrawn"])
        let result: Content = try await read(request)
        guard result.messageId == messageID else { throw ClientConnectionError.invalidResponse }
        return (result.text, result.images)
    }

    public enum TurnChangesAction: String, Sendable { case review, undo }

    public func performTurnChanges(_ action: TurnChangesAction, sessionID: String, turnID: String, version: Int) async throws -> String {
        struct Receipt: Decodable { let turnId: String; let action: String; let tool: String? }
        let request = try postRequest(path: ["client", "v1", "sessions", sessionID, "turns", turnID, "changes", action.rawValue],
                                      body: ["expectedRoutingVersion": version])
        let result: Receipt = try await read(request)
        guard result.turnId == turnID, result.action == action.rawValue else { throw ClientConnectionError.invalidResponse }
        return result.tool ?? action.rawValue
    }

    public func messages(sessionId: String, before: String? = nil) async throws -> ClientMessagePage {
        let query = [URLQueryItem(name: "limit", value: "40")] + (before.map { [URLQueryItem(name: "before", value: $0)] } ?? [])
        let request = try transport.endpoint.request(path: ["client", "v1", "sessions", sessionId, "messages"], query: query)
        // Message window v2 adds authoritative/supplemental identities. Other
        // API routes retain their own v1 contract.
        return try await read(request, supportedVersions: [1, 2])
    }
    /// Explicit history navigation: one bounded window, never a latest-page merge.
    public func messages(sessionId: String, around messageID: String) async throws -> ClientMessagePage {
        guard !messageID.isEmpty else { throw ClientConnectionError.invalidResponse }
        let request = try transport.endpoint.request(path: ["client", "v1", "sessions", sessionId, "messages"],
            query: [URLQueryItem(name: "around", value: messageID)])
        let page: ClientMessagePage = try await read(request, supportedVersions: [1, 2])
        guard page.items.count <= 31, Set(page.items.map(\.id)).count == page.items.count,
              page.items.contains(where: { $0.id == messageID }) else { throw ClientConnectionError.invalidResponse }
        return page
    }
    public func capabilities(sessionId: String, includeWorkspace: Bool = false) async throws -> ClientSessionCapabilities {
        var request = try transport.endpoint.request(path: ["client", "v1", "sessions", sessionId, "capabilities"])
        if includeWorkspace {
            guard transport.workspaceScope != nil || transport.endpoint.isLoopback else { throw ClientConnectionError.outsideEndpoint }
            request.setValue("application/json; profile=corptie-workspace-session", forHTTPHeaderField: "Accept")
        }
        return try await read(request)
    }
    /// Called only on explicit microphone activation. Old hosts and models
    /// without a declared audio modality must not start recording.
    public func voiceInputModel(sessionId: String) async throws -> String? {
        let available = try await capabilities(sessionId: sessionId)
        guard available.send.available, available.sendAudio == true, available.imageUploads != nil,
              available.reliableMessages?.messageIdentityVersion == 2 else { return nil }
        let config = try await composer(sessionId: sessionId)
        guard config.sessionId == available.sessionId, let model = config.currentModel,
              config.models.contains(where: { $0.id == model && $0.audioInput == true }) else { return nil }
        return model
    }

    public func messageQueue(sessionId: String, after: String? = nil) async throws -> ClientMessageQueuePage {
        let query = after.map { [URLQueryItem(name: "after", value: $0)] } ?? []
        let request = try transport.endpoint.request(path: ["client", "v1", "sessions", sessionId, "message-queue"], query: query)
        let page: ClientMessageQueuePage = try await read(request)
        if let after, page.next == after { throw ClientConnectionError.invalidResponse }
        return page
    }

    public func setMessageQueuePaused(sessionId: String, paused: Bool, generation: Int) async throws -> ClientMessageQueueSummary {
        struct Control: Encodable { let paused: Bool; let generation: Int }
        var request = try transport.endpoint.request(path: ["client", "v1", "sessions", sessionId, "message-queue"])
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(Control(paused: paused, generation: generation))
        let result: ClientMessageQueueSummary = try await read(request)
        guard result.paused == paused else { throw ClientConnectionError.invalidResponse }
        return try result.validated()
    }

    public func cancelQueuedMessage(sessionId: String, operationId: String, endReceiptWait: Bool = false) async throws {
        struct Result: Decodable { let schemaVersion: Int; let status: String }
        var request = try transport.endpoint.request(path: ["client", "v1", "sessions", sessionId, "cancel-queued-message"])
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(endReceiptWait ? ["operationId": operationId, "action": "end-receipt-wait"] : ["operationId": operationId])
        let result: Result = try await read(request)
        guard result.status == (endReceiptWait ? "wait-ended" : "cancelled") else { throw ClientConnectionError.invalidResponse }
    }
    public func deleteUnreceivedMessage(sessionId: String, messageId: String) async throws {
        struct Result: Decodable { let schemaVersion: Int; let messageId: String; let status: String }
        var request = try transport.endpoint.request(path: ["client", "v1", "sessions", sessionId, "messages", messageId])
        request.httpMethod = "DELETE"
        let result: Result = try await read(request)
        guard result.status == "deleted", result.messageId == messageId else { throw ClientConnectionError.invalidResponse }
    }
//     public func userMessageNavigation(sessionId: String, cursor: String? = nil, direction: String = "older") async throws -> ClientUserMessageNavigationPage {
//         let query = [URLQueryItem(name: "direction", value: direction)]
//             + (cursor.map { [URLQueryItem(name: "cursor", value: $0)] } ?? [])
//         let value: ClientUserMessageNavigationPage = try await read(transport.endpoint.request(
//             path: ["client", "v1", "sessions", sessionId, "user-message-navigation"], query: query))
//         return try value.validated()
//     }
    public func quickMessages(sessionId: String) async throws -> ClientQuickMessageRecommendations {
        var request = try transport.endpoint.request(path: ["client", "v1", "sessions", sessionId, "quick-messages"])
        request.timeoutInterval = 8
        do {
            let result: ClientQuickMessageRecommendations = try await read(request)
            return try result.validated()
        } catch let failure as ClientServiceFailure where [502, 503, 504].contains(failure.statusCode) {
            throw URLError(.resourceUnavailable)
        }
    }
    /// Usage snapshot behind `messages.read`; hosts without a usage reader answer 409 `CAPABILITY_UNSUPPORTED`.
    public func usage(sessionId: String, freshAccount: Bool = false) async throws -> ClientSessionUsage {
        let query = freshAccount ? [URLQueryItem(name: "freshAccount", value: "1")] : []
        let key = UsageReadKey(sessionID: sessionId, freshAccount: freshAccount)
        return try await transport.usageReads.value(for: key) {
            try await read(transport.endpoint.request(path: ["client", "v1", "sessions", sessionId, "usage"], query: query))
        }
    }
    /// Session permissions and selections come from the current capabilities response.
    /// Only the provider catalog is reusable across sessions on this transport.
    public func presentationComposer(_ capabilities: ClientSessionCapabilities) async throws -> ClientComposerConfiguration {
        guard capabilities.composer == true, let scope = capabilities.modelCatalogScope,
              let switchModel = capabilities.switchModel, let switchReasoning = capabilities.switchReasoning else {
            return try await fetchComposer(sessionId: capabilities.sessionId)
        }
        let catalog = try await transport.modelCatalogs.catalog(scope: scope) {
            try await fetchComposer(sessionId: capabilities.sessionId)
        }
        guard let catalog else { return try await fetchComposer(sessionId: capabilities.sessionId) }
        let model = capabilities.currentModel ?? catalog.defaultModel
        let fallback = catalog.models.first { $0.id == model }?.defaultReasoningLevel
            ?? (model == catalog.defaultModel ? catalog.defaultReasoningLevel : nil)
        return ClientComposerConfiguration(modelCatalogScope: scope, defaultModel: catalog.defaultModel,
            defaultReasoningLevel: catalog.defaultReasoningLevel, schemaVersion: 1, sessionId: capabilities.sessionId,
            currentModel: model,
            currentReasoningLevel: capabilities.currentReasoningLevel ?? fallback,
            currentServiceTier: capabilities.currentServiceTier,
            models: catalog.models, switchModel: switchModel, switchReasoning: switchReasoning,
            switchServiceTier: capabilities.switchServiceTier)
    }

    public func composer(sessionId: String, update: [String: String]? = nil) async throws -> ClientComposerConfiguration {
        let result = try await fetchComposer(sessionId: sessionId, update: update)
        await transport.modelCatalogs.remember(result)
        return result
    }

    /// Settings use the logical owner on the wire and the resolved Session in the response.
    /// Reconcile only that exact pair. A failed mutation is never automatically retried.
    public func workspaceComposer(owner: String, sessionID: String, provider: String, version: Int?, browsing: Bool = false,
                                  setting: ClientHostSessionSetting? = nil) async throws -> ClientComposerConfiguration {
        guard transport.workspaceScope != nil || transport.endpoint.isLoopback else { throw ClientConnectionError.outsideEndpoint }
        let id = try ClientSessionOwnershipContract.requireLogicalID(owner)
        guard let version else {
            throw ClientServiceFailure(statusCode: 409, code: "SESSION_OWNERSHIP_UPGRADE_REQUIRED",
                                       message: "主机未提供会话路由版本，请更新主机后重试。")
        }
        var fields = [String: ClientInspectorValue]()
        switch setting {
        case .model(let model): fields["model"] = .string(model)
        case .reasoning(let level): fields["reasoningLevel"] = .string(level)
        case .serviceTier(let tier): fields["serviceTier"] = .string(tier)
        case .permissions: throw ClientConnectionError.invalidResponse
        case nil: break
        }
        let result: ClientComposerConfiguration
        if browsing {
            guard fields.isEmpty else { throw ClientConnectionError.invalidResponse }
            result = try await read(transport.endpoint.request(path: ["client", "v1", "sessions", id, "composer"],
                query: [.init(name: "providerId", value: provider)]))
        } else if fields.isEmpty {
            result = try await fetchComposer(sessionId: id)
        } else {
            fields["expectedRoutingVersion"] = .number(Double(version))
            result = try await read(postRequest(path: ["client", "v1", "sessions", id, "composer"], body: fields))
        }
        guard result.sessionId == sessionID, result.routingVersion == version,
              result.providerId == provider else {
            throw ClientConnectionError.invalidResponse
        }
        if !browsing { await transport.modelCatalogs.remember(result) }
        return result
    }

    public enum ProviderSwitchStatus: String, Decodable, Sendable { case committed, waitingForTurn }
    private struct WorkspaceUpdate: Decodable {
        let logicalSessionId: String
        let sessionId: String
        let routingVersion: Int
        let providerId: String?
        let status: ProviderSwitchStatus?
    }

    private func sessionUpdate(owner: String, sessionID: String, version: Int,
                               fields: [String: ClientInspectorValue]) async throws -> WorkspaceUpdate {
        let id = try ClientSessionOwnershipContract.requireLogicalID(owner)
        var fields = fields
        fields["expectedRoutingVersion"] = .number(Double(version))
        let result: WorkspaceUpdate = try await read(postRequest(path: ["client", "v1", "sessions", id, "composer"], body: fields))
        guard result.logicalSessionId == id, result.sessionId == sessionID, result.routingVersion == version else {
            throw ClientConnectionError.invalidResponse
        }
        return result
    }

    public func switchWorkspaceProvider(owner: String, sessionID: String, version: Int,
                                        to provider: String) async throws -> ProviderSwitchStatus {
        guard transport.workspaceScope != nil || transport.endpoint.isLoopback else { throw ClientConnectionError.outsideEndpoint }
        let result = try await sessionUpdate(owner: owner, sessionID: sessionID, version: version,
            fields: ["switchProvider": .object(["providerId": .string(provider), "confirmed": .bool(true)])])
        guard result.providerId == provider, let status = result.status else { throw ClientConnectionError.invalidResponse }
        return status
    }

    public func setSessionPermissions(_ choice: ComposerPermissionChoice, owner: String, sessionID: String, version: Int) async throws {
        _ = try await sessionUpdate(owner: owner, sessionID: sessionID, version: version, fields: [
            "permissions": .object(["sandbox": .string(choice.sandbox), "approvalPolicy": .string(choice.approval)])
        ])
    }

    private func fetchComposer(sessionId: String, update: [String: String]? = nil) async throws -> ClientComposerConfiguration {
        var request = try transport.endpoint.request(path: ["client", "v1", "sessions", sessionId, "composer"])
        if let update {
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONEncoder().encode(update)
        }
        return try await read(request)
    }
    public func reconcileOrDeliver(sessionId: String, requestId: String, createdAt: String, text: String,
        images: [ClientDraftImage] = [], mentions: [ClientDraftMention] = [], previousAttempts: Int,
        onProgress: (@Sendable (String) async -> Void)? = nil) async throws -> ClientCommandReceipt {
        if previousAttempts > 0 {
            let existing = try await receipt(requestId: requestId)
            guard existing.matchesSend(requestID: requestId, sessionID: sessionId),
                  existing.status != "accepted" || existing.messageId?.isEmpty == false
            else { throw ClientConnectionError.invalidResponse }
            return existing
        }
        if !images.isEmpty {
            return try await uploadAndDeliver(sessionId: sessionId, requestId: requestId, createdAt: createdAt,
                text: text, images: images, mentions: mentions, onProgress: onProgress)
        }
        return try await deliver(sessionId: sessionId, requestId: requestId, createdAt: createdAt,
            text: text, images: images, mentions: mentions)
    }

    public func synchronizedReceipt(commandID: String) async throws -> ClientCommandReceipt {
        try await read(transport.endpoint.request(path: ["client", "v1", "commands", commandID],
            query: [URLQueryItem(name: "protocol", value: "session-sync-v1")]))
    }

    public func receipt(requestId: String) async throws -> ClientCommandReceipt {
        try await read(transport.endpoint.request(path: ["client", "v1", "commands", requestId]))
    }
    public func commandCatalog(sessionId: String) async throws -> ClientConversationCommandCatalog {
        try await read(transport.endpoint.request(path: ["client", "v1", "sessions", sessionId, "conversation-commands"]))
    }
    public func conversationCommand(sessionId: String, requestId: String,
                                    command: ClientConversationCommand, confirmed: Bool = false) async throws -> ClientCommandReceipt {
        struct Body: Encodable {
            let requestId: String
            let name: String
            let arguments: String
            let confirmed: Bool
        }
        return try await self.command(sessionId: sessionId, route: "conversation-commands",
            body: Body(requestId: requestId, name: command.name, arguments: command.arguments, confirmed: confirmed))
    }
    public func send(sessionId: String, requestId: String, text: String,
                     images: [ClientDraftImage] = [], mentions: [ClientDraftMention] = [],
                     schedule: ClientMessageSchedule? = nil) async throws -> ClientCommandReceipt {
        struct Message: Encodable {
            let requestId: String
            let text: String
            let images: [ClientDraftImage]?
            let mentions: [ClientDraftMention]?
            let schedule: ClientMessageSchedule?
        }
        return try await command(sessionId: sessionId, route: "messages", body: Message(requestId: requestId,
            text: text, images: images.isEmpty ? nil : images, mentions: mentions.isEmpty ? nil : mentions, schedule: schedule))
    }
    public func stop(sessionId: String, requestId: String) async throws -> ClientCommandReceipt {
        try await command(sessionId: sessionId, route: "stop", body: ["requestId": requestId])
    }
    public func deliver(sessionId: String, requestId: String, createdAt: String, text: String,
                        images: [ClientDraftImage] = [], mentions: [ClientDraftMention] = [],
                        imageUploadIds: [String] = []) async throws -> ClientCommandReceipt {
        struct Body: Encodable {
            let schemaVersion = 1
            let requestId: String
            let createdAt: String
            let text: String
            let images: [ClientDraftImage]?
            let imageUploadIds: [String]?
            let mentions: [ClientDraftMention]?
        }
        return try await command(sessionId: sessionId, route: "message-deliveries", body: Body(
            requestId: requestId, createdAt: createdAt, text: text,
            images: images.isEmpty ? nil : images, imageUploadIds: imageUploadIds.isEmpty ? nil : imageUploadIds,
            mentions: mentions.isEmpty ? nil : mentions))
    }

    private struct ImageUploadStatus: Decodable {
        let schemaVersion: Int
        let uploadId: String
        let offset: Int
        let byteLength: Int
        let sha256: String
    }
    private func uploadAndDeliver(sessionId: String, requestId: String, createdAt: String, text: String,
        images: [ClientDraftImage], mentions: [ClientDraftMention],
        onProgress: (@Sendable (String) async -> Void)?) async throws -> ClientCommandReceipt {
        let ids = try await uploadAttachments(sessionId: sessionId, requestId: requestId, images: images, onProgress: onProgress).map(\.id)
        return try await deliver(sessionId: sessionId, requestId: requestId, createdAt: createdAt,
            text: text, mentions: mentions, imageUploadIds: ids)
    }

    static func imagePinParameters(_ pins: [ClientMessageImageResource.Pin?],
                                   images: [ClientDraftImage]) throws -> ClientInspectorValue? {
        guard !pins.isEmpty else { return nil }
        guard pins.count == images.count else { throw ClientConnectionError.invalidResponse }
        guard pins.contains(where: { $0 != nil }) else { return nil }
        return .array(try pins.enumerated().map { index, pin -> ClientInspectorValue in
            guard let pin else { return .null }
            let (artifact, reference, version, hash) = try pin.validated()
            try ClientAttachmentIntegrity.verify(images[index].data, hash: hash)
            return .object(["artifactId": .string(artifact), "referenceId": .string(reference),
                            "version": .number(Double(version)), "contentHash": .string(hash)])
        })
    }

    public func sendSynchronized(using client: SessionSyncClient, sessionID: String, commandID: String,
                                 messageID: String, createdAt: String, text: String, images: [ClientDraftImage],
                                 mentions: [ClientDraftMention], voices: [ClientVoiceClip] = [], files: [ClientDraftFile] = [],
                                 imagePins: [ClientMessageImageResource.Pin?] = [],
                                 retryRejectedAt: String? = nil, onProgress: (@Sendable (String) async -> Void)? = nil,
                                 beforeSubmission: @Sendable () async throws -> Void)
        async throws -> ClientCommandReceipt {
        if let first = voices.first, !voices.allSatisfy({ $0.model == first.model }) {
            throw ClientServiceFailure(statusCode: 400, code: "INVALID_AUDIO")
        }
        let pins = try Self.imagePinParameters(imagePins, images: images)
        var params: [String: ClientInspectorValue] = ["createdAt": .string(createdAt)]
        if let retryRejectedAt { params["retryRejectedAt"] = .string(retryRejectedAt) }
        if !mentions.isEmpty {
            params["mentions"] = .array(mentions.map { .object(["targetType": .string($0.targetType),
                "targetId": .string($0.targetId), "displayName": .string($0.displayName)]) })
        }
        if let pins { params["imagePins"] = pins }
        if !voices.isEmpty || !images.isEmpty || !files.isEmpty {
            let uploads = try await uploadAttachments(sessionId: sessionID, requestId: commandID,
                images: images, voices: voices, files: files, onProgress: onProgress)
            if !images.isEmpty {
                params["imageUploadIds"] = .array(uploads.prefix(images.count).map { .string($0.id) })
            }
            if !voices.isEmpty {
                params["audioUpload"] = .array(zip(voices, uploads.dropFirst(images.count)).map { clip, upload in
                    .object(["uploadId": .string(upload.id), "sha256": .string(upload.sha), "model": .string(clip.model)])
                })
            }
            if !files.isEmpty {
                params["fileUploads"] = .array(zip(files, uploads.suffix(files.count)).map { file, upload in
                    .object(["uploadId": .string(upload.id), "sha256": .string(upload.sha), "fileName": .string(file.fileName)])
                })
            }
        }
        try Task.checkCancellation()
        try await beforeSubmission()
        let draft = SessionSyncDraft(text: text, clientMessageID: messageID, parameters: params)
        try Task.checkCancellation()
        do {
            let receipt = try await client.submitMessage(draft, sessionID: sessionID, commandID: commandID)
            if receipt.status == "accepted" {
                guard let acceptedID = receipt.messageID, !acceptedID.isEmpty else { throw ClientConnectionError.invalidResponse }
                return ClientCommandReceipt(schemaVersion: 1, requestId: commandID, sessionId: sessionID, kind: "send",
                    status: "accepted", errorCode: nil, updatedAt: createdAt, messageId: acceptedID,
                    confirmation: receipt.confirmation, commandResult: nil, taskResult: nil, workerSessionResult: nil, entityResult: nil)
            }
            let error = receipt.error
            throw ClientServiceFailure(statusCode: error?.retryable == true ? 503 : 409,
                code: error?.code ?? "COMMAND_REJECTED", message: error?.message)
        } catch let lost as SessionSyncClient.SubmittedWithoutReceipt {
            // Do not start a second network wait after the command deadline. The
            // outbox can still reconcile this exact command without replaying it.
            if lost.cause.code == .timedOut {
                throw ClientServiceFailure(statusCode: 503, code: "COMMAND_OUTCOME_UNCERTAIN",
                    message: "等待发送回执超时，消息可能已送达。请先核对原消息，避免重复发送。")
            }
            let receipt: ClientCommandReceipt
            do {
                receipt = try await synchronizedReceipt(commandID: commandID)
            } catch {
                throw ClientServiceFailure(statusCode: 503, code: "COMMAND_OUTCOME_UNCERTAIN",
                    message: "未收到发送回执（\(lost.cause.errorCode)），查询回执失败。\(MessageDeliveryFailure.reason(error))")
            }
            if receipt.matchesSend(requestID: commandID, sessionID: sessionID) {
                if receipt.status == "accepted", receipt.messageId?.isEmpty == false { return receipt }
                if receipt.status == "rejected" {
                    throw ClientServiceFailure(statusCode: 409, code: receipt.errorCode ?? "COMMAND_REJECTED",
                        message: "已查到后端拒绝发送的回执。")
                }
            }
            throw ClientServiceFailure(statusCode: 503, code: "COMMAND_OUTCOME_UNCERTAIN",
                message: "未收到发送回执（\(lost.cause.errorCode)），查询结果无法确认这条消息是否送达。")
        }
    }

    // The v1 "image-uploads" endpoint stages opaque, hash-verified bytes.
    // Session Sync identifies the media type separately at admission.
    private func uploadAttachments(sessionId: String, requestId: String, images: [ClientDraftImage],
                                   voices: [ClientVoiceClip] = [], files: [ClientDraftFile] = [],
                                   onProgress: (@Sendable (String) async -> Void)?) async throws -> [(id: String, sha: String)] {
        let capability = try await capabilities(sessionId: sessionId)
        if let voice = voices.first {
            guard capability.sendAudio == true, capability.currentModel == nil || capability.currentModel == voice.model else {
                throw ClientServiceFailure(statusCode: 409, code: "AUDIO_INPUT_UNSUPPORTED",
                    message: "当前模型不支持语音输入，或发送前模型已切换。")
            }
        }
        if !images.isEmpty && capability.sendImages != true {
            throw ClientServiceFailure(statusCode: 409, code: "IMAGE_CAPABILITY_UNSUPPORTED")
        }
        if !files.isEmpty && capability.sendFiles != true {
            throw ClientServiceFailure(statusCode: 409, code: "FILE_CAPABILITY_UNSUPPORTED",
                message: "当前主机不支持文件附件，请更新主机后重试。")
        }
        guard let policy = capability.imageUploads, policy.version == 1,
              policy.chunkBytes > 0, policy.chunkBytes <= 512 * 1024,
              policy.maximumBytes > 0, policy.maximumBytes <= 20 * 1024 * 1024 else {
            throw ClientServiceFailure(statusCode: 409, code: "IMAGE_UPLOAD_REQUIRES_HOST_UPDATE")
        }
        var parts = images.enumerated().map { (id: "\(requestId)-\($0.offset)", name: $0.element.fileName, data: $0.element.data) }
        for (index, clip) in voices.enumerated() {
            parts.append((index == 0 ? "\(requestId)-audio" : "\(requestId)-audio-\(index)", "voice.wav", clip.data))
        }
        for (index, file) in files.enumerated() {
            parts.append(("\(requestId)-file-\(index)", file.fileName, file.data))
        }
        let total = parts.reduce(0) { $0 + $1.data.count }
        guard parts.count <= policy.maximumImages, parts.allSatisfy({ !$0.data.isEmpty }),
              total <= policy.maximumBytes else {
            throw ClientServiceFailure(statusCode: 413, code: "IMAGE_SIZE_LIMIT",
                message: "最多添加 8 个附件，总大小不能超过 20 MB。")
        }
        struct Begin: Encodable { let schemaVersion = 1; let uploadId: String; let fileName: String; let byteLength: Int; let sha256: String }
        struct Chunk: Encodable { let schemaVersion = 1; let offset: Int; let dataBase64: String; let sha256: String }
        func digest(_ data: Data) -> String { SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined() }
        var uploads: [(id: String, sha: String)] = []
        var completed = 0
        for part in parts {
            try Task.checkCancellation()
            let id = part.id
            let sha = digest(part.data)
            let path = ["client", "v1", "sessions", sessionId, "image-uploads"]
            var status: ImageUploadStatus = try await uploadRequest(path: path, method: "POST",
                body: Begin(uploadId: id, fileName: part.name, byteLength: part.data.count, sha256: sha))
            guard status.uploadId == id, status.sha256 == sha, status.byteLength == part.data.count,
                  status.offset >= 0, status.offset <= part.data.count else { throw ClientConnectionError.invalidResponse }
            while status.offset < part.data.count {
                try Task.checkCancellation()
                let label = files.isEmpty && voices.isEmpty ? "上传图片" : "上传附件"
                await onProgress?("\(label) \(min(100, (completed + status.offset) * 100 / max(1, total)))%")
                let start = status.offset
                let end = min(part.data.count, start + policy.chunkBytes)
                let bytes = part.data.subdata(in: start..<end)
                status = try await uploadRequest(path: path + [id], method: "PUT",
                    body: Chunk(offset: start, dataBase64: bytes.base64EncodedString(), sha256: digest(bytes)))
                guard status.uploadId == id, status.sha256 == sha, status.byteLength == part.data.count,
                      status.offset == end else { throw ClientConnectionError.invalidResponse }
            }
            completed += part.data.count
            uploads.append((id, sha))
        }
        await onProgress?(voices.isEmpty && files.isEmpty ? "图片已上传，正在提交" : "附件已上传，正在提交")
        return uploads
    }
    private func uploadRequest<Body: Encodable>(path: [String], method: String, body: Body) async throws -> ImageUploadStatus {
        var request = try transport.endpoint.request(path: path)
        request.httpMethod = method
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        // Escaping "/" in Base64 can push a 512 KiB chunk past the gateway's 720 KiB limit.
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.withoutEscapingSlashes]
        request.httpBody = try encoder.encode(body)
        return try await read(request)
    }
    public func respondToApproval(sessionId: String, itemId: String, optionId: String) async throws -> ClientApprovalResponse {
        struct Body: Encodable { let itemId: String; let optionId: String }
        var request = try transport.endpoint.request(path: ["client", "v1", "sessions", sessionId, "approval"])
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(Body(itemId: itemId, optionId: optionId))
        let receipt: ClientApprovalResponse = try await read(request)
        guard receipt.schemaVersion == 1, receipt.itemId == itemId, receipt.status == "submitted" else {
            throw ClientConnectionError.invalidResponse
        }
        return receipt
    }
    public func respondToUserInput(sessionId: String, itemId: String,
                                   answers: [String: [String]], action: String? = nil) async throws -> ClientUserInputResponse {
        struct Body: Encodable { let itemId: String; let answers: [String: [String]]; let action: String? }
        var request = try transport.endpoint.request(path: ["client", "v1", "sessions", sessionId, "user-input"])
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(Body(itemId: itemId, answers: answers, action: action))
        let receipt: ClientUserInputResponse = try await read(request)
        guard receipt.schemaVersion == 1, receipt.itemId == itemId,
              receipt.status == (action == "cancel" ? "cancelled" : "submitted") else {
            throw ClientConnectionError.invalidResponse
        }
        return receipt
    }
    public func respondToCollaborationConfirmation(sessionId: String, itemId: String,
                                                   approve: Bool) async throws -> ClientCollaborationConfirmationResponse {
        struct Body: Encodable { let itemId: String; let decision: String }
        var request = try transport.endpoint.request(
            path: ["client", "v1", "sessions", sessionId, "collaboration-confirmation"])
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(Body(
            itemId: itemId, decision: approve ? "confirm" : "reject"))
        return try await read(request)
    }
    /// Acknowledges agent messages through `throughSequence` (same host receipt macOS submits on open).
    public func readReceipt(sessionId: String, throughSequence: Int) async throws -> ClientReadReceipt {
        var request = try transport.endpoint.request(path: ["client", "v1", "sessions", sessionId, "read-receipt"])
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(["throughSequence": throughSequence])
        return try await read(request)
    }
    /// Raw bytes of one managed attachment (`nil` when the host no longer has it). Callers decode off-main.
    public func resource(sessionId: String, itemId: String, path: String) async throws -> Data {
        try await resourceResponse(sessionId: sessionId, itemId: itemId, path: path).0
    }

    public func messageFile(sessionId: String, itemId: String, path: String) async throws -> ClientResourceExport {
        let (bytes, response) = try await resourceResponse(sessionId: sessionId, itemId: itemId, path: path)
        guard let mimeType = response.mimeType, bytes.count <= 20 * 1024 * 1024 else { throw ClientConnectionError.invalidResponse }
        return try await .temporaryFile(bytes, named: (path as NSString).lastPathComponent, mimeType: mimeType)
    }

    private func resourceResponse(sessionId: String, itemId: String, path: String) async throws -> (Data, HTTPURLResponse) {
        var request = try transport.endpoint.request(path: ["client", "v1", "sessions", sessionId, "resources"],
            query: [URLQueryItem(name: "itemId", value: itemId), URLQueryItem(name: "path", value: path)])
        request.cachePolicy = .reloadIgnoringLocalCacheData
        return try await transport.data(for: request)
    }

    public func voice(sessionId: String, itemId: String, index: Int, attachment: ClientVoiceAttachment) async throws -> Data {
        var request = try transport.endpoint.request(path: ["client", "v1", "sessions", sessionId, "audio"],
            query: [URLQueryItem(name: "itemId", value: itemId), URLQueryItem(name: "index", value: String(index))])
        request.cachePolicy = .reloadIgnoringLocalCacheData
        let (data, response) = try await transport.data(for: request)
        guard response.mimeType == "audio/wav", attachment.matches(data) else {
            throw ClientConnectionError.invalidResponse
        }
        return data
    }

    public func image(sessionId: String, managedPath: String, pin: ClientMessageImageResource.Pin? = nil) async throws -> (data: Data, contentType: String?)? {
        let request = try transport.endpoint.request(path: ["client", "v1", "sessions", sessionId, "images"],
            query: [URLQueryItem(name: "path", value: managedPath)] + (pin?.query() ?? []))
        do {
            let (data, response) = try await transport.data(for: request)
            try ClientAttachmentIntegrity.verify(data, hash: pin?.contentHash)
            return (data, response.value(forHTTPHeaderField: "Content-Type"))
        } catch let failure as ClientServiceFailure where failure.statusCode == 404 {
            return nil
        }
    }
    /// Direct UI creation. There is no Session actor or preliminary discussion.
    public func projectWorkerSessionOptions(projectID: String, providerID: String? = nil) async throws -> ClientWorkerSessionCreationOptions {
        let query = providerID.map { [URLQueryItem(name: "providerId", value: $0)] } ?? []
        let result: ClientWorkerSessionCreationOptions = try await read(transport.endpoint.request(
            path: ["client", "v1", "projects", projectID, "worker-sessions"], query: query))
        guard result.schemaVersion == 1, result.project.id == projectID, result.sourceSessionId.isEmpty,
              result.providerId == providerID else {
            throw ClientConnectionError.invalidResponse
        }
        return result
    }

    public func createProjectWorkerSession(_ input: ClientWorkerSessionCreation,
                                           initialMessage: ClientCreationMessage? = nil) async throws -> ClientCommandReceipt {
        let body = ClientWorkerSessionCreation.PairedRequest(input: input, initialMessage: initialMessage)
        let result = try await post(path: ["client", "v1", "projects", input.projectId, "worker-sessions"], body: body)
        guard result.matchesWorkerSessionCreation(input, sourceSessionID: "") else {
            throw ClientConnectionError.invalidResponse
        }
        return result
    }

    public func createWorkerSession(sourceSessionId: String, input: ClientWorkerSessionCreation) async throws -> ClientCommandReceipt {
        try await command(sessionId: sourceSessionId, route: "worker-sessions", body: input.pairedRequest)
    }
    public func workerSessionCreationOptions(sourceSessionId: String, providerId: String? = nil) async throws -> ClientWorkerSessionCreationOptions {
        let query = providerId.map { [URLQueryItem(name: "providerId", value: $0)] } ?? []
        return try await read(transport.endpoint.request(path: ["client", "v1", "sessions", sourceSessionId, "worker-sessions"], query: query))
    }
    public func taskCreationSettings(providerId: String? = nil) async throws -> TaskCreationSettings {
        try await ClientTaskDefaultsAPI(transport: transport).readTaskDefaults(providerId: providerId)
    }

    // MARK: Project / Task management (macOS outline context menus)
    public func workerSessionManagement(logicalSessionID: String?) async throws -> ClientWorkerSessionManagement {
        let result: ClientWorkerSessionManagement = try await read(transport.endpoint.request(
            path: ClientSessionOwnershipContract.path(logicalSessionID, operation: "management", paired: true)))
        guard result.task.id == logicalSessionID,
              result.logicalSessionId == nil || result.logicalSessionId == logicalSessionID,
              result.task.logicalSessionId == nil || result.task.logicalSessionId == logicalSessionID
        else { throw ClientConnectionError.invalidResponse }
        return result
    }
    public func workerSessionDeletionPlan(logicalSessionID: String?) async throws -> ClientWorkerSessionDeletionPlan {
        let plan: ClientWorkerSessionDeletionPlan = try await read(transport.endpoint.request(
            path: ClientSessionOwnershipContract.path(logicalSessionID, operation: "deletion", paired: true)))
        guard plan.workerSessionId == logicalSessionID else { throw ClientConnectionError.invalidResponse }
        return plan
    }
    public func workerSessionCommand<Body: Encodable>(logicalSessionID: String?, command: ClientWorkerSessionCommand, body: Body) async throws -> ClientCommandReceipt {
        try await post(path: ClientSessionOwnershipContract.path(logicalSessionID, operation: command.rawValue, paired: true), body: body)
    }
    public func setSuperMode(_ enabled: Bool, for mode: ClientSessionSuperMode) async throws -> ClientSessionSuperMode {
        let requestID = UUID().uuidString
        var input = ClientWorkerSessionUpdate(requestId: requestID)
        input.coordinationEnabled = enabled
        let receipt = try await workerSessionCommand(logicalSessionID: mode.ownerID, command: .update, body: input)
        if let code = receipt.errorCode { throw ClientServiceFailure(statusCode: 409, code: code) }
        guard mode.confirms(receipt, requestID: requestID, enabled: enabled),
              let result = receipt.entityResult, let changed = ClientSessionSuperMode(result: result)
        else { throw ClientConnectionError.invalidResponse }
        return changed
    }
    public func historicalWorkerSession(workerSessionID: String, paired: Bool = true) async throws -> ClientHistoricalWorkerSession {
        let value: ClientHistoricalWorkerSession = try await read(transport.endpoint.request(path:
            ClientSessionOwnershipContract.historicalWorkerSessionPath(workerSessionID, paired: paired)))
        guard value.schemaVersion == 1, value.workerSessionId == workerSessionID,
              value.logicalSessionId == workerSessionID, value.historicalSessionId?.isEmpty != true else {
            throw ClientConnectionError.invalidResponse
        }
        _ = try ClientSessionOwnershipContract.requireLogicalID(value.logicalSessionId)
        return value
    }
    public func projectManagement(projectId: String) async throws -> ClientProjectManagement {
        try await read(transport.endpoint.request(path: ["client", "v1", "projects", projectId, "management"]))
    }
    public func projectLocalState(projectId: String) async throws -> ClientProjectLocalState {
        try await read(transport.endpoint.request(path: ["client", "v1", "projects", projectId, "local-state"]))
    }
    public func projectCreationOptions() async throws -> ClientProjectCreationOptions {
        try await read(transport.endpoint.request(path: ["client", "v1", "projects", "create"]))
    }
    public func projectDiscussionOptions(projectId: String) async throws -> ClientChatCreationOptions {
        struct Catalog: Decodable {
            let project: ClientWorkerSessionCreationOptions.Resource
            let options: ClientChatCreationOptions
            init(from decoder: Decoder) throws {
                enum Key: CodingKey { case project }
                project = try decoder.container(keyedBy: Key.self).decode(ClientWorkerSessionCreationOptions.Resource.self, forKey: .project)
                options = try ClientChatCreationOptions(from: decoder)
            }
        }
        let catalog: Catalog = try await read(transport.endpoint.request(path: ["client", "v1", "projects", projectId, "discussion"]))
        guard catalog.project.id == projectId else { throw ClientConnectionError.invalidResponse }
        return catalog.options
    }

    public func openProjectDiscussion(projectId: String, requestId: String, roleId: String, providerId: String) async throws -> String {
        struct Receipt: Decodable {
            struct Result: Decodable { let projectId: String; let sessionId: String }
            let schemaVersion: Int
            let requestId: String
            let kind: String
            let status: String
            let discussionResult: Result?
            let errorCode: String?
        }
        var request = try transport.endpoint.request(path: ["client", "v1", "projects", projectId, "discussion"])
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(["requestId": requestId, "agentId": roleId, "providerId": providerId])
        let (data, response) = try await transport.data(for: request)
        let receipt = try ClientDecodingDiagnostics.decode(Receipt.self, from: data, context: request.url?.path ?? "discussion")
        guard receipt.schemaVersion == 1, receipt.requestId == requestId, receipt.kind == "open_project_discussion" else {
            throw ClientConnectionError.invalidResponse
        }
        guard receipt.status == "completed", let result = receipt.discussionResult,
              result.projectId == projectId, !result.sessionId.isEmpty else {
            if let code = receipt.errorCode { throw ClientServiceFailure(statusCode: response.statusCode, code: code) }
            throw ClientConnectionError.invalidResponse
        }
        return result.sessionId
    }

    public func chatCreationOptions() async throws -> ClientChatCreationOptions {
        let value: ClientChatCreationOptions = try await read(transport.endpoint.request(path: ["client", "v1", "chats", "create"]))
        guard value.schemaVersion == 1 else { throw ClientConnectionError.invalidResponse }
        return value
    }
    public func renameChat(sessionID: String, title: String) async throws {
        try await modifyChat(sessionID, action: "rename", fields: ["title": title])
    }

    public func deleteChat(sessionID: String) async throws {
        try await modifyChat(sessionID, action: "delete", fields: ["confirmed": true])
    }

    private func modifyChat<Body: Encodable>(_ id: String, action: String, fields: Body) async throws {
        var request = try transport.endpoint.request(path: ["client", "v1", "chats", id, action])
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(fields)
        let _: Version = try await read(request)
    }

    public func createChat(_ body: ClientChatCreation) async throws -> ClientCommandReceipt {
        try await create("chats", body: body)
    }
    public func createProject(_ body: ClientProjectCreation) async throws -> ClientCommandReceipt {
        try await create("projects", body: body)
    }

    private func create<Body: Encodable>(_ entity: String, body: Body) async throws -> ClientCommandReceipt {
        var request = try postRequest(path: ["client", "v1", entity, "create"], body: body)
        request.setValue(ClientCreationReceipt.accept, forHTTPHeaderField: "Accept")
        let (data, _) = try await transport.data(for: request)
        let result = try ClientDecodingDiagnostics.decode(ClientCreationReceipt.self, from: data,
            context: request.url?.path ?? "client-api")
        guard result.receipt.schemaVersion == 1 else { throw ClientConnectionError.invalidResponse }
        return result.receipt
    }
    public func browseProjectDirectory(_ path: String?, checkProjectRoot: Bool = false) async throws -> ClientProjectDirectory {
        struct BrowseRequest: Encodable {
            let path: String?
            let checkProjectRoot: Bool?
        }
        var request = try transport.endpoint.request(path: ["client", "v1", "projects", "browse-directory"])
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(BrowseRequest(path: path, checkProjectRoot: checkProjectRoot ? true : nil))
        return try await read(request)
    }
    public func projectDirectoryRoots() async throws -> [String] {
        let request = try transport.endpoint.request(path: ["client", "v1", "settings", "project-directories"])
        let settings: ProjectDirectorySettings = try await read(request)
        return settings.roots
    }
    public func saveProjectDirectoryRoots(_ roots: [String]) async throws -> [String] {
        var request = try transport.endpoint.request(path: ["client", "v1", "settings", "project-directories"])
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(ProjectDirectorySettings(roots: roots))
        let settings: ProjectDirectorySettings = try await read(request)
        return settings.roots
    }
    private struct ProjectDirectorySettings: Codable { let roots: [String] }
    public func workerSessionCommand<Body: Encodable>(workerSessionId: String, command: ClientWorkerSessionCommand, body: Body) async throws -> ClientCommandReceipt {
        let owner = try ClientSessionOwnershipContract.requireLogicalID(workerSessionId)
        return try await post(path: ["client", "v1", "worker-sessions", owner, command.rawValue], body: body)
    }
    public func projectCommand<Body: Encodable>(projectId: String, command: ClientProjectCommand, body: Body) async throws -> ClientCommandReceipt {
        try await post(path: ["client", "v1", "projects", projectId, command.rawValue], body: body)
    }
    private func command<Body: Encodable>(sessionId: String, route: String, body: Body) async throws -> ClientCommandReceipt {
        try await post(path: ["client", "v1", "sessions", sessionId, route], body: body)
    }
    func cleanup(_ body: CleanupRequest?, id: String?, paired: Bool) async throws -> CleanupResponse {
        let base = (paired ? ["client", "v1"] : []) + ["session-cleanups"]
        if let body {
            if id == "notices" {
                return try await read(postRequest(path: base + ["notices"], body: ["projectId": body.projectId]))
            }
            let path = body.requestId == nil ? base + ["preview"] : base
            return try await read(postRequest(path: path, body: body))
        }
        guard let id else { throw ClientConnectionError.invalidResponse }
        return try await read(transport.endpoint.request(path: base + [id]))
    }

    private func post<Body: Encodable>(path: [String], body: Body) async throws -> ClientCommandReceipt {
        try await read(postRequest(path: path, body: body))
    }
    private func postRequest<Body: Encodable>(path: [String], body: Body) throws -> URLRequest {
        var request = try transport.endpoint.request(path: path)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let encoder = JSONEncoder()
        encoder.outputFormatting = .withoutEscapingSlashes
        request.httpBody = try encoder.encode(body)
        return request
    }
    private func read<Value: Decodable>(_ request: URLRequest, supportedVersions: Set<Int> = [1]) async throws -> Value {
        let (data, _) = try await transport.data(for: request)
        let version = try ClientDecodingDiagnostics.decode(Version.self, from: data,
            context: request.url?.path ?? "client-api").schemaVersion
        guard supportedVersions.contains(version) else {
            throw ClientConnectionError.invalidResponse
        }
        return try ClientDecodingDiagnostics.decode(Value.self, from: data, context: request.url?.path ?? "client-api")
    }
}

public struct ClientWorkspaceDirectory: Decodable, Sendable {
    public struct Entry: Decodable, Identifiable, Sendable {
        public var id: String { name }
        public let name: String
        public let directory: Bool
    }
    public let binding: String
    public let entries: [Entry]
    public let nextCursor: String?
}

extension ClientSessionAPI {
    private struct FileRequest: Encodable {
        let action: String
        let path: String
        let binding: String?
        var cursor: String?
    }

    public func workspaceDirectory(sessionId: String, path: String, binding: String?, cursor: String? = nil) async throws -> ClientWorkspaceDirectory {
        let request = try postRequest(path: ["client", "v1", "sessions", sessionId, "workspace-files"],
            body: FileRequest(action: "list", path: path, binding: binding, cursor: cursor))
        let page: ClientWorkspaceDirectory = try await read(request)
        guard !page.binding.isEmpty, binding == nil || page.binding == binding, page.entries.count <= 128,
              page.nextCursor == nil || (page.nextCursor != cursor && !page.entries.isEmpty),
              Set(page.entries.map(\.name)).count == page.entries.count,
              page.entries.allSatisfy({ !$0.name.isEmpty && !$0.name.hasPrefix(".") &&
                  !$0.name.contains(where: { "/\\:\0".contains($0) }) })
        else { throw ClientConnectionError.invalidResponse }
        return page
    }

    public func workspaceFile(sessionId: String, path: String, binding: String) async throws -> ClientResourceExport {
        struct Contents: Decodable {
            let binding: String
            let mimeType: String
            let dataBase64: Data
        }
        let request = try postRequest(path: ["client", "v1", "sessions", sessionId, "workspace-files"],
            body: FileRequest(action: "read", path: path, binding: binding))
        let contents: Contents = try await read(request)
        guard contents.binding == binding, !binding.isEmpty, contents.dataBase64.count <= 4 * 1024 * 1024 else {
            throw ClientConnectionError.invalidResponse
        }
        return try await .temporaryFile(contents.dataBase64, named: (path as NSString).lastPathComponent, mimeType: contents.mimeType)
    }
}
