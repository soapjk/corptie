import Foundation
import Testing
@testable import CorptieClientCore

struct SessionAPITests {
    @Test func taskCreationSharesBusinessFieldsAndKeepsSourceAndDestinationDistinct() throws {
        var input = ClientWorkerSessionCreation(requestId: "session:1", projectId: "p", title: "Task", mainRoleId: "r", providerId: "provider")
        input.parentWorkerSessionId = "task:parent"
        #expect(throws: ClientServiceFailure.self) { try JSONEncoder().encode(input.directUserRequest) }
        input.parentWorkerSessionId = "logical:parent"
        input.model = "model"
        func fields(_ value: some Encodable) throws -> [String: String] {
            try JSONDecoder().decode([String: String].self, from: JSONEncoder().encode(value))
        }
        var paired = try fields(input.pairedRequest)
        var local = try fields(input.directUserRequest)
        let requestID = paired.removeValue(forKey: "requestId")
        let id = local.removeValue(forKey: "id")
        let key = local.removeValue(forKey: "idempotencyKey")
        #expect(requestID == "session:1")
        #expect(id == requestID && key == requestID)
        #expect(paired == local)
        #expect(local["mainAgentId"] == "r")
        #expect(local["parentWorkerSessionId"] == nil)
        #expect(local["parentLogicalSessionId"] == "logical:parent")
        #expect(local["parentTaskId"] == nil)
        let raw = #"{"schemaVersion":1,"requestId":"session:1","sessionId":"source","kind":"create_task","status":"completed","updatedAt":"now","taskResult":{"projectId":"p","workerSessionId":"session:1","sessionId":"thread","logicalSessionId":"session:1"}}"#
        let receipt = try JSONDecoder().decode(ClientCommandReceipt.self, from: Data(raw.utf8))
        #expect(receipt.matchesWorkerSessionCreation(input, sourceSessionID: "source"))
        #expect(!receipt.matchesWorkerSessionCreation(input, sourceSessionID: "other"))
        #expect(receipt.completedWorkerSession(in: "other") == nil)
        let result = try #require(receipt.completedWorkerSession(in: "p"))
        #expect(result.deliverySessionID == "session:1")
        #expect(result.sessionId == "thread")
        let current = raw.replacingOccurrences(of: "create_task", with: "create_worker_session")
            .replacingOccurrences(of: "taskResult", with: "workerSessionResult")
        let recovered = try JSONDecoder().decode(ClientCommandReceipt.self, from: Data(current.utf8))
        #expect(recovered.matchesWorkerSessionCreation(input, sourceSessionID: "source"))
        #expect(recovered.completedWorkerSession(in: "p") == result)
        #expect(!recovered.matchesWorkerSessionCreation(input, sourceSessionID: "other"))
        let mixed = current.replacingOccurrences(of: #""workerSessionResult":"#,
            with: #""taskResult":{"workerSessionId":"logical:other","projectId":"p","sessionId":"other"},"workerSessionResult":"#)
        let conflict = try JSONDecoder().decode(ClientCommandReceipt.self, from: Data(mixed.utf8))
        #expect(!conflict.matchesWorkerSessionCreation(input, sourceSessionID: "source"))
        #expect(conflict.completedWorkerSession(in: "p") == nil)
        let legacy = try JSONDecoder().decode(ClientWorkerSessionCreationResult.self,
            from: Data(#"{"taskId":"task:old","sessionId":"thread","projectId":"p"}"#.utf8))
        #expect(legacy.workerSessionId == nil)
        #expect(legacy.deliverySessionID == "thread")
        #expect(throws: ClientConnectionError.self) {
            try JSONDecoder().decode(ClientCommandReceipt.self,
                from: Data(raw.replacingOccurrences(of: #""logicalSessionId":"session:1""#, with: #""logicalSessionId":"session:other""#).utf8))
        }
    }

    @Test func workerReservationsDoNotInventRuntimeRowsOrShadowOwnership() async throws {
        let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://localhost")!), data: { request in
            let url = try #require(request.url)
            #expect(url.path == "/client/v1/worker-sessions")
            let page = #"""
            {"schemaVersion":1,"items":[{"id":"session:worker","parentWorkerSessionId":"logical:parent","projectId":"p",
              "title":"Queued","lifecycleState":"todo","executionStatus":"idle","updatedAt":"now"}],"hasMore":false}
            """#
            return (Data(page.utf8), HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }, bytes: { _ in throw CancellationError() })
        let page = try await ClientInventory(transport: transport).workerSessions()
        let worker = try #require(page.items.first)
        #expect(worker.logicalSessionId == worker.id)
        #expect(worker.parentLogicalSessionId == "logical:parent")
        #expect(worker.currentSessionId == nil)

        func runtime(_ fields: String) throws -> ClientSession {
            let row = #"""
            {"id":"session:row","title":"Main","executionStatus":"idle","updatedAt":"now","sessionKind":"worker",
             "workerSessionId":"logical:owner"\#(fields)}
            """#
            return try JSONDecoder().decode(ClientSession.self, from: Data(row.utf8))
        }
        let main = try runtime("")
        #expect(main.id == "session:row")
        #expect(main.logicalSessionId == "logical:owner")
        let shadow = try runtime(#","logicalSessionId":"session:shadow","sessionPurpose":"coordinationShadow""#)
        #expect(shadow.logicalSessionId == "session:shadow")
        let delegated = try runtime(#","logicalSessionId":"session:delegated","shadowOwnerSessionId":"logical:owner""#)
        #expect(delegated.sessionPurpose == .coordinationShadow)
        #expect(delegated.logicalSessionId == "session:delegated")
        #expect(shadow.outlineParentID == "logical:owner")
        let restored = try JSONDecoder().decode(ClientSession.self, from: JSONEncoder().encode(delegated))
        #expect(restored.shadowOwnerSessionId == "logical:owner")
        #expect(restored.outlineParentID == "logical:owner")
        let partial = try runtime(#","sessionPurpose":"coordinationShadow""#)
        #expect(partial.logicalSessionId == nil)
        #expect(throws: ClientConnectionError.self) {
            try runtime(#","logicalSessionId":"logical:owner","sessionPurpose":"coordinationShadow""#)
        }
        #expect(throws: ClientConnectionError.self) {
            try runtime(#","logicalSessionId":"session:shadow","shadowOwnerSessionId":"logical:other""#)
        }
        let child = try runtime(#","parentWorkerSessionId":"session:parent""#)
        #expect(child.parentLogicalSessionId == "session:parent")
        #expect(throws: ClientConnectionError.self) { try runtime(#","logicalSessionId":"session:other""#) }
    }

    @Test func hierarchyKeepsPartialCrossProjectAndCyclicRowsReachable() {
        struct Row: Identifiable {
            var id: String
            var project: String
            var parent: String?
        }
        let rows = [
            Row(id: "child", project: "p", parent: "a"),
            Row(id: "a", project: "p", parent: "b"),
            Row(id: "b", project: "p", parent: "a"),
            Row(id: "other", project: "q", parent: "a"),
            Row(id: "missing", project: "p", parent: "not-loaded"),
            Row(id: "self", project: "p", parent: "self")
        ]
        let tree = SessionListHierarchy(rows, project: \.project, owner: \.id, parent: \.parent)
        let roots = rows.filter { tree.parentByID[$0.id] == nil }.map(\.id)
        #expect(roots == ["b", "other", "missing", "self"])
        #expect(tree.childrenByID == ["b": ["a"], "a": ["child"]])
    }

    @Test func pairedForkBindsPreviewToTheSelectedMessageAndSendsOnlyTheConfirmedFields() async throws {
        let selection = SessionForkSelection(sessionID: "session:public", itemID: "item:1")
        let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://localhost")!), data: { request in
            let url = try #require(request.url)
            #expect(url.path == "/client/v1/sessions/session:public/fork")
            let response: String
            if request.httpMethod == "GET" {
                let item = try #require(URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first)
                #expect(item.name == "itemId")
                response = #"""
                {"schemaVersion":1,"sourceSessionId":"session:public","sourceItemId":"item:1","sourceBindingId":"binding:1",
                 "kind":"worker","suggestedTitle":"Branch","providerName":"Test","sourceSessionTitle":"Parent",
                 "sourceTurnNumber":1,"sourceExcerpt":"Answer","hasWorktree":true}
                """#
            } else {
                #expect(request.httpMethod == "POST")
                let fields = try JSONDecoder().decode([String: String].self, from: #require(request.httpBody))
                #expect(fields == ["requestId":"request-123","itemId":"item:1","sourceBindingId":"binding:1",
                                   "title":"Branch"])
                response = #"{"sessionID":"session:fork"}"#
            }
            return (Data(response.utf8), HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }, bytes: { _ in throw CancellationError() })
        let api = ClientSessionForkAPI(transport: transport, route: .pairedDevice)
        await #expect(throws: ClientConnectionError.self) {
            try await api.preview(.init(sessionID: selection.sessionID, itemID: "item:stale"))
        }
        let preview = try await api.preview(selection)
        let receipt = try await api.create(selection, requestID: "request-123", sourceBindingID: preview.sourceBindingId,
            title: preview.suggestedTitle, returning: ClientSessionForkAPI.Created.self)
        #expect(receipt.sessionID == "session:fork")
    }

    @Test func pairedForkRejectsAnUnrelatedPreviewAndASourceEcho() async throws {
        let selection = SessionForkSelection(sessionID: "session:source", itemID: "item:1")
        let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://localhost")!), data: { request in
            let url = try #require(request.url)
            let reply = request.httpMethod == "GET"
                ? #"{"schemaVersion":1,"sourceSessionId":"session:other","sourceItemId":"item:1","sourceBindingId":"binding","kind":"worker","suggestedTitle":"Branch","providerName":"Test","sourceSessionTitle":"Parent","sourceTurnNumber":1,"sourceExcerpt":"Answer","hasWorktree":true}"#
                : #"{"sessionID":"session:source"}"#
            return (Data(reply.utf8), HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }, bytes: { _ in throw CancellationError() })
        let api = ClientSessionForkAPI(transport: transport, route: .pairedDevice)
        await #expect(throws: ClientConnectionError.self) { try await api.preview(selection) }
        await #expect(throws: ClientConnectionError.self) {
            try await api.create(selection, requestID: "request-123", sourceBindingID: "binding",
                                 title: "Branch", returning: ClientSessionForkAPI.Created.self)
        }
    }

    @Test func creationAcceptsOriginalAndSharedRepliesAtTheSameEndpoint() async throws {
        let receipt = #"{"schemaVersion":1,"requestId":"req","sessionId":"source","kind":"chat_create","status":"completed","updatedAt":"now","entityResult":{"sessionId":"created"}}"#
        for reply in [receipt, #"{"receipt":\#(receipt),"session":null}"#] {
            let api = ClientSessionAPI(transport: BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://localhost")!), data: { request in
                #expect(request.url?.path == "/client/v1/chats/create")
                #expect(request.httpMethod == "POST")
                #expect(request.value(forHTTPHeaderField: "Accept") == "application/json; profile=corptie-creation")
                let fields = try JSONDecoder().decode([String: String].self, from: #require(request.httpBody))
                #expect(fields["agentId"] == "role")
                return (Data(reply.utf8), HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
            }, bytes: { _ in throw CancellationError() }))
            let result = try await api.createChat(.init(requestId: "req", title: "Chat", roleId: "role", providerId: "provider"))
            #expect(result.entityResult?.sessionId == "created")
        }
        let project = #"{"id":"p","name":"Demo"}"#
        for reply in [project, #"{"project":\#(project),"receipt":null}"#] {
            let result = try JSONDecoder().decode(ClientCreatedProject<ClientWorkerSessionCreationOptions.Resource>.self, from: Data(reply.utf8))
            #expect(result.project.id == "p")
        }
    }

    @Test func searchAndTaskDefaultsKeepTheSameQueriesForBothRoutes() async throws {
        for paired in [false, true] {
            let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://localhost")!), data: { request in
                let url = try #require(request.url)
                let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
                let reply: String
                if url.lastPathComponent == "search" {
                    #expect(url.path == (paired ? "/client/v1/search" : "/search"))
                    #expect(query.contains(URLQueryItem(name: "projectId", value: "p")))
                    #expect(query.contains(URLQueryItem(name: "q", value: "abc")))
                    reply = #"{"schemaVersion":1,"query":"abc","indexState":"ready","items":[]}"#
                } else {
                    #expect(url.path == "/client/v1/provider-settings/task-creation")
                    #expect(query == [URLQueryItem(name: "providerId", value: "provider")])
                    reply = #"{"schemaVersion":2,"serverId":"device","revision":"revision","readOnly":false,"permissions":{"sandbox":"workspace-write","approvalPolicy":"on-request"},"permissionOverrides":{},"value":{},"providers":[],"models":[]}"#
                }
                return (Data(reply.utf8), HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
            }, bytes: { _ in throw CancellationError() })
            _ = try await ClientUnifiedSearchAPI(transport: transport, paired: paired).search(query: "abc", projectID: "p")
            _ = try await ClientTaskDefaultsAPI(transport: transport).readTaskDefaults(providerId: "provider")
        }
    }

    @Test func entityEditsOnlySendSuppliedFieldsAndKeepPairedRequestIdentity() throws {
        func fields(_ value: some Encodable) throws -> [String: Any] {
            try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(value)) as? [String: Any])
        }
        var task = ClientWorkerSessionUpdate()
        task.mainRoleId = "r"
        let local = try fields(task)
        #expect(local["mainAgentId"] as? String == "r")
        #expect(local["lifecycleState"] == nil)
        #expect(local["requestId"] == nil)
        let project = try fields(ClientProjectUpdate(requestId: "edit", description: ""))
        #expect(project["name"] == nil)
        #expect(project["description"] as? String == "")
        #expect(project["requestId"] as? String == "edit")
        let archive = try fields(ClientWorkerSessionArchive(archived: false))
        #expect(archive.count == 1 && archive["archived"] as? Bool == false)
    }

    @Test func messageScheduleOnlyEncodesAnExplicitExpiration() throws {
        let start = Date(timeIntervalSince1970: 1_800_000_000)
        let end = start.addingTimeInterval(7200)
        func body(_ schedule: ClientMessageSchedule) throws -> [String: Any] {
            let data = try JSONEncoder().encode(schedule)
            return try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
        }
        let once = try body(.init(runAt: start))
        #expect(once["expiresAt"] == nil && once["intervalSeconds"] == nil)
        let recurring = try body(.init(runAt: start, intervalSeconds: 3600))
        #expect(recurring["expiresAt"] == nil)
        #expect(recurring["intervalSeconds"] as? Int == 3600)
        let bounded = try body(.init(runAt: start, expiresAt: end, intervalSeconds: 3600))
        #expect(bounded["expiresAt"] as? String == end.ISO8601Format())
    }

    @Test func managementRejectsMissingOwnershipBeforeNetworkAndPreservesRequestIdentity() async throws {
        let api = ClientSessionAPI(transport: BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://localhost")!), data: { request in
            #expect(request.url?.path == "/client/v1/sessions/logical:owner/archive")
            let body = try JSONSerialization.jsonObject(with: #require(request.httpBody)) as? [String: Any]
            #expect(body?["requestId"] as? String == "original-request")
            #expect(body?["archived"] as? Bool == true)
            throw ClientServiceFailure(statusCode: 409, code: "STALE_SESSION_ROUTE")
        }, bytes: { _ in throw CancellationError() }))
        do {
            _ = try await api.workerSessionCommand(logicalSessionID: nil, command: .archive,
                body: ClientWorkerSessionArchive(requestId: "original-request", archived: true))
            Issue.record("Missing ownership must not submit")
        } catch let error as ClientServiceFailure { #expect(error.code == "SESSION_OWNERSHIP_UPGRADE_REQUIRED") }
        do {
            _ = try await api.workerSessionCommand(logicalSessionID: "logical:owner", command: .archive,
                body: ClientWorkerSessionArchive(requestId: "original-request", archived: true))
            Issue.record("Stale route must remain rejected")
        } catch let error as ClientServiceFailure { #expect(error.code == "STALE_SESSION_ROUTE") }
    }

    @Test func sessionOwnershipKeepsBusinessAndExecutionStatesIndependent() throws {
        let data = Data(#"{"id":"provider:old","logicalSessionId":"logical:stable","title":"Session","executionStatus":"idle","lifecycleState":"in_progress","parentLogicalSessionId":"logical:parent","routingVersion":4,"bindingId":"binding:current","updatedAt":"2026-12-10T00:00:00Z"}"#.utf8)
        let session = try JSONDecoder().decode(ClientSession.self, from: data)
        #expect(session.logicalSessionId == "logical:stable")
        #expect(session.lifecycleState == "in_progress")
        #expect(session.executionStatus == "idle")
        #expect(session.workerSessionId == nil)
        #expect(session.parentLogicalSessionId == "logical:parent")
        #expect(session.routingVersion == 4)
        #expect(session.bindingId == "binding:current")
    }

    @Test func restartKeepsItsKeyAndProviderTransportDoesNotReplayAStaleWrite() async throws {
        actor Recorder {
            var versions: [Int] = []
            func receive(_ request: URLRequest) throws -> (Data, HTTPURLResponse) {
                let url = try #require(request.url)
                #expect(request.httpMethod == "POST")
                let body = try #require(request.httpBody)
                let object = try JSONSerialization.jsonObject(with: body)
                let input = try #require(object as? [String: Any])
                if url.path.hasSuffix("/restart") {
                    #expect((input["idempotencyKey"] as? String)?.hasPrefix("session-restart:") == true)
                    return (Data(), HTTPURLResponse(url: url, statusCode: 202, httpVersion: nil, headerFields: nil)!)
                }
                #expect(url.path == "/client/v1/sessions/logical:one/composer")
                let change = try #require(input["switchProvider"] as? [String: Any])
                #expect(change["providerId"] as? String == "next")
                #expect(change["confirmed"] as? Bool == true)
                versions.append(try #require(input["expectedRoutingVersion"] as? Int))
                return (Data(#"{"code":"STALE_SESSION_ROUTE","session":{"version":2}}"#.utf8),
                        HTTPURLResponse(url: url, statusCode: 409, httpVersion: nil, headerFields: nil)!)
            }
        }
        let recorder = Recorder()
        let api = ClientSessionAPI(transport: BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://localhost")!),
            data: { try await recorder.receive($0) }, bytes: { _ in throw CancellationError() }))
        let restart = try await api.localControl(.restart, sessionID: "s")
        #expect(restart.1.statusCode == 202)
        await #expect(throws: ClientServiceFailure.self) {
            try await api.switchWorkspaceProvider(owner: "logical:one", sessionID: "s", version: 1, to: "next")
        }
        #expect(await recorder.versions == [1])
    }

    @Test(arguments: [true, false]) func localSessionOperationsPreserveRouteScope(loopback: Bool) async throws {
        let endpoint = try BackendEndpoint(URL(string: loopback ? "http://127.0.0.1" : "https://example.invalid")!)
        let api = ClientSessionAPI(transport: BackendTransport(endpoint: endpoint, data: { request in
            let url = try #require(request.url)
            if request.httpMethod == "POST" {
                #expect(loopback)
                #expect(url.path == "/sessions/s/actions/warm-message")
            } else {
                #expect(request.httpMethod == "GET" && url.path == "/client/v1/sessions/s/messages/m+1/withdrawn")
            }
            let reply = #"{"schemaVersion":1,"messageId":"m+1","text":"window","images":[]}"#
            return (Data(reply.utf8), HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }, bytes: { _ in throw ClientConnectionError.invalidResponse }))
        if loopback {
            try await api.warmLocalSession("s")
        } else {
            await #expect(throws: ClientConnectionError.outsideEndpoint) { try await api.warmLocalSession("s") }
        }
        let content = try await api.withdrawnMessage(sessionID: "s", messageID: "m+1")
        #expect(content.text == "window")
        #expect(content.images.isEmpty)
    }

    @Test func projectBindingsPreserveLegacyIDsAndEncodeOnlyCanonicalFields() throws {
        let data = Data(#"{"requestId":"r","projectId":"work:old","title":"T","mainAgentId":"agent:a","providerId":"p"}"#.utf8)
        let input = try JSONDecoder().decode(ClientWorkerSessionCreation.self, from: data)
        let encoded = try JSONEncoder().encode(input)
        let fields = try #require(JSONSerialization.jsonObject(with: encoded) as? [String: String])
        #expect(fields["projectId"] == "work:old")
        #expect(fields["workId"] == nil)

        let payload = #"{"attached":true,"projectId":"work:old","repositoryId":"repo:distinct"}"#
        let binding = try JSONDecoder().decode(ClientSessionWorktreeDetail.self, from: Data(payload.utf8))
        #expect(binding.projectId == "work:old")
        #expect(binding.repositoryId == "repo:distinct")
    }

    @Test func stateSnapshotKeepsProjectChatAndItsIndependentID() throws {
        let data = Data(#"{"schemaVersion":1,"revision":2,"projects":[{"id":"work:old","name":"X","status":"active","updatedAt":"now"}],"workerSessions":[],"sessions":[{"id":"s","title":"Chat","projectId":"work:old","sessionKind":"projectChat","executionStatus":"idle","updatedAt":"now"}]}"#.utf8)
        let snapshot = try JSONDecoder().decode(ClientStateSnapshot.self, from: data)
        #expect(snapshot.projects.first?.id == "work:old")
        #expect(snapshot.sessions.first?.projectId == "work:old")
        #expect(snapshot.sessions.first?.sessionKind == "projectChat")
    }

//     @Test func userMessageDirectoryUsesSharedCursorContractAndRejectsUnknownSchema() async throws {
//         for version in [1, 2] {
//             let endpoint = try BackendEndpoint(URL(string: "http://127.0.0.1:1234")!)
//             let transport = BackendTransport(endpoint: endpoint, data: { request in
//                 #expect(request.url?.path == "/client/v1/sessions/session:test/user-message-navigation")
//                 let query = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.queryItems
//                 #expect(query?.first(where: { $0.name == "cursor" })?.value == "cursor+中文")
//                 #expect(query?.first(where: { $0.name == "direction" })?.value == "newer")
//                 let body = "{\"schemaVersion\":\(version),\"items\":[],\"olderCursor\":\"older\",\"newerCursor\":null,\"scannedCount\":1024}"
//                 return (Data(body.utf8), HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
//             }, bytes: { _ in throw ClientConnectionError.invalidResponse })
//             do {
//                 let page = try await ClientSessionAPI(transport: transport).userMessageNavigation(
//                     sessionId: "session:test", cursor: "cursor+中文", direction: "newer")
//                 #expect(version == 1)
//                 #expect(page.items.isEmpty && page.olderCursor == "older")
//             } catch { #expect(version == 2) }
//         }
//     }

    @Test func messageAPIReadsSupportedWindowVersionsAndRejectsUnknownVersions() async throws {
        for version in [1, 2, 3] {
            let endpoint = try BackendEndpoint(URL(string: "http://127.0.0.1:1234")!)
            let transport = BackendTransport(endpoint: endpoint, data: { request in
                #expect(request.url?.path == "/client/v1/sessions/session:test/messages")
                let identities = version == 2 ? #", "authoritativeItemIds":["reply"], "supplementalItemIds":[]"# : ""
                let body = """
                {"schemaVersion":\(version),"sessionId":"session:test","revision":7,
                 "items":[{"id":"reply","type":"agentMessage","text":"latest reply"}],
                 "hasEarlier":true,"nextBefore":"reply"\(identities)}
                """
                return (Data(body.utf8), HTTPURLResponse(url: request.url!, statusCode: 200,
                    httpVersion: nil, headerFields: nil)!)
            }, bytes: { _ in throw ClientConnectionError.invalidResponse })
            do {
                let page = try await ClientSessionAPI(transport: transport).messages(sessionId: "session:test")
                #expect(version != 3)
                #expect(page.items.first?.text == "latest reply")
                #expect(page.revision == 7)
                #expect(page.authoritativeItemIds == (version == 2 ? ["reply"] : nil))
            } catch {
                #expect(version == 3)
                #expect(error as? ClientConnectionError == .invalidResponse)
            }
        }
    }

    @Test func messagePageDecodesAuthoritativeAndSupplementalWindowIdentity() throws {
        let page = try JSONDecoder().decode(ClientMessagePage.self, from: Data(#"""
        {"schemaVersion":2,"sessionId":"session:test","revision":7,
         "items":[{"id":"boundary","type":"userMessage","text":"question"},{"id":"base","type":"mcpToolCall","text":"project"}],
         "authoritativeItemIds":["base"],"supplementalItemIds":["boundary"],
         "hasEarlier":true,"nextBefore":"base"}
        """#.utf8))
        #expect(page.authoritativeItemIds == ["base"])
        #expect(page.supplementalItemIds == ["boundary"])
        #expect(page.nextBefore == "base")
    }

    @MainActor
    @Test func sharedTimeSeparatorUsesFiveMinuteGapAndCalendarDay() {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(secondsFromGMT: 0)!
        let locale = Locale(identifier: "en_US_POSIX")
        let first = calendar.date(from: DateComponents(year: 2026, month: 9, day: 27, hour: 23, minute: 58))!
        let near = first.addingTimeInterval(299)
        let nextDay = first.addingTimeInterval(420)

        #expect(ConversationTimeSeparatorText.label(
            for: first, after: nil, now: nextDay, calendar: calendar, locale: locale
        ) == nil)
        #expect(ConversationTimeSeparatorText.label(
            for: near, after: first, now: nextDay, calendar: calendar, locale: locale
        ) == nil)
        #expect(ConversationTimeSeparatorText.label(
            for: nextDay, after: first, now: nextDay, calendar: calendar, locale: locale
        )?.contains("2026") == true)
    }
    @Test func directoryPickerRequiresExplicitNavigationToTheSuggestedRoot() async throws {
        let api = ClientSessionAPI(transport: BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://localhost")!), data: { request in
            #expect(request.url?.path == "/client/v1/projects/browse-directory")
            let data = try #require(request.httpBody)
            let input = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
            let path = try #require(input["path"] as? String)
            var body: [String: Any] = ["schemaVersion": 1, "path": path, "directories": []]
            if path == "/read" {
                #expect(input["checkProjectRoot"] == nil)
            } else {
                #expect(input["checkProjectRoot"] as? Bool == true)
                if path == "/linked" { body["gitRestriction"] = ["kind": "linkedWorktree", "mainPath": "/main"] }
                if path == "/restricted" { body["gitRestriction"] = ["kind": "subdirectory"] }
            }
            return (try JSONSerialization.data(withJSONObject: body), HTTPURLResponse(url: request.url!, statusCode: 200,
                httpVersion: nil, headerFields: nil)!)
        }, bytes: { _ in throw ClientConnectionError.invalidResponse }))
        let linked = try await api.browseProjectDirectory("/linked", checkProjectRoot: true)
        #expect(linked.path == "/linked")
        #expect(linked.gitRestriction?.mainPath == "/main")
        #expect(!linked.canSelect(input: "/linked"))
        #expect(!linked.canSelect(input: "/main"))
        let hidden = try await api.browseProjectDirectory("/restricted", checkProjectRoot: true)
        #expect(hidden.gitRestriction?.mainPath == nil)
        #expect(!hidden.canSelect(input: "/restricted"))
        let main = try await api.browseProjectDirectory("/main", checkProjectRoot: true)
        #expect(main.canSelect(input: "/main"))
        #expect(!main.canSelect(input: "/edited"))
        let legacy = try await api.browseProjectDirectory("/read")
        #expect(legacy.canSelect(input: "/read"))
    }

    @Test func projectCreationUsesPairedDeviceRouteAndTypedReceipt() async throws {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [SessionProtocol.self]
        let transport = try BackendTransport(endpoint: BackendEndpoint(URL(string: "https://unit-test.invalid")!),
            bearerToken: "test-only", configuration: config)
        let api = ClientSessionAPI(transport: transport)
        #expect(try await api.projectCreationOptions().directoryBrowsing == true)
        let receipt = try await api.createProject(ClientProjectCreation(requestId: "project_create1", name: "NewProject",
            description: "Scope"))
        #expect(receipt.kind == "project_create")
        #expect(receipt.entityResult?.projectId == "project:new")
        #expect(receipt.entityResult?.maintenanceBranch == "trunk")
        #expect(receipt.entityResult?.maintenanceBranchIsMain == true)
        let journal = try JSONEncoder().encode(receipt.entityResult)
        let restored = try JSONDecoder().decode(ClientEntityCommandResult.self, from: journal)
        #expect(restored == receipt.entityResult)
    }
    @Test func taskCreationUsesScopedRouteAndKeepsStructuredReceipt() async throws {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [SessionProtocol.self]
        let transport = try BackendTransport(endpoint: BackendEndpoint(URL(string: "https://unit-test.invalid")!),
            bearerToken: "test-only", configuration: config)
        let api = ClientSessionAPI(transport: transport)
        let input = ClientWorkerSessionCreation(requestId: "create_123", projectId: "project:test", title: "Task",
            mainRoleId: "agent:test", providerId: "provider:test")
        let receipt = try await api.createWorkerSession(sourceSessionId: "session:test", input: input)
        #expect(receipt.kind == "create_task")
        #expect(receipt.taskResult?.workerSessionId == "logical:new")
        #expect(receipt.taskResult?.sessionId == "session:new")
        #expect(receipt.commandResult == nil)
        let options = try await api.workerSessionCreationOptions(sourceSessionId: "session:test", providerId: "provider:test")
        #expect(options.project.id == "project:test")
        #expect(options.providers.first?.available == true)
        #expect(options.models.first?.reasoningLevels == ["high"])
        #expect(try await api.receipt(requestId: "request_123").taskResult == nil)
        #expect(try await api.capabilities(sessionId: "session:test").createTask == nil)
    }
    @Test func workerSessionDeletionUsesCurrentOptionsAndProgressRoute() async throws {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [SessionProtocol.self]
        let transport = try BackendTransport(endpoint: BackendEndpoint(URL(string: "https://unit-test.invalid")!),
            bearerToken: "test-only", configuration: config)
        var deletion = ClientWorkerSessionDeletion(requestId: "delete_12345")
        deletion.selection = try JSONDecoder().decode(ClientDeletionSelection.self, from:
            Data(#"{"workerSessionId":"logical:one","projectId":"project:one","sessionIds":["session:a"],"childIds":[],"artifactIds":[],"jobIds":[]}"#.utf8))
        deletion.mode = "force"
        deletion.acknowledgeDataLoss = true
        let receipt = try await ClientSessionAPI(transport: transport).workerSessionCommand(
            logicalSessionID: "logical:one", command: .delete, body: deletion)
        let id = try #require(receipt.entityResult?.operationId)
        let progress = try await ClientWorktreeAPI(transport: transport).deletionNotification(operationId: id)
        #expect(progress.id == id)
        #expect(progress.status == "completed")
    }
    @Test func entityManagementUsesClosedRoutesAndTypedEntityResults() async throws {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [SessionProtocol.self]
        let transport = try BackendTransport(endpoint: BackendEndpoint(URL(string: "https://unit-test.invalid")!),
            bearerToken: "test-only", configuration: config)
        let api = ClientSessionAPI(transport: transport)
        await #expect(throws: ClientConnectionError.invalidResponse) {
            try await api.workerSessionManagement(logicalSessionID: "logical:conflict")
        }
        let management = try await api.workerSessionManagement(logicalSessionID: "logical:one")
        #expect(management.task.id == "logical:one")
        #expect(management.task.logicalSessionId == "logical:one")
        #expect(management.task.title == "Task")
        #expect(management.task.archived == false)
        #expect(management.actions.restart == ClientEntityAction(available: false, reason: "PROVIDER_INITIALIZING"))
        #expect(management.actions.delete.available)
        #expect(management.roles.map(\.id) == ["agent:test"])
        let plan = try await api.workerSessionDeletionPlan(logicalSessionID: "logical:one")
        #expect(plan.workerSessionId == "logical:one")
        #expect(plan.status == "risky")
        #expect(plan.worktree?.branchName == "task/abc")
        #expect(plan.risks.first?.files == ["a.swift"])
        #expect(plan.blockers.isEmpty)
        let project = try await api.projectManagement(projectId: "project:one")
        #expect(project.project.name == "Project")
        #expect(project.project.sessionAutomation.autoAdvanceSessions)
        #expect(project.actions.manageAutomation.available)
        #expect(project.actions.delete == ClientEntityAction(available: false, reason: "PROJECT_TASK_DELETING"))
        var update = ClientWorkerSessionUpdate(requestId: "update_12345")
        update.title = "Renamed"
        update.autoTitleEnabled = false
        let renamed = try await api.workerSessionCommand(logicalSessionID: "logical:one", command: .update, body: update)
        #expect(renamed.kind == "task_update")
        #expect(renamed.entityResult?.title == "Renamed")
        #expect(renamed.taskResult == nil && renamed.commandResult == nil)
        var deletion = ClientWorkerSessionDeletion(requestId: "delete_12345")
        deletion.selection = try JSONDecoder().decode(ClientDeletionSelection.self, from:
            Data(#"{"workerSessionId":"logical:one","projectId":"project:one","sessionIds":["session:a"],"childIds":[],"artifactIds":[],"jobIds":[]}"#.utf8))
        deletion.mode = "force"; deletion.acknowledgeDataLoss = true
        let deleted = try await api.workerSessionCommand(logicalSessionID: "logical:one", command: .delete, body: deletion)
        #expect(deleted.entityResult?.operationId == "op:1")
        let removed = try await api.projectCommand(projectId: "project:one", command: .delete, body: ClientEntityRequest(requestId: "delete_project12"))
        #expect(removed.kind == "project_delete")
        #expect(removed.entityResult?.projectId == "project:one")
        #expect(try await api.receipt(requestId: "request_123").entityResult == nil)
    }
    @Test func capabilitiesCarryReadinessAndUsageIsAReadOnlyProjection() async throws {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [SessionProtocol.self]
        let transport = try BackendTransport(endpoint: BackendEndpoint(URL(string: "https://unit-test.invalid")!),
            bearerToken: "test-only", configuration: config)
        let api = ClientSessionAPI(transport: transport)
        let capabilities = try await api.capabilities(sessionId: "session:test")
        #expect(capabilities.readiness == "not_ready")
        #expect(capabilities.notReadyReason == ClientSessionNotReadyReason(code: "PROVIDER_INITIALIZING", message: "Provider is starting", retryable: true))
        let usage = try await api.usage(sessionId: "session:test")
        #expect(usage.context?.usedTokens == 10)
        #expect(usage.context?.usedPercent == 10)
        #expect(usage.account?.provider == "codex")
        #expect(usage.account?.rateLimits?.primary?.windowDurationMins == 300)
        #expect(usage.account?.rateLimits?.secondary == nil)
        #expect(usage.account?.rateLimitsByLimitId?["codex"]?.primary?.usedPercent == 25)
        let legacy = try JSONDecoder().decode(ClientSessionCapabilities.self,
            from: Data(#"{"schemaVersion":1,"sessionId":"s","readMessages":true,"send":{"available":true},"stop":{"available":true}}"#.utf8))
        #expect(legacy.readiness == nil)
        #expect(legacy.notReadyReason == nil)
        #expect(legacy.executionWait == nil)
        let waiting = try JSONDecoder().decode(ClientSessionCapabilities.self,
            from: Data(#"{"schemaVersion":1,"sessionId":"s","readMessages":true,"send":{"available":true},"stop":{"available":false},"readiness":"ready","executionWait":{"reason":"WORKTREE_INTEGRATION_IN_PROGRESS","jobId":"job","worktreeId":"tree","message":"Waiting for integration"}}"#.utf8))
        #expect(waiting.send.available)
        #expect(waiting.executionWait?.jobId == "job")
        #expect(waiting.executionWait?.reason == "WORKTREE_INTEGRATION_IN_PROGRESS")
    }
    @Test func timelinePresentationDecodesAdditivelyAndInvalidatesOnStateChanges() throws {
        let data = Data(#"{"id":"tool:1","turnId":"turn:1","type":"commandExecution","text":"output","turnStatus":"running","title":"Read source","presentationRole":"commentary","presentationText":"检查代码","sourceType":"tool","localVisibility":"visible","processingError":"failed","processStartedAt":"start","processEndedAt":"end"}"#.utf8)
        let decoder = JSONDecoder()
        let message = try decoder.decode(ClientMessage.self, from: data)
        #expect(message.turnStatus == "running")
        #expect(message.title == "Read source")
        #expect(message.presentationRole == "commentary")
        #expect(message.presentationText == "检查代码")
        #expect(message.sourceType == "tool")
        #expect(message.localVisibility == "visible")
        #expect(message.processingError == "failed")
        #expect(message.processStartedAt == "start")
        #expect(message.processEndedAt == "end")
        let changed = Data(String(decoding: data, as: UTF8.self).replacingOccurrences(of: "running", with: "completed").utf8)
        #expect(message != (try decoder.decode(ClientMessage.self, from: changed)))
        let legacy = try decoder.decode(ClientMessage.self,
            from: Data(#"{"id":"old","type":"agentMessage","text":"hello"}"#.utf8))
        #expect(legacy.turnStatus == nil)
        #expect(legacy.presentationRole == nil)
        #expect(legacy.processStartedAt == nil)
        #expect(ClientMessage(id: "local", text: "draft").presentationRole == nil)
    }

    @Test func withdrawalAndExecutionBlockSurviveMessageRoundTrip() throws {
        let data = Data(#"{"id":"paused","type":"userMessage","text":"pending","withdrawn":true,"userMessageStatus":"paused","queuedMessageOperationId":"task:queued","executionBlock":{"code":"verification_budget_exhausted","kind":"verification","message":"Budget exhausted","instructionId":"instruction:one","sessionId":"session:one"}}"#.utf8)
        let decoder = JSONDecoder()
        let message = try decoder.decode(ClientMessage.self, from: data)
        #expect(message.withdrawn == true)
        #expect(message.executionBlock?.code == "verification_budget_exhausted")
        #expect(message.cancellableQueuedMessageOperationID == "task:queued")
        let restored = try decoder.decode(ClientMessage.self, from: JSONEncoder().encode(message))
        #expect(restored.withdrawn == message.withdrawn)
        #expect(restored.executionBlock == message.executionBlock)
        let legacy = try decoder.decode(ClientMessage.self,
            from: Data(#"{"id":"old","type":"userMessage","text":"hello"}"#.utf8))
        #expect(legacy.withdrawn == nil)
        #expect(legacy.executionBlock == nil)
    }

    @Test func approvalOptionsAndSubmissionStateDecodeWithoutProviderData() throws {
        let data = Data(#"{"id":"approval:one","type":"approval","text":"Proceed?","status":"submitted","options":[{"id":"yes","label":"允许","role":"approve","selected":false},{"id":"no","label":"拒绝","role":"deny","selected":false}]}"#.utf8)
        let message = try JSONDecoder().decode(ClientMessage.self, from: data)
        #expect(message.status == "submitted")
        #expect(message.options?.map(\.id) == ["yes", "no"])
        #expect(message.options?.first?.role == "approve")
        let legacy = try JSONDecoder().decode(ClientMessage.self,
            from: Data(#"{"id":"old","type":"agentMessage","text":"hello"}"#.utf8))
        #expect(legacy.options == nil)
    }

    @Test func multiQuestionInputDecodesFromTheSharedTimelineAndPostsStructuredAnswers() async throws {
        let data = Data(#"{"id":"input:one","type":"userInput","text":"Choose route","status":"pending","userInput":{"schemaVersion":1,"isBlocking":true,"questions":[{"id":"route","header":"Route","question":"Choose route","isOther":false,"isSecret":false,"options":[{"label":"A","description":"Fast"}]},{"id":"token","header":"Token","question":"Enter token","isOther":false,"isSecret":true,"options":null}]}}"#.utf8)
        let message = try JSONDecoder().decode(ClientMessage.self, from: data)
        #expect(message.userInput?.questions.map(\.id) == ["route", "token"])
        #expect(message.userInput?.questions[1].isSecret == true)
        #expect(message.userInput?.questions[1].options == nil)
        #expect(message.userInput?.isBlocking == true)
        let legacy = try JSONDecoder().decode(ClientMessage.self,
            from: Data(#"{"id":"old","type":"agentMessage","text":"hello"}"#.utf8))
        #expect(legacy.userInput == nil)

        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [SessionProtocol.self]
        let transport = try BackendTransport(endpoint: BackendEndpoint(URL(string: "https://unit-test.invalid")!),
            bearerToken: "test-only", configuration: config)
        let api = ClientSessionAPI(transport: transport)
        let response = try await api.respondToUserInput(sessionId: "session:test", itemId: "input:one",
            answers: ["route": ["A"], "token": ["secret-value"]])
        #expect(response.status == "submitted")
        #expect(response.itemId == "input:one")
    }

    @Test func attachmentsDecodeAdditivelyAndStreamThroughTheSessionImageRoute() async throws {
        let decoder = JSONDecoder()
        let message = try decoder.decode(ClientMessage.self, from: Data(#"{"id":"m","type":"userMessage","text":"see","images":[{"managedPath":"chat-resources/session/a.png","fileName":"a.png","mimeType":"image/png","byteLength":9},{"managedPath":"chat-resources/session/b.png"}]}"#.utf8))
        #expect(message.images.map(\.id) == ["chat-resources/session/a.png", "chat-resources/session/b.png"])
        #expect(message.images[0].fileName == "a.png")
        #expect(message.images[1].mimeType == nil)
        let legacy = try decoder.decode(ClientMessage.self, from: Data(#"{"id":"old","type":"agentMessage","text":"hello"}"#.utf8))
        #expect(legacy.images.isEmpty)
        #expect(ClientMessage(id: "local", text: "draft").images.isEmpty)

        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [SessionProtocol.self]
        let transport = try BackendTransport(endpoint: BackendEndpoint(URL(string: "https://unit-test.invalid")!),
            bearerToken: "test-only", configuration: config)
        let api = ClientSessionAPI(transport: transport)
        let payload = try await api.image(sessionId: "session:test", managedPath: "chat-resources/session/a.png")
        #expect(payload?.contentType == "image/png")
        #expect(payload.map { String(decoding: $0.data, as: UTF8.self) } == "png-bytes")
        #expect(try await api.image(sessionId: "session:test", managedPath: "chat-resources/session/gone.png") == nil)
    }

    @Test func timelineTimestampsMatchTheDesktopLabel() {
        let label = ConversationTimestampText.messageLabel(createdAt: "2026-09-19T08:05:09.123Z")
        let expected = Date(timeIntervalSince1970: 1_789_805_109.123)
            .formatted(.dateTime.month(.twoDigits).day(.twoDigits).hour().minute().second())
        #expect(label == expected)
        #expect(ConversationTimestampText.messageLabel(createdAt: "2026-09-19T08:05:09Z")
            == Date(timeIntervalSince1970: 1_789_805_109).formatted(.dateTime.month(.twoDigits).day(.twoDigits).hour().minute().second()))
        #expect(ConversationTimestampText.messageLabel(createdAt: nil) == "")
        #expect(ConversationTimestampText.messageLabel(createdAt: "not a date") == "")
    }

    @Test func slashSyntaxPreservesArgumentsWithoutTreatingPathsAsCommands() throws {
        let command = try #require(ClientConversationCommand.parse("  /GoAl  edit 修复输入框\n保留历史  "))
        #expect(command.name == "goal")
        #expect(command.arguments == "edit 修复输入框\n保留历史")
        #expect(ClientConversationCommand.parse("/goal")?.arguments == "")
        #expect(ClientConversationCommand.parse("/future-command 123")?.name == "future-command")
        for text in ["/tmp/file", "/", "//goal", "普通消息 /goal", "/123", "/goal_foo"] {
            #expect(ClientConversationCommand.parse(text) == nil)
        }
    }

    @Test func conversationCommandsUseDedicatedRouteAndTypedResult() async throws {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [SessionProtocol.self]
        let transport = try BackendTransport(endpoint: BackendEndpoint(URL(string: "https://unit-test.invalid")!),
            bearerToken: "test-only", configuration: config)
        let api = ClientSessionAPI(transport: transport)
        let catalog = try await api.commandCatalog(sessionId: "session:test")
        #expect(catalog.commands.first?.name == "goal")
        #expect(catalog.commands.first?.canMutate == false)
        let receipt = try await api.conversationCommand(sessionId: "session:test", requestId: "goal_12345",
            command: #require(ClientConversationCommand.parse("/goal")))
        #expect(receipt.kind == "conversation_command")
        #expect(receipt.status == "completed")
        #expect(receipt.commandResult?.text == "当前没有目标。")
        #expect(receipt.commandResult?.truncated == false)
        #expect(try await api.receipt(requestId: "request_123").commandResult == nil)
    }

    @Test func typedCommandsAndHistoryUseVersionedRoutes() async throws {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [SessionProtocol.self]
        let transport = try BackendTransport(endpoint: BackendEndpoint(URL(string: "https://unit-test.invalid")!),
            bearerToken: "test-only", configuration: config)
        let api = ClientSessionAPI(transport: transport)
        #expect(try await api.send(sessionId: "session:test", requestId: "request_123", text: "Hello").status == "accepted")
        #expect(try await api.stop(sessionId: "session:test", requestId: "stop_12345").status == "stop_requested")
        #expect(try await api.receipt(requestId: "request_123").requestId == "request_123")
        #expect(try await api.messages(sessionId: "session:test", before: "item:1").items.isEmpty)
        #expect(try await api.capabilities(sessionId: "session:test").send.available)
    }

    @Test func collaborationPresentationAllowsMissingProjectAndHistoricEndpoints() throws {
        for direction in ["inbound", "outbound"] {
            let data = Data("""
            {"id":"collaboration","type":"userMessage","text":"Authored text",
             "presentationRole":"collaboration","collaborationDirection":"\(direction)",
             "collaborationSourceProjectId":null,"collaborationTargetProjectId":null}
            """.utf8)
            let message = try JSONDecoder().decode(ClientMessage.self, from: data)
            let presentation = try #require(message.collaborationPresentation)
            #expect(message.presentationKind == .collaborationMessage)
            #expect(presentation.direction == direction)
            #expect(presentation.body == "Authored text")
            #expect(presentation.sourceProject == nil)
            #expect(presentation.targetProject == nil)
            #expect(presentation.sourceSession == nil)
            #expect(presentation.targetSession == nil)
            #expect(!presentation.isPendingConfirmation)
        }
    }

    @Test func collaborationPresentationOverridesUserMessageVisualMeaning() throws {
        let message = try JSONDecoder().decode(ClientMessage.self, from: Data(#"""
        {
          "id":"project:1","type":"userMessage","text":"trusted capsule",
          "presentationRole":"collaboration","presentationText":"Please review",
          "status":"running","collaborationDirection":"inbound",
          "collaborationInitiatorSessionId":"session:source","collaborationInitiatorSessionTitle":"Source",
          "collaborationRecipientSessionId":"session:target","collaborationRecipientSessionTitle":"Target",
          "collaborationSourceProjectName":"Project A","collaborationTargetProjectName":"Project B",
          "collaborationMessageKind":"change_request"
        }
        """#.utf8))
        #expect(message.presentationKind == .collaborationMessage)
        #expect(message.collaborationPresentation?.body == "Please review")
        #expect(message.collaborationPresentation?.sourceSession == "Source")
        #expect(message.collaborationPresentation?.targetSession == "Target")
        #expect(message.collaborationPresentation?.messageKind == "change_request")
        #expect(ConversationPresentationKind.resolve(type: "userMessage", presentationRole: nil) == .userMessage)
        #expect(ConversationPresentationKind.resolve(type: "future", presentationRole: nil) == .unknown)
    }

    @Test func cachedFirstContactIsInertWhileTargetCreationStillRequiresConfirmation() throws {
        var item: [String: Any] = ["id": "confirm", "type": "collaborationConfirmation", "text": "test",
            "collaborationAuthorizationKind": "session_channel", "collaborationConfirmationId": "request:one",
            "collaborationConfirmationStatus": "pending"]
        func presentation() throws -> ClientCollaborationPresentation? {
            try JSONDecoder().decode(ClientMessage.self, from: JSONSerialization.data(withJSONObject: item)).collaborationPresentation
        }
        #expect(try presentation()?.isPendingConfirmation == true)
        item["collaborationRecipientSessionId"] = "session:existing"
        #expect(try presentation()?.isPendingConfirmation == false)
        #expect(try presentation()?.status == "failed")
        item["collaborationConfirmationStatus"] = "confirmed"
        #expect(try presentation()?.status == "confirmed")
    }

    @Test func collaborationConfirmationUsesClosedClientRoute() async throws {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [SessionProtocol.self]
        let transport = try BackendTransport(endpoint: BackendEndpoint(URL(string: "https://unit-test.invalid")!),
            bearerToken: "test-only", configuration: config)
        let response = try await ClientSessionAPI(transport: transport).respondToCollaborationConfirmation(
            sessionId: "session:test", itemId: "confirmation:item", approve: true)
        #expect(response.status == "confirmed")
    }
}

private final class SessionProtocol: URLProtocol, @unchecked Sendable {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-only")
        let path = request.url!.path
        let json: String
        if path == "/client/v1/worker-session-deletion-operations/op:1" {
            #expect(request.httpMethod == "GET")
            json = #"{"notification":{"id":"op:1","repositoryId":"repo","status":"completed","phase":"done","updatedAt":"now","audit":[],"plan":{}}}"#
        } else if path.hasPrefix("/client/v1/sessions/logical:one/") || path.hasPrefix("/client/v1/projects/")
            || path == "/client/v1/sessions/logical:conflict/management" {
            let route = path.split(separator: "/").last.map(String.init) ?? ""
            let body = (try? JSONSerialization.jsonObject(with: Self.body(of: request))) as? [String: Any]
            switch (path, route, request.httpMethod) {
            case ("/client/v1/projects/create", _, "GET"):
                json = #"{"schemaVersion":1,"directoryBrowsing":true,"directoryRoots":[]}"#
            case ("/client/v1/projects/create", _, "POST"):
                #expect(body?["name"] as? String == "NewProject")
                #expect(body?["contributorAgentIds"] == nil)
                #expect(body?["requestId"] as? String == "project_create1")
                json = #"{"schemaVersion":1,"requestId":"project_create1","sessionId":"","kind":"project_create","status":"completed","updatedAt":"now","entityResult":{"projectId":"project:new","name":"NewProject","maintenanceBranch":"trunk","maintenanceBranchIsMain":true}}"#
            case ("/client/v1/sessions/logical:conflict/management", _, "GET"),
                 ("/client/v1/sessions/logical:one/management", _, "GET"):
                let workerID = path.contains("logical:conflict") ? "logical:conflict" : "logical:one"
                json = #"{"schemaVersion":1,"logicalSessionId":"\#(workerID)","workerSession":{"id":"\#(workerID)","logicalSessionId":"logical:one","projectId":"project:one","title":"Task","description":"","acceptanceCriteria":"","verificationCriteria":"","lifecycleState":"todo","archived":false,"mainAgentId":"agent:test","deletionStatus":null},"agents":[{"id":"agent:test","name":"Test"}],"actions":{"rename":{"available":true,"reason":null},"edit":{"available":true,"reason":null},"restart":{"available":false,"reason":"PROVIDER_INITIALIZING"},"archive":{"available":true,"reason":null},"unarchive":{"available":false,"reason":"TASK_NOT_ARCHIVED"},"delete":{"available":true,"reason":null}}}"#
            case ("/client/v1/sessions/logical:one/deletion", _, "GET"):
                json = #"{"schemaVersion":1,"workerSessionId":"logical:one","status":"risky","associatedSessionCount":1,"artifacts":[{"id":"artifact:a","title":"Plan"}],"worktree":{"branchName":"task/abc","dirty":true,"mergedIntoMain":false,"aheadOfMain":2},"risks":[{"code":"DIRTY_WORKTREE","message":"uncommitted","files":["a.swift"],"commitCount":2}],"blockers":[]}"#
            case ("/client/v1/projects/project:one/management", _, "GET"):
                json = #"{"schemaVersion":1,"project":{"id":"project:one","name":"Project","description":"","status":"active","sessionAutomation":{"autoCleanupSessions":false,"autoAdvanceSessions":true,"revision":1}},"actions":{"manageAutomation":{"available":true,"reason":null},"edit":{"available":true,"reason":null},"delete":{"available":false,"reason":"PROJECT_TASK_DELETING"}}}"#
            case ("/client/v1/sessions/logical:one/update", _, "POST"):
                #expect(body?["title"] as? String == "Renamed")
                #expect(body?["priority"] == nil)
                #expect(body?["autoTitleEnabled"] as? Bool == false)
                #expect(body?["description"] == nil, "unset optionals stay off the wire")
                json = #"{"schemaVersion":1,"requestId":"update_12345","sessionId":"","kind":"task_update","status":"completed","errorCode":null,"updatedAt":"now","entityResult":{"workerSessionId":"logical:one","title":"Renamed"}}"#
            case ("/client/v1/sessions/logical:one/delete", _, "POST"):
                #expect(body?["mode"] as? String == "force")
                #expect(body?["acknowledgeDataLoss"] as? Bool == true)
                #expect(Set(body?.keys.map { $0 } ?? []) == Set(["requestId", "mode", "deleteWorktree", "artifactDisposition", "acknowledgeDataLoss",
                    "stopRunning", "cancelStartup", "selection", "cancelIntegration"]))
                let selection = body?["selection"] as? [String: Any]
                #expect(selection?["workerSessionId"] as? String == "logical:one")
                #expect(selection?["sessionIds"] as? [String] == ["session:a"])
                #expect(selection?["processKeys"] == nil)
                for flag in ["stopRunning", "cancelStartup", "cancelIntegration"] {
                    #expect(body?[flag] as? Bool == false)
                }
                #expect(body?["deleteWorktree"] as? Bool == true)
                json = #"{"schemaVersion":1,"requestId":"delete_12345","sessionId":"","kind":"worker_session_delete","status":"completed","errorCode":null,"updatedAt":"now","entityResult":{"workerSessionId":"logical:one","operationId":"op:1","state":"queued"}}"#
            case ("/client/v1/projects/project:one/delete", _, "POST"):
                #expect(body?.keys.sorted() == ["requestId"])
                json = #"{"schemaVersion":1,"requestId":"delete_project12","sessionId":"","kind":"project_delete","status":"completed","errorCode":null,"updatedAt":"now","entityResult":{"projectId":"project:one"}}"#
            default:
                Issue.record("unexpected entity route \(request.httpMethod ?? "") \(path)")
                json = "{}"
            }
        } else if path.hasSuffix("/worker-sessions") {
            #expect(path == "/client/v1/sessions/session:test/worker-sessions")
            if request.httpMethod == "GET" {
                #expect(URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.queryItems?.first?.value == "provider:test")
                json = #"{"schemaVersion":1,"sourceSessionId":"session:test","project":{"id":"project:test","name":"Project"},"defaultRoleId":null,"agents":[],"providers":[{"id":"provider:test","name":"Test","available":true,"supportsModels":true}],"providerId":"provider:test","models":[{"id":"m","name":"Model","reasoningLevels":["high"]}]}"#
            } else {
                #expect(request.httpMethod == "POST")
                json = #"{"schemaVersion":1,"requestId":"create_123","sessionId":"session:test","kind":"create_task","status":"completed","updatedAt":"now","taskResult":{"workerSessionId":"logical:new","sessionId":"session:new","projectId":"project:test"}}"#
            }
        } else if path.hasSuffix("conversation-commands") {
            #expect(path == "/client/v1/sessions/session:test/conversation-commands")
            if request.httpMethod == "GET" {
                json = #"{"schemaVersion":1,"sessionId":"session:test","commands":[{"name":"goal","usage":"/goal","summary":"管理目标","available":true,"requiresConfirmation":false,"canMutate":false}]}"#
            } else {
                #expect(request.httpMethod == "POST")
                var data = request.httpBody ?? Data()
                if let stream = request.httpBodyStream {
                    stream.open()
                    defer { stream.close() }
                    var bytes = [UInt8](repeating: 0, count: 1024)
                    while stream.hasBytesAvailable {
                        let count = stream.read(&bytes, maxLength: bytes.count)
                        if count <= 0 { break }
                        data.append(contentsOf: bytes.prefix(count))
                    }
                }
                let body = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
                #expect(body?["name"] as? String == "goal")
                #expect(body?["arguments"] as? String == "")
                #expect(body?["confirmed"] as? Bool == false)
                #expect(body?["requestId"] as? String == "goal_12345")
                #expect(body?["text"] == nil)
                json = #"{"schemaVersion":1,"sessionId":"session:test","requestId":"goal_12345","kind":"conversation_command","status":"completed","updatedAt":"2026-09-19T00:00:00Z","commandResult":{"text":"当前没有目标。","truncated":false}}"#
            }
        } else if path.hasSuffix("/images") {
            #expect(request.httpMethod == "GET")
            let managed = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "path" }?.value
            if managed == "chat-resources/session/a.png" {
                client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: "HTTP/1.1",
                    headerFields: ["Content-Type": "image/png"])!, cacheStoragePolicy: .notAllowed)
                client?.urlProtocol(self, didLoad: Data("png-bytes".utf8))
            } else {
                client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: 404, httpVersion: "HTTP/1.1",
                    headerFields: ["Content-Type": "application/json"])!, cacheStoragePolicy: .notAllowed)
                client?.urlProtocol(self, didLoad: Data(#"{"code":"IMAGE_NOT_AVAILABLE"}"#.utf8))
            }
            client?.urlProtocolDidFinishLoading(self)
            return
        } else if path.hasSuffix("capabilities") {
            json = #"{"schemaVersion":1,"sessionId":"session:test","readMessages":true,"send":{"available":true},"stop":{"available":false},"readiness":"not_ready","notReadyReason":{"code":"PROVIDER_INITIALIZING","message":"Provider is starting","retryable":true}}"#
        } else if path.hasSuffix("/usage") {
            #expect(request.httpMethod == "GET")
            #expect(path == "/client/v1/sessions/session:test/usage")
            json = #"{"schemaVersion":1,"sessionId":"session:test","context":{"usedTokens":10,"contextWindow":100,"remainingTokens":90,"usedPercent":10},"account":{"available":true,"provider":"codex","model":"gpt-5","rateLimits":{"limitId":"codex","limitName":"Codex","primary":{"usedPercent":25,"windowDurationMins":300,"resetsAt":1700000000},"secondary":null},"rateLimitsByLimitId":{"codex":{"limitId":"codex","limitName":"Codex","primary":{"usedPercent":25,"windowDurationMins":300,"resetsAt":1700000000},"secondary":null}}}}"#
        } else if path.hasSuffix("/user-input") {
            #expect(request.httpMethod == "POST")
            let body = (try? JSONSerialization.jsonObject(with: Self.body(of: request))) as? [String: Any]
            #expect(body?["itemId"] as? String == "input:one")
            let answers = body?["answers"] as? [String: [String]]
            #expect(answers?["route"] == ["A"])
            #expect(answers?["token"] == ["secret-value"])
            json = #"{"schemaVersion":1,"sessionId":"session:test","itemId":"input:one","status":"submitted"}"#
        } else if path.hasSuffix("/collaboration-confirmation") {
            #expect(request.httpMethod == "POST")
            let body = (try? JSONSerialization.jsonObject(with: Self.body(of: request))) as? [String: Any]
            #expect(body?["itemId"] as? String == "confirmation:item")
            #expect(body?["decision"] as? String == "confirm")
            json = #"{"schemaVersion":1,"sessionId":"session:test","itemId":"confirmation:item","status":"confirmed"}"#
        } else if path.hasSuffix("messages") && request.httpMethod == "GET" {
            #expect(URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.queryItems?.contains(URLQueryItem(name: "before", value: "item:1")) == true)
            json = #"{"schemaVersion":1,"sessionId":"session:test","items":[],"hasEarlier":false}"#
        } else {
            let stopping = path.hasSuffix("stop")
            #expect(path.hasPrefix("/client/v1/"))
            #expect(request.httpMethod == (path.contains("/commands/") ? "GET" : "POST"))
            json = "{\"schemaVersion\":1,\"sessionId\":\"session:test\",\"requestId\":\"request_123\",\"kind\":\"\(stopping ? "stop" : "send")\",\"status\":\"\(stopping ? "stop_requested" : "accepted")\",\"updatedAt\":\"2026-09-13T00:00:00Z\"}"
        }
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: nil)!, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(json.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
    private static func body(of request: URLRequest) -> Data {
        var data = request.httpBody ?? Data()
        if let stream = request.httpBodyStream {
            stream.open()
            defer { stream.close() }
            var bytes = [UInt8](repeating: 0, count: 1024)
            while stream.hasBytesAvailable {
                let count = stream.read(&bytes, maxLength: bytes.count)
                if count <= 0 { break }
                data.append(contentsOf: bytes.prefix(count))
            }
        }
        return data
    }
}
