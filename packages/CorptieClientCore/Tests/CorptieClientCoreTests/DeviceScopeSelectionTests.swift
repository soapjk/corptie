import Foundation
import Testing
import CorptieClientCore

struct DeviceScopeSelectionTests {
    private let all: Set<String> = ["local", "ssh:one", "ssh:two"]

    @Test func selectionIsByStableIDAndNeverBecomesAnEmptyFilter() {
        var scope = DeviceScopeSelection()
        #expect(scope.ids == nil)
        #expect(scope.includes("new-device"))
        scope.select(["ssh:one", "ssh:two"], available: all)
        #expect(!scope.includes("local"))
        #expect(scope.includes("ssh:two"))
        scope.select([], available: all)
        #expect(scope.ids == nil)
        scope.select(["local"], available: all)
        scope.select(nil, available: all)
        #expect(scope.ids == nil)
        scope.select(all, available: all)
        #expect(scope.ids == nil)
        #expect(DeviceScopeSelection(ids: [""]).ids == nil)
    }

    @Test func pendingDiscoveryDoesNotPruneRestoredChoices() {
        var scope = DeviceScopeSelection(ids: ["ssh:one", "ssh:two"])
        scope.select(scope.ids, available: [])
        #expect(scope.ids == ["ssh:one", "ssh:two"])
        scope.select(scope.ids, available: ["local", "ssh:one"])
        #expect(scope.ids == ["ssh:one"])
        scope.select(scope.ids, available: ["local"])
        #expect(scope.ids == nil)
        scope.select(["ssh:two"], available: all)
        scope.select([], available: [])
        #expect(scope.ids == nil)
    }

    @Test func preferencesAreScopedToTheSuppliedSuiteAndKey() throws {
        let firstName = "scope.first.\(UUID().uuidString)"
        let secondName = "scope.second.\(UUID().uuidString)"
        let first = try #require(UserDefaults(suiteName: firstName))
        let second = try #require(UserDefaults(suiteName: secondName))
        defer {
            first.removePersistentDomain(forName: firstName)
            second.removePersistentDomain(forName: secondName)
        }
        let key = "selection"
        let scope = DeviceScopeSelection(ids: ["ssh:two", "local"])
        scope.save(to: first, key: key)
        #expect(first.stringArray(forKey: key) == ["local", "ssh:two"])
        let restored = DeviceScopeSelection.load(from: first, key: key)
        #expect(restored == scope)
        #expect(DeviceScopeSelection.load(from: first, key: "different").ids == nil)
        #expect(DeviceScopeSelection.load(from: second, key: key).ids == nil)
        DeviceScopeSelection().save(to: first, key: key)
        #expect(first.object(forKey: key) == nil)
        first.set([Int(12)], forKey: key)
        #expect(DeviceScopeSelection.load(from: first, key: key).ids == nil)
    }
}
