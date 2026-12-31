import SwiftUI
import CorptieClientCore

/// One snapshot per explicit review. Git inspection runs through the supplied
/// async service, never from body or once per rendered target row.
public struct WorktreeRollbackReviewView: View {
    @Environment(\.conversationStrings) private var strings
    private let phase: String?
    private let prepare: () async throws -> ClientWorktreeRollbackState
    private let confirm: (String, Bool, Bool) async throws -> Void
    private let resume: (() async throws -> Void)?
    private let requestStop: (() -> Void)?
    @Environment(\.dismiss) private var dismiss
    @State private var state: ClientWorktreeRollbackState?
    private var preview: ClientWorktreeRollbackPreview? {
        if case let .reviewing(review, _) = state { return review }
        return nil
    }
    @State private var loading = true
    @State private var executing = false
    @State private var error: String?
    @State private var generation = 0
    @State private var discardChanges = false
    @State private var includeAdditionalCommits = false

    public init(phase: String? = nil, prepare: @escaping () async throws -> ClientWorktreeRollbackState,
                confirm: @escaping (String, Bool, Bool) async throws -> Void,
                resume: (() async throws -> Void)? = nil, requestStop: (() -> Void)? = nil) {
        self.requestStop = requestStop
        self.phase = phase; self.prepare = prepare; self.confirm = confirm; self.resume = resume
    }

    private var hasEdits: Bool { preview?.targets.contains { $0.requiresPreservation } == true }
    private var hasAdditionalHistory: Bool { preview?.targets.contains { !$0.additionalCommits.isEmpty || $0.published } == true }
    private var needsGitRecovery: Bool { preview?.targets.contains {
        ["resolve_git_operation", "review_diverged_history", "resolve_untracked_collision"].contains($0.mode)
    } == true }

    public var body: some View {
        Group {
            #if os(iOS)
            ScrollView { review }
            #else
            review
            #endif
        }
        .interactiveDismissDisabled(executing)
        .onChange(of: phase) { _, updated in
            guard !executing else { return }
            if ["completed", "canceled_rolled_back", "canceled"].contains(updated ?? "") {
                dismiss()
            } else if !loading, ["rollback_review", "outcome_unknown", "cancellation_cleanup_failed"].contains(updated ?? "") {
                generation += 1
            }
        }
        .task(id: generation) {
            loading = true; error = nil; state = nil
            discardChanges = false; includeAdditionalCommits = false
            defer { loading = false }
            do {
                let result = try await prepare()
                try Task.checkCancellation()
                state = result
                if result == .finished { dismiss() }
            } catch is CancellationError { }
            catch { self.error = error.localizedDescription }
        }
    }

