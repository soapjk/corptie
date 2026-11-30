import Foundation
import Testing
import CorptieClientCore

struct ClientHostSessionSettingTests {
    @Test func eachSettingPostsItsOwnFieldsAndDecodesTheReply() async throws {
        let endpoint = try BackendEndpoint(URL(string: "http://127.0.0.1:4000")!)
        let cases: [(ClientHostSessionSetting, String, [String: String])] = [
            (.model("m"), "model", ["model": "m"]),
            (.reasoning("high"), "reasoning", ["reasoningLevel": "high"]),
            (.permissions(sandbox: "read-only", approvalPolicy: "ask"), "permissions",
             ["sandbox": "read-only", "approvalPolicy": "ask"]),
            (.serviceTier("priority"), "service-tier", ["serviceTier": "priority"])
        ]
        for (setting, route, fields) in cases {
            let transport = BackendTransport(endpoint: endpoint, data: { request in
                let url = try #require(request.url)
                #expect(url.path == "/sessions/session:one/" + route)
                #expect(request.httpMethod == "POST")
                let body = try #require(request.httpBody)
                #expect(try JSONDecoder().decode([String: String].self, from: body) == fields)
                return (Data("true".utf8), try #require(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)))
            }, bytes: { _ in throw URLError(.unsupportedURL) })
            let accepted: Bool = try await setting.apply(to: "session:one", using: transport)
            #expect(accepted)
        }
    }
}
