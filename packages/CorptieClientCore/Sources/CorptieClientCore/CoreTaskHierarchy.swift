import Foundation

public struct TaskHierarchyCapabilities: Codable, Sendable, Hashable {
    public let version: Int
    public let maxDepth: Int?
    public let createChild: Bool
    public let worktreeOperations: Bool
    public let integrationAcceptance: Bool

    public var supportsChildCreation: Bool { version == 1 && (maxDepth == nil || (maxDepth ?? 0) >= 1) && createChild }
}

public struct TaskHierarchyAction: Codable, Sendable, Hashable {
    public let available: Bool
    public let reason: String?
}

public enum SessionPurpose: String, Codable, Sendable {
    case ordinary, temporaryProcessing, coordinationShadow

    /// Only dedicated integration workers (including replacement runs) have a
    /// user-facing conversation among temporary processing sessions.
    public func isVisibleInSessionList(workerSessionID: String?, processingSource: String? = nil) -> Bool {
        switch self {
        case .ordinary: return true
        case .temporaryProcessing:
            guard let workerSessionID else { return false }
            // New worker IDs are opaque. Older cached rows lacked processingSource.
            if let processingSource {
                return processingSource == "worktree_management" || processingSource == "child_reclamation"
            }
            return workerSessionID.hasPrefix("task:integration_conflicts:")
        case .coordinationShadow: return false
        }
    }
}

public struct ChildOutlineActivity: Codable, Sendable, Hashable {
    public let phase: String
    public let state: String
    public let reason: String

    public struct DeliveryTarget: Codable, Sendable, Hashable {
        public let workerSessionId: String
        public let logicalSessionId: String
        public let title: String
    }
    public var deliveryTarget: DeliveryTarget? = nil
    public var verificationAt: String? = nil
    public var jobId: String? = nil
    public var sessionId: String? = nil
    public var messageId: String? = nil

    public var needsAttention: Bool { ["blocked", "failed", "waiting_input"].contains(state) }
    public var title: String {
        if state == "needs_attention" { return "待核验" }
        if state == "paused" { return "已暂停" }
        if state == "cancelled" { return "已取消" }
        if state == "accepted" { return "已验收" }
        if state == "delivered" { return phase == "reclamation_request" ? "已回收" : "已交付" }
        switch (phase, state) {
        case ("verification", "passed"): return "最近验证通过"
        case ("verification", "queued"): return "验证待启动"
        case ("verification", "running"): return "验证中"
        case ("verification", "blocked"): return "验证受阻"
        case ("startup_cleanup", "waiting_dependency"): return "等待启动结束"
        case ("startup_cleanup", _): return needsAttention ? "启动清理需处理" : "正在清理失败子任务"
        case ("delivery_dependency", _): return "等待前置交付"
        case ("message_delivery", _): return "交付等待消息核对"
        case ("startup_inspection", _): return "工作区待核查"
        case ("preparation", "waiting_dependency"): return "等待工作区"
        case ("preparation", _): return needsAttention ? "创建受阻" : "创建中"
        case ("reclamation_request", "queued"), ("reclamation_request", "preparing"): return "回收已排队"
        case ("reclamation_request", _): return needsAttention ? "回收受阻" : "回收中"
        case ("reclamation", "queued"): return "回收已排队"
        case ("reclamation", _): return needsAttention ? "回收受阻" : "回收中"
        case ("conflict_resolution", "waiting_input"): return "等待你决定"
        case ("conflict_resolution", "failed"): return "冲突处理出错"
        case ("conflict_resolution", "blocked"): return "冲突处理受阻"
        case ("conflict_resolution", "completed"): return "冲突已解决"
        case ("conflict_resolution", "verifying"): return "正在核对合并结果"
        case ("conflict_resolution", _): return "正在解决合并冲突"
        case ("code_delivery", "waiting_dependency"): return "等待代码合入"
        case ("code_delivery", _): return needsAttention ? "代码合入受阻" : "合入代码"
        case ("artifact_delivery", _): return needsAttention ? "文件交付受阻" : "交付文件"
        case ("delivery", "waiting_dependency"): return "交付等待中"
        case ("delivery", _): return needsAttention ? "交付受阻" : "交付中"
        default: break
        }
        switch state {
        case "running": return "执行中"
        case "queued", "continuation_queued": return "排队中"
        case "waiting_input": return "等待输入"
        case "paused": return "已暂停"
        case "waiting_dependency": return "等待依赖"
        case "reviewing": return "审核中"
        case "idle", "needs_review": return "空闲"
        case "delivered": return "已交付"
        case "accepted": return "已验收"
        case "cancelled": return "已取消"
        default: return needsAttention ? "处理受阻" : "等待处理"
        }
    }

