import Foundation
import Testing
@testable import CorptieClientCore

struct TokenUsageTests {
    private func transport(_ server: String = "server", days: Int = 7, status: String = "ready",
                           measured: Int = 1) throws -> BackendTransport {
        let endpoint = try BackendEndpoint(URL(string: "https://host.example")!)
        return BackendTransport(endpoint: endpoint, data: { request in
            let url = try #require(request.url)
            #expect(url.path == "/client/v1/provider-settings/token-usage/7")
            #expect(url.query == nil)
            #expect(request.httpMethod == "GET")
            #expect(request.httpBody == nil)
            let response = try #require(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil))
            let buckets = #"""
            [{"startMs":100,"label":"12/23","engines":[
              {"providerId":"codex-app-server","turns":1,"measured":\#(measured),"total":600,
               "input":500,"output":100,"cacheRead":300,"cacheWrite":80,"thought":40},
              {"providerId":"openclacky","turns":1,"measured":0,"total":null}]},
             {"startMs":200,"label":"12/24","engines":[
              {"providerId":"claude-sdk","turns":1,"measured":1,"total":250,"input":200,"output":50},
              {"providerId":"antigravity","turns":1,"measured":1,"total":50}]},
             {"startMs":300,"label":"12/25","engines":[]}]
            """#
            let json = #"""
            {"schemaVersion":1,"serverId":"\#(server)","days":\#(days),"status":"\#(status)",
             "asOfMs":400,"sinceMs":1,"timeZone":"Asia/Shanghai","buckets":\#(status == "ready" ? buckets : "[]")}
            """#
            return (Data(json.utf8), response)
        }, bytes: { _ in throw ClientConnectionError.invalidResponse })
    }

    @MainActor @Test func rangeTotalsAreLocalAndPreserveCoverage() async throws {
        let connection = try transport()
        let host = ProviderSettingsHost(id: "server", name: "Mac", expectedServer: "SERVER") { connection }
        let report = try await host.tokenUsage(.week)
        let rows = report.buckets.flatMap(\.engines)
        let total = TokenUsageReport.Summary(rows)
        #expect(total.measured == 3 && total.turns == 4)
        #expect(total.total == 900)
        #expect(total.input == nil && total.output == nil && total.cacheRead == nil)
        let day = TokenUsageReport.Summary(report.buckets[0].engines)
        #expect(day.total == 600 && day.input == 500 && day.output == 100)
        #expect(day.cacheRead == 300 && day.cacheWrite == 80 && day.thought == 40)
        #expect(TokenUsageReport.Summary(report.buckets[2].engines).total == nil)
        #expect(TokenUsageReport.Summary(rows.filter { $0.measured == 0 }).total == nil)
    }

    @Test func wrongServerPeriodOrCoverageIsRejected() async throws {
        let moved = ClientProviderSettingsAPI(transport: try transport("different"), expectedHost: "server")
        await #expect(throws: ClientConnectionError.outsideEndpoint) { try await moved.readTokenUsage(.week) }
        for connection in [try transport(days: 30), try transport(measured: 2)] {
            let api = ClientProviderSettingsAPI(transport: connection, expectedHost: "server")
            await #expect(throws: ClientConnectionError.invalidResponse) { try await api.readTokenUsage(.week) }
        }
        let large = ClientProviderSettingsAPI(transport: try transport(status: "rangeTooLarge"))
        let result = try await large.readTokenUsage(.week)
        #expect(result.status == .rangeTooLarge && result.buckets.isEmpty)
    }
}
