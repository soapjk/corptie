import AppKit
import CorptieClientCore
import Foundation
import Testing
@testable import CorptieMac

@MainActor
struct OperationNotificationNavigationTests {
    @Test func workbenchAndSystemNotificationsShareOneReadReceipt() throws {
        let suite = UUID().uuidString
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let url = URL(fileURLWithPath: "/workbench-inbox")
        let manager = OperationNotificationManager(defaults: defaults, baseURL: url)
        let event = OperationNotificationEvent(id: "result", category: .worktree, outcome: .failed,
                                               name: "Sync", sessionID: "chat")
        #expect(manager.inbox.record(event, preferences: manager.preferences) == .included)
        #expect(manager.inbox.hasUnread)
        manager.handleResponse(["operationEventId": event.id])
        #expect(!manager.inbox.hasUnread)
        let restored = OperationNotificationManager(defaults: defaults, baseURL: url)
        #expect(restored.inbox.history.map(\.id) == ["result"])
        #expect(!restored.inbox.hasUnread)
    }

    @Test func openingAnOperationNotificationNeverCreatesAResultWindow() throws {
        let suite = UUID().uuidString
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let url = URL(fileURLWithPath: "/operation-notification-test")
        let ledger = OperationNotificationLedger(defaults: defaults, scope: url.absoluteString)
        let outcomes: [OperationNotificationOutcome] = [.succeeded, .partial, .failed, .attention, .cancelled, .unconfirmed]
        for category in OperationNotificationCategory.allCases {
            for outcome in outcomes {
                let event = OperationNotificationEvent(category: category, outcome: outcome, name: "Operation", repositoryID: "repo")
                #expect(ledger.consume(event))
            }
        }
        let manager = OperationNotificationManager(defaults: defaults, baseURL: url)
        let app = NSApplication.shared
        let originalWindows = Set(app.windows.map(ObjectIdentifier.init))
        for event in ledger.results {
            manager.handleResponse(["operationEventId": event.id])
        }
        #expect(Set(app.windows.map(ObjectIdentifier.init)) == originalWindows)
    }
}
