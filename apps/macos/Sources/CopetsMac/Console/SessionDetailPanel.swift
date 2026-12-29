import Combine
import CorptieClientCore
import CorptieConversation
import CorptieClientSecurity
import AppKit
import SwiftUI

struct SessionDetailPanel: View {
    private let entityClient = EntityAPIClient.shared
    private let backendClient = BackendClient.shared
    let session: TaskSession
    var railWidth: CGFloat = 280
    var activity: ConversationDetailPresentationActivity? = nil
    @State private var schedulePanelID = UUID()
    private var isPresentationActive: Bool {
        guard let activity else { return true }
        return activity.allows(generation: activity.generation)
    }
    private func allows(_ generation: UInt64) -> Bool { activity?.allows(generation: generation) ?? true }
    @State private var contextReferenceAddMode: ContextReferenceAddMode?
    @State private var contextReferences: [SessionContextReference] = []
    @State private var isLoadingContextReferences = false
    @State private var displayValues = SessionDetailPanelValues()
    @State private var focusRevision: UInt64 = 0
    @State private var focusTasks: [ConversationFocusTask] = []
    @State private var focusProjectID: String?
    @State private var navigationError: String?
    @State private var showsAllContextReferences = false
    private enum DetailNativeSheet: Identifiable {
        case artifact(ProjectArtifact), task(CorptieWorkerSession), worktree(String), project(Project), agent(Role)
        var id: String {
            switch self {
            case .artifact(let value): "artifact:\(value.artifactId)"
            case .task(let value): "task:\(value.id)"
            case .worktree(let id): "worktree:\(id)"
            case .project(let value): "project:\(value.id)"
            case .agent(let value): "agent:\(value.roleId)"
            }
        }
    }
    @State private var detailNativeSheet: DetailNativeSheet?
    @State private var detailOpeningGeneration = UUID()
    @State private var richDetailReady: Bool?
    let detailPresentation: ConversationDetailPresentationRepository
    @State private var nativeManagementExpanded = false

    private func updateDisplayValues() {
        updateEntityDisplayValues()
    }
    private func updateEntityDisplayValues() {
        let state = backendClient.appState
        let value = SessionDetailPanelValues(task: session.workerSessionId.flatMap { state.task($0) },
            project: session.projectId.flatMap { state.project($0) },
            role: roleID.flatMap { state.agent($0) })
        if displayValues != value { displayValues = value }
        if detailKind == .projectDetail { focusRevision &+= 1 }
    }

    // Only a mounted project card requests this projection. Task and chat
    // sessions never sort the project's inventory on an entity update.
    nonisolated static func projectFocus(_ tasks: [CorptieWorkerSession], projectID: String) async -> [ConversationFocusTask] {
        // Keep the first three in stable order, even for tied timestamps.
        var top: [CorptieWorkerSession] = []
        for task in tasks {
            guard !Task.isCancelled else { return [] }
            guard task.projectId == projectID, task.archived != true, task.deletionStatus == nil,
                  task.lifecycleState != "done" else { continue }
            let position = top.firstIndex { current in
                if task.summaryNeedsIntervention != current.summaryNeedsIntervention { return task.summaryNeedsIntervention }
                return task.updatedAt > current.updatedAt
            } ?? top.count
            if position < 3 {
                top.insert(task, at: position)
                if top.count > 3 { top.removeLast() }
            }
        }
        return top.map {
            ConversationFocusTask(id: $0.id, title: $0.title, sessionID: $0.logicalSessionId, summary: $0.conversationDetailSummary)
        }
    }
    private func restoreOwnedReferences() {
        let source = backendClient.supplementaryDataController
        guard source.contextReferencesSessionID == session.id else { return }
        let owned = source.selectedContextReferences.filter {
            $0.ownerSessionId == session.id || $0.ownerSessionId == session.external?.logicalSessionId
        }
        if contextReferences != owned { contextReferences = owned }
        if isLoadingContextReferences != source.isLoadingContextReferences {
            isLoadingContextReferences = source.isLoadingContextReferences
        }
    }

    private var detailKind: ConversationDetailKind? {
        ConversationDetailKind.resolve(session.resolvedSessionKind)
    }

