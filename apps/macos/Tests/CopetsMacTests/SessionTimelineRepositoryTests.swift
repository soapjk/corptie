import XCTest
import Combine
@testable import CorptieMac

@MainActor
final class SessionTimelineRepositoryTests: XCTestCase {
    func testStreamingDetailsPublishLoadingCompletionOnlyForARealTransition() {
        let store = AppStateStore()
        let client = BackendClient(appState: store)
        let firstID = UUID().uuidString
        let secondID = UUID().uuidString
        let repository = SessionTimelineRepository.shared
        for id in [firstID, secondID] {
            store.acceptCreatedSession(TaskSession(
                id: id, title: id, agent: "Fixture", roleId: nil, status: .running,
                progress: 0, summary: "", suggestedOptions: nil, suggestedPrompt: nil,
                activityStatus: nil, updatedAt: "2026-08-19T00:00:00Z", accent: .cyan,
                archived: false, pinned: false, sortOrder: nil, capabilities: nil, external: nil))
        }
        defer {
            repository.remove(firstID)
            repository.remove(secondID)
        }
        var transitions: [Bool] = []
        let observer = client.$isLoadingDetail.dropFirst().sink { transitions.append($0) }
        defer { observer.cancel() }

        let fixture = ChatPerformanceFixture.make(configuration: .init(
            turnCount: 1, rawItemCount: 3, longMessageCharacters: 8))
        client.sessionSelectionController.select(firstID)
        client.isLoadingDetail = true
        client.storeCachedDetail(fixture.detail, for: firstID, timelineRevision: 1)
        XCTAssertEqual(transitions, [true, false])

        var streaming = fixture.detail
        for step in 1...20 {
            streaming = ChatPerformanceFixture.appendingStreamStep(step, to: streaming, finalStep: 20)
            client.storeCachedDetail(streaming, for: firstID, timelineRevision: step + 1)
        }
        XCTAssertEqual(repository.detail(for: firstID)?.items.last?.text, streaming.items.last?.text)
        XCTAssertEqual(repository.timelineRevision(for: firstID), 21)
        XCTAssertEqual(transitions, [true, false])

        client.sessionSelectionController.select(secondID)
        client.isLoadingDetail = true
        client.storeCachedDetail(streaming, for: firstID, timelineRevision: 22)
        client.viewingHistoricalThreadId = "history"
        client.storeCachedDetail(fixture.detail, for: secondID, timelineRevision: 1)
        XCTAssertEqual(transitions, [true, false, true])

        client.viewingHistoricalThreadId = nil
        client.storeCachedDetail(fixture.detail, for: secondID, timelineRevision: 2)
        XCTAssertEqual(transitions, [true, false, true, false])
    }

    func testAuthoritativeCursorAdvancesWithoutRebuildingUnchangedRows() {
        let state = SessionTimelineState(sessionID: "session")
        var snapshot = detail(id: "provider")
        snapshot.lastAgentMessageSequence = 119
        state.apply(snapshot, timelineRevision: 45548)
        let presentationRevision = state.presentationRevision
        snapshot.lastAgentMessageSequence = 120
        state.apply(snapshot, timelineRevision: 45548)
        XCTAssertEqual(state.detail?.lastAgentMessageSequence, 120)
        XCTAssertEqual(state.presentationRevision, presentationRevision)
    }

    func testProviderRebindCannotClaimUnloadedRepliesAreCached() throws {
        let session = try JSONDecoder().decode(TaskSession.self, from: Data("""
        {"id":"session", "title":"Session", "agent":"Agent", "status":"complete",
         "progress":1, "summary":"", "updatedAt":"2026-11-12T11:27:40Z",
         "accent":"cyan", "lastAgentMessageSequence":120}
        """.utf8))
        var snapshot = detail(id: "old-provider")
        snapshot.lastAgentMessageSequence = 119
        let repository = SessionTimelineRepository()
        repository.publish(snapshot, for: session.id, timelineRevision: 45548)
        let rebound = try XCTUnwrap(repository.rebindProviderIdentity(for: session))
        XCTAssertEqual(rebound.id, session.id)
        XCTAssertEqual(rebound.lastAgentMessageSequence, 119)
        XCTAssertEqual(repository.detail(for: session.id)?.id, session.id)
        XCTAssertEqual(repository.detail(for: session.id)?.lastAgentMessageSequence, 119)
        XCTAssertEqual(repository.timelineRevision(for: session.id), 45548)
        XCTAssertTrue(SessionMessageCursorReconciliation.requiresSnapshot(
            serverSequence: session.lastAgentMessageSequence,
            cachedSequence: rebound.lastAgentMessageSequence))
    }

