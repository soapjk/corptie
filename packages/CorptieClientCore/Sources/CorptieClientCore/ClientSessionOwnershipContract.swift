import Foundation

/// A worker session ID is the logical owner. Runtime session IDs remain
/// message and navigation keys. They never imply delegation to a shadow.
public enum ClientSessionOwnershipContract {
    public static let version = 1
    /// A worker inventory row may omit the redundant logicalSessionId.
    /// A public runtime row ID never enters this function.
    public static func workerOwner(id: String?, logicalSessionID: String?) throws -> String? {
        guard let id, id.utf8.count > 8, id.hasPrefix("session:") || id.hasPrefix("logical:") else { return logicalSessionID }
        if let logicalSessionID, logicalSessionID != id { throw ClientConnectionError.invalidResponse }
        return id
    }

    /// Runtime rows for a delegate have a separate logical identity. Never
    /// infer it from the owner, including when restoring an incomplete row.
    public static func runtimeOwner(isWorker: Bool, logicalSessionID: String?, workerSessionID: String?,
                                    isShadow: Bool, shadowOwnerID: String?) throws -> String? {
        if isShadow || shadowOwnerID != nil {
            if let shadowOwnerID, let workerSessionID, shadowOwnerID != workerSessionID {
                throw ClientConnectionError.invalidResponse
            }
            if let logicalSessionID, logicalSessionID == (shadowOwnerID ?? workerSessionID) {
                throw ClientConnectionError.invalidResponse
            }
            return logicalSessionID
        }
        return isWorker ? try workerOwner(id: workerSessionID, logicalSessionID: logicalSessionID) : logicalSessionID
    }

    public static func requireLogicalID(_ value: String?) throws -> String {
        guard let value, (value.hasPrefix("logical:") || value.hasPrefix("session:")), value.count > 8 else {
            throw ClientServiceFailure(statusCode: 409, code: "SESSION_OWNERSHIP_UPGRADE_REQUIRED",
                message: "会话归属数据需要更新，草稿和原请求已保留。")
        }
        return value
    }
    public static func path(_ logicalSessionID: String?, operation: String, paired: Bool) throws -> [String] {
        (paired ? ["client", "v1"] : []) + ["sessions", try requireLogicalID(logicalSessionID), operation]
    }
    /// GET only. The server checks access before returning logicalSessionId and
    /// historicalSessionId. Resolving a historical link never authorizes mutation.
    public static func historicalWorkerSessionPath(_ workerSessionID: String, paired: Bool) -> [String] {
        (paired ? ["client", "v1"] : []) + ["history", "worker-sessions", workerSessionID, "session"]
    }
}

public struct ClientHistoricalWorkerSession: Decodable, Sendable {
    public let schemaVersion: Int
    public let workerSessionId: String
    public let logicalSessionId: String
    public let historicalSessionId: String?
}

