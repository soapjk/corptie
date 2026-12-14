import SwiftUI
import CorptieClientCore

public struct ProjectGitSettingsButton: View {
    let projectID: String
    let name: String
    let branch: String?
    let compact: Bool
    let api: @MainActor () async throws -> ClientProjectGitAPI
    let completion: (OperationNotificationEvent, String?) -> Void
    @State private var showing = false
    @State private var updatedBranch: String?

    public init(projectID: String, name: String, branch: String?, compact: Bool = false,
                api: @escaping @MainActor () async throws -> ClientProjectGitAPI,
                completion: @escaping (OperationNotificationEvent, String?) -> Void) {
        self.projectID = projectID
        self.name = name
        self.branch = branch
        self.compact = compact
        self.api = api
        self.completion = completion
    }

    public var body: some View {
        Group {
            if compact {
                Button { showing = true } label: {
                    Image(systemName: "arrow.triangle.branch")
                        .frame(width: 26, height: 26).contentShape(Rectangle())
                }
                .buttonStyle(ProjectPickerButtonStyle(active: showing))
                .focusEffectDisabled()
            } else {
                Button { showing = true } label: {
                    VStack(alignment: .leading, spacing: 3) {
                        Label {
                            Text("维护分支与跨版本交付", bundle: .module)
                        } icon: { Image(systemName: "arrow.triangle.branch") }
                        if let current = updatedBranch ?? branch {
                            Text(verbatim: current).font(.caption.monospaced()).foregroundStyle(.secondary)
                                .lineLimit(1).truncationMode(.middle)
                        }
                    }
                }
                .buttonStyle(.borderless)
            }
        }
        .accessibilityLabel(Text("维护分支与跨版本交付", bundle: .module))
        .accessibilityValue(ClientProjectTitle.display(name, maintenanceBranch: updatedBranch ?? branch))
        .help(Text("维护分支与跨版本交付", bundle: .module))
        .accessibilityIdentifier("project.git.settings." + projectID)
        .onChange(of: branch) { _, _ in updatedBranch = nil }
        .sheet(isPresented: $showing) {
            ProjectGitSettings(projectID: projectID, name: name, api: api) { event, next in
                if let next { updatedBranch = next }
                completion(event, next)
            }
            .id(projectID)
        }
    }
}

