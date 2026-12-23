import Foundation
import Testing
@testable import CorptieClientCore

struct BotChatGroupTests {
    @Test func deviceAndGrantArePartOfGroupIdentityEvenWhenRoleIDsMatch() throws {
        let host = UUID()
        let first = try #require(ClientWorkspaceScope.parse("workspace:\(host):\(UUID()):s")?.scope)
        let second = try #require(ClientWorkspaceScope.parse("workspace:\(host):\(UUID()):s")?.scope)
        let keys = [BotChatKey(roleID: "a"), BotChatKey(roleID: "a", workspace: first),
                    BotChatKey(roleID: "a", workspace: second), BotChatKey(roleID: nil),
                    BotChatKey(roleID: "unbound"), BotChatKey(roleID: "")]
        let groups = BotChatGroup<Int>.ordered(Array(keys.indices), key: { keys[$0] }, row: { $0 })
        #expect(groups.map(\.rows) == [[0], [1], [2], [3, 5], [4]])
        #expect(Set(groups.map(\.id.outlineID)).count == 5)
    }

    @Test func groupingKeepsFirstAppearanceAndOrderAcrossLongHistories() {
        let rows = Array(0..<10_000)
        let groups = BotChatGroup<Int>.ordered(rows, availableRoleIDs: ["new", "0", "new"],
            key: { BotChatKey(roleID: String($0 % 10)) }, row: { $0 })
        #expect(groups.count == 11)
        #expect(groups.first?.rows == Array(stride(from: 0, to: rows.count, by: 10)))
        #expect(groups.last?.rows.isEmpty == true)
        #expect(groups.reduce(0) { $0 + $1.rows.count } == rows.count)
    }
}
