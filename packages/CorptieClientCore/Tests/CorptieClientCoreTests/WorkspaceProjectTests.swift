import Foundation
import Testing
@testable import CorptieClientCore

struct WorkspaceProjectTests {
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

    @Test func projectTaskRequiresMatchingReceiptAndLogicalOwner() async throws {
        let intent = ClientTaskCreation(requestId: "request01", projectId: "work:a", title: "First",
            mainRoleId: "role", providerId: "engine")
        for (source, project, owner) in [("session:wrong", "work:a", "logical:x"),
                                         ("", "work:b", "logical:x"), ("", "work:a", "task:x")] {
            let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!),
                data: { request in
                    let json = """
                    {"schemaVersion":1,"requestId":"request01","kind":"create_task","sessionId":"\(source)",
                     "status":"completed","updatedAt":"now","taskResult":{"taskId":"task:x","sessionId":"session:x",
                     "logicalSessionId":"\(owner)","projectId":"\(project)"}}
                    """
                    return (Data(json.utf8), HTTPURLResponse(url: request.url!, statusCode: 202, httpVersion: nil, headerFields: nil)!)
                }, bytes: { _ in throw ClientConnectionError.invalidResponse })
            await #expect(throws: (any Error).self) {
                try await ClientSessionAPI(transport: transport).createProjectTask(intent)
            }
        }
    }
}
