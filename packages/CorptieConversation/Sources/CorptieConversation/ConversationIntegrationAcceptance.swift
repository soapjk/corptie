import SwiftUI
import CorptieClientCore

/// Shared by Detail and the desktop/paired Worktree managers. Approval never
/// resumes a Git job; the caller owns the separate publication action.
public struct ConversationIntegrationAcceptance<Actions: View>: View {
    private let workerSessionID: String
    private let api: @MainActor () async throws -> ClientWorkerSessionHierarchyAPI
    private let openParent: ((String) -> Void)?
    private let localize: (String) -> String
    private let actions: (TaskIntegrationAcceptanceStatus?) -> Actions
    private let worktreeTarget: String?
    @State private var status: TaskIntegrationAcceptanceStatus?
    @State private var approval: TaskIntegrationUserApproval?
    @State private var busy = false
    @State private var failure: String?
    @State private var activeWorkerSessionID: String?
    @State private var requestToken = UUID()

    public init(workerSessionID: String, api: @escaping @MainActor () async throws -> ClientWorkerSessionHierarchyAPI,
                openParent: ((String) -> Void)? = nil, localize: @escaping (String) -> String = { NSLocalizedString($0, comment: "") },
                worktreeTarget: String? = nil,
                @ViewBuilder actions: @escaping (TaskIntegrationAcceptanceStatus?) -> Actions) {
        self.workerSessionID = workerSessionID; self.api = api; self.openParent = openParent
        self.localize = localize; self.actions = actions
        self.worktreeTarget = worktreeTarget
    }

    private var refreshButton: some View {
        Button { Task { await load() } } label: { Image(systemName: "arrow.clockwise") }
            .buttonStyle(.corptieInline)
            .accessibilityLabel(localize("刷新验收状态"))
    }

    private var mayAcceptManually: Bool {
        status?.manualAcceptance == true && !["not_required", "not_applicable", "blocked"].contains(status?.state ?? "")
            && !(status?.state == "passed" && status?.mayPromote == true)
    }

    @ViewBuilder private var acceptanceActions: some View {
        if let sessionID = status?.parentSessionId, let openParent {
            Button { openParent(sessionID) } label: {
                HStack(spacing: 5) {
                    Text(localize("前往父会话验证"))
                    if worktreeTarget != nil { Image(systemName: "arrow.up.right").font(.caption) }
                }
            }.buttonStyle(.corptieActionRow)
        }
        if mayAcceptManually {
            let manual = Button(localize("人工验收通过")) { Task { await prepare() } }
                .disabled(status?.reason == "CHILDREN_NOT_INTEGRATED")
            if worktreeTarget == nil {
                manual.buttonStyle(.corptieActionRow)
            } else {
                manual.buttonStyle(.corptieAction)
            }
        }
    }

    @ViewBuilder private var explanation: some View {
        if status?.approvalSource == "manual_user" {
            Text(localize("人工确认不代表自动化测试已通过。"))
                .font(.caption2).foregroundStyle(.secondary)
        }
        if let reason = status?.reason {
            let message = worktreeTarget != nil && reason == "INTEGRATION_ACCEPTANCE_REQUIRED" && mayAcceptManually
                ? "人工验收后仍需单独合并。" : reasonText(reason)
            Text(localize(message)).font(.caption).foregroundStyle(.secondary)
        }
    }

