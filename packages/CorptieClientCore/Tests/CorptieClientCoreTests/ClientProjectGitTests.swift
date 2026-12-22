import Foundation
import Testing
@testable import CorptieClientCore

private let repository = """
{"schemaVersion":1,"git":true,"repositoryName":"corptie","defaultName":"corptie",
 "currentBranch":"main","maintenanceBranch":"release/2","revision":9,
 "branches":[{"name":"main","headOid":"abc","owner":"other"},
             {"name":"release/2","headOid":"def","owner":"project"},
             {"name":"locked","headOid":"000","disabledReason":"LOCKED"},
             {"name":"staging","headOid":"123"}],
 "remoteBranches":["origin/feature/v3","team/upstream/feature/v4"],"remotes":["team/upstream","origin"]}
"""

private actor GitHost {
    private(set) var requests: [URLRequest] = []
    private var replies: [(Int, String)]
    init(_ replies: [(Int, String)]) { self.replies = replies }

    func reply(_ request: URLRequest) throws -> (Data, HTTPURLResponse) {
        requests.append(request)
        guard let url = request.url, !replies.isEmpty else { throw ClientConnectionError.invalidResponse }
        let (status, response) = replies.removeFirst()
        if status == 0 { throw URLError(.networkConnectionLost) }
        return (Data(response.utf8), HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: nil)!)
    }

    nonisolated func transport(url: String = "http://127.0.0.1") throws -> BackendTransport {
        BackendTransport(endpoint: try BackendEndpoint(URL(string: url)!),
            data: { try await self.reply($0) }, bytes: { _ in throw ClientConnectionError.invalidResponse })
    }
}

struct ClientProjectGitTests {
    private let success = #"{"schemaVersion":1,"ok":true}"#
    private let change = #"{"schemaVersion":1,"previewId":"change","from":"release/2","to":"staging","sessionCount":7,"revision":9}"#

    private func draft() throws -> ClientProjectMaintenanceDraft {
        .init(options: try JSONDecoder().decode(ClientProjectGitOptions.self, from: Data(repository.utf8)))
    }

    private func fields(_ data: Data?) throws -> [String: Any] {
        let bytes = try #require(data)
        return try #require(JSONSerialization.jsonObject(with: bytes) as? [String: Any])
    }

    @Test func branchSelectionUsesOwnershipAndPinsLocalStartingPoint() throws {
        var selection = try draft()
        #expect(selection.maintenance == nil)
        #expect(selection.portTargets.map(\.name) == ["main"])
        for branch in ["main", "locked", "missing", "release/2"] {
            selection.local = branch
            #expect(selection.maintenance == nil)
        }
        selection.local = "staging"
        #expect(selection.maintenance?.expectedHead == "123")
        selection.mode = .create
        selection.newBranch = "release/3"
        #expect(selection.maintenance?.base == "release/2")
        #expect(selection.maintenance?.expectedHead == "def")
        #expect(selection.maintenance?.remote == nil)
        selection.mode = .publish
        #expect(selection.maintenance == nil)
        selection.confirmPublish = true
        #expect(selection.maintenance?.remote == "origin")
        #expect(selection.maintenance?.remoteBranch == "release/3")
        selection.base = "main"
        #expect(selection.maintenance == nil)
        selection.confirmPublish = true
        #expect(selection.maintenance?.expectedHead == "abc")
        selection.remote = "team/upstream"
        #expect(selection.maintenance == nil)
        selection.confirmPublish = true
        selection.newBranch = "feature/v4"
        #expect(!selection.confirmPublish)
        selection.confirmPublish = true
        #expect(selection.maintenance == nil)
        selection.mode = .remote
        selection.trackingRef = "team/upstream/feature/v4"
        #expect(selection.maintenance?.branch == "feature/v4")
        #expect(selection.maintenance?.remoteBranch == "feature/v4")
        #expect(selection.maintenance?.remote == "team/upstream")
        #expect(selection.maintenance?.confirmPublish == nil)
        selection.trackingName = "main"
        #expect(selection.maintenance == nil)
        selection.trackingName = "local/v4"
        #expect(selection.maintenance?.branch == "local/v4")
    }

