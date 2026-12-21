import Foundation
import Testing
@testable import CorptieClientCore

private actor CleanupHost {
    var submits: [String] = []
    var reads: [String] = []
    var previews = 0
    let loseReply: Bool

    init(loseReply: Bool = false) { self.loseReply = loseReply }

    nonisolated var client: TaskSessionCleanupClient {
        TaskSessionCleanupClient { body, id in try await self.handle(body, id) }
    }

    func handle(_ body: CleanupRequest?, _ requestID: String?) async throws -> CleanupResponse {
        if let body, body.requestId == nil {
            previews += 1
            let items = try (body.targets ?? []).map { target in
                try JSONDecoder().decode(TaskSessionCleanupItem.self, from: Data("""
                    {"taskId":"\(target.taskId)","logicalSessionId":"\(target.logicalSessionId)",
                     "sessionId":"session:\(target.taskId)","stamp":"preview","state":"eligible"}
                    """.utf8))
            }
            return .init(requestId: nil, items: items, next: nil, finished: nil)
        }
        if let id = body?.requestId {
            submits.append(id)
            #expect(body?.targets?.map(\.stamp) == ["preview"])
            if loseReply { throw URLError(.networkConnectionLost) }
        } else if let requestID {
            reads.append(requestID)
        }
        let deleted = try JSONDecoder().decode(TaskSessionCleanupItem.self,
            from: Data(#"{"taskId":"one","logicalSessionId":"logical:one","state":"deleted"}"#.utf8))
        return .init(requestId: body?.requestId ?? requestID, items: [deleted], next: nil, finished: true)
    }
}

@MainActor
struct TaskSessionCleanupTests {
    private func item(_ id: String) -> TaskSessionCleanupItem {
        .init(taskId: id, logicalSessionId: "logical:" + id, sessionId: "session:" + id, title: id)
    }

    @Test func independentUndoAndBackgroundCancellationNeverSubmit() async throws {
        let cleanup = TaskSessionCleanup()
        let host = CleanupHost()
        for id in ["one", "two"] {
            let began = cleanup.begin(projectId: "p", selected: [item(id), item(id)],
                open: { host.client }, protected: { _ in [] }, completed: { _ in Issue.record("cancelled") })
            #expect(began)
        }
        #expect(cleanup.hiddenTaskIDs == ["one", "two"])
        #expect(cleanup.notices.count == 2)
        let first = try #require(cleanup.notices.last)
        #expect(first.items.count == 1)
        cleanup.undo(first.id)
        #expect(cleanup.hiddenTaskIDs == ["two"])
        cleanup.cancelUnsent()
        await Task.yield()
        #expect(cleanup.notices.isEmpty)
        #expect(cleanup.hiddenTaskIDs.isEmpty)
        #expect(await host.submits.isEmpty)
    }

    @Test func draftCreatedBeforeExpiryIsPreserved() async throws {
        let cleanup = TaskSessionCleanup(grace: .milliseconds(5))
        let host = CleanupHost()
        cleanup.begin(projectId: "p", selected: [item("one")], open: { host.client }, protected: { _ in ["one"] },
                      completed: { _ in })
        for _ in 0..<100 where !cleanup.hiddenTaskIDs.isEmpty { try await Task.sleep(for: .milliseconds(10)) }
        #expect(cleanup.hiddenTaskIDs.isEmpty)
        #expect(cleanup.notices.first?.items.first?.reason == "LOCAL_DRAFT")
        #expect(await host.submits.isEmpty)
    }

    @Test func expirationClosesUndoAndLostReplyReadsOnlyTheOriginalReceipt() async throws {
        let cleanup = TaskSessionCleanup(grace: .milliseconds(5))
        let host = CleanupHost(loseReply: true)
        cleanup.begin(projectId: "p", selected: [item("one"), item("two")], open: { host.client },
                      protected: { _ in ["two"] }, completed: { _ in })
        let id = try #require(cleanup.notices.first?.id)
        for _ in 0..<100 where cleanup.notices.first?.phase == .reversible { try await Task.sleep(for: .milliseconds(10)) }
        cleanup.undo(id)
        #expect(cleanup.notices.first?.id == id)
        for _ in 0..<300 where cleanup.notices.first?.phase != .finished { try await Task.sleep(for: .milliseconds(10)) }
        #expect(await host.submits == [id])
        #expect(await host.reads == [id])
        #expect(cleanup.notices.first?.deleted == 1)
        #expect(cleanup.notices.first?.retained == 1)
        #expect(cleanup.hiddenTaskIDs.isEmpty)
    }

    @Test func cancelledPreviewReturningLateCannotSubmit() async throws {
        let cleanup = TaskSessionCleanup(grace: .milliseconds(10))
        let host = CleanupHost()
        cleanup.begin(projectId: "p", selected: [item("one")], open: {
            try? await Task.sleep(for: .milliseconds(50))
            return host.client
        }, protected: { _ in [] }, completed: { _ in Issue.record("late result") })
        await Task.yield()
        cleanup.undo(try #require(cleanup.notices.first?.id))
        try await Task.sleep(for: .milliseconds(60))
        #expect(cleanup.hiddenTaskIDs.isEmpty)
        #expect(await host.submits.isEmpty)
    }

    @Test func forkDependencyKeepsTheExactReasonAndIsNotCountedAsDeleted() async throws {
        let cleanup = TaskSessionCleanup(grace: .milliseconds(5))
        let host = CleanupHost()
        let client = TaskSessionCleanupClient { body, id in
            guard let requestID = body?.requestId else { return try await host.handle(body, id) }
            let item = try JSONDecoder().decode(TaskSessionCleanupItem.self, from: Data("""
                {"taskId":"one","logicalSessionId":"logical:one","state":"attention","reason":"SESSION_FORK_DEPENDENCY"}
                """.utf8))
            return .init(requestId: requestID, items: [item], next: nil, finished: true)
        }
        cleanup.begin(projectId: "p", selected: [item("one")], open: { client },
                      protected: { _ in [] }, completed: { _ in })
        for _ in 0..<100 where !cleanup.hiddenTaskIDs.isEmpty { try await Task.sleep(for: .milliseconds(10)) }
        let notice = try #require(cleanup.notices.first)
        #expect(notice.deleted == 0)
        #expect(notice.attention == 1)
        #expect(notice.items.first?.reason == "SESSION_FORK_DEPENDENCY")
        #expect(notice.items.first?.title == "one")
        #expect(cleanup.hiddenTaskIDs.isEmpty)
    }
}
