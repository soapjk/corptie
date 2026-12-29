#if os(iOS)
import SwiftUI
import CorptieClientCore
import CorptieConversation
import CorptieClientSecurity

/// Keep command and receipt observation outside the dashboard and its card builders.
private struct PadDetailSuperMode: ViewModifier {
    let connection: PadConnection
    let workspace: PadWorkspace
    let commands: PadEntityCommandState
    let sessionID: String

    func body(content: Content) -> some View {
        content.environment(\.conversationSuperMode, PadSuperMode.setting(
            connection: connection, workspace: workspace, commands: commands, sessionID: sessionID))
    }
}

/// Pure resident-state projection. Opening the rail never requests a timeline.
struct PadConversationInspector: View {
    @Bindable var workspace: PadWorkspace
    let connection: PadConnection
    let sessionID: String
    let onOpenAutomation: (String) -> Void
    let entityCommands: PadEntityCommandState
    @State private var showingFiles = false
    @State private var detailDocument: PadInspectorDocument?
    private struct TaskEditorDestination: Identifiable {
        let id: String
        let task: ClientWorkerSession
        let definition: ClientInspectorValue
        let scope: ClientDetailActionScope
    }
    @State private var detailTaskEditor: TaskEditorDestination?
    private struct WorktreeDestination: Identifiable {
        let id: String
        let authority: ClientDetailActionScope
    }
    @State private var worktreeDestination: WorktreeDestination?
    @State private var detailOpeningGeneration = UUID()
    @State private var richDetailReady: Bool?
    let detailPresentation: ConversationDetailPresentationRepository
    @Environment(\.openURL) private var openURL
    private var inspector: PadInspectorStore { workspace.inspectorStore(for: sessionID) }
    private var session: ClientSession? { workspace.sessionsByID[sessionID] }
    private var resourceScope: String {
        if let scope = try? connection.detailActionScope(sessionID: sessionID, negotiation: .legacy),
           let key = try? PadInspectorStore.contextKey(scope) { return key }
        return "unavailable:\(connection.serverID):\(connection.address):\(sessionID)"
    }
    private var activeDetailDocumentIsCurrent: Bool {
        guard let document = detailDocument else { return true }
        guard inspector.connected, inspector.snapshot?.sessionId == sessionID else { return false }
        let kind = document.resource == "artifact" ? "artifact" : "memory"
        let id = document.value[kind == "artifact" ? "artifactId" : "id"].text ?? ""
        return inspector.snapshot?.residentDetailResource(kind: kind, id: id) != nil
    }
    private var worktreeRefreshID: String {
        let branch = workspace.projects.first { $0.id == session?.projectId }?.maintenanceBranch
        return (session?.updatedAt ?? "") + ":" + (branch ?? "")
    }

    private func phoneIdentity(_ session: ClientSession) -> some View {
        let project = workspace.projects.first { $0.id == session.projectId }
        return VStack(alignment: .leading, spacing: 13) {
            HStack(spacing: 10) {
                if let project {
                    ObjectiveAvatarView(objectiveID: project.id, name: project.name, size: 34)
                }
                Text(session.title).font(.title3.bold()).textSelection(.enabled)
            }
            Divider()
            if let project { LabeledContent("项目") { ProjectTitleLabel(project.projectTitle).lineLimit(1) } }
            LabeledContent("主机", value: connection.connectedCloudMacName ?? connection.address)
            if let role = session.roleId, let name = controls.roleNames[role] {
                LabeledContent("BOT", value: name)
            }
        }
        .padding(16).background(Color(uiColor: .secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 18))
    }

