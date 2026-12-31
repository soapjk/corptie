import SwiftUI
import CorptieClientCore
#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// Complete diagnostics are prepared off the UI thread when the error arrives.
/// Only visible chunks are rendered; opening details never parses the full log.
public struct WorktreeErrorDetailsView: View {
    private let diagnosticText: String
    private let summary: String?
    private let localize: (String) -> String
    @State private var pages: [String] = []
    @State private var expanded = false

    public init(_ diagnosticText: String, summary: String? = nil, showSummary: Bool = true, localize: @escaping (String) -> String = { NSLocalizedString($0, comment: "") }) {
        self.diagnosticText = diagnosticText
        self.summary = showSummary ? (summary ?? String(diagnosticText.prefix(240))) : nil
        self.localize = localize
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let summary { Text(verbatim: summary).font(.caption).foregroundStyle(.red).textSelection(.enabled) }
            HStack {
                Button(localize("复制完整诊断")) {
                    #if os(macOS)
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(diagnosticText, forType: .string)
                    #else
                    UIPasteboard.general.string = diagnosticText
                    #endif
                }.buttonStyle(.corptieInline)
                Button { expanded.toggle() } label: {
                    Label(localize("完整错误详情"), systemImage: expanded ? "chevron.down" : "chevron.right")
                }.buttonStyle(.corptieInline)
                    .accessibilityValue(localize(expanded ? "已展开" : "已折叠"))
                    .accessibilityIdentifier("worktree.error.disclosure")
            }
            if expanded {
                if pages.isEmpty { ProgressView() }
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 0) {
                        ForEach(pages.indices, id: \.self) { index in
                            Text(verbatim: pages[index]).font(.caption.monospaced())
                                .textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading)
                        }
                    }
                    #if os(macOS)
                    .modifier(DetailScrollOwnerRegistration())
                    #endif
                }.frame(maxHeight: 260)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .task(id: diagnosticText) {
            let text = diagnosticText
            pages = []
            let worker = Task.detached(priority: .utility) {
                var result: [String] = []
                var start = text.startIndex
                while start < text.endIndex, !Task.isCancelled {
                    let end = text.index(start, offsetBy: 2_048, limitedBy: text.endIndex) ?? text.endIndex
                    result.append(String(text[start..<end]))
                    start = end
                }
                return result
            }
            let prepared = await withTaskCancellationHandler { await worker.value } onCancel: { worker.cancel() }
            if !Task.isCancelled { pages = prepared }
        }
    }
}

/// Evidence for a Git effect left in an unresolved outcome. Lets the user
/// confirm the real result (completed with proof, or rejected) so the
/// repository write fence is released without resending a possibly-applied Git command.
public struct GitEffectReviewSheet: View {
    public let effects: [ClientGitWorkspaceEffect]
    public let busy: Bool
    public let errorMessage: String?
    public let localize: (String) -> String
    public let onRefresh: () -> Void
    public let onResolve: (String, String) -> Void   // effectID, decision
    public let onClose: () -> Void

    public init(effects: [ClientGitWorkspaceEffect], busy: Bool, errorMessage: String?,
                localize: @escaping (String) -> String,
                onRefresh: @escaping () -> Void,
                onResolve: @escaping (String, String) -> Void,
                onClose: @escaping () -> Void) {
        self.effects = effects
        self.busy = busy
        self.errorMessage = errorMessage
        self.localize = localize
        self.onRefresh = onRefresh
        self.onResolve = onResolve
        self.onClose = onClose
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(localize("核对未结算的 Git 操作")).font(.headline)
            Text(localize("上一次 Git 操作的结果尚未确认，提交已被暂停。请先核对下面的证据，再选择结果；不会自动重新提交。"))
                .font(.caption).foregroundStyle(.secondary)
            if effects.isEmpty {
                Text(localize("没有需要核对的操作。")).font(.caption).foregroundStyle(.secondary)
            } else {
                ScrollView {
                    VStack(alignment: .leading, spacing: 14) {
                        ForEach(effects, id: \.effectId) { effect in
                            effectCard(effect)
                        }
                    }
                    #if os(macOS)
                    .modifier(DetailScrollOwnerRegistration())
                    #endif
                }.frame(maxHeight: 280)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let errorMessage { Text(errorMessage).font(.caption).foregroundStyle(.red) }
            HStack {
                Button(localize("刷新证据")) { onRefresh() }.buttonStyle(.corptieAction).disabled(busy)
                Spacer()
                Button(localize("关闭")) { onClose() }.buttonStyle(.corptieInline).disabled(busy)
            }
        }
        .padding(20)
        .frame(idealWidth: 460)
    }

