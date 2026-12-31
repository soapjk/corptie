import Foundation
import Observation
import CorptieClientCore
import CorptieClientSecurity

enum PadWorktreeFailure {
    private static let busyTranslations = [
        "A participating workspace": "参与集成的工作区",
        "A participating workspace has unfinished Session or Git work. Wait for it to finish, then generate a new integration plan.": "参与集成的工作区仍有未结束的会话或 Git 操作。请处理完成后重新生成集成计划。",
        "Integration blocked: %@ is still running. Wait for it to finish, then generate a new plan.": "无法开始集成：“%@”仍在执行。请等待结束后重新生成计划。",
        "Integration blocked: %@ is waiting for input or approval. Resolve it, then generate a new plan.": "无法开始集成：“%@”正在等待输入或审批。请处理后重新生成计划。",
        "Integration blocked: %@ has %@ unfinished message deliveries. Wait for processing to finish, then generate a new plan.": "无法开始集成：“%@”仍有 %@ 条未结束的消息投递。请等待处理完成后重新生成计划。",
        "Integration blocked: %@ has unfinished message deliveries. Wait for processing to finish, then generate a new plan.": "无法开始集成：“%@”仍有未结束的消息投递。请等待处理完成后重新生成计划。",
        "Integration blocked: %@ has unfinished background work. Wait for it to finish, then generate a new plan.": "无法开始集成：“%@”仍有未结束的后台操作。请等待结束后重新生成计划。",
        "Integration blocked by another Git integration job (%@). Review that job before retrying.": "另一个 Git 集成任务（%@）阻止了本次操作。请先查看并处理该任务。",
    ]

    static func describe(_ error: Error, stage: String, mutation: Bool = false) -> String {
        if let failure = error as? ClientServiceFailure {
            let reasons = ["BRANCH_OPERATION_INVALID": "操作类型不受支持，请更新客户端。",
                "BRANCH_CHANGED": "分支状态已变化，请重新查看分支列表后再删除。",
                "INTEGRATION_JOB_ACTIVE": "已有集成任务，请先查看并处理原任务。",
                "EXPLICIT_CONFIRMATION_REQUIRED": "计划已变更或确认信息不匹配，请重新审查计划。",
                "COMMIT_POLICY_ARTIFACT_OWNER_AMBIGUOUS": "无法确定 Artifact 所属项目，请核对来源工作树和目标项目的绑定后重新生成集成计划。",
                "COMMIT_POLICY_FILE_TRACKED": "文件已被 Git 跟踪，当前计划不允许移除。请核对来源分支和目标分支后重新生成集成计划。",
                "SOURCE_WORKTREE_REQUIRED": "至少选择一个不同于目标的来源 Worktree。",
                "SOURCE_EQUALS_TARGET": "来源不能包含目标 Worktree。",
                "TARGET_WORKTREE_REQUIRED": "请选择目标 Worktree。",
                "TARGET_BRANCH_AMBIGUOUS": "目标 Worktree 没有可用的本地分支。",
                "WORKTREE_BINDING_CHANGED": "Worktree 目标已变化，请刷新后重试。",
                "WORKTREE_NOT_FOUND": "所选 Worktree 已不存在，请重新读取仓库。",
                "ROUTE_NOT_AVAILABLE": "Mac 服务端不支持此接口。",
                "INVALID_CREDENTIAL": "设备连接授权已失效，请重新连接。"]
            let reason = ClientWorktreeBusyContext.failureMessage(code: failure.code, context: failure.busyContext,
                localize: { busyTranslations[$0] ?? $0 }) ?? reasons[failure.code] ?? "服务端返回错误。"
            let uncertain = mutation && failure.statusCode >= 500 ? "\n执行结果可能未确认，请先核对状态，不要重复提交。" : ""
            let diagnosis = failure.diagnosis.map { "\n\($0.taskTitle ?? $0.workerSessionId) · \($0.reason)" + ($0.recovery.map { "\n\($0)" } ?? "") } ?? ""
            let detail = failure.message.map { $0 == reason ? "" : "\n\n\($0)" } ?? ""
            return "\(stage)：\(reason)\n\(failure.code) · HTTP \(failure.statusCode)\(detail)\(diagnosis)\(uncertain)"
        }
        let detail: String
        if (error as? CloudRelayTransportError) == .disconnected { detail = "Cloud 中继连接已断开。" }
        else if error is DecodingError { detail = "服务端响应无法解析（响应格式不匹配）。" }
        else if let url = error as? URLError { detail = "连接异常（URLError \(url.code.rawValue)）。" }
        else if let connection = error as? ClientConnectionError { detail = "连接错误：\(connection)" }
        else { detail = error.localizedDescription }
        return "\(stage)：\(detail)" + (mutation ? "\n执行结果未确认，请先核对状态，不要重复提交。" : "")
    }
}

private struct PadWorktreeStepFailure: Error {
    let stage: String
    let completed: [String]
    let underlying: Error
}

@MainActor @Observable
final class PadWorktreeStore {
    private let notifications: PadOperationNotifications

    init(notifications: PadOperationNotifications = .shared) {
        self.notifications = notifications
    }

