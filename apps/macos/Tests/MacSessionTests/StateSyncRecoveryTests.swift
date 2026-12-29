import Foundation
import XCTest
import CorptieClientCore
@testable import CorptieMac

private actor StreamProbe {
    private(set) var byteRequests = 0
    func noteByteRequest() { byteRequests += 1 }
}

private actor SnapshotTestServer {
    var requests = 0
    private var gate: CheckedContinuation<Void, Never>?
    func fetch() async -> Data {
        requests += 1
        let revision = requests == 1 ? 1 : 5
        if requests == 1 { await withCheckedContinuation { gate = $0 } }
        return Data("{\"revision\":\(revision),\"state\":{\"sessions\":[],\"workerSessions\":[],\"projects\":[],\"agents\":[],\"skills\":[],\"repositories\":[],\"integrationRuns\":[]}}".utf8)
    }
    func release() { gate?.resume(); gate = nil }
}
@MainActor final class StateSyncRecoveryTests: XCTestCase {
    func testNumericSummaryErrorDoesNotDiscardWorkerSnapshotOrLoosenOwnerValidation() async throws {
        let decoder = StateStreamDecoder()
        func snapshot(owner: String) -> Data {
            Data("""
            {"revision":9,"state":{"sessions":[],"projects":[],"agents":[],"skills":[],
            "repositories":[],"integrationRuns":[],"workerSessions":[
              {"id":"session:broken","logicalSessionId":"\(owner)","projectId":"p","title":"a",
               "lifecycleState":"in_progress","resourceVersion":1,"revision":1,"createdAt":"now","updatedAt":"now",
               "userSummary":{"state":"failed","errorCode":-32603}},
              {"id":"session:conflict","projectId":"p","title":"b","lifecycleState":"in_progress",
               "resourceVersion":1,"revision":1,"createdAt":"now","updatedAt":"now",
               "sessionPurpose":"temporaryProcessing","processingSource":"worktree_management",
               "userSummary":{"state":"failed","errorCode":"-32603"}}
            ]}}
            """.utf8)
        }
        let value = try await decoder.decodeSnapshot(snapshot(owner: "session:broken"))
        let store = AppStateStore()
        _ = store.apply(snapshot: value)
        XCTAssertEqual(store.revision, 9)
        XCTAssertEqual(store.tasks.count, 2)
        XCTAssertNil(store.task("session:broken")?.userSummary)
        XCTAssertEqual(store.task("session:conflict")?.userSummary?.errorCode, "-32603")
        XCTAssertTrue(store.task("session:conflict")?.sessionPurpose == .temporaryProcessing)
        do {
            _ = try await decoder.decodeSnapshot(snapshot(owner: "session:wrong"))
            XCTFail("A mismatched worker owner must still reject the snapshot")
        } catch ClientConnectionError.invalidResponse { }
    }