    private var review: some View {
        #if os(iOS)
        let actions = AnyLayout(VStackLayout(alignment: .leading, spacing: 12))
        #else
        let actions = AnyLayout(HStackLayout())
        #endif
        return VStack(alignment: .leading, spacing: 14) {
            Text("取消并回滚本次合并", bundle: .module).font(.headline)
            Text("后续合并步骤将停止。确认后，所列目标分支恢复到本轮合并起点；来源 Worktree 已生成的提交保留。", bundle: .module)
                .font(.callout)
            if loading {
                ProgressView(strings("正在读取回滚范围…"))
            } else {
                switch state {
                case .stopping:
                    Text("已请求暂停，等待当前步骤结束。", bundle: .module).accessibilityIdentifier("worktree.rollback.stopping")
                case .rollingBack:
                    Text("回滚已开始，正在核验目标分支。", bundle: .module).accessibilityIdentifier("worktree.rollback.running")
                case let .blocked(reason):
                    WorktreeErrorDetailsView(reason)
                default:
                    EmptyView()
                }
            }
            if let preview {
                let targets = LazyVStack(alignment: .leading, spacing: 12) {
                    ForEach(preview.targets) { target in
                        VStack(alignment: .leading, spacing: 5) {
                            Text(target.branchName ?? target.worktreeId).font(.subheadline.bold())
                            Text(target.path).font(.caption).textSelection(.enabled)
                            Text("当前：\(target.currentHead)\n恢复到：\(target.baselineHead)")
                                .font(.caption.monospaced()).textSelection(.enabled)
                            if target.mode == "already_restored" { Text("已在合并起点，无需重复回滚。", bundle: .module).font(.caption) }
                            if !target.additionalCommits.isEmpty {
                                Text("以下额外提交也将从本地目标分支撤下：", bundle: .module).foregroundStyle(.orange)
                                ForEach(target.additionalCommits, id: \.self) { Text($0).font(.caption.monospaced()).textSelection(.enabled) }
                            }
                            if target.published {
                                Text("本轮结果已出现在远程跟踪历史中。此次只恢复本地分支，远程分支不会回滚。", bundle: .module)
                                    .font(.caption).foregroundStyle(.orange)
                            }
                            if target.restoresLocalChanges == true {
                                Text("将恢复合并前的暂存、未暂存和未跟踪文件。", bundle: .module).font(.caption)
                            }
                            ForEach(target.blockingPaths ?? [], id: \.self) { path in
                                Text("回滚会覆盖未跟踪路径：\(path)").font(.caption).foregroundStyle(.orange).textSelection(.enabled)
                            }
                            ForEach(target.changedFiles, id: \.self) { Text($0).font(.caption.monospaced()).textSelection(.enabled) }
                        }
                        Divider()
                    }
                    if preview.targets.isEmpty { Text("本轮尚未写入合并结果，可以直接结束任务。", bundle: .module) }
                }
                #if os(iOS)
                targets
                #else
                ScrollView { targets }.frame(minHeight: 100, maxHeight: 320)
                #endif
                if hasEdits {
                    Toggle(strings("确认放弃上面列出的未提交及冲突解决修改；需要保留时请先自行保存，再刷新范围。"), isOn: $discardChanges)
                }
                if hasAdditionalHistory {
                    Toggle(strings("确认恢复上述本地分支起点，包括撤下列出的额外提交及已发布合并结果。"), isOn: $includeAdditionalCommits)
                }
                if needsGitRecovery {
                    Text("请先处理列出的阻塞项，再刷新回滚范围。", bundle: .module)
                        .foregroundStyle(.orange).textSelection(.enabled)
                }
            }
            if let error { WorktreeErrorDetailsView(error) }
            actions {
                Button(strings("关闭")) { dismiss() }
                    #if os(iOS)
                    .buttonStyle(.corptieActionRow)
                    #else
                    .buttonStyle(.corptieInline)
                    #endif
                    .disabled(executing)
                if let requestStop {
                    Button(strings("停止任务，保留已合并结果")) {
                        requestStop()
                        dismiss()
                    }
                    .rollbackActionStyle()
                    .disabled(loading || executing)
                    .accessibilityIdentifier("worktree.rollback.stop-keep")
                }
                if case .reviewing(_, canResume: true) = state, let resume {
                    Button(strings("返回并继续合并")) {
                        executing = true; error = nil
                        Task {
                            do { try await resume(); dismiss() }
                            catch { self.error = error.localizedDescription }
                            executing = false
                        }
                    }.rollbackActionStyle().disabled(loading || executing || preview == nil)
                }
            }
            actions {
                Button(strings("刷新回滚范围")) { generation += 1 }.rollbackActionStyle().disabled(loading || executing)
                #if os(macOS)
                Spacer()
                #endif
                if executing { ProgressView(strings("正在回滚并核验…")) }
                Button(strings("确认取消并回滚"), role: .destructive) {
                    guard let preview else { return }
                    executing = true; error = nil
                    Task {
                        do {
                            try await confirm(preview.id, discardChanges, includeAdditionalCommits)
                            dismiss()
                        } catch {
                            self.error = error.localizedDescription
                            self.state = nil
                            discardChanges = false; includeAdditionalCommits = false
                        }
                        executing = false
                    }
                }
                .rollbackActionStyle()
                .disabled(loading || executing || preview == nil || needsGitRecovery
                    || hasEdits && !discardChanges || hasAdditionalHistory && !includeAdditionalCommits)
                .accessibilityIdentifier("worktree.rollback.confirm")
            }
        }
        .padding(20)
    }
}

private extension View {
    func rollbackActionStyle() -> some View {
        #if os(iOS)
        buttonStyle(.corptieActionRow)
        #else
        buttonStyle(.corptieAction)
        #endif
    }
}

public struct WorktreeIntegrationCancellationDialog: ViewModifier {
    @Binding var jobID: String?
    let confirm: (String) -> Void

    @Environment(\.conversationStrings) private var strings

    public init(jobID: Binding<String?>, confirm: @escaping (String) -> Void) {
        _jobID = jobID
        self.confirm = confirm
    }

    public func body(content: Content) -> some View {
        content.confirmationDialog(
            strings("停止任务并保留已合并结果？"),
            isPresented: Binding(
                get: { jobID != nil },
                set: { if !$0 { jobID = nil } }
            ),
            titleVisibility: .visible,
            presenting: jobID
        ) { selectedJobID in
            Button(strings("停止任务"), role: .destructive) {
                jobID = nil
                confirm(selectedJobID)
            }
            Button(strings("取消"), role: .cancel) {}
        } message: { _ in
            Text(strings("当前步骤安全停止后，将保留已合并的提交，不会回滚。"))
        }
    }
}