    func trackDeletion(_ operation: String, connection: PadConnection) {
        notifications.setScope(connection)
        notifications.track(operation, kind: "task_delete")
        notifications.recover(connection: connection)
    }

    var detail: ClientManagedRepositoryDetail?
    var service: ClientDevelopmentServiceStatus?
    var job: ClientWorktreeJob?
    var visibleJob: ClientWorktreeJob? { job?.status == "canceled" ? nil : job }
    var pushStatuses: [String: ClientGitHubPushStatus] = [:]
    var pendingNotificationJobID: String?
    var pendingNotificationWorktreeID: String?
    var selectedWorktreeID: String?
    var loading = false
    var busyWorktreeIDs: Set<String> = []
    var serviceBusy = false
    var planning = false
    var jobBusy = false
    var errorMessage: String?
    var notice: String?
    private var generation = 0
    private var polling: Task<Void, Never>?
    private var jobRecoveryKey: String?
    private var activeRepositoryID: String?
    private var operationScope = UUID()
    private var rollbackReview: ClientWorktreeRollbackPreview?

    var selectedWorktree: ClientManagedWorktree? {
        detail?.inventory.worktrees.first { $0.worktreeId == selectedWorktreeID }
    }

    func reset() {
        generation += 1
        operationScope = UUID()
        polling?.cancel(); polling = nil
        detail = nil; service = nil; job = nil; pushStatuses = [:]; selectedWorktreeID = nil
        loading = false; busyWorktreeIDs = []; serviceBusy = false; planning = false; jobBusy = false
        activeRepositoryID = nil; jobRecoveryKey = nil
        rollbackReview = nil
        errorMessage = nil; notice = nil
    }

    func load(_ repositoryID: String, connection: PadConnection, force: Bool = false, afterOperation: String? = nil) async {
        notifications.setScope(connection)
        let nextKey = "corptie.worktree.job:\(connection.serverID):\(connection.address):\(repositoryID)"
        if jobRecoveryKey != nextKey {
            reset()
        }
        generation += 1
        let token = generation
        activeRepositoryID = repositoryID
        let recoveryKey = "corptie.worktree.job:\(connection.serverID):\(connection.address):\(repositoryID)"
        jobRecoveryKey = recoveryKey
        loading = true
        errorMessage = nil
        defer { if token == generation { loading = false } }
        let owner = connection.automationNotificationScope
        do {
            func readDetail() async throws -> (ClientWorktreeAPI, ClientManagedRepositoryDetail) {
                let api = ClientWorktreeAPI(transport: try await connection.transport())
                return (api, try await api.repository(repositoryID, forceFresh: force))
            }
            let api: ClientWorktreeAPI
            let next: ClientManagedRepositoryDetail
            do {
                (api, next) = try await readDetail()
            } catch CloudRelayTransportError.disconnected {
                // Reacquire the shared transport after the Mac's relay reconnect delay.
                // Only repeat the repository GET, including when refreshing after a mutation.
                try await Task.sleep(for: .seconds(1))
                guard token == generation, connection.connected, connection.networkAvailable,
                      connection.automationNotificationScope == owner else { return }
                (api, next) = try await readDetail()
            }
            try Task.checkCancellation()
            guard connection.automationNotificationScope == owner else { return }
            async let loadedService = try? api.developmentService(repositoryID)
            guard token == generation, !Task.isCancelled else { return }
            if !next.inventory.worktrees.contains(where: { $0.worktreeId == selectedWorktreeID && $0.availability != "missing" }) {
                selectedWorktreeID = next.inventory.mainWorktreeId
            }
            if let id = pendingNotificationWorktreeID {
                if next.inventory.worktrees.contains(where: { $0.worktreeId == id && $0.availability != "missing" }) { selectedWorktreeID = id }
                pendingNotificationWorktreeID = nil
            }
            detail = next
            job = next.latestJob
            loading = false
            startPollingIfNeeded(repositoryID, connection: connection)
            if let selectedWorktreeID {
                let push = try? await api.pushStatus(
                    repositoryId: repositoryID, worktreeId: selectedWorktreeID)
                guard token == generation, !Task.isCancelled else { return }
                pushStatuses[selectedWorktreeID] = push
            }
            var nextJob = next.latestJob
            let navigatingToJob = pendingNotificationJobID != nil
            if let id = pendingNotificationJobID, let requested = try? await api.job(id), requested.repositoryId == repositoryID {
                guard token == generation, !Task.isCancelled, pendingNotificationJobID == id else { return }
                nextJob = requested
                pendingNotificationJobID = nil
            }
            if !navigatingToJob, let savedID = UserDefaults.standard.string(forKey: recoveryKey), savedID != nextJob?.id,
               let saved = try? await api.job(savedID), saved.repositoryId == repositoryID {
                guard token == generation, !Task.isCancelled else { return }
                if nextJob == nil || saved.updatedAt > nextJob!.updatedAt { nextJob = saved }
            }
            let serviceStatus = await loadedService
            guard token == generation, !Task.isCancelled, connection.automationNotificationScope == owner else { return }
            service = serviceStatus
            job = nextJob
            if let job { UserDefaults.standard.set(job.id, forKey: recoveryKey) }
            startPollingIfNeeded(repositoryID, connection: connection)
        } catch { ClientFailureDiagnostics.log(error, operation: "PadWorktreeStore.load");
            guard token == generation, !Task.isCancelled else { return }
            if let afterOperation {
                notice = afterOperation + "。但列表更新失败；不要重复执行，可使用刷新按钮重新读取。\n"
                    + PadWorktreeFailure.describe(error, stage: "读取仓库状态")
            } else { errorMessage = PadWorktreeFailure.describe(error, stage: "读取仓库状态") }
        }
    }