extension ClientSessionOwnershipContract {
    /// Integration metadata for the backend owner. Prefix paired routes with
    /// /client/v1. All IDs in :logicalSessionId are canonical; no Task lookup.
    /// Existing response resource IDs and receipt keys are preserved. These are
    /// wire contracts, not assertions that the matching server is deployed.
    public struct Endpoint: Sendable {
        public let method: String
        public let route: String
        public let requestFields: [String]
        public let responseFields: [String]
        public let consumers: [String]
    }
    public static let endpoints: [Endpoint] = [
        .init(method: "GET", route: "sessions/:logicalSessionId/management", requestFields: [],
              responseFields: ["schemaVersion", "logicalSessionId", "routingVersion", "workerSession", "agents", "actions"],
              consumers: ["ClientSessionAPI.workerSessionManagement", "PadEntityMenus"]),
        .init(method: "PATCH", route: "sessions/:logicalSessionId/management",
              requestFields: ["title", "mainAgentId", "autoTitleEnabled", "coordinationEnabled"],
              responseFields: ["id", "logicalSessionId", "projectId", "title", "lifecycleState", "executionStatus"],
              consumers: ["EntityAPIClient.updateWorkerSession"]),
        .init(method: "POST", route: "sessions/:logicalSessionId/:command",
              requestFields: ["requestId", "command-specific fields from ClientWorkerSessionUpdate/Archive/Deletion"],
              responseFields: ["schemaVersion", "requestId", "sessionId", "kind", "status", "errorCode", "updatedAt", "entityResult"],
              consumers: ["ClientSessionAPI.workerSessionCommand", "PadProjectOutline", "PadEntityMenus"]),
        .init(method: "GET", route: "sessions/:logicalSessionId/deletion", requestFields: [],
              responseFields: ["schemaVersion", "logicalSessionId", "workerSessionId", "status", "risks", "blockers", "artifacts", "worktree", "conflictCleanup", "selection", "sharedWorktree", "preservedArtifactCount"],
              consumers: ["ClientSessionAPI.workerSessionDeletionPlan", "EntityAPIClient"]),
        .init(method: "GET", route: "projects/:projectId/session-hierarchy",
              requestFields: ["parentLogicalSessionId", "cursor", "limit", "q", "includeCompleted", "includeArchived"],
              responseFields: ["schemaVersion", "scope.projectId", "scope.parentLogicalSessionId", "scope.mode", "scope.queryHash", "workerSessions[].logicalSessionId", "workerSessions[].currentSessionId", "ancestors", "hasMore", "nextCursor"],
              consumers: ["ClientWorkerSessionHierarchyAPI.page", "ClientSessionWorktreeAPI.prepareHierarchy", "PadWorkspace.loadChildren"]),
        .init(method: "GET", route: "sessions/:logicalSessionId/integration-acceptance", requestFields: [],
              responseFields: ["TaskIntegrationAcceptanceStatus", "parentLogicalSessionId", "hierarchyRevision", "bindingRevision"],
              consumers: ["ConversationIntegrationAcceptance"]),
        .init(method: "POST", route: "sessions/:logicalSessionId/integration-acceptance-intents",
              requestFields: ["requestId", "expectedHierarchyRevision", "expectedBindingRevision"],
              responseFields: ["TaskIntegrationUserApproval", "parentLogicalSessionId", "intentId", "snapshotId", "confirmationToken", "expiresAt"],
              consumers: ["ClientWorkerSessionHierarchyAPI.prepareManualAcceptance"]),
        .init(method: "POST", route: "sessions/:logicalSessionId/integration-acceptance-confirmations",
              requestFields: ["requestId", "snapshotId", "confirmationToken", "acknowledgedAutomatedFailure"],
              responseFields: ["TaskIntegrationAcceptanceStatus"], consumers: ["ClientWorkerSessionHierarchyAPI.confirmManualAcceptance"]),
        .init(method: "POST", route: "sessions/:logicalSessionId/integration-snapshots",
              requestFields: ["requestId", "expectedHierarchyRevision", "expectedBindingRevision"],
              responseFields: ["TaskIntegrationSnapshot"], consumers: ["ClientWorkerSessionHierarchyAPI.captureIntegrationSnapshot"]),
        .init(method: "GET/POST", route: "sessions/:sourceSessionId/session-startup",
              requestFields: ["workerSessionId", "startupOperationId (retry)"],
              responseFields: ["workerSessionId", "projectId", "status", "sessionId", "startupOperationId", "canRetry"],
              consumers: ["ClientSessionStartupAPI (paired conversation)"]),
        .init(method: "GET/POST", route: "sessions/:logicalSessionId/startup-recovery",
              requestFields: ["startupOperationId (POST only)"], responseFields: ["ClientSessionStartup", "logicalSessionId"],
              consumers: ["ClientSessionStartupAPI"]),
        .init(method: "GET/POST", route: "sessions/:logicalSessionId/child-delivery",
              requestFields: ["action", "startupId", "operationId"], responseFields: ["ClientChildDeliveryStatus", "batchId", "operationId"],
              consumers: ["ClientSessionStartupAPI.deliveryStatus/requestReclamation"]),
        .init(method: "GET", route: "sessions/:logicalSessionId/artifacts",
              requestFields: ["limit", "offset", "includeTotal"],
              responseFields: ["schemaVersion", "logicalSessionId", "artifacts", "nextOffset", "totalCount (only if requested)"],
              consumers: ["ArtifactAPIClient.refresh/loadMore"]),
        .init(method: "POST", route: "sessions/:logicalSessionId/artifacts/:artifactId/publish",
              requestFields: ["referenceId", "expectedResourceVersion", "expectedPinnedVersion", "expectedPinnedHash",
                              "idempotencyKey", "content", "summary", "approvalStatus", "mimeType"],
              responseFields: ["logicalSessionId", "artifact", "version", "reference", "referenceId", "contentHash", "idempotentReplay"],
              consumers: ["ArtifactAPIClient.publish"]),
        .init(method: "GET", route: "resources/:artifactId",
              requestFields: ["version", "referenceId"],
              responseFields: ["schemaVersion", "resource", "versions[].contentHash", "references[].id", "references[].version",
                               "references[].hash", "references[].logicalSessionId", "targets[].logicalSessionId", "versionsTruncated", "referencesTruncated"],
              consumers: ["ClientResourceAPI.detail", "ResourceDetail.loadDetail"]),
        .init(method: "GET", route: "resources/:artifactId/read",
              requestFields: ["version", "hash", "referenceId", "offset", "readId"],
              responseFields: ["artifactId", "referenceId", "version", "contentHash", "mimeType", "content", "encoding", "range", "complete"],
              consumers: ["ClientResourceAPI.read", "ClientResourceAPI.readImage"]),
        .init(method: "POST", route: "resources/:artifactId/commands",
              requestFields: ["action", "expectedRevision", "version", "hash (export_chunk/keep/unkeep)", "offset (export_chunk)", "logicalSessionId (reference)",
                              "referenceId (export_chunk/unreference)", "confirmed (export_chunk/unreference)"],
              responseFields: ["resource detail or export", "schemaVersion", "artifactId", "referenceId", "version", "contentHash",
                               "fileName", "mimeType", "offset", "nextOffset", "totalBytes", "dataBase64"],
              consumers: ["ResourceDetail.command", "ClientResourceAPI.export"]),
        .init(method: "GET", route: "sessions/:logicalSessionId/resources",
              requestFields: ["itemId", "path", "variant"], responseFields: ["authorized bytes for this authored destination"],
              consumers: ["ClientSessionAPI.messageImage", "ClientSessionAPI.messageFile", "ChatTimelineImageLoader", "PadMessageImageStore"]),
        .init(method: "POST", route: "sessions/:logicalSessionId/workspace-files",
              requestFields: ["action", "path", "binding", "cursor"],
              responseFields: ["schemaVersion", "binding", "entries", "nextCursor", "mimeType", "dataBase64"],
              consumers: ["ClientSessionAPI.workspaceDirectory", "ClientSessionAPI.workspaceFile"]),
        .init(method: "GET", route: "sessions/:logicalSessionId/images",
              requestFields: ["path", "variant", "artifactId", "referenceId", "version", "contentHash"],
              responseFields: ["authorized managed image bytes"],
              consumers: ["ClientSessionAPI.messageImage", "MacCredentialServices"]),
        .init(method: "GET", route: "history/worker-sessions/:workerSessionId/session", requestFields: [],
              responseFields: ["schemaVersion", "workerSessionId", "logicalSessionId", "historicalSessionId"],
              consumers: ["ClientSessionAPI.historicalWorkerSession", "PadConversationInspector resource.open(task)"])
    ]
}

