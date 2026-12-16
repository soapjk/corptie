import Foundation
import Testing
@testable import CorptieClientCore

struct TaskHierarchyTests {
    @Test func waitingDeliveryKeepsThePrerequisiteAndCountsOutstandingChildren() throws {
        let data = Data(#"""
        {"version":1,"rootTaskId":"root","depth":0,"revision":3,"childCount":1,"completedChildCount":0,
         "activeChildCount":1,"reclamationBatch":{"completed":1,"total":3},
         "actions":{"createChild":{"available":true}},"acceptance":{"state":"not_recorded"},
         "pendingChildren":[{"id":"dispatch:next","title":"Migration","activity":{"phase":"delivery_dependency",
           "state":"waiting_dependency","reason":"wait","deliveryTarget":{"taskId":"child","logicalSessionId":"logical:child","title":"Login"}}}]}
        """#.utf8)
        let summary = try JSONDecoder().decode(TaskHierarchySummary.self, from: data)
        #expect(summary.disclosureSummary() == "2 项回收未完成")
        let waiting = try #require(summary.pendingChildren?.first?.activity)
        #expect(waiting.title == "等待前置交付")
        #expect(waiting.deliveryTarget?.logicalSessionId == "logical:child")
        #expect(waiting.sessionId == nil)
        #expect(ChildOutlineActivity(phase: "message_delivery", state: "waiting_dependency", reason: "").title == "交付等待消息核对")
        #expect(ChildOutlineActivity(phase: "startup_inspection", state: "blocked", reason: "").title == "工作区待核查")
    }

    @Test func outlineSeparatesQueuedReviewFromActiveReclamation() {
        let queued = ChildOutlineActivity(phase: "reclamation_request", state: "queued", reason: "")
        let active = ChildOutlineActivity(phase: "reclamation", state: "needs_review", reason: "")
        let failure = ChildOutlineActivity(phase: "reclamation", state: "blocked", reason: "REPOSITORY_BUSY")
        #expect(queued.title == "回收已排队")
        #expect(active.title == "回收中")
        #expect(failure.title == "回收受阻")
        #expect(Set([queued.symbol, active.symbol, failure.symbol]).count == 3)
    }

    @Test func deletionProcessDetailsDecodeWithoutConfusingOrphanAndZombie() throws {
        let data = Data(#"{"code":"TASK_BACKGROUND_WORK_RUNNING","message":"running","processes":[{"pid":123,"state":"waiting","orphaned":true,"processName":"node","executablePath":"/opt/node","workingDirectory":"/project","canStop":true}]}"#.utf8)
        let risk = try JSONDecoder().decode(ClientTaskDeletionPlan.Risk.self, from: data)
        #expect(risk.processes?.first?.state == "waiting")
        #expect(risk.processes?.first?.orphaned == true)
        #expect(risk.processes?.first?.executablePath == "/opt/node")
        let legacy = try JSONDecoder().decode(ClientTaskDeletionPlan.Risk.self, from: Data(#"{"code":"SESSION_BUSY","message":"busy"}"#.utf8))
        #expect(legacy.processes == nil)
    }

    @Test func backgroundDeletionOnlyResolvesProvenOwnership() {
        var options = ClientTaskDeletionOptions()
        #expect(!options.resolves("TASK_BACKGROUND_WORK_RUNNING"))
        options.stopRunning = true
        #expect(options.resolves("TASK_BACKGROUND_WORK_RUNNING"))
        #expect(!options.resolves("TASK_BACKGROUND_IDENTITY_UNPROVEN"))
        #expect(!options.resolves("TASK_DELETE_SCOPE_INVALID"))
    }
    @Test func childDeletionKeepsUnknownRisksAndAmbiguousTargetsBlocked() {
        #expect(TaskDeletionConfirmationPolicy.canForceDelete(riskCodes: ["NOT_DELIVERED_TO_PARENT", "UNTRACKED_FILES"], branchName: "task/child"))
        #expect(!TaskDeletionConfirmationPolicy.canForceDelete(riskCodes: ["FUTURE_RISK"], branchName: "task/child"))
        #expect(!TaskDeletionConfirmationPolicy.canForceDelete(riskCodes: ["NOT_DELIVERED_TO_PARENT"], branchName: nil))
        #expect(TaskDeletionConfirmationPolicy.isTaskLevelBlocker("SESSION_BUSY"))
        #expect(TaskDeletionConfirmationPolicy.isTaskLevelBlocker("ACTIVE_WORKTREE_INTEGRATION_JOB"))
        #expect(TaskDeletionConfirmationPolicy.isTaskLevelBlocker("UNKNOWN_BLOCKER"))
        #expect(!TaskDeletionConfirmationPolicy.isTaskLevelBlocker("MAIN_WORKTREE"))
    }
    @Test func gitCapabilityIsIndependentOfApprovalState() throws {
        let status = try JSONDecoder().decode(TaskIntegrationAcceptanceStatus.self,
            from: Data(#"{"state":"future_state","canPromote":true,"reason":null,"receiptId":null,"testedHeadOid":null}"#.utf8))
        #expect(status.mayPromote)
    }
    @Test func manualApprovalUsesUserEndpointsAndDoesNotCompleteTasksOrResumeJobs() async throws {
        for surface in [ClientTaskHierarchyAPI.Surface.local, .pairedDevice] {
            let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "https://unit-test.invalid")!), data: { request in
                let url = try #require(request.url)
                let prefix = surface == .local ? "" : "/client/v1"
                #expect(request.httpMethod == "POST")
                let data = try #require(request.httpBody)
                let body = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
                #expect(body["sourceSessionId"] == nil)
                #expect(body["actor"] == nil)
                let response: String
                if url.path.hasSuffix("intents") {
                    #expect(url.path == prefix + "/sessions/logical:p/integration-acceptance-intents")
                    #expect(body["expectedHierarchyRevision"] as? Int == 4)
                    #expect(body["expectedBindingRevision"] as? Int == 2)
                    response = #"{"intentId":"intent:one","confirmationToken":"test-only","expiresAt":"2099-01-01T00:00:00Z","snapshotId":"snapshot:one","parentTaskId":"task:p","parentLogicalSessionId":"logical:p","parentTaskTitle":"Parent","parentHeadOid":"abc","automatedVerification":"failed"}"#
                } else {
                    #expect(url.path == prefix + "/sessions/logical:p/integration-acceptance-confirmations")
                    #expect(body["confirmationToken"] as? String == "test-only")
                    #expect(body["acknowledgedAutomatedFailure"] as? Bool == true)
                    response = #"{"state":"passed","receiptId":"approval:one","testedHeadOid":null,"acceptedHeadOid":"abc","canPromote":true,"reason":null,"approvalSource":"manual_user","automatedVerification":"failed"}"#
                }
                return (Data(response.utf8), HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
            }, bytes: { _ in throw ClientConnectionError.invalidResponse })
            let api = ClientTaskHierarchyAPI(transport: transport, surface: surface)
            let intent = try await api.prepareManualAcceptance(logicalSessionID: "logical:p", requestID: "prepare_user_123", revision: 4, bindingRevision: 2)
            let status = try await api.confirmManualAcceptance(intent, requestID: "confirm_user_123", acknowledgedFailure: true)
            #expect(status.approvalSource == "manual_user")
            #expect(status.testedHeadOid == nil)
            #expect(status.automatedVerification == "failed")
        }
    }

    @Test func oldPayloadAndCreationStayCompatible() throws {
        let task = try JSONDecoder().decode(ClientTask.self, from: Data(#"{"id":"task:old","projectId":"project:w","title":"Old","lifecycleState":"todo","executionStatus":"idle","updatedAt":"now"}"#.utf8))
        #expect(task.parentTaskId == nil)
        #expect(task.hierarchy == nil)
        #expect(task.resourceVersion == nil)
        var creation = ClientTaskCreation(requestId: "request_1234", projectId: "project:w", title: "Child", mainRoleId: "agent:a", providerId: "neutral")
        let old = try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(creation)) as? [String: Any])
        #expect(old["parentTaskId"] == nil)
        #expect(old["expectedParentResourceVersion"] == nil)
        creation.parentTaskId = "task:parent"
        creation.parentLogicalSessionId = "logical:parent"
        let child = try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(creation)) as? [String: Any])
        #expect(child["parentTaskId"] == nil)
        #expect(child["parentLogicalSessionId"] as? String == "logical:parent")
        #expect(child["expectedParentResourceVersion"] == nil)
        let legacy = try JSONDecoder().decode(ClientTaskCreation.self, from: Data(#"{"requestId":"request_legacy","projectId":"project:w","title":"Child","mainAgentId":"agent:a","providerId":"neutral","parentTaskId":"task:parent","expectedParentResourceVersion":1}"#.utf8))
        #expect(legacy.parentTaskId == "task:parent")
        #expect(throws: ClientServiceFailure.self) { try JSONEncoder().encode(legacy) }
    }

    @Test func indexDeduplicatesAncestorsWithoutPromotingOrphansOrTraversingCycles() {
        typealias Node = TaskHierarchyIndex.Node
        let root = Node(id: "p", projectId: "w", parentTaskId: nil)
        let child = Node(id: "c", projectId: "w", parentTaskId: "p")
        let index = TaskHierarchyIndex(nodes: [child, child,
            Node(id: "orphan", projectId: "w", parentTaskId: "unloaded"),
            Node(id: "cross", projectId: "other", parentTaskId: "p"),
            Node(id: "grandchild", projectId: "w", parentTaskId: "c"),
            Node(id: "loop-a", projectId: "w", parentTaskId: "loop-b"),
            Node(id: "loop-b", projectId: "w", parentTaskId: "loop-a")], ancestors: [root, root])
        #expect(index.rootIDsByProject["w"] == ["p"])
        #expect(index.childrenByParentID["p"] == ["c"])
        #expect(index.unresolvedParentIDs == ["unloaded"])
        #expect(index.invalidNodeIDs == ["cross", "loop-a", "loop-b"])
    }

    @Test func multipleLevelsRespectEveryDisclosureAndExposeConstantTimeDepth() {
        typealias Node = TaskHierarchyIndex.Node
        let nodes = [Node(id: "root", projectId: "w", parentTaskId: nil),
                     Node(id: "child", projectId: "w", parentTaskId: "root"),
                     Node(id: "leaf", projectId: "w", parentTaskId: "child")]
        #expect(TaskHierarchyIndex.visibleOrder(nodes: nodes, expanded: ["root"]) == ["root", "child"])
        #expect(TaskHierarchyIndex.visibleOrder(nodes: nodes, expanded: ["root", "child"]) == ["root", "child", "leaf"])
        let index = TaskHierarchyIndex(nodes: nodes)
        #expect(index.depthByTaskID["leaf"] == 2)
        #expect(index.rootByTaskID["leaf"] == "root")
    }

    @Test func largeIndexPreservesStableServerOrder() {
        typealias Node = TaskHierarchyIndex.Node
        let roots = (0..<100).map { Node(id: "p\($0)", projectId: "w", parentTaskId: nil) }
        let children = (0..<10000).map { Node(id: "c\($0)", projectId: "w", parentTaskId: "p\($0 / 100)") }
        let index = TaskHierarchyIndex(nodes: roots + children)
        #expect(index.rootIDsByProject["w"] == roots.map(\.id))
        #expect(index.childrenByParentID["p99"]?.count == 100)
        #expect(index.childrenByParentID["p0"]?.first == "c0")
        #expect(index.invalidNodeIDs.isEmpty)
    }

    @Test func rebindingRejectsLateErrorsAndIsolatesParents() throws {
        var state = TaskChildrenState()
        func start(_ id: String, _ logical: String) throws -> TaskChildrenState.Request {
            let request = state.begin(id: id, project: "p", logicalID: logical, version: 1,
                                      more: false, force: false, contains: { _ in true })
            return try #require(request)
        }
        let old = try start("a", "logical:old")
        let next = try start("a", "logical:new")
        let other = try start("b", "logical:b")
        let failure = ClientServiceFailure(statusCode: 404, code: "SESSION_PARENT_UNAVAILABLE")
        state.fail(old, error: failure, fallback: "old")
        state.finish(old)
        #expect(state.isCurrent(next))
        #expect(state.errors.isEmpty)
        state.fail(other, error: failure, fallback: "")
        #expect(state.errors["b"]?.contains("父任务") == true)
        #expect(state.errors["a"] == nil)
        state.fail(next, error: ClientServiceFailure(statusCode: 409, code: failure.code), fallback: "")
        #expect(state.errors["a"]?.contains("层级") == true)
    }

    @Test func pageUsesExplicitSurfaceAndScope() async throws {
        for surface in [ClientTaskHierarchyAPI.Surface.local, .pairedDevice] {
            let endpoint = try BackendEndpoint(URL(string: "https://unit-test.invalid")!)
            let transport = BackendTransport(endpoint: endpoint, data: { request in
                let url = try #require(request.url)
                #expect(url.path == (surface == .local ? "/projects/project:w/session-hierarchy" : "/client/v1/projects/project:w/session-hierarchy"))
                let query = try #require(URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems)
                #expect(query.first(where: { $0.name == "parentLogicalSessionId" })?.value == "logical:p")
                #expect(query.first(where: { $0.name == "limit" })?.value == (surface == .local ? "100" : "50"))
                #expect(query.first(where: { $0.name == "q" })?.value == "中 文&x")
                let data = Data(#"{"schemaVersion":1,"scope":{"projectId":"project:w","mode":"search","parentLogicalSessionId":"logical:p","queryHash":"hash"},"tasks":[],"ancestors":[],"hasMore":false,"nextCursor":null}"#.utf8)
                return (data, HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
            }, bytes: { _ in throw ClientConnectionError.invalidResponse })
            let page = try await ClientTaskHierarchyAPI(transport: transport, surface: surface).page(projectID: "project:w", parentLogicalSessionID: "logical:p", query: "中 文&x", pageSize: surface == .local ? 100 : 50)
            #expect(page.scope.mode == "search")
            #expect(page.taskHierarchyCapabilities == nil)
        }
    }

    @Test func hierarchyRejectsRowsOutsideTheReviewedSessionAndWork() async throws {
        for surface in [ClientTaskHierarchyAPI.Surface.local, .pairedDevice] {
            for (project, parent, accepted) in [("work:p", "logical:p", true), ("work:q", "logical:p", false),
                                                ("work:p", "logical:c", false), ("work:p", "logical:q", false)] {
                let endpoint = try BackendEndpoint(URL(string: "https://unit-test.invalid")!)
                let transport = BackendTransport(endpoint: endpoint, data: { request in
                    let url = try #require(request.url)
                    let response = """
                    {"schemaVersion":1,"scope":{"projectId":"work:p","mode":"children","parentLogicalSessionId":"logical:p","queryHash":"hash"},
                    "tasks":[{"id":"logical:c","logicalSessionId":"logical:c","parentLogicalSessionId":"\(parent)","projectId":"\(project)",
                    "title":"Child","lifecycleState":"in_progress","executionStatus":"idle","updatedAt":"now"}],
                    "ancestors":[],"hasMore":false,"nextCursor":null}
                    """
                    return (Data(response.utf8), HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
                }, bytes: { _ in throw ClientConnectionError.invalidResponse })
                let api = ClientTaskHierarchyAPI(transport: transport, surface: surface)
                do {
                    let page = try await api.page(projectID: "work:p", parentLogicalSessionID: "logical:p")
                    #expect(accepted)
                    #expect(page.tasks.first?.logicalSessionId == "logical:c")
                } catch ClientConnectionError.invalidResponse {
                    #expect(!accepted)
                }
            }
        }
    }

    @Test func visibleOrderKeepsCollapsedRootsAndDeduplicatesExpandedChildren() {
        typealias Node = TaskHierarchyIndex.Node
        let parent = Node(id: "parent", projectId: "project", parentTaskId: nil)
        let child = Node(id: "child", projectId: "project", parentTaskId: "parent")
        let nodes = [child, parent, child, parent, Node(id: "orphan", projectId: "project", parentTaskId: "missing")]
        #expect(TaskHierarchyIndex.visibleOrder(nodes: nodes, expanded: []) == ["parent"])
        #expect(TaskHierarchyIndex.visibleOrder(nodes: nodes, expanded: ["parent"]) == ["parent", "child"])
    }

    @Test func scopePreservesTheReviewedDirectionAndReceipt() throws {
        let scope = TaskHierarchyScope(rootTaskId: "task:parent", action: "sync_children", revision: 8, bindingRevision: 2)
        let request = try ClientWorktreePlanRequest(operation: .synchronize, sources: ["worktree:child"], target: "worktree:parent", taskScope: scope, syncStrategy: "auto")
        let body = try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(request)) as? [String: Any])
        #expect(body["sourceWorktreeIds"] as? [String] == ["worktree:child"])
        #expect(body["targetWorktreeId"] as? String == "worktree:parent")
        #expect(body["syncStrategy"] as? String == "auto")
        let nested = try #require(body["taskScope"] as? [String: Any])
        #expect(nested["action"] as? String == "sync_children")
        #expect(nested["expectedHierarchyRevision"] as? Int == 8)
        #expect(nested["expectedBindingRevision"] as? Int == 2)
        let promotion = TaskHierarchyScope(rootTaskId: "task:parent", action: "promote_parent", revision: 8, bindingRevision: 2, receiptId: "receipt:tested")
        #expect(try JSONDecoder().decode(TaskHierarchyScope.self, from: JSONEncoder().encode(promotion)).acceptanceReceiptId == "receipt:tested")
    }

    @Test func snapshotAndAcceptanceUseExplicitLocalOrPairedRoutes() async throws {
        for surface in [ClientTaskHierarchyAPI.Surface.local, .pairedDevice] {
            let endpoint = try BackendEndpoint(URL(string: "https://unit-test.invalid")!)
            let transport = BackendTransport(endpoint: endpoint, data: { request in
                let url = try #require(request.url)
                let prefix = surface == .local ? "/sessions/logical:parent/" : "/client/v1/sessions/logical:parent/"
                let response: Data
                if request.httpMethod == "POST" {
                    #expect(url.path == prefix + "integration-snapshots")
                    let httpBody = try #require(request.httpBody)
                    let input = try #require(JSONSerialization.jsonObject(with: httpBody) as? [String: Any])
                    #expect(input["requestId"] as? String == "snapshot_request")
                    #expect(input["expectedHierarchyRevision"] as? Int == 8)
                    #expect(input["expectedBindingRevision"] as? Int == 2)
                    #expect(input["sourceSessionId"] == nil)
                    response = Data(#"{"snapshotId":"snapshot:one","parentHeadOid":"abc123","parentTaskId":"task:parent"}"#.utf8)
                } else {
                    #expect(url.path == prefix + "integration-acceptance")
                    response = Data(#"{"state":"passed","receiptId":"receipt:tested","testedHeadOid":"abc123","canPromote":false,"reason":"CHILDREN_NOT_INTEGRATED"}"#.utf8)
                }
                return (response, HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
            }, bytes: { _ in throw ClientConnectionError.invalidResponse })
            let api = ClientTaskHierarchyAPI(transport: transport, surface: surface)
            let snapshot = try await api.captureIntegrationSnapshot(logicalSessionID: "logical:parent", requestID: "snapshot_request", revision: 8, bindingRevision: 2)
            #expect(snapshot.parentHeadOid == "abc123")
            let status = try await api.acceptance(logicalSessionID: "logical:parent")
            #expect(status.state == "passed")
            #expect(!status.canPromote)
        }
    }
}
