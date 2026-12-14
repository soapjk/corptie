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

    func testPickerUsesDeviceAndProjectIdentityAndOmitsUnmatchedGroups() throws {
        var selected: [String] = []
        let local = DeviceProjectGroup<String>(id: "local", name: "本机",
            local: [.init(id: "p", name: "同名"), .init(id: "a", name: "Café")]) { selected.append("local/\($0)") }
        let remote = DeviceProjectGroup(id: "mac", name: "Mac mini", route: "paired", items: try page(["p"]).items) {
            _, _ in XCTFail("Filtering must not request inventory"); throw ClientConnectionError.invalidResponse
        } choose: { route, item in selected.append("\(route)/\(item.id)") }
        let picker = ConversationProjectPicker(devices: [local, remote], selectedDevice: "mac",
            selectedProject: "p", create: {}, chat: {})
        let both = picker.rows(matching: "同名", in: .init())
        XCTAssertEqual(both.map(\.id), [.heading("local"), .action(.project("local", "p")),
                                        .heading("mac"), .action(.project("mac", "p"))])
        XCTAssertEqual(both.filter(\.selected).map(\.action), [.project("mac", "p")])
        XCTAssertFalse(picker.chatRow.selected)
        both.forEach { $0.perform?() }
        XCTAssertEqual(selected, ["local/p", "paired/p"])
        XCTAssertEqual(picker.rows(matching: "CAFE", in: .init()).map(\.id), [.heading("local"), .action(.project("local", "a"))])
        XCTAssertEqual(picker.rows(matching: "absent", in: .init()).map(\.id), [.empty])
    }

    func testLocalSearchIncludesLaterPagesAndChatIsIndependent() {
        var events: [String] = []
        let local = DeviceProjectGroup<String>(id: "local", name: "本机", local: (0..<2500).map {
            ProjectPickerItem(id: "\($0)", name: $0 == 2499 ? "investrace" : "Project \($0)")
        }) { events.append($0) }
        let picker = ConversationProjectPicker(devices: [local], selectedDevice: "local",
            selectedProject: nil, create: {}, chat: { events.append("chat") })
        let inventory = ProjectPickerInventory<String>()
        let initial = picker.rows(matching: "", in: inventory)
        XCTAssertEqual(initial.count, 51)
        XCTAssertEqual(initial.first?.action, .project("local", "0"))
        XCTAssertEqual(initial.last?.action, .more("local"))
        initial.last?.perform?()
        XCTAssertEqual(picker.rows(matching: "", in: inventory).count, 101)
        XCTAssertTrue(picker.chatRow.selected)
        let results = picker.rows(matching: "INVEST", in: inventory)
        XCTAssertEqual(results.map(\.action), [.project("local", "2499")])
        results.first?.perform?()
        picker.chatRow.perform?()
        XCTAssertEqual(events, ["2499", "chat"])
    }

    func testUnopenedDeviceDoesNotConnectAndEmptyOrFailedLocalCanRecover() {
        var retries = 0
        let empty = DeviceProjectGroup<String>(id: "local", name: "本机", local: []) { _ in XCTFail() }
        let other = DeviceProjectGroup<String>(id: "mac", name: "Mac mini") { _, _ in
            XCTFail("Browsing must not connect automatically")
            throw ClientConnectionError.invalidResponse
        } choose: { _, _ in XCTFail() }
        let picker = ConversationProjectPicker(devices: [empty, other], selectedDevice: "mac",
            selectedProject: "p", create: {}, chat: {})
        let initial = picker.rows(matching: "", in: .init())
        XCTAssertEqual(initial.map(\.id), [.heading("local"), .notice("local"), .action(.device("mac"))])
        XCTAssertEqual(initial.last?.selected, true)
        XCTAssertEqual(picker.rows(matching: "nothing", in: .init()).map(\.id), [.empty])
        let failed = ConversationProjectPicker(devices: [empty], selectedDevice: "local", selectedProject: nil,
            localFailure: "Offline", retryLocal: { retries += 1 }, discoveryFailure: "Unavailable",
            retryDiscovery: { retries += 1 }, create: {}, chat: {})
        let rows = failed.rows(matching: "", in: .init())
        XCTAssertEqual(rows.compactMap(\.action), [.retry("local"), .retryDevices])
        rows.forEach { $0.perform?() }
        XCTAssertEqual(retries, 2)
    }

    func testSearchReusesCachedRemoteRowsUntilTheDeviceIsRemoved() async throws {
        var calls = 0
        let remote = DeviceProjectGroup<String>(id: "remote", name: "Mac mini") { _, _ in
            calls += 1
            return ("paired", try self.page(["p"]))
        } choose: { _, _ in }
        let picker = ConversationProjectPicker(devices: [remote], selectedDevice: remote.id,
            selectedProject: "p", create: {}, chat: {})
        let inventory = ProjectPickerInventory<String>()
        inventory.toggle(remote)
        await inventory.load(remote)
        inventory.toggle(remote)
        let matches = picker.rows(matching: "同名", in: inventory)
        XCTAssertEqual(matches.first?.action, .project(remote.id, "p"))
        XCTAssertEqual(matches.first?.selected, true)
        inventory.retainDevices([])
        XCTAssertNil(inventory.pages[remote.id])
        XCTAssertEqual(picker.rows(matching: "同名", in: inventory).first?.id, .empty)
        XCTAssertEqual(calls, 1)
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