    private var acceptanceDescription: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 8) {
                Text(localize(title)).font(.body.weight(.medium))
                refreshButton.font(.caption)
            }
            explanation
        }
    }

    private func worktreeSteps(_ target: String) -> some View {
        let passed = status?.state == "passed"
        return VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 12) {
                Image(systemName: passed ? "checkmark.circle" : "clock")
                    .font(.system(size: 16)).foregroundStyle(passed ? Color.secondary : .orange)
                    .frame(width: 24)
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 12) {
                        acceptanceDescription.fixedSize()
                        Spacer(minLength: 0)
                        HStack(spacing: 10) { acceptanceActions }.fixedSize()
                    }
                    VStack(alignment: .leading, spacing: 6) {
                        acceptanceDescription
                        ViewThatFits(in: .horizontal) {
                            HStack(spacing: 10) { acceptanceActions }.fixedSize()
                            VStack(alignment: .leading, spacing: 6) { acceptanceActions }
                        }
                    }
                }
            }
            .frame(minHeight: 44)
            .accessibilityHint(status?.parentTaskTitle ?? "")
            Rectangle().fill(.quaternary).frame(width: 1, height: 18).padding(.leading, 12)
            HStack(spacing: 12) {
                Image(systemName: "arrow.triangle.merge")
                    .font(.system(size: 15)).foregroundStyle(.secondary).frame(width: 24)
                Text(localize("目标分支")).font(.body.weight(.medium))
                Text(verbatim: target).font(.body.monospaced()).lineLimit(1).truncationMode(.middle).help(target)
                Spacer(minLength: 0)
                actions(status).lineLimit(2)
            }
            .frame(minHeight: 36)
        }
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let worktreeTarget {
                worktreeSteps(worktreeTarget)
            } else {
                HStack {
                    Text(localize(title)).font(.caption.weight(.medium))
                    Spacer(minLength: 4)
                    refreshButton
                }
                if let title = status?.parentTaskTitle {
                    Text("\(localize("父任务"))：\(title)").font(.caption).foregroundStyle(.secondary)
                }
                explanation
                acceptanceActions
                actions(status)
            }
            if let failure { Text(localize(failure)).font(.caption).foregroundStyle(.orange) }
        }
        .disabled(busy || activeWorkerSessionID != workerSessionID)
        .task(id: workerSessionID) {
            activeWorkerSessionID = workerSessionID; requestToken = UUID(); status = nil; approval = nil
            await load()
        }
        .onDisappear { activeWorkerSessionID = nil; requestToken = UUID() }
        .sheet(item: $approval) { value in
            IntegrationUserApprovalSheet(approval: value, api: api, localize: localize) { next in
                guard activeWorkerSessionID == value.parentWorkerSessionId else { return }
                status = next
            }
        }
    }

    private var title: String {
        switch status?.state {
        case "not_required": "子任务无代码交付，无需额外集成验收"
        case "passed": status?.approvalSource == "manual_user" ? "已人工验收" : "集成验证已通过"
        case "stale": "版本已变化，需要重新验收"
        case "blocked": "请先处理工作区状态"
        case "not_applicable": "无需集成验收"
        default: "等待父任务验收"
        }
    }

    private func reasonText(_ reason: String) -> String {
        switch reason {
        case "CHILDREN_NOT_INTEGRATED": "子分支尚未全部合入，请先合并子任务改动。"
        case "INTEGRATION_ACCEPTANCE_REQUIRED": "可在此人工确认，或前往父会话执行验证。"
        case "INTEGRATION_ACCEPTANCE_STALE": "代码或验收范围已更新，原验收不再适用。"
        case "TASK_HIERARCHY_BUSY": "当前有其他操作正在进行，请稍后刷新。"
        default: "工作区存在未提交改动、绑定异常或状态变化，请检查后刷新。"
        }
    }

    @MainActor private func load() async {
        let token = UUID(), scope = workerSessionID
        requestToken = token; busy = true
        defer { if requestToken == token { busy = false } }
        do {
            let value = try await api().acceptance(logicalSessionID: scope)
            guard !Task.isCancelled, requestToken == token, activeWorkerSessionID == scope else { return }
            status = value; failure = nil
        } catch {
            guard !Task.isCancelled, requestToken == token, activeWorkerSessionID == scope else { return }
            failure = "无法读取验收状态，请刷新重试。"
        }
    }

    @MainActor private func prepare() async {
        guard let revision = status?.hierarchyRevision, let binding = status?.bindingRevision else { return }
        let token = UUID(), scope = workerSessionID
        requestToken = token; busy = true
        defer { if requestToken == token { busy = false } }
        do {
            let value = try await api().prepareManualAcceptance(logicalSessionID: scope, requestID: UUID().uuidString,
                revision: revision, bindingRevision: binding)
            guard !Task.isCancelled, requestToken == token, activeWorkerSessionID == scope else { return }
            approval = value; failure = nil
        } catch {
            guard !Task.isCancelled, requestToken == token, activeWorkerSessionID == scope else { return }
            failure = "无法准备当前验收版本，请刷新后重试。"
        }
    }
}

private struct IntegrationUserApprovalSheet: View {
    let approval: TaskIntegrationUserApproval
    let api: @MainActor () async throws -> ClientWorkerSessionHierarchyAPI
    let localize: (String) -> String
    let approved: (TaskIntegrationAcceptanceStatus) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var requestID = UUID().uuidString
    @State private var acknowledged = false
    @State private var busy = false
    @State private var failure: String?
    @State private var active = true

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text(localize("人工验收当前版本")).font(.headline)
            Text(approval.parentTaskTitle)
            Text("\(localize("当前版本"))：\(approval.parentHeadOid.prefix(10))")
                .font(.caption.monospaced())
            Text(localize("本次操作记录你的人工确认，不代表自动化测试已通过，也不会自动合并主分支。"))
                .font(.callout)
            if approval.automatedVerification == "failed" {
                Toggle(localize("我已知晓当前存在未通过的自动验证结果，仍确认人工验收通过。"), isOn: $acknowledged)
            }
            if let failure { Text(localize(failure)).font(.caption).foregroundStyle(.orange) }
            HStack {
                Spacer()
                Button(localize("取消")) { dismiss() }.buttonStyle(.corptieInline).disabled(busy)
                Button(localize("确认通过")) { Task { await confirm() } }.buttonStyle(.corptiePrimary)
                    .disabled(busy || (approval.automatedVerification == "failed" && !acknowledged))
            }
        }
        .padding(20)
        .frame(idealWidth: 420)
        .interactiveDismissDisabled(busy)
        .onDisappear { active = false }
    }

    @MainActor private func confirm() async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        do {
            let result = try await api().confirmManualAcceptance(approval, requestID: requestID, acknowledgedFailure: acknowledged)
            guard !Task.isCancelled, active else { return }
            approved(result); dismiss()
        } catch {
            guard !Task.isCancelled, active else { return }
            failure = "无法确认验收，版本可能已变化或确认已过期。请关闭窗口并刷新后重试。"
        }
    }
}
