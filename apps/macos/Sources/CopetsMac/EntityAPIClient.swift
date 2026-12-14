import Combine
import Foundation
import CorptieClientCore

struct DesktopProjectCreation: Encodable, Equatable, Sendable {
    var requestId = UUID().uuidString
    let id: String
    let name: String
    let description: String?
    let avatarPath: String?
    let profile = "general"
    let tags: [String]?
    let workspaceId: String?
    let contributorAgentIds: [String]
    let maintenance: ClientProjectMaintenance?

    func encode(to encoder: Encoder) throws {
        try ClientProjectCreation(localID: id, name: name, description: description,
            contributorRoleIds: contributorAgentIds, avatarPath: avatarPath, profile: profile,
            tags: tags ?? [], workspaceId: workspaceId, requestId: requestId, maintenance: maintenance)
            .encode(to: encoder)
    }

    func retrying(_ previous: Self?) -> Self {
        guard let previous else { return self }
        var candidate = self
        candidate.requestId = previous.requestId
        return candidate == previous ? previous : self
    }
}

private struct CorptieSessionHierarchyPage: Decodable {
    let schemaVersion: Int
    let scope: ClientTaskHierarchyPage.Scope
    let tasks: [CorptieTask]
    let ancestors: [CorptieTask]
    let hasMore: Bool
    let nextCursor: String?

    func validate(projectID: String, parentID: String?, cursor: String?) throws {
        let node: (CorptieTask) -> TaskHierarchyIndex.Node = {
            .init(id: $0.logicalSessionId ?? "", projectId: $0.projectId, parentTaskId: $0.parentLogicalSessionId)
        }
        try scope.validate(schemaVersion: schemaVersion, projectID: projectID, parentID: parentID,
            tasks: tasks.map(node), ancestors: ancestors.map(node), hasMore: hasMore, cursor: cursor, nextCursor: nextCursor)
    }
}

private struct CorptieTaskCreateResponse: Decodable {
    let task: CorptieTask
    let session: TaskSession

    private enum CodingKeys: String, CodingKey { case session }

    init(from decoder: Decoder) throws {
        task = try CorptieTask(from: decoder)
        session = try decoder.container(keyedBy: CodingKeys.self)
            .decode(TaskSession.self, forKey: .session)
    }
}

struct EntityRefreshGeneration: Equatable {
    private(set) var current = 0

    mutating func begin() -> Int {
        current &+= 1
        return current
    }

    func isCurrent(_ generation: Int) -> Bool {
        generation == current
    }
}

/// Constant-size change signal for the Session grouping projection. Holding
/// entity dictionaries here made `removeDuplicates()` deep-compare every Task,
/// Project and Role on each State frame.
private struct SessionGroupingCommitCounters: Equatable {
    let tasks: UInt64
    let projects: UInt64
    let roles: UInt64
}

// 实体层轻量 API 客户端（15 Phase 5 净新增）。
// 独立于 BackendClient.swift 巨石，直连后端 entityHttpApi（/works、/tasks）。
// 与 BackendClient 使用相同后端地址（CorptieAppEnvironment.backendBaseURL）与 URLSession 模式。

@MainActor
final class EntityAPIClient: ObservableObject {
    static let shared = EntityAPIClient()

    private let appState: AppStateStore
    var projects: [Project] { appState.projects }
    var roles: [Role] { appState.roles }
    var tasks: [CorptieTask] { appState.tasks }
    /// Direct resource lookup; never materialize or scan the sorted inventory for a menu.
    func task(_ id: String) -> CorptieTask? { appState.task(id) }
    @Published private(set) var tasksRevision: UInt64 = 0
    let sessionGroupingDidChange = PassthroughSubject<Void, Never>()
    @Published private(set) var tasksLoadError: String?
    @Published private(set) var taskChildrenCursors: [String:String] = [:]
    private var taskChildrenLoads = Set<String>()
    @Published private(set) var browsedTasksHasMore = false
    @Published private(set) var browsedMemoriesHasMore = false
    @Published private(set) var projectsLoadError: String?
    @Published private(set) var workspaces: [WorkspaceResource] = []

    var repositories: [GitRepository] { appState.repositories }
    var skills: [Skill] { appState.skills }
    @Published var isLoading = false
    @Published var errorMessage: String?
    private let skillDeletionHTTPClient = SkillDeletionHTTPClient()

    private let baseURL = CorptieAppEnvironment.backendBaseURL
    private var projectsRefreshGeneration = EntityRefreshGeneration()
    private var appStateCancellables = Set<AnyCancellable>()
    private var browsedTasksNextCursor: String?
    private var browsedTasksProjectId: String?
    private var browsedTasks: [CorptieTask] = []
    private var browsedMemories: [MemoryItem] = []
    private var browsedMemoryQueryItems: [URLQueryItem] = []
    private var browsedMemoryNextCursor: String?

    private let decoder: JSONDecoder = {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        return decoder
    }()

    init(appState: AppStateStore = .shared) {
        self.appState = appState

        // Comparing whole entity dictionaries with removeDuplicates() is O(n)
        // per State frame. The commit counters carry the same "did this family
        // change" signal in constant time.
        appState.$commitToken
            .map(\.tasks)
            .removeDuplicates()
            .dropFirst()
            .receive(on: DispatchQueue.main)
            .sink { [weak self] _ in
                self?.tasksRevision &+= 1
            }
            .store(in: &appStateCancellables)

        appState.$commitToken
            .map { SessionGroupingCommitCounters(tasks: $0.tasks, projects: $0.projects, roles: $0.roles) }
            .removeDuplicates()
            .dropFirst()
            .receive(on: DispatchQueue.main)
            .sink { [weak self] _ in
                self?.sessionGroupingDidChange.send()
            }
            .store(in: &appStateCancellables)
    }

    func refreshProjects() async {
        let generation = projectsRefreshGeneration.begin()
        isLoading = true
        defer {
            if projectsRefreshGeneration.isCurrent(generation) {
                isLoading = false
            }
        }
        do {
            await AppStateSyncController.shared.refreshSnapshot()
            guard projectsRefreshGeneration.isCurrent(generation) else { return }
            if let syncError = appState.syncError { throw EntityLaunchError(message: syncError, code: "STATE_SYNC_FAILED") }
            projectsLoadError = nil
            errorMessage = nil
        } catch {
            ClientFailureDiagnostics.log(error, operation: "EntityAPIClient.refreshProjects")
            guard projectsRefreshGeneration.isCurrent(generation) else { return }
            projectsLoadError = error.localizedDescription
            errorMessage = error.localizedDescription
        }
    }

    /// Entity requests made while the production launch agent is still starting
    /// are retried when the canonical backend Session stream becomes available.
    /// This keeps the first Project view in sync without requiring a Tab switch.
    func refreshAfterBackendConnected() async {
        await refreshProjects()
        await refreshWorkspaces()
        await refreshRepositories()
        await refreshRoles()
    }

    func refreshRoles() async {
        await AppStateSyncController.shared.refreshSnapshot()
        errorMessage = appState.syncError
    }

    func refreshRepositories() async {
        await AppStateSyncController.shared.refreshSnapshot()
        errorMessage = appState.syncError
    }

    func refreshWorkspaces() async {
        var request = URLRequest(url: baseURL.appending(path: "workspaces"))
        request.httpMethod = "GET"
        do {
            let (data, response) = try await URLSession.shared.data(for: request)
            if let http = response as? HTTPURLResponse, http.statusCode >= 400 {
                throw EntityLaunchError(message: "加载 Workspace 失败（HTTP \(http.statusCode)）", code: nil)
            }
            workspaces = try decoder.decode(WorkspaceListEnvelope.self, from: data).workspaces
        } catch {
            ClientFailureDiagnostics.log(error, operation: "EntityAPIClient.refreshWorkspaces")
            errorMessage = error.localizedDescription
        }
    }

    // 拉取全局 Skill 维护中心列表：GET /skills → { skills }
    func refreshSkills() async {
        await AppStateSyncController.shared.refreshSnapshot()
        errorMessage = appState.syncError
    }

    func tasks(for project: Project) async -> [CorptieTask]? {
        await loadBrowsedTasks(projectId: project.id, reset: true)
    }

    func allCorptieTasks() async -> [CorptieTask]? {
        await loadBrowsedTasks(projectId: nil, reset: true)
    }

    func loadMoreBrowsedTasks() async -> [CorptieTask]? {
        guard browsedTasksHasMore, browsedTasksNextCursor != nil else { return browsedTasks }
        return await loadBrowsedTasks(projectId: browsedTasksProjectId, reset: false)
    }