    func testDefaultTimelineCacheRetainsNormalSessionBrowsingSet() {
        let repository = SessionTimelineRepository()
        for index in 0..<32 {
            repository.publish(detail(id: "provider-\(index)"), for: "session-\(index)")
        }

        XCTAssertEqual(repository.detail(for: "session-0")?.id, "provider-0")
        XCTAssertEqual(repository.detail(for: "session-31")?.id, "provider-31")
    }

    func testSessionStatesAreStableAndReceiveOnlyTheirOwnTimeline() {
        let repository = SessionTimelineRepository()
        let stateA = repository.state(for: "a")
        let stateB = repository.state(for: "b")
        XCTAssertTrue(stateA === repository.state(for: "a"))

        repository.publish(detail(id: "a"), for: "a")

        XCTAssertEqual(stateA.detail?.id, "a")
        XCTAssertNil(stateB.detail)
    }

    func testPruneDropsRepositoryOwnershipOfClosedSessions() {
        let repository = SessionTimelineRepository()
        let oldState = repository.state(for: "old")
        repository.publish(detail(id: "old"), for: "old")
        repository.prune(to: ["current"])

        XCTAssertFalse(oldState === repository.state(for: "old"))
    }

    func testLRUEvictionNeverDropsPinnedWarmHosts() {
        let repository = SessionTimelineRepository(capacity: 2)
        let pinned = repository.state(for: "pinned")
        repository.pin(["pinned"])
        repository.publish(detail(id: "pinned"), for: "pinned")
        repository.publish(detail(id: "old"), for: "old")
        repository.publish(detail(id: "new"), for: "new")

        XCTAssertTrue(pinned === repository.state(for: "pinned"))
        XCTAssertNil(repository.detail(for: "old"))
        XCTAssertEqual(repository.detail(for: "new")?.id, "new")
    }

    func testSessionKeyDoesNotHaveToMatchProviderThreadID() {
        let repository = SessionTimelineRepository()
        let state = repository.state(for: "product-session")

        repository.publish(detail(id: "provider-thread"), for: "product-session")

        XCTAssertEqual(state.detail?.id, "provider-thread")
        XCTAssertEqual(repository.detail(for: "product-session")?.id, "provider-thread")
        XCTAssertNil(repository.detail(for: "provider-thread"))
    }

    func testTimelineRevisionAdvancesWithPublishedDetail() {
        let repository = SessionTimelineRepository()
        repository.publish(detail(id: "provider"), for: "session", timelineRevision: 12)

        XCTAssertEqual(repository.timelineRevision(for: "session"), 12)
        XCTAssertEqual(repository.state(for: "session").timelineRevision, 12)
    }

    func testSnapshotPublicationCarriesCurrentPresentationVersion() {
        let state = SessionTimelineState(sessionID: "session")
        var versions: [UInt64] = []
        var itemCounts: [Int] = []
        let observation = state.$detail.dropFirst().sink { value in
            versions.append(state.presentationRevision)
            itemCounts.append(state.presentationDetail?.items.count ?? -1)
            XCTAssertEqual(state.presentationDetail?.items, value?.items)
        }
        state.apply(detail(id: "empty"), timelineRevision: 1)
        let fixture = ChatPerformanceFixture.make(configuration: .init(
            turnCount: 1, rawItemCount: 3, longMessageCharacters: 8))
        state.apply(fixture.detail, timelineRevision: 2)
        XCTAssertEqual(versions, [1, 2], "New contents must not be published under the old display version")
        XCTAssertEqual(itemCounts, [0, fixture.detail.items.count])
        withExtendedLifetime(observation) {}
    }

    private func detail(id: String) -> CodexThreadDetail {
        CodexThreadDetail(
            id: id,
            title: "Session \(id)",
            status: .complete,
            source: nil,
            connectionStatus: nil,
            currentModel: nil,
            currentReasoningLevel: nil,
            activityStatus: nil,
            cwd: "/tmp",
            createdAt: "2026-08-19T00:00:00Z",
            updatedAt: "2026-08-19T00:00:00Z",
            canSend: true,
            sendUnavailableReason: nil,
            capabilities: nil,
            turnCount: 0,
            items: []
        )
    }
}
