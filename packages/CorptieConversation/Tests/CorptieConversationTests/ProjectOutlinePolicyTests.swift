import Foundation
import Testing
@testable import CorptieConversation

struct ProjectOutlinePolicyTests {
    @Test func expansionDefaultsAndMigrationAreShared() throws {
        let suite = "ProjectOutlinePolicyTests.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let store = ProjectOutlineExpansionStore(defaults: defaults)
        #expect(store.load().isEmpty)
        #expect(!store.loadChat())
        defaults.set(["project:old"], forKey: "corptie.mobile.expandedWorkIDs.v1")
        #expect(store.load() == ["project:old"])
        store.save(["project:b", "project:a"])
        store.saveChat(true)
        let recreated = ProjectOutlineExpansionStore(defaults: defaults)
        #expect(recreated.load() == ["project:a", "project:b"])
        #expect(!recreated.load().contains("project:new"))
        #expect(recreated.loadChat())
        recreated.save([])
        recreated.saveChat(false)
        #expect(store.load().isEmpty) // Never resurrect migrated entries.
        #expect(!store.loadChat())
    }

    @Test func sortAppliesToProjectsTasksAndChatsWithStableTies() {
        struct Item { let id: String; let name: String; let sortAt: String }
        let items = [Item(id: "b", name: "B", sortAt: "2026-10-02"),
                     Item(id: "a", name: "A", sortAt: "2026-10-02"),
                     Item(id: "c", name: "C", sortAt: "2026-10-03")]
        var reads = 0
        func ordered(_ mode: ProjectOutlineSort, pin: String? = nil) -> [String] {
            mode.ordered(items, id: { $0.id }, title: { $0.name },
                         sortAt: { reads += 1; return $0.sortAt }, pinned: { $0.id == pin }).map(\.id)
        }
        #expect(ordered(.standard) == ["b", "a", "c"])
        #expect(ordered(.name) == ["a", "b", "c"])
        #expect(reads == 0)
        #expect(ordered(.initial) == ["c", "a", "b"])
        #expect(reads == items.count)
        #expect(ordered(.updated, pin: "b") == ["b", "c", "a"])
    }

    @Test func activeProjectGroupsRevealFiveTasksBeforeShowingAll() {
        #expect(ProjectOutlineTaskDisclosurePolicy.defaultVisibleCount == 5)
        #expect(ProjectOutlineTaskDisclosurePolicy.visibleCount(
            totalCount: 12, showsAll: false, isSearching: false, isShowingArchive: false
        ) == 5)
        #expect(ProjectOutlineTaskDisclosurePolicy.hiddenCount(
            totalCount: 12, showsAll: false, isSearching: false, isShowingArchive: false
        ) == 7)
        #expect(ProjectOutlineTaskDisclosurePolicy.visibleCount(
            totalCount: 12, showsAll: true, isSearching: false, isShowingArchive: false
        ) == 12)
        #expect(ProjectOutlineTaskDisclosurePolicy.visibleCount(
            totalCount: 12, showsAll: false, isSearching: true, isShowingArchive: false
        ) == 12)
        #expect(ProjectOutlineTaskDisclosurePolicy.visibleCount(
            totalCount: 12, showsAll: false, isSearching: false, isShowingArchive: true
        ) == 12)
        #expect(ProjectOutlineTaskDisclosurePolicy.hiddenCount(
            totalCount: 3, showsAll: false, isSearching: false, isShowingArchive: false
        ) == 0)
    }
}
