import SwiftUI
import CorptieClientCore

/// A bounded, event-refreshed view. No timer, Provider call or history copy.
public struct ConversationChildDelivery: View {
    let taskID: String
    let refreshID: String
    let api: @MainActor () async throws -> ClientTaskHierarchyAPI
    let openArtifact: ((ClientResourceFocus) -> Void)?
    @State private var status: ClientChildDeliveryStatus?
    @State private var records: [ClientChildDelivery] = []
    @State private var cursor: String?
    @State private var busy = false
    @State private var error: String?
    @State private var intent: ClientChildCompletionIntent?
    @State private var previewOpen = false
    @State private var preview: ClientChildArtifactPreview?
    @State private var previewError: String?
    public init(taskID: String,refreshID: String,api: @escaping @MainActor () async throws -> ClientTaskHierarchyAPI,
                openArtifact: ((ClientResourceFocus) -> Void)? = nil) {
        self.taskID=taskID; self.refreshID=refreshID; self.api=api
        self.openArtifact = openArtifact
    }
    public var body: some View {
        VStack(alignment:.leading,spacing:6) {
            if let status, status.parentTaskId != nil {
                if let operation=status.operation {
                    record(operation)
                    if operation.state == "blocked" {
                        Text("若交付版本已变化，请重新验收；资源仍保留。")
                            .font(.caption).foregroundStyle(.secondary)
                    }
                }
                if status.operation == nil || status.operation?.state == "blocked" {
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
                                let result = try await api().childArtifactPreview(taskID: taskID)
                                try Task.checkCancellation()
                                preview = result
                            } catch is CancellationError { } catch {
                                if !Task.isCancelled { previewError = error.localizedDescription }
                            }
                        }
                    }
                    Button("验收并交付") { intent=nil; Task { await accept(status) } }
                }
            } else if !records.isEmpty {
                Text("子任务交付记录").font(.caption.weight(.semibold))
                ForEach(records) { record($0) }
                if cursor != nil { Button("加载更多") { Task { await load(more:true) } } }
            }
            if status?.parentTaskId != nil || !records.isEmpty {
                Button("刷新交付状态") { Task { await load() } }.font(.caption)
            }
            if let error {
                Text(error).font(.caption).foregroundStyle(.red).textSelection(.enabled)
                if intent != nil {
                    Button("重试本次验收") { if let status { Task { await accept(status) } } }.font(.caption)
                }
            }
        }
        .disabled(busy)
        .task(id:"\(taskID):\(refreshID)") { await load() }
    }
    private func record(_ value: ClientChildDelivery) -> some View {
        VStack(alignment:.leading,spacing:3) {
            Text("\(value.title) · \(label(value))").font(.caption)
            if let message=value.errorMessage { Text(message).font(.caption).foregroundStyle(.orange).textSelection(.enabled) }
            if !value.artifacts.isEmpty {
                DeliveryArtifactLinks(files: value.artifacts, openArtifact: openArtifact)
            }
            if value.canRetry { Button("重试交付") { Task { await retry(value) } }.font(.caption) }
        }
    }
    private func label(_ value: ClientChildDelivery) -> String {
        switch value.state {
        case "completed": return value.cleanupPending == true ? "已交付，正在回收" : value.cleanupPending == false ? "已交付并回收" : "已交付"
        case "blocked": return "已暂停，资源保留"
        case "superseded": return "已由新验收取代"
        default:
            switch value.phase { case "artifacts": return "移交 Artifact 中"; case "cleanup": return "安全清理中"; default: return "等待或交付代码中" }
        }
    }
    @MainActor private func load(more: Bool = false) async {
        guard !busy else { return }; busy=true; defer { busy=false }
        do {
            let client=try await api()
            let value=try await client.childDelivery(taskID:taskID)
            guard !Task.isCancelled else { return }
            status=value
            if value.parentTaskId == nil {
                let page=try await client.childDeliveries(taskID:taskID,cursor:more ? cursor : nil)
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
            if intent == nil { intent=try await client.prepareChildAcceptance(taskID:taskID,title:status.title,requestID:UUID().uuidString) }
            guard let intent else { return }
            guard intent.taskId == taskID else { self.intent=nil; return }
            let result=try await client.acceptChild(intent)
            self.status = .init(taskId:status.taskId,title:status.title,parentTaskId:status.parentTaskId,operation:result)
            self.intent=nil; error=nil
        } catch { self.error=error.localizedDescription }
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
                        .buttonStyle(.borderless).font(.caption)
                } else {
                    label.font(.caption).foregroundStyle(.secondary)
                }
            }
            if files.count > 3 {
                Button { expanded.toggle() } label: {
                    if expanded { Text("收起文件", bundle: .module) }
                    else { Text("查看全部 \(files.count) 个文件", bundle: .module) }
                }.buttonStyle(.borderless).font(.caption)
            }
        }
    }
}
