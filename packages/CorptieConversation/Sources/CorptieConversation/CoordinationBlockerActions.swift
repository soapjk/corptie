import SwiftUI
import CorptieClientCore

/// Loaded only for the selected assignment. Mutations are scoped to the
/// operation the user inspected, even if the task starts another operation.
struct CoordinationBlockerActions: View {
    let item: ClientCoordinationProgressItem
    let progress: ClientCoordinationProgress
    let api: (() async throws -> ClientDetailAPI)?
    let open: (String) -> Void
    @State private var startup: ClientTaskStartup?
    @State private var delivery: ClientChildDelivery?
    @State private var gitJob: ClientWorktreeJob?
    @State private var busy = false
    @State private var feedback: String?

    private var startupPhase: Bool { item.phase == "preparation" }
    private var deliveryPhase: Bool { ["delivery", "reclamation"].contains(item.phase ?? "") }
    private var supportsLookup: Bool { api != nil && item.taskId != nil && (startupPhase || deliveryPhase) }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let operation = delivery {
                Text(verbatim: operation.operationId).font(.caption.monospaced()).textSelection(.enabled)
                if let reason = operation.errorMessage, reason != item.reason { Text(reason).font(.caption) }
            }
            if let job = gitJob {
                Text(verbatim: "\(job.id) · \(job.status) · \(job.phase)").font(.caption).textSelection(.enabled)
                if let reason = job.diagnosticText ?? job.errorSummary ?? job.error {
                    WorktreeErrorDetailsView(reason)
                }
            }
            if let job = gitJob, let review = job.collisionReview {
                Button {
                    copyResourceText("请处理 Git 作业 " + job.id + " 的同名未跟踪文件。目标工作树：" + review.targetPath
                        + "，固定来源：" + review.source + "。逐文件比较以下差异，给出保留父版本、采用来源版本或合并两者的判断。保留双方原始内容，涉及取舍时让我决定。处理后重试原作业。\n"
                        + review.differentFiles.joined(separator: "\n"))
                    open(progress.parentSessionId)
                } label: { Text("复制文件差异清单并打开父会话", bundle: .module) }
            }
            if let job = gitJob, job.availableActions?.contains("retry") == true, let session = item.sessionId {
                Button { Task { await retryGit(job.id, session: session) } } label: { Text("重试这个 Git 作业", bundle: .module) }
            }
            if let startup, startup.error != nil { Text(LocalizedStringKey(startup.reasonKey), bundle: .module).font(.caption) }
            if let feedback { Text(feedback).font(.caption).textSelection(.enabled) }
            if item.state == "waiting_input", let target = item.sessionId {
                Button { open(target) } label: { Text("去子会话补充输入", bundle: .module) }
            }
            if let startup, startup.canRetry, let operation = startup.startupOperationId {
                Button { Task { await retryStartup(startup.taskId, operation) } } label: { Text("重试这次启动", bundle: .module) }
            }
            if let delivery, delivery.canRetry, item.state != "paused",
               !["SHADOW_REVIEW_CHANGED","CHILD_PAUSED_BY_USER"].contains(delivery.errorCode ?? "") {
                Button { Task { await retryDelivery(delivery.id) } } label: { Text("重试这项交付作业", bundle: .module) }
            }
            if supportsLookup { Button { Task { await inspect() } } label: { Text("核对最新作业状态", bundle: .module) } }
            if item.state == "paused", let session = item.sessionId {
                Button { open(session) } label: { Text("查看暂停与恢复选项", bundle: .module) }
            }
            Button {
                let context = [item.taskId, delivery?.id, gitJob?.id, startup?.startupOperationId, item.id]
                    .compactMap { $0 }.joined(separator: " · ")
                copyResourceText("请处理「" + item.title + "」的阻塞。当前状态：" + item.statusTitle + "。" + item.reason
                    + "\n关联记录：" + context + "。请核对原作业及当前结果，说明并处理可恢复的问题。")
                open(progress.parentSessionId)
            } label: { Text("复制处理请求并打开父会话", bundle: .module) }
            Button {
                copyResourceText([item.title, item.statusTitle, item.reason, item.taskId, item.id,
                                  delivery?.id, gitJob?.id, startup?.startupOperationId].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: "\n"))
            } label: { Text("复制阻塞详情", bundle: .module) }
        }
        .buttonStyle(.borderless).font(.caption)
        .disabled(busy)
        .task(id: item.id) { await inspect() }
    }

    @MainActor private func inspect() async {
        guard supportsLookup, !busy, let taskID = item.taskId, let api else { return }
        busy = true
        defer { busy = false }
        startup = nil
        delivery = nil
        gitJob = nil
        feedback = nil
        do {
            let client = try await api()
            if startupPhase {
                let record = try await client.coordinationStartup(sessionID: progress.parentSessionId).status(taskId: taskID)
                try Task.checkCancellation()
                guard record.taskId == taskID else { return }
                startup = record
                feedback = record.status
            } else {
                let record = try await client.coordinationWorktrees.hierarchyAPI.childDelivery(taskID: taskID)
                try Task.checkCancellation()
                guard record.taskId == taskID else { return }
                delivery = record.operation
                feedback = record.operation?.state ?? String(localized: "尚未登记交付作业", bundle: .module)
                if let id = record.operation?.gitJobId {
                    let job = try await client.coordinationWorktrees.job(id)
                    try Task.checkCancellation()
                    gitJob = job
                }
            }
        } catch is CancellationError {} catch { feedback = error.localizedDescription }
    }

    @MainActor private func retryGit(_ id: String, session: String) async {
        guard !busy, let api else { return }
        busy = true
        defer { busy = false }
        do {
            gitJob = try await api().coordinationWorktrees.jobAction(id, action: "retry", sessionID: session)
            feedback = gitJob?.status
        } catch { gitJob = nil; feedback = error.localizedDescription }
    }

    @MainActor private func retryStartup(_ taskID: String, _ operation: String) async {
        guard !busy, let api else { return }
        busy = true
        defer { busy = false }
        do {
            startup = try await api().coordinationStartup(sessionID: progress.parentSessionId).retry(taskId: taskID, startupOperationId: operation)
            feedback = startup?.status
        } catch { startup = nil; feedback = error.localizedDescription }
    }
    @MainActor private func retryDelivery(_ operation: String) async {
        guard !busy, let api else { return }
        busy = true
        defer { busy = false }
        do {
            delivery = try await api().coordinationWorktrees.hierarchyAPI.retryChildDelivery(operationID: operation)
            feedback = delivery?.state
        } catch { delivery = nil; feedback = error.localizedDescription }
    }
}
