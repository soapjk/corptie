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
                VStack(alignment: .leading, spacing: 20) {
                    DeletionHeader(task: task)
                    if let errorMessage {
                        ScrollView {
                            Text(errorMessage).foregroundStyle(.red)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .textSelection(.enabled)
                        }
                        .frame(maxHeight: 240)
                        .fixedSize(horizontal: false, vertical: true)
                    } else {
                        ProgressView(L10n("正在检查删除影响…")).controlSize(.small)
                    }
                    HStack(spacing: 12) {
                        Spacer()
                        DeletionCancelButton(onCancel: onCancel)
                        if errorMessage != nil {
                            Button {
                                self.errorMessage = nil
                                inspectionAttempt += 1
                            } label: {
                                Text(L10n("重试")).font(.system(size: 15, weight: .semibold))
                                    .frame(minWidth: 90, minHeight: 38)
                            }
                            .buttonStyle(.corptiePrimary)
                        }
                    }
                }
                .padding(24)
                .frame(width: 548)
                .background(WorkbenchStyle.canvas)
            }
        }
        .task(id: inspectionAttempt) {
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
    @Environment(\.colorScheme) private var scheme

    private var artifacts: [CorptieWorkerSessionDeletionArtifact] { plan.artifacts ?? [] }

    var body: some View {
        let review = TaskDeletionReview(plan: plan, deleteWorktree: deleteWorktree, selection: options)
        let content = VStack(alignment: .leading, spacing: 20) {
            DeletionHeader(task: task, reason: cleanupReason)
            codeStatus
            VStack(alignment: .leading, spacing: 0) {
                scope
                resolutionOptions(review)
                if review.controls.stopBackground || !review.processes.isEmpty {
                    processSummary(review).padding(.top, 8)
                }
            }
        }
        .padding(.horizontal, 25)
        .padding(.top, 24)
        .padding(.bottom, 20)
        .frame(maxWidth: .infinity, alignment: .leading)

        return VStack(spacing: 0) {
            ViewThatFits(in: .vertical) {
                content.fixedSize(horizontal: false, vertical: true)
                ScrollView { content }
            }
            .frame(maxHeight: 510)
            .fixedSize(horizontal: false, vertical: true)
            Divider()
            footer(review)
        }
        .frame(width: 548)
        .background(WorkbenchStyle.canvas)
    }

    @ViewBuilder private var codeStatus: some View {
        if let warning = plan.codeWarning {
            let ink = scheme == .dark ? Color(red: 1, green: 0.78, blue: 0.46)
                                       : Color(red: 0.49, green: 0.27, blue: 0.04)
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: deleteWorktree ? "exclamationmark.triangle.fill" : "info.circle")
                    .font(.system(size: 17)).foregroundStyle(deleteWorktree ? Color.orange : .secondary)
                    .padding(.top, 2).accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 3) {
                    Text(warning).font(.system(size: 15.5, weight: .semibold))
                    Text(L10n(deleteWorktree ? "删除 Worktree 和分支会丢失这些改动。" : "将保留 Worktree 和分支，这些改动不受影响。"))
                        .font(.system(size: 13))
                }
                .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
                if !plan.risks.isEmpty {
                    DeletionDetailsButton(title: L10n("查看变更")) {
                        ForEach(plan.risks.indices, id: \.self) { index in
                            let risk = plan.risks[index]
                            Text(risk.message).fontWeight(.medium)
                            ForEach(risk.files ?? [], id: \.self) { file in
                                Text(file).font(.system(.callout, design: .monospaced))
                                    .lineLimit(1).truncationMode(.middle).help(file)
                            }
                        }
                    }
                    .frame(maxHeight: .infinity)
                }
            }
            .foregroundStyle(deleteWorktree ? ink : Color.secondary)
            .padding(.horizontal, 15)
            .padding(.vertical, 16)
            .background(deleteWorktree ? Color(red: 1, green: 0.67, blue: 0.08).opacity(0.09) : Color.primary.opacity(0.04),
                        in: RoundedRectangle(cornerRadius: 10))
            .overlay {
                RoundedRectangle(cornerRadius: 10)
                    .strokeBorder(deleteWorktree ? Color.orange.opacity(0.25) : .clear)
            }
        } else if plan.worktree != nil, plan.recoveryAvailable != true {
            Label(L10n("没有未提交的改动或未合并的提交"), systemImage: "checkmark.circle")
                .foregroundStyle(.secondary)
        }
    }

    @ViewBuilder private var scope: some View {
        HStack {
            Text(L10n("删除范围")).font(.system(size: 15, weight: .semibold))
            Spacer()
            if plan.worktree != nil || !artifacts.isEmpty || !(plan.childWorkerSessionIds ?? []).isEmpty
                || !(plan.associatedWorkerSessionIds ?? []).isEmpty {
                DeletionDetailsButton(title: L10n("查看明细")) { scopeDetails }
                    .foregroundStyle(.secondary)
            }
        }
        .frame(minHeight: 24)
        .padding(.bottom, 5)

        if let tree = plan.worktree {
            HStack(spacing: 9) {
                rowLabel("arrow.triangle.branch", L10n("Worktree 和分支")).fixedSize()
                if let branch = tree.branchName, !branch.isEmpty {
                    Text(branch).font(.system(size: 12, design: .monospaced))
                        .lineLimit(1).truncationMode(.middle).foregroundStyle(.secondary)
                        .padding(.horizontal, 6).padding(.vertical, 3)
                        .background(Color.primary.opacity(0.045), in: RoundedRectangle(cornerRadius: 5))
                        .help(branch)
                }
                Spacer(minLength: 0)
                DeletionChoices(name: L10n("Worktree 和分支"), selection: $deleteWorktree, choices: [
                    (false, L10n("保留"), "worktree.keep"), (true, L10n("删除"), "worktree.delete")
                ])
                .onChange(of: deleteWorktree) { _, deleting in
                    if !deleting { options.deleteAssociatedWorkerSessions = false }
                }
            }
            .frame(minHeight: 48)
        }
        if !artifacts.isEmpty {
            if plan.worktree != nil { Divider() }
            HStack {
                rowLabel("doc.on.doc", L10nFormat("%d 个 Artifact", artifacts.count))
                Spacer()
                DeletionChoices(name: L10n("Artifact 处理"), selection: $artifactDisposition, choices: [
                    (.retain, L10n("留在原地"), "artifact.retain"),
                    (.project, L10n("移入项目"), "artifact.project"),
                    (.delete, L10n("删除"), "artifact.delete")
                ])
            }
            .frame(minHeight: 48)
        }
        if let summary = plan.linkedDeletionSummary {
            if plan.worktree != nil || !artifacts.isEmpty { Divider() }
            HStack {
                rowLabel("list.bullet.indent", summary)
                Spacer()
                Text(L10n("一并删除")).foregroundStyle(.secondary).fixedSize()
            }
            .frame(minHeight: 48)
        } else if plan.worktree == nil, artifacts.isEmpty {
            Text(L10n("仅删除此任务")).foregroundStyle(.secondary).frame(minHeight: 32)
        }
        if plan.parentWorkerSessionId != nil {
            Text(L10n("删除此会话及其子会话；已合入父分支的代码不受影响。"))
                .font(.callout).foregroundStyle(.secondary).padding(.vertical, 5)
        }
    }

    private func rowLabel(_ symbol: String, _ title: String) -> some View {
        HStack(spacing: 9) {
            Image(systemName: symbol).foregroundStyle(.secondary)
                .frame(width: 18).accessibilityHidden(true)
            Text(title).fixedSize(horizontal: false, vertical: true)
        }
        .font(.system(size: 14, weight: .medium))
    }

    @ViewBuilder private var scopeDetails: some View {
        Text(task.title).font(.headline)
        if let tree = plan.worktree {
            if let branch = tree.branchName { Text(branch).font(.system(.body, design: .monospaced)) }
            if let path = tree.path {
                Text(path).lineLimit(1).truncationMode(.middle).help(path)
                    .font(.system(.callout, design: .monospaced)).foregroundStyle(.secondary)
            }
        }
        if !artifacts.isEmpty {
            Divider()
            Text(L10nFormat("%d 个 Artifact", artifacts.count)).fontWeight(.semibold)
            ForEach(artifacts) { artifact in Text(artifact.title) }
        }
        if let children = plan.childWorkerSessionIds, !children.isEmpty {
            Divider()
            Text(L10nFormat("%d 个子任务", children.count)).fontWeight(.semibold)
            ForEach(children, id: \.self) { id in Text(id).font(.callout.monospaced()) }
        }
        if deleteWorktree, let related = plan.associatedWorkerSessionIds, !related.isEmpty {
            Divider()
            Text(L10n("共用 Worktree 的关联任务")).fontWeight(.semibold)
            ForEach(related, id: \.self) { id in Text(id).font(.callout.monospaced()) }
        }
    }

    @ViewBuilder private func resolutionOptions(_ review: TaskDeletionReview) -> some View {
        if review.requiresSessionStop {
            Toggle(L10n("停止正在运行的会话后删除"), isOn: $options.stopRunning)
                .padding(.vertical, 6)
        }
        if review.controls.cancelStartup {
            Toggle(L10n("中断启动后删除"), isOn: $options.cancelStartup).padding(.vertical, 6)
        }
        if review.controls.deleteAssociatedWorkerSessions {
            let count = plan.associatedWorkerSessionIds?.count ?? 0
            let label = count > 0 ? L10nFormat("一并删除共用 Worktree 的 %d 个关联任务", count) : L10n("一并删除共用 Worktree 的关联任务")
            Toggle(label, isOn: $options.deleteAssociatedWorkerSessions).padding(.vertical, 6)
        }
        if review.controls.cancelIntegration {
            Toggle(L10n("取消占用的集成作业后删除"), isOn: $options.cancelIntegration).padding(.vertical, 6)
        }
        let messages = review.blockingMessages
        ForEach(messages.indices, id: \.self) { index in
            Label(messages[index], systemImage: "exclamationmark.circle")
                .foregroundStyle(.red).fixedSize(horizontal: false, vertical: true)
                .padding(.vertical, 6)
        }
    }

    @ViewBuilder private func processSummary(_ review: TaskDeletionReview) -> some View {
        if review.processes.isEmpty {
            Label(L10n("将停止后台进程，未保存的内容可能丢失。"), systemImage: "info.circle")
                .foregroundStyle(.secondary)
        } else {
            let title = review.controls.stopBackground
                ? L10nFormat("将停止 %d 个后台进程，未保存的内容可能丢失。", review.processes.count)
                : L10n("查看占用工作区的进程")
            DeletionDetailsButton(title: title, isProcess: true) {
                TaskDeletionProcessDetails(processes: review.processes)
            }
            .foregroundStyle(Color.primary.opacity(0.76))
        }
    }

    private func footer(_ review: TaskDeletionReview) -> some View {
        let title = review.controls.stopBackground ? "停止进程并删除" : (plan.recoveryAvailable == true ? "继续清理" : "删除")
        return HStack(spacing: 12) {
            Text(L10n("删除后无法撤销")).foregroundStyle(Color.primary.opacity(0.72))
            Spacer(minLength: 0)
            DeletionCancelButton(onCancel: onCancel)
            Button(role: .destructive) {
                onDelete(true, deleteWorktree, artifactDisposition, review.options)
            } label: {
                Text(L10n(title))
                    .font(.system(size: 15, weight: .semibold)).foregroundStyle(.white)
                    .padding(.horizontal, 16)
                    .frame(minWidth: 166, minHeight: 44)
                    .background(Color(red: 0.81, green: 0.19, blue: 0.22), in: RoundedRectangle(cornerRadius: 9))
                    .contentShape(Rectangle())
            }
            .buttonStyle(.corptieShaped)
            .disabled(!review.blockers.isEmpty)
            .accessibilityIdentifier("task.deletion.confirm")
        }
        .padding(.horizontal, 25)
        .padding(.top, 17)
        .padding(.bottom, 20)
    }
}

