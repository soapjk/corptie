import Foundation
import CryptoKit
import Testing
@testable import CorptieClientCore

@Suite(.timeLimit(.minutes(1)))
struct SessionSyncTests {
    @Test func rejectedHandshakeEndsBeforeSubscriptionAndNewOpenCanReachUpgradedHost() async throws {
        let old = TestSessionSocket(), upgraded = TestSessionSocket()
        let pool = SocketPool([old, upgraded])
        let client = SessionSyncClient(connect: { try await pool.open() }, history: { _, _ in throw CancellationError() })
        let handle = await client.openSession("s")
        var outgoing = old.outgoing.stream.makeAsyncIterator()
        let hello = await outgoing.next()
        #expect(hello?["interactionVersion"].number == 1)
        old.push(["type": .string("ready"), "version": .number(1), "connectionId": .string("c"),
                  "heartbeatMs": .number(15000), "maxFrameBytes": .number(262144)])
        var end: SessionViewUpdate?
        for await update in handle.updates { end = update }
        let rejected = try #require(end)
        #expect(rejected.revision == nil)
        #expect(rejected.status == .protocolUnsupported)
        #expect(rejected.status.pageLoadError?.contains("版本") == true)
        let extra = await outgoing.next()
        #expect(extra == nil)
        let remaining = await pool.sockets.count
        #expect(remaining == 1)
        let reopened = await client.openSession("s")
        _ = try await upgraded.handshake()
        await reopened.close()
        await client.shutdown()
    }

    #if os(macOS)
    @Test func inventoryDecodesBackendProjection() throws {
        // Use the production projector in a database worker, with only the row source stubbed.
        let module = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .appendingPathComponent("../../../../apps/backend/src/store/clientInventoryDatabase.mjs").standardizedFileURL
        let process = Process(), output = Pipe()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/env")
        process.arguments = ["node", "-e", """
        const { Worker } = require('node:worker_threads');
        new Worker(`
          const { parentPort, workerData } = require('node:worker_threads');
          import(workerData).then(({ClientInventoryDatabase}) => {
            const row = { id:'logical:a', logical_session_id:'logical:a', title:'A', project_id:'work:a',
              lifecycle_state:'active', execution_status:'idle', updated_at:'now' };
            const empty = () => ({items:[], hasMore:false});
            const db = new ClientInventoryDatabase({
              stateRevision: () => 3, oldestStateChangeRevision: () => 1,
              listClientProjectPage: empty, listSessionPage: empty, sessionScheduleIndicators: () => new Map(),
              listWorkerSessionPage: ({cursor}) => cursor
                ? {items:[{...row, id:'logical:b', logical_session_id:'logical:b'}],hasMore:false}
                : {items:[row],hasMore:true,
                nextCursor:{id:row.id,updatedAt:row.updated_at,completionRank:0}},
              stateChangesAfter: () => [{entityType:'workerSession',entityId:row.id}], selectAll: () => []
            });
            parentPort.postMessage({snapshot:db.realtimeSnapshot(), initial:db.changes(null),
              removal:db.changes(2), unchanged:db.changes(3)});
          });
        `, {eval:true, workerData:process.argv[1]}).on('message', value => console.log(JSON.stringify(value)));
        """, module.absoluteString]
        process.standardOutput = output
        try process.run()
        let data = output.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        try #require(process.terminationStatus == 0)
        struct Payload: Decodable {
            let snapshot: ClientStateSnapshot
            let initial, removal, unchanged: ClientInventoryDelta
        }
        let payload = try JSONDecoder().decode(Payload.self, from: data)
        #expect(payload.snapshot.workerSessions.map(\.id) == ["logical:a", "logical:b"])
        #expect(payload.initial.upserts.workerSessions == payload.snapshot.workerSessions)
        #expect(payload.initial.reset && payload.initial.revision == payload.snapshot.revision)
        #expect(payload.removal.deletes.workerSessions == ["logical:a"])
        try payload.unchanged.validate(after: 3)
        #expect(payload.unchanged.upserts.workerSessions.isEmpty)
    }
    #endif

