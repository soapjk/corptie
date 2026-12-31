import Foundation
import Testing
@testable import CorptieMobileState
import CorptieClientCore

@Suite("iPad notification parity")
struct PadNotificationTests {
    @Test @MainActor func workbenchReadReceiptsStayWithTheirDeviceAndPrincipal() throws {
        let name = "workbench.inbox.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: name))
        defer { defaults.removePersistentDomain(forName: name) }
        let settings = OperationNotificationPreferences(defaults: defaults)
        let local = OperationNotificationInbox(defaults: defaults, scope: "local")
        let remote = OperationNotificationInbox(defaults: defaults, scope: "remote:grant-a")
        let event = OperationNotificationEvent(id: "same", category: .worktree, outcome: .attention, name: "Resolve")
        #expect(local.record(event, preferences: settings) == .included)
        #expect(remote.record(event, preferences: settings) == .included)
        local.markRead(event.id)
        #expect(remote.hasUnread && !local.hasUnread)
        #expect(local.record(event, preferences: settings) == .duplicate)
        #expect(!local.hasUnread && local.history == [event])
        #expect(OperationNotificationInbox(defaults: defaults, scope: "remote:grant-b").history.isEmpty)
        let restored = OperationNotificationInbox(defaults: defaults, scope: "remote:grant-a")
        #expect(restored.hasUnread)
        restored.resolve(event.id)
        #expect(!restored.hasUnread && restored.history.isEmpty)
        #expect(restored.record(event, preferences: settings) == .duplicate)
        #expect(OperationNotificationInbox(defaults: defaults, scope: "remote:grant-a").history.isEmpty)
    }

    @Test @MainActor func operationInboxRespectsPreferencesScopeAndReceiptIdentity() throws {
        let name = "OperationInbox.\(UUID())"
        let defaults = try #require(UserDefaults(suiteName: name))
        defer { defaults.removePersistentDomain(forName: name) }
        let primary = PadConnection(defaults: defaults)
        primary.serverID = "main"
        primary.connected = true
        let inbox = PadOperationNotifications(defaults: defaults)
        inbox.setScope(primary)
        var delivered = [String]()
        inbox.deliver = { delivered.append($0.id) }
        let success = OperationNotificationEvent(id: "ok", category: .worktree, outcome: .succeeded, name: "Sync")
        let attention = OperationNotificationEvent(id: "attention", category: .worktree,
            outcome: .attention, name: "Resolve", repositoryID: "repo", sessionID: "session", jobID: "job")
        inbox.complete(success)
        #expect(!inbox.hasUnread)
        inbox.complete(attention, expectedScope: "another host")
        #expect(inbox.result(attention.id) == nil)
        inbox.complete(attention, expectedScope: primary.operationScope)
        inbox.complete(attention)
        #expect(inbox.hasUnread)
        #expect(delivered == ["ok", "attention"])
        #expect(inbox.history.map(\.id) == ["attention", "ok"])
        let info = attention.navigationInfo(scope: primary.operationScope)
        #expect(info["sessionId"] == "session" && info["jobId"] == "job" && info["repositoryId"] == "repo")
        #expect(info["operationScope"] == primary.operationScope && info["operationEventId"] == "attention")
        inbox.preferences.enabled = false
        let hidden = OperationNotificationEvent(id: "hidden", category: .worktree, outcome: .failed, name: "Hidden")
        inbox.complete(hidden)
        inbox.preferences.enabled = true
        inbox.complete(hidden)
        #expect(inbox.result("hidden") == nil && delivered.count == 2)
        inbox.banner = attention
        let second = PadConnection(defaults: defaults)
        second.serverID = "second"
        second.connected = true
        inbox.setScope(second)
        #expect(inbox.history.isEmpty && !inbox.hasUnread && inbox.banner == nil)
        #expect(!inbox.matches(primary) && inbox.matches(second))
        inbox.setScope(primary)
        #expect(inbox.hasUnread)
        inbox.markRead()
        let restored = PadOperationNotifications(defaults: defaults)
        restored.setScope(primary)
        #expect(!restored.hasUnread && restored.result("attention") == attention)
        restored.resolve(attention.id)
        restored.complete(attention)
        #expect(restored.history.map(\.id) == ["ok"])
        primary.recoveryBlockedMessage = "expired"
        #expect(!restored.matches(primary))
    }