private struct DeletionHeader: View {
    let task: CorptieWorkerSession
    var reason: String? = nil

    var body: some View {
        HStack(spacing: 13) {
            Image(systemName: "trash").font(.system(size: 22, weight: .medium))
                .foregroundStyle(.red).frame(width: 46, height: 46)
                .background(Color.red.opacity(0.085), in: RoundedRectangle(cornerRadius: 13))
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 3) {
                Text(L10n("删除任务？")).font(.system(size: 20, weight: .semibold))
                Text(task.title).font(.system(size: 14, weight: .medium)).foregroundStyle(Color.primary.opacity(0.8))
                    .lineLimit(2).truncationMode(.middle).help(task.title)
            }
            if let reason {
                Spacer(minLength: 0)
                Text(reason).font(.callout).foregroundStyle(.secondary)
                    .multilineTextAlignment(.trailing).frame(maxWidth: 160, alignment: .trailing)
            }
        }
        .accessibilityElement(children: .combine)
    }
}

private struct DeletionCancelButton: View {
    let onCancel: () -> Void

    var body: some View {
        Button(role: .cancel, action: onCancel) {
            Text(L10n("取消")).font(.system(size: 15, weight: .semibold))
                .frame(minWidth: 106, minHeight: 44)
                .background(WorkbenchStyle.canvas, in: RoundedRectangle(cornerRadius: 9))
                .overlay { RoundedRectangle(cornerRadius: 9).strokeBorder(Color.primary.opacity(0.16)) }
                .contentShape(Rectangle())
        }
        .buttonStyle(.corptieShaped)
        .keyboardShortcut(.cancelAction)
        .accessibilityIdentifier("task.deletion.cancel")
    }
}

