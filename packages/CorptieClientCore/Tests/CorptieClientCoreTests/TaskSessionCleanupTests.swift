import Foundation
import Testing
@testable import CorptieClientCore

private actor CleanupHost {
    var submits: [String] = []
    var submittedTargets: [[String]] = []
    var reads: [String] = []
    var previews = 0
    var intents: [String] = []
    let loseReply: Bool

    init(loseReply: Bool = false) { self.loseReply = loseReply }

    nonisolated var client: TaskSessionCleanupClient {
        TaskSessionCleanupClient { body, id in try await self.handle(body, id) }
    }

    func handle(_ body: CleanupRequest?, _ requestID: String?) async throws -> CleanupResponse {
        if let body {
            intents.append(body.intent.rawValue)
            if body.intent == .completed && body.requestId == nil && requestID == nil { #expect(body.includeManual == true) }
            else { #expect(body.includeManual == nil) }
        }
        if let body, body.requestId == nil {
            if body.intent == .single { #expect(body.verify == false) }
            previews += 1
            if body.intent == .completed && body.targets == nil {
                let page = try JSONDecoder().decode([TaskSessionCleanupItem].self, from: Data("""
                    [{"workerSessionId":"one","logicalSessionId":"one","sessionId":"session:one",
                      "stamp":"preview","state":"eligible","recommendCleanup":true,"reviewReason":"Small fix delivered"},
                     {"workerSessionId":"two","logicalSessionId":"two","sessionId":"session:two",
                      "state":"retained","reason":"CLEANUP_RETAIN","reviewReason":"Still discussing"}]
                    """.utf8))
                return .init(requestId: nil, items: page, next: nil, finished: nil)
            }
            if body.intent == .completed { #expect(body.verify == true) }
            let items = try (body.targets ?? []).map { target in
                try JSONDecoder().decode(TaskSessionCleanupItem.self, from: Data("""
                    {"workerSessionId":"\(target.workerSessionId)","logicalSessionId":"\(target.logicalSessionId)",
                     "sessionId":"session:\(target.workerSessionId)","stamp":"preview","state":"eligible"}
                    """.utf8))
            }
            return .init(requestId: nil, items: items, next: nil, finished: nil)
        }
        if let id = body?.requestId {
            submits.append(id)
            submittedTargets.append(body?.targets?.map(\.workerSessionId) ?? [])
            #expect(body?.targets?.map(\.stamp) == ["preview"])
            if loseReply { throw URLError(.networkConnectionLost) }
        } else if let requestID {
            reads.append(requestID)
        }
        let deleted = try JSONDecoder().decode(TaskSessionCleanupItem.self,
            from: Data(body?.intent == .completed
                ? #"{"workerSessionId":"one","logicalSessionId":"one","state":"deleted"}"#.utf8
                : #"{"workerSessionId":"one","logicalSessionId":"logical:one","state":"deleted"}"#.utf8))
        return .init(requestId: body?.requestId ?? requestID, items: [deleted], next: nil, finished: true)
    }
}

@MainActor
struct TaskSessionCleanupTests {
    @Test func cleanupPreviewDistinguishesTimeoutFromConnectivityAuthorizationAndUpgrade() throws {
        typealias Failure = TaskSessionCleanup.PreviewFailure
        let body = Data(#"{"code":"STORE_READ_TIMEOUT","error":"Read interrupted"}"#.utf8)
        let timeout = Failure(BackendTransport.serviceFailure(body, status: 503))
        #expect(timeout == .storeTimeout)
        #expect(Failure(DevicePairingFailure(code: "STORE_READ_TIMEOUT")) == .storeTimeout)
        #expect(Failure(ClientServiceFailure(statusCode: 503, code: "BACKEND_MAINTENANCE")) == .incomplete)
        #expect(Failure(URLError(.networkConnectionLost)) == .disconnected)
        #expect(Failure(ClientConnectionError.invalidCredential) == .denied)
        #expect(Failure(ClientConnectionError.httpStatus(403)) == .denied)
        let denied = Failure(ClientServiceFailure(statusCode: 403, code: "DEVICE_AUTH_CHANGED"))
        let update = ClientUpdateRequired(target: .backend, feature: "sessions.cleanup")
        let upgrade = Failure(update)
        #expect(upgrade == .update(update))

        let completed = TaskSessionCleanupScope(projectId: "p", completedOnly: true)
        let ordinary = TaskSessionCleanupScope(projectId: "p", completedOnly: false)
        let rows = [item("approved"), item("still-checking"), item("blocked").retained("LOCAL_DRAFT")]
        let verified: Set<String> = ["approved"]
        let allowed = rows.filter { completed.canSelect($0, verified: verified, failure: timeout) }
        #expect(allowed.map(\.id) == ["approved"])
        for failure in [denied, upgrade] {
            #expect(!completed.canSelect(rows[0], verified: verified, failure: failure))
            #expect(!ordinary.canSelect(rows[0], verified: verified, failure: failure))
        }
        #expect(ordinary.canSelect(rows[1], verified: [], failure: nil))
    }

    @Test(arguments: [false, true])
    func workspaceCleanupPreservesStampAndRejectsForeignTargets(completed: Bool) async throws {
        let device = ClientSharedHost(hostId: UUID(), name: "Test", scope: "workspace", principalId: UUID())
        let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!), data: { request in
            let url = try #require(request.url)
            #expect(url.path.hasSuffix("/api/client/v1/session-cleanups/preview"))
            #expect(request.value(forHTTPHeaderField: "X-Corptie-Host-Principal") == device.principalId?.uuidString.lowercased())
            let data = try #require(request.httpBody)
            let input = try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any])
            #expect(input["projectId"] as? String == "work:one")
            #expect(input["intent"] as? String == (completed ? "completed" : "single"))
            #expect(input["includeManual"] as? Bool == (completed ? true : nil))
            #expect(input["verify"] as? Bool == true)
            let targets = try #require(input["targets"] as? [[String: String]])
            #expect(targets == [["logicalSessionId": "logical:target", "workerSessionId": "logical:target"]])
            let result = #"{"schemaVersion":1,"items":[{"logicalSessionId":"logical:target","workerSessionId":"logical:target","sessionId":"runtime:1","state":"eligible","stamp":"exact","recommendCleanup":true}]}"#
            return (Data(result.utf8), HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }, bytes: { _ in throw ClientConnectionError.invalidResponse })
        let route = try transport.workspaceTransport(to: device)
        let scope = try #require(route.workspaceScope)
        let api = try TaskSessionCleanupClient(workspace: route)
        let id = scope.scopedID("logical:target")
        let preview = try await api.request(.init(projectId: scope.scopedID("work:one"),
            targets: [.init(workerSessionId: id, logicalSessionId: id, stamp: nil)],
            intent: completed ? .completed : .single, verify: true, includeManual: completed ? true : nil), nil)
        #expect(preview.items.first?.id == id)
        #expect(preview.items.first?.sessionId == id)
        #expect(preview.items.first?.stamp == "exact")
        #expect(preview.items.first?.recommended == true)
        await #expect(throws: ClientConnectionError.self) {
            _ = try await api.request(.init(projectId: scope.scopedID("work:one"),
                targets: [.init(workerSessionId: "logical:target", logicalSessionId: id, stamp: nil)]), nil)
        }
    }

    private func item(_ id: String) -> TaskSessionCleanupItem {
        .init(workerSessionId: id, logicalSessionId: "logical:" + id, sessionId: "session:" + id, title: id)
    }

    private func choice(_ id: String, recommended: Bool) throws -> TaskSessionCleanupItem {
        try JSONDecoder().decode(TaskSessionCleanupItem.self, from: Data("""
            {"workerSessionId":"\(id)","logicalSessionId":"\(id)","sessionId":"session:\(id)","title":"\(id)",
             "state":"eligible","stamp":"preview","recommendCleanup":\(recommended)}
            """.utf8))
    }

    @Test func completedChoicesKeepManualEditsAcrossFilteringAndLateReviews() throws {
        let scope = TaskSessionCleanupScope(projectId: "p", completedOnly: true)
        let fix = try choice("fix", recommended: true)
        let note = try choice("note", recommended: false)
        let late = try choice("late", recommended: false)
        let draft = try choice("draft", recommended: true).retained("LOCAL_DRAFT")
        var items = [fix, note, late, draft, item("unverified")]
        var selection = TaskSessionCleanupSelection()
        for row in items { selection.acceptPreview(row) }
        let initial = selection.rows(items, scope: scope, query: "", onlySelected: false, failure: nil)
        #expect(initial.recommended.map(\.id) == ["fix"])
        #expect(initial.other.map(\.id) == ["note", "late"])
        #expect(initial.protected.map(\.id) == ["draft", "unverified"])
        #expect(initial.chosen.map(\.id) == ["fix"])
        let search = selection.rows(items, scope: scope, query: "NO", onlySelected: false, failure: nil)
        #expect(search.hiddenSelected == 1)
        selection.set(search.recommended + search.other, checked: true)
        #expect(selection.selected == ["fix", "note"])
        selection.set(search.other, checked: false)
        #expect(selection.selected == ["fix"])
        selection.set([fix], checked: false)
        selection.set([note], checked: true)
        items[2] = try choice("late", recommended: true)
        selection.acceptPreview(items[2])
        selection.acceptPreview(fix)
        let selected = selection.rows(items, scope: scope, query: "", onlySelected: true, failure: nil)
        #expect(selected.other.map(\.id) == ["note"])
        #expect(selected.chosen.map(\.id) == ["note"])
        #expect(selected.protected.isEmpty)
        selection.restoreRecommendations(items)
        #expect(selection.selected == ["fix", "late"])
        #expect(!selection.edited)
        items[0] = fix.retained("WORKSPACE_CHANGED")
        selection.acceptPreview(items[0])
        #expect(selection.selected == ["late"])
        let denied = selection.rows(items, scope: scope, query: "", onlySelected: false, failure: .denied)
        #expect(denied.chosen.isEmpty)
        #expect(denied.totalSelectable == 0)
    }

    @Test func completedRecommendationCapAppliesToInitialAndRestoredSelection() throws {
        let items = try (0...TaskSessionCleanupSelection.limit).map { try choice("row-\($0)", recommended: true) }
        var selection = TaskSessionCleanupSelection()
        for row in items { selection.acceptPreview(row) }
        #expect(selection.selected.count == 500)
        selection.set(items, checked: false)
        #expect(selection.selected.isEmpty)
        selection.restoreRecommendations(items)
        #expect(selection.selected.count == 500)
        #expect(!selection.selected.contains("row-500"))
    }

    @Test func completedNoticeUndoesOnlyItsOwnRemainingItems() async throws {
        let cleanup = TaskSessionCleanup()
        let host = CleanupHost()
        let selected = try [choice("one", recommended: true), choice("two", recommended: false)]
        let started = cleanup.begin(projectId: "p", selected: selected, completedOnly: true,
            open: { host.client }, protected: { _ in [] }, completed: { _ in Issue.record("Undone") })
        #expect(started)
        let notice = try #require(cleanup.notices.first)
        let first = try #require(cleanup.batchUndoWindow(for: notice))
        cleanup.undo(first)
        #expect(!cleanup.isPending("one"))
        #expect(cleanup.isPending("two"))
        let updated = try #require(cleanup.notices.first)
        let second = try #require(cleanup.batchUndoWindow(for: updated))
        #expect(second.workerSessionID == "two")
        #expect(second.deadline == first.deadline)
        cleanup.undo(second, entireBatch: true)
        #expect(cleanup.notices.isEmpty)
        #expect(!cleanup.isPending("two"))
        #expect(cleanup.batchUndoWindow(for: updated) == nil)
        #expect(await host.submits.isEmpty)
    }

    @Test func preparedPageSelectsRecommendationsImmediatelyAndKeepsDraftsLocal() async throws {
        let prepared = try choice("cached", recommended: true)
        let local = try choice("draft", recommended: true)
        let other = try choice("extra", recommended: false)
        let blocked = try choice("dirty", recommended: true).retained("UNCOMMITTED_CHANGES")
        let client = TaskSessionCleanupClient { input, path in
            #expect(path == nil)
            #expect(input?.includeManual == true)
            #expect(input?.check == .start)
            #expect(input?.targets == nil)
            #expect(input?.verify == nil)
            return .init(requestId: nil, items: [prepared, local, other, blocked], next: nil, finished: nil)
        }
        let scope = TaskSessionCleanupScope(projectId: "p", completedOnly: true)
        let page = try await TaskSessionCleanup().page(scope, cursor: nil, client: client, protected: { items in
            #expect(items.map(\.id) == ["cached", "draft", "extra"])
            return ["draft"]
        })
        var selection = TaskSessionCleanupSelection()
        for item in page.items { selection.acceptPreview(item) }
        let rows = selection.rows(page.items, scope: scope, query: "", onlySelected: false, failure: nil)
        #expect(rows.chosen.map(\.id) == ["cached"])
        #expect(rows.other.map(\.id) == ["extra"])
        #expect(rows.protected.map(\.reason) == ["LOCAL_DRAFT", "UNCOMMITTED_CHANGES"])
        selection.set(rows.chosen, checked: false)
        selection.set(rows.other, checked: true)
        #expect(selection.selected == ["extra"])
    }

    @Test func liveChecksShowProgressPublishRecommendationsAndRespectEdits() async throws {
        let scope = TaskSessionCleanupScope(projectId: "p", completedOnly: true)
        let cleanup = TaskSessionCleanup()
        let cached = try choice("cached", recommended: true)
        let waiting = try JSONDecoder().decode([TaskSessionCleanupItem].self, from: Data("""
            [{"workerSessionId":"fix","logicalSessionId":"fix","sessionId":"session:fix",
              "state":"retained","reason":"CLEANUP_PENDING_INSPECTION","checking":"inspecting"},
             {"workerSessionId":"note","logicalSessionId":"note","sessionId":"session:note",
              "state":"eligible","stamp":"preview","checking":"reviewing"}]
            """.utf8))
        let initial = TaskSessionCleanupClient { input, _ in
            #expect(input?.check == .start && input?.includeManual == true)
            return .init(requestId: nil, items: [cached] + waiting, next: nil, finished: nil)
        }
        let page = try await cleanup.page(scope, cursor: nil, client: initial, protected: { _ in [] })
        var preview = TaskSessionCleanupPreview()
        preview.append(page.items, completedOnly: true)
        #expect(preview.total == 2 && preview.completed == 0 && preview.inspecting == 1)
        #expect(preview.selection.selected == ["cached"])
        let fix = try choice("fix", recommended: true)
        let partial = TaskSessionCleanupClient { body, _ in
            #expect(body?.check == .progress && body?.verify == nil)
            let targets = Dictionary(uniqueKeysWithValues: (body?.targets ?? []).map { ($0.workerSessionId, $0.checking?.rawValue ?? "") })
            #expect(targets.count == 2)
            #expect(targets["fix"] == "inspecting")
            #expect(targets["note"] == "reviewing")
            return .init(requestId: nil, items: [fix], next: nil, finished: nil)
        }
        let first = try await cleanup.updates(scope, preview: preview, client: partial, protected: { items in
            #expect(items.map(\.id) == ["fix"])
            return []
        })
        try preview.apply(first)
        #expect(preview.completed == 1 && preview.inspecting == 0 && preview.isChecking)
        #expect(preview.selection.selected == ["cached","fix"])
        preview.selection.set([fix], checked: false)
        let note = try choice("note", recommended: true)
        let finish = TaskSessionCleanupClient { input, _ in
            #expect(input?.targets?.map(\.workerSessionId) == ["note"])
            return .init(requestId: nil, items: [note], next: nil, finished: nil)
        }
        let last = try await cleanup.updates(scope, preview: preview, client: finish, protected: { _ in [] })
        try preview.apply(last)
        #expect(!preview.isChecking && preview.completed == preview.total)
        #expect(preview.items.map(\.id) == ["cached","fix","note"])
        #expect(preview.selection.selected == ["cached"])
        let all = preview.items
        preview.selection.restoreRecommendations(all)
        #expect(preview.selection.selected == ["cached","fix","note"])
        let unused = TaskSessionCleanupClient { _,_ in throw ClientConnectionError.invalidResponse }
        let empty = try await cleanup.updates(scope, preview: preview, client: unused, protected: { _ in [] })
        #expect(empty.isEmpty)
    }

    @Test func progressRetainsChangedTargetsAndDraftsAndStopsWhenModelIsUnavailable() async throws {
        let scope = TaskSessionCleanupScope(projectId: "p", completedOnly: true)
        let cleanup = TaskSessionCleanup()
        let pending = try JSONDecoder().decode([TaskSessionCleanupItem].self, from: Data("""
            [{"workerSessionId":"a","logicalSessionId":"a","sessionId":"session:a","state":"eligible","stamp":"old","checking":"reviewing"},
             {"workerSessionId":"b","logicalSessionId":"b","sessionId":"session:b","state":"eligible","stamp":"preview","checking":"reviewing"},
             {"workerSessionId":"c","logicalSessionId":"c","sessionId":"session:c","state":"eligible","stamp":"preview","checking":"reviewing"}]
            """.utf8))
        var preview = TaskSessionCleanupPreview()
        preview.append(pending, completedOnly: true)
        preview.selection.set(pending, checked: true)
        let unavailable = try JSONDecoder().decode(TaskSessionCleanupItem.self, from: Data("""
            {"workerSessionId":"c","logicalSessionId":"c","sessionId":"session:c","state":"eligible","stamp":"preview","checking":"unavailable"}
            """.utf8))
        let values = try [unavailable, choice("b", recommended: true), choice("a", recommended: true)]
        let client = TaskSessionCleanupClient { _, _ in
            .init(requestId: nil, items: values, next: nil, finished: nil)
        }
        let changes = try await cleanup.updates(scope, preview: preview, client: client, protected: { _ in ["b"] })
        try preview.apply(changes)
        #expect(preview.items.map(\.reason) == ["CLEANUP_SCOPE_CHANGED","LOCAL_DRAFT",nil])
        #expect(preview.selection.selected == ["c"])
        #expect(!preview.isChecking && preview.unavailable == 1)
    }

    @Test func remoteWorkspacePreservesTheCheckAndScopesProgressTargets() async throws {
        let device = ClientSharedHost(hostId: UUID(), name: "Test", scope: "workspace", principalId: UUID())
        let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!), data: { request in
            let url = try #require(request.url)
            #expect(url.path.hasSuffix("/api/client/v1/session-cleanups/preview"))
            let data = try #require(request.httpBody)
            let input = try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any])
            #expect(input["projectId"] as? String == "work:one")
            #expect(input["includeManual"] as? Bool == true)
            #expect(input["intent"] as? String == "completed")
            let result: String
            if input["check"] as? String == "start" {
                #expect(input["targets"] == nil)
                result = #"{"schemaVersion":1,"items":[{"logicalSessionId":"logical:row","workerSessionId":"logical:row","sessionId":"runtime:1","state":"eligible","stamp":"s","checking":"reviewing"}]}"#
            } else {
                #expect(input["check"] as? String == "progress")
                let targets = try #require(input["targets"] as? [[String: String]])
                #expect(targets == [["logicalSessionId":"logical:row","workerSessionId":"logical:row","checking":"reviewing"]])
                result = #"{"schemaVersion":1,"items":[{"logicalSessionId":"logical:row","workerSessionId":"logical:row","sessionId":"runtime:1","state":"eligible","stamp":"s","recommendCleanup":true}]}"#
            }
            return (Data(result.utf8), HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }, bytes: { _ in throw ClientConnectionError.invalidResponse })
        let route = try transport.workspaceTransport(to: device)
        let deviceScope = try #require(route.workspaceScope)
        let client = try TaskSessionCleanupClient(workspace: route)
        let scope = TaskSessionCleanupScope(projectId: deviceScope.scopedID("work:one"), completedOnly: true)
        let cleanup = TaskSessionCleanup()
        let page = try await cleanup.page(scope, cursor: nil, client: client, protected: { _ in [] })
        var preview = TaskSessionCleanupPreview()
        preview.append(page.items, completedOnly: true)
        #expect(preview.isChecking && preview.selection.selected.isEmpty)
        let changes = try await cleanup.updates(scope, preview: preview, client: client, protected: { _ in [] })
        try preview.apply(changes)
        #expect(!preview.isChecking)
        #expect(preview.selection.selected == [deviceScope.scopedID("logical:row")])
    }

    @Test func manuallyChosenUnreviewedTaskSubmitsWithoutModelPolling() async throws {
        let waiting = try choice("one", recommended: false)
        let cleanup = TaskSessionCleanup(grace: .milliseconds(2))
        let host = CleanupHost()
        var manual = TaskSessionCleanupSelection()
        manual.acceptPreview(waiting)
        #expect(manual.selected.isEmpty)
        manual.set([waiting], checked: true)
        let rows = manual.rows([waiting], scope: .init(projectId: "p", completedOnly: true),
                               query: "", onlySelected: false, failure: nil)
        let started = cleanup.begin(projectId: "p", selected: rows.chosen, completedOnly: true,
            open: { host.client }, protected: { _ in [] }, completed: { _ in })
        #expect(started)
        for _ in 0..<100 where cleanup.isPending("one") { try await Task.sleep(for: .milliseconds(10)) }
        #expect(await host.submittedTargets == [["one"]])
        #expect(await host.previews == 0)
        #expect(cleanup.notices.first?.completedOnly == true)
        #expect(cleanup.notices.first?.deleted == 1)
    }

    @Test func completedSelectionKeepsItsIntentWithoutRepeatingPreparedWorkspaceChecks() async throws {
        let scope = TaskSessionCleanupScope(projectId: "p", completedOnly: true)
        for draft in [false, true] {
            let cleanup = TaskSessionCleanup(grace: .milliseconds(2))
            let host = CleanupHost()
            let page = try await cleanup.page(scope, cursor: nil, client: host.client, protected: { _ in [] })
            #expect(page.items.map(\.reviewReason) == ["Small fix delivered", "Still discussing"])
            let ready = page.items.filter { $0.state == .eligible }
            #expect(ready.map(\.id) == ["one"])
            let started = cleanup.begin(projectId: "p", selected: ready, completedOnly: scope.completedOnly, open: { host.client },
                protected: { _ in draft ? ["one"] : [] }, review: { _ in Issue.record("never switch to single"); return false },
                completed: { _ in })
            #expect(started)
            for _ in 0..<100 where cleanup.isPending("one") { try await Task.sleep(for: .milliseconds(10)) }
            #expect(await host.intents == (draft ? ["completed"] : ["completed", "completed"]))
            #expect(await host.submits.count == (draft ? 0 : 1))
            #expect(cleanup.notices.first?.items.first?.reason == (draft ? "LOCAL_DRAFT" : nil))
        }
    }

    @Test func unpreparedSessionsAreRetainedWithoutPollingOrRepeatingGitChecks() async throws {
        let pending = item("pending")
        let ready = try choice("ready", recommended: true)
        let client = TaskSessionCleanupClient { body, path in
            #expect(path == nil)
            #expect(body?.targets == nil)
            #expect(body?.verify == nil)
            return .init(requestId: nil, items: [pending, ready], next: nil, finished: nil)
        }
        let scope = TaskSessionCleanupScope(projectId: "p", completedOnly: true)
        let page = try await TaskSessionCleanup().page(scope, cursor: nil, client: client, protected: { _ in [] })
        #expect(page.items.first?.reason == "CLEANUP_PENDING_INSPECTION")
        #expect(page.items.first?.state == .retained)
        #expect(page.items.last?.stamp == ready.stamp)
        #expect(page.items.last?.state == .eligible)
    }

    @Test func previousHostRequiringDeviceAcknowledgementRequestsAnUpdate() async throws {
        let legacy = item("one").retained("CLEANUP_DEVICE_PROTECTION")
        let client = TaskSessionCleanupClient { body, path in
            #expect(path == nil)
            #expect(body?.intent == .completed)
            return .init(requestId: nil, items: [legacy], next: nil, finished: nil)
        }
        let scope = TaskSessionCleanupScope(projectId: "p", completedOnly: true)
        let cleanup = TaskSessionCleanup()
        await #expect(throws: ClientUpdateRequired(target: .backend, feature: "sessions.cleanup")) {
            _ = try await cleanup.page(scope, cursor: nil, client: client, protected: { _ in [] })
        }
    }

    @Test func oldHostRefusalCannotFallBackToOrdinaryBatch() async throws {
        let cleanup = TaskSessionCleanup()
        let client = TaskSessionCleanupClient { body, _ in
            #expect(body?.intent == .completed)
            throw ClientServiceFailure(statusCode: 400, code: "CLEANUP_INVALID_SCOPE")
        }
        await #expect(throws: ClientUpdateRequired(target: .backend, feature: "sessions.cleanup")) {
            _ = try await cleanup.page(.init(projectId: "p", completedOnly: true), cursor: nil, client: client, protected: { _ in [] })
        }
    }

    @Test func stoppedSessionsCanStartCountdownAndConfirmationDefaultsToRetention() {
        for state in [SessionExecutionState.complete, .failed, .cancelled] {
            #expect(TaskDeletionConfirmationPolicy.canBeginCountdown(state))
        }
        for state: SessionExecutionState? in [.running, .blocked, nil] {
            #expect(!TaskDeletionConfirmationPolicy.canBeginCountdown(state))
        }
        #expect(ClientWorkerSessionDeletion(requestId: "delete").artifactDisposition == "retain")
    }

    @Test func directDeletionSkipsDraftReadsAndChecksPermissionAgainBeforeSubmitting() async throws {
        for allowed in [true, false] {
            let cleanup = TaskSessionCleanup(grace: .milliseconds(20))
            let host = CleanupHost()
            cleanup.begin(projectId: "p", selected: [item("one")], open: { host.client },
                          protected: { _ in Issue.record("single deletion read drafts"); return ["one"] },
                          review: { _ in Issue.record("unexpected confirmation"); return false },
                          canSubmit: { allowed }, completed: { _ in })
            #expect(cleanup.undoWindow(workerSessionID: "one", sessionID: "session:one") != nil)
            for _ in 0..<100 where cleanup.isPending("one") { try await Task.sleep(for: .milliseconds(10)) }
            #expect(await host.intents == (allowed ? ["single", "single"] : ["single"]))
            #expect(await host.submits.count == (allowed ? 1 : 0))
            #expect(cleanup.notices.first?.items.first?.reason == (allowed ? nil : "DEVICE_AUTH_CHANGED"))
        }
    }

    @Test func independentUndoAndBackgroundCancellationNeverSubmit() async throws {
        let cleanup = TaskSessionCleanup()
        let host = CleanupHost()
        for id in ["one", "two"] {
            let began = cleanup.begin(projectId: "p", selected: [item(id), item(id)],
                open: { host.client }, protected: { _ in [] }, completed: { _ in Issue.record("cancelled") })
            #expect(began)
        }
        #expect(cleanup.hiddenWorkerSessionIDs.isEmpty)
        #expect(cleanup.revision == 0)
        #expect(cleanup.notices.count == 2)
        let first = try #require(cleanup.notices.last)
        #expect(first.items.count == 1)
        let window = try #require(cleanup.undoWindow(workerSessionID: "one", sessionID: "session:one"))
        #expect(window.requestID == first.id)
        #expect(window.duration == .seconds(5))
        #expect(cleanup.rowState(workerSessionID: "one", sessionID: "session:one") == .undo(window))
        let start = window.remaining(at: window.deadline.advanced(by: .seconds(-5)))
        #expect(start.fraction == 1 && start.seconds == 5)
        let middle = window.remaining(at: window.deadline.advanced(by: .milliseconds(-2500)))
        #expect(middle.fraction == 0.5 && middle.seconds == 3)
        #expect(window.remaining(at: window.deadline.advanced(by: .seconds(-2))).seconds == 2)
        #expect(window.remaining(at: window.deadline.advanced(by: .milliseconds(-1))).seconds == 1)
        let end = window.remaining(at: window.deadline)
        #expect(end.fraction == 0 && end.seconds == 0)
        #expect(cleanup.undoWindow(workerSessionID: "one", sessionID: "session:other") == nil)
        #expect(cleanup.isPending("one") && cleanup.isPending("two"))
        cleanup.undo(window)
        #expect(!cleanup.isPending("one") && cleanup.isPending("two"))
        #expect(cleanup.rowState(workerSessionID: "one", sessionID: "session:one") == nil)
        #expect(cleanup.revision == 0)
        cleanup.cancelUnsent()
        await Task.yield()
        #expect(cleanup.notices.isEmpty)
        #expect(cleanup.hiddenWorkerSessionIDs.isEmpty)
        #expect(await host.submits.isEmpty)
    }

    @Test func undoingOneRowKeepsTheBatchAndCannotCancelANewerRequest() async throws {
        let cleanup = TaskSessionCleanup(grace: .milliseconds(60))
        let host = CleanupHost()
        var submitted: [String] = []
        cleanup.begin(projectId: "p", selected: [item("one"), item("two")], open: { host.client },
                      protected: { rows in
                          #expect(rows.map(\.id) == ["one"])
                          return []
                      }, submitting: { rows in
                          submitted = rows.map(\.id)
                          #expect(cleanup.hiddenWorkerSessionIDs == ["one"])
                          #expect(cleanup.undoWindow(workerSessionID: "one", sessionID: "session:one") == nil)
                      }, completed: { _ in })
        let window = try #require(cleanup.undoWindow(workerSessionID: "two", sessionID: "session:two"))
        #expect(cleanup.canUndoBatch(window))
        let duplicate = cleanup.begin(projectId: "p", selected: [item("two")], open: { host.client },
                                      protected: { _ in [] }, completed: { _ in Issue.record("duplicate") })
        #expect(!duplicate)
        cleanup.undo(window)
        #expect(cleanup.notices.first?.items.map(\.id) == ["one"])
        cleanup.begin(projectId: "p", selected: [item("two"), item("three")], open: { host.client },
                      protected: { _ in [] }, completed: { _ in Issue.record("cancelled batch") })
        cleanup.undo(window)
        let replacement = try #require(cleanup.undoWindow(workerSessionID: "two", sessionID: "session:two"))
        #expect(replacement.requestID != window.requestID)
        cleanup.undo(replacement, entireBatch: true)
        #expect(!cleanup.isPending("two") && !cleanup.isPending("three"))
        #expect(cleanup.isPending("one") && submitted.isEmpty && cleanup.hiddenWorkerSessionIDs.isEmpty)
        for _ in 0..<100 where cleanup.isPending("one") { try await Task.sleep(for: .milliseconds(10)) }
        #expect(submitted == ["one"])
        #expect(await host.submittedTargets == [["one"]])
        #expect(await host.intents.last == "batch")
        #expect(cleanup.notices.first?.deleted == 1)
        #expect(cleanup.hiddenWorkerSessionIDs.isEmpty)
    }

    @Test(arguments: ["UNCOMMITTED_CHANGES", "UNTRACKED_FILES", "NOT_MERGED_INTO_MAIN", "NOT_DELIVERED_TO_PARENT"])
    func singleRowReviewsCodeLossWithoutSubmittingOrHiding(_ risk: String) async throws {
        let cleanup = TaskSessionCleanup()
        var review: String?
        let client = TaskSessionCleanupClient { body, _ in
            #expect(body?.verify == false)
            #expect(body?.requestId == nil)
            let retained = try JSONDecoder().decode(TaskSessionCleanupItem.self, from: Data("""
                {"workerSessionId":"one","logicalSessionId":"logical:one","sessionId":"session:one",
                 "state":"retained","reason":"\(risk)"}
                """.utf8))
            return .init(requestId: nil, items: [retained], next: nil, finished: nil)
        }
        cleanup.begin(projectId: "p", selected: [item("one")], open: { client }, protected: { _ in [] },
                      review: { reason in
                          #expect(!cleanup.isPending("one"))
                          #expect(cleanup.rowState(workerSessionID: "one", sessionID: "session:one") == nil)
                          review = reason
                          return true
                      }, submitting: { _ in Issue.record("unsafe submit") },
                      completed: { _ in Issue.record("duplicate notice") })
        for _ in 0..<100 where cleanup.isPending("one") { try await Task.sleep(for: .milliseconds(10)) }
        #expect(review == risk)
        #expect(cleanup.notices.isEmpty && cleanup.revision == 0)
    }

    @Test(arguments: ["UNCOMMITTED_CHANGES", "UNTRACKED_FILES", "NOT_MERGED_INTO_MAIN", "NOT_DELIVERED_TO_PARENT"])
    func riskAtCommitRequiresReviewButAChangedTargetCannotOpenAnotherDeletion(_ risk: String) async throws {
        for changed in [false, true] {
            let cleanup = TaskSessionCleanup(grace: .milliseconds(5))
            let host = CleanupHost()
            var reviews: [String] = []
            let client = TaskSessionCleanupClient { body, id in
                if body?.requestId == nil, !changed { return try await host.handle(body, id) }
                let result = try JSONDecoder().decode(TaskSessionCleanupItem.self, from: Data("""
                    {"workerSessionId":"one","logicalSessionId":"logical:one","sessionId":"\(changed ? "session:replacement" : "session:one")",
                     "state":"retained","reason":"\(risk)"}
                    """.utf8))
                return .init(requestId: body?.requestId, items: [result], next: nil, finished: true)
            }
            cleanup.begin(projectId: "p", selected: [item("one")], open: { client }, protected: { _ in [] },
                          review: { reviews.append($0); return true },
                          submitting: { _ in Issue.record("Code review must not move the selection") },
                          completed: { _ in })
            for _ in 0..<100 where cleanup.isPending("one") { try await Task.sleep(for: .milliseconds(10)) }
            #expect(cleanup.revision == 0)
            #expect(reviews == (changed ? [] : [risk]))
            #expect(cleanup.notices.first?.items.first?.reason == (changed ? "CLEANUP_SCOPE_CHANGED" : nil))
            #expect(cleanup.hiddenWorkerSessionIDs.isEmpty)
        }
    }

    @Test func singleSelectionStaysPendingUntilItsReceiptArrives() async throws {
        let cleanup = TaskSessionCleanup(grace: .milliseconds(1))
        let host = CleanupHost()
        let (gate, release) = AsyncStream<Void>.makeStream()
        defer { release.finish() }
        let client = TaskSessionCleanupClient { body, id in
            if body?.requestId != nil {
                for await _ in gate { break }
            }
            return try await host.handle(body, id)
        }
        var moved = false
        cleanup.begin(projectId: "p", selected: [item("one")], open: { client }, protected: { _ in [] },
                      review: { _ in Issue.record("Safe deletion opened a sheet"); return false },
                      submitting: { _ in moved = true }, completed: { notice in
                          #expect(notice.deleted == 1)
                          #expect(cleanup.rowState(workerSessionID: "one", sessionID: "session:one") == .syncing)
                          cleanup.dismiss(notice.id)
                          #expect(cleanup.rowState(workerSessionID: "one", sessionID: "session:one") == .syncing)
                      })
        for _ in 0..<100 where cleanup.notices.first?.phase != .processing {
            try await Task.sleep(for: .milliseconds(5))
        }
        #expect(cleanup.notices.first?.phase == .processing)
        #expect(cleanup.undoWindow(workerSessionID: "one", sessionID: "session:one") == nil)
        #expect(cleanup.rowState(workerSessionID: "one", sessionID: "session:one") == .processing)
        #expect(cleanup.rowState(workerSessionID: "one", sessionID: "session:replacement") == nil)
        #expect(cleanup.rowState(workerSessionID: "two", sessionID: "session:one") == nil)
        #expect(cleanup.isPending("one") && cleanup.hiddenWorkerSessionIDs.isEmpty && !moved)
        let duplicate = cleanup.begin(projectId: "p", selected: [item("one")], open: { client },
                                      protected: { _ in [] }, completed: { _ in Issue.record("duplicate delete") })
        #expect(!duplicate)
        release.yield(())
        for _ in 0..<100 where cleanup.isPending("one") { try await Task.sleep(for: .milliseconds(5)) }
        #expect(!cleanup.isPending("one") && moved)
        #expect(cleanup.rowState(workerSessionID: "one", sessionID: "session:one") == nil)
        #expect(await host.submits.count == 1)
    }

    @Test func pendingReceiptWithoutRuntimeIDKeepsTheOriginalRowUntilReview() async throws {
        let cleanup = TaskSessionCleanup(grace: .milliseconds(5))
        let host = CleanupHost()
        let pending = try JSONDecoder().decode(TaskSessionCleanupItem.self, from:
            Data(#"{"workerSessionId":"one","logicalSessionId":"logical:one","state":"pending"}"#.utf8))
        let client = TaskSessionCleanupClient { body, id in
            if let id {
                return .init(requestId: id, items: [pending.retained("NOT_MERGED_INTO_MAIN")], next: nil, finished: true)
            }
            if let request = body?.requestId {
                return .init(requestId: request, items: [pending], next: nil, finished: false)
            }
            return try await host.handle(body, id)
        }
        var reviews: [String] = []
        cleanup.begin(projectId: "p", selected: [item("one")], open: { client }, protected: { _ in [] },
                      review: { reason in
                          #expect(cleanup.rowState(workerSessionID: "one", sessionID: "session:one") == nil)
                          reviews.append(reason)
                          return true
                      }, submitting: { _ in Issue.record("Moved selection before review") },
                      completed: { _ in Issue.record("Unexpected completion") })
        for _ in 0..<100 where cleanup.notices.first?.items.first?.state != .pending {
            try await Task.sleep(for: .milliseconds(5))
        }
        #expect(cleanup.notices.first?.items.first?.state == .pending)
        #expect(cleanup.rowState(workerSessionID: "one", sessionID: "session:one") == .processing)
        #expect(cleanup.rowState(workerSessionID: "one", sessionID: "session:other") == nil)
        #expect(cleanup.rowState(workerSessionID: "one", sessionID: nil) == nil)
        #expect(cleanup.hiddenWorkerSessionIDs.isEmpty && reviews.isEmpty)
        for _ in 0..<200 where cleanup.isPending("one") { try await Task.sleep(for: .milliseconds(10)) }
        #expect(reviews == ["NOT_MERGED_INTO_MAIN"])
        #expect(cleanup.notices.isEmpty && !cleanup.isPending("one"))
    }

    @Test func nonCodeResultsUseTheNoticeWithoutOpeningADeletionSheet() async throws {
        for (state, reason) in [("deleted", "WORKTREE_RETAINED_FOR_PROCESS"), ("retained", "TASK_BACKGROUND_STOP_INCOMPLETE"),
                                ("retained", "RESOURCE_BUSY"), ("retained", "WORKTREE_UNAVAILABLE"),
                                ("retained", "PROVIDER_UNAVAILABLE"), ("retained", "RELATED_SESSIONS"),
                                ("retained", "GIT_OPERATION_IN_PROGRESS")] {
            let cleanup = TaskSessionCleanup(grace: .milliseconds(5))
            let host = CleanupHost()
            let client = TaskSessionCleanupClient { body, id in
                if body?.requestId == nil { return try await host.handle(body, id) }
                let item = try JSONDecoder().decode(TaskSessionCleanupItem.self, from: Data("""
                    {"workerSessionId":"one","logicalSessionId":"logical:one","state":"\(state)","reason":"\(reason)"}
                    """.utf8))
                return .init(requestId: body?.requestId, items: [item], next: nil, finished: true)
            }
            cleanup.begin(projectId: "p", selected: [item("one")], open: { client }, protected: { _ in [] },
                          review: { _ in Issue.record("unexpected non-code confirmation"); return true }, completed: { _ in })
            for _ in 0..<100 where cleanup.isPending("one") { try await Task.sleep(for: .milliseconds(10)) }
            let notice = try #require(cleanup.notices.first)
            #expect(cleanup.rowState(workerSessionID: "one", sessionID: "session:one") == nil)
            #expect(notice.keptOccupiedWorktree == (state == "deleted"))
            #expect(notice.items.first?.reason == reason)
        }
    }

    @Test func draftCreatedBeforeExpiryIsPreserved() async throws {
        let cleanup = TaskSessionCleanup(grace: .milliseconds(5))
        let host = CleanupHost()
        cleanup.begin(projectId: "p", selected: [item("one")], open: { host.client }, protected: { _ in ["one"] },
                      completed: { _ in })
        for _ in 0..<100 where cleanup.isPending("one") { try await Task.sleep(for: .milliseconds(10)) }
        #expect(cleanup.hiddenWorkerSessionIDs.isEmpty)
        #expect(cleanup.notices.first?.items.first?.reason == "LOCAL_DRAFT")
        #expect(await host.submits.isEmpty)
    }

    @Test func expirationClosesUndoAndLostReplyReadsOnlyTheOriginalReceipt() async throws {
        let cleanup = TaskSessionCleanup(grace: .milliseconds(5))
        let host = CleanupHost(loseReply: true)
        cleanup.begin(projectId: "p", selected: [item("one"), item("two")], open: { host.client },
                      protected: { _ in ["two"] }, completed: { _ in })
        let window = try #require(cleanup.undoWindow(workerSessionID: "one", sessionID: "session:one"))
        let id = window.requestID
        for _ in 0..<100 where cleanup.notices.first?.phase != .reconciling { try await Task.sleep(for: .milliseconds(5)) }
        cleanup.undo(window)
        #expect(cleanup.rowState(workerSessionID: "one", sessionID: "session:one") == .reconciling)
        #expect(cleanup.rowState(workerSessionID: "two", sessionID: "session:two") == nil)
        #expect(cleanup.notices.first?.id == id)
        for _ in 0..<300 where cleanup.notices.first?.phase != .finished { try await Task.sleep(for: .milliseconds(10)) }
        #expect(await host.submits == [id])
        #expect(await host.reads == [id])
        #expect(cleanup.notices.first?.deleted == 1)
        #expect(cleanup.notices.first?.retained == 1)
        #expect(cleanup.hiddenWorkerSessionIDs.isEmpty)
    }

    @Test func cancelledPreviewReturningLateCannotSubmit() async throws {
        let cleanup = TaskSessionCleanup()
        let host = CleanupHost()
        let returned = AsyncStream<Void>.makeStream()
        let began = cleanup.begin(projectId: "p", selected: [item("one")], open: {
            defer { returned.continuation.finish() }
            let window = try #require(cleanup.undoWindow(workerSessionID: "one", sessionID: "session:one"))
            cleanup.undo(window)
            await Task.yield()
            #expect(Task.isCancelled)
            return host.client
        }, protected: { _ in [] }, completed: { _ in Issue.record("late result") })
        try #require(began)
        for await _ in returned.stream {}
        #expect(cleanup.notices.isEmpty)
        #expect(await host.previews == 0)
        #expect(cleanup.hiddenWorkerSessionIDs.isEmpty)
        #expect(await host.submits.isEmpty)
    }

    @Test func forkDependencyKeepsTheExactReasonAndIsNotCountedAsDeleted() async throws {
        let cleanup = TaskSessionCleanup(grace: .milliseconds(5))
        let host = CleanupHost()
        let client = TaskSessionCleanupClient { body, id in
            guard let requestID = body?.requestId else { return try await host.handle(body, id) }
            let item = try JSONDecoder().decode(TaskSessionCleanupItem.self, from: Data("""
                {"workerSessionId":"one","logicalSessionId":"logical:one","state":"attention","reason":"SESSION_FORK_DEPENDENCY"}
                """.utf8))
            return .init(requestId: requestID, items: [item], next: nil, finished: true)
        }
        cleanup.begin(projectId: "p", selected: [item("one")], open: { client },
                      protected: { _ in [] }, completed: { _ in })
        for _ in 0..<100 where cleanup.isPending("one") { try await Task.sleep(for: .milliseconds(10)) }
        let notice = try #require(cleanup.notices.first)
        #expect(notice.deleted == 0)
        #expect(notice.attention == 1)
        #expect(notice.items.first?.reason == "SESSION_FORK_DEPENDENCY")
        #expect(notice.items.first?.title == "one")
        #expect(cleanup.hiddenWorkerSessionIDs.isEmpty)
    }
}