    @Environment(PadControlStore.self) private var controls
    private var kind: ConversationInspectorKind {
        .resolve(sessionKind: session?.sessionKind, workerSessionID: session?.workerSessionId, projectID: session?.projectId)
    }
    var body: some View {
        ConversationDetailDashboard {
            if let session {
                if UIDevice.current.userInterfaceIdiom == .phone {
                    phoneIdentity(session)
                }
                if session.workerSessionId != nil {
                    HStack {
                        Button("工作区文件", systemImage: "folder") { showingFiles = true }
                            .buttonStyle(.corptieAction)
                            .accessibilityIdentifier("conversation.workspaceFiles")
                        Spacer()
                    }
                }
                PadInspectorResources(store: inspector, connection: connection, sessionID: sessionID, workspace: workspace,
                    kind: kind, onOpenAutomation: onOpenAutomation, richPresentation: richDetailReady != false) { references in
                    ConversationServerDetail(scope: resourceScope,
                        sessionID: sessionID, context: ClientDetailContext(sessionKind: session.sessionKind, workerSessionID: session.workerSessionId, projectID: session.projectId), actions: nativeDetailNavigation,
                        coordinator: { selected, canonical in try await detailCoordinator(selected: selected, canonicalSessionID: canonical) },
                        onPresentationChanged: { richDetailReady = $0 },
                        repository: connection.detailBusinessRepository,
                        displayScope: connection.businessDisplayScope(sessionID: sessionID, workerSessionID: session.workerSessionId, projectID: session.projectId),
                        presentationRepository: detailPresentation,
                        adapters: detailAdapters(session, references: references), api: {
                            ClientDetailAPI(transport: try await connection.transport(), route: .pairedDevice)
                        })
                        .id(resourceScope)
                } secondary: {
                    primaryDetail(for: session)
                    let authority = try? connection.detailActionScope(sessionID: sessionID, negotiation: .legacy)
                    ConversationWorktreeCard(sessionID: session.id, refreshID: worktreeRefreshID,
                        api: { try await pinnedWorktreeAPI(authority: authority) },
                        onJob: { job in
                            if job.status != "awaiting_confirmation" {
                                connection.operationNotifications.track(job.id, resourceName: "Worktree")
                                if let notification = job.notification { connection.operationNotifications.observe(notification) }
                            }
                        },openParent:{ id in if let target=permittedDetailSession(id) { workspace.selection=target } })
                        .id("\(connection.serverID):\(connection.address):\(session.id)")
                }
                .modifier(PadDetailSuperMode(connection: connection, workspace: workspace, commands: entityCommands, sessionID: sessionID))
                .id(resourceScope)
            } else {
                ContentUnavailableView("会话尚未同步", systemImage: "bubble.left.and.bubble.right")
            }
        }
        .accessibilityIdentifier("conversation-detail-inspector")
        .sheet(isPresented: $showingFiles) {
            WorkspaceFiles(connected: connection.connected) {
                (try await connection.transport(), sessionID)
            }.id(resourceScope)
        }
        .onChange(of: resourceScope) { _, _ in showingFiles = false }
        .sheet(item: $detailDocument) { document in
            PadInspectorDocumentView(document: document, connection: connection, sessionID: sessionID, store: inspector)
        }
        .sheet(item: $detailTaskEditor) { destination in
            PadEditTaskSheet(connection: connection, commands: entityCommands, task: destination.task,
                detailDefinition: destination.definition, detailScope: destination.scope, detailSessionID: sessionID) { }
        }
        .sheet(item: $worktreeDestination) { destination in
            NavigationStack {
                ScrollView {
                    ConversationWorktreeCard(sessionID: sessionID, refreshID: worktreeRefreshID,
                        api: { try await pinnedWorktreeAPI(expectedWorktreeID: destination.id, authority: destination.authority) },
                        onJob: { job in
                            if job.status != "awaiting_confirmation" {
                                connection.operationNotifications.track(job.id, resourceName: "Worktree")
                                if let notification = job.notification { connection.operationNotifications.observe(notification) }
                            }
                        },openParent:{ id in if let target=permittedDetailSession(id) { workspace.selection=target } })
                }.padding()
                .navigationTitle("原生管理")
                .toolbar { ToolbarItem(placement: .confirmationAction) { Button("关闭") { worktreeDestination = nil }.buttonStyle(.corptieInline) } }
            }
        }
        .onChange(of: inspector.connected) { _, connected in if !connected { detailDocument = nil; detailTaskEditor = nil } }
        .onChange(of: inspector.snapshot?.workerSessionId) { _, _ in detailDocument = nil; detailTaskEditor = nil }
        .onChange(of: inspector.snapshot?.projectId) { _, _ in detailDocument = nil; detailTaskEditor = nil }
        .onChange(of: activeDetailDocumentIsCurrent) { _, current in if !current { detailDocument = nil } }
        .task(id: resourceScope) {
            richDetailReady = nil
            detailOpeningGeneration = UUID(); worktreeDestination = nil
            detailDocument = nil
            detailTaskEditor = nil
            await inspector.observe(sessionID: sessionID, connection: connection)
        }
        .onChange(of: inspector.connected) { _, value in if !value { retireNativeManagement() } }
        .onChange(of: inspector.snapshot?.environment["provider"].text) { _, _ in retireNativeManagement() }
        .onChange(of: inspector.snapshot?.workerSessionId) { _, _ in retireNativeManagement() }
        .onChange(of: inspector.snapshot?.projectId) { _, _ in retireNativeManagement() }
        .onDisappear { retireNativeManagement() }
    }
    private func detailAdapters(_ session: ClientSession, references: ConversationReferenceManagement) -> ConversationDetailAdapters {
        let authority = try? connection.detailActionScope(sessionID: sessionID, negotiation: .legacy)
        let task = workspace.tasks.first { $0.id == session.workerSessionId }
        let project = workspace.projects.first { $0.id == session.projectId }
        let turn = PadDetailTurnAdapter(store: inspector, workspace: workspace, connection: connection, sessionID: sessionID)
        return ConversationDetailAdapters(
            readTurnSummary: turn.summary, readTurnTrace: turn.trace,
            worktreeAPI: { try await pinnedWorktreeAPI(expectedWorktreeID: $0, authority: authority) }, onWorktreeJob: { job in
                if job.status != "awaiting_confirmation" {
                    connection.operationNotifications.track(job.id, resourceName: "Worktree")
                    if let notification = job.notification { connection.operationNotifications.observe(notification) }
                }
            }, resident: .init(taskTitle: task?.title ?? "", projectTitle: project?.projectTitle, projectDescription: project?.description ?? "", maintenanceBranch: project?.maintenanceBranch), turnSnapshot: turn.snapshot,
            referenceManagement: references,
            openArtifact: { connection.openResource($0) },
            openSession: { id in if let target=permittedDetailSession(id) { workspace.selection=target } })
    }
    private var nativeDetailNavigation: ConversationDetailActions {
        ConversationDetailActions(canPerform: { action in
            guard inspector.connected, inspector.snapshot?.sessionId == sessionID,
                  action.available, action.kind == "navigation",
                  let target = action.target else { return false }
            if action.operation == "editor.open" {
                if target.resourceType == "worktree" { return !target.id.isEmpty && !inspector.busy }
                return canOpenTaskEditor(action)
            }
            guard action.operation == "resource.open" else { return false }
            if target.resourceType == "schedule" { return true }
            if target.resourceType == "session" { return permittedDetailSession(target.id) != nil }
            if target.resourceType == "artifact" { return detailArtifact(target.id) != nil }
            if target.resourceType == "memory" { return detailMemory(target.id) != nil }
            if target.resourceType == "reference" { return detailReferenceURL(target.id) != nil }
            if target.resourceType == "workerSession" {
                return !target.id.isEmpty
            }
            return false
        }, perform: { action, fields in
            guard inspector.connected, inspector.snapshot?.sessionId == sessionID,
                  action.available, action.kind == "navigation",
                  let target = action.target else { return }
            if action.operation == "editor.open" {
                if target.resourceType == "worktree" {
                    let token = detailOpeningGeneration, expected = target.id
                    Task {
                        do {
                            let scope = try connection.detailActionScope(sessionID: sessionID, negotiation: .legacy)
                            _ = try await ClientSessionWorktreeAPI(transport: connection.transport(), route: .pairedDevice, expectedWorktreeID: expected).detail(sessionID: sessionID)
                            guard token == detailOpeningGeneration, inspector.connected, inspector.snapshot?.sessionId == sessionID,
                                  try connection.detailActionScope(sessionID: sessionID, negotiation: .legacy) == scope else { return }
                            worktreeDestination = .init(id: expected, authority: scope)
                        } catch { if token == detailOpeningGeneration { inspector.error = "Worktree 绑定已变化或无权读取" } }
                    }
                } else { openTaskEditor(action) }
                return
            }
            guard action.operation == "resource.open" else { return }
            switch target.resourceType {
            case "schedule": onOpenAutomation(target.id)
            case "session":
                if let id = permittedDetailSession(target.id, expectedWorkerSessionID: fields["sourceResourceType"]?.text == "workerSession" ? fields["sourceResourceId"]?.text : nil) { workspace.selection = id }
            case "artifact":
                if let artifact = detailArtifact(target.id),
                   let focus = ConversationInspectorPolicy.artifactFocus(artifact,
                       logicalID: workspace.detailSession(sessionID)?.logicalSessionId, sessionID: sessionID),
                   focus.id == target.id {
                    connection.openResource(focus)
                }
            case "reference": if let url = detailReferenceURL(target.id) { openURL(url) }
            case "memory":
                if let memory = detailMemory(target.id) {
                    detailDocument = .init(title: PadL10n("记忆审计"), resource: "memory-audit", value: memory, parameters: ["id": memory["id"]])
                }
            case "workerSession":
                detailOpeningGeneration = UUID()
                let generation = detailOpeningGeneration
                Task {
                    do {
                        let result = try await ClientSessionAPI(transport: connection.transport()).historicalWorkerSession(workerSessionID: target.id)
                        guard generation == detailOpeningGeneration, inspector.connected else { return }
                        if let id = result.historicalSessionId, let current = workspace.detailSession(id)?.logicalSessionId,
                           current != result.logicalSessionId { throw ClientConnectionError.invalidResponse }
                        workspace.selection = result.historicalSessionId ?? workspace.detailSession(result.logicalSessionId)?.id ?? result.logicalSessionId
                    } catch { if generation == detailOpeningGeneration { inspector.error = "历史会话不可用或无权读取" } }
                }
            default: break
            }
        })
    }
    private func detailArtifact(_ id: String) -> ClientInspectorValue? {
        inspector.snapshot?.residentDetailResource(kind: "artifact", id: id)
    }
    private func retireNativeManagement() { detailOpeningGeneration = UUID(); worktreeDestination = nil }
    private func pinnedWorktreeAPI(expectedWorktreeID: String? = nil, authority: ClientDetailActionScope?) async throws -> ClientSessionWorktreeAPI {
        guard let authority, try connection.detailActionScope(sessionID: sessionID, negotiation: .legacy) == authority else {
            throw ClientServiceFailure(statusCode: 401, code: "DETAIL_SCOPE_REVOKED")
        }
        let transport = try await connection.transport()
        guard try connection.detailActionScope(sessionID: sessionID, negotiation: .legacy) == authority else {
            throw ClientServiceFailure(statusCode: 401, code: "DETAIL_SCOPE_REVOKED")
        }
        return ClientSessionWorktreeAPI(transport: transport, route: .pairedDevice, expectedWorktreeID: expectedWorktreeID)
    }
    private func permittedDetailSession(_ id: String, expectedWorkerSessionID: String? = nil) -> String? {
        guard inspector.connected, inspector.snapshot?.sessionId == sessionID,
              let destination = workspace.detailSession(id) else { return nil }
        let task = destination.workerSessionId.flatMap { workerSessionID in workspace.tasks.first { $0.id == workerSessionID } }
        let bound = task?.logicalSessionId.flatMap { workspace.detailSession($0)?.id }
        guard ClientDetailNavigationPolicy.permitsSession(targetID: destination.id, sourceProjectID: session?.projectId,
            destinationProjectID: destination.projectId ?? task?.projectId, destinationWorkerSessionID: destination.workerSessionId,
            workerSessionID: task?.id, taskProjectID: task?.projectId, taskCurrentSessionID: bound,
            retired: task?.archived == true || task?.deletionStatus != nil, expectedWorkerSessionID: expectedWorkerSessionID) else { return nil }
        return destination.id
    }
    private func canOpenTaskEditor(_ action: ClientDetailAction) -> Bool {
        guard let target = action.target, target.resourceType == "workerSession", target.id == session?.workerSessionId,
              target.id == inspector.snapshot?.workerSessionId, !inspector.busy, inspector.pending == nil, !entityCommands.isBusy,
              workspace.tasks.contains(where: { $0.id == target.id }),
              let revision = inspector.snapshot?.taskDefinition?["revision"].number,
              revision.isFinite, revision > 0, revision <= 9_007_199_254_740_991, revision.rounded(.down) == revision else { return false }
        return action.expectedResourceRevision == String(Int(revision))
    }
    private func openTaskEditor(_ action: ClientDetailAction) {
        guard canOpenTaskEditor(action), let target = action.target, let definition = inspector.snapshot?.taskDefinition,
              let task = workspace.tasks.first(where: { $0.id == target.id }),
              let scope = try? connection.detailActionScope(sessionID: sessionID, negotiation: .legacy) else { return }
        detailDocument = nil
        detailTaskEditor = .init(id: target.id, task: task, definition: definition, scope: scope)
    }
    private func detailMemory(_ id: String) -> ClientInspectorValue? {
        inspector.snapshot?.residentDetailResource(kind: "memory", id: id)
    }
    private func detailReferenceURL(_ id: String) -> URL? {
        guard let reference = inspector.snapshot?.residentDetailResource(kind: "reference", id: id),
              reference["enabled"] == .bool(true), reference["status"].text == "available", reference["targetType"].text == "webURL",
              let locator = reference["locator"].text, let url = URL(string: locator),
              ["http", "https"].contains(url.scheme?.lowercased() ?? ""), url.host != nil, url.user == nil, url.password == nil else { return nil }
        return url
    }
    private func detailCoordinator(selected: ClientDetailAPI, canonicalSessionID: String) async throws -> ClientDetailActionCoordinator {
        let scope = try connection.detailActionScope(sessionID: canonicalSessionID, negotiation: selected.negotiation)
        let directory = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
            appropriateFor: nil, create: false).appendingPathComponent("Corptie/DetailActionRecovery", isDirectory: true)
        let journal = ClientDetailActionFileJournal(directory: directory, key: try await workspace.messageOutbox.timelinePersistenceKey())
        let transport = ClientDetailDynamicActionTransport(api: {
            let current = try await connection.detailActionScope(sessionID: canonicalSessionID, negotiation: selected.negotiation)
            guard current == scope else { throw ClientServiceFailure(statusCode: 401, code: "DETAIL_SCOPE_REVOKED") }
            return ClientDetailActionAPI(transport: try await connection.transport(), route: .pairedDevice, negotiation: selected.negotiation)
        })
        return ClientDetailActionCoordinator(scope: scope, transport: transport, journal: journal,
            navigation: .init(registrations: ["resource.open": ["session", "workerSession", "schedule"]]))
    }
    @ViewBuilder private func primaryDetail(for session: ClientSession) -> some View {
        if kind == .project, let project = workspace.projects.first(where: { $0.id == session.projectId }) {
            ConversationProjectOverviewCard(description: inspector.snapshot?.projectDescription ?? project.description)
            let tasks = (inspector.sections["focusTasks"]?.items ?? []).compactMap { value -> ConversationFocusTask? in
                let resident = workspace.tasks.first { $0.id == value["id"].text }
                return ConversationFocusTask(inspectorValue: value, sessionID: resident?.logicalSessionId)
            }
            ConversationFocusTasksCard(tasks: tasks) { _, sessionID in
                workspace.selection = sessionID
            }
        }
    }
}
#endif