extension ClientSessionOwnershipContract {
    /// Canonical tool gateway requirements for the coordinated backend change.
    /// The authenticated invocation owns these identities; arguments cannot pick
    /// a different caller. New calls do not resolve Task aliases.
    public static let toolAuthorityFields = ["logicalSessionId", "providerBindingId", "routingVersion"]
    public static let toolConsumers: [String: [String]] = [
        "artifactDynamicTools.mjs": ["corptie_artifact_stage", "corptie_artifact_create", "corptie_artifact_publish_version", "corptie_artifact_get", "corptie_artifact_transfer", "corptie_artifact_reference"],
        "executionChecklistService.mjs": ["corptie_execution_checklist_manage"],
        "verification": ["corptie_verification"],
        "collaboration": ["corptie_child_deliver", "corptie_child_reclaim", "corptie_collaboration_channel_open", "corptie_collaboration_message_send"],
        "integration": ["corptie_session_capture_integration"]
    ]
    // Backend invariants: resolve ownership once from authenticated invocation;
    // compare bindingId+routingVersion again inside the existing write transaction.
    // Shadows may read only through their delegated audience. Keep original plan,
    // budget, request, delivery, operation and approval IDs and receipt keys.
    // Offline retry reauthorizes against the current route with the original key;
    // equal key + unequal content is a conflict, never a replacement write.
    // Attachment authorization joins artifact/reference/fixed version once. The
    // message stores referenceId in its original INSERT; no per-message lookup.
    // A project-shared artifact keeps its existing audience. History resolution
    // is GET-only and does not grant a live write capability.
}