    @Test func refreshIsExplicitAndKeepsTheHostAndRemoteTip() async throws {
        let refs = repository.replacingOccurrences(of: #""git":true"#,
            with: #""git":true,"taskBranches":["staging"],"remoteTips":{"origin/feature/v3":"fixed"}"#)
        let host = GitHost([(200, refs)])
        let api = ClientProjectGitAPI(transport: try host.transport())
        var selection = try await api.maintenanceDraft(.directory("/repo"), refreshRemote: "origin")
        #expect(selection.portSources == ["release/2", "staging"])
        #expect(selection.trackingBranches == ["origin/feature/v3"])
        selection.mode = .remote
        selection.trackingRef = "origin/feature/v3"
        #expect(selection.maintenance?.expectedHead == "fixed")
        let requests = await host.requests
        #expect(requests.first?.url?.path == "/client/v1/projects/git/refresh")
        let body = try fields(requests.first?.httpBody)
        #expect(body["directoryPath"] as? String == "/repo")
        #expect(body["remote"] as? String == "origin")
    }

    @Test func conflictChoicesCannotAuthorizeAPortUntilRepreviewed() async throws {
        let conflicts = #"{"schemaVersion":1,"previewId":"choice","commits":[{"oid":"a","subject":"A"}],"files":[],"conflicts":[{"key":"k","file":"a","step":"a","sourceDeleted":false,"targetDeleted":false}]}"#
        let page = #"{"schemaVersion":1,"previewId":"final","commits":[{"oid":"a","subject":"A"}],"files":["a"],"patch":"+edit"}"#
        let host = GitHost([(200, conflicts), (200, page), (200, success)])
        let api = ClientProjectGitAPI(transport: try host.transport())
        let first = try await api.previewPort(.init(projectId: "p", targetBranch: "main", sourceBranch: "release/2", mode: .merge))
        #expect(!first.canExecute)
        await #expect(throws: ClientConnectionError.self) { try await api.execute(first) }
        let review = try await api.previewPort(.init(projectId: "p", targetBranch: "main", sourceBranch: "release/2", mode: .merge,
            resolutions: [.init(key: "k", side: .source)]))
        #expect(review.canExecute)
        guard case let .port(_, result) = review.preview else { Issue.record("Missing port review"); return }
        #expect(result.patch == "+edit")
        try await api.execute(review)
        let requests = await host.requests
        #expect(requests.count == 3)
        let body = try fields(requests.last?.httpBody)
        #expect(body["resolutions"] as? [[String:String]] == [["key":"k","side":"source"]])
    }

    @Test func branchNamesAndOldProjectRecords() throws {
        for name in ["", ".bad", "task/x", "integration/x", "feature/../main", "refs/heads/main", "x.lock", "a//b", "a b", "-bad", "HEAD", "a:b"] {
            #expect(!ClientProjectMaintenanceDraft.isShortName(name))
        }
        #expect(ClientProjectMaintenanceDraft.isShortName("release/版本-2.1"))
        let old = #"{"id":"p","name":"Repo","status":"active","updatedAt":"now"}"#
        let new = #"{"id":"p","name":"Repo","status":"active","updatedAt":"now","maintenanceBranch":"release/2"}"#
        let before = try JSONDecoder().decode(ClientProject.self, from: Data(old.utf8))
        let after = try JSONDecoder().decode(ClientProject.self, from: Data(new.utf8))
        #expect(before != after)
        #expect(before.displayName == "Repo")
        #expect(after.displayName == "Repo (release/2)")
        #expect(after.projectTitle.badge == "release/2")
        #expect(after.name == before.name)
    }

    @Test func targetBadgeUsesTheProjectBindingAndPreservesRawNames() throws {
        let json = #"{"id":"p","name":"Repo · Blue","status":"active","updatedAt":"now","maintenanceBranch":"trunk","maintenanceBranchIsMain":true}"#
        var project = try JSONDecoder().decode(ClientProject.self, from: Data(json.utf8))
        #expect(project.projectTitle == ClientProjectTitle("Repo · Blue"))
        #expect(project.maintenanceBranch == "trunk")
        project.applyMaintenanceBranch(.init(name: "main", isMain: false))
        #expect(project.projectTitle.name == "Repo · Blue")
        #expect(project.projectTitle.badge == "main")
        project.applyMaintenanceBranch(.init(name: "trunk", isMain: true))
        #expect(project.projectTitle.badge == nil)
        #expect(project.maintenanceBranch == "trunk")
        #expect(ClientProjectTitle("Repo", maintenanceBranch: "").badge == nil)
        #expect(ClientProjectTitle("Repo", maintenanceBranch: "release/版本-2.1").badge == "release/版本-2.1")
    }

    @Test func oldHostCreationOmitsMaintenanceAndTrackingUsesShortNames() throws {
        let old = ClientProjectCreation(requestId: "id", name: "", description: "", contributorRoleIds: ["a"])
        let legacy = try fields(JSONEncoder().encode(old))
        #expect(legacy["maintenance"] == nil)
        #expect(legacy["name"] as? String == "")
        var selection = try draft()
        selection.mode = .remote
        selection.trackingRef = "origin/feature/v3"
        let input = ClientProjectCreation(requestId: "id", name: "", description: "", contributorRoleIds: ["a"],
                                          directoryPath: "/repo", maintenance: selection.maintenance)
        let encoded = try fields(JSONEncoder().encode(input))
        let maintenance = try #require(encoded["maintenance"] as? [String: String])
        #expect(maintenance == ["mode":"remote", "remote":"origin", "remoteBranch":"feature/v3", "branch":"feature/v3"])
        #expect(encoded["directoryPath"] as? String == "/repo")
        #expect(encoded["contributorAgentIds"] as? [String] == ["a"])
    }

    @Test func routesAndRetryIdentity() async throws {
        for route in [ClientProjectGitAPI.Route.desktop, .pairedDevice] {
            let switched = #"{"schemaVersion":1,"ok":true,"maintenanceBranchIsMain":true}"#
            let host = GitHost([(200, repository), (200, change), (0, ""), (200, switched)])
            let api = ClientProjectGitAPI(transport: try host.transport(), route: route)
            let location: ClientProjectGitLocation = route == .desktop ? .workspace("w") : .directory("/repo")
            var selection = try await api.maintenanceDraft(location)
            selection.local = "staging"
            let input = try #require(selection.maintenance)
            let reviewed = try await api.previewSwitch(projectId: "project", maintenance: input)
            guard case .change(_, let value) = reviewed.preview else { Issue.record("Missing switch preview"); return }
            #expect(value.sessionCount == 7)
            do {
                try await api.execute(reviewed)
                Issue.record("Expected connection loss")
            } catch let error as URLError { #expect(error.code == .networkConnectionLost) }
            let updated = try await api.execute(reviewed)
            #expect(updated == ClientProjectBranch(name: "staging", isMain: true))
            let requests = await host.requests
            let prefix = route == .desktop ? "/projects/git/" : "/client/v1/projects/git/"
            #expect(requests.compactMap { $0.url?.path } == ["options","switch-preview","switch","switch"].map { prefix + $0 })
            #expect(requests.allSatisfy { $0.httpMethod == "POST" && $0.value(forHTTPHeaderField: "Content-Type") == "application/json" })
            let options = try fields(requests[0].httpBody)
            #expect(options.count == 1)
            #expect(options[route == .desktop ? "workspaceId" : "directoryPath"] as? String == (route == .desktop ? "w" : "/repo"))
            let preview = try fields(requests[1].httpBody)
            let write = try fields(requests[2].httpBody)
            #expect(preview["requestId"] == nil)
            #expect(write["previewId"] as? String == "change")
            #expect(write["requestId"] as? String == reviewed.requestId)
            #expect(write["maintenance"] as? [String: String] == preview["maintenance"] as? [String: String])
            #expect(requests[2].httpBody == requests[3].httpBody)
        }
    }

    @Test func cherryPickRequiresOrderedPreviewAndMergeHasNoCommitFilter() async throws {
        let page = #"{"schemaVersion":1,"previewId":"select","commits":[{"oid":"a","subject":"A"},{"oid":"b","subject":"B"}],"files":[]}"#
        let ordered = #"{"schemaVersion":1,"previewId":"final","commits":[{"oid":"b","subject":"B"},{"oid":"a","subject":"A"}],"files":["src/a"]}"#
        let host = GitHost([(200, page), (200, ordered), (200, success), (200, page), (200, success)])
        let api = ClientProjectGitAPI(transport: try host.transport())
        let candidates = try await api.previewPort(.init(projectId: "p", targetBranch: "main", sourceBranch: "release/2", mode: .cherryPick))
        #expect(!candidates.canExecute)
        do {
            try await api.execute(candidates)
            Issue.record("Candidate list cannot be applied")
        } catch let error as ClientConnectionError { #expect(error == .invalidResponse) }
        let selection = ClientProjectPort(projectId: "p", targetBranch: "main", sourceBranch: "release/2", mode: .cherryPick, commits: ["b","a"])
        let review = try await api.previewPort(selection)
        try await api.execute(review)
        let merge = try await api.previewPort(.init(projectId: "p", targetBranch: "main", sourceBranch: "release/2", mode: .merge))
        try await api.execute(merge)
        #expect(merge.requestId != review.requestId)
        let requests = await host.requests
        #expect(requests.compactMap { $0.url?.lastPathComponent } == ["port-preview","port-preview","port","port-preview","port"])
        let bodies = try requests.map { try fields($0.httpBody) }
        #expect(bodies[0]["commits"] == nil)
        #expect(bodies[1]["commits"] as? [String] == ["b","a"])
        #expect(bodies[2]["commits"] as? [String] == ["b","a"])
        #expect(bodies[2]["mode"] as? String == "cherry-pick")
        #expect(bodies[2]["targetBranch"] as? String == "main")
        #expect(bodies[2]["sourceBranch"] as? String == "release/2")
        #expect(bodies[2]["previewId"] as? String == "final")
        #expect(bodies[2]["requestId"] as? String == review.requestId)
        #expect(bodies[4]["commits"] == nil)
        #expect(bodies[4]["mode"] as? String == "merge")
        #expect(bodies[4]["projectId"] as? String == "p")
    }

    @Test func rejectsStaleAndUnsupportedResponsesWithoutChangingRoute() async throws {
        #expect(!ClientProjectGitAPI.isUnsupported(ClientServiceFailure(statusCode: 403, code: "CAPABILITY_UNSUPPORTED")))
        #expect(!ClientProjectGitAPI.isUnsupported(URLError(.notConnectedToInternet)))
        #expect(!ClientProjectGitAPI.isUnsupported(ClientServiceFailure(statusCode: 404, code: "PROJECT_NOT_FOUND")))
        let changed = repository.replacingOccurrences(of: #""schemaVersion":1"#, with: #""schemaVersion":2"#)
        let host = GitHost([(404, #"{"code":"ROUTE_NOT_AVAILABLE"}"#), (409, #"{"code":"BRANCH_CHANGED","message":"Reload"}"#),
                            (200, changed), (200, change), (200, #"{"schemaVersion":1,"ok":false}"#)])
        let api = ClientProjectGitAPI(transport: try host.transport())
        for unsupported in [true, false, false] {
            do {
                _ = try await api.options(.project("project"))
                Issue.record("Expected missing route, conflict or schema error")
            } catch {
                #expect(ClientProjectGitAPI.isUnsupported(error) == unsupported)
                if let failure = error as? ClientServiceFailure, failure.statusCode == 409 {
                    #expect(failure.message == "Reload")
                }
            }
        }
        var selection = try draft()
        selection.local = "staging"
        let review = try await api.previewSwitch(projectId: "project", maintenance: #require(selection.maintenance))
        do {
            try await api.execute(review)
            Issue.record("An unsuccessful receipt must not complete the switch")
        } catch let error as ClientConnectionError { #expect(error == .invalidResponse) }
        let foreign = ClientProjectGitAPI(transport: try host.transport(url: "https://example.invalid"), route: .desktop)
        do {
            _ = try await foreign.options(.workspace("w"))
            Issue.record("Desktop actions must stay on the local backend")
        } catch let error as ClientConnectionError { #expect(error == .outsideEndpoint) }
        let requests = await host.requests
        #expect(requests.count == 5)
        let lookup = try fields(requests[0].httpBody)
        #expect(lookup["projectId"] as? String == "project")
    }
}
