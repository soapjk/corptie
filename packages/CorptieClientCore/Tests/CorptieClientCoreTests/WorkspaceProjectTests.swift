import Foundation
import Testing
@testable import CorptieClientCore

struct WorkspaceProjectTests {
    @Test func pairedAccountAndContextUseOnlyTheAdvertisedRoute() throws {
        let data = Data(#"""
        {"schemaVersion":1,"sessionId":"session:remote","route":{"providerId":"engine","modelId":"m"},
         "account":{"available":true,"provider":"engine","model":"m","rateLimits":{"primary":{"usedPercent":37}},
           "rateLimitResetCredits":{"availableCount":1,"credits":[{"id":"credit","status":"available","expiresAt":2000000000}]}},
         "context":{"usedTokens":25,"contextWindow":100,"usedPercent":25}}
        """#.utf8)
        let usage = try #require(try JSONDecoder().decode(ClientSessionUsage.self, from: data).hostSessionUsage)
        #expect(usage.account.rateLimits?.primary?.usedPercent == 37)
        #expect(usage.account.rateLimitResetCredits?.credits?.first?.id == "credit")
        #expect(usage.matching(provider: "engine", model: "m")?.context?.usedTokens == 25)
        #expect(usage.matching(provider: "other", model: "m") == nil)
    }

    @Test func workspaceComposerRejectsAnotherSessionBindingOrProviderAndNeverUsesLoopback() async throws {
        let host = ClientSharedHost(hostId: UUID(), name: "Host", scope: "workspace", principalId: UUID())
        let base = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!),
            data: { request in
                #expect(request.url?.path.hasSuffix("/api/client/v1/sessions/logical:one/composer") == true)
                #expect(request.value(forHTTPHeaderField: "X-Corptie-Host-Principal") == host.principalId?.uuidString.lowercased())
                let body = #"{"schemaVersion":1,"sessionId":"session:one","providerId":"first","routingVersion":4,"models":[],"switchModel":{"available":true},"switchReasoning":{"available":false}}"#
                return (Data(body.utf8), HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
            }, bytes: { _ in throw ClientConnectionError.invalidResponse })
        let api = ClientSessionAPI(transport: try base.workspaceTransport(to: host))
        for (session, provider, version) in [("session:other", "first", 4), ("session:one", "other", 4), ("session:one", "first", 3)] {
            await #expect(throws: ClientConnectionError.self) {
                try await api.workspaceComposer(owner: "logical:one", sessionID: session, provider: provider, version: version)
            }
        }
        await #expect(throws: ClientConnectionError.self) {
            try await ClientSessionAPI(transport: base).workspaceComposer(owner: "logical:one", sessionID: "session:one",
                provider: "first", version: 4)
        }
    }

    @Test func olderHostsDoNotImplyModeOrPermissionAccess() throws {
        let data = Data(#"{"schemaVersion":1,"sessionId":"session:one","logicalSessionId":"logical:one","providerId":"old","readMessages":true,"send":{"available":true},"stop":{"available":false}}"#.utf8)
        let capabilities = try JSONDecoder().decode(ClientSessionCapabilities.self, from: data)
        #expect(capabilities.workspace == nil)
        #expect(ClientSessionSuperMode(capabilities: capabilities) == nil)
    }

    @Test func usageNeverShowsThePreviousProviderAsTheActiveAccount() {
        let usage = ClientSessionUsage(sessionId: "s",
            route: .init(providerId: "current", modelId: "active", bindingId: nil, routingVersion: nil),
            context: .init(usedTokens: 4, contextWindow: 10, remainingTokens: 6, usedPercent: 40),
            account: .init(available: true, provider: "old", model: "old", rateLimits: nil,
                           rateLimitsByLimitId: nil), accountFresh: true)
        #expect(usage.hostSessionUsage?.account.provider == "current")
        #expect(usage.hostSessionUsage?.accountFresh == false)
        #expect(usage.hostSessionUsage?.context?.usedTokens == 4)
    }

    @Test func displayIDsRequireAnExactHostAndGrant() throws {
        let host = UUID(), principal = UUID()
        let scope = ClientWorkspaceScope(hostID: host, principalID: principal)
        let id = scope.scopedID("logical:1")
        #expect(ClientWorkspaceScope.parse(id)?.scope == scope)
        #expect(try scope.resourceID(id) == "logical:1")
        for other in [ClientWorkspaceScope(hostID: host, principalID: UUID()),
                      ClientWorkspaceScope(hostID: UUID(), principalID: principal)] {
            #expect(throws: ClientConnectionError.self) { try other.resourceID(id) }
        }
        #expect(throws: ClientConnectionError.self) { try scope.resourceID("logical:1") }
        #expect(ClientWorkspaceScope.parse("workspace:bad") == nil)
    }

    @Test func childCreationUsesLogicalParentOnBothDeviceRoutes() async throws {
        let host = ClientSharedHost(hostId: UUID(), name: "Linux", scope: "workspace", principalId: UUID())
        for relay in [false, true] {
            let base = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!),
                data: { request in
                    let prefix = relay ? "/client/v1/hosts/\(host.id.uuidString.lowercased())/api" : ""
                    #expect(request.url?.path == prefix + "/client/v1/projects/work:a/worker-sessions")
                    let principal = relay ? host.principalId?.uuidString.lowercased() : nil
                    #expect(request.value(forHTTPHeaderField: "X-Corptie-Host-Principal") == principal)
                    let data = try #require(request.httpBody)
                    let body = try JSONDecoder().decode([String: String].self, from: data)
                    #expect(body["parentLogicalSessionId"] == "logical:parent")
                    #expect(body["parentWorkerSessionId"] == nil && body["parentTaskId"] == nil)
                    #expect(body["projectId"] == "work:a" && body["mainAgentId"] == "role")
                    let receipt = """
                    {"schemaVersion":1,"requestId":"request01","kind":"create_worker_session","sessionId":"",
                     "status":"completed","updatedAt":"now","workerSessionResult":{"workerSessionId":"logical:new",
                     "sessionId":"session:new","logicalSessionId":"logical:new","projectId":"work:a"}}
                    """
                    return (Data(receipt.utf8), HTTPURLResponse(url: request.url!, statusCode: 202, httpVersion: nil, headerFields: nil)!)
                }, bytes: { _ in throw ClientConnectionError.invalidResponse })
            let api = ClientSessionAPI(transport: relay ? try base.workspaceTransport(to: host) : base)
            var intent = ClientWorkerSessionCreation(requestId: "request01", projectId: "work:a", title: "Child",
                mainRoleId: "role", providerId: "engine")
            intent.parentWorkerSessionId = "logical:parent"
            let receipt = try await api.createProjectWorkerSession(intent)
            #expect(receipt.completedWorkerSession(in: "work:a")?.deliverySessionID == "logical:new")
            intent.parentWorkerSessionId = "task:archived"
            await #expect(throws: ClientServiceFailure.self) { try await api.createProjectWorkerSession(intent) }
        }
    }

    @Test func projectTaskRequiresMatchingReceiptAndLogicalOwner() async throws {
        let intent = ClientWorkerSessionCreation(requestId: "request01", projectId: "work:a", title: "First",
            mainRoleId: "role", providerId: "engine")
        for (source, project, owner) in [("session:wrong", "work:a", "logical:x"),
                                         ("", "work:b", "logical:x"), ("", "work:a", "task:x")] {
            let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!),
                data: { request in
                    let json = """
                    {"schemaVersion":1,"requestId":"request01","kind":"create_task","sessionId":"\(source)",
                     "status":"completed","updatedAt":"now","taskResult":{"workerSessionId":"\(owner)","sessionId":"session:x",
                     "logicalSessionId":"\(owner)","projectId":"\(project)"}}
                    """
                    return (Data(json.utf8), HTTPURLResponse(url: request.url!, statusCode: 202, httpVersion: nil, headerFields: nil)!)
                }, bytes: { _ in throw ClientConnectionError.invalidResponse })
            await #expect(throws: (any Error).self) {
                try await ClientSessionAPI(transport: transport).createProjectWorkerSession(intent)
            }
        }
    }
}