extension ClientSessionOwnershipContract {
    /// Additional existing consumer commands. Preserve the original resource
    /// payloads; only the route selects ownership. Paired requests still require
    /// device scope, local requests require authenticated caller scope, and both
    /// reauthorize mutations inside the transaction. Body sourceSessionId is
    /// provenance, never permission to impersonate the authenticated caller.
    public static let remainingEndpoints: [Endpoint] = [
        .init(method: "POST", route: "sessions/:logicalSessionId/actions/archive",
              requestFields: ["archived"], responseFields: ["id", "logicalSessionId", "archived"],
              consumers: ["EntityAPIClient.setTaskArchived"]),
        .init(method: "POST", route: "sessions/:logicalSessionId/actions/delete",
              requestFields: ["expectedWorkerSessionId", "expectedProjectId", "mode", "deleteWorktree", "artifactDisposition", "stopRunning", "cancelStartup", "selection", "cancelIntegration", "idempotencyKey", "acknowledgeDataLoss"],
              responseFields: ["existing deletion receipt and operation status"],
              consumers: ["EntityAPIClient.deleteWorkerSession"]),
        .init(method: "POST", route: "sessions/:logicalSessionId/child-acceptance-intents",
              requestFields: ["requestId", "interactionId", "uiSurface", "displayedWorkerSessionId", "displayedTaskTitle", "displayedAcceptanceStatus (desktop)"],
              responseFields: ["logicalSessionId", "workerSessionId", "intentToken", "requestId"],
              consumers: ["ClientWorkerSessionHierarchyAPI.prepareChildAcceptance"]),
        .init(method: "POST", route: "sessions/:logicalSessionId/child-acceptance-confirmations",
              requestFields: ["intentToken", "requestId", "idempotencyKey"],
              responseFields: ["task", "childDelivery"],
              consumers: ["ClientWorkerSessionHierarchyAPI.acceptChild"]),
        .init(method: "POST", route: "sessions/:logicalSessionId/actions/restore",
              requestFields: [], responseFields: ["workerSession"],
              consumers: ["EntityAPIClient.restoreWorkerSessionExecution"]),
        .init(method: "GET/POST", route: "sessions/:logicalSessionId/worktree[/reclaim]",
              requestFields: [], responseFields: ["CorptieWorkerSessionWorktreeStatus"],
              consumers: ["EntityAPIClient.worktreeStatus/reclaimWorktree"]),
        .init(method: "POST", route: "sessions/:logicalSessionId/reject-acceptance",
              requestFields: [], responseFields: ["CorptieWorkerSession"],
              consumers: ["EntityAPIClient.rejectWorkerSessionAcceptance"]),
        .init(method: "PUT", route: "sessions/:logicalSessionId/acceptance-assessment",
              requestFields: ["sourceSessionId", "results"], responseFields: ["CorptieWorkerSession"],
              consumers: ["EntityAPIClient acceptance assessment"]),
        .init(method: "POST", route: "sessions/:logicalSessionId/revisions",
              requestFields: ["expectedRevision", "createdBySessionId", "executionSummary", "next.title", "sourceMessageId"],
              responseFields: ["workerSession", "snapshot"],
              consumers: ["EntityAPIClient.reviseWorkerSession"]),
        .init(method: "POST", route: "worker-sessions/:workerSessionId/start",
              requestFields: ["ProjectSessionStartRequest (workerSessionId)", "idempotencyKey"],
              responseFields: ["existing Session launch receipt"],
              consumers: ["EntityAPIClient.createSession"]),
        .init(method: "GET/POST", route: "sessions/:logicalSessionId/child-deliveries",
              requestFields: ["cursor", "preview=history", "action=reconcile_history (POST)", "requestIds (POST)"],
              responseFields: ["items[].logicalSessionId", "items[].workerSessionId", "items[].operationId", "nextCursor", "results[].id/handled/reason (POST)"],
              consumers: ["ClientWorkerSessionHierarchyAPI childDeliveries/reclamationHistory/reconcileHistory"]),
        .init(method: "GET/POST", route: "sessions/:logicalSessionId/child-delivery",
              requestFields: ["preview=artifacts", "action=retry_review|request_reclamation", "dispatchId", "parentLogicalSessionId"],
              responseFields: ["logicalSessionId", "parentLogicalSessionId", "workerSessionId", "parentWorkerSessionId", "operation", "retryReviewId", "canPreviewArtifacts", "counts", "deliverables"],
              consumers: ["ConversationChildDelivery", "CoordinationBlockerActions"]),
        .init(method: "GET/POST", route: "sessions/:logicalSessionId/execution-checklist",
              requestFields: ["planId", "ExecutionChecklistCommand (original operationId, item IDs, expectedRevision)"],
              responseFields: ["logicalSessionId", "checklist.logicalSessionId", "checklist.workerSessionId",
                               "checklist.planId", "checklist.revision", "checklist.closed", "checklist.steps[].status",
                               "checklist.steps[].assignment.logicalSessionId", "checklist.steps[].assignment.dispatchId",
                               "checklist.steps[].assignment.status", "writesAllowed"],
              consumers: ["ClientExecutionChecklistAPI", "TaskExecutionChecklistDetailCard", "PadComposer", "PadInspectorResources", "CorptieMobileApp"]),
        .init(method: "GET", route: "sessions/:logicalSessionId/verification-budgets",
              requestFields: ["instructionId", "before"], responseFields: ["budgets", "ClientVerificationRunPage"],
              consumers: ["ClientVerificationBudgetAPI", "ClientDetailAPI.verificationRecords"]),
        .init(method: "POST", route: "sessions/:logicalSessionId/verification-budgets/:instructionId/:extendOrStop",
              requestFields: ["requestId", "amount"], responseFields: ["budget"],
              consumers: ["ClientVerificationBudgetAPI.update"]),
        .init(method: "GET/POST", route: "desktop/creation-operations/:operationId",
              requestFields: ["action=retry|discard", "projectId", "startupOperationId", "reservedSessionId"],
              responseFields: ["workerSessionId", "projectId", "logicalSessionId", "reservedSessionId", "status", "canRetry",
                               "canDiscard", "startupOperationId", "unstarted", "error", "errorCode", "deleted"],
              consumers: ["ClientDesktopCreationAPI"]),
        .init(method: "POST", route: "existing creation routes (desktop/worker-sessions/create, projects/:projectId/worker-sessions, sessions/:source/worker-sessions, worker-sessions)",
              requestFields: ["parentWorkerSessionId (logical parent)", "original creation fields, requestId/idempotencyKey"],
              responseFields: ["workerSessionResult.workerSessionId", "workerSessionResult.sessionId", "session.workerSessionId", "session.id", "original receipt"],
              consumers: ["UnifiedCreationService", "ClientWorkerSessionCreation", "EntityAPIClient.createWorkerSession"]),
        .init(method: "POST", route: "projects/:projectId/artifacts",
              requestFields: ["logicalSessionId", "idempotencyKey", "title", "summary", "content", "importPath", "visibility",
                              "relation", "required", "versionPolicy"],
              responseFields: ["ProjectArtifact or ArtifactImportEnvelope.artifact", "artifactId", "boundSessionId", "referenceId",
                               "version", "contentHash", "references[].logicalSessionId", "references[].pinnedVersion",
                               "references[].pinnedHash", "versions[].contentHash", "receipt.contentHash (import)"],
              consumers: ["ArtifactAPIClient.create/importFile"]),
        .init(method: "POST", route: "sessions/:logicalSessionId/inspector/commands",
              requestFields: ["requestId", "action", "fields", "fields.id", "fields.referenceId (publish)",
                              "fields.expectedResourceVersion", "fields.expectedPinnedVersion", "fields.expectedPinnedHash"],
              responseFields: ["ClientCommandReceipt", "artifactId", "referenceId", "version", "contentHash"],
              consumers: ["ClientInspectorAPI.command", "PadInspectorStore.command"]),
        .init(method: "POST", route: "sessions/:logicalSessionId/inspector/read",
              requestFields: ["resource", "parameters.id", "parameters.referenceId", "parameters.version",
                              "parameters.contentHash", "parameters.readId", "parameters.offset"],
              responseFields: ["artifactId", "referenceId", "version", "contentHash", "range", "content", "encoding", "complete"],
              consumers: ["ClientInspectorAPI.read", "PadInspectorEditors"]),
        .init(method: "GET", route: "worker-sessions/:workerSessionId[/snapshots]",
              requestFields: [], responseFields: ["worker session resource / snapshots"],
              consumers: ["EntityAPIClient.task/taskSnapshots"])
    ]