    func refreshPushStatus(_ id: String, connection: PadConnection) async {
        guard selectedWorktreeID == id, let repositoryID = detail?.repository.id,
              detail?.inventory.worktrees.contains(where: { $0.id == id && $0.availability != "missing" }) == true else { return }
        let scope = operationScope
        guard connection.connected && connection.networkAvailable else { return }
        do {
            let api = ClientWorktreeAPI(transport: try await connection.transport())
            let status = try await api.pushStatus(repositoryId: repositoryID, worktreeId: id)
            guard scope == operationScope, selectedWorktreeID == id else { return }
            pushStatuses[id] = status
        } catch { /* Push availability is supplementary. */ }
    }

    func push(_ worktree: ClientManagedWorktree, connection: PadConnection) async {
        await action(worktree, connection: connection, category: .gitPush, name: "Git push", progress: "正在推送 Git 分支") { api, repositoryID in
            let result = try await api.push(repositoryId: repositoryID, worktreeId: worktree.worktreeId)
            guard result.pushed else { throw ClientConnectionError.invalidResponse }
            return "已将 \(result.branch) 推送到 \(result.destinationUrl)"
        }
    }

    func delete(_ worktree: ClientManagedWorktree, connection: PadConnection) async {
        await action(worktree, connection: connection, name: "Worktree cleanup",
                     progress: "正在清理 Worktree") { api, repositoryID in
            try await api.delete(repositoryId: repositoryID, worktreeId: worktree.worktreeId, registrationOnly: worktree.isStaleRegistration)
            return worktree.isStaleRegistration ? "失效登记已清理，本地分支已保留" : "已删除 Worktree 与本地分支"
        }
    }

    func execute(_ draft: PadWorktreeOperationDraft, connection: PadConnection) async {
        guard draft.canExecute else {
            errorMessage = "请选择有效的操作、提交信息和私密文件处理方式。"
            return
        }
        let syncing = draft.operation == .sync
        await action(draft.worktree, connection: connection,
                     name: syncing ? "Worktree synchronization" : "Worktree operation",
                     progress: syncing ? "正在同步 Worktree" : "正在处理 Worktree") { api, repositoryID in
            var completed: [String] = []
            var stage = "提交当前分支"
            do {
            if draft.operation == .commit {
                try await api.workspaceAction(repositoryId: repositoryID, worktreeId: draft.worktree.worktreeId,
                                              action: "commit", commitMessage: draft.commitMessage,
                                              privateFilesDecision: draft.privateFilesDecision,
                                              neverRemindPrivateFiles: draft.neverRemindPrivateFiles)
                completed.append("提交当前分支")
            }
            if draft.operation == .merge || draft.operation == .mergeAndSync {
                stage = "合并到主分支"
                try await api.workspaceAction(repositoryId: repositoryID, worktreeId: draft.worktree.worktreeId,
                                              action: "merge", commitMessage: draft.commitMessage,
                                              privateFilesDecision: draft.privateFilesDecision,
                                              neverRemindPrivateFiles: draft.neverRemindPrivateFiles,
                                              synchronizeSource: draft.operation == .mergeAndSync)
                completed.append("合并到主分支")
            } else if draft.operation == .sync {
                stage = "与主分支同步"
                try await api.workspaceAction(repositoryId: repositoryID, worktreeId: draft.worktree.worktreeId,
                                              action: "synchronize", expectedBranchName: draft.worktree.branchName)
                completed.append("与主分支同步")
            }
            if draft.restartService {
                stage = "重启开发服务"
                try await api.workspaceAction(repositoryId: repositoryID, worktreeId: draft.worktree.worktreeId,
                                              action: "restart")
            }
            return "Worktree 操作已完成"
            } catch { ClientFailureDiagnostics.log(error, operation: "PadWorktreeStore.execute"); throw PadWorktreeStepFailure(stage: stage, completed: completed, underlying: error) }
        }
    }

    func prepareOperation(_ worktree: ClientManagedWorktree, connection: PadConnection) async -> PadWorktreeOperationDraft? {
        guard let repositoryID = detail?.repository.id, !busyWorktreeIDs.contains(worktree.worktreeId) else { return nil }
        let scope = operationScope
        busyWorktreeIDs.insert(worktree.worktreeId)
        defer { if scope == operationScope { busyWorktreeIDs.remove(worktree.worktreeId) } }
        do {
            let api = ClientWorktreeAPI(transport: try await connection.transport())
            let protection = worktree.dirty == true
                ? try await api.commitPreparation(repositoryId: repositoryID, worktreeId: worktree.worktreeId) : nil
            guard scope == operationScope else { return nil }
            return PadWorktreeOperationDraft(worktree: worktree, commitMessage: "", protection: protection)
        } catch { ClientFailureDiagnostics.log(error, operation: "PadWorktreeStore.prepareOperation");
            guard scope == operationScope else { return nil }
            errorMessage = PadWorktreeFailure.describe(error, stage: "准备提交与合并")
            return nil
        }
    }

