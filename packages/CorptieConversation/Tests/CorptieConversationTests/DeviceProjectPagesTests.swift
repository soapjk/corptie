import XCTest
import CorptieClientCore
@testable import CorptieConversation

@MainActor
final class DeviceProjectPagesTests: XCTestCase {
    private func page(_ ids: [String], next: String? = nil) throws -> ClientInventoryPage<ClientProject> {
        let items = ids.map { ["id": $0, "name": String(repeating: "同名", count: 120),
                               "status": "active", "updatedAt": "now"] }
        var json: [String: Any] = ["schemaVersion": 1, "items": items, "hasMore": next != nil]
        json["nextCursor"] = next
        return try JSONDecoder().decode(ClientInventoryPage<ClientProject>.self,
                                       from: JSONSerialization.data(withJSONObject: json))
    }

    func testSwitchUpdatesOnlyTheOwningHostAndKeepsPaging() throws {
        let records = try page(["same", "other"], next: "next")
        let local = DeviceProjectPages(route: "local", items: records.items)
        let remote = DeviceProjectPages(route: "remote", items: records.items, cursor: records.nextCursor)
        remote.updateBranch(projectID: "same", branch: "release/2")
        XCTAssertEqual(remote.cursor, "next")
        XCTAssertEqual(remote.items.first?.maintenanceBranch, "release/2")
        XCTAssertNil(remote.items.last?.maintenanceBranch)
        XCTAssertNil(local.items.first?.maintenanceBranch)
    }

    func testOnlyRequestedPagesAndDistinctDeviceRoutes() async throws {
        let local = DeviceProjectPages(route: "local", items: try page(["p"]).items)
        let remote = DeviceProjectPages<String>()
        var calls: [String?] = []
        XCTAssertNil(remote.route)
        await remote.load { _, cursor in
            calls.append(cursor)
            return ("brotao", try page(["p"], next: "more"))
        }
        XCTAssertEqual(calls, [nil])
        XCTAssertEqual(local.items, remote.items)
        XCTAssertNotEqual(local.route, remote.route)
        await remote.load { route, cursor in
            XCTAssertEqual(route, "brotao")
            calls.append(cursor)
            throw ClientConnectionError.invalidResponse
        }
        XCTAssertNotNil(remote.failure)
        XCTAssertEqual(remote.items.count, 1)
        await remote.load { _, cursor in
            calls.append(cursor)
            return ("brotao", try page(["p", "second"]))
        }
        await remote.load { _, _ in XCTFail("End of inventory"); return ("", try page([])) }
        XCTAssertNil(remote.failure)
        XCTAssertEqual(calls, [nil, "more", "more"])
        XCTAssertEqual(remote.items.map(\.id), ["p", "second"])
        XCTAssertEqual(remote.items.first?.name.count, 240)
    }

    func testCancellationIgnoresLateResultAndConcurrentRequests() async {
        let group = DeviceProjectPages<String>()
        await group.load { _, _ in
            await group.load { _, _ in XCTFail("Concurrent load"); return ("", try page([])) }
            group.cancel()
            await group.load { _, _ in ("current", try page([])) }
            return ("stale", try page(["p"]))
        }
        XCTAssertEqual(group.route, "current")
        XCTAssertTrue(group.items.isEmpty)
        XCTAssertFalse(group.loading)
    }

    func testCachedPageRejectsCursorLoop() async throws {
        let group = DeviceProjectPages(route: "primary", items: try page(["p"]).items, cursor: "next")
        await group.load { _, cursor in ("primary", try page(["q"], next: cursor)) }
        XCTAssertNotNil(group.failure)
        XCTAssertEqual(group.items.map(\.id), ["p"])
    }
}