    @ViewBuilder
    private func effectCard(_ effect: ClientGitWorkspaceEffect) -> some View {
        let proof = effect.inspection
        VStack(alignment: .leading, spacing: 6) {
            if let args = proof.args, !args.isEmpty {
                Text("git \(args.joined(separator: " "))").font(.caption2.monospaced()).textSelection(.enabled)
            }
            if let expected = proof.expectedHead {
                Text(localize("执行前 HEAD") + ": \(short(expected))").font(.caption2.monospaced()).textSelection(.enabled)
            }
            if let observed = proof.observedHead {
                Text(localize("执行后 HEAD") + ": \(short(observed))").font(.caption2.monospaced()).textSelection(.enabled)
            }
            if let code = proof.errorCode {
                Text(localize("错误码") + ": \(code)").font(.caption2).foregroundStyle(.orange)
            }
            if let result = proof.result, let exit = result.exitCode {
                Text(localize("退出码") + ": \(exit)").font(.caption2)
            }
            HStack(spacing: 8) {
                Button(localize("确认已完成并放行")) { onResolve(effect.effectId, "completed") }
                    .disabled(busy || !proof.commandSucceeded)
                    .help(proof.commandSucceeded ? localize("有成功证据：可确认该命令已完成") : localize("没有成功证据，不能确认已完成"))
                Button(localize("确认失败并放行")) { onResolve(effect.effectId, "rejected") }.disabled(busy)
            }.buttonStyle(.corptieAction).controlSize(.small)
        }
        .padding(10)
        .background(Color.secondary.opacity(0.08))
        .clipShape(RoundedRectangle(cornerRadius: 6))
    }

    private func short(_ oid: String) -> String { oid.count > 12 ? String(oid.prefix(12)) + "…" : oid }
}

/// The same component and operation flow on macOS, iPad and iPhone. It owns
/// only visible-card state; Git, authorization and job recovery stay server-side.
public struct ConversationWorktreeCard: View {
    private let sessionID: String
    private let refreshID: String
    private let expectedWorktreeID: String?
    private let api: @MainActor () async throws -> ClientSessionWorktreeAPI
    private let onJob: @MainActor (ClientWorktreeJob) -> Void
    private let localize: (String) -> String
    private let openParent: ((String) -> Void)?
    private let presentationState: ClientDetailWorktreeState?
    private let activity: ConversationDetailPresentationActivity?
    private var active: Bool { activity?.isActive ?? true }
    private var displayData: ClientDetailWorktreeState { presentationState ?? data }
    private let data: ClientDetailWorktreeState
    private var detail: ClientSessionWorktreeDetail? { get { displayData.detail } nonmutating set { data.detail = newValue } }
    private var targetBranch: String { detail?.targetBranch ?? "—" }
    private var job: ClientWorktreeJob? { get { displayData.job } nonmutating set { data.job = newValue } }
    @Environment(\.conversationStrings) private var strings
    @State private var stopJobID: String?
    @State private var review: ClientWorktreeJob?
    @Environment(\.detailPresentation) private var presentation
    @Environment(\.detailSectionPrefix) private var prefix
    @State private var localExpanded = false
    private var expanded: Bool {
        get { presentation?.section("\(prefix):worktree").expanded ?? localExpanded }
        nonmutating set { if let section = presentation?.section("\(prefix):worktree") { section.expanded = newValue } else { localExpanded = newValue } }
    }
    private var loading: Bool { get { displayData.loading } nonmutating set { data.loading = newValue } }
    private var mutating: Bool { get { displayData.mutating } nonmutating set { data.mutating = newValue } }
    private var error: String? { get { displayData.error } nonmutating set { data.error = newValue } }
    private var lastRead: Date? { get { displayData.lastRead } nonmutating set { data.lastRead = newValue } }
    @State private var pollRevision = 0
    private struct CommitReview: Identifiable {
        let id: String
        let protection: ClientGitCommitProtectionStatus
    }
    @State private var commitReview: CommitReview?
    @State private var commitMessage = ""
    @State private var privateFilesDecision = ""
    private struct EffectReview: Identifiable { let id: String; let worktreeID: String }
    @State private var effectReview: EffectReview?
    @State private var unresolvedEffects: [ClientGitWorkspaceEffect] = []
    @State private var effectReviewBusy = false
    @State private var effectReviewError: String?