    func deleteMergedBranches(_ request: ClientBranchCleanupRequest, repositoryID: String,
                              owner: String, connection: PadConnection) async {
        guard !jobBusy, !planning, connection.connected, connection.networkAvailable,
              activeRepositoryID == repositoryID, connection.automationNotificationScope == owner,
              visibleJob == nil || visibleJob?.status == "completed" else { return }
        let scope = operationScope
        jobBusy = true
        defer { if operationScope == scope { jobBusy = false } }
        do {
            let api = ClientWorktreeAPI(transport: try await connection.transport())
            guard operationScope == scope, connection.automationNotificationScope == owner else { return }
            let result = try await api.deleteMergedBranches(request, repository: repositoryID)
            guard operationScope == scope, connection.automationNotificationScope == owner else { return }
            notice = "已删除 \(result.deleted.count) 个本地分支，远程分支已保留。"
                + (result.retainedSettings.isEmpty ? "" : "\n请检查仍保留的分支配置 \(result.retainedSettings.joined(separator: "、"))。")
        } catch {
            guard operationScope == scope, connection.automationNotificationScope == owner else { return }
            errorMessage = PadWorktreeFailure.describe(error, stage: "删除已合并的本地分支", mutation: true)
        }
    }

    func cleanup(_ worktrees: [ClientManagedWorktree], connection: PadConnection) async {
        let ids = Set(worktrees.map(\.id))
        guard let repositoryID = detail?.repository.id, !ids.isEmpty, busyWorktreeIDs.isEmpty else { return }
        let scope = operationScope
        busyWorktreeIDs.formUnion(ids)
        defer { if scope == operationScope { busyWorktreeIDs.subtract(ids) } }
        var removed: [String] = []
        var failed: [String] = []
        var finished = false
        let notificationScope = connection.operationScope
        let activity = notifications.beginActivity("正在清理 Worktree", category: .worktree, repositoryID: repositoryID)
        notice = nil
        defer {
            notifications.endActivity(activity)
            notifications.complete(.init(category: .worktree,
                outcome: !finished || Task.isCancelled ? (removed.isEmpty ? .cancelled : .partial)
                    : (failed.isEmpty ? .succeeded : (removed.isEmpty ? .failed : .partial)),
                name: "Worktree cleanup", summary: "已删除 \(removed.count) 个，未完成 \(failed.count) 个", repositoryID: repositoryID),
                expectedScope: notificationScope)
        }
        errorMessage = nil
        let api: ClientWorktreeAPI
        do { api = ClientWorktreeAPI(transport: try await connection.transport()) }
        catch { ClientFailureDiagnostics.log(error, operation: "PadWorktreeStore.cleanup");
            errorMessage = PadWorktreeFailure.describe(error, stage: "连接 Worktree 服务")
            return
        }
        for worktree in worktrees where !Task.isCancelled {
            guard scope == operationScope else { return }
            guard let current = detail?.inventory.worktrees.first(where: { $0.worktreeId == worktree.worktreeId }),
                  !current.isMaintenanceRoot, current.hierarchy == nil, current.deletionBlocker == nil,
                  current.branchName == worktree.branchName, current.path == worktree.path,
                  current.isStaleRegistration == worktree.isStaleRegistration,
                  current.isStaleRegistration ? current.cleanupAction?.available == true
                    : (current.availability == "available" && !current.isLocked && current.operationState == nil
                       && current.conflictFiles.isEmpty && current.dirty == false && current.mergedIntoMain == true
                       && current.associations.isEmpty) else {
                failed.append("\(worktree.branchName ?? worktree.worktreeId)：状态已变化，未删除")
                continue
            }
            do {
                try await api.delete(repositoryId: repositoryID, worktreeId: worktree.worktreeId, registrationOnly: worktree.isStaleRegistration)
                removed.append(worktree.branchName ?? worktree.worktreeId)
            } catch { ClientFailureDiagnostics.log(error, operation: "PadWorktreeStore.cleanup");
                failed.append("\(worktree.branchName ?? worktree.worktreeId)：\(PadWorktreeFailure.describe(error, stage: "删除失败", mutation: true))")
            }
        }
        guard scope == operationScope else { return }
        finished = true
        await load(repositoryID, connection: connection, force: true,
                   afterOperation: removed.isEmpty ? nil : "已清理 \(removed.count) 个 Worktree")
        if !failed.isEmpty {
            let summary = "已清理：\(removed.isEmpty ? "无" : removed.joined(separator: "、"))。\n未完成：\n"
                + failed.joined(separator: "\n")
            errorMessage = [summary, errorMessage].compactMap { $0 }.joined(separator: "\n")
            notice = nil
        }
    }