private struct DeletionChoices<Value: Equatable>: View {
    let name: String
    @Binding var selection: Value
    let choices: [(value: Value, label: String, id: String)]
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let fill = scheme == .dark ? Color(white: 0.32) : Color.white
        HStack(spacing: 1) {
            ForEach(choices.indices, id: \.self) { index in
                let choice = choices[index]
                let selected = selection == choice.value
                Button {
                    selection = choice.value
                } label: {
                    Text(choice.label).font(.system(size: 13, weight: selected ? .semibold : .medium))
                        .foregroundStyle(selected ? Color.primary : Color.primary.opacity(0.72))
                        .padding(.leading, selected ? 24 : 17)
                        .padding(.trailing, selected ? 10 : 17)
                        .overlay(alignment: .leading) {
                            if selected {
                                Image(systemName: "checkmark").font(.system(size: 10, weight: .bold))
                                    .padding(.leading, 8).accessibilityHidden(true)
                            }
                        }
                        .frame(minWidth: 64, minHeight: 26)
                        .background(selected ? fill : .clear, in: RoundedRectangle(cornerRadius: 6))
                        .contentShape(Rectangle())
                }
                .buttonStyle(.corptieShaped)
                .accessibilityLabel("\(name) · \(choice.label)")
                .accessibilityIdentifier("task.deletion.\(choice.id)")
                .accessibilityAddTraits(selected ? .isSelected : [])
            }
        }
        .fixedSize()
        .padding(3)
        .background(Color.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 8))
        .accessibilityElement(children: .contain)
    }
}