    public var symbol: String {
        if state == "needs_attention" { return "clock" }
        if state == "waiting_input" { return "questionmark.circle" }
        if state == "completed" { return "checkmark.circle" }
        if needsAttention { return "exclamationmark.triangle" }
        if state == "paused" { return "pause.circle" }
        if ["accepted","delivered"].contains(state) { return "checkmark.circle" }
        if state == "cancelled" { return "xmark.circle" }
        if state == "waiting_dependency" || state == "queued" { return "clock" }
        switch phase {
        case "conflict_resolution": return "arrow.triangle.merge"
        case "preparation": return "plus.circle"
        case "reclamation_request": return "doc.text.magnifyingglass"
        case "reclamation", "startup_cleanup": return "archivebox"
        case "delivery", "code_delivery", "artifact_delivery": return "tray.and.arrow.up"
        default: break
        }
        switch state {
        case "running": return "play.circle"
        case "paused": return "pause.circle"
        case "idle", "needs_review": return "circle"
        case "cancelled": return "xmark.circle"
        default: return "clock"
        }
    }
}

public struct PendingOutlineChild: Codable, Identifiable, Sendable, Hashable {
    public let id: String
    public let title: String
    public let activity: ChildOutlineActivity
}

public struct TaskHierarchySummary: Codable, Sendable, Hashable {
    public var logicalSessionId: String? = nil
    public var parentLogicalSessionId: String? = nil
    public var rootLogicalSessionId: String? = nil
    public struct Actions: Codable, Sendable, Hashable {
        public let createChild: TaskHierarchyAction
    }
    public struct Acceptance: Codable, Sendable, Hashable {
        /// Unknown states remain readable but never authorize an operation.
        public let state: String
        public let receiptId: String?
        public let testedHeadOid: String?
        public let reason: String?
    }
    public let version: Int
    public let rootWorkerSessionId: String
    public let depth: Int
    public let revision: Int
    public let childCount: Int
    public struct ReclamationBatch: Codable, Sendable, Hashable {
        public let completed: Int
        public let total: Int
    }
    public var reclamationBatch: ReclamationBatch? = nil
    public var runningChildCount: Int? = nil
    public var decisionChildCount: Int? = nil
    public func disclosureSummary(fallbackRunning: Int = 0) -> String {
        if let batch = reclamationBatch, batch.total > batch.completed {
            return "\(batch.total - batch.completed) 项回收未完成"
        }
        let progress = "\(completedChildCount)/\(childCount)"
        let running = runningChildCount ?? fallbackRunning
        if let decisions = decisionChildCount, decisions > 0 { return "\(decisions) 待决定 · " + progress }
        if running > 0 { return "\(running) 运行中 · " + progress }
        return progress
    }
    public let completedChildCount: Int
    public let activeChildCount: Int
    public let deliveryWorktreeId: String?
    public let bindingRevision: Int?
    public var activity: ChildOutlineActivity? = nil
    public var pendingChildren: [PendingOutlineChild]? = nil
    public let actions: Actions
    public let acceptance: Acceptance

    public var canCreateChild: Bool { version == 1 && actions.createChild.available }
}

public struct ClientWorkerSessionHierarchyPage: Decodable, Sendable {
    private enum CodingKeys: String, CodingKey {
        case schemaVersion, scope, ancestors, hasMore, nextCursor, taskHierarchyCapabilities
        case tasks = "workerSessions"
    }
    public struct Scope: Decodable, Sendable, Equatable {
        public let projectId: String
        public let mode: String
        public let parentWorkerSessionId: String?
        public var parentLogicalSessionId: String? = nil
        public let queryHash: String
    }
    public let schemaVersion: Int
    public let scope: Scope
    public let tasks: [ClientWorkerSession]
    public let ancestors: [ClientWorkerSession]
    public let hasMore: Bool
    public let nextCursor: String?
    public let taskHierarchyCapabilities: TaskHierarchyCapabilities?
}

public struct TaskHierarchyScope: Codable, Sendable, Hashable {
    public var rootLogicalSessionId: String? = nil
    public var version = 1
    public let rootWorkerSessionId: String
    public let action: String
    public let expectedHierarchyRevision: Int
    public let expectedBindingRevision: Int
    public let acceptanceReceiptId: String?
    public init(rootWorkerSessionId: String, action: String, revision: Int, bindingRevision: Int, receiptId: String? = nil) {
        self.rootWorkerSessionId=rootWorkerSessionId; self.action=action; expectedHierarchyRevision=revision
        expectedBindingRevision=bindingRevision; acceptanceReceiptId=receiptId
    }
}

