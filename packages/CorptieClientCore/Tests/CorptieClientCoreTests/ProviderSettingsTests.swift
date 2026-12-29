import Foundation
import Testing
@testable import CorptieClientCore

private func engineTransport(_ host: String, delay: Duration? = nil) throws -> BackendTransport {
    let endpoint = try BackendEndpoint(URL(string: "https://host.example")!)
    return BackendTransport(endpoint: endpoint, data: { request in
        let url = try #require(request.url)
        if let delay { try await Task.sleep(for: delay) }
        let response = try #require(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil))
        let changed = request.httpMethod == "PUT"
        if changed {
            let input = try #require(request.httpBody)
            let body = try #require(try JSONSerialization.jsonObject(with: input) as? [String: Any])
            #expect(body["serverId"] as? String == host)
            let changes = try #require(body["changes"] as? [[String: Any]])
            #expect(changes.count == 1)
            let values = try #require(changes.first?["values"] as? [String: Any])
            #expect(values.count == 1)
            #expect(values["enabled"] as? Bool == false)
        }
        if url.path.hasSuffix("/quotas") {
            return (Data(#"{"serverId":"\#(host)","groups":[]}"#.utf8), response)
        }
        #expect(url.path.hasSuffix("/provider-settings/engines"))
        let json = #"{"serverId":"\#(host)","engines":[{"id":"codex-app-server","name":"Codex","enabled":\#(!changed),"controlled":false,"programs":[],"accounts":[],"sources":[]}]}"#
        return (Data(json.utf8), response)
    }, bytes: { _ in throw ClientConnectionError.invalidResponse })
}

struct ProviderSettingsTests {
    @MainActor @Test func localAccountChangesPreserveUnrelatedDraftsAndOnlyStageNewAccounts() async throws {
        let host = ProviderSettingsHost(id: "mac", name: "Mac", isLocal: true) {
            let endpoint = try BackendEndpoint(URL(string: "http://127.0.0.1:4000")!)
            return BackendTransport(endpoint: endpoint, data: { request in
                let url = try #require(request.url)
                #expect(request.httpMethod == "GET")
                let response = try #require(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil))
                let json = #"""
                {"serverId":"mac","engines":[{"id":"p","name":"P","enabled":true,"controlled":false,
                  "programs":[],"sources":[],"supportsAccountManagement":true,"accountId":"a","accounts":[
                    {"id":"a","name":"A","current":true,"selectable":true},
                    {"id":"b","name":"B","current":false,"selectable":true}]}]}
                """#
                return (Data(json.utf8), response)
            }, bytes: { _ in throw ClientConnectionError.invalidResponse })
        }
        let model = ProviderSettingsState()
        model.install([host])
        await model.load()
        let engine = try #require(model.catalog?.engines.first)
        model.stage(engine) { $0.enabled = false }
        model.localAccountsChanged(for: "p", addedAccountID: "b")
        await model.load()
        #expect(model.selection(engine).accountId == "a")
        #expect(model.selection(engine).enabled == false)
        model.localAccountsChanged(for: "p", addedAccountID: "new")
        #expect(model.selection(engine).accountId == "new")
        #expect(model.selection(engine).enabled == false)
    }

    @Test func singleWeeklyWindowDoesNotCreateAShortQuotaOrDoubleCountDefault() throws {
        let json = #"""
        {"id":"pro","name":"Work","current":true,"state":"ready","plan":"pro","usage":{
          "rateLimits":{"limitId":"shared","primary":{"usedPercent":82,"windowDurationMins":10080}},
          "rateLimitsByLimitId":{"shared":{"limitId":"shared","primary":{"usedPercent":82,"windowDurationMins":10080}}}
        }}
        """#
        let account = try JSONDecoder().decode(ProviderQuotaOverview.Account.self, from: Data(json.utf8))
        let windows = ProviderQuotaWindow.windows(account)
        #expect(windows.count == 1)
        #expect(windows.first?.remaining == 18)
        #expect(windows.first?.isWeekly == true)
        #expect(windows.first?.timeRemaining(at: .now) == nil)
    }

    @Test func shortAndWeeklyWindowsHaveIndependentValuesAndResetDates() throws {
        let json = #"""
        {"id":"plus","name":"Personal","current":false,"state":"ready","usage":{"rateLimits":{
          "primary":{"usedPercent":55,"windowDurationMins":300,"resetsAt":11800},
          "secondary":{"usedPercent":100,"windowDurationMins":10080,"resetsAt":302800}
        }}}
        """#
        let account = try JSONDecoder().decode(ProviderQuotaOverview.Account.self, from: Data(json.utf8))
        let rows = ProviderQuotaWindow.windows(account)
        try #require(rows.count == 2)
        let now = Date(timeIntervalSince1970: 1000)
        #expect(rows.map(\.remaining) == [0, 45])
        #expect(rows[0].notice(at: now) == "周限额已用完")
        #expect(rows[1].timeRemaining(at: now) == 60)
        #expect(rows[1].notice(at: now)?.contains("15 个百分点") == true)
        #expect(rows[1].notice(at: Date(timeIntervalSince1970: 11800)) == nil)
    }

    @Test func missingUsageNeverMeansExhaustion() throws {
        let json = #"{"id":"c","name":"C","current":false,"state":"failed","usage":{"rateLimits":{"primary":{"windowDurationMins":300}}}}"#
        let account = try JSONDecoder().decode(ProviderQuotaOverview.Account.self, from: Data(json.utf8))
        let window = try #require(ProviderQuotaWindow.windows(account).first)
        #expect(window.remaining == nil)
        #expect(window.notice(at: .now) == nil)
    }

    @Test func draftReadsOnlyTheSelectedHostsCurrentAccountAndPreservesRefreshFailure() async throws {
        let endpoint = try BackendEndpoint(URL(string: "https://host.example")!)
        let transport = BackendTransport(endpoint: endpoint, data: { request in
            let url = try #require(request.url)
            #expect(request.httpMethod == "GET")
            #expect(url.path == "/client/v1/provider-settings/quotas")
            let response = try #require(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil))
            let json = #"""
            {"serverId":"target","groups":[
              {"id":"codex-app-server","name":"Codex","state":"available","accounts":[
                {"id":"a","name":"Other","current":false,"state":"ready","usage":{"rateLimits":{"primary":{"usedPercent":1}}}},
                {"id":"b","name":"Active","current":true,"state":"failed","usage":{"available":true,"provider":null,"model":null,
                  "rateLimits":{"primary":{"usedPercent":45}},"rateLimitResetCredits":{"availableCount":2}}}]},
              {"id":"other","name":"Other","state":"available","accounts":[
                {"id":"c","name":"Active","current":true,"state":"ready","usage":{"provider":"other","model":"m"}}]},
              {"id":"mismatch","name":"Mismatch","state":"available","accounts":[
                {"id":"d","name":"Active","current":true,"state":"failed","usage":{"provider":"other"}}]},
              {"id":"empty","name":"Empty","state":"failed","accounts":[]}
            ]}
            """#
            return (Data(json.utf8), response)
        }, bytes: { _ in throw ClientConnectionError.invalidResponse })
        let api = ClientProviderSettingsAPI(transport: transport, expectedHost: "target")
        let cached = try #require(try await api.draftUsage(provider: "codex-app-server", model: "astra"))
        #expect(cached.account.provider == "codex-app-server")
        #expect(cached.account.model == "astra")
        #expect(cached.account.rateLimits?.primary?.usedPercent == 45)
        #expect(cached.account.rateLimitResetCredits?.availableCount == 2)
        #expect(cached.accountLoadFailed == true && cached.accountFresh == false && cached.context == nil)
        #expect(try await api.draftUsage(provider: "other", model: "m")?.accountLoadFailed == false)
        #expect(try await api.draftUsage(provider: "other", model: "astra") == nil)
        #expect(try await api.draftUsage(provider: "mismatch", model: "m") == nil)
        #expect(try await api.draftUsage(provider: "missing", model: nil) == nil)
        #expect(try await api.draftUsage(provider: "empty", model: nil)?.accountLoadFailed == true)
        let other = ClientProviderSettingsAPI(transport: transport, expectedHost: "different")
        await #expect(throws: ClientConnectionError.outsideEndpoint) {
            try await other.draftUsage(provider: "codex-app-server", model: "astra")
        }
    }

    @Test func mismatchedHostCannotSupplyReadOrReceiveEdits() async throws {
        let api = ClientProviderSettingsAPI(transport: try engineTransport("host-b"), expectedHost: "host-a")
        await #expect(throws: ClientConnectionError.self) { try await api.readEngines() }
        await #expect(throws: ClientConnectionError.self) { try await api.saveChanges(serverId: "host-b", changes: []) }
    }

    @MainActor @Test func onlyEditedFieldsGoToOriginalDeviceBeforeSwitch() async throws {
        let a = ProviderSettingsHost(id: "a", name: "Mac", expectedServer: "a") { try engineTransport("a") }
        let b = ProviderSettingsHost(id: "b", name: "Mac", expectedServer: "b") { try engineTransport("b") }
        let model = ProviderSettingsState()
        model.install([a, a, b])
        #expect(model.hosts.count == 2)
        await model.load()
        let engine = try #require(model.catalog?.engines.first)
        model.stage(engine) { $0.enabled = false }
        model.show(.quotas)
        await model.load()
        #expect(model.drafts.count == 1)
        model.select(b)
        #expect(model.host?.id == "a")
        #expect(model.pendingHost?.id == "b")
        model.cancelSwitch()
        #expect(model.pendingHost == nil)
        model.select(b)
        await model.save()
        #expect(model.host?.id == "b")
        #expect(model.drafts.isEmpty)
        #expect(model.catalog == nil)
        #expect(model.section == .quotas)
    }

    @MainActor @Test func lostDeviceClearsPendingDraftAndNeverRedirectsToLocal() async throws {
        let local = ProviderSettingsHost(id: "local", name: "Mac", isLocal: true) { try engineTransport("local") }
        let remote = ProviderSettingsHost(id: "remote", name: "Mac", expectedServer: "remote") { try engineTransport("remote") }
        let model = ProviderSettingsState()
        model.install([local, remote])
        model.select(remote)
        await model.load()
        let engine = try #require(model.catalog?.engines.first)
        model.stage(engine) { $0.enabled = false }
        model.select(local)
        model.install([local])
        model.install([local])
        #expect(model.pendingHost == nil)
        #expect(model.host == nil)
        #expect(model.catalog == nil)
        #expect(model.drafts.isEmpty)
        #expect(model.message != nil)
        model.select(remote)
        #expect(model.host == nil)
        model.select(local)
        await model.load()
        #expect(model.catalog?.serverId == "local")
    }

    @MainActor @Test func reconnectRestoresOnlyTheSelectedDeviceWithItsCurrentGrant() throws {
        let local = ProviderSettingsHost(id: "local", name: "Local") { try engineTransport("local") }
        func remote(_ grant: UUID) -> ProviderSettingsHost {
            ProviderSettingsHost(id: "server", name: "Remote", expectedServer: "server", principalID: grant) {
                try engineTransport("server")
            }
        }
        let model = ProviderSettingsState()
        let old = remote(UUID()), new = remote(UUID())
        model.install([local, old])
        model.select(old)
        model.install([local])
        #expect(model.host == nil)
        model.install([local, new])
        #expect(model.host?.id == new.id)
        #expect(model.host?.principalID == new.principalID)
        #expect(model.catalog == nil)
        model.install([local])
        model.select(local)
        model.install([local, new])
        #expect(model.host?.id == local.id)
    }

    @Test func workspaceRelayCarriesSameTargetAndPUTWithoutASecondGrant() async throws {
        let id = UUID()
        let server = id.uuidString.lowercased()
        let host = ClientSharedHost(hostId: id, name: "Mac mini", scope: "workspace", principalId: UUID())
        let endpoint = try BackendEndpoint(URL(string: "https://gateway.example")!)
        let gateway = BackendTransport(endpoint: endpoint, data: { request in
            let url = try #require(request.url)
            #expect(url.path == "/client/v1/hosts/\(server)/api/client/v1/provider-settings/engines")
            #expect(request.httpMethod == "PUT")
            let body = try #require(request.httpBody)
            let input = try #require(try JSONSerialization.jsonObject(with: body) as? [String: Any])
            #expect(input["serverId"] as? String == server)
            let response = try #require(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil))
            return (Data(#"{"serverId":"\#(server)","engines":[]}"#.utf8), response)
        }, bytes: { _ in throw ClientConnectionError.invalidResponse })
        let api = try ClientProviderSettingsAPI(transport: gateway.workspaceTransport(to: host), expectedHost: id.uuidString)
        let row = try await ClientProviderSettingsAPI(transport: engineTransport(server)).readEngines().engines.first
        let engine = try #require(row)
        var edited = engine.selection
        edited.enabled = false
        let result = try await api.saveChanges(serverId: server, changes: [.init(engine: engine, selection: edited)])
        #expect(result.serverId == server)
    }

    @MainActor @Test func lateEngineResponseCannotReplaceAnotherDevice() async throws {
        let a = ProviderSettingsHost(id: "a", name: "First") { try engineTransport("a", delay: .milliseconds(40)) }
        let b = ProviderSettingsHost(id: "b", name: "Second") { try engineTransport("b") }
        let model = ProviderSettingsState()
        model.install([a, b])
        let first = Task { await model.load() }
        await Task.yield()
        model.select(b)
        await model.load()
        await first.value
        #expect(model.catalog?.serverId == "b")
        #expect(model.host?.id == "b")
        #expect(!model.loading)
    }
}

extension ProviderSettingsTests {
    @Test @MainActor func sharedSettingsUseSelectedHostAndRequireExplicitDiscard() async throws {
        let local = ProviderSettingsHost(id: "local", name: "Local") { try engineTransport("local") }
        let grant = UUID()
        let remote = ProviderSettingsHost(id: "remote", name: "Remote", expectedServer: "remote", principalID: grant) {
            let endpoint = try BackendEndpoint(URL(string: "https://remote.example")!)
            return BackendTransport(endpoint: endpoint, data: { request in
                let url = try #require(request.url)
                let reply = try #require(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil))
                let raw: String
                let writing = request.httpMethod != "GET"
                if writing {
                    let payload = try #require(request.httpBody)
                    let data = try #require(JSONSerialization.jsonObject(with: payload) as? [String: Any])
                    #expect(data["serverId"] as? String == "remote")
                    if url.lastPathComponent == "verification-budget" {
                        #expect(request.httpMethod == "POST")
                        #expect(data["enabled"] as? Bool == false)
                        #expect((data["before"] as? [String: Any])?["limit"] as? Int == 3)
                    } else {
                        #expect(request.httpMethod == "PUT")
                        #expect(data["revision"] as? String == "v1")
                        #expect((data["permissionOverrides"] as? [String: Any])?["chat"] != nil)
                    }
                }
                switch url.path {
                case "/client/v1/provider-settings/engines": raw = #"{"serverId":"remote","engines":[]}"#
                case "/client/v1/provider-settings/task-creation":
                    raw = #"{"serverId":"remote","schemaVersion":2,"revision":"v1","readOnly":false,"value":{},"permissions":{"sandbox":"read-only","approvalPolicy":"on-request"},"permissionOverrides":{},"providers":[],"models":[]}"#
                case "/client/v1/settings/verification-budget":
                    raw = #"{"serverId":"remote","readOnly":false,"limit":\#(writing ? 7 : 3),"enabled":false}"#
                default: throw ClientConnectionError.outsideEndpoint
                }
                return (Data(raw.utf8), reply)
            }, bytes: { _ in throw CancellationError() })
        }
        let page = ProviderSettingsState()
        page.install([local, remote])
        page.select(remote)
        await page.load()
        let state = try #require(page.common)
        await state.load(.creation)
        await state.load(.budget)
        state.creation?.permissionOverrides["chat"] = ComposerPermissionChoice.choices[1]
        state.budget?.limit = 7
        page.select(local)
        #expect(page.pendingHost?.id == "local")
        #expect(page.host?.id == "remote")
        page.cancelSwitch()
        await state.save(.budget)
        #expect(state.budget?.enabled == false && state.budget?.limit == 7)
        #expect(state.changed(.creation) && !state.changed(.budget))
        await state.save(.creation)
        #expect(!state.dirty)
        state.budget?.limit = 8
        page.select(local)
        page.discard()
        #expect(page.host?.id == "local" && page.common == nil)
        await page.load()
        #expect(page.common?.serverID == "local")
        page.select(remote)
        await page.load()
        let previouslyAuthorized = try #require(page.common)
        previouslyAuthorized.apiKey = "sensitive"
        page.install([local, ProviderSettingsHost(id: "remote", name: "Remote", expectedServer: "remote", principalID: UUID()) {
            try engineTransport("remote")
        }])
        #expect(previouslyAuthorized.apiKey.isEmpty)
        #expect(page.common == nil)
    }

    @Test @MainActor func mismatchedSettingsReplyInvalidatesAccess() async throws {
        let host = ProviderSettingsHost(id: "host", name: "Host") {
            BackendTransport(endpoint: try BackendEndpoint(URL(string: "https://host.example")!), data: { request in
                let url = try #require(request.url)
                let reply = try #require(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil))
                let raw = url.lastPathComponent == "engines" ? #"{"serverId":"host","engines":[]}"# :
                    #"{"serverId":"wrong","readOnly":false,"limit":10,"enabled":true}"#
                return (Data(raw.utf8), reply)
            }, bytes: { _ in throw CancellationError() })
        }
        let page = ProviderSettingsState()
        page.install([host])
        await page.load()
        let state = try #require(page.common)
        await state.load(.budget)
        #expect(page.offline && page.common == nil && state.budget == nil)
    }
}