private struct DeletionDetailsButton<Details: View>: View {
    let title: String
    var isProcess = false
    @ViewBuilder let details: () -> Details
    @State private var isPresented = false

    var body: some View {
        Button { isPresented = true } label: {
            HStack(spacing: isProcess ? 8 : 4) {
                if isProcess { Image(systemName: "info.circle").accessibilityHidden(true) }
                Text(title).fixedSize(horizontal: !isProcess, vertical: true)
                if isProcess { Spacer(minLength: 0) }
                Image(systemName: "chevron.right").font(.system(size: 11, weight: .medium))
                    .accessibilityHidden(true)
            }
            .font(.system(size: 13, weight: isProcess ? .regular : .medium))
            .frame(minHeight: isProcess ? 38 : 24)
            .padding(.horizontal, isProcess ? 11 : 0)
            .background(isProcess ? Color.primary.opacity(0.045) : .clear, in: RoundedRectangle(cornerRadius: 8))
            .contentShape(Rectangle())
        }
        .buttonStyle(.corptieShaped)
        .conversationCard(isPresented: $isPresented, above: isProcess) {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 8, content: details)
                    .foregroundStyle(Color.primary)
                    .textSelection(.enabled)
                    .padding(16)
            }
            .frame(width: 420)
            .frame(minHeight: 88, maxHeight: 350)
            .fixedSize(horizontal: false, vertical: true)
        }
    }
}
