import Foundation
import Testing
import CorptieClientCore
@testable import CorptieMac

@MainActor func commonSettingsFixture(_ reply: @escaping @MainActor @Sendable (URLRequest) throws -> (Int, String)) async throws -> ProviderCommonSettings {
    let page = ProviderSettingsState()
    page.install([ProviderSettingsHost(id: "device", name: "Fixture", expectedServer: "device") {
        BackendTransport(endpoint: try BackendEndpoint(URL(string: "https://fixture.invalid")!), data: { request in
            let url = try #require(request.url)
            let result: (Int, String)
            if url.lastPathComponent == "engines" { result = (200, #"{"serverId":"device","engines":[]}"#) }
            else { result = try await reply(request) }
            let response = try #require(HTTPURLResponse(url: url, statusCode: result.0, httpVersion: nil, headerFields: nil))
            return (Data(result.1.utf8), response)
        }, bytes: { _ in throw CancellationError() })
    }])
    await page.load()
    return try #require(page.common)
}

@MainActor struct FoundationModelDraftTests {
    private let response = #"{"serverId":"device","revision":"version","canEditAPI":true,"readOnly":false,"value":{"mode":"api","providerId":"","model":"synthetic","reasoning":"","baseURL":"https://model.invalid/v1","hasApiKey":true}}"#

    @Test func remountLoadPreservesUnsavedValuesAndDoesNotRepeatRequest() async throws {
        let response = self.response
        var reads = 0
        let draft = try await commonSettingsFixture { _ in reads += 1; return (200, response) }
        await draft.load(.foundation)
        draft.model.model = "edited"
        draft.apiKey = "synthetic-input"
        await draft.load(.foundation)
        #expect(reads == 1 && draft.model.model == "edited")
        #expect(draft.apiKey == "synthetic-input" && draft.dirty)
    }

    @Test func failedWriteRetainsInputWithoutEchoingServerData() async throws {
        let response = self.response
        let draft = try await commonSettingsFixture { request in
            if request.httpMethod == "GET" { return (200, response) }
            #expect(request.httpMethod == "PUT")
            return (503, "secret error body must never be displayed")
        }
        await draft.load(.foundation)
        draft.apiKey = "synthetic-input"
        await draft.save(.foundation)
        #expect(draft.dirty && !draft.busy(.foundation))
        #expect(draft.apiKey == "synthetic-input")
        #expect(draft.notices[.foundation]?.contains("secret error body") == false)
    }

    @Test func blankSecretIsOmittedAndExplicitClearSendsEmptyValue() async throws {
        let response = self.response
        var writes = 0
        let draft = try await commonSettingsFixture { request in
            if request.httpMethod == "GET" { return (200, response) }
            let payload = try #require(request.httpBody)
            let body = try #require(JSONSerialization.jsonObject(with: payload) as? [String: Any])
            #expect(body["serverId"] as? String == "device")
            #expect(body["revision"] as? String == "version")
            #expect((body["value"] as? [String: Any])?["hasApiKey"] == nil)
            writes += 1
            if writes == 1 { #expect(body["apiKey"] == nil) }
            else { #expect(body["apiKey"] as? String == "") }
            return (200, response.replacingOccurrences(of: "synthetic", with: "changed")
                .replacingOccurrences(of: "Key\":true", with: writes == 1 ? "Key\":true" : "Key\":false"))
        }
        await draft.load(.foundation)
        draft.model.model = "changed"
        await draft.save(.foundation)
        #expect(!draft.dirty && draft.model.hasApiKey)
        draft.clearKey = true
        await draft.save(.foundation)
        #expect(!draft.dirty && !draft.model.hasApiKey && writes == 2)
    }
}