    public init(sessionID: String, refreshID: String,
                api: @escaping @MainActor () async throws -> ClientSessionWorktreeAPI,
                onJob: @escaping @MainActor (ClientWorktreeJob) -> Void = { _ in },
                localize: @escaping (String) -> String = { NSLocalizedString($0, comment: "") },
                initialDetail: ClientSessionWorktreeDetail? = nil,
                state: ClientDetailWorktreeState? = nil, expectedWorktreeID: String? = nil,
                presentationState: ClientDetailWorktreeState? = nil,
                activity: ConversationDetailPresentationActivity? = nil,
                openParent: ((String) -> Void)? = nil) {
        self.sessionID = sessionID; self.refreshID = refreshID
        self.expectedWorktreeID = expectedWorktreeID
        self.presentationState = presentationState; self.activity = activity
        self.api = {
            let generation = activity?.generation ?? 0
            guard activity?.allows(generation: generation) ?? true else { throw CancellationError() }
            let value = try await api()
            guard activity?.allows(generation: generation) ?? true else { throw CancellationError() }
            return value
        }
        self.onJob = { value in guard activity?.allows(generation: activity?.generation ?? 0) ?? true else { return }; onJob(value) }
        self.localize = localize
        self.openParent = openParent
        let retained = state ?? ClientDetailWorktreeState()
        if presentationState == nil {
            if let expectedWorktreeID { retained.bind(expectedWorktreeID) }
            if retained.detail == nil { retained.detail = initialDetail }
        }
        self.data = retained
    }