    @Test @MainActor func inboxIsBoundedAndSeparatesGrantsForOneRemoteHost() throws {
        let name = "RemoteInbox.\(UUID())"
        let defaults = try #require(UserDefaults(suiteName: name))
        defer { defaults.removePersistentDomain(forName: name) }
        let gateway = PadConnection(defaults: defaults)
        let id = UUID()
        func grant() -> PadConnection {
            PadConnection(gateway: gateway, host: .init(hostId: id, name: "Remote", scope: "workspace", principalId: UUID()))
        }
        let first = grant(), next = grant()
        let inbox = PadOperationNotifications(defaults: defaults)
        inbox.setScope(first)
        for index in 0..<65 {
            inbox.complete(.init(id: "result-\(index)", category: .worktree,
                                 outcome: index == 0 ? .failed : .succeeded, name: "Test"))
        }
        #expect(inbox.history.count == 64 && !inbox.hasUnread)
        #expect(inbox.banner?.id == "result-64")
        inbox.setScope(next)
        inbox.complete(.init(category: .environment, outcome: .failed, name: "Stale"), expectedScope: first.operationScope)
        #expect(inbox.history.isEmpty && inbox.banner == nil)
        inbox.setScope(first)
        #expect(inbox.history.count == 64)
        let firstHistory = inbox.history
        inbox.setScope(next)
        let fresh = OperationNotificationEvent(category: .worktree, outcome: .failed, name: "Sync")
        inbox.complete(fresh)
        inbox.clearHistory(inbox.history, expectedScope: first.operationScope)
        #expect(inbox.history == [fresh] && inbox.banner == fresh && inbox.hasUnread)
        inbox.setScope(first)
        inbox.clearHistory(firstHistory, expectedScope: first.operationScope)
        #expect(inbox.history.isEmpty)
        inbox.setScope(next)
        #expect(inbox.history == [fresh])
        inbox.banner = fresh
        inbox.clearHistory(inbox.history, expectedScope: next.operationScope)
        #expect(inbox.history.isEmpty && inbox.banner == nil && !inbox.hasUnread)
        inbox.setScope(first)
        #expect(inbox.history.isEmpty)
    }

    @Test @MainActor func feedbackHonorsPreferencePriorityLifetimeAndReviewOwnership() async throws {
        let suite = "mobile.feedback.\(UUID())"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let host = PadConnection(defaults: defaults)
        host.serverID = "one"
        host.connected = true
        let operations = PadOperationNotifications(defaults: defaults)
        operations.setScope(host)
        operations.deliver = { [weak operations] event in operations?.present(event) }
        let decision = OperationNotificationEvent(category: .worktree, outcome: .attention,
                                                  name: "Private branch", jobID: "merge")
        let success = OperationNotificationEvent(category: .worktree, outcome: .succeeded,
                                                 name: "已清理 3 个任务会话")
        let failed = OperationNotificationEvent(category: .worktree, outcome: .unconfirmed,
                                                name: "Worktree synchronization")
        #expect(decision.displayDuration == .seconds(6) && failed.needsReview)
        #expect(success.displayDuration == .seconds(2) && !success.showsAction)
        #expect(success.feedbackText(hidingDetails: false) == success.name)
        #expect(failed.feedbackText(hidingDetails: false) == PadL10n("同步结果待核对"))
        #expect(!decision.feedbackText(hidingDetails: true).contains(decision.name))
        operations.complete(decision)
        operations.complete(success)
        #expect(operations.banner == decision && operations.history.count == 2)
        operations.clearHistory(operations.history, expectedScope: host.operationScope)
        #expect(operations.history == [decision] && operations.banner == decision)
        operations.resolve(decision.id)
        #expect(operations.banner == nil)
        operations.preferences.success = false
        let disabled = OperationNotificationEvent(category: .worktree, outcome: .succeeded, name: "Disabled")
        operations.complete(disabled)
        operations.preferences.success = true
        operations.complete(disabled)
        #expect(operations.banner == nil && operations.history.isEmpty)
        let transient = OperationNotificationEvent(category: .worktree, outcome: .succeeded, name: "Done")
        operations.complete(transient)
        #expect(operations.banner == transient)
        try await Task.sleep(for: .milliseconds(2250))
        #expect(operations.banner == nil && operations.history == [transient])
    }

