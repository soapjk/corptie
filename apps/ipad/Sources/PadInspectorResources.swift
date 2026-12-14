#if os(iOS)
import SwiftUI
import CorptieClientCore
import CorptieConversation
import UniformTypeIdentifiers
import UIKit

struct PadInspectorResources<Primary: View, Secondary: View>: View {
    @Bindable var store: PadInspectorStore
    let connection: PadConnection
    let sessionID: String
    @Bindable var workspace: PadWorkspace
    let kind: ConversationInspectorKind
    let onOpenAutomation: (String) -> Void
    let primary: (ConversationReferenceManagement) -> Primary
    let secondary: Secondary
    let providerManagementID: String?
    let richPresentation: Bool
    let standaloneCard: String?
    init(store: PadInspectorStore, connection: PadConnection, sessionID: String, workspace: PadWorkspace, kind: ConversationInspectorKind,
         onOpenAutomation: @escaping (String) -> Void, providerManagementID: String? = nil, richPresentation: Bool = false,
         standaloneCard: String? = nil,
         @ViewBuilder primary: @escaping (ConversationReferenceManagement) -> Primary, @ViewBuilder secondary: () -> Secondary) {
        self.store = store
        self.connection = connection
        self.sessionID = sessionID
        self.workspace = workspace
        self.kind = kind
        self.onOpenAutomation = onOpenAutomation
        self.primary = primary
        self.secondary = secondary()
        self.providerManagementID = providerManagementID
        self.richPresentation = richPresentation
        self.standaloneCard = standaloneCard
    }
    @Environment(\.openURL) private var openURL
    @State private var editor: PadInspectorEdit?
    @State private var document: PadInspectorDocument?
    @State private var confirmation: PadInspectorEdit?
    @State private var allReferences = false
    @State private var allArtifacts = false
    @State private var moreArtifacts: [ClientInspectorValue] = []
    @State private var nextArtifactOffset: ClientInspectorValue?
    @State private var artifactGeneration = 0
    @State private var loadingMore = false
    @State private var importing = false
    @State private var importAsArtifact = false
    @State private var moreMemories: [ClientInspectorValue] = []
    @State private var nextMemoryCursor: ClientInspectorValue?
    @State private var worktree: ClientInspectorValue = .null
    @State private var inspectingWorktree = false
    @State private var acknowledgingUnknown = false
    @State private var recallsExpanded = false
    @State private var resourceManagementPresented = false
    private var locked: Bool { store.busy || store.pending != nil }
    private func section(_ key: String) -> ClientInspectorValue { store.sections[key] ?? .null }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if let standaloneCard {
                if store.connected, store.snapshot?.sessionId == sessionID {
                    if standaloneCard == "provider" { environment }
                    else if standaloneCard == "turnMetrics" { turnAnalysis }
                    else if standaloneCard == "resources" {
                        if store.snapshot?.projectId != nil { artifacts; memories }
                        references
                    }
                } else { ProgressView("正在同步详情…") }
            } else {
            connectionStatus
            if let providerManagementID {
                if store.connected, store.snapshot?.sessionId == sessionID,
                   store.snapshot?.environment["provider"].text == providerManagementID {
                    environment
                    if let error = store.error { Text(error).font(.caption).foregroundStyle(.red) }
                } else {
                    ContentUnavailableView("Provider 绑定已变化", systemImage: "exclamationmark.triangle")
                }
            } else {
            SessionDetailSections {
                primary(referenceManagement)
            } abilities: {
            ConversationSessionAbilities(scope: "\(connection.serverID):\(sessionID)",
                refreshKey: String(section("abilities")["resourceVersion"].number ?? -1), read: {
                let api = ClientInspectorAPI(transport: try await connection.transport())
                return try await api.read(sessionID: sessionID, resource: "abilities")
            }, update: { fields, requestID in
                let api = ClientInspectorAPI(transport: try await connection.transport())
                let receipt = try await api.command(sessionID: sessionID, requestID: requestID,
                    action: "abilities.update", fields: fields)
                guard receipt.status == "completed" else {
                    throw ClientServiceFailure(statusCode: 409, code: receipt.errorCode ?? "SESSION_ABILITY_OUTCOME_UNCONFIRMED")
                }
            }).id("abilities:\(connection.serverID):\(sessionID)")
            } management: {
                if richPresentation {
                    ConversationDetailResourceMenu(canAddReference: !locked && store.connected, canOpenResources: store.connected,
                        addReference: { editor = referenceEditor(type: "webURL", title: "网页链接") },
                        manageMemory: store.snapshot?.projectId != nil || store.snapshot?.taskId != nil
                            ? { resourceManagementPresented = true } : nil,
                        openResources: { resourceManagementPresented = true })
                } else { nativeManagementContent }
            } checklist: {
                if workspace.selection == sessionID, store.snapshot?.sessionId == sessionID {
                    let owner = workspace.detailSession(sessionID)?.logicalSessionId
                    let plan = workspace.latestConversationChecklist.flatMap {
                        $0.matchesChecklistOwner(logicalSessionID: owner, historicalTaskID: store.snapshot?.taskId) ? $0 : nil
                    }
                    ConversationDetailChecklist(plan: plan, failed: false) { plan in
                        TaskExecutionChecklist(plan: plan, columns: 1,
                            canEdit: store.connected && !locked && workspace.canEditChecklist(plan, in: sessionID),
                            openAssignment: workspace.openChecklistAssignment) { command in
                            guard workspace.canEditChecklist(plan, in: sessionID) else { throw ClientConnectionError.invalidResponse }
                            _ = try await ClientExecutionChecklistAPI(transport: try await connection.transport(),
                                route: .pairedDevice).update(logicalSessionID: plan.logicalSessionId, command: command)
                        }
                    }
                }
            }
            }
            }
        }
        .sheet(isPresented: $resourceManagementPresented) {
            NavigationStack {
                ScrollView {
                    PadInspectorResources<EmptyView, EmptyView>(store: store, connection: connection, sessionID: sessionID,
                        workspace: workspace, kind: kind, onOpenAutomation: onOpenAutomation, standaloneCard: "resources") { _ in
                        EmptyView()
                    } secondary: { EmptyView() }
                    .padding()
                }
                .navigationTitle("资源管理与审计")
                .toolbar { ToolbarItem(placement: .confirmationAction) { Button("关闭") { resourceManagementPresented = false }.buttonStyle(.corptieInline) } }
            }
        }
        .sheet(item: $editor) { edit in
            PadInspectorEditor(edit: edit) { values in
                Task { await store.command(edit.action, fields: values, sessionID: sessionID, connection: connection) }
            }
        }
        .sheet(item: $document) { item in
            PadInspectorDocumentView(document: item, connection: connection, sessionID: sessionID, store: store)
        }
        .confirmationDialog(confirmation?.title ?? "确认操作", isPresented: Binding(
            get: { confirmation != nil }, set: { if !$0 { confirmation = nil } }), titleVisibility: .visible) {
            if let value = confirmation {
                Button(value.title, role: value.destructive ? .destructive : nil) {
                    confirmation = nil
                    Task { await store.command(value.action, fields: value.fields, sessionID: sessionID, connection: connection) }
                }
            }
            Button("取消", role: .cancel) { confirmation = nil }
        }
        .onChange(of: section("artifacts")) { _, _ in resetArtifactPages() }
        .onChange(of: workspace.detailSession(sessionID)?.logicalSessionId) { _, _ in resetArtifactPages() }
        .onChange(of: section("memories")) { _, _ in moreMemories = []; nextMemoryCursor = nil }
        .onChange(of: sessionID) { _, _ in recallsExpanded = false; resetArtifactPages(); retireReferenceEditors() }
        .onChange(of: store.connected) { _, connected in if !connected { resetArtifactPages(); retireReferenceEditors() } }
        .onChange(of: store.snapshot?.taskId) { _, _ in retireReferenceEditors() }
        .onChange(of: store.snapshot?.projectId) { _, _ in retireReferenceEditors() }
        .fileImporter(isPresented: $importing, allowedContentTypes: [.data]) { result in
            switch result {
            case .success(let url): Task { await importDocument(url) }
            case .failure(let error): store.error = error.localizedDescription
            }
        }
        .alert("已人工核对实际结果？", isPresented: $acknowledgingUnknown) {
            Button("已核对，解除本地锁", role: .destructive) { store.acknowledgeUnknownOutcome() }
            Button("取消", role: .cancel) { }
        } message: {
            Text("原操作可能已经执行。这只解除本地操作锁，不撤销、不重发，也不将未知结果标记为成功。请先在实际数据中核对结果。")
        }
    }

    private var nativeManagementContent: some View {
        VStack(alignment: .leading, spacing: 12) {
            taskControls
            secondary
            if store.snapshot?.taskDefinition?["lifecycleState"].text == "done" { taskWorktree }
            if store.snapshot?.projectId != nil { artifacts; memories }
            references
            if let scheduleError = store.snapshot?.errors["schedules"] { scheduleFailure(scheduleError) }
            else if !section("schedules").items.isEmpty { schedules }
            if !section("recalls").items.isEmpty { recalls.modifier(ConversationDetailModuleSurface()) }
            if section("turn")["identity"]["turnExecutionId"] != .null || store.snapshot?.errors["turn"] != nil { turnAnalysis }
            environment
        }
    }

    @ViewBuilder private var connectionStatus: some View {
        if store.snapshot == nil && store.error == nil { ProgressView("正在连接详情推送…") }
        if !store.connected && store.snapshot != nil && store.error != nil {
            Label("详情连接中断，保留上次数据", systemImage: "wifi.slash").font(.footnote).foregroundStyle(.orange)
        }
        if let error = store.error { Text(error).font(.footnote).foregroundStyle(.red).textSelection(.enabled) }
        if store.pending != nil {
            Button("核对原操作结果（不重发）") { Task { await store.reconcile(connection: connection) } }.buttonStyle(.corptieAction)
                .disabled(store.busy)
            Text(store.pending?.requestID ?? "").font(.caption2.monospaced()).textSelection(.enabled)
            Button("已人工核对，处理未知结果…") { acknowledgingUnknown = true }.buttonStyle(.corptieAction).disabled(store.busy)
        }
        ForEach((store.snapshot?.errors.keys.sorted() ?? []).filter { $0 != "schedules" }, id: \.self) { key in
            Text("\(key)：\(store.snapshot?.errors[key] ?? "")（保留旧数据）").font(.caption).foregroundStyle(.orange)
        }
    }

    private func retireReferenceEditors() {
        editor = nil; confirmation = nil; importing = false
    }
    private var canManageReferences: Bool {
        store.connected && !locked && store.snapshot?.sessionId == sessionID
            && workspace.sessionsByID[sessionID] != nil
    }
    private var referenceManagement: ConversationReferenceManagement {
        .init(addKinds: ConversationReferenceAddKind.allCases, canAdd: canManageReferences,
            add: { kind in
                guard canManageReferences else { return }
                editor = referenceEditor(type: kind.rawValue,
                    title: kind == .localFile ? "Mac 本地文件" : kind.title)
            }, operations: referenceOperations, perform: performReferenceOperation,
            importFile: {
                guard canManageReferences else { return }
                importAsArtifact = false; importing = true
            })
    }
    private func managedReference(_ id: String) -> ClientInspectorValue? {
        guard canManageReferences else { return nil }
        return section("references").items.first { $0["referenceId"].text == id }
    }
    private func referenceOperations(_ id: String) -> [ConversationReferenceOperation] {
        guard let reference = managedReference(id) else { return [] }
        var result: [ConversationReferenceOperation] = []
        if reference["enabled"].flag && reference["status"].text == "available",
           reference["targetType"].text == "webURL" { result.append(.open) }
        if reference["targetType"].text == "localFile" { result += [.copyPath, .refresh, .replace] }
        if reference["targetType"].text == "webURL" { result.append(.refresh) }
        result += [reference["enabled"].flag ? .disable : .enable, .remove]
        return result
    }
    private func performReferenceOperation(_ id: String, _ operation: ConversationReferenceOperation) {
        guard let reference = managedReference(id), referenceOperations(id).contains(operation) else { return }
        switch operation {
        case .enable, .disable:
            Task { await store.command("reference.update", fields: ["id": .string(id), "enabled": .bool(operation == .enable)],
                sessionID: sessionID, connection: connection) }
        case .refresh: perform("reference.refresh", id: .string(id))
        case .remove: confirm("移除引用？", action: "reference.delete", id: .string(id))
        case .copyPath: UIPasteboard.general.string = reference["locator"].text
        case .replace:
            editor = PadInspectorEdit(title: "更换 Mac 文件路径", action: "reference.update",
                fields: ["id": .string(id)], inputs: [.init(key: "locator", label: "Mac 上的绝对路径")])
        case .open:
            if let raw = reference["locator"].text, let url = URL(string: raw),
               ["http", "https"].contains(url.scheme) { openURL(url) }
        case .reveal: break // Finder is a desktop-only operation.
        }
    }

    private var references: some View {
        let items = section("references").items
        return ConversationDetailModuleCard(title: "引用内容", systemImage: "link", headerActions: {
            Menu {
                Button("导入本机文件…") { importAsArtifact = false; importing = true }
                ForEach([("localFile", "Mac 本地文件"), ("webURL", "网页链接"), ("project", "项目"),
                         ("task", "Task"), ("agent", "角色"), ("session", "其他会话")], id: \.0) { type, title in
                    Button(title) { editor = referenceEditor(type: type, title: title) }
                }
            } label: { ConversationDetailHeaderIcon(systemName: "plus") }
                .corptieIconMenuStyle()
                .accessibilityLabel("添加引用")
                .disabled(locked)
            if items.count > 2 {
                Button { allReferences.toggle() } label: {
                    ConversationDetailHeaderIcon(systemName: allReferences ? "chevron.up" : "chevron.down")
                }
                .buttonStyle(.corptieInline)
                .accessibilityLabel(allReferences ? "收起引用" : "展开全部引用（\(items.count)）")
            }
        }) {
            ForEach(allReferences ? items : Array(items.prefix(2)), id: \.inspectorID) { reference in
                referenceRow(reference)
            }
            if items.isEmpty && store.snapshot?.errors["references"] == nil { Text("暂无引用").font(.footnote).foregroundStyle(.secondary) }
        }
    }
    private func referenceRow(_ reference: ClientInspectorValue) -> some View {
        ConversationReferenceRow(title: reference["displayName"].text ?? "引用",
            status: ConversationReferenceStatus.label(for: reference["status"].text ?? "",
                targetType: reference["targetType"].text, enabled: reference["enabled"].flag),
            systemImage: ConversationReferenceSymbol.symbol(for: reference["targetType"].text ?? ""),
            enabled: reference["enabled"].flag,
            statusAvailable: reference["status"].text == "available",
            localPath: reference["targetType"].text == "localFile" ? reference["locator"].text : nil,
            checkError: reference["targetType"].text == "localFile" ? reference["metadata"]["lastError"].text : nil) {
            Toggle("启用引用", isOn: Binding(get: { reference["enabled"].flag }, set: { enabled in
                Task { await store.command("reference.update", fields: ["id": reference["referenceId"], "enabled": .bool(enabled)],
                    sessionID: sessionID, connection: connection) }
            })).labelsHidden().disabled(locked)
            Menu {
                if reference["targetType"].text == "webURL" {
                    Button("刷新快照") { perform("reference.refresh", id: reference["referenceId"]) }
                    if let value = reference["locator"].text, let url = URL(string: value), ["http", "https"].contains(url.scheme) {
                        Button("打开网页") { openURL(url) }
                    }
                }
                if reference["targetType"].text == "localFile", let path = reference["locator"].text {
                    Button("复制文件路径") { UIPasteboard.general.string = path }
                    Button("重新检查文件") { perform("reference.refresh", id: reference["referenceId"]) }
                    Button("更换 Mac 文件路径") {
                        editor = PadInspectorEdit(title: "更换文件路径", action: "reference.update",
                            fields: ["id": reference["referenceId"]], inputs: [
                                .init(key: "locator", label: "Mac 上的绝对路径")])
                    }
                    ShareLink("分享 Mac 文件路径", item: path)
                }
                Button("移除引用", role: .destructive) {
                    confirm("移除引用？", action: "reference.delete", id: reference["referenceId"])
                }
            } label: { Image(systemName: "ellipsis").frame(width: 32, height: 44) }.corptieIconMenuStyle()
            .disabled(locked)
                .accessibilityLabel("引用操作")
        }
    }
    private func referenceEditor(type: String, title: String) -> PadInspectorEdit {
        let local = ["localFile", "webURL"].contains(type)
        let choices: [(String, String)]
        switch type {
        case "project": choices = workspace.projects.map { ($0.id, $0.displayName) }
        case "task": choices = workspace.tasks.map { ($0.id, $0.title) }
        case "session": choices = workspace.sessions.filter { $0.id != sessionID }.map { ($0.id, $0.title) }
        case "agent": choices = (workspace.controlPages[.roles]?.items ?? workspace.directControlSnapshot?.roles)?.map { ($0.id, $0.name) } ?? []
        default: choices = []
        }
        return PadInspectorEdit(title: "添加\(title)", action: "reference.create",
            fields: ["targetType": .string(type)], inputs: [
                .init(key: local ? "locator" : "targetId", label: local ? (type == "localFile" ? "Mac 上的绝对路径" : "网页 URL") : title,
                      choices: choices), .init(key: "displayName", label: "显示名称（可选）")])
    }

    private var artifacts: some View {
        let values = section("artifacts")["items"].items + moreArtifacts
        return ConversationDetailModuleCard(title: store.snapshot?.taskId == nil ? "Artifacts" : "Artifact 引用",
            systemImage: "doc.on.doc", headerActions: {
            Menu {
                Button("创建 Artifact") { createArtifact() }
                Button("导入本地文档") { importAsArtifact = true; importing = true }
            } label: { ConversationDetailHeaderIcon(systemName: "plus") }
                .corptieIconMenuStyle()
                .accessibilityLabel("添加 Artifact")
                .disabled(locked)
            if values.count > 2 || section("artifacts")["hasMore"].flag {
                Button { allArtifacts.toggle() } label: {
                    ConversationDetailHeaderIcon(systemName: allArtifacts ? "chevron.up" : "chevron.down")
                }
                .buttonStyle(.corptieInline)
                .accessibilityLabel(allArtifacts ? "收起 Artifact" : "展开全部 Artifact")
            }
        }) {
            ForEach(allArtifacts ? values : Array(values.prefix(2)), id: \.inspectorID) { artifact in
                let references = artifact["references"].items.filter { $0["revokedAt"] == .null }
                let focus = ConversationInspectorPolicy.artifactFocus(artifact,
                    logicalID: workspace.detailSession(sessionID)?.logicalSessionId, sessionID: sessionID)
                Button {
                    if let focus { NotificationCenter.default.post(name: .corptieOpenResource, object: focus) }
                } label: {
                    ConversationArtifactRow(title: artifact["title"].text ?? "Artifact",
                        summary: artifact["summary"].text ?? "", visibility: artifact["visibility"].text ?? "",
                        version: focus?.version ?? 1,
                        revoked: artifact["status"].text == "revoked",
                        required: references.contains { $0["required"].flag },
                        pendingVersion: references.contains { $0["pendingVersion"] != .null })
                }.buttonStyle(.corptieContainer).disabled(focus == nil)
            }
            if allArtifacts, let offset = (nextArtifactOffset ?? section("artifacts")["nextOffset"]).number {
                Button("加载更多 Artifact") { Task { await loadMoreArtifacts(offset) } }.buttonStyle(.corptieAction)
                    .disabled(loadingMore)
            }
        }
    }
    private func createArtifact() {
        editor = .init(title: "创建 Artifact", action: "artifact.create", fields: ["mimeType": .string("text/markdown")],
            inputs: [.init(key: "title", label: "标题"), .init(key: "summary", label: "摘要"), .init(key: "content", label: "正文", multiline: true)])
        if kind == .task {
            editor?.fields["relation"] = .string("implementation_spec")
            editor?.fields["required"] = .bool(false)
            editor?.fields["versionPolicy"] = .string("fixed")
            editor?.inputs += [
                .init(key: "relation", label: "引用关系", choices: ["implementation_spec", "security_requirement", "test_plan", "research_evidence", "handoff", "acceptance_evidence"].map { ($0, $0) }),
                .init(key: "required", label: "必需文档", choices: [("false", "否"), ("true", "是")]),
                .init(key: "versionPolicy", label: "版本策略", choices: [("fixed", "固定版本"), ("latest_approved", "最新已批准版本")])]
        }
    }
    private func resetArtifactPages() {
        artifactGeneration &+= 1
        moreArtifacts = []
        nextArtifactOffset = nil
    }
    private func loadMoreArtifacts(_ offset: Double) async {
        guard !loadingMore, store.connected, store.snapshot?.sessionId == sessionID,
              let expected = Int(exactly: offset), expected >= 0 else { return }
        let generation = artifactGeneration
        loadingMore = true; defer { loadingMore = false }
        do {
            let owner = try ClientSessionOwnershipContract.requireLogicalID(workspace.detailSession(sessionID)?.logicalSessionId)
            let api = ClientInspectorAPI(transport: try await connection.transport())
            let page = try await api.read(sessionID: owner, resource: "artifacts", parameters: ["offset": .number(offset)])
            guard !Task.isCancelled, store.connected, generation == artifactGeneration, store.snapshot?.sessionId == sessionID,
                  workspace.detailSession(sessionID)?.logicalSessionId == owner,
                  (nextArtifactOffset ?? section("artifacts")["nextOffset"]).number == offset else { return }
            let next = page["nextOffset"].number.flatMap { Int(exactly: $0) }
            guard page["hasMore"].flag == (next != nil), next.map({ $0 > expected }) ?? true else {
                throw ClientConnectionError.invalidResponse
            }
            var seen = Set((section("artifacts")["items"].items + moreArtifacts).compactMap { $0["artifactId"].text })
            moreArtifacts += page["items"].items.filter { item in
                guard let id = item["artifactId"].text, !id.isEmpty else { return false }
                return seen.insert(id).inserted
            }
            nextArtifactOffset = page["nextOffset"]
        } catch is CancellationError { }
        catch {
            guard generation == artifactGeneration, store.connected else { return }
            if let failure = error as? ClientServiceFailure, [401, 403, 404, 410].contains(failure.statusCode) {
                resetArtifactPages()
            }
            store.error = PadWorktreeFailure.describe(error, stage: "加载更多 Artifact")
        }
    }

    private var memories: some View {
        ConversationDetailModuleCard(title: store.snapshot?.taskId == nil ? "项目记忆" : "Task 记忆",
            systemImage: "brain", headerActions: {
            Button {
                editor = .init(title: "记录记忆", action: "memory.create", inputs: [
                    .init(key: "kind", label: "类型", choices: ["fact", "lesson", "preference", "procedure", "dev_experience", "feedback", "episodic", "skill"].map { ($0, $0) }),
                    .init(key: "content", label: "内容", multiline: true), .init(key: "tags", label: "标签（逗号分隔）")])
            } label: { ConversationDetailHeaderIcon(systemName: "plus") }
                .buttonStyle(.corptieInline)
                .accessibilityLabel("记录记忆")
                .disabled(locked)
        }) {
            ForEach(section("memories")["items"].items + moreMemories, id: \.inspectorID) { memory in
                ConversationMemoryRow(kind: memory["kind"].text ?? "记忆",
                    content: memory["content"].text ?? "",
                    sourceType: memory["sourceType"].text ?? "",
                    trustLevel: memory["trustLevel"].text ?? "") {
                    Button("查看审计") { document = .init(title: "记忆审计", resource: "memory-audit", value: memory, parameters: ["id": memory["id"]]) }
                        .buttonStyle(.corptieAction)
                    Button("编辑记忆") {
                        editor = .init(title: "编辑记忆", action: "memory.update", fields: ["id": memory["id"], "expectedVersion": memory["version"],
                            "content": memory["content"], "tags": .string(memory["tags"].items.compactMap(\.text).joined(separator: ","))],
                            inputs: [.init(key: "content", label: "内容", multiline: true), .init(key: "tags", label: "标签（逗号分隔）")])
                    }.buttonStyle(.corptieAction).disabled(locked || memory["revokedAt"] != .null)
                    Button(memory["revokedAt"] == .null ? "撤销记忆" : "恢复记忆") {
                        confirmation = .init(title: memory["revokedAt"] == .null ? "撤销这条记忆？" : "恢复这条记忆？",
                            action: memory["revokedAt"] == .null ? "memory.revoke" : "memory.restore",
                            fields: ["id": memory["id"], "expectedVersion": memory["version"], "confirmed": .bool(true)], destructive: memory["revokedAt"] == .null)
                    }.buttonStyle(.corptieAction).disabled(locked)
                }
            }
            if (nextMemoryCursor ?? section("memories")["nextCursor"]) != .null {
                Button("加载更多记忆") { Task { await loadMoreMemories() } }.buttonStyle(.corptieAction).disabled(loadingMore)
            }
        }
    }
    private func loadMoreMemories() async {
        loadingMore = true; defer { loadingMore = false }
        do {
            let api = ClientInspectorAPI(transport: try await connection.transport())
            let page = try await api.read(sessionID: sessionID, resource: "memories", parameters: ["cursor": nextMemoryCursor ?? section("memories")["nextCursor"]])
            guard !Task.isCancelled else { return }
            moreMemories += page["items"].items; nextMemoryCursor = page["nextCursor"]
        } catch { store.error = PadWorktreeFailure.describe(error, stage: "加载更多记忆") }
    }
    @ViewBuilder private var taskControls: some View {
        if kind == .task {
            let definition = store.snapshot?.taskDefinition
            let task = workspace.tasks.first { $0.id == workspace.sessionsByID[sessionID]?.taskId }
            let summary = definition.flatMap {
                ConversationTaskSummary(inspectorValue: $0["summary"], taskRevision: $0["revision"].number.map(Int.init))
            }
            ConversationTaskInformationCard(summary: summary, showsWhenEmpty: true,
                autoTitleEnabled: definition?["autoTitleEnabled"] == .null ? true : definition?["autoTitleEnabled"].flag,
                autoTitleUpdating: locked,
                onAutoTitleChange: { enabled in
                    Task { await store.command("task.update", fields: ["autoTitleEnabled": .bool(enabled)],
                        sessionID: sessionID, connection: connection) }
                }, coordinationEnabled: (definition?["parentLogicalSessionId"].text ?? task?.parentLogicalSessionId) == nil
                    ? (definition?["coordinationEnabled"].flag ?? false) : nil,
                coordinationUpdating: locked,
                coordinationDispatches: task?.coordinationDispatches ?? [],
                onCoordinationChange: { enabled in
                    Task { await store.command("task.update", fields: ["coordinationEnabled": .bool(enabled)],
                        sessionID: sessionID, connection: connection) }
                }, hierarchy: taskHierarchy(definition) ?? task?.hierarchy,
                deliveryTaskID:store.snapshot?.taskId ?? task?.id,
                deliveryLogicalSessionID:task?.logicalSessionId,
                deliveryRefreshID:String(task?.resourceVersion ?? 0),deliveryAPI:{
                    ClientTaskHierarchyAPI(transport:try await connection.transport(),surface:.pairedDevice)
                }, openDeliveryArtifact: { NotificationCenter.default.post(name: .corptieOpenResource, object: $0) }) {
                if let parentID=definition?["parentLogicalSessionId"].text ?? task?.parentLogicalSessionId,
                   let parentSession=workspace.detailSession(parentID)?.id {
                    Button { workspace.selection=parentSession } label: {
                        ConversationDetailHeaderIcon(systemName:"arrow.up.backward")
                    }.buttonStyle(.corptieAction).accessibilityLabel("打开父任务").disabled(locked)
                }
                if let definition {
                    Button {
                        editor = .init(title: "编辑 Task", action: "task.update", fields: definition.fields,
                            inputs: [.init(key: "title", label: "标题"),
                                     .init(key: "priority", label: "优先级", choices: ["low", "medium", "high", "urgent"].map { ($0, $0) }),
                                     .init(key: "mainAgentId", label: "角色", choices: definition["agents"].items.compactMap {
                                         guard let id = $0["id"].text else { return nil }; return (id, $0["name"].text ?? id)
                                     })])
                        editor?.fields.removeValue(forKey: "summary"); editor?.fields.removeValue(forKey: "agents")
                        editor?.fields.removeValue(forKey: "lifecycleState")
                        editor?.fields.removeValue(forKey: "autoTitleEnabled")
                        editor?.fields.removeValue(forKey: "parentTaskId")
                        editor?.fields.removeValue(forKey: "parentLogicalSessionId")
                        editor?.fields.removeValue(forKey: "hierarchy")
                    } label: { ConversationDetailHeaderIcon(systemName: "pencil") }
                        .buttonStyle(.corptieAction)
                        .accessibilityLabel("编辑 Task")
                        .disabled(locked)
                }
            }
        }
    }
    private func taskHierarchy(_ definition: ClientInspectorValue?) -> TaskHierarchySummary? {
        guard let value = definition?["hierarchy"], value != .null,
              let data = try? JSONEncoder().encode(value) else { return nil }
        return try? JSONDecoder().decode(TaskHierarchySummary.self, from:data)
    }
    private var schedules: some View {
        ConversationDetailModuleCard(title: "计划任务", systemImage: "clock.badge") {
            ForEach(section("schedules").items, id: \.inspectorID) { task in
                let id = PadControlPresentation.automationID(task)
                Button {
                    if let id { onOpenAutomation(id) }
                } label: {
                    HStack {
                        VStack(alignment: .leading, spacing: 3) {
                            Text(task["name"].text ?? "计划任务")
                            Text("\(PadControlPresentation.status(task["scheduleType"].text ?? "")) · \(PadControlPresentation.status(task["status"].text ?? ""))")
                                .font(.caption).foregroundStyle(.secondary)
                            if let time = task["nextRunAt"].text ?? task["runAt"].text {
                                Text(PadControlPresentation.date(time)).font(.caption).foregroundStyle(.secondary)
                            }
                        }
                        Spacer(minLength: 8)
                        Image(systemName: "chevron.right").font(.caption).foregroundStyle(.secondary)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.corptieInline)
                .disabled(id == nil)
                .accessibilityLabel("打开计划任务：\(task["name"].text ?? "计划任务")")
                .accessibilityIdentifier("inspector-automation-\(id ?? "unavailable")")
            }
        }
    }
    private func scheduleFailure(_ code: String) -> some View {
        ConversationDetailModuleCard(title: "定时任务", systemImage: "clock.badge") {
            Label(code == "AUTHORIZATION_REVOKED" ? "计划任务权限已失效" : "计划任务暂不可用",
                  systemImage: "exclamationmark.triangle")
                .font(.caption)
                .foregroundStyle(.orange)
        }
    }
    private var taskWorktree: some View {
        ConversationDetailModuleCard(title: "Worktree 回收", systemImage: "arrow.triangle.branch", headerActions: {
            if inspectingWorktree {
                ProgressView().frame(width: 44, height: 44).accessibilityLabel("检查 Worktree 中")
            } else {
                Button { Task { await inspectWorktree() } } label: {
                    ConversationDetailHeaderIcon(systemName: "arrow.clockwise")
                }
                .buttonStyle(.corptieAction)
                .accessibilityLabel("检查 Worktree 状态")
                .disabled(locked)
            }
        }) {
            if worktree != .null {
                Text(worktree["worktree"]["branchName"].text ?? worktree["status"].text ?? "")
                Text(worktree["worktree"]["path"].text ?? "").font(.caption.monospaced()).textSelection(.enabled)
                if let blocker = worktree["blocker"].text { Text(blocker).font(.caption).foregroundStyle(.orange) }
                if worktree["worktree"]["mergedIntoMain"].flag { Label("已合并", systemImage: "checkmark.circle").font(.caption) }
                if worktree["worktree"]["dirty"].flag { Text("存在未提交修改").font(.caption).foregroundStyle(.orange) }
                if worktree["canReclaim"].flag {
                    Button("回收 Worktree", role: .destructive) {
                        confirmation = .init(title: "回收已合并的 Worktree 和本地分支？会话历史会保留。", action: "task.reclaimWorktree",
                            fields: ["confirmed": .bool(true)], destructive: true)
                    }.buttonStyle(.corptieAction).disabled(locked)
                }
            }
        }
    }
    private func inspectWorktree() async {
        inspectingWorktree = true; defer { inspectingWorktree = false }
        do {
            let api = ClientInspectorAPI(transport: try await connection.transport())
            worktree = try await api.read(sessionID: sessionID, resource: "task-worktree")
        } catch { store.error = PadWorktreeFailure.describe(error, stage: "检查 Worktree") }
    }
    private var recalls: some View {
        ConversationDetailDisclosure(isExpanded: $recallsExpanded, header: {
            Label("记忆召回", systemImage: "brain.head.profile")
                .font(.caption.weight(.semibold)).foregroundStyle(.secondary)
        }, content: {
            ForEach(Array(section("recalls").items.enumerated()), id: \.offset) { _, recall in
                VStack(alignment: .leading, spacing: 3) {
                    Text("\(recall["phase"].text ?? "") · \(recall["mode"].text ?? "") · hit \(recall["selectedIds"].items.count)")
                        .font(.caption.bold())
                    ForEach(recall["selectedEntries"].items, id: \.inspectorID) { entry in
                        Text(entry["content"].text ?? entry["id"].text ?? "记忆内容不可用")
                            .font(.caption)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.leading, 8)
                            .textSelection(.enabled)
                    }
                    if !recall["selectedIds"].items.isEmpty && recall["selectedEntries"].items.isEmpty {
                        Text("记忆内容暂不可用").font(.caption).foregroundStyle(.secondary)
                    }
                }
            }
            if section("recalls").items.isEmpty { Text("尚无召回记录").font(.caption).foregroundStyle(.secondary) }
        })
    }
    @ViewBuilder private var turnAnalysis: some View {
        let adapter = PadDetailTurnAdapter(store: store, workspace: workspace, connection: connection, sessionID: sessionID)
        if let summary = adapter.snapshot {
            let session = workspace.sessionsByID[sessionID]
            let owner = connection.businessDisplayScope(sessionID: sessionID, taskID: session?.taskId, projectID: session?.projectId)
            let handle = connection.detailBusinessRepository.entry(for: owner)
            ConversationDetailTurnCard(state: handle.turn, executionID: summary.turnExecutionId,
                expectedSessionIDs: adapter.expectedSessionIDs,
                readSummary: { try await adapter.summary(summary.turnExecutionId) }, readTrace: adapter.trace, liveSnapshot: summary)
        } else if store.snapshot?.errors["turn"] != nil {
            ConversationDetailModuleCard(title: "Turn 分析", systemImage: "point.3.connected.trianglepath.dotted") {
                Text("Turn 摘要暂不可用，请刷新详情重试").font(.caption).foregroundStyle(.secondary)
            }
        }
    }
    private var environment: some View {
        let adapter = PadDetailConfigurationAdapter(store: store, workspace: workspace, connection: connection, sessionID: sessionID)
        return ConversationDetailProviderCard(configuration: adapter.configuration, scope: "\(connection.serverID):\(sessionID)", select: adapter.select, reload: adapter.reload)
    }
    private func perform(_ action: String, id: ClientInspectorValue) {
        Task { await store.command(action, fields: ["id": id], sessionID: sessionID, connection: connection) }
    }
    private func importDocument(_ url: URL) async {
        let artifact = importAsArtifact
        let access = url.startAccessingSecurityScopedResource()
        defer { if access { url.stopAccessingSecurityScopedResource() } }
        do {
            let data = try await Task.detached(priority: .userInitiated) {
                let info = try url.resourceValues(forKeys: [.fileSizeKey])
                guard let size = info.fileSize, size > 0, size <= 8 * 1024 * 1024 else { throw URLError(.dataLengthExceedsMaximum) }
                return try Data(contentsOf: url)
            }.value
            await store.command(artifact ? "artifact.import" : "reference.import", fields: [
                "fileName": .string(url.lastPathComponent), "dataBase64": .string(data.base64EncodedString())],
                sessionID: sessionID, connection: connection)
        } catch { store.error = PadWorktreeFailure.describe(error, stage: "导入文档（上限 8 MB）") }
    }
    private func confirm(_ title: String, action: String, id: ClientInspectorValue) {
        confirmation = .init(title: title, action: action, fields: ["id": id, "confirmed": .bool(true)], destructive: true)
        if action == "reference.delete" { confirmation?.fields.removeValue(forKey: "confirmed") }
    }
}

extension ClientInspectorValue {
    var inspectorID: String {
        for key in ["referenceId", "artifactId", "id", "taskId"] { if let value = self[key].text { return value } }
        return "unknown"
    }
}
#endif
