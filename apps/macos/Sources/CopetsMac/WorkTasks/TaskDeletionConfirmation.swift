import SwiftUI
import CorptieClientCore
import CorptieConversation

extension CorptieWorkerSession {
    func deletionTarget(for session: TaskSession?) -> Self {
        guard let session else { return self }
        var target = self
        let matches = !session.isCoordinationShadow && session.workerSessionId == id
            && (session.projectId == nil || session.projectId == projectId)
        target.logicalSessionId = matches ? (session.logicalSessionId ?? session.external?.logicalSessionId) : nil
        return target
    }
}

struct TaskDeletionInspectionView<Confirmation: View>: View {
    let task: CorptieWorkerSession
    let client: EntityAPIClient
    let onCancel: () -> Void
    @ViewBuilder let confirmation: (CorptieWorkerSession, CorptieWorkerSessionDeletionPlan) -> Confirmation

    @State private var inspected: (task: CorptieWorkerSession, plan: CorptieWorkerSessionDeletionPlan)?
    @State private var errorMessage: String?
    @State private var inspectionAttempt = 0

    var body: some View {
        Group {
            if let inspected {
                confirmation(inspected.task, inspected.plan)
            } else {
                VStack(alignment: .leading, spacing: 16) {
                    Text(task.title).font(.headline)
                    if let errorMessage {
                        Text(errorMessage).foregroundStyle(.red)
                        Button(L10n("重试")) { inspectionAttempt += 1 }.buttonStyle(.corptieAction)
                    } else {
                        ProgressView(L10n("正在检查删除影响…"))
                    }
                    HStack {
                        Button(L10n("取消"), role: .cancel, action: onCancel).buttonStyle(.corptieInline)
                        Spacer()
                        Button(L10n("删除"), role: .destructive) {}.buttonStyle(.corptieAction).disabled(true)
                    }
                }
                .padding(20)
                .frame(width: 520)
            }
        }
        .task(id: inspectionAttempt) {
            errorMessage = nil
            let result = await client.inspectWorkerSessionDeletion(task: task)
            guard !Task.isCancelled else { return }
            if let result {
                inspected = (task, result)
            } else {
                errorMessage = client.errorMessage ?? L10n("Unable to inspect CorptieTask deletion.")
            }
        }
    }
}

struct CorptieTaskDeletionConfirmationView: View {
    let task: CorptieWorkerSession
    let plan: CorptieWorkerSessionDeletionPlan
    var cleanupReason: String? = nil
    let onCancel: () -> Void
    let onMergeFirst: () -> Void
    let onDelete: (
        _ force: Bool,
        _ deleteWorktree: Bool,
        _ artifactDisposition: CorptieWorkerSessionArtifactDisposition,
        _ options: ClientWorkerSessionDeletionOptions
    ) -> Void

    @State private var options = ClientWorkerSessionDeletionOptions()
    @State private var deleteWorktree = true
    @State private var artifactDisposition: CorptieWorkerSessionArtifactDisposition = .delete

    private var artifacts: [CorptieWorkerSessionDeletionArtifact] { plan.artifacts ?? [] }
    private var effectiveBlockers: [CorptieWorkerSessionDeletionRisk] {
        plan.blockers.filter { (deleteWorktree || TaskDeletionConfirmationPolicy.isTaskLevelBlocker($0.code)) && !options.resolves($0.code) }
    }