    /// Static differences for each named path. Excludes transport authentication,
    /// file I/O and existing command journals. Parent integration measures totals.
    public static let databaseCallAccounting: [String: String] = [
        "consumer route substitutions": "No direct client SQL. Existing request and receipt keys are retained.",
        "EntityAPIClient.createSession": "Uses inventory ownership and removes one preliminary history Task GET.",
        "historical navigation": "One resolver GET per explicit old Task link. No resolver for new commands.",
        "creation recovery": "One original operation receipt GET replaces a Task startup GET.",
        "artifact authorization": "3 SELECT to 1 indexed join per explicit grant check. No new writes.",
        "session artifact list": "7 to 6 reads for a nonempty page excluding transport auth/cache. Historical Task GET adds one resolver. includeTotal adds one COUNT.",
        "bounded Project and inspector Session lists": "1 + 3N to 1 + 3 reads for a nonempty page and its details, excluding scope. Inspector lookahead omits COUNT.",
        "inspector explicit read": "A canonical grant read skips one historical Task fetch when present. Async page commit reuses the selected grant, avoiding a second selection on implicit reads.",
        "tool list and search": "Skips 3 unused Task and dependency reads per historical Worker list, search or usage call. Reusing presented versions and grants saves 3 reads per Worker search result and 2 for other contexts.",
        "latest approved grants": "A joined lookup removes one Task SELECT per historical grant. No new writes.",
        "private creation": "Two macOS POSTs to one. One joined target/project read per phase. Same grant and audit writes, no separate local receipt INSERT.",
        "taskless worker import": "Correcting project-only fallback adds two required INSERTs for the private grant and audit.",
        "macOS pinned publication": "An explicit grant joins the fixed version with no extra SQL for expectedPinnedHash. Reusing the Artifact saves one metadata read per generator pass. Only legacy publication without referenceId needs one version read per pass for a supplied hash.",
        "macOS local file": "Reuses the selected grant and removes one detail GET per open/reveal/preview.",
        "protected image": "Two joined grant checks around I/O per protected fetch. No grant writes. Reopens reauthorize and concurrent requests coalesce.",
        "PNG pages": "One GET per 64 KiB page, same readId and grant. Client SHA-256 adds no SQL.",
        "screenshot ownership": "Three ownership reads to one in-transaction binding check. No new ownership or idempotency writes.",
        "message referenceId": "Uses original message INSERT and existing admission guard. No per-message SQL added. Retrying a rejected binding needs a fresh guard."
    ]
}