public struct WorktreeHierarchy: Codable, Sendable, Hashable {
    public var logicalSessionId: String? = nil
    public var ownHierarchyRevision: Int? = nil
    public var ownBindingRevision: Int? = nil
    public var rootLogicalSessionId: String? = nil
    public var changeState: String? = nil
    public var integrationRequirement: String? = nil
    public struct Comparison: Codable, Sendable, Hashable {
        public let kind: String
        public let worktreeId: String
        public let branchName: String?
        public let headOid: String?
        public let ahead: Int?
        public let behind: Int?
        public let merged: Bool?
    }
    public struct Actions: Codable, Sendable, Hashable {
        public let createChild: TaskHierarchyAction
        public let mergeChildren: TaskHierarchyAction
        public let syncChildren: TaskHierarchyAction
        public let mergeToParent: TaskHierarchyAction
        public let syncFromParent: TaskHierarchyAction
        public let syncFromMain: TaskHierarchyAction
        public let promoteToMain: TaskHierarchyAction
    }
    public let version: Int
    public let role: String
    public let workerSessionId: String
    public let rootWorkerSessionId: String
    public let parentWorkerSessionId: String?
    public let parentWorktreeId: String?
    public let hierarchyRevision: Int
    public let bindingRevision: Int
    public let comparison: Comparison
    public let childCount: Int
    public let integratedChildCount: Int?
    public let actions: Actions

    /// The repository's primary checkout need not be the project baseline.
    /// A child delivers only to its parent, including when it has children itself.
    public func integrationTarget(for action: String, worktreeID: String) -> String? {
        switch action {
        case "sync_own_children", "merge_own_children": return worktreeID
        case "sync_children", "merge_children":
            if role == "parent" { return worktreeID }
            guard role == "child", let parentWorktreeId, !parentWorktreeId.isEmpty,
                  comparison.worktreeId == parentWorktreeId else { return nil }
            return parentWorktreeId
        case "sync_main", "promote_parent":
            guard role == "parent", !comparison.worktreeId.isEmpty else { return nil }
            return comparison.worktreeId
        default: return nil
        }
    }

    public func scope(_ action: String, receiptId: String? = nil) -> TaskHierarchyScope {
        let own = action == "merge_own_children" || action == "sync_own_children"
        var scope = TaskHierarchyScope(rootWorkerSessionId: own ? workerSessionId : rootWorkerSessionId,
            action: action.replacingOccurrences(of: "_own_", with: "_"),
            revision: own ? (ownHierarchyRevision ?? hierarchyRevision) : hierarchyRevision,
            bindingRevision: own ? (ownBindingRevision ?? bindingRevision) : bindingRevision, receiptId: receiptId)
        scope.rootLogicalSessionId = own ? logicalSessionId : rootLogicalSessionId
        return scope
    }
}

public struct TaskIntegrationSnapshot: Decodable, Sendable {
    public let snapshotId: String
    public let parentHeadOid: String
    public let parentWorkerSessionId: String
}
public struct TaskIntegrationAcceptanceStatus: Decodable, Sendable {
    public let state: String
    public let receiptId: String?
    public let testedHeadOid: String?
    public let canPromote: Bool
    public let reason: String?
    public let approvalSource: String?
    public let automatedVerification: String?
    public let acceptedHeadOid: String?
    public let currentHeadOid: String?
    public let parentTaskTitle: String?
    public let parentSessionId: String?
    public let hierarchyRevision: Int?
    public let bindingRevision: Int?
    public let manualAcceptance: Bool?
    public var mayPromote: Bool { canPromote }
}

public struct TaskIntegrationUserApproval: Decodable, Sendable, Identifiable {
    public var parentLogicalSessionId: String? = nil
    public var id: String { intentId }
    public let intentId: String
    public let confirmationToken: String
    public let expiresAt: String
    public let snapshotId: String
    public let parentWorkerSessionId: String
    public let parentTaskTitle: String
    public let parentHeadOid: String
    public let automatedVerification: String
}

extension ClientWorkerSessionHierarchyPage.Scope {
    private enum CodingKeys: String, CodingKey {
        case projectId, mode, parentWorkerSessionId, parentLogicalSessionId, queryHash
    }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        projectId = try values.decode(String.self, forKey: .projectId)
        mode = try values.decode(String.self, forKey: .mode)
        parentWorkerSessionId = try values.decodeIfPresent(String.self, forKey: .parentWorkerSessionId)
        parentLogicalSessionId = try ClientSessionOwnershipContract.workerOwner(id: parentWorkerSessionId,
            logicalSessionID: values.decodeIfPresent(String.self, forKey: .parentLogicalSessionId))
        queryHash = try values.decode(String.self, forKey: .queryHash)
    }
}