    @Test @MainActor func liveProgressUsesTrackedCurrentReceiptsAndStaysOnOneDevice() throws {
        let suite = "mobile.progress.\(UUID())"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let host = PadConnection(defaults: defaults)
        host.serverID = "first"
        let operations = PadOperationNotifications(defaults: defaults)
        operations.setScope(host)
        func snapshot(_ status: String, _ revision: Int) throws -> OperationJobSnapshot {
            try JSONDecoder().decode(OperationJobSnapshot.self, from: Data("""
            {"id":"job","repositoryId":"repo","status":"\(status)","phase":"merge","revision":\(revision),
             "updatedAt":"\(ISO8601DateFormatter().string(from: Date()))","audit":[],"plan":{"operationType":"sync"}}
            """.utf8))
        }
        let early = try snapshot("running", 1)
        operations.observe(early)
        #expect(operations.activities.isEmpty)
        operations.track("job")
        operations.observe(early)
        let first = try #require(operations.visibleActivities.first)
        #expect(first.jobID == "job" && first.repositoryID == "repo")
        #expect(first.text(hidingDetails: true) == PadL10n(first.category.title))
        operations.observe(try snapshot("running", 2))
        #expect(operations.visibleActivities == [first] && operations.history.isEmpty)
        operations.preferences.setCategory(.worktree, enabled: false)
        #expect(operations.visibleActivities.isEmpty)
        operations.preferences.setCategory(.worktree, enabled: true)
        operations.observe(try snapshot("paused", 3))
        let review = try #require(operations.history.first)
        #expect(review.needsReview && operations.activities.isEmpty)
        operations.observe(early)
        #expect(operations.activities.isEmpty && operations.history == [review])
        operations.observe(try snapshot("running", 4))
        #expect(operations.activities.count == 1 && operations.history.isEmpty)
        operations.observe(try snapshot("completed", 5))
        operations.observe(early)
        #expect(operations.visibleActivities.isEmpty && operations.history.map(\.outcome) == [.succeeded])
        let local = operations.beginActivity("Private", category: .developmentService)
        #expect(operations.activities.count == 1)
        host.serverID = "second"
        operations.setScope(host)
        let next = operations.beginActivity("Sync", category: .worktree)
        operations.endActivity(local)
        #expect(operations.history.isEmpty && operations.activities.map(\.id) == [next])
        operations.endActivity(next)
        #expect(operations.activities.isEmpty)
    }

    @Test func startupAndHistoricalPaginationNeverNotify() throws {
        var reducer = PadAutomationNotificationReducer()
        #expect(reducer.events(for: []).isEmpty)
        let items = try (0..<500).map { index in
            try JSONDecoder().decode(ClientControlItem.self, from: Data("""
            {"id":"automation:\(index)","name":"History","lastRunStatus":"completed","updatedAt":"2026-01-01T00:00:00Z"}
            """.utf8))
        }
        #expect(reducer.events(for: Array(items.prefix(50))).isEmpty)
        #expect(reducer.events(for: items).isEmpty)
        #expect(reducer.events(for: []).isEmpty)
        #expect(reducer.events(for: items).isEmpty)
    }

    private let allEnabled = PadSessionNotificationConfiguration(
        notifyOnComplete: true,
        notifyOnBlocked: true,
        notifyOnFailed: true,
        notifyWhenAllSessionsWaiting: false
    )

    @Test func initialSnapshotNeverNotifies() {
        var reducer = PadSessionNotificationReducer()
        let events = reducer.events(
            for: [snapshot("one", status: .complete, agent: 2, read: 1)],
            configuration: allEnabled
        )
        #expect(events.isEmpty)
    }