    func serviceAction(_ actionName: String, profileID: String? = nil, connection: PadConnection) async {
        guard let repositoryID = detail?.repository.id, !serviceBusy else { return }
        serviceBusy = true; errorMessage = nil; notice = nil
        let scope = operationScope
        let notificationScope = connection.operationScope
        let activity = notifications.beginActivity("正在更新开发服务", category: .developmentService, repositoryID: repositoryID)
        defer {
            notifications.endActivity(activity)
            if scope == operationScope { serviceBusy = false }
        }
        do {
            let api = ClientWorktreeAPI(transport: try await connection.transport())
            try await api.developmentServiceAction(repositoryId: repositoryID, action: actionName, profileId: profileID)
            guard scope == operationScope else {
                notifications.complete(.init(category: .developmentService, outcome: .succeeded,
                    name: "Development service operation", repositoryID: repositoryID), expectedScope: notificationScope)
                return
            }
            do {
                let status = try await api.developmentService(repositoryID)
                notifications.complete(.init(category: .developmentService, outcome: .succeeded,
                    name: "Development service operation", repositoryID: repositoryID), expectedScope: notificationScope)
                guard scope == operationScope else { return }
                service = status
            } catch { ClientFailureDiagnostics.log(error, operation: "PadWorktreeStore.serviceAction");
                notifications.complete(.init(category: .developmentService, outcome: .attention,
                    name: "开发服务状态读取失败", summary: PadL10n("开发服务操作已提交，请核对状态。"), repositoryID: repositoryID),
                    expectedScope: notificationScope)
                guard scope == operationScope else { return }
                notice = "开发服务操作已提交，但状态读取失败。\n" + PadWorktreeFailure.describe(error, stage: "读取开发服务")
            }
        } catch { ClientFailureDiagnostics.log(error, operation: "PadWorktreeStore.serviceAction");
            notifications.complete(.init(category: .developmentService, outcome: OperationNotificationOutcome.errorOutcome(error),
                name: "Development service operation", repositoryID: repositoryID), expectedScope: notificationScope)
            guard scope == operationScope else { return }
            errorMessage = PadWorktreeFailure.describe(error, stage: "开发服务操作", mutation: true)
        }
    }

    func prepareCandidate(connection: PadConnection,
                          request: () throws -> ClientWorktreePlanRequest) async -> ClientIntegrationCandidate? {
        guard let repositoryID = detail?.repository.id, !planning, !jobBusy else { return nil }
        if visibleJob?.status == "awaiting_confirmation" {
            errorMessage = "已有待确认的集成计划，请先查看或取消原计划。"
            return nil
        }
        let token = operationScope
        planning = true
        errorMessage = nil
        defer { if token == operationScope { planning = false } }
        do {
            let selection = try request()
            let api = ClientWorktreeAPI(transport: try await connection.transport())
            guard token == operationScope, !Task.isCancelled else { return nil }
            let candidate = try await api.candidate(repository: repositoryID, request: selection)
            guard token == operationScope, !Task.isCancelled else { return nil }
            return candidate
        } catch {
            guard token == operationScope else { return nil }
            errorMessage = PadWorktreeFailure.describe(error, stage: "审查分支操作")
            return nil
        }
    }

    @discardableResult func jobAction(_ action: String, decisions: [ClientWorktreeCommitDecision] = [], reviewedJob: ClientWorktreeJob? = nil, expectedStopID: String? = nil,
                   connection: PadConnection) async -> Bool {
        guard let job, !jobBusy, !planning else { return false }
        let capability = action == "resolve-conflict" ? "resolve_conflict_with_agent" : action
        guard job.supports(capability) else {
            errorMessage = job.recovery?.message ?? "任务状态已变化，请刷新后使用当前可用操作。"
            return false
        }
        if action == "confirm" {
            guard let reviewedJob, reviewedJob.id == job.id,
                  reviewedJob.planFingerprint == job.planFingerprint,
                  job.status == "awaiting_confirmation", job.plan.blockingRisks.isEmpty else {
                errorMessage = "集成计划或状态已变化，请重新查看并确认计划。"
                return false
            }
        }
        if let expectedStopID, job.id != expectedStopID || !job.canStopKeepingMerges {
            errorMessage = "集成计划或状态已变化，请重新查看任务。"
            return false
        }
        if action == "cancel", let reviewedJob,
           (reviewedJob.id != job.id || reviewedJob.repositoryId != job.repositoryId
            || job.status != "awaiting_confirmation") {
            errorMessage = "集成计划或状态已变化，请重新查看任务。"
            return false
        }
        let token = operationScope
        jobBusy = true; errorMessage = nil
        defer { if token == operationScope { jobBusy = false } }
        do {
            let api = ClientWorktreeAPI(transport: try await connection.transport())
            guard token == operationScope, let live = self.job, live.id == job.id,
                  live.repositoryId == job.repositoryId, live.supports(capability),
                  action != "confirm" || live.planFingerprint == job.planFingerprint,
                  expectedStopID == nil || live.canStopKeepingMerges,
                  reviewedJob == nil || action != "cancel" || live.status == "awaiting_confirmation" else { return false }
            let updated: ClientWorktreeJob
            if ["confirm", "retry", "resolve-conflict"].contains(action) { notifications.track(job.id, resourceName: detail?.repository.name) }
            switch action {
            case "confirm": updated = try await api.confirm(job: job, decisions: decisions)
            case "cancel": updated = try await api.cancel(jobId: job.id)
            case "retry": updated = try await api.retry(jobId: job.id)
            case "resolve-conflict": updated = try await api.resolveConflict(jobId: job.id)
            case "repreflight": updated = try await api.cancel(jobId: job.id, replan: true)
            case "resume": updated = try await api.resumeRollbackReview(jobId: job.id)
            default:
                errorMessage = "不支持的集成操作：\(action)"
                return false
            }
            guard token == operationScope, self.job?.id == job.id, updated.id == job.id || action == "repreflight" else { return false }
            if ["confirm", "retry", "resolve-conflict"].contains(action) {
                notifications.track(updated.id, resourceName: detail?.repository.name)
            }
            if let snapshot = updated.notification { notifications.observe(snapshot) }
            replaceJob(updated)
            startPollingIfNeeded(job.repositoryId, connection: connection)
            return true
        } catch { ClientFailureDiagnostics.log(error, operation: "PadWorktreeStore.prepareHierarchy");
            guard token == operationScope else { return false }
            errorMessage = PadWorktreeFailure.describe(error, stage: "集成任务 \(action)", mutation: true)
            return false
        }
    }