    var body: some View {
        let visible = TaskDeletionOptionVisibility(blockerCodes: plan.blockers.lazy.map(\.code),
                                                   childCount: plan.childWorkerSessionIds?.count ?? 0)
        VStack(alignment: .leading, spacing: 16) {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
            Label(
                L10n("删除 CorptieTask"),
                systemImage: "exclamationmark.triangle.fill"
            )
            .font(.title3.weight(.semibold))
            .foregroundStyle(Color.primary)

            Text(task.title).font(.headline)
            if let cleanupReason {
                Text(cleanupReason).font(.callout.weight(.medium)).foregroundStyle(.orange)
            }
            if plan.parentWorkerSessionId != nil {
                Text(L10n("删除此会话及其子会话；已合入父分支的代码不受影响。"))
                    .font(.callout).foregroundStyle(.secondary)
            }

            Text(L10nFormat(
                "删除此 CorptieTask 将永久删除 %d 个关联会话及完整会话历史。Worktree 和 Artifact 将按下方选项处理。此操作无法撤销。",
                plan.associatedSessionCount
            ))
            .font(.callout.weight(.semibold))
            .foregroundStyle(.red)

            if let worktree = plan.worktree {
                VStack(alignment: .leading, spacing: 4) {
                    Text(L10n("关联的专属 Worktree")).font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                    if let path = worktree.path { Text(path).font(.system(.caption, design: .monospaced)).textSelection(.enabled) }
                    Text(worktree.branchName ?? L10n("未知分支")).font(.system(.caption, design: .monospaced))
                }
                .padding(10)
                .background(Color.primary.opacity(0.045), in: RoundedRectangle(cornerRadius: 8))
                Toggle(L10n("删除关联的 Worktree 和分支"), isOn: $deleteWorktree)
            } else {
                Text(L10n("此 CorptieTask 没有关联专属 Worktree；不会执行 Worktree 或分支清理。"))
                    .font(.callout).foregroundStyle(.secondary)
            }

            if !artifacts.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    Text(L10nFormat("Artifact 处理（%d 个）", artifacts.count))
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.secondary)
                    Picker(L10n("Artifact 处理"), selection: $artifactDisposition) {
                        Text(L10n("删除")).tag(CorptieWorkerSessionArtifactDisposition.delete)
                        Text(L10n("移入项目层级")).tag(CorptieWorkerSessionArtifactDisposition.project)
                        Text(L10n("留在原地")).tag(CorptieWorkerSessionArtifactDisposition.retain)
                    }
                    .pickerStyle(.radioGroup)
                    ForEach(artifacts.prefix(5)) { artifact in
                        Text(artifact.title).font(.caption).foregroundStyle(.secondary)
                    }
                }
                .padding(10)
                .background(Color.primary.opacity(0.045), in: RoundedRectangle(cornerRadius: 8))
            }

            let processes = plan.blockers.flatMap { $0.processes ?? [] }
            if !processes.isEmpty {
                TaskDeletionProcessDetails(processes: processes)
            }
            if !effectiveBlockers.isEmpty {
                riskList(title: L10n("当前无法安全删除"), risks: effectiveBlockers, color: .red)
            }
            if deleteWorktree, !plan.risks.isEmpty {
                riskList(title: L10n("可能丢失的内容"), risks: plan.risks, color: .orange)
            }

            if visible.stopRunning {
                Toggle(L10n("停止关联会话和后台工作后删除"), isOn: $options.stopRunning)
            }
            if visible.cancelStartup {
                Toggle(L10n("中断启动后删除"), isOn: $options.cancelStartup)
            }
            if visible.deleteAssociatedWorkerSessions {
                Toggle(L10n("一并删除共用 Worktree 的关联任务"), isOn: $options.deleteAssociatedWorkerSessions)
                Text((plan.associatedWorkerSessionIds ?? []).joined(separator: "\n")).font(.caption).foregroundStyle(.secondary)
            }
            if visible.cancelIntegration {
                Toggle(L10n("取消占用的集成作业后删除"), isOn: $options.cancelIntegration)
            }
            if visible.childCount > 0 {
                Text(L10nFormat("将级联删除 %d 个子任务。", visible.childCount)).font(.callout).foregroundStyle(.secondary)
            }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .frame(maxHeight: 600)
            .fixedSize(horizontal: false, vertical: true)
            HStack {
                Spacer()
                Button(L10n("取消"), role: .cancel, action: onCancel).buttonStyle(.corptieInline)
                if visible.stopBackground {
                    Button(L10n("停止后台进程并删除"), role: .destructive) {
                        var stoppingOptions = options
                        stoppingOptions.stopRunning = true
                        onDelete(true, deleteWorktree, artifactDisposition, stoppingOptions)
                    }
                    .buttonStyle(.corptieAction)
                    .disabled(effectiveBlockers.contains { !["SESSION_BUSY", "TASK_BACKGROUND_WORK_RUNNING"].contains($0.code) })
                }
                Button(L10n(plan.recoveryAvailable == true ? "继续清理" : "删除"), role: .destructive) {
                    onDelete(true, deleteWorktree, artifactDisposition, options)
                }.buttonStyle(.corptieAction).disabled(!effectiveBlockers.isEmpty)
            }
        }
        .padding(20)
        .frame(width: 520)
    }

    private func riskList(title: String, risks: [CorptieWorkerSessionDeletionRisk], color: Color) -> some View {
        VStack(alignment: .leading, spacing: 7) {
            Text(title).font(.caption.weight(.semibold)).foregroundStyle(color)
            ForEach(risks) { risk in
                VStack(alignment: .leading, spacing: 3) {
                    Label(risk.message, systemImage: "exclamationmark.circle")
                    ForEach((risk.files ?? []).prefix(8), id: \.self) { file in
                        Text(file).font(.system(.caption2, design: .monospaced)).foregroundStyle(.secondary)
                    }
                }
                .font(.callout)
            }
        }
    }
}
