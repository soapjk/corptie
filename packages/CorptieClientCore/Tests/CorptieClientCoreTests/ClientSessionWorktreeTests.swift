import Foundation
import Testing
@testable import CorptieClientCore

struct ClientSessionWorktreeTests {
    @Test func worktreeTargetsUseTheMaintenanceBaselineOrImmediateParent() throws {
        func detail(role: String, comparison: String, name: String) throws -> ClientSessionWorktreeDetail {
            let body = """
            {"attached":true,"projectId":"project","repositoryId":"repo","mainBranch":"main","mainWorktreeId":"main-tree",
             "maintenanceBranch":"release/2","worktree":{"worktreeId":"task-tree","path":"/tree","isMain":false,
             "availability":"available","dirty":false,"changedFiles":[],"conflictFiles":[],
             "hierarchy":{"version":1,"role":"\(role)","workerSessionId":"a","rootWorkerSessionId":"r","parentWorktreeId":"parent-tree",
               "hierarchyRevision":2,"bindingRevision":3,"childCount":0,
               "comparison":{"kind":"main","worktreeId":"\(comparison)","branchName":"\(name)"},
               "actions":{"createChild":{"available":true},"mergeChildren":{"available":true},"syncChildren":{"available":true},
               "mergeToParent":{"available":true},"syncFromParent":{"available":true},"syncFromMain":{"available":true},
               "promoteToMain":{"available":true}}}}}
            """
            return try JSONDecoder().decode(ClientSessionWorktreeDetail.self, from: Data(body.utf8))
        }
        let parent = try detail(role: "parent", comparison: "release-tree", name: "release/2")
        #expect(parent.targetBranch == "release/2")
        let root = try #require(parent.worktree?.hierarchy)
        #expect(root.integrationTarget(for: "sync_main", worktreeID: "task-tree") == "release-tree")
        #expect(root.integrationTarget(for: "promote_parent", worktreeID: "task-tree") == "release-tree")
        let sync = try ClientWorktreePlanRequest.hierarchy(root, action: "sync_main", receiptID: nil,
            worktreeID: "task-tree") { _ in [] }
        #expect(sync.targetWorktreeId == "release-tree")
        #expect(sync.sourceWorktreeIds == ["task-tree"])
        #expect(sync.operationType == .synchronize && sync.syncStrategy == "merge")
        let child = try detail(role: "child", comparison: "parent-tree", name: "parent-task")
        #expect(child.targetBranch == "parent-task")
        let hierarchy = try #require(child.worktree?.hierarchy)
        #expect(hierarchy.integrationTarget(for: "merge_children", worktreeID: "child-tree") == "parent-tree")
        #expect(hierarchy.integrationTarget(for: "sync_children", worktreeID: "child-tree") == "parent-tree")
        #expect(hierarchy.integrationTarget(for: "merge_own_children", worktreeID: "child-tree") == "child-tree")
        #expect(hierarchy.integrationTarget(for: "promote_parent", worktreeID: "child-tree") == nil)
        let delivery = try ClientWorktreePlanRequest.hierarchy(hierarchy, action: "merge_children", receiptID: "receipt",
            worktreeID: "child-tree") { _ in ["sibling"] }
        #expect(delivery.targetWorktreeId == "parent-tree")
        #expect(delivery.sourceWorktreeIds == ["child-tree"])
        #expect(delivery.taskScope?.acceptanceReceiptId == "receipt")
        let own = try ClientWorktreePlanRequest.hierarchy(hierarchy, action: "merge_own_children", receiptID: nil,
            worktreeID: "child-tree") { $0 == "a" ? ["grandchild"] : [] }
        #expect(own.targetWorktreeId == "child-tree")
        #expect(own.sourceWorktreeIds == ["grandchild"])
        #expect(own.taskScope?.rootWorkerSessionId == "a" && own.taskScope?.action == "merge_children")
        let stale = try detail(role: "child", comparison: "release-tree", name: "release/2")
        #expect(stale.worktree?.hierarchy?.integrationTarget(for: "merge_children", worktreeID: "child-tree") == nil)
        let changed = try #require(stale.worktree?.hierarchy)
        #expect(throws: ClientServiceFailure(statusCode: 409, code: "WORKTREE_BINDING_CHANGED")) {
            try ClientWorktreePlanRequest.hierarchy(changed, action: "merge_children", receiptID: nil,
                worktreeID: "child-tree") { _ in [] }
        }
        let old = try Self.detail()
        #expect(old.targetBranch == "develop")
    }

    @Test func nativeEditorPinnedWorktreeRejectsRebindingBeforePlanOrPreferenceMutationOnBothRoutes() async throws {
        let data = Data(#"{"attached":true,"repositoryId":"repo","mainWorktreeId":"main","worktree":{"worktreeId":"replacement","path":"/tree","isMain":false,"availability":"available","dirty":false,"changedFiles":[],"conflictFiles":[],"aheadOfMain":1,"behindMain":0}}"#.utf8)
        for route in [ClientSessionWorktreeAPI.Route.desktop, .pairedDevice] {
            let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1:1")!), data: { request in
                #expect(request.url!.path.hasSuffix("worktree-detail") || request.url!.path.hasSuffix("inspector/read"))
                return (data, HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
            }, bytes: { _ in throw ClientConnectionError.invalidResponse })
            let api = ClientSessionWorktreeAPI(transport: transport, route: route, expectedWorktreeID: "original")
            for operation in 0..<4 {
                do {
                    if operation == 0 { _ = try await api.detail(sessionID: "session") }
                    else if operation == 1 { _ = try await api.prepare(sessionID: "session", action: .merge) }
                    else if operation == 2 { try await api.setAutoFollow(sessionID: "session", worktreeID: "replacement", enabled: true) }
                    else {
                        _ = try await ClientSessionWorktreeAPI(transport: transport, route: route)
                            .prepare(sessionID: "session", action: .merge, expectedWorktreeID: "original")
                    }
                    Issue.record("Rebound native destination must reject")
                } catch let failure as ClientServiceFailure { #expect(failure.code == "WORKTREE_BINDING_CHANGED") }
            }
        }
    }
    @Test func absentPreferenceIsOffAndBothHostsUseExactBoundMutationRoutes() async throws {
        #expect(try Self.detail().autoFollow?.enabled != true)
        for route in [ClientSessionWorktreeAPI.Route.desktop, .pairedDevice] {
            let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1:1")!), data: { request in
                if let response = try Self.boundDetailResponse(for: request) { return response }
                #expect(request.httpMethod == "POST")
                let bodyData = try #require(request.httpBody)
                let body = try #require(try JSONSerialization.jsonObject(with: bodyData) as? [String: Any])
                let data: Data
                if request.url!.path.hasSuffix("worktree-auto-follow") {
                    #expect(request.url!.path == "/sessions/session/worktree-auto-follow")
                    #expect(body["enabled"] as? Bool == true)
                    #expect(body["expectedWorktreeId"] as? String == "tree")
                    data = Data(#"{"enabled":true,"status":"waiting"}"#.utf8)
                } else {
                    #expect(request.url!.path == "/client/v1/sessions/session/inspector/commands")
                    #expect(body["action"] as? String == "worktree.autoFollow")
                    let fields = body["fields"] as! [String: Any]
                    #expect(fields["enabled"] as? Bool == true)
                    #expect(fields["expectedWorktreeId"] as? String == "tree")
                    data = Data(#"{"schemaVersion":1,"requestId":"request","sessionId":"session","kind":"inspector:worktree.autoFollow","status":"completed","updatedAt":"now"}"#.utf8)
                }
                return (data, HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
            }, bytes: { _ in throw ClientConnectionError.invalidResponse })
            try await ClientSessionWorktreeAPI(transport: transport, route: route)
                .setAutoFollow(sessionID: "session", worktreeID: "tree", enabled: true)
        }
    }

    @Test func uncertainPairedPreferenceReceiptDoesNotClaimSuccess() async throws {
        let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1:1")!), data: { request in
            if let response = try Self.boundDetailResponse(for: request) { return response }
            #expect(request.url?.path == "/client/v1/sessions/session/inspector/commands")
            return (Data(#"{"schemaVersion":1,"requestId":"request","sessionId":"session","kind":"inspector:worktree.autoFollow","status":"unknown","errorCode":"INSPECTOR_OUTCOME_UNCERTAIN","updatedAt":"now"}"#.utf8),
             HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }, bytes: { _ in throw ClientConnectionError.invalidResponse })
        do {
            try await ClientSessionWorktreeAPI(transport: transport, route: .pairedDevice)
                .setAutoFollow(sessionID: "session", worktreeID: "tree", enabled: true)
            Issue.record("Unknown outcome must not be reported as success")
        } catch let error as ClientServiceFailure { #expect(error.code == "INSPECTOR_OUTCOME_UNCERTAIN") }
    }

    static func boundDetailResponse(for request: URLRequest) throws -> (Data, HTTPURLResponse)? {
        guard let url=request.url else { throw ClientConnectionError.invalidResponse }
        if url.path == "/sessions/session/worktree-detail" {
            #expect(request.httpMethod == "GET")
        } else if url.path == "/client/v1/sessions/session/inspector/read" {
            #expect(request.httpMethod == "POST")
            let bodyData=try #require(request.httpBody)
            let body=try #require(try JSONSerialization.jsonObject(with:bodyData) as? [String:Any])
            #expect(body["resource"] as? String == "session-worktree")
        } else { return nil }
        let data=Data(#"{"attached":true,"repositoryId":"repo","mainWorktreeId":"main","worktree":{"worktreeId":"tree","path":"/tree","isMain":false,"availability":"available","dirty":false,"changedFiles":[],"conflictFiles":[],"aheadOfMain":1,"behindMain":0}}"#.utf8)
        return (data,HTTPURLResponse(url:url,statusCode:200,httpVersion:nil,headerFields:nil)!)
    }
    static func detail(ahead: Int = 3, behind: Int = 0, dirty: Bool = false, blocker: String? = nil) throws -> ClientSessionWorktreeDetail {
        try JSONDecoder().decode(ClientSessionWorktreeDetail.self, from: Data("""
        {"attached":true,"repositoryId":"repo","mainWorktreeId":"main","mainBranch":"develop",
         "blockedReason":\(blocker.map { "\"\($0)\"" } ?? "null"),"worktree":{"worktreeId":"tree","path":"/tree","branchName":"feature",
         "isMain":false,"availability":"available","dirty":\(dirty),"changedFiles":[],"aheadOfMain":\(ahead),
         "behindMain":\(behind),"operationState":null,"conflictFiles":[]}}
        """.utf8))
    }
    @Test func branchRelationsExposeOnlySafeApplicableOperations() throws {
        #expect(try Self.detail().canPerform(.merge))
        #expect(try !Self.detail().canPerform(.synchronize))
        #expect(try !Self.detail(ahead: 0).canPerform(.merge))
        #expect(try Self.detail(ahead: 0, behind: 2).canPerform(.synchronize))
        #expect(try !Self.detail(behind: 2).canPerform(.merge))
        #expect(try Self.detail(behind: 2).canPerform(.synchronize))
        #expect(try !Self.detail(dirty: true).canPerform(.merge))
        for code in ["SESSION_BUSY", "UNCOMMITTED_CHANGES", "GIT_OPERATION_IN_PROGRESS", "DETACHED_HEAD", "WORKTREE_UNAVAILABLE", "WORKTREE_LOCKED", "MAIN_WORKTREE"] {
            #expect(try !Self.detail(blocker: code).canPerform(.merge))
            #expect(try !Self.detail(behind: 2, blocker: code).canPerform(.synchronize))
        }
    }
    @Test func unboundAndUnknownRelationsAreNotInterpretedAsAligned() throws {
        let empty = try JSONDecoder().decode(ClientSessionWorktreeDetail.self, from: Data(#"{"attached":false,"worktree":null}"#.utf8))
        #expect(!empty.canPerform(.merge)); #expect(!empty.canPerform(.synchronize))
    }
    @Test func bothRoutesKeepRebaseSourceAsCurrentTreeAndTargetAsMain() async throws {
        for route in [ClientSessionWorktreeAPI.Route.desktop, .pairedDevice] {
            let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1:1")!), data: { request in
                let path = request.url!.path
                let result: Data
                if path.hasSuffix("integration-plans") {
                    let body = try JSONSerialization.jsonObject(with: request.httpBody!) as! [String: Any]
                    #expect(body["operationType"] as? String == "one_way_sync")
                    #expect(body["sourceWorktreeIds"] as? [String] == ["tree"])
                    #expect(body["targetWorktreeId"] as? String == "main")
                    result = Data(#"{"job":{"id":"job","repositoryId":"repo","status":"awaiting_confirmation","phase":"plan","planFingerprint":"proof","createdAt":"now","updatedAt":"now","plan":{"repositoryId":"repo","operationType":"sync","mainWorktreeId":"main","mainPath":"/main","inventoryVersion":"1","mergeOrder":[],"blockingRisks":[],"items":[]},"progress":{"completed":0,"total":1,"fraction":0}}}"#.utf8)
                } else {
                    #expect(path == "/sessions/session/worktree-detail" || path == "/client/v1/sessions/session/inspector/read")
                    if path.hasSuffix("read") {
                        let body = try JSONSerialization.jsonObject(with: request.httpBody!) as! [String: Any]
                        #expect(body["resource"] as? String == "session-worktree")
                    }
                    result = Data(#"{"attached":true,"repositoryId":"repo","mainWorktreeId":"main","mainBranch":"develop","worktree":{"worktreeId":"tree","path":"/tree","branchName":"feature","isMain":false,"availability":"available","dirty":false,"changedFiles":[],"aheadOfMain":3,"behindMain":2,"conflictFiles":[]}}"#.utf8)
                }
                return (result, HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
            }, bytes: { _ in throw ClientConnectionError.invalidResponse })
            let api = ClientSessionWorktreeAPI(transport: transport, route: route)
            #expect(try await api.prepare(sessionID: "session", action: .synchronize).plan.operationType == "sync")
        }
    }
}