    static func markdownReviewMatches(_ reviewed: ClientWorktreeJob?, current: ClientWorktreeJob?) -> Bool {
        guard let reviewed, let current else { return false }
        return reviewed.id == current.id && reviewed.repositoryId == current.repositoryId
            && reviewed.planFingerprint == current.planFingerprint
            && reviewed.commitPolicyBlocker == current.commitPolicyBlocker
            && reviewed.commitPolicyResidue == current.commitPolicyResidue
    }

    @discardableResult
    func handleMarkdown(jobID: String, decisions: [ClientWorktreeMarkdownDecision]? = nil,
                        reviewedJob: ClientWorktreeJob? = nil,
                        connection: PadConnection) async -> Bool {
        guard let current = job, current.id == jobID, !jobBusy, !planning else { return false }
        guard current.supports("resolve_commit_policy") || current.supports("resolve_commit_policy_residue") else {
            errorMessage = "文件处理要求已变化，请重新读取任务。"
            return false
        }
        if decisions != nil, current.commitPolicyBlocker == nil, current.commitPolicyResidue == nil {
            errorMessage = "文件处理要求已变化，请重新读取任务。"
            return false
        }
        if let decisions {
            guard Self.markdownReviewMatches(reviewedJob, current: current) else {
                errorMessage = "文件处理要求已变化，请重新读取任务。"
                return false
            }
            let paths = current.commitPolicyBlocker?.files.map(\.path) ?? current.commitPolicyResidue?.paths ?? []
            let files = Dictionary((current.commitPolicyBlocker?.files ?? []).map { ($0.path, $0) }, uniquingKeysWith: { _, latest in latest })
            let chosenPaths = decisions.map(\.path)
            guard !paths.isEmpty, Set(chosenPaths).count == chosenPaths.count,
                  Set(paths) == Set(chosenPaths), decisions.allSatisfy({ decision in
                if let file = files[decision.path] {
                    return file.appliedAction.map { $0 == decision.action } ?? file.supportedActions.contains(decision.action)
                }
                return current.commitPolicyResidue?.supportedActions.contains(decision.action) == true
            }) else {
                errorMessage = "文件处理要求已变化，请逐个选择当前允许的处理方式。"
                return false
            }
        }
        let token = operationScope
        jobBusy = true; errorMessage = nil
        defer { if token == operationScope { jobBusy = false } }
        do {
            let api = ClientWorktreeAPI(transport: try await connection.transport())
            let updated: ClientWorktreeJob
            guard token == operationScope, Self.markdownReviewMatches(current, current: self.job) else {
                if token == operationScope { errorMessage = "文件处理要求已变化，请重新读取任务。" }
                return false
            }
            if let decisions, let blocker = current.commitPolicyBlocker {
                updated = try await api.resolveCommitPolicy(jobId: jobID, blocker: blocker, decisions: decisions)
            } else if let decisions, current.commitPolicyResidue != nil {
                updated = try await api.resolveCommitPolicyResidue(jobId: jobID, decisions: decisions)
            } else {
                updated = try await api.prepareCommitPolicy(jobId: jobID)
            }
            guard token == operationScope, job?.id == jobID else { return false }
            replaceJob(updated)
            if let snapshot = updated.notification { notifications.observe(snapshot) }
            startPollingIfNeeded(updated.repositoryId, connection: connection)
            return true
        } catch { ClientFailureDiagnostics.log(error, operation: "PadWorktreeStore.handleMarkdown");
            guard token == operationScope else { return false }
            errorMessage = PadWorktreeFailure.describe(error, stage: "处理 Markdown 文件", mutation: decisions != nil)
            return false
        }
    }