    private func makeController(_ server: SnapshotTestServer) throws -> (AppStateSyncController, AppStateStore) {
        let url = URL(string: "http://127.0.0.1:54321")!
        let transport = BackendTransport(endpoint: try BackendEndpoint(url), data: { request in
            let data = await server.fetch()
            return (data, HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }, bytes: { _ in throw URLError(.unsupportedURL) })
        let store = AppStateStore()
        return (AppStateSyncController(store: store, baseURL: url, transport: transport, artifactsChanged: {}), store)
    }
    func testConcurrentSnapshotRefreshesShareOneRequest() async throws {
        let server = SnapshotTestServer()
        let (controller, store) = try makeController(server)
        let tasks = (0..<20).map { _ in Task { await controller.refreshSnapshot() } }
        while await server.requests == 0 { await Task.yield() }
        for _ in 0..<30 { await Task.yield() }
        let requests = await server.requests
        XCTAssertEqual(requests, 1)
        XCTAssertTrue(controller.isProcessingEvents)
        await server.release()
        for task in tasks { await task.value }
        XCTAssertEqual(store.revision, 1)
        XCTAssertFalse(controller.isProcessingEvents)
    }
    func testNewerGapRequiresSnapshotToReachItsRevision() async throws {
        let server = SnapshotTestServer()
        let (controller, store) = try makeController(server)
        let first = Task { await controller.refreshSnapshot(minimumRevision: 1) }
        while await server.requests == 0 { await Task.yield() }
        let newer = Task { await controller.refreshSnapshot(minimumRevision: 5) }
        for _ in 0..<20 { await Task.yield() }
        await server.release()
        await first.value; await newer.value
        XCTAssertEqual(store.revision, 5)
        let count = await server.requests
        XCTAssertEqual(count, 2)
    }
    func testStopRejectsResponseFromCancelledSnapshotEvenIfTransportReturns() async throws {
        let server = SnapshotTestServer()
        let (controller, store) = try makeController(server)
        let task = Task { await controller.refreshSnapshot() }
        while await server.requests == 0 { await Task.yield() }
        controller.stop()
        await server.release()
        await task.value
        XCTAssertEqual(store.revision, 0)
        XCTAssertFalse(controller.isProcessingEvents)
    }
    func testMalformedStateFrameDoesNotBlockFollowingTerminalWhileSnapshotIsHeld() async throws {
        let url = URL(string: "http://127.0.0.1:54321")!
        let server = SnapshotTestServer()
        let transport = BackendTransport(endpoint: try BackendEndpoint(url), data: { request in
            let data = await server.fetch()
            return (data, HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }, bytes: { request in
            let stream = AsyncThrowingStream<Data, Error> { continuation in
                let frames = "event: state-change-set\ndata: {broken}\n\n" +
                    "event: session-terminal\n" +
                    #"data: {"sessionId":"S","bindingId":"binding","turnId":"T","status":"completed"}"# + "\n\n"
                continuation.yield(Data(frames.utf8))
                continuation.finish()
            }
            return (BackendByteStream(chunks: stream),
                    HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        })
        let store = AppStateStore()
        let controller = AppStateSyncController(store: store, baseURL: url, transport: transport, artifactsChanged: {})
        controller.start()
        let deadline = ContinuousClock.now + .seconds(3)
        while store.liveTerminals.isEmpty && ContinuousClock.now < deadline { await Task.yield() }
        XCTAssertEqual(store.liveTerminals.values.first?.turnId, "T")
        XCTAssertEqual(store.revision, 0)
        controller.stop()
        await server.release()
    }

    func testTypedDecoderKeepsUnknownEventsOutOfState() async throws {
        let decoder = StateStreamDecoder()
        let frame = try await decoder.decodeFrame(name: "unknown", data: "not-json")
        guard case .ignored = frame else { return XCTFail("Unknown frame must not be decoded as state") }
        do {
            _ = try await decoder.decodeFrame(name: "state-snapshot", data: "not-json")
            XCTFail("Malformed state must fail")
        } catch { }
    }

    /// A burst of change-set frames must still advance every revision, but
    /// publish the normalized state only once (plus the initial snapshot).
    func testBurstOfChangeSetFramesAdvancesEveryRevisionWithOneBatch() async throws {
        let url = URL(string: "http://127.0.0.1:54321")!
        let snapshot = Data(#"{"revision":1,"state":{"sessions":[],"workerSessions":[],"projects":[],"agents":[],"skills":[],"repositories":[],"integrationRuns":[]}}"#.utf8)
        func payload(_ revision: Int) -> String {
            #"{"snapshotRequired":false,"baseRevision":\#(revision - 1),"revision":\#(revision),"upserts":{"sessions":[],"workerSessions":[],"projects":[],"agents":[],"skills":[],"repositories":[],"integrationRuns":[]},"deletes":{"sessions":[],"workerSessions":[],"projects":[],"agents":[],"skills":[],"repositories":[],"integrationRuns":[]}}"#
        }
        let frames = (2...6).map { "event: state-change-set\ndata: \(payload($0))\n\n" }.joined()

        // The wire framing and the typed decoder must both accept the fixture.
        let decoder = StateStreamDecoder()
        let firstFrame = try await decoder.decodeFrame(name: "state-change-set", data: payload(2))
        guard case .changes = firstFrame else {
            XCTFail("first frame did not decode into a change-set")
            return
        }
        let parseStream = AsyncThrowingStream<Data, Error> { continuation in
            continuation.yield(Data(frames.utf8))
            continuation.finish()
        }
        var parsedEvents = 0
        for try await _ in ServerSentEventStream.events(from: BackendByteStream(chunks: parseStream)) {
            parsedEvents += 1
        }
        XCTAssertEqual(parsedEvents, 5)

        let probe = StreamProbe()
        let transport = BackendTransport(endpoint: try BackendEndpoint(url), data: { request in
            (snapshot, HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }, bytes: { request in
            await probe.noteByteRequest()
            let stream = AsyncThrowingStream<Data, Error> { continuation in
                continuation.yield(Data(frames.utf8))
                continuation.finish()
            }
            return (
                BackendByteStream(chunks: stream),
                HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
            )
        })
        let store = AppStateStore()
        let controller = AppStateSyncController(
            store: store, baseURL: url, transport: transport, artifactsChanged: {}
        )
        var publications = 0
        let cancellable = store.$state.sink { _ in publications += 1 }
        defer { cancellable.cancel() }
        let baseline = publications

        controller.start()
        let deadline = ContinuousClock.now + .seconds(5)
        while store.revision < 6, ContinuousClock.now < deadline {
            await Task.yield()
        }
        controller.stop()

        let byteRequests = await probe.byteRequests
        XCTAssertEqual(
            store.revision, 6,
            "syncError=\(store.syncError ?? "nil"), byteRequests=\(byteRequests), publications=\(publications - baseline)"
        )
        XCTAssertTrue(store.isReachable)
        // One publication for the snapshot, one for the whole batched burst.
        XCTAssertEqual(publications - baseline, 2)
    }
}