private struct ProjectGitSettings: View {
    let projectID: String
    let name: String
    let api: @MainActor () async throws -> ClientProjectGitAPI
    let completion: (OperationNotificationEvent, String?) -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(\.locale) private var locale
    @State private var editor: ProjectGitEditor?
    @State private var attempt = 0
    @State private var loadedAttempt: Int?
    @State private var loadFailure: String?
    @State private var unsupported = false

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text(verbatim: name).font(.headline).lineLimit(1).truncationMode(.middle)
                Spacer()
                Button { dismiss() } label: { Text("关闭", bundle: .module) }
                    .disabled(editor?.busy == true)
                    .keyboardShortcut(.cancelAction)
            }
            Divider()
            if let editor {
                if editor.completed {
                    Label {
                        Text(editor.operation == .change ? "维护分支已更换" : "跨版本交付已完成", bundle: .module)
                    } icon: { Image(systemName: "checkmark.circle") }
                    if let review = editor.review { direction(review) }
                } else if editor.draft.options.git {
                    content(editor)
                } else {
                    Text("此项目使用普通目录，没有维护分支。", bundle: .module)
                }
            } else if unsupported {
                Text("请更新目标主机以使用维护分支和跨版本交付。", bundle: .module)
            } else if let loadFailure {
                Text(loadFailure).foregroundStyle(.red).textSelection(.enabled)
                Button { attempt += 1 } label: { Text("重新读取分支", bundle: .module) }
            } else {
                ProgressView { Text("正在读取仓库…", bundle: .module) }
            }
            Spacer(minLength: 0)
        }
        .padding(18)
        #if os(macOS)
        .frame(width: 540, height: 540)
        #endif
        .interactiveDismissDisabled(editor?.busy == true)
        .task(id: attempt) {
            guard loadedAttempt != attempt else { return }
            editor = nil
            loadFailure = nil
            unsupported = false
            do {
                let draft = try await api().maintenanceDraft(.project(projectID))
                try Task.checkCancellation()
                editor = ProjectGitEditor(projectID: projectID, draft: draft)
                loadedAttempt = attempt
            } catch {
                guard !Task.isCancelled else { return }
                unsupported = ClientProjectGitAPI.isUnsupported(error)
                loadFailure = error.localizedDescription
            }
        }
    }

    private func content(_ editor: ProjectGitEditor) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 12) {
                    if let review = editor.review {
                        preview(review)
                    } else if !editor.conflicts.isEmpty {
                        conflictChoices(editor)
                    } else {
                        inputs(editor)
                    }
                }.frame(maxWidth: .infinity, alignment: .leading)
            }
            .id(editor.review?.requestId ?? editor.conflicts.first?.key)
            if let failure = editor.failure {
                Text(failure).font(.callout).foregroundStyle(.red).textSelection(.enabled).lineLimit(4)
                if editor.uncertain {
                    Text("结果未确认。重试将使用同一份预览和请求编号。", bundle: .module).font(.caption)
                }
            }
            Divider()
            HStack {
                if editor.busy {
                    ProgressView().controlSize(.small)
                } else if !editor.conflicts.isEmpty && editor.review == nil {
                    Button { editor.cancelResolutions() } label: { Text("中止处理", bundle: .module) }
                } else if editor.review == nil {
                    Button { attempt += 1 } label: { Text("重新读取分支", bundle: .module) }
                }
                Spacer()
                if let review = editor.review {
                    if !editor.uncertain {
                        Button { editor.edit() } label: { Text("返回修改", bundle: .module) }
                    }
                    if review.canExecute && (editor.failure == nil || editor.uncertain) {
                        Button { execute(editor) } label: {
                            if editor.uncertain {
                                Text("重试", bundle: .module)
                            } else {
                                Text(editor.operation == .change ? "确认更换" : "确认交付", bundle: .module)
                            }
                        }
                        .buttonStyle(.borderedProminent)
                        .accessibilityIdentifier("project.git.execute")
                    }
                } else {
                    Button { Task { await editor.preview(api: api) } } label: {
                        if !editor.conflicts.isEmpty {
                            Text("继续预览", bundle: .module)
                        } else {
                            Text(editor.needsCandidates ? "读取可选提交" : "预览", bundle: .module)
                        }
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(!editor.canPreview)
                    .accessibilityIdentifier("project.git.preview")
                }
            }
        }
        .disabled(editor.busy)
    }

    @ViewBuilder private func inputs(_ editor: ProjectGitEditor) -> some View {
        @Bindable var editor = editor
        Picker(selection: $editor.operation) {
            Text("更换维护分支", bundle: .module).tag(ProjectGitEditor.Operation.change)
            Text("跨版本交付", bundle: .module).tag(ProjectGitEditor.Operation.port)
        } label: { Text("项目操作", bundle: .module) }
        .pickerStyle(.segmented)
        .accessibilityIdentifier("project.git.operation")
        if let branch = editor.draft.options.maintenanceBranch {
            Text("当前维护分支 · \(branch)", bundle: .module).font(.callout).textSelection(.enabled)
        }
        switch editor.operation {
        case .change:
            ProjectMaintenanceFields(draft: $editor.draft, location: .project(projectID), api: api)
        case .port:
            if editor.draft.options.maintenanceBranch == nil {
                Text("请先设置当前项目的维护分支。", bundle: .module)
            } else if editor.draft.portTargets.isEmpty {
                Text("同一仓库中没有其他项目的维护分支。", bundle: .module)
            } else {
                Text("仅向所选项目的维护分支交付本次修改。", bundle: .module)
                    .font(.callout).foregroundStyle(.secondary)
                if editor.draft.portSources.count > 1 {
                    WorktreeTargetPicker(title: String(localized: "来源分支", bundle: .module, locale: locale),
                        choices: editor.draft.portSources, id: \.self, selection: $editor.source)
                }
                WorktreeTargetPicker(title: String(localized: "目标分支", bundle: .module, locale: locale),
                    choices: editor.draft.portTargets, id: \.name, selection: $editor.target)
                Picker(selection: $editor.portMode) {
                    Text("合并分支", bundle: .module).tag(ClientProjectPort.Mode.merge)
                    Text("挑选提交", bundle: .module).tag(ClientProjectPort.Mode.cherryPick)
                } label: { Text("交付方式", bundle: .module) }
                .pickerStyle(.segmented)
                .accessibilityIdentifier("project.git.port-mode")
                if let commits = editor.candidates {
                    candidates(commits, editor: editor)
                }
            }
        }
    }

    @ViewBuilder private func conflictChoices(_ editor: ProjectGitEditor) -> some View {
        Text(verbatim: "\(editor.source) → \(editor.target)").font(.headline).textSelection(.enabled)
        Text("请选择每个冲突文件要保留的完整版本。继续预览后仍需确认交付。", bundle: .module)
        ForEach(editor.conflicts) { item in
            VStack(alignment: .leading, spacing: 6) {
                Text(verbatim: item.file).textSelection(.enabled)
                Text(verbatim: String(item.step.prefix(12))).font(.caption.monospaced()).foregroundStyle(.secondary)
                Picker(selection: Binding<ClientProjectPort.Resolution.Side?>(
                    get: { editor.choices[item.key] }, set: { editor.choices[item.key] = $0 })) {
                    Text("待选择", bundle: .module).tag(nil as ClientProjectPort.Resolution.Side?)
                    Text(item.sourceDeleted ? "来源（删除）" : "来源版本", bundle: .module)
                        .tag(Optional(ClientProjectPort.Resolution.Side.source))
                    Text(item.targetDeleted ? "目标（删除）" : "目标版本", bundle: .module)
                        .tag(Optional(ClientProjectPort.Resolution.Side.target))
                } label: { Text(verbatim: item.file) }
                .labelsHidden().pickerStyle(.segmented)
            }
        }
    }

    @ViewBuilder private func candidates(_ commits: [ClientProjectPortPreview.Commit], editor: ProjectGitEditor) -> some View {
        if commits.isEmpty {
            Text("没有可交付的提交。", bundle: .module)
        } else {
            Text("按交付顺序点选提交。再次点选可取消，预览时按编号排列。", bundle: .module)
                .font(.callout).foregroundStyle(.secondary)
            let positions = Dictionary(uniqueKeysWithValues: editor.selected.enumerated().map { ($0.element, $0.offset + 1) })
            ForEach(commits) { commit in
                Button { editor.toggle(commit.oid) } label: {
                    HStack(alignment: .firstTextBaseline) {
                        if let position = positions[commit.oid] {
                            Text("\(position)").monospacedDigit().bold().foregroundStyle(Color.accentColor)
                        } else {
                            Image(systemName: "circle").foregroundStyle(.secondary)
                        }
                        commitRow(commit)
                    }
                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(positions[commit.oid] == nil ? [] : .isSelected)
            }
        }
    }

    private func commitRow(_ commit: ClientProjectPortPreview.Commit) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(verbatim: commit.subject).font(.callout)
            Text(verbatim: String(commit.oid.prefix(12))).font(.caption.monospaced()).foregroundStyle(.secondary)
        }
    }

    @ViewBuilder private func direction(_ review: ClientProjectGitReview) -> some View {
        switch review.preview {
        case .change(_, let change):
            Text(verbatim: "\(change.from) → \(change.to)").font(.headline).textSelection(.enabled)
        case .port(let input, _):
            Text(verbatim: "\(input.sourceBranch) → \(input.targetBranch)").font(.headline).textSelection(.enabled)
        }
    }

    @ViewBuilder private func preview(_ review: ClientProjectGitReview) -> some View {
        direction(review)
        switch review.preview {
        case .change(_, let change):
            Text("本项目全部 \(change.sessionCount) 个已有会话将改用新的维护目标。", bundle: .module)
            Text("原工作树、代码和未提交修改均保留。子任务仍向父任务交付。", bundle: .module)
            if let count = change.planCount, count > 0 {
                Text("将撤销 \(count) 个待确认的合并计划。", bundle: .module)
            }
            if let count = change.followCount, count > 0 {
                Text("将更新 \(count) 个自动跟随目标。", bundle: .module)
            }
        case .port(let input, let result):
            Text(input.mode == .merge ? "合并分支" : "按以下顺序挑选提交", bundle: .module)
            if result.commits.isEmpty {
                Text("没有可交付的提交。", bundle: .module)
            } else {
                Text("提交 · \(result.commits.count)", bundle: .module).font(.subheadline.bold())
                ForEach(result.commits) { commit in commitRow(commit) }
            }
            Text("涉及文件 · \(result.files.count)", bundle: .module).font(.subheadline.bold())
            ForEach(result.files.indices, id: \.self) { index in
                Text(verbatim: result.files[index]).font(.caption.monospaced()).textSelection(.enabled)
            }
            if let patch = result.patch, !patch.isEmpty {
                Text(verbatim: patch).font(.caption.monospaced()).textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        if case let .change(maintenance, _) = review.preview {
            if let base = maintenance.base {
                Text("本地起点 · \(base)", bundle: .module)
            }
            if let remote = maintenance.remote, let branch = maintenance.remoteBranch {
                if maintenance.mode == .publish {
                    Text("将发布到 \(remote)/\(branch)", bundle: .module).foregroundStyle(.orange)
                } else {
                    Text("跟踪 \(remote)/\(branch)", bundle: .module)
                }
            }
        }
    }

    private func execute(_ editor: ProjectGitEditor) {
        let operation = editor.operation == .change
            ? String(localized: "更换维护分支", bundle: .module, locale: locale)
            : String(localized: "跨版本交付", bundle: .module, locale: locale)
        Task {
            await editor.execute(api: api) { outcome, branch in
                completion(.init(category: .worktree, outcome: outcome, name: operation, summary: name), branch)
            }
        }
    }
}