    @Test func completionWaitsForDurableUnreadAgentReply() {
        var reducer = PadSessionNotificationReducer()
        _ = reducer.events(
            for: [snapshot("one", status: .running, agent: 1, read: 1)],
            configuration: allEnabled
        )
        #expect(reducer.events(
            for: [snapshot("one", status: .complete, agent: 1, read: 1)],
            configuration: allEnabled
        ).isEmpty)

        let events = reducer.events(
            for: [snapshot("one", status: .complete, agent: 2, read: 1)],
            configuration: allEnabled
        )
        #expect(events.map(\.kind) == [.completed])
        #expect(events.first?.id == "session:one:complete:2")
    }

    @Test func finalTransitionUsesOneAggregateNotification() {
        var reducer = PadSessionNotificationReducer()
        let configuration = PadSessionNotificationConfiguration(
            notifyOnComplete: true,
            notifyOnBlocked: true,
            notifyOnFailed: true,
            notifyWhenAllSessionsWaiting: true
        )
        _ = reducer.events(
            for: [
                snapshot("one", status: .running, agent: 1, read: 1),
                snapshot("two", status: .blocked)
            ],
            configuration: configuration
        )

        let events = reducer.events(
            for: [
                snapshot("one", status: .complete, agent: 2, read: 1),
                snapshot("two", status: .blocked)
            ],
            configuration: configuration
        )
        #expect(events.count == 1)
        #expect(events.first?.kind == .allSessionsWaiting)
        #expect(events.first?.counts?.pendingUserAttention == 1)
    }

    @Test func deliveryHistoryPersistsAndBoundsIdentifiers() throws {
        let suite = "PadNotificationTests.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        var history = PadNotificationDeliveryHistory(defaults: defaults, key: "events", limit: 2)
        history.record("one")
        history.record("two")
        history.record("three")

        let reloaded = PadNotificationDeliveryHistory(defaults: defaults, key: "events", limit: 2)
        #expect(!reloaded.contains("one"))
        #expect(reloaded.contains("two"))
        #expect(reloaded.contains("three"))
    }

    @Test @MainActor func preferencesMatchMacDefaultsAndPersist() throws {
        let suite = "PadNotificationPreferencesTests.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let preferences = PadNotificationPreferences(defaults: defaults)
        #expect(!preferences.notifyOnComplete)
        #expect(!preferences.notifyOnBlocked)
        #expect(!preferences.notifyOnFailed)
        #expect(preferences.notifyWhenAllSessionsWaiting)
        #expect(preferences.notifyOnAutomations)
        #expect(preferences.waitingSoundEnabled)

        preferences.notifyOnFailed = true
        preferences.waitingSoundEnabled = false
        let reloaded = PadNotificationPreferences(defaults: defaults)
        #expect(reloaded.notifyOnFailed)
        #expect(!reloaded.waitingSoundEnabled)
    }

    @Test func notificationBodiesIdentifyOwningProjectAndTask() {
        let context = NotificationResourceContext(
            projectName: "BTC 五分钟反转策略",
            taskTitle: "实盘全链路本地开发"
        )
        let session = PadSessionNotificationSnapshot(
            id: "session:one",
            title: "修复首次加载",
            status: .complete,
            updatedAt: "now",
            resourceContext: context
        )
        let automation = PadAutomationNotificationEvent(
            id: "event:one",
            kind: .completed,
            automationID: "automation:one",
            logicalSessionID: "session:one",
            name: "检查生产服务",
            resourceContext: context
        )

        #expect(PadNotificationContent.sessionBody(session).contains("项目：BTC 五分钟反转策略 · Task：实盘全链路本地开发"))
        #expect(PadNotificationContent.automationBody(automation) == "项目：BTC 五分钟反转策略 · Task：实盘全链路本地开发\n计划任务：检查生产服务")
    }

    private func snapshot(
        _ id: String,
        status: SessionExecutionState,
        agent: Int = 0,
        read: Int = 0
    ) -> PadSessionNotificationSnapshot {
        PadSessionNotificationSnapshot(
            id: id,
            title: id,
            status: status,
            updatedAt: "revision-\(agent)-\(status.rawValue)",
            lastAgentMessageSequence: agent,
            lastReadMessageSequence: read
        )
    }
}