    @Test func textChangesRequireThePresentedBaseAndALiveSubscription() throws {
        let row = try JSONDecoder().decode(ClientMessage.self, from: Data(#"{"id":"m","type":"agentMessage","text":"hello"}"#.utf8))
        var update = SessionViewUpdate(sessionID: "s")
        update.messages = [row]
        update.status = .live
        update.revision = "13"
        update.textChangeIndex = 0
        update.textChangeBase = "11"
        #expect(update.textChange(after: "11")?.message.text == "hello")
        #expect(update.textChange(after: "10") == nil)
        update.status = .reconnecting
        #expect(update.textChange(after: "11") == nil)
    }

    @Test func inventoryChangesPreserveOrderAndLeaveUnaffectedCollectionsAlone() throws {
        let bytes = Data(#"{"baseRevision":3,"revision":4,"reset":false,"upserts":{"projects":[],"workerSessions":[],"sessions":[{"id":"b","title":"new","executionStatus":"running","updatedAt":"now"}]},"deletes":{"projects":[],"workerSessions":[],"sessions":["a"]}}"#.utf8)
        let delta = try JSONDecoder().decode(ClientInventoryDelta.self, from: bytes)
        let old = try JSONDecoder().decode([ClientSession].self, from: Data(#"[{"id":"a","title":"remove","executionStatus":"running","updatedAt":"now"},{"id":"b","title":"old","executionStatus":"running","updatedAt":"now"}]"#.utf8))
        try delta.validate(after: 3)
        #expect(throws: ClientConnectionError.self) { try delta.validate(after: 2) }
        #expect(delta.applying(\.sessions, removing: \.sessions, to: old)?.map(\.title) == ["new"])
        #expect(delta.applying(\.projects, removing: \.projects, to: []) == nil)
    }

    @Test func inventoryPrependsOnlyNewSessionsInReverseArrivalOrder() throws {
        let decoder = JSONDecoder()
        let old = try decoder.decode([ClientSession].self, from: Data("""
        [{"id":"a","title":"A","executionStatus":"running","updatedAt":"now"},
         {"id":"b","title":"B","executionStatus":"running","updatedAt":"now"},
         {"id":"c","title":"C","executionStatus":"running","updatedAt":"now"}]
        """.utf8))
        let delta = try decoder.decode(ClientInventoryDelta.self, from: Data("""
        {"baseRevision":3,"revision":7,"reset":false,"upserts":{"projects":[],"workerSessions":[],"sessions":[
          {"id":"new1","title":"First","executionStatus":"running","updatedAt":"now"},
          {"id":"c","title":"Changed","executionStatus":"blocked","updatedAt":"now"},
          {"id":"new2","title":"Second","executionStatus":"running","updatedAt":"now"}]},
         "deletes":{"projects":[],"workerSessions":[],"sessions":["b"]}}
        """.utf8))
        let rows = delta.applying(\.sessions, removing: \.sessions, to: old, prependInsertions: true)
        #expect(rows?.map(\.id) == ["new2", "new1", "a", "c"])
        #expect(rows?.last?.title == "Changed")
        #expect(delta.applying(\.sessions, removing: \.sessions, to: old)?.map(\.id) == ["a", "c", "new1", "new2"])
    }

    @MainActor @Test func routeSharesOneClientUntilRetired() async {
        let binding = SessionSyncBinding()
        var preparations = 0
        @MainActor func open(_ scope: String) async -> SessionSyncClient {
            await binding.client(scope: scope, cache: {
                preparations += 1
                await Task.yield()
                return nil
            }, transport: { throw CancellationError() })
        }
        let first = Task { @MainActor in await open("A") }
        let second = Task { @MainActor in await open("A") }
        let (a, b) = await (first.value, second.value)
        #expect(a === b)
        #expect(preparations == 1)
        let other = await open("B")
        #expect(other !== a)
        binding.retire()
        let reopened = await open("B")
        #expect(reopened !== other)
        #expect(preparations == 3)
        binding.retire()
    }

    private func json(_ string: String) throws -> SyncValue {
        try JSONDecoder().decode(SyncValue.self, from: Data(string.utf8))
    }

    @Test func crossLanguageExamples() throws {
        var root = URL(fileURLWithPath: #filePath)
        for _ in 0..<5 { root.deleteLastPathComponent() }
        let url = root.appendingPathComponent("apps/backend/tests/fixtures/session-sync-v1.json")
        let examples = try JSONDecoder().decode([SyncValue].self, from: Data(contentsOf: url))
        let names = Set(examples.compactMap { $0["name"].text })
        #expect(names.isSuperset(of: ["final-body-and-terminal", "old-terminal-preserves-active-turn", "quota-error-without-text"]))
        for example in examples {
            let initial = example["initial"]
            let expect = example["expect"]
            var projection = SessionSyncProjection(id: try initial.required("sessionId"))
            projection.view.activeTurnID = initial["activeTurnId"].text
            projection.view.revision = try initial.required("revision")
            for frame in try example.list("frames") {
                let changed = try projection.apply(frame, scope: "session")
                #expect(changed)
                let duplicate = try projection.apply(frame, scope: "session")
                #expect(!duplicate)
            }
            let view = projection.view
            #expect(view.activeTurnID == expect["activeTurnId"].text)
            #expect(view.revision == expect["revision"].text)
            for (id, status) in expect["outcomeByTurn"].fields {
                #expect(view.turns[id]?.status == status.text)
            }
            if let terminal = view.latestFinishedTurnID, let turn = view.turns[terminal] {
                for id in expect["finalMessageIds"].items.compactMap(\.text) {
                    #expect(turn.finalMessageIDs.contains(id))
                    #expect(view.messages.contains { $0.id == id && !$0.text.isEmpty && $0.presentationRole == "final_answer" })
                }
                if expect["visibleError"] != .null {
                    let error = try expect["visibleError"].decode(SessionSyncFailure.self)
                    #expect(turn.error == error)
                }
            } else { Issue.record("Missing committed terminal turn") }
        }
    }

    @Test func turnOutcomesUpdateTheirOriginalRowsWithoutAppendingMessages() throws {
        var update = SessionViewUpdate(sessionID: "session")
        let failure = SessionSyncFailure(code: "FAILED", message: "failed", retryable: true)
        for id in ["old", "visible", "latest"] {
            update.turns[id] = SessionSyncTurn(turnID: id, status: "failed", outcomeSummary: nil,
                                               error: failure, finalMessageIDs: [])
        }
        update.turns["old-empty"] = SessionSyncTurn(turnID: "old-empty", status: "succeeded",
            outcomeSummary: "No final reply", error: nil, finalMessageIDs: [])
        update.latestFinishedTurnID = "latest"
        update.messages = [try json(#"{"id":"u","type":"userMessage","text":"hello","turnId":"visible"}"#).decode(ClientMessage.self)]
        let page = try SessionSyncPagePresentation(update)
        #expect(page.messages.map(\.id) == ["u"])
        #expect(page.messages.first?.processingError == failure.message)
        update.latestFinishedTurnID = "old-empty"
        #expect(try SessionSyncPagePresentation(update).messages.map(\.id) == ["u"])
    }

    @Test func retriedMessageUsesItsOwnRunningTurnOverStaleRejection() throws {
        var update = SessionViewUpdate(sessionID: "session")
        let message = try json(#"{"id":"u","clientMessageId":"local","type":"userMessage","text":"","turnId":"t","status":"failed","processingError":"old"}"#).decode(ClientMessage.self)
        update.messages = [message]
        update.rejectedCommands["command"] = .init(code: "FAILED", message: "old", retryable: true)
        update.rejectedMessageIDs["command"] = "local"
        #expect(try SessionSyncPagePresentation(update).messages.first?.userMessageStatus == "failed")
        update.turns["t"] = .init(turnID: "t", status: "running", outcomeSummary: nil, error: nil, finalMessageIDs: [])
        let row = try #require(SessionSyncPagePresentation(update).messages.first)
        #expect(UserMessageProcessingState(authoritativeValue: row.userMessageStatus, legacyStatus: row.status) == .processing)
        #expect(row.processingError == nil)
    }

    @Test func mandatoryUnknownOpRollsBackWholeFrame() throws {
        var projection = SessionSyncProjection(id: "a")
        projection.view.revision = "999999999999999999999"
        let delta = try json(#"{"type":"delta","baseRevision":"999999999999999999999","revision":"1000000000000000000000","changes":[{"revision":"1000000000000000000000","ops":[{"op":"turn.start","turnId":"wrong"},{"op":"future.operation"}]}]}"#)
        #expect(throws: SyncMergeError.self) { try projection.apply(delta, scope: "session") }
        #expect(projection.view.revision == "999999999999999999999")
        #expect(projection.view.activeTurnID == nil)
        let successor = try SyncRevision(.string("999999999999999999999")).successor()
        #expect(successor == "1000000000000000000000")
        #expect(throws: SyncMergeError.self) { try SyncRevision(.number(1)) }
    }

    @Test func encryptedCheckpointRetainsWholeBaselineInItsScope() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let key = SymmetricKey(size: .bits256)
        let cache = try SessionSyncCache(scope: "server/user-a", key: key, directory: directory)
        let other = try SessionSyncCache(scope: "server/user-b", key: key, directory: directory)
        var original = SessionSyncProjection(id: "s")
        let snapshot = try json(#"{"type":"snapshot","revision":"9007199254740993","snapshot":{"items":[{"id":"m","text":"正文","type":"agentMessage"}],"execution":{"activeTurnId":"t","turns":[{"turnId":"t","status":"running"}]}}}"#)
        _ = try original.apply(snapshot, scope: "session")
        try cache.save(#require(original.checkpoint))
        let cached = try cache.load("s")
        let restored = try #require(cached)
        #expect(restored.view.revision == original.view.revision)
        #expect(restored.view.activeTurnID == "t")
        #expect(restored.view.messages.first?.text == "正文")
        #expect(try other.load("s") == nil)
        let offline = await SessionSyncClient.cachedPage(cache, id: "s")
        #expect(offline?.messages.first?.text == "正文")
        let socket = TestSessionSocket()
        let client = SessionSyncClient(connect: { socket }, history: { _, _ in throw CancellationError() }, cache: cache)
        let handle = await client.openSession("s")
        _ = try await socket.handshake(after: "9007199254740993")
        await handle.close()
        await client.shutdown()
        await SessionSyncClient.discard(cache, ids: ["s"])
        #expect(try cache.load("s") == nil)
    }

    @Test func voiceHistoryFetchesOnlyTheRequestedMessageAndRejectsInvalidBytes() async throws {
        let json = #"{"id":"m:1","type":"userMessage","text":"caption","audio":[{"sampleCount":6000},{"sampleCount":24001}]}"#
        let message = try JSONDecoder().decode(ClientMessage.self, from: Data(json.utf8))
        #expect(message.text == "caption")
        #expect(message.audio?.count == 2)
        let attachment = try #require(message.audio?.last)
        #expect(attachment.seconds == 2)
        let restored = try JSONDecoder().decode(ClientMessage.self, from: JSONEncoder().encode(message))
        #expect(restored.audio == message.audio)
        for invalid in [
            json.replacingOccurrences(of: "24001", with: "720001"),
            json.replacingOccurrences(of: "24001", with: "5999"),
            json.replacingOccurrences(of: "userMessage", with: "agentMessage"),
            json.replacingOccurrences(of: #""audio":"#, with: #""withdrawn":true,"audio":"#),
            #"{"id":"m:1","type":"userMessage","text":"🎙 0:02"}"#
        ] {
            let decoded = try JSONDecoder().decode(ClientMessage.self, from: Data(invalid.utf8))
            #expect(decoded.audio == nil)
        }
        let clip = try #require(ClientVoiceClip(pcm16: Data(repeating: 42, count: 48_002), model: "audio"))
        func api(_ data: Data, mime: String = "audio/wav") throws -> ClientSessionAPI {
            let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!),
                data: { request in
                    let url = try #require(request.url)
                    #expect(url.path == "/client/v1/sessions/s1/audio")
                    #expect(request.httpMethod == "GET")
                    let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems
                    #expect(query == [URLQueryItem(name: "itemId", value: message.id), URLQueryItem(name: "index", value: "1")])
                    return (data, HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil,
                        headerFields: ["Content-Type": mime])!)
                }, bytes: { _ in throw CancellationError() })
            return ClientSessionAPI(transport: transport)
        }
        let result = try await api(clip.data).voice(sessionId: "s1", itemId: message.id, index: 1, attachment: attachment)
        #expect(result == clip.data)
        for invalid in try [api(Data(clip.data.dropLast())), api(Data(count: clip.data.count)),
                            api(clip.data, mime: "text/plain")] {
            await #expect(throws: ClientConnectionError.invalidResponse) {
                _ = try await invalid.voice(sessionId: "s1", itemId: message.id, index: 1, attachment: attachment)
            }
        }
    }

    @Test func voiceCommandCarriesOnlyAnUploadReferenceAndChecksTheModel() async throws {
        // One full chunk including the WAV header. PCM16 samples of -1 maximize "/" in Base64.
        let pcm = Data(repeating: 0xff, count: 512 * 1024 - 44)
        let clip = try #require(ClientVoiceClip(pcm16: pcm, model: "voice"))
        let sha = SHA256.hash(data: clip.data).map { String(format: "%02x", $0) }.joined()
        let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!),
            data: { request in
                let url = try #require(request.url)
                let reply: [String: Any]
                if url.lastPathComponent == "capabilities" {
                    reply = ["schemaVersion": 1, "sessionId": "s1", "readMessages": true, "currentModel": "voice",
                        "send": ["available": true], "stop": ["available": false], "sendAudio": true, "sendImages": true, "sendFiles": true,
                        "reliableMessages": ["version": 1, "messageIdentityVersion": 2, "maximumAgeSeconds": 604800],
                        "imageUploads": ["version": 1, "maximumImages": 8, "maximumBytes": 20971520,
                                         "chunkBytes": 524288, "maximumAgeSeconds": 604800]]
                } else if url.lastPathComponent == "composer" {
                    reply = ["schemaVersion": 1, "sessionId": "s1", "currentModel": "voice",
                        "models": [["id": "voice", "name": "Voice", "reasoningLevels": [], "audioInput": true]],
                        "switchModel": ["available": true], "switchReasoning": ["available": false]]
                } else {
                    let data = try #require(request.httpBody)
                    let body = try JSONSerialization.jsonObject(with: data) as! [String: Any]
                    let begin = request.httpMethod == "POST"
                    let uploadID = try #require(begin ? body["uploadId"] as? String : url.lastPathComponent)
                    let names = ["request_voice-0": "test.png", "request_voice-audio": "voice.wav",
                                 "request_voice-audio-1": "voice.wav", "request_voice-file-0": "notes.md"]
                    #expect(names[uploadID] != nil)
                    if begin {
                        #expect(body["fileName"] as? String == names[uploadID])
                    } else {
                        #expect(request.httpMethod == "PUT")
                        #expect(data.count <= 720 * 1024)
                        #expect(body["dataBase64"] as? String == clip.data.base64EncodedString())
                    }
                    #expect(body["sha256"] as? String == sha)
                    reply = ["schemaVersion": 1, "offset": begin ? 0 : clip.data.count,
                             "byteLength": clip.data.count, "sha256": sha, "uploadId": uploadID]
                }
                return (try JSONSerialization.data(withJSONObject: reply),
                    HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
            }, bytes: { _ in throw CancellationError() })
        let api = ClientSessionAPI(transport: transport)
        #expect(try await api.voiceInputModel(sessionId: "s1") == "voice")
        let socket = TestSessionSocket()
        let client = SessionSyncClient(connect: { socket }, history: { _, _ in throw CancellationError() })
        let handle = await client.openSession("s1")
        _ = try await socket.handshake()
        let sending = Task {
            do {
                return try await api.sendSynchronized(using: client, sessionID: "s1", commandID: "request_voice",
                    messageID: "msg", createdAt: "now", text: "compare",
                    images: [ClientDraftImage(fileName: "test.png", data: clip.data)],
                    mentions: [], voices: [clip, clip], files: [.init(fileName: "notes.md", data: clip.data)]) {}
            } catch { socket.close(); throw error }
        }
        var outgoing = socket.outgoing.stream.makeAsyncIterator()
        let frame = try #require(await outgoing.next())
        #expect(frame["params"]["text"].text == "compare")
        let audio = frame["params"]["audioUpload"].items
        #expect(audio.map { $0["sha256"].text } == [sha, sha])
        #expect(audio.map { $0["model"].text } == ["voice", "voice"])
        #expect(audio.map { $0["uploadId"].text } == ["request_voice-audio", "request_voice-audio-1"])
        #expect(frame["params"]["imageUploadIds"].items.map(\.text) == ["request_voice-0"])
        let files = frame["params"]["fileUploads"].items
        #expect(files.map { $0["uploadId"].text } == ["request_voice-file-0"])
        #expect(files.map { $0["fileName"].text } == ["notes.md"])
        #expect(files.map { $0["sha256"].text } == [sha])
        #expect(try JSONEncoder().encode(frame).count < 1024)
        socket.push(["type": .string("receipt"), "commandId": .string("request_voice"),
                     "status": .string("accepted"), "messageId": .string("client:accepted")])
        #expect(try await sending.value.messageId == "client:accepted")
        await handle.close()
        await client.shutdown()
    }

    @Test func subscriptionFailureKeepsCommandReceiptAlive() async throws {
        let socket = TestSessionSocket()
        let client = SessionSyncClient(connect: { socket }, history: { _, _ in throw CancellationError() })
        let handle = await client.openSession("s1")
        let sub = try await socket.handshake()
        let sending = Task { try await client.send(.init(text: "hello", clientMessageID: "m"), to: "s1", commandID: "cmd") }
        var outgoing = socket.outgoing.stream.makeAsyncIterator()
        #expect(await outgoing.next()?["commandId"].text == "cmd")
        socket.push(["type": .string("error"), "subscriptionId": .string(sub), "error": .object([
            "code": .string("STORE_QUEUE_TIMEOUT"), "message": .string("timeout"), "retryable": .bool(false)
        ])])
        socket.push(["type": .string("receipt"), "commandId": .string("cmd"), "status": .string("accepted")])
        #expect(try await sending.value.status == "accepted")
        await handle.close()
        await client.shutdown()
    }

    @Test func stopPrecedesPendingSendsAcrossAliasesAndReconnect() async throws {
        let first = TestSessionSocket(), second = TestSessionSocket()
        let pool = SocketPool([first, second])
        let client = SessionSyncClient(connect: { try await pool.open() }, history: { _, _ in throw CancellationError() })
        let page = await client.openSession("s")
        _ = try await first.handshake()
        let gate = client.stopGate
        let request = try #require(gate.begin(sessionID: "s", logicalID: "logical", turnID: "A",
                                              bindingID: "binding", commandID: "stop-A"))
        #expect(gate.holds("s") && gate.holds("logical"))
        #expect(gate.begin(sessionID: "logical", turnID: "A") == nil)
        let held = Task { try await client.send(.init(text: "B", clientMessageID: "id-B"),
                                               to: "logical", commandID: "cmd-B") }
        let unrelated = Task { try await client.send(.init(text: "other", clientMessageID: "id-other"),
                                                    to: "other", commandID: "cmd-other") }
        var outgoing = first.outgoing.stream.makeAsyncIterator()
        #expect(await outgoing.next()?["commandId"].text == "cmd-other")
        first.push(["type": .string("receipt"), "commandId": .string("cmd-other"), "status": .string("accepted")])
        #expect(try await unrelated.value.status == "accepted")
        let stop = Task { try await client.stop(request) }
        let original = try #require(await outgoing.next())
        #expect(original["operation"].text == "interrupt")
        #expect(original["params"]["bindingId"].text == "binding")
        #expect(original["params"]["turnId"].text == "A")
        first.close()
        _ = try await second.handshake()
        var reconnected = second.outgoing.stream.makeAsyncIterator()
        #expect(await reconnected.next()?["commandId"].text == "stop-A")
        let queue = try json(#"{"schemaVersion":1,"generation":1,"revision":3,"paused":true,"count":2}"#)
        second.push(["type": .string("receipt"), "commandId": .string("stop-A"), "sessionId": .string("s"),
                     "turnId": .string("A"), "status": .string("accepted"), "messageQueue": queue])
        #expect(try await stop.value.messageQueue?.paused == true)
        #expect(!gate.holds("logical"))
        var updates = page.updates.makeAsyncIterator()
        while let update = await updates.next() {
            if update.messageQueue?.paused == true {
                #expect(update.messageQueue?.count == 2)
                #expect(update.revision == nil)
                #expect(update.messages.isEmpty)
                break
            }
        }
        let sent = try #require(await reconnected.next())
        #expect(sent["commandId"].text == "cmd-B")
        #expect(sent["params"]["clientMessageId"].text == "id-B")
        second.push(["type": .string("receipt"), "commandId": .string("cmd-B"), "status": .string("accepted")])
        #expect(try await held.value.status == "accepted")
        await page.close()
        await client.shutdown()
    }

    @Test(arguments: [false, true])
    func rejectedStopReportsQueueOutcomeAndGuardsUnsubmittedFrames(paused: Bool) async throws {
        let socket = TestSessionSocket()
        let client = SessionSyncClient(connect: { socket }, history: { _, _ in throw CancellationError() })
        let page = await client.openSession("s")
        _ = try await socket.handshake()
        let request = try #require(client.stopGate.begin(sessionID: "s", turnID: "A", commandID: "stop"))
        let held = Task { try await client.send(.init(text: "C", clientMessageID: "id-C"), to: "s", commandID: "C") }
        var outgoing = socket.outgoing.stream.makeAsyncIterator()
        let stop = Task { try await client.stop(request) }
        #expect(await outgoing.next()?["commandId"].text == "stop")
        var reply: [String: SyncValue] = ["type": .string("receipt"), "commandId": .string("stop"),
            "status": .string("rejected"), "error": .object(["code": .string("SESSION_INTERRUPT_TIMEOUT"),
                "message": .string("停止超时"), "retryable": .bool(false)])]
        if paused {
            reply["messageQueue"] = try json(#"{"schemaVersion":1,"generation":1,"revision":1,"paused":true,"count":0}"#)
        }
        socket.push(reply)
        do { _ = try await stop.value; Issue.record("Timeout is not a successful interruption") }
        catch let failure as SessionStopFailure {
            #expect(failure.code == "SESSION_INTERRUPT_TIMEOUT")
            #expect((failure.messageQueue?.paused == true) == paused)
        }
        if paused {
            #expect(await outgoing.next()?["commandId"].text == "C")
            socket.push(["type": .string("receipt"), "commandId": .string("C"), "status": .string("accepted")])
            #expect(try await held.value.status == "accepted")
        } else {
            do { _ = try await held.value; Issue.record("No pause acknowledgement") }
            catch let failure as ClientServiceFailure { #expect(failure.code == "QUEUE_PAUSE_UNCONFIRMED") }
        }
        await page.close()
        await client.shutdown()
    }

    @Test func trackedSendExpiresBeforeReadyAndNeverFlushesAfterHandshake() async throws {
        let socket = TestSessionSocket()
        let client = SessionSyncClient(connect: { socket }, history: { _, _ in throw CancellationError() },
                                       commandTimeout: .milliseconds(250))
        let page = await client.openSession("s1")
        do {
            _ = try await client.submitMessage(.init(text: "unsent", clientMessageID: "m1"),
                                               sessionID: "s1", commandID: "expired")
            Issue.record("No handshake was received")
        } catch let error as URLError {
            #expect(error.code == .timedOut)
        }
        _ = try await socket.handshake()
        var outgoing = socket.outgoing.stream.makeAsyncIterator()
        let next = Task {
            try await client.submitMessage(.init(text: "next", clientMessageID: "m2"),
                                           sessionID: "s1", commandID: "next")
        }
        #expect(await outgoing.next()?["commandId"].text == "next")
        socket.push(["type": .string("receipt"), "commandId": .string("next"), "status": .string("accepted")])
        #expect(try await next.value.status == "accepted")
        await page.close()
        await client.shutdown()
    }

    @Test func trackedSendExpiresDuringRepeatedConnectionFailures() async throws {
        let client = SessionSyncClient(connect: { throw URLError(.networkConnectionLost) },
                                       history: { _, _ in throw CancellationError() },
                                       commandTimeout: .milliseconds(1150))
        do {
            _ = try await client.submitMessage(.init(text: "offline", clientMessageID: "m"),
                                               sessionID: "s1", commandID: "offline")
            Issue.record("The connection never opened")
        } catch let error as URLError {
            #expect(error.code == .timedOut)
        }
        await client.shutdown()
    }

    @Test func expiredWriterCannotSendAgainWhenRetryReusesCommandID() async throws {
        let gate = AsyncStream<Void>.makeStream()
        let socket = TestSessionSocket(holdSubscription: gate.stream)
        let client = SessionSyncClient(connect: { socket }, history: { _, _ in throw CancellationError() },
                                       commandTimeout: .milliseconds(300))
        let page = await client.openSession("s1")
        _ = try await socket.handshake()
        let draft = SessionSyncDraft(text: "hello", clientMessageID: "m")
        do {
            _ = try await client.submitMessage(draft, sessionID: "s1", commandID: "same")
            Issue.record("The writer is blocked by the subscription")
        } catch let error as URLError {
            #expect(error.code == .timedOut)
        }
        let retry = Task { try await client.submitMessage(draft, sessionID: "s1", commandID: "same") }
        try await Task.sleep(for: .milliseconds(30))
        gate.continuation.finish()
        var outgoing = socket.outgoing.stream.makeAsyncIterator()
        #expect(await outgoing.next()?["commandId"].text == "same")
        let other = await client.openSession("other")
        #expect(await outgoing.next()?["type"].text == "subscribe")
        socket.push(["type": .string("receipt"), "commandId": .string("same"), "status": .string("accepted")])
        #expect(try await retry.value.status == "accepted")
        await other.close()
        await page.close()
        await client.shutdown()
    }

    @Test func receiptTimeoutReturnsUnconfirmedWithoutStartingAnotherNetworkWait() async throws {
        let socket = TestSessionSocket()
        let client = SessionSyncClient(connect: { socket }, history: { _, _ in throw CancellationError() },
                                       commandTimeout: .milliseconds(200))
        let page = await client.openSession("s1")
        _ = try await socket.handshake()
        let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!),
            data: { _ in
                Issue.record("The send deadline has already expired")
                throw URLError(.timedOut)
            }, bytes: { _ in throw CancellationError() })
        let sending = Task {
            try await ClientSessionAPI(transport: transport).sendSynchronized(using: client, sessionID: "s1",
                commandID: "original", messageID: "message", createdAt: "now", text: "hello", images: [], mentions: []) {}
        }
        var outgoing = socket.outgoing.stream.makeAsyncIterator()
        #expect(await outgoing.next()?["commandId"].text == "original")
        do { _ = try await sending.value; Issue.record("The receipt never arrived") }
        catch let error as ClientServiceFailure { #expect(error.code == "COMMAND_OUTCOME_UNCERTAIN") }
        await page.close()
        await client.shutdown()
    }

    @Test func lostReceiptEndsTheSendWithoutReplayingOnReconnect() async throws {
        let first = TestSessionSocket(), second = TestSessionSocket()
        let pool = SocketPool([first, second])
        let client = SessionSyncClient(connect: { try await pool.open() }, history: { _, _ in throw CancellationError() })
        let handle = await client.openSession("s1")
        _ = try await first.handshake()
        let sending = Task { try await client.send(.init(text: "hello", clientMessageID: "m"), to: "s1", commandID: "stable") }
        var initial = first.outgoing.stream.makeAsyncIterator()
        let original = await initial.next()
        #expect(original?["commandId"].text == "stable")
        first.close()
        _ = try await second.handshake()
        do {
            _ = try await sending.value
            Issue.record("Expected the interrupted send to report a lost connection")
        } catch let error as URLError {
            #expect(error.code == .networkConnectionLost)
        }
        await handle.close()
        await client.shutdown()
    }

    @Test func missingReceiptAfterDisconnectKeepsOriginalIntentUnconfirmed() async throws {
        let first = TestSessionSocket(), second = TestSessionSocket()
        let pool = SocketPool([first, second])
        let client = SessionSyncClient(connect: { try await pool.open() }, history: { _, _ in throw CancellationError() })
        let handle = await client.openSession("s1")
        _ = try await first.handshake()
        let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!),
            data: { request in
                #expect(request.httpMethod == "GET")
                throw ClientServiceFailure(statusCode: 404, code: "COMMAND_NOT_FOUND")
            }, bytes: { _ in throw URLError(.cancelled) })
        let sending = Task {
            try await ClientSessionAPI(transport: transport).sendSynchronized(using: client, sessionID: "s1",
                commandID: "original", messageID: "message", createdAt: "now", text: "hello", images: [], mentions: []) {}
        }
        var outgoing = first.outgoing.stream.makeAsyncIterator()
        #expect(await outgoing.next()?["commandId"].text == "original")
        first.close()
        _ = try await second.handshake()
        do { _ = try await sending.value; Issue.record("Missing receipt must remain unconfirmed") }
        catch let error as ClientServiceFailure {
            #expect(error.code == "COMMAND_OUTCOME_UNCERTAIN")
            #expect(error.message?.contains("COMMAND_NOT_FOUND") == true)
            #expect(error.message?.contains("-1005") == true)
        }
        await handle.close()
        await client.shutdown()
    }

    @Test func failedSyncCannotEraseAnExistingReasonOrDiscardACodeOnlyFailure() throws {
        var view = SessionViewUpdate(sessionID: "s")
        let json = #"[{"id":"a","type":"userMessage","turnId":"t","text":"private","processingError":"known cause"},{"id":"b","type":"userMessage","turnId":"u","text":"private"}]"#
        view.messages = try JSONDecoder().decode([ClientMessage].self, from: Data(json.utf8))
        for turn in ["t", "u"] {
            view.turns[turn] = .init(turnID: turn, status: "failed", outcomeSummary: nil,
                error: .init(code: "WORKER_EXITED", message: " ", retryable: false), finalMessageIDs: [])
        }
        let page = try SessionSyncPagePresentation(view)
        #expect(page.messages.map(\.processingError) == ["known cause", "WORKER_EXITED"])
    }

    @Test(arguments: ["system", "warning", "error"])
    func historicalProviderFailureStaysWithItsTurn(noticeType: String) throws {
        let failure = SessionSyncFailure(code: "PROVIDER_TURN_FAILED", message: "执行失败", retryable: false)
        var view = SessionViewUpdate(sessionID: "s")
        view.turns["old"] = .init(turnID: "old", status: "failed", outcomeSummary: nil,
                                  error: failure, finalMessageIDs: [])
        let notice = ["id": "notice", "turnId": "old", "type": noticeType, "text": failure.message]
        let latest = ["id": "latest", "turnId": "new", "type": "agentMessage", "text": "最新回复"]
        view.messages = try JSONDecoder().decode([ClientMessage].self, from: JSONEncoder().encode([notice, latest]))
        #expect(try SessionSyncPagePresentation(view).messages.map(\.id) == ["notice", "latest"])
        view.messages.removeFirst()
        #expect(try SessionSyncPagePresentation(view).messages.map(\.id) == ["latest"])
    }

    @Test func failedSendKeepsItsPositionAsTheTimelineAdvances() throws {
        let error = SessionSyncFailure(code: "IMAGE_UPLOAD_NOT_FOUND", message: "图片发送失败", retryable: false)
        var view = SessionViewUpdate(sessionID: "s")
        view.rejectedCommands["command"] = error
        view.rejectedMessageIDs["command"] = "local"
        view.turns["older"] = .init(turnID: "older", status: "failed", outcomeSummary: nil,
                                    error: error, finalMessageIDs: [])
        func row(_ jsonText: String) throws -> ClientMessage {
            try JSONDecoder().decode(ClientMessage.self, from: Data(jsonText.utf8))
        }
        view.messages = [try row(#"{"id":"first","type":"userMessage","text":"test","createdAt":"2026-11-30T10:00:00Z"}"#)]
        #expect(try SessionSyncPagePresentation(view).messages.map(\.id) == ["first"])
        view.messages.append(try row(#"{"id":"new","type":"userMessage","text":"test","createdAt":"2026-11-30T10:00:01.500Z"}"#))
        #expect(try SessionSyncPagePresentation(view).messages.map(\.id) == ["first", "new"])
        view.messages.insert(try row(#"{"id":"server","type":"userMessage","text":"test","clientMessageId":"local"}"#), at: 1)
        let page = try SessionSyncPagePresentation(view)
        #expect(page.messages.map(\.id) == ["first", "server", "new"])
        #expect(page.messages[1].processingError == error.message)
    }

    @Test func changedSessionIsWarmBeforeItsFirstPageOpens() async throws {
        let background = TestSessionSocket(), foreground = TestSessionSocket()
        let pool = SocketPool([background, foreground])
        let client = SessionSyncClient(connect: { try await pool.open() }, history: { _, _ in throw CancellationError() })
        await client.preloadChangedSession("s1")
        let sub = try await background.handshake()
        let message = try json(#"{"id":"m","type":"agentMessage","text":"已经收到"}"#)
        background.push(["type": .string("snapshot"), "subscriptionId": .string(sub),
                         "revision": .string("81"), "snapshot": .object(["items": .array([message])])])
        background.push(["type": .string("caughtUp"), "subscriptionId": .string(sub), "revision": .string("81")])
        // Completing the one-shot preload retires its socket.
        for await _ in background.outgoing.stream {}
        let page = await client.openSession("s1")
        var updates = page.updates.makeAsyncIterator()
        let cached = await updates.next()
        #expect(cached?.revision == "81")
        #expect(cached?.messages.first?.text == "已经收到")
        _ = try await foreground.handshake(after: "81")
        await page.close()
        await client.shutdown()
    }

    @Test func interactionStateUsesTheExistingSubscriptionAndOnlySubmitSends() async throws {
        let socket = TestSessionSocket()
        let client = SessionSyncClient(connect: { socket }, history: { _,_ in throw CancellationError() })
        let window = await client.openSession("s1")
        let sub = try await socket.handshake()
        let definition = String(repeating:"1",count:64)
        let item: SyncValue = .object(["id":.string("answer"),"type":.string("agentMessage"),"text":.string(""),
            "interaction": .object(["definitionKey":.string(definition),"spec":.object(["type":.string("progress")])])])
        socket.push(["type":.string("snapshot"),"subscriptionId":.string(sub),"revision":.string("1"),
                     "snapshot":.object(["items":.array([item])])])
        socket.push(["type":.string("caughtUp"),"subscriptionId":.string(sub),"revision":.string("1")])
        for await update in window.updates where update.status == .live {
            #expect(update.messages.first?.interaction?.definitionKey == definition)
            break
        }
        let endpoint = InteractionEndpoint(client:client,sessionID:"s1",scope:"test")
        let read = Task { try await endpoint.request(messageID:"answer", definitionKey:definition, input:.object(["kind":.string("read")])) }
        var frames = socket.outgoing.stream.makeAsyncIterator()
        let first = await frames.next()
        #expect(first?["type"].text == "interaction.read")
        let key = try #require(first?["requestId"].text)
        let state: SyncValue = .object(["messageId":.string("answer"),"definitionKey":.string(definition),"revision":.string("4")])
        socket.push(["type":.string("interaction.state"),"sessionId":.string("s1"),"subscriptionId":.string(sub),
                     "requestId":.string(key),"states":.array([state]),"canEdit":.bool(true)])
        let reply = try await read.value
        #expect(reply["revision"].text == "4")
        let submit = Task { try await endpoint.request(messageID:"answer",definitionKey:definition,
            input:.object(["kind":.string("submit"),"commandId":.string("card-send"),"expectedRevision":.string("4"),
                "values":.object(["items":.object(["i0":.number(0)])])])) }
        let command = await frames.next()
        #expect(command?["operation"].text == "send")
        #expect(command?["params"]["text"] == .null)
        #expect(command?["params"]["interaction"]["values"]["items"]["i0"].number == 0)
        socket.push(["type":.string("receipt"),"sessionId":.string("s1"),"commandId":.string("card-send"),
                     "messageId":.string("result"),"status":.string("accepted")])
        let result = try await submit.value
        #expect(result["messageId"].text == "result")
        await window.close()
    }

    @Test func liveItemDisplaysWithoutAdvancingRecoveryCursor() async throws {
        let socket = TestSessionSocket()
        let client = SessionSyncClient(connect: { socket }, history: { _, _ in throw CancellationError() })
        let window = await client.openSession("s1")
        let sub = try await socket.handshake()
        socket.push(["type": .string("snapshot"), "subscriptionId": .string(sub),
                     "revision": .string("1"), "snapshot": .object(["items": .array([])])])
        socket.push(["type": .string("caughtUp"), "subscriptionId": .string(sub), "revision": .string("1")])
        socket.push(["type": .string("live"), "subscriptionId": .string(sub), "sessionId": .string("s1"),
                     "operation": try json(#"{"op":"timeline.upsert","itemId":"m","item":{"id":"m","type":"agentMessage","turnId":"t","text":"hello"}}"#)])
        for await update in window.updates where update.messages.first?.text == "hello" {
            #expect(update.revision == "1")
            break
        }
        await window.close()
    }

    @Test(arguments: ["final_answer", "commentary"])
    func liveAndCommittedStreamingMessageKeepTheSameRole(_ role: String) async throws {
        let socket = TestSessionSocket()
        let client = SessionSyncClient(connect: { socket }, history: { _, _ in throw CancellationError() })
        let window = await client.openSession("s1")
        let sub = try await socket.handshake()
        socket.push(["type": .string("snapshot"), "subscriptionId": .string(sub),
                     "revision": .string("1"), "snapshot": .object(["items": .array([])])])
        socket.push(["type": .string("caughtUp"), "subscriptionId": .string(sub), "revision": .string("1")])
        let item: [String: SyncValue] = ["id": .string("m"), "turnId": .string("t"), "type": .string("agentMessage"),
                                         "status": .string("inProgress"), "presentationRole": .string(role)]
        var liveItem = item
        liveItem["text"] = .string("你")
        let live = SyncValue.object(["op": .string("timeline.upsert"), "itemId": .string("m"), "item": .object(liveItem)])
        socket.push(["type": .string("live"), "subscriptionId": .string(sub), "operation": live])
        for await update in window.updates where update.messages.first?.id == "m" {
            #expect(update.messages.first?.presentationRole == role)
            #expect(update.revision == "1")
            break
        }
        let upsert = SyncValue.object(["op": .string("message.upsert"), "messageId": .string("m"), "turnId": .string("t"),
                                       "role": .string("assistant"), "phase": .string("partial"), "text": .string("你"), "item": .object(item)])
        let append = try json(#"{"op":"message.append","messageId":"m","turnId":"t","baseContentRevision":"2","contentRevision":"3","text":"好"}"#)
        for (revision, op) in [(2, upsert), (3, append)] {
            let cursor = SyncValue.string(String(revision))
            socket.push(["type": .string("delta"), "subscriptionId": .string(sub), "baseRevision": .string(String(revision - 1)),
                         "revision": cursor, "changes": .array([.object(["revision": cursor, "ops": .array([op])])])])
            for await update in window.updates where update.revision == String(revision) {
                #expect(update.messages.count == 1)
                #expect(update.messages.first?.presentationRole == role)
                #expect(update.messages.first?.text == (revision == 2 ? "你" : "你好"))
                break
            }
        }
        await window.close()
        await client.shutdown()
    }

    @Test(arguments: ["succeeded", "stopped", "failed"])
    func committedTurnRetiresPendingAndLateReplyFragments(_ outcome: String) async throws {
        let socket = TestSessionSocket()
        let client = SessionSyncClient(connect: { socket }, history: { _, _ in throw CancellationError() })
        let window = await client.openSession("s1")
        let sub = try await socket.handshake()
        let snapshot = try json(#"""
        {"items":[{"id":"m","type":"agentMessage","turnId":"t","text":"已保存","status":"inProgress"}],
         "execution":{"activeTurnId":"t","turns":[{"turnId":"t","status":"running"}]}}
        """#)
        socket.push(["type": .string("snapshot"), "subscriptionId": .string(sub), "revision": .string("1"), "snapshot": snapshot])
        socket.push(["type": .string("caughtUp"), "subscriptionId": .string(sub), "revision": .string("1")])
        let fragment = try json(#"{"op":"timeline.upsert","itemId":"m","item":{"id":"m","type":"agentMessage","turnId":"t","text":"因为一个视频包含多个工序，而","status":"inProgress"}}"#)
        socket.push(["type": .string("live"), "subscriptionId": .string(sub), "operation": fragment])
        let live = await window.updates.first { $0.messages.first?.text == fragment["item"]["text"].text }
        #expect(live?.revision == "1")

        var ops: [SyncValue] = []
        switch outcome {
        case "succeeded":
            ops.append(try json(#"{"op":"message.upsert","messageId":"m","turnId":"t","role":"assistant","phase":"final","text":"因为一个视频包含多个工序，而每个工序都需要标注。","item":{"status":"completed"}}"#))
            ops.append(try json(#"{"op":"turn.finish","turnId":"t","outcome":"succeeded","finalMessageIds":["m"]}"#))
        case "failed":
            ops.append(try json(#"{"op":"turn.finish","turnId":"t","outcome":"failed","error":{"code":"FAILED","message":"失败","retryable":false}}"#))
        default:
            ops.append(try json(#"{"op":"turn.finish","turnId":"t","outcome":"stopped"}"#))
        }
        socket.push(["type": .string("delta"), "subscriptionId": .string(sub), "baseRevision": .string("1"),
                     "revision": .string("2"), "changes": .array([.object(["revision": .string("2"), "ops": .array(ops)])])])
        let committed = await window.updates.first { $0.revision == "2" }
        let expected = outcome == "succeeded" ? "因为一个视频包含多个工序，而每个工序都需要标注。" : "已保存"
        #expect(committed?.turns["t"]?.status == outcome)
        #expect(committed?.messages.map(\.text) == [expected])
        if outcome == "succeeded" {
            #expect(committed?.messages.first?.presentationRole == "final_answer")
            #expect(committed?.messages.first?.status == "completed")
        }

        // Use a new turn's live text as a barrier, without another durable update.
        socket.push(["type": .string("live"), "subscriptionId": .string(sub), "operation": fragment])
        let next = try json(#"{"op":"timeline.upsert","itemId":"n","item":{"id":"n","type":"agentMessage","turnId":"next","text":"下一轮"}}"#)
        socket.push(["type": .string("live"), "subscriptionId": .string(sub), "operation": next])
        let afterLate = await window.updates.first { $0.messages.last?.id == "n" }
        #expect(afterLate?.revision == "2")
        #expect(afterLate?.messages.map(\.text) == [expected, "下一轮"])
        await window.close()
        await client.shutdown()
    }

    @Test func liveFinishKeepsStreamingTextUntilCommittedFinalBodyArrives() async throws {
        let socket = TestSessionSocket()
        let client = SessionSyncClient(connect: { socket }, history: { _, _ in throw CancellationError() })
        let window = await client.openSession("s1")
        let sub = try await socket.handshake()
        let snapshot = try json(#"""
        {"items":[{"id":"m","type":"agentMessage","turnId":"t","text":"草稿","presentationRole":"final_answer","status":"streaming"}],
         "execution":{"activeTurnId":"t","turns":[{"turnId":"t","status":"running"}]}}
        """#)
        socket.push(["type": .string("snapshot"), "subscriptionId": .string(sub), "revision": .string("1"), "snapshot": snapshot])
        socket.push(["type": .string("caughtUp"), "subscriptionId": .string(sub), "revision": .string("1")])
        let live = try json(#"{"op":"timeline.upsert","itemId":"m","item":{"id":"m","type":"agentMessage","turnId":"t","text":"草稿的实时后文","status":"streaming"}}"#)
        socket.push(["type": .string("live"), "subscriptionId": .string(sub), "operation": live])
        let finish = try json(#"{"op":"turn.finish","turnId":"t","outcome":"succeeded","finalMessageIds":["m"]}"#)
        socket.push(["type": .string("live"), "subscriptionId": .string(sub), "operation": finish])
        let early = await window.updates.first { $0.latestFinishedTurnID == "t" }
        #expect(early?.revision == "1")
        #expect(early?.messages.first?.text == "草稿的实时后文")

        // The final body can be shorter, omit item status and precede the durable turn.finish.
        let change = try json(#"{"revision":"2","ops":[{"op":"message.upsert","messageId":"m","turnId":"t","role":"assistant","phase":"final","text":"定稿"}]}"#)
        socket.push(["type": .string("delta"), "subscriptionId": .string(sub), "baseRevision": .string("1"),
                     "revision": .string("2"), "changes": .array([change])])
        let final = await window.updates.first { $0.revision == "2" }
        #expect(final?.messages.map(\.text) == ["定稿"])
        #expect(final?.messages.first?.presentationRole == "final_answer")
        await window.close()
        await client.shutdown()
    }

    @Test func committedResultSupersedesLiveToolEvenIfCompletionWasMissed() async throws {
        let socket = TestSessionSocket()
        let client = SessionSyncClient(connect: { socket }, history: { _, _ in throw CancellationError() })
        let window = await client.openSession("s1")
        let sub = try await socket.handshake()
        socket.push(["type": .string("snapshot"), "subscriptionId": .string(sub),
                     "revision": .string("1"), "snapshot": .object(["items": .array([])])])
        socket.push(["type": .string("caughtUp"), "subscriptionId": .string(sub), "revision": .string("1")])
        let start = try json(#"{"op":"timeline.upsert","itemId":"tool","item":{"id":"tool","type":"mcpToolCall","turnId":"t","text":"running","status":"running"}}"#)
        socket.push(["type": .string("live"), "subscriptionId": .string(sub), "sessionId": .string("s1"),
                     "operation": try json(#"{"op":"turn.start","turnId":"t"}"#)])
        socket.push(["type": .string("live"), "subscriptionId": .string(sub), "sessionId": .string("s1"), "operation": start])
        for await update in window.updates where update.messages.first?.id == "tool" {
            #expect(update.revision == "1")
            #expect(try SessionSyncPagePresentation(update).activity == "正在使用工具")
            break
        }
        let change = try json(#"{"revision":"2","ops":[{"op":"timeline.upsert","itemId":"tool","item":{"id":"tool","type":"mcpToolCall","turnId":"t","text":"result","status":"completed"}}]}"#)
        socket.push(["type": .string("delta"), "subscriptionId": .string(sub), "baseRevision": .string("1"),
                     "revision": .string("2"), "changes": .array([change])])
        for await update in window.updates where update.revision == "2" {
            #expect(update.messages.count == 1)
            #expect(update.messages.first?.text == "result")
            #expect(update.messages.first?.status == "completed")
            #expect(try SessionSyncPagePresentation(update).activity == nil)
            break
        }
        await window.close()
    }

    @Test func inventoryHintResumesLivePageFromCommittedRevision() async throws {
        let socket = TestSessionSocket()
        let client = SessionSyncClient(connect: { socket }, history: { _, _ in throw CancellationError() })
        let page = await client.openSession("s1")
        let sub = try await socket.handshake()
        socket.push(["type": .string("snapshot"), "subscriptionId": .string(sub),
                     "revision": .string("81"), "snapshot": .object(["items": .array([])])])
        socket.push(["type": .string("caughtUp"), "subscriptionId": .string(sub), "revision": .string("81")])
        for await update in page.updates where update.status == .live { break }
        await page.catchUp()
        var writes = socket.outgoing.stream.makeAsyncIterator()
        let request = await writes.next()
        #expect(request?["subscriptionId"].text == sub)
        #expect(request?["type"].text == "catchUp")
        await page.close()
        await client.shutdown()
    }

    @Test func observersShareConnectionAndReconnectDiscardsPartialBatch() async throws {
        let first = TestSessionSocket(), second = TestSessionSocket()
        let pool = SocketPool([first, second])
        let client = SessionSyncClient(connect: { try await pool.open() }, history: { _, _ in throw CancellationError() })
        let window = await client.openSession("s1")
        let other = await client.openSession("s1")
        let original = try await first.handshake()
        first.push(["type": .string("snapshot"), "subscriptionId": .string(original),
                    "revision": .string("81"), "snapshot": .object(["items": .array([])])])
        first.push(["type": .string("caughtUp"), "subscriptionId": .string(original), "revision": .string("81")])
        for await update in window.updates where update.status == .live { break }
        await window.close()
        let logical = Data(#"{"type":"delta","subscriptionId":"SUB","revision":"82","baseRevision":"81","changes":[{"revision":"82","ops":[{"op":"turn.start","turnId":"t"}]}]}"#.replacingOccurrences(of: "SUB", with: original).utf8)
        first.pushPart(logical.prefix(20), subscription: original, index: 0)
        first.close()
        let restored = try await second.handshake(after: "81")
        let replacement = Data(String(decoding: logical, as: UTF8.self).replacingOccurrences(of: original, with: restored).utf8)
        second.pushPart(replacement.prefix(20), subscription: restored, index: 0)
        second.pushPart(replacement.dropFirst(20), subscription: restored, index: 1)
        var sawCommit = false
        for await update in other.updates where update.revision == "82" {
            #expect(update.activeTurnID == "t")
            sawCommit = true
            break
        }
        #expect(sawCommit)
        #expect(original != restored)
        await other.close()
        await client.shutdown()
    }
}

private actor SocketPool {
    var sockets: [TestSessionSocket]
    init(_ sockets: [TestSessionSocket]) { self.sockets = sockets }
    func open() throws -> any SessionSyncSocket {
        guard !sockets.isEmpty else { throw CancellationError() }
        return sockets.removeFirst()
    }
}

private final class TestSessionSocket: SessionSyncSocket {
    let incoming = AsyncStream<Data>.makeStream()
    let outgoing = AsyncStream<SyncValue>.makeStream()
    let holdSubscription: AsyncStream<Void>?
    init(holdSubscription: AsyncStream<Void>? = nil) { self.holdSubscription = holdSubscription }
    func send(_ text: String) async throws {
        let frame = try JSONDecoder().decode(SyncValue.self, from: Data(text.utf8))
        outgoing.continuation.yield(frame)
        if frame["type"].text == "subscribe", let holdSubscription {
            for await _ in holdSubscription { break }
        }
    }
    func receive() async throws -> Data {
        var iterator = incoming.stream.makeAsyncIterator()
        guard let data = await iterator.next() else { throw URLError(.networkConnectionLost) }
        return data
    }
    func close() {
        incoming.continuation.finish()
        outgoing.continuation.finish()
    }
    func push(_ fields: [String: SyncValue]) {
        if let data = try? JSONEncoder().encode(fields) { incoming.continuation.yield(data) }
    }
    func pushPart(_ bytes: Data, subscription: String, index: Int) {
        push(["type": .string("batchPart"), "subscriptionId": .string(subscription), "batchId": .string("batch"),
              "partIndex": .number(Double(index)), "partCount": .number(2), "data": .string(bytes.base64EncodedString())])
    }
    func handshake(after: String? = nil) async throws -> String {
        var iterator = outgoing.stream.makeAsyncIterator()
        let hello = await iterator.next()
        #expect(hello?["type"].text == "hello")
        #expect(hello?["interactionVersion"].number == 1)
        push(["type": .string("ready"), "version":.number(1), "interactionVersion":.number(1), "connectionId": .string("c"), "heartbeatMs": .number(15000), "maxFrameBytes": .number(262144)])
        let sub = await iterator.next()
        #expect(sub?["type"].text == "subscribe")
        #expect(sub?["scope"].text == "session")
        #expect(sub?["afterRevision"].text == after)
        return try #require(sub?["subscriptionId"].text)
    }
}

extension SessionSyncTests {
    @Test func inventoryFragmentsAndSQLiteCommitOneCompleteRevisionPerHost() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = ClientInventoryStore(directory: directory)
        let payload = Data("""
        {"revision":4,"reset":true,
         "upserts":{"projects":[{"id":"p","name":"项目","status":"active","updatedAt":"now"}],
         "workerSessions":[{"id":"t","title":"T","projectId":"p","lifecycleState":"ready","executionStatus":"idle","updatedAt":"now"}],
         "sessions":[{"id":"s","title":"讨论","sessionKind":"projectChat","projectId":"p","executionStatus":"running","updatedAt":"now"}]},
         "deletes":{"projects":[],"workerSessions":[],"sessions":[]}}
        """.utf8)
        func fragment(_ range: Range<Int>) throws -> Data {
            try JSONSerialization.data(withJSONObject: ["offset":range.lowerBound, "total":payload.count,
                "bytes":payload[range].base64EncodedString()] as [String: Any])
        }
        var receiver = InventoryAssembly()
        let split = try #require(payload.firstIndex(of: 0xe9)) + 1
        let last = try fragment(split..<payload.count)
        #expect(throws: ClientConnectionError.self) { try receiver.consume(last, partial: true) }
        #expect(try receiver.consume(fragment(0..<split), partial: true) == nil)
        let full = try #require(try receiver.consume(last, partial: true))
        try await store.apply(full, scope: "a")
        try await store.apply(full, scope: "b")
        let restarted = ClientInventoryStore(directory: directory)
        let cached = try #require(try await restarted.load(scope: "a"))
        #expect(cached.revision == 4)
        #expect(cached.upserts.workerSessions == full.upserts.workerSessions)
        #expect(cached.upserts.sessions == full.upserts.sessions)
        #expect(cached.upserts.projects == full.upserts.projects)
        let change = try JSONDecoder().decode(ClientInventoryDelta.self, from: Data("""
        {"revision":5,"reset":false,"baseRevision":4,"upserts":{"projects":[],"workerSessions":[],"sessions":[]},
         "deletes":{"projects":[],"workerSessions":[],"sessions":["s"]}}
        """.utf8))
        try await restarted.apply(change, scope: "a")
        await #expect(throws: (any Error).self) { try await restarted.apply(change, scope: "a") }
        let updated = try #require(try await restarted.load(scope: "a"))
        #expect(updated.upserts.sessions.isEmpty && updated.revision == 5)
        #expect(try await restarted.load(scope: "b")?.upserts.sessions.count == 1)
        try await restarted.remove(scope: "a")
        #expect(try await restarted.load(scope: "a") == nil)
        let obsolete = String(decoding: payload, as: UTF8.self).replacingOccurrences(of: #""revision":4"#,
            with: #""revision":4,"cursors":{"sessions":"next"}"#)
        #expect(throws: ClientConnectionError.self) {
            try JSONDecoder().decode(ClientInventoryDelta.self, from: Data(obsolete.utf8))
        }
    }
}