    private static let iso8601Formatter: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter
    }()

    private static let iso8601NoFractionFormatter: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime]
        return formatter
    }()

    private static let relativeFormatter: RelativeDateTimeFormatter = {
        let formatter = RelativeDateTimeFormatter()
        formatter.locale = Locale(identifier: "zh_CN")
        formatter.unitsStyle = .short
        return formatter
    }()

    /// Controlled Development experiment; normal launches always retain the
    /// complete Detail surface. The placeholder preserves the message width.
    private static let hidesContentForSwitchDiagnostics = CorptieAppEnvironment.isDevelopment
        && ProcessInfo.processInfo.environment["CORPTIE_SWITCH_HIDE_DETAIL_FOR_DIAGNOSTICS"] == "1"

    var body: some View {
        let _ = SessionSwitchTrace.shared.recordDetailPanel(sessionID: session.id)
        if Self.hidesContentForSwitchDiagnostics {
            Color.clear.frame(width: railWidth).frame(maxHeight: .infinity)
                .accessibilityHidden(true)
        } else {
            liveDetailBody
                // Detail cards, including nested surfaces, retain their existing appearance.
                .environment(\.conversationSkin, .codexFlat)
                .modifier(ConversationSkinHost())
        }
    }

    private var liveDetailBody: some View {
        sessionCard
        .frame(width: railWidth)
        .task(id: isPresentationActive ? session.id : nil) {
            guard isPresentationActive else { return }
            updateDisplayValues()
            restoreOwnedReferences()
        }
        .onReceive(backendClient.supplementaryDataController.$selectedContextReferences.whilePresented(isPresentationActive)) { references in
            guard isPresentationActive, backendClient.supplementaryDataController.contextReferencesSessionID == session.id else { return }
            let owned = references.filter { $0.ownerSessionId == session.id || $0.ownerSessionId == session.external?.logicalSessionId }
            if contextReferences != owned { contextReferences = owned }
        }
        .onReceive(backendClient.supplementaryDataController.$isLoadingContextReferences.whilePresented(isPresentationActive)) { isLoading in
            if isPresentationActive && backendClient.selectedSession?.id == session.id { isLoadingContextReferences = isLoading }
        }
        .onReceive(entityClient.sessionGroupingDidChange.whilePresented(isPresentationActive)) { _ in
            guard isPresentationActive else { return }
            updateEntityDisplayValues()
        }
        .sheet(item: $contextReferenceAddMode) { mode in
            let generation = detailOpeningGeneration
            ContextReferenceAddSheet(session: session, mode: mode, canSubmit: {
                generation == detailOpeningGeneration && canManageReferences
            })
        }
        .sheet(item: $detailNativeSheet) { destination in
            switch destination {
            case .artifact(let artifact):
                ArtifactDetailContainer(artifactId: artifact.artifactId, projectId: artifact.projectId, workerSessionId: session.workerSessionId) { }
            case .task(let task):
                CorptieTaskEditView(task: task) { }
            case .project(let project): ProjectDetailView(project: project)
            case .agent(let agent): RoleDetailView(agent: agent).environmentObject(AppTabRouter.shared)
            case .worktree(let id):
                VStack(alignment: .leading, spacing: 12) {
                    ConversationWorktreeCard(sessionID: session.id, refreshID: worktreeRefreshID,
                        api: { ClientSessionWorktreeAPI(transport: try BackendTransport(endpoint: BackendEndpoint(CorptieAppEnvironment.backendBaseURL)),
                            route: .desktop, expectedWorktreeID: id) }, onJob: { job in
                            if job.status != "awaiting_confirmation" {
                                OperationNotificationManager.shared.track(jobID: job.id, resourceName: "Worktree")
                                if let notification = job.notification { OperationNotificationManager.shared.observe(notification) }
                            }
                        }, localize: { L10n($0) },openParent:{ id in
                            guard isPresentationActive,let target=residentDetailSessionID(id) else { return }
                            AppTabRouter.shared.openSession(target,source:.userSelection)
                        })
                    Button(L10n("关闭")) { detailNativeSheet = nil }.buttonStyle(.corptieInline)
                }.padding(20).frame(minWidth: 360)
            }
        }
        .onChange(of: session.id) { _, _ in richDetailReady = nil; nativeManagementExpanded = false; retireDetailDestination() }
        .onChange(of: session.workerSessionId) { _, _ in updateDisplayValues(); retireDetailDestination() }
        .onChange(of: session.projectId) { _, _ in updateDisplayValues(); retireDetailDestination() }
        .onChange(of: session.roleId) { _, _ in updateDisplayValues() }
        .onChange(of: session.external?.provider) { _, _ in retireDetailDestination() }
        .onChange(of: isPresentationActive) { _, active in if !active { retireDetailDestination() } }
        .onDisappear { retireDetailDestination() }
        .alert(L10n("Worktree"), isPresented: Binding(get: { navigationError != nil }, set: { if !$0 { navigationError = nil } })) {
            Button(L10n("OK")) { navigationError = nil }
        } message: { Text(navigationError ?? "") }
    }

    private var sessionCard: some View {
        ConversationDetailDashboard {
            SessionDetailSections {
                sessionDetailContent
            } abilities: {
                if isPresentationActive {
                    SessionAbilityPanel(sessionID: session.id, logicalSessionID: session.external?.logicalSessionId)
                }
            } management: {
                if richDetailReady == false && !ClientWorkspaceScope.isScoped(session.id) { nativeDetailContent }
            } checklist: {
                if session.resolvedSessionKind == .worker, let owner = session.logicalSessionId ?? session.external?.logicalSessionId {
                    TaskExecutionChecklistDetailCard(logicalSessionID: owner, workerSessionID: session.workerSessionId, width: railWidth - 28,
                        active: isPresentationActive, readOnly: session.isCoordinationShadow || session.archived == true)
                }
            }
        }
    }

    @ViewBuilder private var sessionDetailContent: some View {
        if ClientWorkspaceScope.isScoped(session.id) {
            if let route = try? DesktopSessionSync.workspace(session.id), let scope = route.transport.workspaceScope {
                let project = session.projectId.flatMap { try? scope.resourceID($0) }
                let task = session.workerSessionId.flatMap { try? scope.resourceID($0) }
                ConversationServerDetail(scope: scope.key, sessionID: route.owner,
                    context: ClientDetailContext(sessionKind: session.resolvedSessionKind.rawValue, workerSessionID: task, projectID: project),
                    coordinator: { selected, canonical in try await detailCoordinator(selected: selected, canonicalSessionID: canonical) },
                    repository: backendClient.detailBusinessRepository,
                    displayScope: ClientDetailBusinessScope(serverID: scope.key, ownerID: backendClient.detailBusinessOwnerID,
                        principalID: scope.principalID.uuidString, sessionID: route.owner, workerSessionID: task, projectID: project),
                    presentationRepository: detailPresentation,
                    adapters: ConversationDetailAdapters(
                        readTurnSummary: { execution in
                            let generation = activity?.generation ?? 0
                            guard isPresentationActive else { throw CancellationError() }
                            let result = try await ClientInspectorAPI(transport: route.transport)
                                .turnSummary(owner: route.owner, execution: execution)
                            guard allows(generation), try DesktopSessionSync.workspace(session.id).transport === route.transport
                            else { throw CancellationError() }
                            return result
                        },
                        readTurnTrace: { execution, cursor in
                            let generation = activity?.generation ?? 0
                            guard isPresentationActive else { throw CancellationError() }
                            let result = try await ClientInspectorAPI(transport: route.transport)
                                .turnTrace(owner: route.owner, execution: execution, cursor: cursor)
                            guard allows(generation), try DesktopSessionSync.workspace(session.id).transport === route.transport
                            else { throw CancellationError() }
                            return result
                        },
                        worktreeAPI: { ClientSessionWorktreeAPI(transport: route.transport, route: .pairedDevice, expectedWorktreeID: $0) },
                        onWorktreeJob: { _ in }, resident: .init(taskTitle: session.title,
                            projectTitle: backendClient.appState.deviceProjects.target(session.projectId)?.projectTitle,
                            maintenanceBranch: backendClient.appState.deviceProjects.target(session.projectId)?.maintenanceBranch),
                        openArtifact: { AppTabRouter.shared.openResource($0, from: session.id) },
                        openSession: { AppTabRouter.shared.openRelatedSession($0, from: session.id) }),
                    activity: activity, api: { ClientDetailAPI(transport: route.transport, route: .pairedDevice) })
                    .id(session.id)
            }
        } else {
        ConversationServerDetail(scope: "\(CorptieAppEnvironment.backendBaseURL):\(session.id)", sessionID: session.id,
            context: ClientDetailContext(sessionKind: session.resolvedSessionKind.rawValue, workerSessionID: session.workerSessionId, projectID: session.projectId),
            actions: nativeDetailNavigation,
            coordinator: { selected, canonical in try await detailCoordinator(selected: selected, canonicalSessionID: canonical) },
            onPresentationChanged: { richDetailReady = $0 },
            repository: backendClient.detailBusinessRepository,
            displayScope: ClientDetailBusinessScope(serverID: CorptieAppEnvironment.backendBaseURL.absoluteString,
                ownerID: backendClient.detailBusinessOwnerID, principalID: "local-user", sessionID: session.id,
                workerSessionID: session.workerSessionId, projectID: session.projectId),
            presentationRepository: detailPresentation,
            adapters: detailAdapters, activity: activity,
            api: { [baseURL = CorptieAppEnvironment.backendBaseURL] in
                ClientDetailAPI(transport: try BackendTransport(endpoint: BackendEndpoint(baseURL)), route: .desktop)
            })
            .id(session.id)
        }
    }
    private var worktreeRefreshID: String {
        let branch = displayedProject?.maintenanceBranch
        return session.updatedAt + ":" + (branch ?? "")
    }

    private var detailAdapters: ConversationDetailAdapters {
        let task = displayValues.task?.id == session.workerSessionId ? displayValues.task : nil
        let project = displayedProject
        return ConversationDetailAdapters(readTurnSummary: { execution in
                let generation = activity?.generation ?? 0
                guard isPresentationActive else { throw CancellationError() }
                let value = try await TurnObservabilityClient.shared.latestSummary(sessionId: session.id)
                guard allows(generation), value.turnExecutionId == execution else { throw ClientDetailFailure.invalidGraph }
                return value
            }, readTurnTrace: { execution, cursor in
                let generation = activity?.generation ?? 0
                guard isPresentationActive else { throw CancellationError() }
                let value = try await TurnObservabilityClient.shared.rawTrace(turnExecutionId: execution, cursor: cursor)
                guard allows(generation) else { throw CancellationError() }
                return value
            },
            worktreeAPI: { expected in
                guard isPresentationActive else { throw CancellationError() }
                return ClientSessionWorktreeAPI(transport: try BackendTransport(endpoint: BackendEndpoint(CorptieAppEnvironment.backendBaseURL)),
                    route: .desktop, expectedWorktreeID: expected)
            }, onWorktreeJob: { job in
                guard isPresentationActive else { return }
                if job.status != "awaiting_confirmation" {
                    OperationNotificationManager.shared.track(jobID: job.id, resourceName: "Worktree")
                    if let notification = job.notification { OperationNotificationManager.shared.observe(notification) }
                }
            }, resident: .init(taskTitle: task?.title ?? "", projectTitle: project?.projectTitle, projectDescription: project?.description ?? "", maintenanceBranch: project?.maintenanceBranch),
            referenceManagement: .init(addKinds: ConversationReferenceAddKind.allCases, canAdd: canManageReferences,
                add: beginAddingReference, operations: referenceOperations, perform: performReferenceOperation),
            manageMemory: isPresentationActive ? memoryManagementAction : nil,
            openArtifact: { guard isPresentationActive else { return }; AppTabRouter.shared.openResource($0) },
            openSession: { id in
                guard isPresentationActive,let target=residentDetailSessionID(id) else { return }
                AppTabRouter.shared.openSession(target,source:.userSelection)
            })
    }
    private var memoryManagementAction: (@MainActor () -> Void)? {
        if let id = session.workerSessionId { return { AppTabRouter.shared.openMemory(ownerType: "workerSession", ownerId: id) } }
        if let id = session.projectId { return { AppTabRouter.shared.openMemory(ownerType: "project", ownerId: id) } }
        return nil
    }
    private var canManageReferences: Bool {
        guard isPresentationActive, activity?.allows(generation: activity?.generation ?? 0) ?? true,
              let id = backendClient.sessionSelectionController.selectedSessionID,
              let current = backendClient.appState.session(id) else { return false }
        return current.id == session.id && current.workerSessionId == session.workerSessionId && current.projectId == session.projectId && current.archived != true
    }
    private func beginAddingReference(_ kind: ConversationReferenceAddKind) {
        guard canManageReferences else { return }
        if kind == .localFile { chooseLocalFile(); return }
        contextReferenceAddMode = ContextReferenceAddMode(rawValue: kind.rawValue)
    }
    private func ownedReference(_ id: String) -> SessionContextReference? {
        guard canManageReferences else { return nil }
        return contextReferences.first { $0.id == id && ($0.ownerSessionId == session.id || $0.ownerSessionId == session.external?.logicalSessionId) }
    }
    private func referenceOperations(_ id: String) -> [ConversationReferenceOperation] {
        guard let reference = ownedReference(id) else { return [] }
        var result: [ConversationReferenceOperation] = []
        if reference.enabled && reference.status == "available" { result.append(.open) }
        if reference.targetType == .localFile { result += [.reveal, .copyPath, .refresh, .replace] }
        if reference.targetType == .webURL { result.append(.refresh) }
        result += [reference.enabled ? .disable : .enable, .remove]
        return result
    }
    private func performReferenceOperation(_ id: String, _ operation: ConversationReferenceOperation) {
        guard let reference = ownedReference(id), referenceOperations(id).contains(operation) else { return }
        switch operation {
        case .enable, .disable:
            Task { await backendClient.setContextReferenceEnabled(reference, enabled: operation == .enable) }
        case .remove: Task { await backendClient.deleteContextReference(reference) }
        case .refresh: Task { await backendClient.refreshContextReference(reference) }
        case .replace: chooseLocalFile(replacing: reference)
        case .copyPath:
            if let path = reference.locator { NSPasteboard.general.clearContents(); NSPasteboard.general.setString(path, forType: .string) }
        case .reveal:
            if let path = reference.locator { NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: path)]) }
        case .open:
            switch reference.targetType {
            case .webURL: if let url = detailReferenceURL(id) { NSWorkspace.shared.open(url) }
            case .localFile:
                if let path = reference.locator { NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: path)]) }
            case .project:
                if let id = reference.targetId, let value = backendClient.appState.project(id) { detailNativeSheet = .project(value) }
                else { AppTabRouter.shared.navigationError = "项目暂不可用，请先刷新资源列表" }
            case .task:
                if let value = backendClient.appState.task(reference.targetId ?? "") { detailNativeSheet = .task(value) }
                else { AppTabRouter.shared.navigationError = "Task 暂不可用，请先刷新资源列表" }
            case .agent:
                if let id = reference.targetId, let value = backendClient.appState.agent(id) { detailNativeSheet = .agent(value) }
                else { AppTabRouter.shared.navigationError = "BOT 暂不可用，请先刷新资源列表" }
            case .session:
                if let target = reference.targetId, let resolved = residentDetailSessionID(target) {
                    AppTabRouter.shared.openSession(resolved, source: .userSelection)
                }
            }
        }
    }
    private var nativeDetailContent: some View {
        VStack(alignment: .leading, spacing: 12) {
            if detailKind == .taskDetail, let workerSessionId = session.workerSessionId, !workerSessionId.isEmpty {
                SessionCorptieTaskDetailCard(
                    workerSessionId: workerSessionId,
                    decoratesSurface: false,
                    showsHeader: false,
                    embedsInParentScroll: true
                )
            }


            if detailKind == .projectDetail { projectDetailContent }

            contextReferencesSection

            ScheduledSessionStrip(session: session)
                .task(id: isPresentationActive ? session.id : nil) {
                    guard !Task.isCancelled else { return }
                    let controller = backendClient.scheduledTaskController
                    controller.presentDetail(schedulePanelID, sessionID: isPresentationActive ? session.id : nil)
                    if isPresentationActive { await controller.refreshVisibleDetail(for: session) }
                }
                .onDisappear { backendClient.scheduledTaskController.presentDetail(schedulePanelID, sessionID: nil) }

            ConversationWorktreeCard(sessionID: session.id, refreshID: worktreeRefreshID,
                api: {
                    ClientSessionWorktreeAPI(transport: try BackendTransport(
                        endpoint: BackendEndpoint(CorptieAppEnvironment.backendBaseURL)), route: .desktop)
                }, onJob: { job in
                    if job.status != "awaiting_confirmation" {
                        OperationNotificationManager.shared.track(jobID: job.id, resourceName: "Worktree")
                        if let notification = job.notification { OperationNotificationManager.shared.observe(notification) }
                    }
                }, localize: { L10n($0) },openParent:{ id in
                    guard isPresentationActive,let target=residentDetailSessionID(id) else { return }
                    AppTabRouter.shared.openSession(target,source:.userSelection)
                })
                .id(session.id)

            if detailKind == .projectDetail,
               let project = displayedProject {
                Button {
                    AppTabRouter.shared.openMemory(ownerType: "project", ownerId: project.id)
                } label: {
                    Label(L10n("项目记忆"), systemImage: "brain")
                        .font(.system(size: 11))
                }
                .buttonStyle(.corptieInline)
            }

            SessionMemoryDiagnosticsView(session: session)
                .modifier(ConversationDetailModuleSurface())
            SessionTurnObservabilityView(sessionId: session.id, canonicalID: session.external?.logicalSessionId)

        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var nativeDetailNavigation: ConversationDetailActions {
        ConversationDetailActions(canPerform: { action in
            guard isPresentationActive, canManageReferences, action.available, action.kind == "navigation",
                  let target = action.target else { return false }
            if action.operation == "editor.open" {
                if target.resourceType == "worktree" { return !target.id.isEmpty && session.archived != true }
                return target.resourceType == "workerSession" && target.id == session.workerSessionId
                    && backendClient.appState.task(target.id).map { action.expectedResourceRevision == String($0.revision) } == true
            }
            guard action.operation == "resource.open" else { return false }
            if target.resourceType == "workerSession" {
                return !target.id.isEmpty
            }
            if target.resourceType == "session" { return residentDetailSessionID(target.id) != nil }
            if target.resourceType == "artifact" { return true } // Host registers the exact destination; catalog reads reauthorize it.
            if target.resourceType == "reference" { return detailReferenceURL(target.id) != nil }
            return target.resourceType == "schedule"
        }, perform: { action, fields in
            guard isPresentationActive, canManageReferences, action.available, action.kind == "navigation",
                  let target = action.target else { return }
            if action.operation == "editor.open" {
                if target.resourceType == "worktree" {
                    let token = detailOpeningGeneration, sessionID = session.id, expected = target.id
                    Task {
                        do {
                            _ = try await ClientSessionWorktreeAPI(transport: BackendTransport(endpoint: BackendEndpoint(CorptieAppEnvironment.backendBaseURL)),
                                route: .desktop, expectedWorktreeID: expected).detail(sessionID: sessionID)
                            guard isPresentationActive, token == detailOpeningGeneration, let current = backendClient.appState.session(sessionID),
                                  current.archived != true, current.projectId == session.projectId, current.workerSessionId == session.workerSessionId else { return }
                            detailNativeSheet = .worktree(expected)
                        } catch { if isPresentationActive && token == detailOpeningGeneration { navigationError = L10n("Worktree 绑定已变化或无权读取") } }
                    }
                }
                if target.resourceType == "workerSession", target.id == session.workerSessionId,
                   let task = backendClient.appState.task(target.id), action.expectedResourceRevision == String(task.revision) {
                    detailNativeSheet = .task(task)
                }
                return
            }
            guard action.operation == "resource.open" else { return }
            switch target.resourceType {
            case "session":
                if let id = residentDetailSessionID(target.id, expectedWorkerSessionID: fields["sourceResourceType"]?.text == "workerSession" ? fields["sourceResourceId"]?.text : nil) {
                    AppTabRouter.shared.openSession(id, source: .userSelection)
                }
            case "workerSession":
                let token = detailOpeningGeneration
                Task {
                    do {
                        let transport = CorptieAppEnvironment.backendTransport
                        let resolved = try await ClientSessionAPI(transport: transport).historicalWorkerSession(workerSessionID: target.id, paired: false)
                        let owner = resolved.logicalSessionId
                        guard isPresentationActive, token == detailOpeningGeneration else { return }
                        if let id = resolved.historicalSessionId, let known = backendClient.appState.session(id),
                           let current = known.logicalSessionId ?? known.external?.logicalSessionId, current != owner {
                            throw ClientConnectionError.invalidResponse
                        }
                        AppTabRouter.shared.openSession(resolved.historicalSessionId ?? owner, source: .userSelection)
                    } catch { ClientFailureDiagnostics.log(error, operation: "historicalWorkerSession") }
                }
            case "schedule": AppTabRouter.shared.openAutomation(target.id, from: session.id)
            case "artifact":
                let token = detailOpeningGeneration
                Task {
                    do {
                        let scope = ClientWorkspaceScope.parse(session.id)?.scope
                        let transport = scope == nil ? CorptieAppEnvironment.backendTransport : try await DesktopSessionSync.transport(for: session.id)
                        let detail = try await ClientResourceAPI(transport: transport, route: scope == nil ? .desktop : .pairedDevice).detail(target.id)
                        guard isPresentationActive, token == detailOpeningGeneration else { return }
                        let logical = session.logicalSessionId ?? session.external?.logicalSessionId
                        let owner = logical.map { ClientWorkspaceScope.parse($0)?.resource ?? $0 }
                        let sessionID = ClientWorkspaceScope.parse(session.id)?.resource ?? session.id
                        let pin = detail.references.first {
                            ConversationInspectorPolicy.matchesArtifactOwner(logicalID: owner, sessionID: sessionID,
                                referenceLogicalID: $0.logicalSessionId, referenceSessionID: $0.sessionId)
                        }
                        guard detail.resource.id == target.id, detail.resource.status != "revoked",
                              detail.resource.capabilities.contains("read"),
                              pin != nil || detail.resource.owner.type == "project" ||
                              (detail.resource.owner.type == "session" &&
                               ConversationInspectorPolicy.matchesArtifactOwner(logicalID: owner, sessionID: sessionID,
                                   referenceLogicalID: nil, referenceSessionID: detail.resource.owner.id))
                        else { throw ClientConnectionError.invalidResponse }
                        AppTabRouter.shared.openResource(.init(id: target.id, version: pin?.version, hash: pin?.hash,
                            projectId: detail.resource.projectId, referenceId: pin?.id), from: session.id)
                    } catch { if isPresentationActive && token == detailOpeningGeneration { AppTabRouter.shared.navigationError = "资源打开失败，请在资源管理中重试" } }
                }
            case "reference": if let url = detailReferenceURL(target.id) { NSWorkspace.shared.open(url) }
            default: break
            }
        })
    }
    private func detailReferenceURL(_ id: String) -> URL? {
        guard let reference = contextReferences.first(where: { $0.id == id && $0.enabled && $0.status == "available" }),
              reference.targetType == .webURL, let locator = reference.locator, let url = URL(string: locator),
              ["http", "https"].contains(url.scheme?.lowercased() ?? ""), url.host != nil, url.user == nil, url.password == nil else { return nil }
        return url
    }
    private func retireDetailDestination() {
        detailOpeningGeneration = UUID(); detailNativeSheet = nil
        contextReferenceAddMode = nil
        navigationError = nil
    }
    private func residentDetailSessionID(_ id: String, expectedWorkerSessionID: String? = nil) -> String? {
        guard let destination = backendClient.appState.session(id) else { return nil }
        let task = destination.workerSessionId.flatMap { backendClient.appState.task($0) }
        let bound = task?.logicalSessionId.flatMap { backendClient.appState.session($0)?.id }
        guard ClientDetailNavigationPolicy.permitsSession(targetID: destination.id, sourceProjectID: session.projectId,
            destinationProjectID: destination.projectId ?? task?.projectId, destinationWorkerSessionID: destination.workerSessionId,
            workerSessionID: task?.id, taskProjectID: task?.projectId, taskCurrentSessionID: bound,
            retired: destination.archived == true || task?.archived == true || task?.deletionStatus != nil,
            expectedWorkerSessionID: expectedWorkerSessionID) else { return nil }
        return destination.id
    }
    private func detailCoordinator(selected: ClientDetailAPI, canonicalSessionID: String) async throws -> ClientDetailActionCoordinator {
        let generation = activity?.generation ?? 0
        guard isPresentationActive else { throw CancellationError() }
        let origin = CorptieAppEnvironment.backendBaseURL
        let target = session.id
        let workspace = ClientWorkspaceScope.isScoped(target) ? try DesktopSessionSync.workspace(target) : nil
        if let workspace, workspace.owner != canonicalSessionID { throw ClientConnectionError.outsideEndpoint }
        let binding = workspace?.transport.workspaceScope
        let scope = ClientDetailActionScope(serverID: binding?.key ?? origin.absoluteString,
            principalID: binding?.principalID.uuidString ?? "local-user",
            sessionID: canonicalSessionID, accountID: "os-user:\(NSUserName())",
            credentialBindingID: binding?.key ?? "local-loopback:\(NSUserName()):\(Bundle.main.bundleIdentifier ?? "corptie")",
            catalog: selected.negotiation.catalog, capabilityDigest: selected.negotiation.capabilityDigest)
        let directory = CorptieAppEnvironment.detailActionRecoveryDirectory
        let key = try await MacCredentialServices.store.cacheKey(purpose: "detail-action-recovery",
                                                               legacyDirectories: MacCredentialServices.legacyRecoveryDirectories)
        guard !Task.isCancelled, allows(generation) else { throw CancellationError() }
        let journal = ClientDetailActionFileJournal(directory: directory, key: key)
        let transport = ClientDetailDynamicActionTransport(api: {
            if let workspace {
                let current = try await DesktopSessionSync.workspace(target)
                guard current.transport === workspace.transport else { throw ClientConnectionError.invalidCredential }
                return ClientDetailActionAPI(transport: current.transport, route: .pairedDevice, negotiation: selected.negotiation)
            }
            return ClientDetailActionAPI(transport: try BackendTransport(endpoint: BackendEndpoint(origin)), route: .desktop,
                negotiation: selected.negotiation)
        })
        return ClientDetailActionCoordinator(scope: scope, transport: transport, journal: journal,
            navigation: .init(registrations: binding == nil ? ["resource.open": ["workerSession", "schedule"]] : [:]))
    }

    private var statusCard: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline) {
                Label(session.executionTaskStatus.label, systemImage: "circle.fill")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(session.executionTaskStatus.color)
                Spacer()
                Text(friendlyUpdatedAt)
                    .font(.system(size: 10, weight: .medium))
                    .foregroundStyle(.tertiary)
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 9)
        .background(Color.accentColor.opacity(0.055), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    }

    @ViewBuilder
    private var projectDetailContent: some View {
        if let project = displayedProject {
            ConversationProjectOverviewCard(description: project.description)
            ConversationFocusTasksCard(tasks: focusProjectID == project.id ? focusTasks : []) { workerSessionID, sessionID in
                AppTabRouter.shared.openTaskSession(workerSessionId: workerSessionID, sessionId: sessionID, source: .userSelection)
            }
            .id(project.id)
            .task(id: isPresentationActive ? focusRevision : nil) {
                guard isPresentationActive else { return }
                let revision = focusRevision
                let tasks = await Self.projectFocus(entityClient.tasks, projectID: project.id)
                guard !Task.isCancelled, isPresentationActive, revision == focusRevision else { return }
                focusProjectID = project.id
                if focusTasks != tasks { focusTasks = tasks }
            }
            ArtifactSectionView(projectId: project.id, workerSessionId: nil)
                .id(project.id)
                .modifier(ConversationDetailModuleSurface())
        }
    }

    private var assistantSection: some View {
        detailSection(title: "Assistant", systemImage: "person.crop.circle") {
            HStack(alignment: .top, spacing: 9) {
                SessionAvatarView(session: session, avatarSize: 32)
                VStack(alignment: .leading, spacing: 3) {
                    Text(agentDisplayName)
                        .font(.system(size: 12, weight: .semibold))
                    if let description = assistantAgent?.description, !description.isEmpty {
                        CollapsibleDetailText(
                            text: description,
                            font: .system(size: 11),
                            lineSpacing: 1
                        )
                    }
                }
            }
        }
    }

    private var contextReferencesSection: some View {
        ConversationDetailModuleCard(title: L10n("引用内容"), systemImage: "link", headerActions: {
            Menu {
                    Button(L10n("本地文件…"), systemImage: "doc") { chooseLocalFile() }
                    Button(L10n("网页链接…"), systemImage: "globe") { contextReferenceAddMode = .webURL }
                    Divider()
                    Button(L10n("Project…"), systemImage: "scope") { contextReferenceAddMode = .project }
                    Button(L10n("CorptieTask…"), systemImage: "checklist") { contextReferenceAddMode = .task }
                    Button(L10n("BOT…"), systemImage: "person.2") { contextReferenceAddMode = .agent }
                    Button(L10n("其他会话…"), systemImage: "bubble.left.and.bubble.right") { contextReferenceAddMode = .session }
            } label: { ConversationDetailHeaderIcon(systemName: "plus") }
            .corptieIconMenuStyle()
            .menuIndicator(.hidden)
            .help(L10n("添加上下文引用"))
            .accessibilityLabel(L10n("添加上下文引用"))
            if contextReferences.count > 2 {
                Button { showsAllContextReferences.toggle() } label: {
                    ConversationDetailHeaderIcon(systemName: showsAllContextReferences ? "chevron.up" : "chevron.down")
                }
                .buttonStyle(.corptieInline)
                .help(showsAllContextReferences ? L10n("收起引用") : L10n("展开全部引用"))
                .accessibilityLabel(showsAllContextReferences ? L10n("收起引用") : L10nFormat("展开全部引用（%lld）", contextReferences.count))
            }
        }) {
            if isLoadingContextReferences && contextReferences.isEmpty {
                ProgressView().controlSize(.small)
            } else if !contextReferences.isEmpty {
                LazyVStack(spacing: 6) {
                    ForEach(showsAllContextReferences ? contextReferences : Array(contextReferences.prefix(2))) { reference in
                        contextReferenceRow(reference)
                    }
                }
            }
        }
    }

    private func contextReferenceRow(_ reference: SessionContextReference) -> some View {
        ConversationReferenceRow(title: reference.displayName,
            status: ConversationReferenceStatus.label(for: reference.status,
                targetType: reference.targetType.rawValue, enabled: reference.enabled),
            systemImage: reference.targetType.systemImage,
            enabled: reference.enabled, statusAvailable: reference.status == "available",
            localPath: reference.targetType == .localFile ? reference.locator : nil,
            checkError: reference.targetType == .localFile ? reference.metadata?.lastError : nil) {
            Toggle(L10n("启用引用"), isOn: Binding(
                get: { reference.enabled },
                set: { enabled in Task { await backendClient.setContextReferenceEnabled(reference, enabled: enabled) } }
            ))
            .labelsHidden()
            .toggleStyle(.switch)
            .controlSize(.mini)
            Menu {
                if reference.targetType == .webURL {
                    Button(L10n("刷新快照"), systemImage: "arrow.clockwise") {
                        Task { await backendClient.refreshContextReference(reference) }
                    }
                }
                if reference.targetType == .localFile, let path = reference.locator {
                    Button(L10n("复制文件路径"), systemImage: "doc.on.doc") {
                        NSPasteboard.general.clearContents()
                        NSPasteboard.general.setString(path, forType: .string)
                    }
                    Button(L10n("重新检查文件"), systemImage: "arrow.clockwise") {
                        Task { await backendClient.refreshContextReference(reference) }
                    }
                    Button(L10n("重新选择文件"), systemImage: "doc") { chooseLocalFile(replacing: reference) }
                    Button(L10n("在 Finder 中显示"), systemImage: "folder") {
                        NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: path)])
                    }
                } else if reference.targetType == .webURL, let locator = reference.locator, let url = URL(string: locator) {
                    Button(L10n("打开网页"), systemImage: "safari") { NSWorkspace.shared.open(url) }
                }
                Divider()
                Button(L10n("移除引用"), systemImage: "trash", role: .destructive) {
                    Task { await backendClient.deleteContextReference(reference) }
                }
            } label: {
                Image(systemName: "ellipsis")
                    .font(.system(size: 10, weight: .semibold))
                    .frame(width: 16, height: 18)
            }
            .corptieIconMenuStyle()
            .menuIndicator(.hidden)
            .accessibilityLabel(L10n("引用操作"))
        }
        .detailRailReferenceRowStyle()
    }

    private func chooseLocalFile(replacing reference: SessionContextReference? = nil) {
        guard canManageReferences else { return }
        let generation = detailOpeningGeneration
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = false
        panel.canCreateDirectories = false
        panel.begin { response in
          Task { @MainActor in
            guard response == .OK, let url = panel.url, generation == detailOpeningGeneration, canManageReferences else { return }
            if let reference {
                await backendClient.replaceContextReferenceFile(reference, path: url.path)
            } else {
                _ = await backendClient.addContextReference(to: session, type: .localFile, locator: url.path)
            }
          }
        }
    }

    private func detailSection<Content: View>(
        title: String,
        systemImage: String,
        @ViewBuilder content: () -> Content
    ) -> some View {
        ConversationDetailModuleCard(title: title, systemImage: systemImage, content: content)
    }

    private var runtimeFields: [(String, String)] {
        var fields = [("BOT", agentDisplayName)]
        if let cwd = session.external?.cwd, !cwd.isEmpty {
            fields.append(("工作空间", compactPath(cwd)))
        }
        return fields
    }

    private var agentDisplayName: String {
        sessionAgentDisplayName(session: session, roles: assistantAgent.map { [$0] } ?? [])
    }

    private var displayedProject: Project? {
        displayValues.project?.id == session.projectId ? displayValues.project : nil
    }

    private var roleID: String? {
        session.roleId?.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private var assistantAgent: Role? {
        displayValues.role?.roleId == roleID ? displayValues.role : nil
    }

    private var friendlyUpdatedAt: String {
        let date = Self.iso8601Formatter.date(from: session.updatedAt)
            ?? Self.iso8601NoFractionFormatter.date(from: session.updatedAt)
        guard let date else {
            return session.updatedAt
        }
        return Self.relativeFormatter.localizedString(for: date, relativeTo: Date())
    }

    private func compactPath(_ path: String) -> String {
        let url = URL(fileURLWithPath: path).standardizedFileURL
        let components = url.pathComponents.filter { $0 != "/" }
        guard components.count > 3 else { return url.path }
        return "…/" + components.suffix(3).joined(separator: "/")
    }

}

/// Copy-on-write values scoped to this panel. Global publishers never directly
/// invalidate its body; only an active panel publishes changed display values.
private struct SessionDetailPanelValues: Equatable {
    var task: CorptieWorkerSession?
    var project: Project?
    var role: Role?
}
