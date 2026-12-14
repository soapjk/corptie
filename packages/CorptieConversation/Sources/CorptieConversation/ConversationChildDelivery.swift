import SwiftUI
import CorptieClientCore

/// A bounded, event-refreshed view. No timer, Provider call or history copy.
public struct ConversationChildDelivery: View {
    let taskID: String
    let logicalSessionID: String?
    let refreshID: String
    let api: @MainActor () async throws -> ClientTaskHierarchyAPI
    let openArtifact: ((ClientResourceFocus) -> Void)?
    @State private var status: ClientChildDeliveryStatus?
    @State private var records: [ClientChildDelivery] = []
    @State private var cursor: String?
    @State private var busy = false
    @State private var error: String?
    @State private var intent: ClientChildCompletionIntent?
    @State private var history: ClientReclamationHistory?
    @State private var historyOpen = false
    @State private var previewOpen = false
    @State private var preview: ClientChildArtifactPreview?
    @State private var previewError: String?
    public init(taskID: String,logicalSessionID: String? = nil,refreshID: String,api: @escaping @MainActor () async throws -> ClientTaskHierarchyAPI,
                openArtifact: ((ClientResourceFocus) -> Void)? = nil) {
        self.taskID=taskID; self.logicalSessionID=logicalSessionID; self.refreshID=refreshID; self.api=api
        self.openArtifact = openArtifact
    }
    public var body: some View {
        VStack(alignment:.leading,spacing:6) {
            if let status, status.parentTaskId != nil {
                if let id = status.retryReviewId {
                    Button("重试原任务的模型评审") {
                        Task {
                            do { try await api().retryReview(logicalSessionID:logicalSessionID,dispatchID:id); await load() }
                            catch { self.error = error.localizedDescription }
                        }
                    }
                    .buttonStyle(.corptieAction)
                }
                if status.operation == nil {
                    Text("尚未交付", bundle: .module).font(.caption).foregroundStyle(.secondary)
                }
                if let operation=status.operation {
                    record(operation)
                    if operation.state == "blocked" && operation.withdrawalVersion == nil {
                        Text("请按原作业的阻塞原因处理，再继续交付。")
                            .font(.caption).foregroundStyle(.secondary)
                    }
                }
                if status.operation == nil || status.operation?.state == "blocked" || status.operation?.errorCode == "CHILD_RECLAMATION_WITHDRAWN" {
                    if let parent = status.parentLogicalSessionId {
                        Button("请求宿主回收") {
                            Task {
                                do { try await api().reclaimFromHistory(logicalSessionID:logicalSessionID,parentLogicalSessionID:parent); await load() }
                                catch { self.error = error.localizedDescription }
                            }
                        }
                        .buttonStyle(.corptieAction)
                    }
                    if status.canPreviewArtifacts == true {
                        DisclosureGroup(isExpanded: $previewOpen) {
                            if let preview {
                                if preview.deliverables.isEmpty { Text("未指定交付文件", bundle: .module).font(.caption) }
                                else { DeliveryArtifactLinks(files: preview.deliverables, openArtifact: openArtifact) }
                                if let count = preview.counts["legacy"], count > 0 {
                                    Text("沿用旧规则保留 \(count) 个文件", bundle: .module).font(.caption).foregroundStyle(.secondary)
                                }
                            } else if let previewError { Text(previewError).font(.caption).foregroundStyle(.secondary) }
                            else { ProgressView().controlSize(.small) }
                        } label: { Text("预览交付文件", bundle: .module).font(.caption) }
                        .task(id: "\(taskID):\(refreshID):\(previewOpen)") {
                            guard previewOpen else { return }
                            preview = nil; previewError = nil
                            do {
                                let result = try await api().childArtifactPreview(logicalSessionID: logicalSessionID)
                                try Task.checkCancellation()
                                preview = result
                            } catch is CancellationError { } catch {
                                if !Task.isCancelled { previewError = error.localizedDescription }
                            }
                        }
                    }
                    Button("验收并交付") { intent=nil; Task { await accept(status) } }
                        .buttonStyle(.corptieAction)
                }
            } else if !records.isEmpty {
                Text("子任务交付记录").font(.caption.weight(.semibold))
                ForEach(records) { record($0) }
                if cursor != nil { Button("加载更多") { Task { await load(more:true) } }.buttonStyle(.corptieAction) }
            }
            if status != nil {
                DisclosureGroup("查看子任务回收记录", isExpanded: $historyOpen) {
                    if let history {
                        if history.items.isEmpty { Text("没有直属子任务") }
                        let requests = history.items.filter { $0.disposition == "request_only" }.compactMap(\.requestId)
                        if !requests.isEmpty {
                            Button("接管本页已登记的回收请求（\(requests.count)）") {
                                Task { await reconcile(requests) }
                            }
                            .buttonStyle(.corptieAction)
                        }
                        ForEach(history.items) { item in
                            HStack {
                                Text(item.title)
                                Text(historyLabel(item.disposition)).foregroundStyle(.secondary)
                                if ["request_only","no_reclamation_request","purge_pending"].contains(item.disposition) {
                                    Button("请求回收") { Task { await loadHistory(reclaim:item) } }
                                        .buttonStyle(.corptieAction)
                                }
                            }
                            if let id = item.gitJobId ?? item.operationId ?? item.mailboxId { Text(verbatim:id).textSelection(.enabled) }
                            if let reason = item.reason { Text(reason).textSelection(.enabled) }
                        }
                        if let next = history.nextCursor { Button("下一页") { Task { await loadHistory(cursor:next) } }.buttonStyle(.corptieAction) }
                        Button("返回首页并刷新") { Task { await loadHistory() } }.buttonStyle(.corptieAction)
                    }
                }.font(.caption).task(id:"\(taskID):\(historyOpen)") {
                    if historyOpen { await loadHistory() }
                }
            }
            if status?.parentTaskId != nil || !records.isEmpty {
                Button("刷新交付状态") { Task { await load() } }.buttonStyle(.corptieAction).font(.caption)
            }
            if let error {
                Text(error).font(.caption).foregroundStyle(.red).textSelection(.enabled)
                if intent != nil {
                    Button("重试本次验收") { if let status { Task { await accept(status) } } }.buttonStyle(.corptieAction).font(.caption)
                }
            }
        }
        .disabled(busy)
        .task(id:"\(taskID):\(refreshID)") { await load() }
    }
    private func historyLabel(_ state: String) -> String {
        switch state {
        case "reclaimed": return "已回收"
        case "purge_pending": return "删除已记录，待清理回执"
        case "blocked": return "原作业受阻"
        case "existing_operation": return "已登记交付作业"
        case "request_only": return "已登记回收请求，缺少作业"
        default: return "无正式回收请求"
        }
    }
    @MainActor private func reconcile(_ ids: [String]) async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        do {
            let client = try await api()
            let failures = try await client.reconcileHistory(logicalSessionID:logicalSessionID,requestIDs:ids)
            history = try await client.reclamationHistory(logicalSessionID:logicalSessionID)
            error = failures.isEmpty ? nil : failures.joined(separator:"\n")
        } catch { self.error = error.localizedDescription }
    }
    @MainActor private func loadHistory(cursor: String? = nil, reclaim: ClientReclamationHistory.Item? = nil) async {
        do {
            let client = try await api()
            if let reclaim { try await client.reclaimFromHistory(logicalSessionID:reclaim.logicalSessionId,parentLogicalSessionID:logicalSessionID) }
            let page = try await client.reclamationHistory(logicalSessionID:logicalSessionID,cursor:cursor)
            try Task.checkCancellation()
            history = page
        } catch is CancellationError {} catch { self.error = error.localizedDescription }
    }
    private func record(_ value: ClientChildDelivery) -> some View {
        VStack(alignment:.leading,spacing:3) {
            Text("\(value.title) · \(label(value))").font(.caption)
            if let git = value.deliveredGit {
                HStack {
                    Text("已合入", bundle: .module)
                    Text(verbatim: [String(git.headOid.prefix(12)), git.targetBranch].compactMap { $0 }.joined(separator: " → "))
                        .textSelection(.enabled)
                }.font(.caption)
            }
            if let message=value.errorMessage { Text(message).font(.caption).foregroundStyle(.orange).textSelection(.enabled) }
            if !value.artifacts.isEmpty {
                DeliveryArtifactLinks(files: value.artifacts, openArtifact: openArtifact)
            }
            if value.withdrawalVersion != nil {
                Button("撤销回收并恢复开发") { Task { await withdraw(value) } }.buttonStyle(.corptieAction).font(.caption)
            }
            if value.canRetry { Button("重试交付") { Task { await retry(value) } }.buttonStyle(.corptieAction).font(.caption) }
        }
    }
    private func label(_ value: ClientChildDelivery) -> String {
        switch value.state {
        case "completed": return value.cleanupPending == true ? "已交付，正在回收" : value.cleanupPending == false ? "已交付并回收" : "已交付"
        case "blocked": return "已暂停，资源保留"
        case "superseded": return value.errorCode == "CHILD_RECLAMATION_WITHDRAWN" ? "已恢复开发" : "已由新验收取代"
        default:
            switch value.phase { case "artifacts": return "移交 Artifact 中"; case "cleanup": return "安全清理中"; default: return "等待或交付代码中" }
        }
    }
    @MainActor private func load(more: Bool = false) async {
        guard !busy else { return }; busy=true; defer { busy=false }
        do {
            let client=try await api()
            let value=try await client.childDelivery(logicalSessionID:logicalSessionID)
            guard !Task.isCancelled else { return }
            status=value
            if value.parentTaskId == nil {
                let page=try await client.childDeliveries(logicalSessionID:logicalSessionID,cursor:more ? cursor : nil)
                guard !Task.isCancelled else { return }
                records=more ? records + page.items : page.items; cursor=page.nextCursor
            }
            error=nil
        } catch is CancellationError {} catch { self.error=error.localizedDescription }
    }
    @MainActor private func accept(_ status: ClientChildDeliveryStatus) async {
        guard !busy, status.taskId == taskID else { return }; busy=true; defer { busy=false }
        do {
            let client=try await api()
            // Retain the exact submission after a lost response. Never turn a
            // network retry into a new human approval for a different version.
            if intent == nil { intent=try await client.prepareChildAcceptance(logicalSessionID:logicalSessionID,taskID:taskID,title:status.title,requestID:UUID().uuidString) }
            guard let intent else { return }
            guard intent.taskId == taskID else { self.intent=nil; return }
            let result=try await client.acceptChild(intent)
            self.status = .init(taskId:status.taskId,title:status.title,parentTaskId:status.parentTaskId,operation:result,logicalSessionId:status.logicalSessionId,parentLogicalSessionId:status.parentLogicalSessionId)
            self.intent=nil; error=nil
        } catch { self.error=error.localizedDescription }
    }
    @MainActor private func withdraw(_ value: ClientChildDelivery) async {
        guard !busy else { return }
        busy = true
        do {
            _ = try await api().withdrawChildReclamation(value)
            intent = nil
            busy = false
            await load()
            if historyOpen { await loadHistory() }
        } catch {
            busy = false
            self.error = error.localizedDescription
        }
    }
    @MainActor private func retry(_ value: ClientChildDelivery) async {
        guard !busy else { return }; busy=true
        do { _ = try await api().retryChildDelivery(operationID:value.id); error=nil }
        catch { self.error=error.localizedDescription }
        busy=false; await load()
    }
}

struct DeliveryArtifactLinks: View {
    let files: [ClientChildDelivery.Artifact]
    let openArtifact: ((ClientResourceFocus) -> Void)?
    @State private var expanded = false
    var body: some View {
        LazyVStack(alignment: .leading, spacing: 4) {
            ForEach(files.prefix(expanded ? files.count : 3)) { file in
                let label = Label("\(file.title) v\(file.version)", systemImage: "doc")
                if let openArtifact {
                    Button { openArtifact(file.focus) } label: { label }
                        .buttonStyle(.corptieInline).font(.caption)
                } else {
                    label.font(.caption).foregroundStyle(.secondary)
                }
            }
            if files.count > 3 {
                Button { expanded.toggle() } label: {
                    if expanded { Text("收起文件", bundle: .module) }
                    else { Text("查看全部 \(files.count) 个文件", bundle: .module) }
                }.buttonStyle(.corptieInline).font(.caption)
            }
        }
    }
}
