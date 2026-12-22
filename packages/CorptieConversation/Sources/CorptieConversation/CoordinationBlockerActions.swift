import SwiftUI
import CorptieClientCore

/// Loaded only for the selected assignment. Mutations are scoped to the
/// operation the user inspected, even if the task starts another operation.
struct CoordinationBlockerActions: View {
    @Environment(\.conversationStrings) private var strings
    let item: ClientCoordinationProgressItem
    let progress: ClientCoordinationProgress
    let api: (() async throws -> ClientDetailAPI)?
    let open: (String) -> Void
    @State private var startup: ClientSessionStartup?
    @State private var delivery: ClientChildDelivery?
    @State private var gitJob: ClientWorktreeJob?
    @State private var busy = false
    @State private var feedback: String?
    @State private var reviewingCollision = false

    private var startupPhase: Bool { item.phase == "preparation" }
    private var deliveryPhase: Bool { ["delivery", "reclamation"].contains(item.phase ?? "") }
    private var supportsLookup: Bool { api != nil && item.workerSessionId != nil && (startupPhase || deliveryPhase) }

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
                if let fingerprint = review.fingerprint {
                    Button(strings("逐文件选择版本")) { reviewingCollision = true }
                        .sheet(isPresented: $reviewingCollision) {
                            CollisionChoices(initial: review) { choices, mode, offset, revision, path, merged in
                                guard let api else { throw ClientConnectionError.invalidEndpoint }
                                let result = try await api().coordinationWorktrees.decideCollision(jobID: job.id,
                                    fingerprint: fingerprint, choices: choices, mode: mode, offset: offset, draftRevision: revision, path: path, mergedText: merged)
                                if mode != "text" { gitJob = result }
                                feedback = result.status
                                return result
                            }
                            .id(fingerprint)
                        }
                }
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
            if let startup, let cleanup = startup.cleanup {
                Text(LocalizedStringKey(cleanup.statusTitle), bundle: .module)
                if let code = cleanup.errorCode { Text(verbatim: code).textSelection(.enabled) }
                if cleanup.state == "failed", cleanup.retryable {
                    Button { Task { await retryStartup(startup.workerSessionId, cleanup.operationId) } } label: { Text("重试清理", bundle: .module) }
                }
            }
            if let startup, startup.canRetry, let operation = startup.startupOperationId {
                Button { Task { await retryStartup(startup.workerSessionId, operation) } } label: { Text("重试这次启动", bundle: .module) }
            }
            if let delivery, let id = delivery.preservableStartupId {
                Button(strings("保留工作树和分支，仅清理失败子任务")) {
                    Task { await preserveWorktrees(delivery, startupID: id) }
                }
            }
            if let delivery, delivery.preservableStartupId == nil, delivery.canRetry, item.state != "paused",
               !["SHADOW_REVIEW_CHANGED","CHILD_PAUSED_BY_USER"].contains(delivery.errorCode ?? "") {
                Button { Task { await retryDelivery(delivery.id) } } label: { Text("重试这项交付作业", bundle: .module) }
            }
            if supportsLookup { Button { Task { await inspect() } } label: { Text("核对最新作业状态", bundle: .module) } }
            if item.state == "paused", let session = item.sessionId {
                Button { open(session) } label: { Text("查看暂停与恢复选项", bundle: .module) }
            }
            Button {
                let context = [item.workerSessionId, delivery?.id, gitJob?.id, startup?.startupOperationId, item.id]
                    .compactMap { $0 }.joined(separator: " · ")
                copyResourceText("请处理「" + item.title + "」的阻塞。当前状态：" + item.statusTitle + "。" + item.reason
                    + "\n关联记录：" + context + "。请核对原作业及当前结果，说明并处理可恢复的问题。")
                open(progress.parentSessionId)
            } label: { Text("复制处理请求并打开父会话", bundle: .module) }
            Button {
                copyResourceText([item.title, item.statusTitle, item.reason, item.workerSessionId, item.id,
                                  delivery?.id, gitJob?.id, startup?.startupOperationId].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: "\n"))
            } label: { Text("复制阻塞详情", bundle: .module) }
        }
        .buttonStyle(.corptieInline).font(.caption)
        .disabled(busy)
        .task(id: item.id) { await inspect() }
    }

    @MainActor private func inspect() async {
        guard supportsLookup, !busy, let workerSessionID = item.workerSessionId, let api else { return }
        busy = true
        defer { busy = false }
        startup = nil
        delivery = nil
        gitJob = nil
        feedback = nil
        do {
            let client = try await api()
            if startupPhase {
                let record = try await client.coordinationStartup(sessionID: progress.parentSessionId, targetLogicalSessionID: item.logicalSessionId).status(workerSessionId: workerSessionID)
                try Task.checkCancellation()
                guard record.workerSessionId == workerSessionID else { return }
                startup = record
                feedback = record.status
            } else {
                let record = try await client.coordinationWorktrees.hierarchyAPI.childDelivery(logicalSessionID: item.logicalSessionId)
                try Task.checkCancellation()
                guard record.workerSessionId == workerSessionID else { return }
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

    @MainActor private func preserveWorktrees(_ operation: ClientChildDelivery, startupID: String) async {
        guard !busy, let api else { return }
        busy = true
        defer { busy = false }
        do {
            let client = try await api()
            _ = try await client.coordinationStartup(sessionID: progress.parentSessionId, targetLogicalSessionID: item.logicalSessionId)
                .requestReclamation(workerSessionId: operation.workerSessionId, preserving: (startupID,operation.operationId))
            delivery = try await client.coordinationWorktrees.hierarchyAPI.childDelivery(logicalSessionID: item.logicalSessionId).operation
            feedback = delivery?.state
        } catch { feedback = error.localizedDescription }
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

    @MainActor private func retryStartup(_ workerSessionID: String, _ operation: String) async {
        guard !busy, let api else { return }
        busy = true
        defer { busy = false }
        do {
            startup = try await api().coordinationStartup(sessionID: progress.parentSessionId, targetLogicalSessionID: item.logicalSessionId).retry(workerSessionId: workerSessionID, startupOperationId: operation)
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

private struct CollisionChoices: View {
    @Environment(\.conversationStrings) private var strings
    let initial: ClientWorktreeJob.CollisionReview
    let submit: ([String: String], String, Int, Int?, String?, String?) async throws -> ClientWorktreeJob
    @State private var editPath: String?
    @State private var sourceText: String = ""
    @State private var parentText: String = ""
    @State private var mergedText: String = ""
    private func edit(_ path: String) {
        busy = true
        Task { @MainActor in
            defer { busy = false }
            do {
                let result = try await submit([:], "text", offset, review.draftRevision, path, nil)
                guard let text = result.mergeText else { throw ClientConnectionError.invalidEndpoint }
                parentText = text.parent; sourceText = text.source
                mergedText = text.merged ?? text.parent
                editPath = path
            } catch { failure = error.localizedDescription }
        }
    }
    @State private var page: ClientWorktreeJob.CollisionReview?
    private var review: ClientWorktreeJob.CollisionReview { page ?? initial }
    private var offset: Int { review.offset ?? 0 }
    private var total: Int { review.total ?? review.differentFiles.count }
    private func change(_ mode: String, _ target: Int) {
        busy = true
        Task { @MainActor in
            defer { busy = false }
            do {
                let updated = try await submit(choices, mode, target, review.draftRevision, nil, nil)
                if mode == "apply" { dismiss(); return }
                page = updated.collisionReview
                choices = [:]
                failure = nil
            } catch { failure = error.localizedDescription }
        }
    }
    @State private var choices: [String: String] = [:]
    @State private var busy = false
    @State private var failure: String?
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        VStack(alignment: .leading) {
            Text("选择合入版本", bundle: .module).font(.headline)
            Text(verbatim: review.targetPath).font(.caption).textSelection(.enabled)
            Text(verbatim: review.source).font(.caption.monospaced()).textSelection(.enabled)
            List(review.differentFiles, id: \.self) { path in
                VStack(alignment: .leading) {
                    Text(verbatim: path).textSelection(.enabled)
                    Button(strings("查看并合并文本")) { edit(path) }.buttonStyle(.corptieAction)
                    CorptiePicker(strings("版本"), selection: Binding(get: { choices[path] ?? review.selections?[path] ?? "" }, set: { if $0 == "merged" { choices.removeValue(forKey:path) } else if !$0.isEmpty { choices[path] = $0 } })) {
                        if review.selections?[path] == "merged" { Text("已合并文本", bundle: .module).tag("merged") }
                        Text("请选择", bundle: .module).tag("")
                        Text("保留父版本", bundle: .module).tag("parent")
                        Text("采用来源版本", bundle: .module).tag("source")
                    }
                }
            }
            if let failure { Text(verbatim: failure).textSelection(.enabled) }
            HStack {
                Button(strings("关闭")) { dismiss() }.buttonStyle(.corptieInline)
                Button(strings("上一页")) { change(choices.isEmpty ? "page" : "save", max(0,offset-100)) }.buttonStyle(.corptieAction)
                    .disabled(offset == 0)
                Text("\(offset + 1)–\(offset + review.differentFiles.count) / \(total)")
                Button(strings("下一页")) { change(choices.isEmpty ? "page" : "save",offset+100) }.buttonStyle(.corptieAction)
                    .disabled(offset+100 >= total)
                Spacer()
                Button(strings("保存本页")) { change("save",offset) }.buttonStyle(.corptieAction).disabled(choices.isEmpty)
                Button(strings("应用选择并继续原作业")) { change("apply",offset) }.buttonStyle(.corptiePrimary)
                    .disabled((review.selectedCount ?? 0) + choices.keys.filter { review.selections?[$0] == nil }.count != total)
            }
        }
        .sheet(isPresented: Binding(get:{ editPath != nil },set:{ if !$0 { editPath = nil } })) {
            VStack(alignment:.leading) {
                Text(editPath ?? "").font(.headline)
                DisclosureGroup(strings("父版本")) { ScrollView { Text(verbatim:parentText).textSelection(.enabled) }.frame(maxHeight:120) }
                DisclosureGroup(strings("来源版本")) { ScrollView { Text(verbatim:sourceText).textSelection(.enabled) }.frame(maxHeight:120) }
                Text("合并结果", bundle: .module)
                TextEditor(text:$mergedText).font(.system(.body,design:.monospaced))
                if let failure { Text(failure).foregroundStyle(.red) }
                HStack {
                    Button(strings("取消")) { editPath = nil }.buttonStyle(.corptieInline)
                    Button(strings("保存合并结果")) {
                        guard let path = editPath else { return }
                        busy = true
                        Task { @MainActor in
                            defer { busy = false }
                            do {
                                var updated = choices
                                updated[path] = "merged"
                                let result = try await submit(updated,"save",offset,review.draftRevision,path,mergedText)
                                page = result.collisionReview
                                choices = [:]; editPath = nil; failure = nil
                            } catch { failure = error.localizedDescription }
                        }
                    }
                    .buttonStyle(.corptiePrimary)
                }.disabled(busy)
            }.padding().frame(idealWidth:640,idealHeight:480)
        }
        .padding().frame(idealWidth: 520, idealHeight: 440)
        .disabled(busy)
    }
}
