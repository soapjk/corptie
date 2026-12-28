import AppKit
import CorptieClientCore
import CorptieConversation
import Foundation
import SwiftUI
import Testing
@testable import CorptieMac

@MainActor @Suite(.serialized)
struct OperationNotificationNavigationTests {
    @Test(arguments: [ColorScheme.light, .dark])
    func clearAllFromTheBellUpdatesTheOpenCardAndPreservesDecisions(scheme: ColorScheme) async throws {
        _ = NSApplication.shared
        let suite = UUID().uuidString
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let url = URL(fileURLWithPath: "/notification-clear-test")
        let manager = OperationNotificationManager(defaults: defaults, baseURL: url)
        let directory = DesktopProjectDirectory()
        let decision = try JSONDecoder().decode(ClientUserDecisionNotice.self, from: Data("""
            {"id":"conflict-decision:1","sessionId":"chat","title":"Resolve","body":"Conflict",
             "occurredAt":"2026-12-26T03:00:00Z"}
            """.utf8))
        manager.receive(decision)
        for index in 1...63 {
            manager.complete(.init(id: "job-\(index)", category: .worktree,
                                   outcome: index == 1 ? .failed : .succeeded, name: "Task cleanup"))
        }
        #expect(manager.inbox.history.count == 64 && manager.inbox.hasUnread)

        let host = NSHostingView(rootView: DesktopNotificationButton(directory: directory, manager: manager)
            .environment(\.colorScheme, scheme)
            .environment(\.accessibilityEnabled, true))
        let owner = NSWindow(contentRect: .init(x: 100, y: 500, width: 44, height: 44),
                             styleMask: .borderless, backing: .buffered, defer: false)
        owner.isReleasedWhenClosed = false
        owner.contentView = host
        owner.orderBack(nil)
        defer { owner.contentView = nil; owner.close() }
        func button(_ id: String, in node: NSObject) -> NSObject? {
            if node.responds(to: #selector(NSAccessibilityProtocol.accessibilityIdentifier)),
               node.value(forKey: "accessibilityIdentifier") as? String == id { return node }
            guard node.responds(to: #selector(NSAccessibilityProtocol.accessibilityChildren)) else { return nil }
            for child in node.value(forKey: "accessibilityChildren") as? [NSObject] ?? [] {
                if let match = button(id, in: child) { return match }
            }
            return nil
        }
        func press(_ id: String, in view: NSView) async throws {
            view.layoutSubtreeIfNeeded()
            for _ in 0..<50 where button(id, in: view) == nil { try await Task.sleep(for: .milliseconds(10)) }
            let target = try #require(button(id, in: view))
            let pressed = (target as AnyObject).accessibilityPerformPress?()
            try #require(pressed == true)
        }
        try await press("outline-notifications", in: host)
        for _ in 0..<50 where owner.childWindows?.first == nil { try await Task.sleep(for: .milliseconds(10)) }
        let panel = try #require(owner.childWindows?.first as? ConversationCardPanel)
        defer { panel.close() }
        let content = try #require(panel.contentView)
        let card = try #require(content.subviews.first)
        #expect(card.frame.size == CGSize(width: 340, height: 370))
        let clear = "outline-notifications-clear-all"
        let start = ContinuousClock.now
        try await press(clear, in: content)
        for _ in 0..<50 where card.frame.height != 188 { try await Task.sleep(for: .milliseconds(10)) }
        print("Clear 64 notifications to empty card (\(scheme)): \(start.duration(to: .now))")
        #expect(panel.isVisible && card.frame.size == CGSize(width: 340, height: 188))
        #expect(content.subviews.first === card)
        #expect(button(clear, in: content) == nil)
        #expect(manager.inbox.history.isEmpty && !manager.inbox.hasUnread)
        #expect(manager.conflictDecisions.pending == [decision])
        #expect(manager.noticesBySession["chat"]?.first?.id == decision.id)
        #expect(OperationNotificationManager(defaults: defaults, baseURL: url).inbox.history.isEmpty)
        manager.complete(.init(category: .worktree, outcome: .succeeded, name: "Sync"))
        try await press(clear, in: content)
        for _ in 0..<50 where !manager.inbox.history.isEmpty { try await Task.sleep(for: .milliseconds(10)) }
        #expect(manager.inbox.history.isEmpty)
    }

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