    func prepareRollback(jobID: String, connection: PadConnection) async throws -> ClientWorktreeRollbackState {
        let token = operationScope
        guard let current = job, current.id == jobID, !jobBusy, !planning,
              current.status != "awaiting_confirmation",
              current.supports("rollback") || current.supports("cancel") else {
            throw rollbackFailure("任务已变化，请刷新后使用当前可用操作。")
        }
        jobBusy = true
        rollbackReview = nil
        defer { if token == operationScope { jobBusy = false } }
        do {
            let api = ClientWorktreeAPI(transport: try await connection.transport())
            guard token == operationScope, job?.id == current.id else { throw rollbackFailure("任务已变化，请返回当前任务。") }
            let result = try await api.prepareRollback(jobId: jobID)
            guard token == operationScope, job?.id == jobID else { throw rollbackFailure("任务已变化，请返回当前任务。") }
            guard result.job.id == jobID, result.job.repositoryId == current.repositoryId,
                  result.rollback == nil || result.rollback?.jobId == jobID else {
                throw rollbackFailure("回滚范围与当前任务不匹配，请重新读取任务。")
            }
            replaceJob(result.job)
            rollbackReview = result.rollback
            return ClientWorktreeRollbackState(reported: result.rollbackState, status: result.job.status,
                phase: result.job.phase, preview: result.rollback, canResume: result.job.supports("resume"),
                diagnostic: result.job.error ?? result.job.diagnosticText)
        } catch { ClientFailureDiagnostics.log(error, operation: "PadWorktreeStore.prepareRollback"); throw rollbackFailure(PadWorktreeFailure.describe(error, stage: "读取回滚范围")) }
    }

    func confirmRollback(jobID: String, reviewID: String, discardChanges: Bool,
                         includeAdditionalCommits: Bool, connection: PadConnection) async throws {
        let token = operationScope
        guard let current = job, current.id == jobID, !jobBusy, !planning,
              current.supports("rollback"), current.phase == "rollback_review",
              let review = rollbackReview, review.id == reviewID, review.jobId == jobID else {
            throw rollbackFailure("任务已变化，请刷新回滚范围。")
        }
        guard !review.targets.contains(where: { ["resolve_git_operation", "review_diverged_history", "resolve_untracked_collision"].contains($0.mode) }),
              discardChanges || !review.targets.contains(where: \.requiresPreservation),
              includeAdditionalCommits || !review.targets.contains(where: { !$0.additionalCommits.isEmpty || $0.published }) else {
            throw rollbackFailure("请先处理 Git 状态，并明确确认当前回滚范围中的修改和额外提交。")
        }
        jobBusy = true
        defer { if token == operationScope { jobBusy = false } }
        do {
            let api = ClientWorktreeAPI(transport: try await connection.transport())
            guard token == operationScope, job?.id == current.id, job?.phase == "rollback_review", rollbackReview?.id == reviewID else {
                throw rollbackFailure("任务已变化，请刷新回滚范围。")
            }
            let result = try await api.rollback(jobId: jobID, reviewId: reviewID,
                discardChanges: discardChanges, includeAdditionalCommits: includeAdditionalCommits)
            guard token == operationScope, job?.id == jobID else { throw rollbackFailure("任务已变化，请核对当前状态。") }
            replaceJob(result)
            if let snapshot = result.notification { notifications.observe(snapshot) }
            if result.status != "canceled" { throw rollbackFailure(result.diagnosticText ?? result.error ?? "回滚未完成，请刷新范围后继续。") }
            notice = nil
            await load(result.repositoryId, connection: connection, force: true, afterOperation: notice)
        } catch {
            ClientFailureDiagnostics.log(error, operation: "PadWorktreeStore.confirmRollback")
            if token == operationScope { rollbackReview = nil }
            throw rollbackFailure(PadWorktreeFailure.describe(error, stage: "取消并回滚", mutation: true))
        }
    }

    private func rollbackFailure(_ text: String) -> NSError {
        NSError(domain: "CorptieWorktree", code: 1, userInfo: [NSLocalizedDescriptionKey: text])
    }

    func recoverGitOperation(_ worktree: ClientManagedWorktree, action requested: String,
                             connection: PadConnection) async {
        await action(worktree, connection: connection, name: "Worktree operation",
                     progress: "正在处理 Worktree") { api, repositoryID in
            try await api.recoverGitOperation(repositoryId: repositoryID, worktree: worktree, action: requested)
            return requested == "abort" ? "Git 操作已中止，请重新核对合并任务。" : "Git 操作已继续，请重新核对合并任务。"
        }
    }