    public var body: some View {
        Group {
        if detail?.attached != false {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 4) {
                Button { expanded.toggle() } label: {
                    Label("Worktree", systemImage: expanded ? "chevron.down" : "arrow.triangle.branch")
                        .font(WorkbenchTypography.font(for: .cardTitle)).foregroundStyle(.secondary)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .frame(minHeight: headerHeight).contentShape(Rectangle())
                }.buttonStyle(.corptieRow).accessibilityValue(localize(expanded ? "已展开" : "已收起"))
                if detail?.worktree?.dirty == true {
                    Button { Task { await prepareCommit() } } label: { ConversationDetailHeaderIcon(systemName: "checkmark.circle") }
                        .buttonStyle(.corptieInline).foregroundStyle(Color.accentColor).disabled(loading || mutating)
                        .help(localize("提交修改")).accessibilityLabel(localize("提交修改"))
                }
                if detail?.worktree?.isMain == false {
                    actionButton(.synchronize, icon: "arrow.triangle.2.circlepath", label: "同步")
                    if detail?.worktree?.hierarchy?.role != "parent" {
                        actionButton(.merge, icon: "arrow.triangle.merge", label: "合并到")
                    }
                }
                Button { Task { await reload() } } label: { ConversationDetailHeaderIcon(systemName: "arrow.clockwise") }
                    .buttonStyle(.corptieInline).disabled(loading || mutating).accessibilityLabel(localize("刷新 Worktree 状态"))
            }
            if loading && detail == nil { ProgressView() }
            if let tree = detail?.worktree {
                Text(verbatim: "\(tree.branchName ?? localize("游离 HEAD")) → \(targetBranch)")
                    .font(WorkbenchTypography.font(for: .technical)).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                Text(relation(tree)).font(WorkbenchTypography.font(for: .help)).foregroundStyle(.secondary)
                if tree.dirty == true {
                    Text("\(localize("未提交修改")) · \(tree.changedFileCount ?? tree.changedFiles.count)").font(.caption).foregroundStyle(.orange)
                }
                if let blocker = detail?.blockedReason, blocker != "MAIN_WORKTREE" {
                    Text(blockerText(blocker)).font(.caption).foregroundStyle(.orange)
                }
                if !tree.isMain, tree.hierarchy?.role != "parent", detail?.autoFollow != nil {
                    Toggle(localize("自动跟随") + " " + targetBranch, isOn: Binding(
                        get: { detail?.autoFollow?.enabled == true },
                        set: { enabled in Task { await setAutoFollow(enabled, worktreeID: tree.worktreeId) } }
                    ))
                    .toggleStyle(.switch)
                    .font(.caption).disabled(loading || mutating)
                    .help(localize(tree.hierarchy == nil ? "工作区干净且会话空闲时自动 Rebase；不会自动提交、stash 或 push。"
                        : "工作区干净且会话空闲时同步父分支；已发布分支使用 merge，不会自动提交、stash 或 push。"))
                    if let follow = detail?.autoFollow, follow.enabled {
                        Text(autoFollowText(follow)).font(.caption2)
                            .foregroundStyle(follow.status == "paused" ? Color.orange : Color.secondary)
                    }
                }
                if expanded {
                    if let hierarchy=tree.hierarchy {
                        ConversationHierarchyActions(hierarchy:hierarchy,api:{ try await api().hierarchyAPI },prepare:{ action,receipt in
                            let generation = activity?.generation ?? 0
                            guard activity?.allows(generation: generation) ?? true else { return }
                            do { let next=try await api().prepareHierarchy(sessionID:sessionID,action:action,receiptId:receipt)
                                guard activity?.allows(generation: generation) ?? true else { return }
                                job=next;review=next;onJob(next)
                            } catch { self.error=error.localizedDescription }
                        },openParent:openParent,localize:localize)
                    }
                    Text(tree.path).font(.caption2.monospaced()).textSelection(.enabled)
                    Text("比较本地目标 \(targetBranch)，不会自动 fetch 或 push。", bundle: .module)
                        .font(.caption2).foregroundStyle(.secondary)
                    ForEach(Array(tree.changedFiles.prefix(20).enumerated()), id: \.offset) { _, file in
                        Text(file).font(.caption2.monospaced()).textSelection(.enabled)
                    }
                    if (tree.changedFileCount ?? tree.changedFiles.count) > 20 { Text(localize("仅显示前 20 个文件")).font(.caption2) }
                }
            }
            if let job, ["awaiting_confirmation", "queued", "running", "paused", "failed", "cancellation_requested", "replanning"].contains(job.status) {
                jobContent(job)
            }
            if let error { Text(error).font(.caption).foregroundStyle(.red).textSelection(.enabled) }
        }
        .modifier(ConversationDetailModuleSurface())
        .accessibilityIdentifier("conversation-worktree-card")
        }
        }
        .task(id: active ? refreshID : nil) {
            guard active else { return }
            if presentationState != nil, let expectedWorktreeID { data.bind(expectedWorktreeID) }
            guard data.refreshID != refreshID || data.detail == nil else { return }
            // Coalesce streaming Session updates. No Git read in body and no
            // perpetual idle poll. A task completion and manual refresh still read.
            if lastRead != nil { try? await Task.sleep(for: .milliseconds(750)) }
            guard !Task.isCancelled else { return }
            await reload()
        }
        .onChange(of: displayData.generation) { _, _ in review = nil; commitReview = nil; effectReview = nil; unresolvedEffects = []; commitMessage = ""; privateFilesDecision = "" }
        .task(id: "\(active):\(job?.id ?? ""):\(pollRevision)") { guard active else { return }; await poll() }
        .task(id: active && detail?.autoFollow?.enabled == true) {
            // Only keep the visible opted-in card's status fresh. Automation
            // is server-owned and does not rely on this presentation refresh.
            while active && detail?.autoFollow?.enabled == true && !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(30)) } catch { return }
                await reload()
            }
        }
        .modifier(WorktreeIntegrationCancellationDialog(jobID: $stopJobID) { id in
            Task {
                guard let current = job, current.id == id, current.canStopKeepingMerges else { return }
                await jobAction(current, action: "cancel")
            }
        })
        .sheet(item: $review, onDismiss: cancelDraftIfNeeded) { reviewed in
            reviewSheet(reviewed)
        }
        .sheet(item: $commitReview) { draft in
            VStack(alignment: .leading, spacing: 12) {
                Text(localize("提交修改")).font(.headline)
                Text(localize("仅提交当前 Worktree，不合并、同步或推送。" )).font(.caption).foregroundStyle(.secondary)
                TextField(localize("提交信息"), text: $commitMessage, axis: .vertical).lineLimit(3...6).corptieTextField()
                if draft.protection.requiresDecision {
                    CorptiePicker(localize("私密文件"), selection: $privateFilesDecision) {
                        Text(localize("请选择处理方式")).tag("")
                        Text(localize("忽略并继续")).tag("ignore")
                        Text(localize("包含并继续")).tag("include")
                    }
                    ScrollView {
                        VStack(alignment: .leading) { ForEach(draft.protection.protectedPaths, id: \.self) { Text($0).font(.caption.monospaced()) } }
                            #if os(macOS)
                            .modifier(DetailScrollOwnerRegistration())
                            #endif
                    }.frame(maxHeight: 140)
                        .fixedSize(horizontal: false, vertical: true)
                }
                if let error { Text(error).font(.caption).foregroundStyle(.red) }
                HStack {
                    Button(localize("取消")) { commitReview = nil }.buttonStyle(.corptieInline).disabled(mutating)
                    Spacer()
                    Button(localize("提交")) { Task { await commit(draft) } }
                        .buttonStyle(.corptiePrimary)
                        .disabled(mutating || commitMessage.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || (draft.protection.requiresDecision && privateFilesDecision.isEmpty))
                }
            }.padding(20).frame(idealWidth: 400).interactiveDismissDisabled(mutating)
        }
        .sheet(item: $effectReview) { review in
            GitEffectReviewSheet(effects: unresolvedEffects, busy: effectReviewBusy,
                errorMessage: effectReviewError, localize: localize,
                onRefresh: { Task { await loadGitEffects(worktreeID: review.worktreeID) } },
                onResolve: { effectID, decision in
                    Task { await resolveGitEffect(worktreeID: review.worktreeID, effectID: effectID, decision: decision) }
                },
                onClose: { effectReview = nil })
        }
    }

    private func actionButton(_ action: ClientWorktreePlanOperation, icon: String, label: String) -> some View {
        Button { Task { await prepare(action) } } label: { ConversationDetailHeaderIcon(systemName: icon) }
            .buttonStyle(.corptieInline).foregroundStyle(Color.accentColor).disabled(loading || mutating || detail?.canPerform(action) != true)
            .help(localize(label) + " " + targetBranch).accessibilityLabel(localize(label) + " " + targetBranch)
    }
    @MainActor private func prepareCommit() async {
        guard active, !data.mutating, let id = data.detail?.worktree?.worktreeId else { return }
        let generation = data.generation
        let presentationGeneration = activity?.generation ?? 0
        data.mutating = true; data.error = nil
        defer { if data.generation == generation { data.mutating = false } }
        do {
            let protection = try await api().prepareCommit(sessionID: sessionID, worktreeID: id)
            try Task.checkCancellation()
            guard (activity?.allows(generation: presentationGeneration) ?? true), data.generation == generation else { return }
            commitMessage = ""; privateFilesDecision = ""; commitReview = CommitReview(id: id, protection: protection)
        } catch {
            if !Task.isCancelled, data.generation == generation {
                if isGitEffectFence(error), let id = data.detail?.worktree?.worktreeId {
                    await presentGitEffectReview(worktreeID: id)
                } else {
                    data.error = describe(error)
                }
            }
        }
    }
    @MainActor private func commit(_ draft: CommitReview) async {
        guard active, !data.mutating else { return }; data.mutating = true; data.error = nil
        let generation = data.generation
        let presentationGeneration = activity?.generation ?? 0
        defer { if data.generation == generation { data.mutating = false } }
        do {
            try await api().commit(sessionID: sessionID, worktreeID: draft.id, message: commitMessage,
                privateFilesDecision: privateFilesDecision.isEmpty ? nil : privateFilesDecision)
            guard (activity?.allows(generation: presentationGeneration) ?? true), data.generation == generation else { return }
            commitReview = nil
        } catch {
            guard (activity?.allows(generation: presentationGeneration) ?? true), data.generation == generation else { return }
            // A transport failure does not prove the commit failed. Do not
            // automatically retry or leave a submit button ready to resend.
            commitReview = nil
            if isGitEffectFence(error) {
                await presentGitEffectReview(worktreeID: draft.id)
            } else {
                data.error = localize("提交结果需核对，请刷新 Worktree 或打开管理页面确认，勿直接重复提交。")
            }
        }
        data.mutating = false
        if data.error == nil { await reload() }
    }

    private func isGitEffectFence(_ error: Error) -> Bool {
        guard let failure = error as? ClientServiceFailure else { return false }
        return failure.code == "WORKSPACE_EFFECT_OUTCOME_UNKNOWN"
    }
    @MainActor private func presentGitEffectReview(worktreeID: String) async {
        data.error = nil
        effectReviewError = nil
        effectReview = EffectReview(id: worktreeID, worktreeID: worktreeID)
        await loadGitEffects(worktreeID: worktreeID)
    }
    @MainActor private func loadGitEffects(worktreeID: String) async {
        guard active else { return }
        effectReviewBusy = true; effectReviewError = nil
        defer { effectReviewBusy = false }
        do {
            let effects = try await api().unresolvedGitEffects(sessionID: sessionID, worktreeID: worktreeID)
            try Task.checkCancellation()
            unresolvedEffects = effects
        } catch {
            if !Task.isCancelled { effectReviewError = describe(error) }
        }
    }
    @MainActor private func resolveGitEffect(worktreeID: String, effectID: String, decision: String) async {
        guard active, !effectReviewBusy else { return }
        effectReviewBusy = true; effectReviewError = nil
        defer { effectReviewBusy = false }
        do {
            let remaining = try await api().resolveGitEffect(sessionID: sessionID, worktreeID: worktreeID,
                effectID: effectID, decision: decision,
                reason: localize("在提交对话框人工核对后确认"))
            try Task.checkCancellation()
            unresolvedEffects = remaining
            if remaining.isEmpty { effectReview = nil }
            data.error = nil
            await reload()
        } catch {
            if !Task.isCancelled { effectReviewError = describe(error) }
        }
    }
    private func relation(_ tree: ClientSessionWorktreeDetail.Worktree) -> String {
        if tree.isMain { return localize("当前为主 Worktree") }
        guard let ahead = tree.hierarchy?.comparison.ahead ?? tree.aheadOfMain,
              let behind = tree.hierarchy?.comparison.behind ?? tree.behindMain else { return localize("分支关系暂不可用") }
        if ahead == 0 && behind == 0 { return localize("与目标分支一致") }
        return "↑ \(ahead) · ↓ \(behind) · " + localize(behind > 0 ? (ahead > 0 ? "先同步，再合并" : "待同步") : "可合并")
    }
    private func blockerText(_ code: String) -> String {
        localize(["SESSION_BUSY": "会话正在执行，请结束后再操作", "UNCOMMITTED_CHANGES": "请先处理当前或主 Worktree 的未提交修改",
            "GIT_OPERATION_IN_PROGRESS": "已有 Git 操作或冲突，请先处理", "WORKTREE_LOCKED": "Worktree 已锁定",
            "DETACHED_HEAD": "需要有效的本地分支", "WORKTREE_UNAVAILABLE": "Worktree 暂不可用",
            "INTEGRATION_JOB_ACTIVE": "已有 Worktree 操作，请先处理",
            "WORKTREE_STATE_CHANGED": "Worktree 状态已变化，等待重新检查"][code] ?? code)
    }
    private func autoFollowText(_ value: ClientSessionWorktreeDetail.AutoFollow) -> String {
        if value.status == "paused" { return localize("自动跟随已暂停，请处理冲突或检查绑定") }
        if value.status == "running" { return localize("正在自动同步") + " " + targetBranch }
        if value.status == "aligned" { return localize("已跟随") + " " + targetBranch }
        if let reason = value.reason { return localize("等待安全同步时机") + " · " + blockerText(reason) }
        return localize("等待分支更新") + " · " + targetBranch
    }
    @MainActor private func setAutoFollow(_ enabled: Bool, worktreeID: String) async {
        guard active, !data.mutating else { return }; data.mutating = true; data.error = nil
        let generation = data.generation
        let presentationGeneration = activity?.generation ?? 0
        defer { if data.generation == generation { data.mutating = false } }
        do { try await api().setAutoFollow(sessionID: sessionID, worktreeID: worktreeID, enabled: enabled) }
        catch { if data.generation == generation { data.error = describe(error); data.mutating = false }; return }
        guard (activity?.allows(generation: presentationGeneration) ?? true), data.generation == generation else { return }
        data.mutating = false
        await reload()
    }
    @ViewBuilder private func jobContent(_ value: ClientWorktreeJob) -> some View {
        Divider()
        Text("\(localize("Worktree 操作")) · \(localize(jobState(value.status))) · \(localize(jobState(value.phase)))").font(.caption)
        if value.shouldPoll { ProgressView(value: value.progress.fraction) }
        if let diagnostic = value.diagnosticText ?? value.error {
            WorktreeErrorDetailsView(diagnostic, summary: value.errorSummary, localize: localize)
        }
        if value.hasMergeConflict {
            DisclosureGroup(strings("冲突文件")) {
                ForEach(Array(value.plan.items.flatMap(\.conflictFiles).prefix(20).enumerated()), id: \.offset) { _, file in
                    Text(file).font(.caption2.monospaced()).textSelection(.enabled)
                }
            }
        }
        HStack {
            if value.status == "awaiting_confirmation" {
                Button(localize("查看计划")) { review = value }.buttonStyle(.corptieAction)
            }
            if value.supports("retry") {
                Button(localize("处理后重试")) { Task { await jobAction(value, action: "retry") } }
                    .buttonStyle(.corptieAction)
            }
            if value.canStopKeepingMerges {
                Button(strings("停止任务，保留已合并结果")) { stopJobID = value.id }
                    .buttonStyle(.corptieAction)
            } else if value.canCancel && (value.status == "awaiting_confirmation" || value.plan.operationType == "sync") {
                Button(localize("取消任务")) { Task { await jobAction(value, action: "cancel") } }
                    .buttonStyle(.corptieAction)
            }
        }.font(.caption).disabled(mutating)
    }
    private func reviewSheet(_ value: ClientWorktreeJob) -> some View {
        let scoped=value.plan.taskScope != nil
        let sync=value.plan.operationType == "sync"
        let sources=value.plan.items.filter { value.plan.sourceWorktreeIds?.contains($0.worktreeId) ?? !$0.isMain }
            .compactMap(\.branchName).joined(separator:", ")
        let target = value.plan.targetBranchName
            ?? value.plan.items.first(where: { $0.worktreeId == value.plan.targetWorktreeId })?.branchName
            ?? targetBranch
        return VStack(alignment: .leading, spacing: 12) {
            Text(localize(sync ? "同步分支" : "合并到") + " " + target).font(.headline)
            Text(sync ? "\(target) → \(sources)" : "\(sources) → \(target)")
            if scoped {
                Text(localize(sync
                    ? (value.plan.syncStrategy == "merge" ? "将基线合并到来源分支，基线分支保持不变。" : "仅更新来源分支，基线分支保持不变；实际同步策略以审查计划为准。")
                    : value.plan.taskScope?.action == "promote_parent" ? "仅将已验收提交快进至维护分支。" : "仅将已提交的子分支修改合并到父分支。"))
            } else {
            Text(localize(sync
                ? "仅将当前分支 Rebase 到目标分支，目标分支保持不变。"
                : "将当前分支的已提交修改合并到本地目标分支。"))
            }
            Text(localize("不会自动提交、stash 或 push。" )).font(.caption).foregroundStyle(.secondary)
            ForEach(Array(value.plan.blockingRisks.enumerated()), id: \.offset) { _, risk in
                Text(risk.message).font(.caption).foregroundStyle(.orange)
            }
            if value.plan.items.contains(where: { $0.dirty }) { Text(localize("请先处理当前或主 Worktree 的未提交修改")).foregroundStyle(.orange) }
            if let error { Text(error).font(.caption).foregroundStyle(.red) }
            HStack {
                Button(localize("取消")) { review = nil }.buttonStyle(.corptieInline)
                Spacer()
                Button(localize("确认执行")) { Task { await confirm(value) } }.buttonStyle(.corptiePrimary)
                    .disabled(mutating || !value.plan.blockingRisks.isEmpty || value.plan.items.contains(where: { $0.dirty || $0.commitStatus != "not_needed" }))
            }
        }.padding(20).frame(idealWidth: 420).fixedSize(horizontal: false, vertical: true)
            .interactiveDismissDisabled(mutating)
    }
    @MainActor private func reload() async {
        guard active, !data.loading, !data.mutating else { return }
        let generation = data.generation
        let presentationGeneration = activity?.generation ?? 0
        data.loading = true
        defer { if generation == data.generation { data.loading = false } }
        do {
            let next = try await api().detail(sessionID: sessionID)
            try Task.checkCancellation()
            guard (activity?.allows(generation: presentationGeneration) ?? true), data.generation == generation else { return }
            data.detail = next; data.lastRead = Date(); data.error = nil
            data.refreshID = refreshID
            if review == nil { data.job = next.job }
        } catch { if !Task.isCancelled, data.generation == generation { data.error = describe(error) } }
    }
    @MainActor private func prepare(_ action: ClientWorktreePlanOperation) async {
        guard active, !data.mutating else { return }; data.mutating = true; data.error = nil
        let generation = data.generation
        let presentationGeneration = activity?.generation ?? 0
        defer { if data.generation == generation { data.mutating = false } }
        do {
            let value = try await api().prepare(sessionID: sessionID, action: action, expectedWorktreeID: data.detail?.worktree?.worktreeId)
            guard (activity?.allows(generation: presentationGeneration) ?? true), data.generation == generation else { return }
            data.job = value; review = value
        } catch { if data.generation == generation { data.error = describe(error) } }
    }
    @MainActor private func confirm(_ value: ClientWorktreeJob) async {
        guard active, !data.mutating else { return }; data.mutating = true; data.error = nil
        let generation = data.generation
        let presentationGeneration = activity?.generation ?? 0
        defer { if data.generation == generation { data.mutating = false } }
        do {
            let next = try await api().confirm(value, sessionID: sessionID)
            guard (activity?.allows(generation: presentationGeneration) ?? true), data.generation == generation else { return }
            data.job = next; onJob(next); review = nil; pollRevision += 1
        } catch { if data.generation == generation { data.error = describe(error) } }
    }
    private func cancelDraftIfNeeded() {
        guard let value = job, value.status == "awaiting_confirmation" else { return }
        Task { await jobAction(value, action: "cancel") }
    }
    @MainActor private func jobAction(_ value: ClientWorktreeJob, action: String) async {
        guard active, !data.mutating else { return }; data.mutating = true; data.error = nil
        let generation = data.generation
        let presentationGeneration = activity?.generation ?? 0
        defer { if data.generation == generation { data.mutating = false } }
        do {
            let next = try await api().jobAction(value.id, action: action, sessionID: sessionID)
            guard (activity?.allows(generation: presentationGeneration) ?? true), data.generation == generation else { return }
            data.job = next; onJob(next); pollRevision += 1
        } catch { if data.generation == generation { data.error = describe(error) } }
        guard (activity?.allows(generation: presentationGeneration) ?? true), data.generation == generation else { return }
        data.mutating = false
        await reload()
    }
    @MainActor private func poll() async {
        guard let id = data.job?.id else { return }
        let generation = data.generation
        let presentationGeneration = activity?.generation ?? 0
        while data.job?.id == id && data.job?.shouldPoll == true && !Task.isCancelled {
            do {
                try await Task.sleep(for: .seconds(2))
                let next = try await api().job(id); try Task.checkCancellation()
                guard (activity?.allows(generation: presentationGeneration) ?? true), data.generation == generation else { return }
                data.job = next; onJob(next)
            } catch { if !Task.isCancelled { data.error = describe(error) }; return }
        }
        if !Task.isCancelled, data.job?.id == id, data.job?.status != "awaiting_confirmation" { await reload() }
    }
    private func describe(_ error: Error) -> String {
        if let failure = error as? ClientServiceFailure { return localize("Worktree 操作未完成，请刷新状态后重试") + " · \(failure.code)" }
        return error.localizedDescription
    }
    private var headerHeight: CGFloat {
        #if os(macOS)
        28
        #else
        44
        #endif
    }
    private func jobState(_ value: String) -> String {
        ["awaiting_confirmation": "待确认", "queued": "排队中", "running": "执行中", "paused": "待处理",
         "failed": "失败", "cancellation_requested": "正在取消", "replanning": "重新规划",
         "plan": "操作计划", "rebasing": "Rebase", "merging": "合并", "committing": "提交检查",
         "completed": "已完成", "cancelled": "已取消"][value] ?? value
    }
}
