import Foundation
import Testing
@testable import CorptieClientCore

struct ClientHostProviderAccountsTests {
    @Test func managementProjectionIsReadOnlyAndLoopbackOnly() async throws {
        func list(_ base: String) async throws -> [String: String] {
            let endpoint = try BackendEndpoint(URL(string: base)!)
            let transport = BackendTransport(endpoint: endpoint, data: { request in
                let url = try #require(request.url)
                #expect(url.host == "127.0.0.1")
                #expect(url.path == "/providers/example/accounts")
                #expect(request.httpMethod == "GET")
                #expect(request.httpBody == nil)
                let response = try #require(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil))
                return (Data(#"{"selectedAccountId":"a"}"#.utf8), response)
            }, bytes: { _ in throw URLError(.unsupportedURL) })
            return try await ClientHostProviderAccounts.list(transport: transport, provider: "example")
        }
        let local = try await list("http://127.0.0.1:4000")
        #expect(local["selectedAccountId"] == "a")
        await #expect(throws: ClientConnectionError.self) { try await list("https://host.example") }
    }

    @Test func importAndLoginPollingPreserveWireFields() async throws {
        let endpoint = try BackendEndpoint(URL(string: "http://127.0.0.1:4000")!)
        let cases: [(ClientProviderAccountAction, String)] = [
            (.discover, #"{"action":"discover"}"#),
            (.login(accountID: nil), #"{"action":"login"}"#),
            (.login(accountID: "a"), #"{"action":"login","accountId":"a"}"#),
            (.loginStatus("flow"), #"{"action":"loginStatus","loginId":"flow"}"#),
            (.cancelLogin("flow"), #"{"action":"cancelLogin","loginId":"flow"}"#),
            (.rename(accountID: "a", name: "work"), #"{"action":"rename","accountId":"a","name":"work"}"#),
            (.delete("a"), #"{"action":"delete","accountId":"a"}"#),
            (.importSource(kind: "file", path: "/fixture", accountID: "a"),
             #"{"action":"import","accountId":"a","source":{"kind":"file","path":"/fixture"}}"#)
        ]
        for (action, expected) in cases {
            let transport = BackendTransport(endpoint: endpoint, data: { request in
                let url = try #require(request.url)
                #expect(url.path == "/providers/example/accounts")
                #expect(request.httpMethod == "POST")
                let body = try #require(request.httpBody)
                let fields = try JSONSerialization.jsonObject(with: body) as? NSDictionary
                let expectedFields = try JSONSerialization.jsonObject(with: Data(expected.utf8)) as? NSDictionary
                #expect(fields == expectedFields)
                return (Data("true".utf8), try #require(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)))
            }, bytes: { _ in throw URLError(.unsupportedURL) })
            let accepted: Bool = try await ClientHostProviderAccounts.perform(transport: transport, provider: "example", action: action)
            #expect(accepted)
        }
    }
}

struct ClientHostSetupRequestTests {
    @Test func launchProjectionAndCheckUseTheirDeclaredRoutes() async throws {
        let endpoint = try BackendEndpoint(URL(string: "http://127.0.0.1:4000")!)
        let transport = BackendTransport(endpoint: endpoint, data: { request in
            let url = try #require(request.url)
            if request.httpMethod == "GET" {
                #expect(url.path == "/first-run")
                #expect(url.query == "view=launch")
                #expect(request.httpBody == nil)
            } else {
                #expect(request.httpMethod == "POST")
                #expect(url.path == "/first-run/check")
                let fields = try JSONSerialization.jsonObject(with: #require(request.httpBody)) as? [String: String]
                #expect(fields == ["providerId": "p", "path": "/example", "checkId": "attempt"])
            }
            return (Data("true".utf8), try #require(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)))
        }, bytes: { _ in throw URLError(.unsupportedURL) })
        let launch: Bool = try await ClientHostSetupRequest.status(launch: true).perform(using: transport)
        let check: Bool = try await ClientHostSetupRequest.check(provider: "p", path: "/example", id: "attempt",
            selectionMode: nil, model: nil, environment: nil).perform(using: transport)
        #expect(launch && check)
    }
}