// Wire fields used by consumers:
// - GET /resources/:id and /client/v1/resources/:id use version + referenceId.
//   GET .../:id/read adds hash, offset, readId. POST .../:id/commands export_chunk
//   accepts offset, version, referenceId, hash and expectedRevision. Results carry
//   artifactId, referenceId, version, contentHash. Explicit pins never fall back
//   to other grants. Detail includes an explicit active pin within its 100 rows.
// - SessionSync submit parameters.imagePins aligns 1:1 with imageUploadIds.
//   Each entry is null for a new upload, otherwise {artifactId, referenceId,
//   version, contentHash}. Omit for unpinned uploads to retain receipt keys.
//   Store these fields in the ordinary message on admission and project them
//   in pages and deltas. Guard the binding and all pins in the deletion SELECT.
//   Rejected binding resubmission needs a fresh guard before retry.
// - Native artifact.content reuses the card's grant and checks any supplied
//   referenceId/contentHash. Public DTOs never carry storage paths or credentials.
// - Worker inventory uses id = logicalSessionId. Runtime rows keep their
//   original id, workerSessionId, bindingId and routingVersion.
// - Existing deletion options, titleSessionId and completion intent provenance
//   remain accepted and validated; a simple tombstone is not the deletion flow.
// - Management and hierarchy share worker identity, updatedAt and executionStatus.