    func clearCorptieTasksLoadError() {
        tasksLoadError = nil
    }
    func loadTaskParentChoices(projectID: String) async {
        var cursor: String?
        do {
            repeat {
                var url=URLComponents(url:baseURL.appending(path:"projects/\(projectID)/session-hierarchy"),resolvingAgainstBaseURL:false)!
                url.queryItems=[.init(name:"parentLogicalSessionId",value:"root"),.init(name:"limit",value:"100")]
                if let cursor { url.queryItems?.append(.init(name:"cursor",value:cursor)) }
                let (data,response)=try await URLSession.shared.data(from:url.url!)
                guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.badServerResponse) }
                let page=try decoder.decode(CorptieSessionHierarchyPage.self,from:data)
                try page.validate(projectID: projectID, parentID: nil, cursor: cursor)
                guard !Task.isCancelled else { return }
                let revisions=Dictionary(tasks.map { ($0.id,$0.resourceVersion) },uniquingKeysWith:max)
                for task in page.tasks where task.resourceVersion >= (revisions[task.id] ?? 0) { appState.acceptCorptieTask(task) }
                cursor=page.nextCursor
            } while cursor != nil
        } catch { ClientFailureDiagnostics.log(error, operation: "EntityAPIClient.loadTaskParentChoices"); if !Task.isCancelled { tasksLoadError=error.localizedDescription } }
    }
    func loadTaskChildren(_ parent: CorptieTask, more: Bool = false) async {
        guard taskChildrenLoads.insert(parent.id).inserted else { return }
        defer { taskChildrenLoads.remove(parent.id) }
        if more && taskChildrenCursors[parent.id] == nil { return }
        do {
            let cursor=more ? taskChildrenCursors[parent.id] : nil
                var url=URLComponents(url:baseURL.appending(path:"projects/\(parent.projectId)/session-hierarchy"),resolvingAgainstBaseURL:false)!
                url.queryItems=[URLQueryItem(name:"parentLogicalSessionId",value:try ClientSessionOwnershipContract.requireLogicalID(parent.logicalSessionId)),URLQueryItem(name:"limit",value:"100"),URLQueryItem(name:"includeArchived",value:"true")]
                if let cursor {url.queryItems?.append(.init(name:"cursor",value:cursor))}
                let (data,response)=try await URLSession.shared.data(from:url.url!)
                guard (response as? HTTPURLResponse)?.statusCode == 200 else {throw URLError(.badServerResponse)}
                let page=try decoder.decode(CorptieSessionHierarchyPage.self,from:data)
                try page.validate(projectID: parent.projectId, parentID: parent.logicalSessionId, cursor: cursor)
                guard !Task.isCancelled else {return}
                let revisions=Dictionary(tasks.map { ($0.id,$0.resourceVersion) },uniquingKeysWith:max)
                for task in page.ancestors+page.tasks where task.resourceVersion >= (revisions[task.id] ?? 0) {appState.acceptCorptieTask(task)}
                taskChildrenCursors[parent.id]=page.nextCursor
        } catch is CancellationError {
            return
        } catch { ClientFailureDiagnostics.log(error, operation: "EntityAPIClient.loadTaskChildren"); if !Task.isCancelled { tasksLoadError=error.localizedDescription } }
    }

    private func loadCorptieTasks(from url: URL) async -> [CorptieTask]? {
        do {
            let (data, response) = try await URLSession.shared.data(from: url)
            if let http = response as? HTTPURLResponse, http.statusCode >= 400 {
                let envelope = try? decoder.decode(EntityErrorEnvelope.self, from: data)
                throw EntityLaunchError(
                    message: envelope?.error ?? "加载 CorptieTask 失败（HTTP \(http.statusCode)）",
                    code: envelope?.code
                )
            }
            let tasks = try decoder.decode(CorptieTaskListEnvelope.self, from: data).tasks
            tasksLoadError = nil
            errorMessage = nil
            return tasks
        } catch {
            ClientFailureDiagnostics.log(error, operation: "EntityAPIClient.loadCorptieTasks")
            let message = Self.tasksLoadErrorMessage(error)
            tasksLoadError = message
            errorMessage = message
            return nil
        }
    }

    private func loadBrowsedTasks(projectId: String?, reset: Bool) async -> [CorptieTask]? {
        do {
            let endpoint = projectId.map { baseURL.appending(path: "projects/\($0)/tasks") }
                ?? baseURL.appending(path: "tasks")
            var components = URLComponents(url: endpoint, resolvingAgainstBaseURL: false)!
            var queryItems = [
                URLQueryItem(name: "limit", value: "50"),
                URLQueryItem(name: "includeCompleted", value: "true")
            ]
            if !reset, let browsedTasksNextCursor {
                queryItems.append(URLQueryItem(name: "cursor", value: browsedTasksNextCursor))
            }
            components.queryItems = queryItems
            let (data, response) = try await URLSession.shared.data(from: components.url!)
            if let http = response as? HTTPURLResponse, http.statusCode >= 400 {
                let envelope = try? decoder.decode(EntityErrorEnvelope.self, from: data)
                throw EntityLaunchError(
                    message: envelope?.error ?? "加载 CorptieTask 失败（HTTP \(http.statusCode)）",
                    code: envelope?.code
                )
            }
            let page = try decoder.decode(CorptieTaskListEnvelope.self, from: data)
            if reset || browsedTasksProjectId != projectId {
                browsedTasks = page.tasks
            } else {
                var knownIDs = Set(browsedTasks.map(\.id))
                browsedTasks.append(contentsOf: page.tasks.filter { knownIDs.insert($0.id).inserted })
            }
            browsedTasksProjectId = projectId
            browsedTasksHasMore = page.hasMore == true
            browsedTasksNextCursor = page.nextCursor
            tasksLoadError = nil
            errorMessage = nil
            return browsedTasks
        } catch {
            ClientFailureDiagnostics.log(error, operation: "EntityAPIClient.loadBrowsedTasks")
            let message = Self.tasksLoadErrorMessage(error)
            tasksLoadError = message
            errorMessage = message
            return nil
        }
    }

    static func tasksLoadErrorMessage(_ error: Error) -> String {
        let detail: String
        if let launchError = error as? EntityLaunchError {
            detail = launchError.message
        } else if case let DecodingError.keyNotFound(key, context) = error {
            let path = (context.codingPath + [key]).map(\.stringValue).joined(separator: ".")
            detail = "响应缺少字段 \(path)。"
        } else if case let DecodingError.typeMismatch(_, context) = error {
            let path = context.codingPath.map(\.stringValue).joined(separator: ".")
            detail = "响应字段 \(path.isEmpty ? "<root>" : path) 的类型不兼容。"
        } else if case let DecodingError.valueNotFound(_, context) = error {
            let path = context.codingPath.map(\.stringValue).joined(separator: ".")
            detail = "响应字段 \(path.isEmpty ? "<root>" : path) 缺少值。"
        } else if case let DecodingError.dataCorrupted(context) = error {
            let path = context.codingPath.map(\.stringValue).joined(separator: ".")
            detail = "响应数据损坏（\(path.isEmpty ? "<root>" : path)）。"
        } else {
            detail = error.localizedDescription
        }
        return "CorptieTask 加载失败；未用空列表覆盖现有内容。此错误不代表数据已删除。\(detail)"
    }

    func task(id: String) async -> CorptieTask? {
        do {
            let url = baseURL.appending(path: "history/tasks/\(id)")
            let (data, response) = try await URLSession.shared.data(from: url)
            if let http = response as? HTTPURLResponse, http.statusCode >= 400 {
                errorMessage = "加载 CorptieTask 失败（HTTP \(http.statusCode)）"
                return nil
            }
            let task = try decoder.decode(CorptieTask.self, from: data)
            errorMessage = nil
            return task
        } catch {
            ClientFailureDiagnostics.log(error, operation: "EntityAPIClient.task")
            errorMessage = error.localizedDescription
            return nil
        }
    }

    private func sessionManagementURL(taskId: String, operation: String) -> URL? {
        sessionManagementURL(logicalSessionID: task(taskId)?.logicalSessionId, operation: operation)
    }

    private func sessionManagementURL(logicalSessionID: String?, operation: String) -> URL? {
        do {
            let id = try ClientSessionOwnershipContract.requireLogicalID(logicalSessionID)
            return baseURL.appending(path: "sessions/\(id)/\(operation)")
        } catch {
            errorMessage = error.localizedDescription
            return nil
        }
    }

    func setComposerSuperMode(_ enabled: Bool, logicalSessionID: String) async -> Bool {
        struct ModeReceipt: Decodable {
            let logicalSessionId: String
            let coordinationEnabled: Bool
        }
        guard let owner = try? ClientSessionOwnershipContract.requireLogicalID(logicalSessionID) else {
            errorMessage = L10n("模式切换失败")
            return false
        }
        var request = URLRequest(url: baseURL.appending(path: "sessions/\(owner)/management"))
        request.httpMethod = "PATCH"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try? JSONEncoder().encode(["coordinationEnabled": enabled])
        guard let receipt = await performEntityMutation(request, as: ModeReceipt.self) else { return false }
        return receipt.logicalSessionId == owner && receipt.coordinationEnabled == enabled
    }

    // Update the retained resource through its logical Session management route.
    @discardableResult
    func updateCorptieTask(taskId: String, title: String? = nil, priority: String? = nil, lifecycleState: String? = nil,
                        mainRoleId: String? = nil, autoTitleEnabled: Bool? = nil, coordinationEnabled: Bool? = nil) async -> CorptieTask? {
        guard let url = sessionManagementURL(taskId: taskId, operation: "management") else { return nil }
        var request = URLRequest(url: url)
        request.httpMethod = "PATCH"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        var body = ClientTaskUpdate()
        body.title = title
        body.priority = priority
        body.lifecycleState = lifecycleState
        body.mainRoleId = mainRoleId
        body.autoTitleEnabled = autoTitleEnabled
        body.coordinationEnabled = coordinationEnabled
        request.httpBody = try? JSONEncoder().encode(body)
        return await performEntityMutation(request, as: CorptieTask.self)
    }

    @discardableResult
    func setTaskArchived(_ archived: Bool, taskId: String) async -> CorptieTask? {
        guard let url = sessionManagementURL(taskId: taskId, operation: "archive") else { return nil }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try? JSONEncoder().encode(ClientTaskArchive(archived: archived))
        return await performEntityMutation(request, as: CorptieTask.self)
    }

    @discardableResult
    func restartCorptieTask(taskId: String) async -> Bool {
        guard let url = sessionManagementURL(taskId: taskId, operation: "restart") else { return false }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try? JSONSerialization.data(withJSONObject: [
            "idempotencyKey": "task-restart:\(UUID().uuidString.lowercased())"
        ])
        do {
            let (data, response) = try await URLSession.shared.data(for: request)
            guard let http = response as? HTTPURLResponse,
                  (200..<300).contains(http.statusCode) else {
                let envelope = try? decoder.decode(EntityErrorEnvelope.self, from: data)
                errorMessage = envelope?.displayMessage ?? L10n("Could not restart Task.")
                return false
            }
            await AppStateSyncController.shared.refreshSnapshot()
            errorMessage = nil
            return true
        } catch {
            ClientFailureDiagnostics.log(error, operation: "EntityAPIClient.restartCorptieTask")
            errorMessage = error.localizedDescription
            return false
        }
    }

    func inspectCorptieTaskDeletion(task: CorptieTask) async -> CorptieTaskDeletionPlan? {
        guard let ownershipURL = sessionManagementURL(logicalSessionID: task.logicalSessionId, operation: "deletion") else { return nil }
        let url = ownershipURL
        do {
            let (data, response) = try await URLSession.shared.data(from: url)
            guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
                let envelope = try? decoder.decode(EntityErrorEnvelope.self, from: data)
                throw EntityLaunchError(message: envelope?.displayMessage ?? L10n("Unable to inspect CorptieTask deletion."), code: envelope?.code)
            }
            let plan = try decoder.decode(CorptieTaskDeletionPlan.self, from: data)
            guard plan.taskId == task.id else {
                throw EntityLaunchError(message: L10n("删除目标已变更，请重新选择任务。"), code: "TASK_DELETE_SCOPE_INVALID")
            }
            errorMessage = nil
            return plan
        } catch {
            ClientFailureDiagnostics.log(error, operation: "EntityAPIClient.inspectCorptieTaskDeletion")
            errorMessage = (error as? EntityLaunchError)?.message ?? error.localizedDescription
            return nil
        }
    }

    func deleteCorptieTask(
        task: CorptieTask,
        force: Bool = false,
        deleteWorktree: Bool = true,
        artifactDisposition: CorptieTaskArtifactDisposition = .delete,
        options: ClientTaskDeletionOptions = .init()
    ) async -> Bool {
        guard let ownershipURL = sessionManagementURL(logicalSessionID: task.logicalSessionId, operation: "actions/delete") else { return false }
        var request = URLRequest(url: ownershipURL)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        var body: [String: Any] = [
            "mode": force ? "force" : "safe",
            "deleteWorktree": deleteWorktree,
            "artifactDisposition": artifactDisposition.rawValue,
            "stopRunning": options.stopRunning, "cancelStartup": options.cancelStartup,
            "deleteAssociatedTasks": options.deleteAssociatedTasks, "cancelIntegration": options.cancelIntegration,
            "expectedTaskId": task.id, "expectedProjectId": task.projectId,
            "idempotencyKey": "task-delete:\(task.id):\(UUID().uuidString)"
        ]
        if force {
            body["acknowledgeDataLoss"] = true
        }
        request.httpBody = try? JSONSerialization.data(withJSONObject: body)
        var notificationOutcome: OperationNotificationOutcome = .failed
        var notificationID = UUID().uuidString
        defer {
            OperationNotificationManager.shared.complete(.init(id: "deletion:\(notificationID):\(notificationOutcome.rawValue)",
                category: .worktree, outcome: notificationOutcome, name: "Task cleanup"))
        }
        do {
            let (data, response) = try await URLSession.shared.data(for: request)
            guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
                let envelope = try? decoder.decode(EntityErrorEnvelope.self, from: data)
                throw EntityLaunchError(message: envelope?.displayMessage ?? L10n("Unable to delete CorptieTask."), code: envelope?.code)
            }
            let accepted = try decoder.decode(CorptieTaskDeletionAcceptedEnvelope.self, from: data)
            guard accepted.operation.taskId == task.id else {
                throw EntityLaunchError(message: L10n("删除目标已变更，请重新选择任务。"), code: "TASK_DELETE_SCOPE_INVALID")
            }
            guard accepted.accepted else {
                throw EntityLaunchError(message: L10n("CorptieTask deletion was not accepted."), code: "DELETE_NOT_ACCEPTED")
            }
            notificationID = accepted.operation.operationId
            var operation = accepted.operation
            while ["queued", "running"].contains(operation.state) && operation.stage != "outcome_unknown" {
                try await Task.sleep(for: .milliseconds(350))
                let statusURL = baseURL.appending(path: "task-deletion-operations/\(operation.operationId)")
                let (statusData, statusResponse) = try await URLSession.shared.data(from: statusURL)
                guard let statusHTTP = statusResponse as? HTTPURLResponse,
                      (200..<300).contains(statusHTTP.statusCode) else {
                    let envelope = try? decoder.decode(EntityErrorEnvelope.self, from: statusData)
                    throw EntityLaunchError(
                        message: envelope?.displayMessage ?? L10n("Unable to read CorptieTask deletion progress."),
                        code: envelope?.code
                    )
                }
                operation = try decoder.decode(
                    CorptieTaskDeletionOperationEnvelope.self,
                    from: statusData
                ).operation
            }
            guard operation.state == "succeeded" else {
                throw EntityLaunchError(
                    message: operation.errorMessage ?? L10n("CorptieTask deletion did not complete."),
                    code: operation.errorCode ?? "DELETE_INCOMPLETE"
                )
            }
            notificationOutcome = .succeeded
            await AppStateSyncController.shared.refreshSnapshot()
            if let syncError = appState.syncError { throw EntityLaunchError(message: syncError, code: "STATE_SYNC_FAILED") }
            errorMessage = nil
            return true
        } catch {
            ClientFailureDiagnostics.log(error, operation: "EntityAPIClient.deleteCorptieTask")
            if notificationOutcome != .succeeded { notificationOutcome = .errorOutcome(error) }
            errorMessage = (error as? EntityLaunchError)?.message ?? error.localizedDescription
            return false
        }
    }

    func issueCorptieTaskCompletionIntent(
        task: CorptieTask,
        interactionId: String,
        requestId: String,
        uiSurface: String
    ) async -> CorptieTaskCompletionIntentReceipt? {
        guard let ownershipURL = sessionManagementURL(taskId: task.id, operation: "completion-intents") else { return nil }
        var request = URLRequest(
            url: ownershipURL
        )
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let acceptanceStatus = task.acceptanceAssessment?.status ?? "not_assessed"
        request.httpBody = try? JSONSerialization.data(withJSONObject: [
            "requestId": requestId,
            "interactionId": interactionId,
            "uiSurface": uiSurface,
            "displayedTaskId": task.id,
            "displayedTaskTitle": task.title,
            "displayedAcceptanceStatus": acceptanceStatus
        ])
        do {
            let (data, response) = try await URLSession.shared.data(for: request)
            guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
                let envelope = try? decoder.decode(EntityErrorEnvelope.self, from: data)
                throw EntityLaunchError(message: envelope?.displayMessage ?? L10n("Unable to authorize CorptieTask completion"), code: envelope?.code)
            }
            let receipt = try decoder.decode(CorptieTaskCompletionIntentReceipt.self, from: data)
            guard receipt.taskId == task.id, receipt.projectId == task.projectId,
                  receipt.interactionId == interactionId else {
                throw EntityLaunchError(message: L10n("Completion authorization target mismatch"), code: "COMPLETION_INTENT_TARGET_MISMATCH")
            }
            errorMessage = nil
            return receipt
        } catch {
            ClientFailureDiagnostics.log(error, operation: "EntityAPIClient.issueCorptieTaskCompletionIntent")
            errorMessage = (error as? EntityLaunchError)?.message ?? error.localizedDescription
            return nil
        }
    }

    // Consumes the exact immutable receipt captured at the user's click. Retry
    // uses the same request/idempotency keys and never reads current selection.
    @discardableResult
    func confirmCorptieTaskCompletion(submission: CorptieTaskCompletionSubmission) async -> CorptieTask? {
        let taskId = submission.taskId
        let receipt = submission.receipt
        guard let ownershipURL = sessionManagementURL(taskId: taskId, operation: "confirm-completion") else { return nil }
        var request = URLRequest(
            url: ownershipURL
        )
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try? JSONSerialization.data(withJSONObject: [
            "intentToken": receipt.intentToken,
            "requestId": submission.requestId,
            "idempotencyKey": submission.idempotencyKey
        ])
        do {
            let (data, response) = try await URLSession.shared.data(for: request)
            guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
                let envelope = try? decoder.decode(EntityErrorEnvelope.self, from: data)
                throw EntityLaunchError(message: envelope?.displayMessage ?? L10n("Unable to confirm CorptieTask completion"), code: envelope?.code)
            }
            let result = try decoder.decode(CorptieTaskCompletionEnvelope.self, from: data)
            guard result.task.id == taskId else {
                throw EntityLaunchError(message: L10n("Completion response target mismatch"), code: "COMPLETION_RESPONSE_TARGET_MISMATCH")
            }
            appState.acceptCorptieTask(result.task)
            await AppStateSyncController.shared.refreshSnapshot()
            errorMessage = nil
            return result.task
        } catch {
            ClientFailureDiagnostics.log(error, operation: "EntityAPIClient.confirmCorptieTaskCompletion")
            errorMessage = (error as? EntityLaunchError)?.message ?? error.localizedDescription
            return nil
        }
    }

    func restoreCorptieTaskExecution(taskId: String) async -> EntityCorptieTaskRestoreResult {
        guard let ownershipURL = sessionManagementURL(taskId: taskId, operation: "actions/restore") else { return .failure(message: errorMessage ?? "Session ownership unavailable") }
        var request = URLRequest(
            url: ownershipURL
        )
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = Data("{}".utf8)
        do {
            let (data, response) = try await URLSession.shared.data(for: request)
            guard let http = response as? HTTPURLResponse,
                  (200..<300).contains(http.statusCode) else {
                let envelope = try? decoder.decode(EntityErrorEnvelope.self, from: data)
                let message = envelope?.error ?? L10n("Unable to restore CorptieTask execution")
                errorMessage = message
                return .failure(message: message, code: envelope?.code)
            }
            let restored = try decoder.decode(CorptieTaskRestoreEnvelope.self, from: data).task
            errorMessage = nil
            return .success(restored)
        } catch {
            ClientFailureDiagnostics.log(error, operation: "EntityAPIClient.restoreCorptieTaskExecution")
            let message = error.localizedDescription
            errorMessage = message
            return .failure(message: message)
        }
    }

    func worktreeStatus(taskId: String) async -> CorptieTaskWorktreeStatus? {
        do {
            guard let ownershipURL = sessionManagementURL(taskId: taskId, operation: "worktree") else { return nil }
            let url = ownershipURL
            let (data, response) = try await URLSession.shared.data(from: url)
            guard let http = response as? HTTPURLResponse,
                  (200..<300).contains(http.statusCode) else {
                let envelope = try? decoder.decode(EntityErrorEnvelope.self, from: data)
                throw EntityLaunchError(
                    message: envelope?.error ?? L10n("Unable to inspect the Worktree."),
                    code: envelope?.code
                )
            }
            let status = try decoder.decode(CorptieTaskWorktreeStatus.self, from: data)
            errorMessage = nil
            return status
        } catch {
            ClientFailureDiagnostics.log(error, operation: "EntityAPIClient.worktreeStatus")
            errorMessage = (error as? EntityLaunchError)?.message ?? error.localizedDescription
            return nil
        }
    }

    func reclaimWorktree(taskId: String) async -> CorptieTaskWorktreeStatus? {
        guard let ownershipURL = sessionManagementURL(taskId: taskId, operation: "worktree/reclaim") else { return nil }
        var request = URLRequest(
            url: ownershipURL
        )
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = Data("{}".utf8)
        do {
            let (data, response) = try await URLSession.shared.data(for: request)
            guard let http = response as? HTTPURLResponse,
                  (200..<300).contains(http.statusCode) else {
                let envelope = try? decoder.decode(EntityErrorEnvelope.self, from: data)
                throw EntityLaunchError(
                    message: envelope?.error ?? L10n("Unable to reclaim the Worktree."),
                    code: envelope?.code
                )
            }
            let status = try decoder.decode(CorptieTaskWorktreeStatus.self, from: data)
            errorMessage = nil
            return status
        } catch {
            ClientFailureDiagnostics.log(error, operation: "EntityAPIClient.reclaimWorktree")
            errorMessage = (error as? EntityLaunchError)?.message ?? error.localizedDescription
            return nil
        }
    }

    // 用户明确驳回已通过的自动验收结论，保留评估证据但撤销“可完成”建议。
    @discardableResult
    func rejectCorptieTaskAcceptance(taskId: String) async -> CorptieTask? {
        guard let ownershipURL = sessionManagementURL(taskId: taskId, operation: "reject-acceptance") else { return nil }
        var request = URLRequest(
            url: ownershipURL
        )
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try? JSONSerialization.data(withJSONObject: ["rejected": true])
        return await performEntityMutation(request, as: CorptieTask.self)
    }

    // 提交独立的验收评估。该接口要求逐条标准、结论和可核验证据；
    // Session 生命周期状态不能通过此方法隐式转换为验收通过。
    @discardableResult
    func submitAcceptanceAssessment(
        taskId: String,
        sourceSessionId: String,
        results: [CorptieTaskAcceptanceResult]
    ) async -> CorptieTask? {
        guard let ownershipURL = sessionManagementURL(taskId: taskId, operation: "acceptance-assessment") else { return nil }
        var request = URLRequest(
            url: ownershipURL
        )
        request.httpMethod = "PUT"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let encoder = JSONEncoder()
        request.httpBody = try? encoder.encode(AcceptanceAssessmentRequest(
            sourceSessionId: sourceSessionId,
            results: results
        ))
        do {
            let (data, response) = try await URLSession.shared.data(for: request)
            if let http = response as? HTTPURLResponse, http.statusCode >= 400 {
                let envelope = try? decoder.decode(EntityErrorEnvelope.self, from: data)
                throw EntityLaunchError(
                    message: envelope?.error ?? "提交验收评估失败（HTTP \(http.statusCode)）",
                    code: envelope?.code
                )
            }
            let task = try decoder.decode(CorptieTask.self, from: data)
            errorMessage = nil
            return task
        } catch {
            ClientFailureDiagnostics.log(error, operation: "EntityAPIClient.submitAcceptanceAssessment")
            errorMessage = (error as? EntityLaunchError)?.message ?? error.localizedDescription
            return nil
        }
    }

    // 创建 CorptieTask 及其伴生 Project Session：统一 POST /tasks，一次返回两者。
    @discardableResult
    func createCorptieTask(id: String? = nil, projectId: String, title: String, mainRoleId: String? = nil,
                        priority: String? = nil,
                        providerId: String,
                        model: String? = nil,
                        reasoningLevel: String? = nil,
                        parentTaskId: String? = nil,
                        sourceSession explicitSourceSession: TaskSession? = nil) async -> CorptieTask? {
        let backendClient = BackendClient.shared
        guard let sourceSession = CorptieTaskSessionSourcePolicy.resolve(
            projectId: projectId,
            preferred: explicitSourceSession ?? backendClient.selectedSession,
            sessions: backendClient.sessions
        ), let sourceSessionId = CorptieTaskSessionSourcePolicy.sourceSessionId(for: sourceSession) else {
            errorMessage = L10n("所属项目没有可用于创建 CorptieTask 的 Session。")
            return nil
        }
        var request = URLRequest(url: baseURL.appending(path: "tasks"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(sourceSessionId, forHTTPHeaderField: "X-Corptie-Logical-Session-Id")
        if let id, !id.isEmpty {
            request.setValue(id, forHTTPHeaderField: "X-Corptie-Operation-Id")
        }
        let operationId = id?.isEmpty == false ? id! : "task-create:\(UUID().uuidString.lowercased())"
        var body: [String: Any] = [
            "projectId": projectId,
            "title": title,
            "providerId": providerId,
            "sourceSessionId": sourceSessionId,
            "idempotencyKey": operationId
        ]
        if let id, !id.isEmpty { body["id"] = id }
        if let parentTaskId {
            guard let owner = try? ClientSessionOwnershipContract.requireLogicalID(appState.task(parentTaskId)?.logicalSessionId) else {
                errorMessage = "会话归属数据需要更新，草稿已保留。"; return nil
            }
            body["parentLogicalSessionId"] = owner
        }
        if let mainRoleId, !mainRoleId.isEmpty { body["mainAgentId"] = mainRoleId }
        if let priority { body["priority"] = priority }
        if let model, !model.isEmpty { body["model"] = model }
        if let reasoningLevel, !reasoningLevel.isEmpty { body["reasoningLevel"] = reasoningLevel }
        request.httpBody = try? JSONSerialization.data(withJSONObject: body)
        guard let created = await performEntityMutation(request, as: CorptieTaskCreateResponse.self) else {
            return nil
        }
        BackendClient.shared.acceptCreatedSession(created.session, selectImmediately: false)
        return created.task
    }

    func taskSnapshots(taskId: String) async -> [CorptieTaskSnapshot] {
        do {
            let url = baseURL.appending(path: "history/tasks/\(taskId)/snapshots")
            let (data, response) = try await URLSession.shared.data(from: url)
            guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
                throw EntityLaunchError(message: L10n("Unable to load Task history."), code: "TASK_SNAPSHOTS_LOAD_FAILED")
            }
            let envelope = try decoder.decode(CorptieTaskSnapshotListEnvelope.self, from: data)
            errorMessage = nil
            return envelope.snapshots
        } catch {
            ClientFailureDiagnostics.log(error, operation: "EntityAPIClient.taskSnapshots")
            errorMessage = (error as? EntityLaunchError)?.message ?? error.localizedDescription
            return []
        }
    }

    @discardableResult
    func reviseCorptieTask(
        task: CorptieTask,
        createdBySessionId: String,
        title: String,
        executionSummary: String,
        sourceMessageId: String? = nil
    ) async -> CorptieTaskRevisionEnvelope? {
        guard let ownershipURL = sessionManagementURL(taskId: task.id, operation: "revisions") else { return nil }
        var request = URLRequest(url: ownershipURL)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        var body: [String: Any] = [
            "expectedRevision": task.revision,
            "createdBySessionId": createdBySessionId,
            "executionSummary": executionSummary,
            "next": [
                "title": title,
            ]
        ]
        if let sourceMessageId { body["sourceMessageId"] = sourceMessageId }
        request.httpBody = try? JSONSerialization.data(withJSONObject: body)
        return await performEntityMutation(request, as: CorptieTaskRevisionEnvelope.self)
    }

    // CorptieTask execution history is a selector over the unified AppStateStore.
    // There is no view-local HTTP cache to drift from the session list.
    func sessions(for task: CorptieTask) async -> [CorptieTaskSessionSummary] {
        appState.sessions
            .filter { task.logicalSessionId != nil && ($0.logicalSessionId ?? $0.external?.logicalSessionId) == task.logicalSessionId }
            .sorted { $0.updatedAt > $1.updatedAt }
            .map {
                CorptieTaskSessionSummary(
                    id: $0.id,
                    title: $0.title,
                    status: $0.status.rawValue,
                    updatedAt: $0.updatedAt
                )
            }
    }

    // 删除会话：DELETE /sessions/:id → { ok }
    func deleteSession(sessionId: String) async -> Bool {
        var request = URLRequest(url: baseURL.appending(path: "sessions/\(sessionId)"))
        request.httpMethod = "DELETE"
        do {
            _ = try await URLSession.shared.data(for: request)
            return true
        } catch {
            ClientFailureDiagnostics.log(error, operation: "EntityAPIClient.deleteSession")
            errorMessage = error.localizedDescription
            return false
        }
    }

    // 恢复已存在的会话（继续执行，而非新建）：POST /sessions/:id/actions/resume → { session }
    func resumeSession(sessionId: String) async -> Bool {
        var request = URLRequest(url: baseURL.appending(path: "sessions/\(sessionId)/actions/resume"))
        request.httpMethod = "POST"
        do {
            let (data, response) = try await URLSession.shared.data(for: request)
            if let http = response as? HTTPURLResponse, http.statusCode >= 400 {
                let envelope = try? decoder.decode(EntityErrorEnvelope.self, from: data)
                errorMessage = envelope?.error ?? "恢复会话失败（HTTP \(http.statusCode)）"
                return false
            }
            errorMessage = nil
            return true
        } catch {
            ClientFailureDiagnostics.log(error, operation: "EntityAPIClient.resumeSession")
            errorMessage = error.localizedDescription
            return false
        }
    }

    // 查某 owner（如 task）的记忆：GET /memories?ownerType=&ownerId= → { memories }
    func memories(ownerType: String, ownerId: String, includeRevoked: Bool = false,
                  status: String? = nil, primaryTopic: String? = nil) async -> [MemoryItem]? {
        var components = URLComponents(url: baseURL.appending(path: "memories"), resolvingAgainstBaseURL: false)
        components?.queryItems = [
            URLQueryItem(name: "ownerType", value: ownerType),
            URLQueryItem(name: "ownerId", value: ownerId),
            URLQueryItem(name: "includeRevoked", value: includeRevoked ? "true" : "false"),
            URLQueryItem(name: "status", value: status),
            URLQueryItem(name: "primaryTopic", value: primaryTopic),
            URLQueryItem(name: "limit", value: "50")
        ]
        guard let url = components?.url else { return nil }
        return await loadMemories(url: url, reset: true)
    }

    func allMemories(includeRevoked: Bool = true, status: String? = nil,
                     primaryTopic: String? = nil) async -> [MemoryItem]? {
        var components = URLComponents(url: baseURL.appending(path: "memories"), resolvingAgainstBaseURL: false)
        components?.queryItems = [
            URLQueryItem(name: "global", value: "true"),
            URLQueryItem(name: "includeRevoked", value: includeRevoked ? "true" : "false"),
            URLQueryItem(name: "status", value: status),
            URLQueryItem(name: "primaryTopic", value: primaryTopic),
            URLQueryItem(name: "limit", value: "50")
        ]
        guard let url = components?.url else { return nil }
        return await loadMemories(url: url, reset: true)
    }

    func memoryExtractionJobs() async -> [MemoryExtractionJob]? {
        do {
            let url = baseURL.appending(path: "memory-extraction-jobs")
            let (data, response) = try await URLSession.shared.data(from: url)
            try validateMemoryResponse(response, data: data)
            return try decoder.decode(MemoryExtractionJobsEnvelope.self, from: data).jobs
        } catch {
            ClientFailureDiagnostics.log(error, operation: "EntityAPIClient.memoryExtractionJobs")
            errorMessage = error.localizedDescription
            return nil
        }
    }

    func loadMoreMemories() async -> [MemoryItem]? {
        guard browsedMemoriesHasMore, let browsedMemoryNextCursor else { return browsedMemories }
        var components = URLComponents(url: baseURL.appending(path: "memories"), resolvingAgainstBaseURL: false)!
        components.queryItems = browsedMemoryQueryItems
            + [URLQueryItem(name: "cursor", value: browsedMemoryNextCursor)]
        return await loadMemories(url: components.url!, reset: false)
    }

    func updateMemory(memoryId: String, content: String, tags: [String], keywords: [String],
                      primaryTopic: String?, secondaryTopics: [String],
                      appliesTo: [String], deliveryMode: String) async -> MemoryItem? {
        var request = URLRequest(url: baseURL.appending(path: "memories/\(memoryId)"))
        request.httpMethod = "PATCH"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try? JSONSerialization.data(withJSONObject: ["content": content, "tags": tags,
            "primaryTopic": primaryTopic.map { $0 as Any } ?? NSNull(),
            "keywords": keywords, "secondaryTopics": secondaryTopics,
            "appliesTo": appliesTo, "deliveryMode": deliveryMode])
        return await mutateMemory(request)
    }

    func createMemory(
        ownerType: String,
        ownerId: String,
        kind: String,
        content: String,
        tags: [String],
        keywords: [String] = [],
        primaryTopic: String? = nil,
        secondaryTopics: [String] = [],
        appliesTo: [String] = [],
        deliveryMode: String = "on_demand",
        sourceSessionId: String? = nil
    ) async -> MemoryItem? {
        var request = URLRequest(url: baseURL.appending(path: "memories"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        var body: [String: Any] = [
            "ownerType": ownerType,
            "ownerId": ownerId,
            "kind": kind,
            "content": content,
            "tags": tags
        ]
        body["primaryTopic"] = primaryTopic.map { $0 as Any } ?? NSNull()
        body["keywords"] = keywords
        body["secondaryTopics"] = secondaryTopics
        body["appliesTo"] = appliesTo
        body["deliveryMode"] = deliveryMode
        if let sourceSessionId { body["sourceSessionId"] = sourceSessionId }
        request.httpBody = try? JSONSerialization.data(withJSONObject: body)
        do {
            let (data, response) = try await URLSession.shared.data(for: request)
            try validateMemoryResponse(response, data: data)
            errorMessage = nil
            return try decoder.decode(MemoryItem.self, from: data)
        } catch {
            ClientFailureDiagnostics.log(error, operation: "EntityAPIClient.createMemory")
            errorMessage = error.localizedDescription
            return nil
        }
    }

    func consolidateMemories(memoryIds: [String], content: String) async -> MemoryItem? {
        var request = URLRequest(url: baseURL.appending(path: "memories/consolidate"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try? JSONSerialization.data(withJSONObject: [
            "memoryIds": memoryIds, "content": content
        ])
        return await mutateMemory(request)
    }

    func revokeMemory(memoryId: String, reason: String) async -> MemoryItem? {
        var request = URLRequest(url: baseURL.appending(path: "memories/\(memoryId)/revoke"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try? JSONSerialization.data(withJSONObject: ["reason": reason])
        return await mutateMemory(request)
    }

    func restoreMemory(memoryId: String, reason: String) async -> MemoryItem? {
        var request = URLRequest(url: baseURL.appending(path: "memories/\(memoryId)/restore"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try? JSONSerialization.data(withJSONObject: ["reason": reason])
        return await mutateMemory(request)
    }

    func reviewMemory(memoryId: String, action: String, content: String, expectedVersion: Int) async -> MemoryItem? {
        var request = URLRequest(url: baseURL.appending(path: "memories/\(memoryId)/\(action)"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try? JSONSerialization.data(withJSONObject: [
            "content": content, "expectedVersion": expectedVersion
        ])
        return await mutateMemory(request)
    }

    func memoryHits(sessionId: String) async -> [MemoryRecallEntry]? {
        var components = URLComponents(url: baseURL.appending(path: "memory-hit"), resolvingAgainstBaseURL: false)
        components?.queryItems = [
            URLQueryItem(name: "sessionId", value: sessionId)
        ]
        guard let url = components?.url else { return nil }
        do {
            let (data, response) = try await URLSession.shared.data(from: url)
            try validateMemoryResponse(response, data: data)
            return try decoder.decode(MemoryHitListEnvelope.self, from: data).hits
        } catch {
            ClientFailureDiagnostics.log(error, operation: "EntityAPIClient.memoryHits")
            errorMessage = error.localizedDescription
            return nil
        }
    }

    func memoryRecalls(memoryId: String) async -> [MemoryRecallAudit]? {
        var components = URLComponents(url: baseURL.appending(path: "memory-recall-audit"), resolvingAgainstBaseURL: false)
        components?.queryItems = [
            URLQueryItem(name: "memoryId", value: memoryId),
            URLQueryItem(name: "limit", value: "50")
        ]
        guard let url = components?.url else { return nil }
        do {
            let (data, response) = try await URLSession.shared.data(from: url)
            try validateMemoryResponse(response, data: data)
            return try decoder.decode(MemoryRecallListEnvelope.self, from: data).recalls
        } catch {
            ClientFailureDiagnostics.log(error, operation: "EntityAPIClient.memoryRecalls")
            errorMessage = error.localizedDescription
            return nil
        }
    }

    func backfillSessionMemories(sessionId: String) async -> MemoryBackfillProgress? {
        var request = URLRequest(url: baseURL.appending(path: "memories/backfill"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try? JSONSerialization.data(withJSONObject: [
            "sessionId": sessionId, "maxEvents": 500
        ])
        do {
            let (data, response) = try await URLSession.shared.data(for: request)
            try validateMemoryResponse(response, data: data)
            errorMessage = nil
            return try decoder.decode(MemoryBackfillProgress.self, from: data)
        } catch {
            ClientFailureDiagnostics.log(error, operation: "EntityAPIClient.backfillSessionMemories")
            errorMessage = error.localizedDescription
            return nil
        }
    }

    func memoryAudit(memoryId: String) async -> [MemoryAuditEntry]? {
        var components = URLComponents(url: baseURL.appending(path: "memory-audit"), resolvingAgainstBaseURL: false)
        components?.queryItems = [URLQueryItem(name: "memoryId", value: memoryId)]
        guard let url = components?.url else { return nil }
        do {
            let (data, response) = try await URLSession.shared.data(from: url)
            try validateMemoryResponse(response, data: data)
            return try decoder.decode(MemoryAuditListEnvelope.self, from: data).audit
        } catch {
            ClientFailureDiagnostics.log(error, operation: "EntityAPIClient.memoryAudit")
            errorMessage = error.localizedDescription
            return nil
        }
    }

    func rollbackMemoryAudit(auditId: String) async -> MemoryItem? {
        var request = URLRequest(url: baseURL.appending(path: "memory-audit/\(auditId)/rollback"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = Data("{}".utf8)
        return await mutateMemory(request)
    }

    private func loadMemories(url: URL, reset: Bool) async -> [MemoryItem]? {
        do {
            let (data, response) = try await URLSession.shared.data(from: url)
            try validateMemoryResponse(response, data: data)
            let page = try decoder.decode(MemoryListEnvelope.self, from: data)
            if reset {
                browsedMemories = page.memories
                browsedMemoryQueryItems = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?
                    .filter { $0.name != "cursor" } ?? []
            } else {
                var knownIDs = Set(browsedMemories.map(\.id))
                browsedMemories.append(contentsOf: page.memories.filter { knownIDs.insert($0.id).inserted })
            }
            browsedMemoriesHasMore = page.hasMore == true
            browsedMemoryNextCursor = page.nextCursor
            errorMessage = nil
            return browsedMemories
        } catch {
            ClientFailureDiagnostics.log(error, operation: "EntityAPIClient.loadMemories")
            errorMessage = error.localizedDescription
            return nil
        }
    }

    private func mutateMemory(_ request: URLRequest) async -> MemoryItem? {
        do {
            let (data, response) = try await URLSession.shared.data(for: request)
            try validateMemoryResponse(response, data: data)
            errorMessage = nil
            return try decoder.decode(MemoryEnvelope.self, from: data).memory
        } catch {
            ClientFailureDiagnostics.log(error, operation: "EntityAPIClient.mutateMemory")
            errorMessage = error.localizedDescription
            return nil
        }
    }

    private func validateMemoryResponse(_ response: URLResponse, data: Data) throws {
        guard let http = response as? HTTPURLResponse, http.statusCode >= 400 else { return }
        let envelope = try? decoder.decode(EntityErrorEnvelope.self, from: data)
        throw EntityLaunchError(message: envelope?.error ?? "Memory request failed (HTTP \(http.statusCode)).", code: envelope?.code)
    }

    // 创建 Worker Session：必须同时绑定 CorptieTask 与 Independent Contributor。
    @discardableResult
    func createSession(
        taskId: String,
        roleId: String,
        providerId: String,
        title: String? = nil,
        sourceSession explicitSourceSession: TaskSession? = nil,
        dispatchInitialTurn: Bool = true
    ) async -> EntitySessionLaunchResult {
        guard let task = appState.task(taskId) else {
            let message = errorMessage ?? L10n("CorptieTask 不存在或无法读取最新版本。")
            errorMessage = message
            return .failure(message: message, code: "TASK_NOT_FOUND")
        }
        let backendClient = BackendClient.shared
        guard let sourceSession = CorptieTaskSessionSourcePolicy.resolve(
            projectId: task.projectId,
            preferred: explicitSourceSession ?? backendClient.selectedSession,
            sessions: backendClient.sessions
        ), let sourceSessionId = CorptieTaskSessionSourcePolicy.sourceSessionId(for: sourceSession) else {
            let message = L10n("所属项目没有可用于启动 CorptieTask 的 Session。")
            errorMessage = message
            return .failure(message: message, code: "SOURCE_SESSION_NOT_FOUND")
        }
        guard let ownershipURL = sessionManagementURL(taskId: taskId, operation: "start") else { return .failure(message: errorMessage ?? "Session ownership unavailable", code: "SESSION_OWNERSHIP_UPGRADE_REQUIRED") }
        var request = URLRequest(url: ownershipURL)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(sourceSessionId, forHTTPHeaderField: "X-Corptie-Logical-Session-Id")
        let idempotencyKey = "task-start:\(taskId):\(roleId):\(providerId)" + (dispatchInitialTurn ? "" : ":prepare-chat")
        let command = ProjectSessionStartRequest(
            taskId: taskId,
            assigneeRoleId: roleId,

            providerId: providerId,
            title: title,
            idempotencyKey: idempotencyKey,
            sourceSessionId: sourceSessionId,
            dispatchInitialTurn: dispatchInitialTurn ? nil : false
        )
        var preparationFailure: OperationNotificationOutcome = .failed
        var preparedSessionID: String?
        defer {
            OperationNotificationManager.shared.complete(.init(category: .environment,
                outcome: preparedSessionID == nil ? preparationFailure : .succeeded, name: "Environment preparation", sessionID: preparedSessionID))
        }
        do {
            request.httpBody = try JSONEncoder().encode(command)
            let (data, response) = try await URLSession.shared.data(for: request)
            if let http = response as? HTTPURLResponse, http.statusCode >= 400 {
                let envelope = try? decoder.decode(EntityErrorEnvelope.self, from: data)
                let message = envelope?.error ?? "执行失败（HTTP \(http.statusCode)）"
                errorMessage = message
                return .failure(message: message, code: envelope?.code)
            }
            let created = try decoder.decode(ProjectSessionCreateEnvelope.self, from: data)
            let startup = created.start
            guard startup.receipt.taskId == taskId,
                  created.session.taskId == startup.receipt.taskId,
                  created.session.projectId == startup.receipt.projectId,
                  created.session.sessionKind == .worker,
                  (startup.receipt.logicalSessionId.hasPrefix("session:")
                    || startup.receipt.logicalSessionId.hasPrefix("logical:")) else {
                throw EntityLaunchError(
                    message: L10n("Project Session startup receipt is missing or mismatched"),
                    code: "START_RECEIPT_MISMATCH"
                )
            }
            let session = created.session
            preparedSessionID = session.id
            errorMessage = nil
            return .success(session)
        } catch {
            ClientFailureDiagnostics.log(error, operation: "EntityAPIClient.createSession")
            preparationFailure = .errorOutcome(error)
            let message = error.localizedDescription
            errorMessage = message
            return .failure(message: message)
        }
    }

    // Assistant Chat Session：仅凭 Assistant 开聊，不绑定 CorptieTask。
    @discardableResult
    func startRoleSession(
        roleId: String,
        providerId: String,
        title: String? = nil,
        prompt: String? = nil
    ) async -> EntitySessionLaunchResult {
        var request = URLRequest(url: baseURL.appending(path: "agents/\(roleId)/sessions"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        var body: [String: Any] = ["providerId": providerId]
        if let title, !title.isEmpty { body["title"] = title }
        if let prompt, !prompt.isEmpty { body["prompt"] = prompt }
        request.httpBody = try? JSONSerialization.data(withJSONObject: body)
        do {
            let (data, response) = try await URLSession.shared.data(for: request)
            if let http = response as? HTTPURLResponse, http.statusCode >= 400 {
                let envelope = try? decoder.decode(EntityErrorEnvelope.self, from: data)
                let message = envelope?.error ?? "启动对话失败（HTTP \(http.statusCode)）"
                errorMessage = message
                return .failure(message: message, code: envelope?.code)
            }
            let created = try decoder.decode(SessionCreateEnvelope.self, from: data)
            errorMessage = nil
            return .success(created.session)
        } catch {
            ClientFailureDiagnostics.log(error, operation: "EntityAPIClient.startRoleSession")
            let message = error.localizedDescription
            errorMessage = message
            return .failure(message: message)
        }
    }

    @discardableResult
    func startProjectChat(
        projectId: String,
        roleId: String,
        providerId: String,
        title: String? = nil,
        prompt: String? = nil
    ) async -> EntitySessionLaunchResult {
        var request = URLRequest(url: baseURL.appending(path: "projects/\(projectId)/sessions"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        var body: [String: Any] = ["agentId": roleId, "providerId": providerId]
        if let title, !title.isEmpty { body["title"] = title }
        if let prompt, !prompt.isEmpty { body["prompt"] = prompt }
        request.httpBody = try? JSONSerialization.data(withJSONObject: body)
        do {
            let (data, response) = try await URLSession.shared.data(for: request)
            if let http = response as? HTTPURLResponse, http.statusCode >= 400 {
                let envelope = try? decoder.decode(EntityErrorEnvelope.self, from: data)
                let message = envelope?.error ?? "启动项目讨论失败（HTTP \(http.statusCode)）"
                errorMessage = message
                return .failure(message: message, code: envelope?.code)
            }
            let session = try decoder.decode(SessionCreateEnvelope.self, from: data).session
            errorMessage = nil
            return .success(session)
        } catch {
            ClientFailureDiagnostics.log(error, operation: "EntityAPIClient.startProjectChat")
            errorMessage = error.localizedDescription
            return .failure(message: error.localizedDescription)
        }
    }

    // 更新 Project：PATCH /projects/:id → project（直接返回对象）
    @discardableResult
    func updateProject(projectId: String, name: String? = nil, description: String? = nil,
                         profile: String? = nil, tags: [String]? = nil, workspaceId: String? = nil,
                         contributorRoleIds: [String]? = nil) async -> Project? {
        var request = URLRequest(url: baseURL.appending(path: "projects/\(projectId)"))
        request.httpMethod = "PATCH"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        var body = ClientProjectUpdate(name: name, description: description)
        body.profile = profile
        body.workspaceId = workspaceId
        body.tags = tags
        body.contributorRoleIds = contributorRoleIds
        request.httpBody = try? JSONEncoder().encode(body)
        if let project = await performEntityMutation(request, as: Project.self) {
            await refreshProjects()
            return project
        }
        return nil
    }

    // 删除 Project：DELETE /projects/:id → { ok }
    func projectLocalState(projectId: String, repair: Bool = false) async throws -> ClientProjectLocalState {
        var request = URLRequest(url: baseURL.appending(path: "projects/\(projectId)/local-state"))
        if repair {
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = Data("{}".utf8)
        }
        let (data, response) = try await URLSession.shared.data(for: request)
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            let envelope = try? decoder.decode(EntityErrorEnvelope.self, from: data)
            throw BackendError.message(envelope?.displayMessage ?? L10n("本地目录需要检查"))
        }
        return try decoder.decode(ClientProjectLocalState.self, from: data)
    }

    func deleteProject(projectId: String) async -> Bool {
        var request = URLRequest(url: baseURL.appending(path: "projects/\(projectId)"))
        request.httpMethod = "DELETE"
        do {
            let (data, response) = try await URLSession.shared.data(for: request)
            if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
                let envelope = try? decoder.decode(EntityErrorEnvelope.self, from: data)
                errorMessage = envelope?.displayMessage ?? L10n("Unable to delete Project.")
                return false
            }
            errorMessage = nil
            await refreshProjects()
            return true
        } catch {
            ClientFailureDiagnostics.log(error, operation: "EntityAPIClient.deleteProject")
            errorMessage = error.localizedDescription
            return false
        }
    }

    // Agent 辅助填写：POST /assist/draft { fieldLabel, prompt, cwd?, agentId? } → { text, providerId }
    func assistDraft(fieldLabel: String, prompt: String, cwd: String? = nil, roleId: String? = nil) async -> String? {
        var request = URLRequest(url: baseURL.appending(path: "assist/draft"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        var body: [String: Any] = ["fieldLabel": fieldLabel, "prompt": prompt]
        if let cwd, !cwd.isEmpty { body["cwd"] = cwd }
        if let roleId, !roleId.isEmpty { body["agentId"] = roleId }
        request.httpBody = try? JSONSerialization.data(withJSONObject: body)
        do {
            let (data, response) = try await URLSession.shared.data(for: request)
            if let http = response as? HTTPURLResponse, http.statusCode >= 400 {
                let envelope = try? decoder.decode(EntityErrorEnvelope.self, from: data)
                errorMessage = envelope?.error ?? "辅助填写失败（HTTP \(http.statusCode)）"
                return nil
            }
            let result = try decoder.decode(AssistDraftResponse.self, from: data)
            errorMessage = nil
            return result.text
        } catch {
            ClientFailureDiagnostics.log(error, operation: "EntityAPIClient.assistDraft")
            errorMessage = error.localizedDescription
            return nil
        }
    }

    // 创建页统一辅助填写：一次生成全部结构化字段，只返回草稿，不创建实体。
    func assistFormDraft(
        formType: AssistFormType,
        prompt: String,
        currentValues: [String: String],
        cwd: String? = nil,
        roleId: String? = nil
    ) async -> AssistFormDraft? {
        var request = URLRequest(url: baseURL.appending(path: "assist/form-draft"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        var body: [String: Any] = [
            "formType": formType.rawValue,
            "prompt": prompt,
            "currentValues": currentValues
        ]
        if let cwd, !cwd.isEmpty { body["cwd"] = cwd }
        if let roleId, !roleId.isEmpty { body["agentId"] = roleId }
        request.httpBody = try? JSONSerialization.data(withJSONObject: body)
        do {
            let (data, response) = try await URLSession.shared.data(for: request)
            if let http = response as? HTTPURLResponse, http.statusCode >= 400 {
                let envelope = try? decoder.decode(EntityErrorEnvelope.self, from: data)
                errorMessage = envelope?.error ?? "表单生成失败（HTTP \(http.statusCode)）"
                return nil
            }
            let result = try decoder.decode(AssistFormDraft.self, from: data)
            guard result.formType == formType.rawValue else {
                errorMessage = "生成结果的表单类型不匹配。"
                return nil
            }
            errorMessage = nil
            return result
        } catch {
            ClientFailureDiagnostics.log(error, operation: "EntityAPIClient.assistFormDraft")
            errorMessage = error.localizedDescription
            return nil
        }
    }

    // 助手对话：POST /assistant/chat { content, sessionId? } → 返回消息列表
    func assistantChat(_ content: String, sessionId: String? = nil) async -> [AssistantMessage] {
        var request = URLRequest(url: baseURL.appending(path: "assistant/chat"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let body: [String: Any] = ["content": content, "sessionId": sessionId as Any]
        request.httpBody = try? JSONSerialization.data(withJSONObject: body)

        do {
            let (data, _) = try await URLSession.shared.data(for: request)
            return try decoder.decode(AssistantChatResponse.self, from: data).messages
        } catch {
            ClientFailureDiagnostics.log(error, operation: "EntityAPIClient.assistantChat")
            errorMessage = error.localizedDescription
            return [AssistantMessage(role: "assistant", content: "抱歉，请求失败：\(error.localizedDescription)")]
        }
    }

    // The local result includes the existing full project, including on legacy hosts.
    @discardableResult
    func createProject(_ input: DesktopProjectCreation) async -> Project? {
        var request = URLRequest(url: baseURL.appending(path: "projects"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(ClientCreationReceipt.accept, forHTTPHeaderField: "Accept")
        do { request.httpBody = try JSONEncoder().encode(input) }
        catch { errorMessage = error.localizedDescription; return nil }
        if let result = await performEntityMutation(request, as: ClientCreatedProject<Project>.self) {
            await refreshProjects()
            return result.project
        }
        return nil
    }

    @discardableResult
    func setProjectAvatar(projectId: String, sourcePath: String) async -> Project? {
        await patchProjectAvatar(projectId: projectId, body: ["avatarPath": sourcePath])
    }

    @discardableResult
    func clearProjectAvatar(projectId: String) async -> Project? {
        await patchProjectAvatar(projectId: projectId, body: ["avatarPath": NSNull()])
    }

    private func patchProjectAvatar(projectId: String, body: [String: Any]) async -> Project? {
        var request = URLRequest(url: baseURL.appending(path: "projects/\(projectId)"))
        request.httpMethod = "PATCH"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try? JSONSerialization.data(withJSONObject: body)
        if let project = await performEntityMutation(request, as: Project.self) {
            await refreshProjects()
            return project
        }
        return nil
    }

    // 手动注册一个 Git 仓库：POST /repositories/detect { dirPath } → { repository }
    @discardableResult
    func registerRepository(path: String, initializeIfNeeded: Bool = false) async -> RepositoryRegistrationResult {
        var request = URLRequest(url: baseURL.appending(path: "repositories/detect"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try? JSONSerialization.data(withJSONObject: [
            "dirPath": path,
            "initializeIfNeeded": initializeIfNeeded
        ])
        do {
            let (data, response) = try await URLSession.shared.data(for: request)
            if let http = response as? HTTPURLResponse, http.statusCode >= 400 {
                let envelope = try? decoder.decode(EntityErrorEnvelope.self, from: data)
                let message = envelope?.error ?? "添加仓库失败（HTTP \(http.statusCode)）"
                errorMessage = message
                if envelope?.code == "NOT_A_GIT_REPOSITORY" { return .notGitRepository }
                return .failure(message)
            }
            let repository = try decoder.decode(RepositoryDetectEnvelope.self, from: data).repository
            await refreshRepositories()
            errorMessage = nil
            return .success(repository)
        } catch {
            ClientFailureDiagnostics.log(error, operation: "EntityAPIClient.registerRepository")
            errorMessage = error.localizedDescription
            return .failure(error.localizedDescription)
        }
    }

    /// 注册普通文件夹 Workspace；Git 是可选能力，不是 Project 的前置条件。
    @discardableResult
    func registerWorkspace(path: String, initializeGit: Bool = false) async -> WorkspaceRegistrationResult {
        var request = URLRequest(url: baseURL.appending(path: "workspaces/detect"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try? JSONSerialization.data(withJSONObject: [
            "dirPath": path,
            "initializeGit": initializeGit
        ])
        do {
            let (data, response) = try await URLSession.shared.data(for: request)
            if let http = response as? HTTPURLResponse, http.statusCode >= 400 {
                let envelope = try? decoder.decode(EntityErrorEnvelope.self, from: data)
                let message = envelope?.error ?? "添加 Workspace 失败（HTTP \(http.statusCode)）"
                errorMessage = message
                return .failure(message)
            }
            let registration = try decoder.decode(WorkspaceRegistrationEnvelope.self, from: data)
            await refreshWorkspaces()
            await refreshRepositories()
            errorMessage = nil
            return .success(registration)
        } catch {
            ClientFailureDiagnostics.log(error, operation: "EntityAPIClient.registerWorkspace")
            errorMessage = error.localizedDescription
            return .failure(error.localizedDescription)
        }
    }

    // 创建 Agent 资源包：Provider 由实际 Session 选择。
    @discardableResult
    func createRole(name: String, description: String? = nil,
                     systemPrompt: String? = nil, capabilities: [String] = [],
                     skillIds: [String] = [], workDir: String? = nil, avatarPath: String? = nil,
                     idempotencyKey: String = UUID().uuidString) async -> Role? {
        var request = URLRequest(url: baseURL.appending(path: "agents"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(idempotencyKey, forHTTPHeaderField: "Idempotency-Key")
        request.setValue(UUID().uuidString, forHTTPHeaderField: "X-Request-ID")
        request.setValue(CorptieInstallationIdentity.id(), forHTTPHeaderField: "X-Corptie-Device-ID")
        var body: [String: Any] = ["name": name]
        if let description, !description.isEmpty { body["description"] = description }
        if let systemPrompt { body["systemPrompt"] = systemPrompt }
        if !capabilities.isEmpty { body["capabilities"] = capabilities }
        if !skillIds.isEmpty { body["skillIds"] = skillIds }
        if let workDir, !workDir.isEmpty { body["workDir"] = workDir }
        if let avatarPath { body["avatarPath"] = avatarPath }
        request.httpBody = try? JSONSerialization.data(withJSONObject: body)
        do {
            let (data, response) = try await URLSession.shared.data(for: request)
            if let http = response as? HTTPURLResponse, http.statusCode >= 400 {
                let envelope = try? decoder.decode(EntityErrorEnvelope.self, from: data)
                errorMessage = envelope?.error ?? "保存角色失败（HTTP \(http.statusCode)）"
                return nil
            }
            let agent = try decoder.decode(RoleCreateEnvelope.self, from: data).agent
            await refreshRoles()
            return agent
        } catch {
            ClientFailureDiagnostics.log(error, operation: "EntityAPIClient.createRole")
            errorMessage = error.localizedDescription
            return nil
        }
    }

    // 更新 Agent：PATCH /agents/:id → { agent }
    @discardableResult
    func updateRole(roleId: String, name: String? = nil, description: String? = nil,
                     systemPrompt: String? = nil, skillIds: [String]? = nil,
                     workDir: String? = nil) async -> Role? {
        var request = URLRequest(url: baseURL.appending(path: "agents/\(roleId)"))
        request.httpMethod = "PATCH"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        var body: [String: Any] = [:]
        if let name { body["name"] = name }
        if let description { body["description"] = description }
        if let systemPrompt { body["systemPrompt"] = systemPrompt }
        if let skillIds { body["skillIds"] = skillIds }
        if let workDir { body["workDir"] = workDir }
        request.httpBody = try? JSONSerialization.data(withJSONObject: body)
        do {
            let (data, response) = try await URLSession.shared.data(for: request)
            if let http = response as? HTTPURLResponse, http.statusCode >= 400 {
                let envelope = try? decoder.decode(EntityErrorEnvelope.self, from: data)
                errorMessage = envelope?.error ?? "保存角色失败（HTTP \(http.statusCode)）"
                return nil
            }
            let agent = try decoder.decode(RoleCreateEnvelope.self, from: data).agent
            await refreshRoles()
            return agent
        } catch {
            ClientFailureDiagnostics.log(error, operation: "EntityAPIClient.updateRole")
            errorMessage = error.localizedDescription
            return nil
        }
    }

    // 删除 Agent：DELETE /agents/:id → { ok }
    func deleteRole(roleId: String) async -> Bool {
        var request = URLRequest(url: baseURL.appending(path: "agents/\(roleId)"))
        request.httpMethod = "DELETE"
        do {
            _ = try await URLSession.shared.data(for: request)
            await refreshRoles()
            return true
        } catch {
            ClientFailureDiagnostics.log(error, operation: "EntityAPIClient.deleteRole")
            errorMessage = error.localizedDescription
            return false
        }
    }

    // 设置 Agent 头像：PATCH /agents/:id { avatarPath: 源文件路径 } → { agent }
    @discardableResult
    func setRoleAvatar(roleId: String, sourcePath: String) async -> Role? {
        await patchRoleAvatar(roleId: roleId, body: ["avatarPath": sourcePath])
    }

    // 清除 Agent 头像：PATCH /agents/:id { avatarPath: null } → { agent }
    @discardableResult
    func clearRoleAvatar(roleId: String) async -> Role? {
        await patchRoleAvatar(roleId: roleId, body: ["avatarPath": NSNull()])
    }

    private func patchRoleAvatar(roleId: String, body: [String: Any]) async -> Role? {
        var request = URLRequest(url: baseURL.appending(path: "agents/\(roleId)"))
        request.httpMethod = "PATCH"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try? JSONSerialization.data(withJSONObject: body)
        do {
            let (data, response) = try await URLSession.shared.data(for: request)
            if let http = response as? HTTPURLResponse, http.statusCode >= 400 {
                let envelope = try? decoder.decode(EntityErrorEnvelope.self, from: data)
                errorMessage = envelope?.error ?? "保存角色头像失败（HTTP \(http.statusCode)）"
                return nil
            }
            let agent = try decoder.decode(RoleCreateEnvelope.self, from: data).agent
            await refreshRoles()
            return agent
        } catch {
            ClientFailureDiagnostics.log(error, operation: "EntityAPIClient.patchRoleAvatar")
            errorMessage = error.localizedDescription
            return nil
        }
    }

    func discoverSkills(sourceType: String, source: String) async -> SkillDiscoveryEnvelope? {
        var request = URLRequest(url: baseURL.appending(path: "skills/discover"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try? JSONSerialization.data(withJSONObject: [
            "sourceType": sourceType,
            "source": source,
            "assist": true
        ])
        do {
            let (data, response) = try await URLSession.shared.data(for: request)
            if let http = response as? HTTPURLResponse, http.statusCode >= 400 {
                let envelope = try? decoder.decode(EntityErrorEnvelope.self, from: data)
                errorMessage = envelope?.error ?? "发现 Skill 失败（HTTP \(http.statusCode)）"
                return nil
            }
            let result = try decoder.decode(SkillDiscoveryEnvelope.self, from: data)
            errorMessage = nil
            return result
        } catch {
            ClientFailureDiagnostics.log(error, operation: "EntityAPIClient.discoverSkills")
            errorMessage = error.localizedDescription
            return nil
        }
    }

    // 登记一个精确 Skill：sourceSubpath 指向包含 SKILL.md 的具体相对目录。
    @discardableResult
    func registerSkill(
        name: String?,
        description: String?,
        sourceType: String,
        source: String,
        sourceSubpath: String? = nil,
        requestID: String = UUID().uuidString,
        onAccepted: ((String) -> Void)? = nil
    ) async -> Skill? {
        var request = URLRequest(url: baseURL.appending(path: "skills"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        var body: [String: Any] = ["sourceType": sourceType, "source": source, "assist": true,
                                   "async": true, "requestId": requestID]
        if let name, !name.isEmpty { body["name"] = name }
        if let description, !description.isEmpty { body["description"] = description }
        if let sourceSubpath { body["sourceSubpath"] = sourceSubpath }
        request.httpBody = try? JSONSerialization.data(withJSONObject: body)
        do {
            let (data, response) = try await URLSession.shared.data(for: request)
            if let http = response as? HTTPURLResponse, http.statusCode >= 400 {
                let envelope = try? decoder.decode(EntityErrorEnvelope.self, from: data)
                errorMessage = envelope?.error ?? "登记 Skill 失败（HTTP \(http.statusCode)）"
                return nil
            }
            var skillData = data
            if (response as? HTTPURLResponse)?.statusCode == 202 {
                var operation = try decoder.decode(ClientSkillInstallEnvelope.self, from: data).operation
                onAccepted?(operation.operationId)
                // Bounded observation only. The server owns the operation and
                // keeps its receipt even if this task or window goes away.
                for _ in 0..<120 {
                    if operation.isTerminal { break }
                    try await Task.sleep(for: .seconds(2))
                    let (receiptData, receiptResponse) = try await URLSession.shared.data(from:
                        baseURL.appending(path: "skills/install-operations/\(operation.operationId)"))
                    guard (receiptResponse as? HTTPURLResponse)?.statusCode == 200 else {
                        throw URLError(.badServerResponse)
                    }
                    operation = try decoder.decode(ClientSkillInstallEnvelope.self, from: receiptData).operation
                }
                guard operation.succeeded, let skillID = operation.skillId else {
                    errorMessage = operation.isTerminal
                        ? "安装未完成：\(operation.errorCode ?? operation.status)。操作 ID：\(operation.operationId)"
                        : "后台安装仍在进行，请通过操作 ID 查询：\(operation.operationId)"
                    OperationNotificationManager.shared.complete(OperationNotificationEvent(
                        id: "skill-install:\(operation.operationId):\(operation.status)", category: .environment,
                        outcome: operation.isTerminal ? .attention : .unconfirmed,
                        name: "Skill 安装", summary: errorMessage ?? ""))
                    return nil
                }
                let (installedData, installedResponse) = try await URLSession.shared.data(from:
                    baseURL.appending(path: "skills/\(skillID)"))
                guard (installedResponse as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.badServerResponse) }
                skillData = installedData
                OperationNotificationManager.shared.complete(OperationNotificationEvent(
                    id: "skill-install:\(operation.operationId):succeeded", category: .environment,
                    outcome: .succeeded, name: "Skill 安装", summary: name ?? "Skill 已完成托管安装"))
            }
            let skill = try decoder.decode(SkillEnvelope.self, from: skillData).skill
            errorMessage = nil
            await refreshSkills()
            return skill
        } catch {
            ClientFailureDiagnostics.log(error, operation: "EntityAPIClient.registerSkill")
            errorMessage = error.localizedDescription
            return nil
        }
    }

    func skillDeletionImpact(skillId: String) async -> SkillDeletionImpact? {
        do {
            let impact = try await skillDeletionHTTPClient.impact(skillId: skillId)
            errorMessage = nil
            return impact
        } catch {
            ClientFailureDiagnostics.log(error, operation: "EntityAPIClient.skillDeletionImpact")
            errorMessage = error.localizedDescription
            return nil
        }
    }

    // 删除登记：只有 HTTP 成功且响应明确为 completed 才视为成功。
    func deleteSkill(skillId: String) async -> Bool {
        do {
            _ = try await skillDeletionHTTPClient.delete(skillId: skillId)
            await AppStateSyncController.shared.refreshSnapshot()
            if let syncError = appState.syncError {
                throw EntityLaunchError(message: syncError, code: "STATE_SYNC_FAILED")
            }
            errorMessage = nil
            return true
        } catch {
            ClientFailureDiagnostics.log(error, operation: "EntityAPIClient.deleteSkill")
            errorMessage = error.localizedDescription
            return false
        }
    }

    private struct FailureMessage: Decodable { let message: String }

    private func performEntityMutation<T: Decodable>(_ request: URLRequest, as type: T.Type) async -> T? {
        do {
            let (data, response) = try await URLSession.shared.data(for: request)
            if let http = response as? HTTPURLResponse, http.statusCode >= 400 {
                let envelope = try? decoder.decode(EntityErrorEnvelope.self, from: data)
                if request.httpMethod == "POST", request.url?.lastPathComponent == "tasks",
                   let fields = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                   fields["taskId"] is String {
                    await AppStateSyncController.shared.refreshSnapshot()
                    errorMessage = L10n("Task 已保存，但会话未启动。") + " "
                        + L10n("请从任务列表打开启动状态与恢复，不要重复创建。")
                    return nil
                }
                let failure = try? decoder.decode(FailureMessage.self, from: data)
                errorMessage = envelope?.displayMessage ?? failure?.message ?? "操作失败（HTTP \(http.statusCode)）"
                return nil
            }
            let value = try decoder.decode(type, from: data)
            // Apply a successful CorptieTask mutation before the follow-up snapshot.
            // This is the command's read-your-write boundary: a bind-then-start
            // action in the same UI turn must not keep using the stale nil binding.
            if let task = value as? CorptieTask {
                appState.acceptCorptieTask(task)
            }
            await AppStateSyncController.shared.refreshSnapshot()
            errorMessage = nil
            return value
        } catch {
            ClientFailureDiagnostics.log(error, operation: "EntityAPIClient.performEntityMutation")
            errorMessage = error.localizedDescription
            return nil
        }
    }
}

// POST /agents 响应 envelope
private struct RoleCreateEnvelope: Decodable {
    let agent: Role
}

// POST /assist/draft 响应
private struct AssistDraftResponse: Decodable {
    let text: String
    let providerId: String?
}

private struct AcceptanceAssessmentRequest: Encodable {
    let sourceSessionId: String
    let results: [CorptieTaskAcceptanceResult]
}