    private func action(_ worktree: ClientManagedWorktree, connection: PadConnection,
                        category: OperationNotificationCategory = .worktree, name: String, progress: String,
                        operation: (ClientWorktreeAPI, String) async throws -> String) async {
        guard let repositoryID = detail?.repository.id, !busyWorktreeIDs.contains(worktree.worktreeId) else { return }
        guard detail?.inventory.worktrees.contains(where: { $0.worktreeId == worktree.worktreeId }) == true else { return }
        busyWorktreeIDs.insert(worktree.worktreeId); errorMessage = nil; notice = nil
        let activity = notifications.beginActivity(progress, category: category, repositoryID: repositoryID)
        let token = operationScope
        let notificationScope = connection.operationScope
        defer { if token == operationScope { busyWorktreeIDs.remove(worktree.worktreeId) } }
        do {
            let api = ClientWorktreeAPI(transport: try await connection.transport())
            let completed = try await operation(api, repositoryID)
            notifications.endActivity(activity)
            // Keep the specific cleanup / Git recovery instructions. Push receipts may include a private URL.
            let details = category == .gitPush ? worktree.branchName ?? ""
                : [worktree.branchName, completed].compactMap { $0 }.joined(separator: " · ")
            notifications.complete(.init(category: category, outcome: .succeeded,
                name: name, summary: details, repositoryID: repositoryID,
                worktreeID: worktree.worktreeId), expectedScope: notificationScope)
            guard token == operationScope else { return }
            await load(repositoryID, connection: connection, force: true, afterOperation: completed)
        } catch { ClientFailureDiagnostics.log(error, operation: "PadWorktreeStore.action");
            notifications.endActivity(activity)
            if !Task.isCancelled {
                let step = error as? PadWorktreeStepFailure
                notifications.complete(.init(category: category,
                    outcome: step?.completed.isEmpty == false ? .partial : OperationNotificationOutcome.errorOutcome(error),
                    name: name, summary: worktree.branchName ?? "", repositoryID: repositoryID,
                    worktreeID: worktree.worktreeId), expectedScope: notificationScope)
            }
            guard token == operationScope else { return }
            await load(repositoryID, connection: connection, force: true)
            guard token == operationScope else { return }
            if let failure = error as? PadWorktreeStepFailure {
                let completed = failure.completed.isEmpty ? "" : "已完成：\(failure.completed.joined(separator: "、"))。\n"
                errorMessage = completed + PadWorktreeFailure.describe(failure.underlying, stage: failure.stage, mutation: true)
            } else { errorMessage = PadWorktreeFailure.describe(error, stage: "执行 Worktree 操作", mutation: true) }
        }
    }

    func acceptStartedIntegration(_ job: ClientWorktreeJob, connection: PadConnection) {
        guard detail?.repository.id == job.repositoryId else { return }
        notifications.track(job.id, resourceName: detail?.repository.name)
        restoreIntegration(job, connection: connection)
    }

    func restoreIntegration(_ job: ClientWorktreeJob, connection: PadConnection) {
        guard detail?.repository.id == job.repositoryId else { return }
        replaceJob(job)
        startPollingIfNeeded(job.repositoryId, connection: connection)
    }

    private func replaceJob(_ job: ClientWorktreeJob) {
        if self.job?.id == job.id, self.job?.status != "canceled", job.status == "canceled",
           job.phase == "canceled", job.plan.operationType != "sync", self.job?.status != "awaiting_confirmation" {
            notice = PadL10n("已停止合并，已合并的提交已保留。")
        }
        if self.job?.id != job.id || job.phase != "rollback_review" { rollbackReview = nil }
        if let snapshot = job.notification { notifications.observe(snapshot) }
        // A command response supersedes any inventory read started before it.
        generation += 1
        loading = false
        self.job = job
        if let jobRecoveryKey { UserDefaults.standard.set(job.id, forKey: jobRecoveryKey) }
    }

    private func startPollingIfNeeded(_ repositoryID: String, connection: PadConnection) {
        polling?.cancel(); polling = nil
        guard job?.shouldPoll == true else { return }
        polling = Task { @MainActor [weak self] in
            var unchanged = 0
            while !Task.isCancelled, let self, let current = self.job, current.shouldPoll {
                do { try await Task.sleep(for: .seconds(min(5, 1 + Double(unchanged) * 0.25))) } catch { return }
                guard !self.jobBusy, !self.planning, self.job == current else { continue }
                do {
                    let api = ClientWorktreeAPI(transport: try await connection.transport())
                    let updated = try await api.job(current.id)
                    unchanged = updated == current ? unchanged + 1 : 0
                    guard self.activeRepositoryID == repositoryID, self.job?.id == current.id, !Task.isCancelled else { return }
                    // A read begun before a user action must never restore its older snapshot.
                    guard !self.jobBusy, !self.planning, self.job == current else { continue }
                    self.replaceJob(updated)
                    if !updated.shouldPoll { await self.load(repositoryID, connection: connection, force: true); return }
                } catch { ClientFailureDiagnostics.log(error, operation: "PadWorktreeStore.startPollingIfNeeded");
                    guard self.activeRepositoryID == repositoryID, !Task.isCancelled else { return }
                    guard !self.jobBusy, !self.planning, self.job == current else { continue }
                    self.errorMessage = PadWorktreeFailure.describe(error, stage: "读取集成任务状态（任务未被重发）"); return
                }
            }
        }
    }
}

struct PadWorktreeOperationDraft: Identifiable {
    let id = UUID()
    let worktree: ClientManagedWorktree
    enum Operation { case none, commit, sync, merge, mergeAndSync }
    var operation: Operation
    var restartService = false
    var commitMessage: String
    let protection: ClientGitCommitProtectionStatus?
    var privateFilesDecision: String?
    var neverRemindPrivateFiles = false

    init(worktree: ClientManagedWorktree, commitMessage: String, protection: ClientGitCommitProtectionStatus?) {
        self.worktree = worktree
        self.commitMessage = commitMessage
        self.protection = protection
        self.operation = worktree.dirty == true ? .commit : .none
    }

    var canExecute: Bool {
        guard operation != .none || restartService else { return false }
        let committing = operation == .commit || operation == .merge || operation == .mergeAndSync
        if committing && worktree.dirty == true {
            guard !commitMessage.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return false }
            if protection?.requiresDecision == true && !["ignore", "include"].contains(privateFilesDecision ?? "") { return false }
        }
        return true
    }
}
