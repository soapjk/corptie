import Foundation
import Observation
import CorptieClientCore

enum PadSessionNotificationKind: String, Equatable {
    case completed
    case blocked
    case failed
    case allSessionsWaiting
}

struct PadSessionNotificationConfiguration: Equatable {
    var notifyOnComplete: Bool
    var notifyOnBlocked: Bool
    var notifyOnFailed: Bool
    var notifyWhenAllSessionsWaiting: Bool
}

struct PadSessionNotificationSnapshot: Equatable {
    let id: String
    let title: String
    let status: SessionExecutionState
    let updatedAt: String
    let lastAgentMessageSequence: Int
    let lastReadMessageSequence: Int
    let resourceContext: NotificationResourceContext

    init?(_ session: ClientSession, resourceContext: NotificationResourceContext = .init()) {
        guard let status = SessionExecutionState(executionStatus: session.executionStatus) else { return nil }
        id = session.id
        title = session.title
        self.status = status
        updatedAt = session.updatedAt
        lastAgentMessageSequence = session.lastAgentMessageSequence
        lastReadMessageSequence = session.lastReadMessageSequence
        self.resourceContext = resourceContext
    }

    init(
        id: String,
        title: String,
        status: SessionExecutionState,
        updatedAt: String,
        lastAgentMessageSequence: Int = 0,
        lastReadMessageSequence: Int = 0,
        resourceContext: NotificationResourceContext = .init()
    ) {
        self.id = id
        self.title = title
        self.status = status
        self.updatedAt = updatedAt
        self.lastAgentMessageSequence = lastAgentMessageSequence
        self.lastReadMessageSequence = lastReadMessageSequence
        self.resourceContext = resourceContext
    }

    var needsUserAttention: Bool {
        SessionReadAttention.needsUserAttention(
            executionStatus: status.rawValue,
            lastAgentMessageSequence: lastAgentMessageSequence,
            lastReadMessageSequence: lastReadMessageSequence
        )
    }
}

struct PadSessionNotificationCounts: Equatable {
    let completed: Int
    let blocked: Int
    let failed: Int
    let pendingUserAttention: Int
    var total: Int { completed + blocked + failed }
}

struct PadSessionNotificationEvent: Equatable {
    let id: String
    let kind: PadSessionNotificationKind
    let session: PadSessionNotificationSnapshot?
    let counts: PadSessionNotificationCounts?
}

enum PadNotificationIdentity {
    static func allSessionsWaiting(for sessions: [PadSessionNotificationSnapshot]) -> String {
        let fingerprint = sessions
            .sorted { $0.id < $1.id }
            .map { "\($0.id):\($0.status.rawValue):\($0.updatedAt)" }
            .joined(separator: "|")
        return "all-sessions-waiting:v2:\(stableDigest(fingerprint))"
    }

    static func stableDigest(_ value: String) -> String {
        var hash: UInt64 = 14_695_981_039_346_656_037
        for byte in value.utf8 {
            hash ^= UInt64(byte)
            hash &*= 1_099_511_628_211
        }
        return String(format: "%016llx", hash)
    }
}

/// The same transition reducer used by macOS: the first snapshot establishes a
/// baseline, completion waits for durable unread agent output, and the final
/// individual transition is replaced by one aggregate notification.
struct PadSessionNotificationReducer {
    private var previousStatusesBySessionID: [String: SessionExecutionState] = [:]
    private var previousAttentionBySessionID: [String: Bool] = [:]
    private var hasObservedInitialSnapshot = false

    mutating func events(
        for sessions: [PadSessionNotificationSnapshot],
        configuration: PadSessionNotificationConfiguration
    ) -> [PadSessionNotificationEvent] {
        let hasRunningSession = sessions.contains { $0.status == .running }

        guard hasObservedInitialSnapshot else {
            previousStatusesBySessionID = Dictionary(uniqueKeysWithValues: sessions.map { ($0.id, $0.status) })
            previousAttentionBySessionID = Dictionary(uniqueKeysWithValues: sessions.map { ($0.id, $0.needsUserAttention) })
            hasObservedInitialSnapshot = true
            return []
        }

        let terminalTransitions = sessions.filter { session in
            let previousStatus = previousStatusesBySessionID[session.id]
            switch session.status {
            case .complete:
                return session.needsUserAttention && previousAttentionBySessionID[session.id] == false
            case .blocked, .failed:
                return previousStatus == .running
            case .running, .cancelled:
                return false
            }
        }

        let currentIDs = Set(sessions.map(\.id))
        previousStatusesBySessionID = previousStatusesBySessionID.filter { currentIDs.contains($0.key) }
        previousAttentionBySessionID = previousAttentionBySessionID.filter { currentIDs.contains($0.key) }
        for session in sessions {
            previousStatusesBySessionID[session.id] = session.status
            previousAttentionBySessionID[session.id] = session.needsUserAttention
        }

        if configuration.notifyWhenAllSessionsWaiting,
           !hasRunningSession,
           !terminalTransitions.isEmpty {
            let counts = PadSessionNotificationCounts(
                completed: sessions.filter { $0.status == .complete }.count,
                blocked: sessions.filter { $0.status == .blocked }.count,
                failed: sessions.filter { $0.status == .failed }.count,
                pendingUserAttention: sessions.filter(\.needsUserAttention).count
            )
            if counts.total > 0 {
                return [PadSessionNotificationEvent(
                    id: PadNotificationIdentity.allSessionsWaiting(for: sessions),
                    kind: .allSessionsWaiting,
                    session: nil,
                    counts: counts
                )]
            }
        }

        return terminalTransitions.compactMap { session in
            let kind: PadSessionNotificationKind
            let enabled: Bool
            switch session.status {
            case .complete: kind = .completed; enabled = configuration.notifyOnComplete
            case .blocked: kind = .blocked; enabled = configuration.notifyOnBlocked
            case .failed: kind = .failed; enabled = configuration.notifyOnFailed
            case .running, .cancelled: return nil
            }
            guard enabled else { return nil }
            let revision = session.status == .complete
                ? String(session.lastAgentMessageSequence)
                : session.updatedAt
            return PadSessionNotificationEvent(
                id: "session:\(session.id):\(session.status.rawValue):\(revision)",
                kind: kind,
                session: session,
                counts: nil
            )
        }
    }
}

enum PadAutomationNotificationKind: String, Equatable {
    case completed, failed, cancelled, expired
}

struct PadAutomationNotificationEvent: Equatable {
    let id: String
    let kind: PadAutomationNotificationKind
    let automationID: String
    let logicalSessionID: String?
    let name: String
    let resourceContext: NotificationResourceContext
}

/// Device clients receive the provider-neutral Automation projection rather
/// than raw backend events. Its updatedAt + terminal status form the durable
/// event identity; periodic completions intentionally reuse one identifier.
struct PadAutomationNotificationReducer {
    private var fingerprintsByID: [String: String] = [:]
    private var hasObservedInitialSnapshot = false

    mutating func events(
        for items: [ClientControlItem],
        resourceIndex: NotificationResourceIndex = .init()
    ) -> [PadAutomationNotificationEvent] {
        let current = Dictionary(uniqueKeysWithValues: items.map { item in
            (item.id, item.lastRunStatus ?? item.status ?? "")
        })
        guard hasObservedInitialSnapshot else {
            fingerprintsByID = current
            hasObservedInitialSnapshot = true
            return []
        }
        defer { fingerprintsByID = current }

        return items.compactMap { item in
            let fingerprint = current[item.id] ?? ""
            guard let previous = fingerprintsByID[item.id],
                  ["running", "queued", "retry_wait", "active"].contains(previous),
                  previous != fingerprint,
                  let kind = Self.kind(item.lastRunStatus, taskStatus: item.status) else { return nil }
            let id = kind == .completed && item.scheduleType == "interval"
                ? "automation-periodic-completed:\(PadNotificationIdentity.stableDigest(item.id))"
                : "automation-terminal:\(PadNotificationIdentity.stableDigest("\(item.id):\(fingerprint)"))"
            return PadAutomationNotificationEvent(
                id: id,
                kind: kind,
                automationID: item.id,
                logicalSessionID: item.logicalSessionId,
                name: item.name,
                resourceContext: resourceIndex.context(forSessionID: item.logicalSessionId)
            )
        }
    }

    private static func kind(_ runStatus: String?, taskStatus: String?) -> PadAutomationNotificationKind? {
        switch runStatus?.lowercased() {
        case "completed": .completed
        case "failed", "missed", "skipped": .failed
        case "cancelled", "canceled": .cancelled
        default:
            switch taskStatus?.lowercased() {
            case "expired": .expired
            case "cancelled", "canceled": .cancelled
            default: nil
            }
        }
    }
}

enum PadNotificationContent {
    static func sessionBody(_ session: PadSessionNotificationSnapshot) -> String {
        [session.resourceContext.displayLine(), "会话：\(session.title)"]
            .compactMap { $0 }
            .joined(separator: "\n")
    }

    static func automationBody(_ event: PadAutomationNotificationEvent) -> String {
        [event.resourceContext.displayLine(), "计划任务：\(event.name)"]
            .compactMap { $0 }
            .joined(separator: "\n")
    }
}

struct PadNotificationDeliveryHistory {
    private let defaults: UserDefaults
    private let key: String
    private let limit: Int
    private var orderedIDs: [String]
    private var ids: Set<String>

    init(defaults: UserDefaults = .standard, key: String, limit: Int = 256) {
        self.defaults = defaults
        self.key = key
        self.limit = limit
        orderedIDs = defaults.stringArray(forKey: key) ?? []
        ids = Set(orderedIDs)
    }

    func contains(_ id: String) -> Bool { ids.contains(id) }

    mutating func record(_ id: String) {
        guard ids.insert(id).inserted else { return }
        orderedIDs.append(id)
        orderedIDs = Array(orderedIDs.suffix(limit))
        ids = Set(orderedIDs)
        defaults.set(orderedIDs, forKey: key)
    }
}

@MainActor @Observable
final class PadNotificationPreferences {
    static let shared = PadNotificationPreferences()

    private enum Key {
        static let complete = "corptie.notifications.sessionComplete"
        static let blocked = "corptie.notifications.sessionBlocked"
        static let failed = "corptie.notifications.sessionFailed"
        static let allWaiting = "corptie.notifications.allSessionsWaiting"
        static let automations = "corptie.notifications.automations"
        static let waitingSound = "corptie.allSessionsWaitingNotificationSound"
    }

    @ObservationIgnored private let defaults: UserDefaults
    var notifyOnComplete: Bool { didSet { defaults.set(notifyOnComplete, forKey: Key.complete) } }
    var notifyOnBlocked: Bool { didSet { defaults.set(notifyOnBlocked, forKey: Key.blocked) } }
    var notifyOnFailed: Bool { didSet { defaults.set(notifyOnFailed, forKey: Key.failed) } }
    var notifyWhenAllSessionsWaiting: Bool { didSet { defaults.set(notifyWhenAllSessionsWaiting, forKey: Key.allWaiting) } }
    var notifyOnAutomations: Bool { didSet { defaults.set(notifyOnAutomations, forKey: Key.automations) } }
    var waitingSoundEnabled: Bool { didSet { defaults.set(waitingSoundEnabled ? "default" : "none", forKey: Key.waitingSound) } }

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        notifyOnComplete = defaults.object(forKey: Key.complete) as? Bool ?? false
        notifyOnBlocked = defaults.object(forKey: Key.blocked) as? Bool ?? false
        notifyOnFailed = defaults.object(forKey: Key.failed) as? Bool ?? false
        notifyWhenAllSessionsWaiting = defaults.object(forKey: Key.allWaiting) as? Bool ?? true
        notifyOnAutomations = defaults.object(forKey: Key.automations) as? Bool ?? true
        waitingSoundEnabled = defaults.string(forKey: Key.waitingSound) != "none"
    }

    var configuration: PadSessionNotificationConfiguration {
        PadSessionNotificationConfiguration(
            notifyOnComplete: notifyOnComplete,
            notifyOnBlocked: notifyOnBlocked,
            notifyOnFailed: notifyOnFailed,
            notifyWhenAllSessionsWaiting: notifyWhenAllSessionsWaiting
        )
    }
}

#if canImport(UIKit)
import UIKit
@preconcurrency import UserNotifications

extension Notification.Name {
    static let padNotificationNavigationRequested = Notification.Name("PadNotificationNavigationRequested")
}

@MainActor
final class PadNotificationManager {
    static let shared = PadNotificationManager()

    private let center = UNUserNotificationCenter.current()
    private let preferences = PadNotificationPreferences.shared
    private var sessionReducer = PadSessionNotificationReducer()
    private var automationReducer = PadAutomationNotificationReducer()
    private var automationLedger = ClientAutomationNotificationLedger()
    private var automationScope = ""
    private var automationGeneration = UUID()
    private var automationWorker: Task<Void, Never>?
    private(set) var automationEventFeedAvailable = false
    private var sessionHistory = PadNotificationDeliveryHistory(
        key: "corptie.notifications.deliveredEventIds"
    )
    private var automationHistory = PadNotificationDeliveryHistory(
        key: "corptie.notifications.deliveredAutomationEventIds"
    )
    private var inFlight = Set<String>()
    private var scope = ""
    private var pendingNavigation: [AnyHashable: Any]?
    private(set) var visibleSessionID: String?
    private(set) var visibleTab: PadTab = .workspace
    private(set) var sceneIsActive = false

    func configureAutomationScope(_ value: String) {
        guard automationScope != value else { return }
        automationWorker?.cancel(); automationWorker = nil
        automationGeneration = UUID()
        automationScope = value
        automationEventFeedAvailable = false
        let key = "corptie.notifications.automationFeed.v2.\(PadNotificationIdentity.stableDigest(value))"
        automationLedger = UserDefaults.standard.data(forKey: key)
            .flatMap { try? JSONDecoder().decode(ClientAutomationNotificationLedger.self, from: $0) }
            ?? ClientAutomationNotificationLedger()
        automationReducer = PadAutomationNotificationReducer()
        Task { await migrateLegacyAutomationNotifications() }
    }

    var automationCursor: String? { automationLedger.cursor }

    func setAutomationFeedAvailable(_ available: Bool) { automationEventFeedAvailable = available }

    func consumeAutomationNotifications(_ batch: ClientAutomationNotificationBatch) {
        if batch.reset {
            automationGeneration = UUID()
            automationWorker?.cancel(); automationWorker = nil
        }
        automationEventFeedAvailable = true
        automationLedger.consume(batch, enabled: preferences.notifyOnAutomations)
        persistAutomationLedger()
        if !batch.hasMore { scheduleAutomationDelivery() }
    }

    private func persistAutomationLedger() {
        guard !automationScope.isEmpty, let data = try? JSONEncoder().encode(automationLedger) else { return }
        UserDefaults.standard.set(data, forKey: "corptie.notifications.automationFeed.v2.\(PadNotificationIdentity.stableDigest(automationScope))")
    }

    private func migrateLegacyAutomationNotifications() async {
        let key = "corptie.notifications.automationMigration.v2"
        guard !UserDefaults.standard.bool(forKey: key) else { return }
        let legacy: (UNNotificationRequest) -> Bool = {
            $0.identifier.hasPrefix("automation-terminal:") || $0.identifier.hasPrefix("automation-periodic-completed:")
        }
        let delivered = await center.deliveredNotifications().map(\.request).filter(legacy).map(\.identifier)
        let pending = await center.pendingNotificationRequests().filter(legacy).map(\.identifier)
        center.removeDeliveredNotifications(withIdentifiers: delivered)
        center.removePendingNotificationRequests(withIdentifiers: pending)
        UserDefaults.standard.set(true, forKey: key)
    }

    private func scheduleAutomationDelivery() {
        guard automationWorker == nil, automationLedger.pendingCount > 0 else { return }
        let expectedScope = automationScope
        let generation = automationGeneration
        automationWorker = Task { [weak self] in
            guard let self else { return }
            defer { if self.automationGeneration == generation { self.automationWorker = nil } }
            while !Task.isCancelled, self.automationScope == expectedScope, self.automationLedger.pendingCount > 0 {
                // One worker, one bounded summary per burst, no per-event Tasks.
                try? await Task.sleep(for: .seconds(1))
                guard !Task.isCancelled, self.automationGeneration == generation else { return }
                self.automationLedger.discardExpired()
                let count = self.automationLedger.pendingCount
                let sequence = self.automationLedger.sequence
                guard let latest = self.automationLedger.pending.last else { self.persistAutomationLedger(); break }
                let authorized = await self.ensureAuthorization()
                guard !Task.isCancelled, self.automationGeneration == generation else { return }
                if authorized && self.preferences.notifyOnAutomations {
                    let content = UNMutableNotificationContent()
                    let summary = self.automationLedger.recovered || count > 1
                    if summary {
                        content.title = "计划任务有 \(count) 条新结果"
                        content.body = "\(latest.name)等计划任务已有更新，点此查看执行记录。"
                        content.userInfo = ["destination": "automation"]
                    } else {
                        content.title = ["completed": "计划任务已触发完成", "failed": "计划任务失败",
                            "cancelled": "计划任务已取消", "expired": "计划任务已过期"][latest.kind] ?? "计划任务更新"
                        content.body = latest.name
                        var info = ["destination": "automation", "automationId": latest.automationId]
                        if let id = latest.logicalSessionId { info["logicalSessionId"] = id }
                        content.userInfo = info
                    }
                    content.userInfo["throughSequence"] = sequence
                    let periodic = latest.scheduleType == "interval" && latest.kind == "completed"
                    let suffix = summary ? "summary" : periodic ? "periodic:\(latest.automationId)" : latest.eventId
                    let identifier = "automation-v2:\(PadNotificationIdentity.stableDigest(expectedScope)):\(suffix)"
                    let delivered = await self.center.deliveredNotifications()
                    guard !Task.isCancelled, self.automationGeneration == generation else { return }
                    if self.preferences.notifyOnAutomations && !delivered.contains(where: { $0.request.identifier == identifier
                        && $0.request.content.userInfo["throughSequence"] as? Int == sequence }) {
                        do { try await self.center.add(UNNotificationRequest(identifier: identifier, content: content, trigger: nil)) }
                        catch { return } // durable pending record retries on reconnect, never spin
                    }
                }
                guard self.automationGeneration == generation else { return }
                self.automationLedger.acknowledge(through: sequence, count: count)
                self.persistAutomationLedger()
            }
        }
    }

    func setScope(_ connection: PadConnection) {
        let scope = connection.operationScope
        PadOperationNotifications.shared.setScope(connection)
        PadOperationNotifications.shared.deliver = { [weak self] event in self?.enqueueOperation(event) }
        guard self.scope != scope else { return }
        self.scope = scope
        sessionReducer = PadSessionNotificationReducer()
        automationReducer = PadAutomationNotificationReducer()
        inFlight.removeAll()
    }

    func updateVisibility(sessionID: String?, tab: PadTab, sceneIsActive: Bool) {
        visibleSessionID = sessionID
        visibleTab = tab
        self.sceneIsActive = sceneIsActive
        if !sceneIsActive { PadOperationNotifications.shared.banner = nil }
    }

    func requestAuthorizationIfNeeded() async {
        let settings = await center.notificationSettings()
        guard settings.authorizationStatus == .notDetermined else { return }
        _ = try? await center.requestAuthorization(options: [.alert, .sound, .badge])
    }

    func syncSessions(_ sessions: [ClientSession], projects: [ClientProject], tasks: [ClientWorkerSession]) {
        let resourceIndex = NotificationResourceIndex(projects: projects, tasks: tasks, sessions: sessions)
        let snapshots = sessions.compactMap {
            PadSessionNotificationSnapshot($0, resourceContext: resourceIndex.context(forSessionID: $0.id))
        }
        for event in sessionReducer.events(for: snapshots, configuration: preferences.configuration) {
            enqueue(event)
        }
    }

    func syncAutomations(
        _ items: [ClientControlItem],
        projects: [ClientProject],
        tasks: [ClientWorkerSession],
        sessions: [ClientSession]
    ) {
        let resourceIndex = NotificationResourceIndex(projects: projects, tasks: tasks, sessions: sessions)
        guard !automationEventFeedAvailable else { return }
        let events = automationReducer.events(for: items, resourceIndex: resourceIndex)
        guard preferences.notifyOnAutomations else { return }
        for event in events { enqueue(event) }
    }

    func sendTestNotification() async {
        await requestAuthorizationIfNeeded()
        let content = UNMutableNotificationContent()
        content.title = "通知测试"
        content.body = "Corptie 任务通知已启用。"
        content.sound = preferences.waitingSoundEnabled ? .default : nil
        try? await center.add(UNNotificationRequest(
            identifier: "corptie-notification-test-\(UUID().uuidString)",
            content: content,
            trigger: nil
        ))
    }

    var visibleOperationRepositoryID: String?
    var visibleOperationJobID: String?

    func isViewingOperation(repositoryID: String?, jobID: String?) -> Bool {
        visibleTab == .worktrees && repositoryID != nil && repositoryID == visibleOperationRepositoryID &&
            (jobID == nil || jobID == visibleOperationJobID)
    }

    func presentationOptions(for notification: UNNotification) -> UNNotificationPresentationOptions {
        let info = notification.request.content.userInfo
        if info["destination"] as? String == "operation" {
            let preferences = PadOperationNotifications.shared.preferences
            if !preferences.enabled { return [] }
            guard info["operationScope"] as? String == scope, let id = info["operationEventId"] as? String,
                  let event = PadOperationNotifications.shared.result(id), preferences.allows(event) else { return [] }
            if info["inApp"] as? String == "1" {
                return preferences.sound ? [.list, .sound] : [.list]
            }
            return preferences.sound ? [.banner, .list, .sound] : [.banner, .list]
        }
        if let sessionID = info["sessionId"] as? String,
           sceneIsActive, visibleTab == .workspace, visibleSessionID == sessionID {
            return []
        }
        if info["destination"] as? String == "overview",
           sceneIsActive, visibleTab == .workspace {
            return []
        }
        if info["destination"] as? String == "automation",
           sceneIsActive, visibleTab == .automations {
            return []
        }
        return [.banner, .list, .sound]
    }

    func handleResponse(_ response: UNNotificationResponse) {
        let info = response.notification.request.content.userInfo
        pendingNavigation = info
        NotificationCenter.default.post(
            name: .padNotificationNavigationRequested,
            object: nil,
            userInfo: info
        )
    }

    func takePendingNavigation() -> [AnyHashable: Any]? {
        defer { pendingNavigation = nil }
        return pendingNavigation
    }

    private func enqueue(_ event: PadSessionNotificationEvent) {
        guard !sessionHistory.contains(event.id), inFlight.insert(event.id).inserted else { return }
        Task { [weak self] in
            guard let self else { return }
            defer { self.inFlight.remove(event.id) }
            guard await self.ensureAuthorization() else { return }
            let content = UNMutableNotificationContent()
            switch event.kind {
            case .completed: content.title = "任务已完成"
            case .blocked: content.title = "任务等待交互"
            case .failed: content.title = "任务失败"
            case .allSessionsWaiting: content.title = "所有会话已结束处理"
            }
            if let session = event.session {
                content.body = PadNotificationContent.sessionBody(session)
                content.userInfo = ["sessionId": session.id, "destination": "session"]
            } else {
                content.body = "所有会话均已结束处理。需要你查看的会话：\(event.counts?.pendingUserAttention ?? 0)。"
                content.userInfo = ["destination": "overview"]
            }
            if event.kind == .allSessionsWaiting, self.preferences.waitingSoundEnabled {
                content.sound = .default
            }
            do {
                try await self.center.add(UNNotificationRequest(identifier: event.id, content: content, trigger: nil))
                self.sessionHistory.record(event.id)
            } catch { }
        }
    }

    private func enqueue(_ event: PadAutomationNotificationEvent) {
        guard !automationHistory.contains(event.id), inFlight.insert(event.id).inserted else { return }
        Task { [weak self] in
            guard let self else { return }
            defer { self.inFlight.remove(event.id) }
            guard await self.ensureAuthorization() else { return }
            let content = UNMutableNotificationContent()
            switch event.kind {
            case .completed: content.title = "计划任务已完成"
            case .failed: content.title = "计划任务失败"
            case .cancelled: content.title = "计划任务已取消"
            case .expired: content.title = "计划任务已过期"
            }
            content.body = PadNotificationContent.automationBody(event)
            var info = ["destination": "automation", "automationId": event.automationID]
            if let logicalSessionID = event.logicalSessionID { info["logicalSessionId"] = logicalSessionID }
            content.userInfo = info
            do {
                try await self.center.add(UNNotificationRequest(identifier: event.id, content: content, trigger: nil))
                self.automationHistory.record(event.id)
            } catch { }
        }
    }

    func clearOperation(_ id: String) {
        PadOperationNotifications.shared.resolve(id)
        removeSystemNotifications([id], scope: scope)
    }

    fileprivate func removeSystemNotifications(_ eventIDs: [String], scope: String) {
        let prefix = "operation:\(PadNotificationIdentity.stableDigest(scope)):"
        let ids = eventIDs.map { prefix + $0 }
        center.removePendingNotificationRequests(withIdentifiers: ids)
        center.removeDeliveredNotifications(withIdentifiers: ids)
    }

    private func enqueueOperation(_ event: OperationNotificationEvent) {
        let eventScope = scope
        let operations = PadOperationNotifications.shared
        let inApp = sceneIsActive
        if inApp {
            if operations.preferences.suppressWhenVisible,
               isViewingOperation(repositoryID: event.repositoryID, jobID: event.jobID) { return }
            operations.present(event)
        }
        Task { [weak self] in
            guard let self, self.scope == eventScope, await self.ensureAuthorization(), self.scope == eventScope,
                  operations.result(event.id) == event, operations.preferences.allows(event) else { return }
            let preferences = PadOperationNotifications.shared.preferences
            let content = UNMutableNotificationContent()
            content.title = operationNotificationLabel(event.outcome.title)
            var summary = [event.summary].filter { !$0.isEmpty }
            if let counts = event.counts { summary.append("完成 \(counts.completed) 个；失败 \(counts.failed) 个；待处理 \(counts.pending) 个") }
            content.body = preferences.hideDetails ? operationNotificationLabel(event.category.title)
                : ([operationNotificationLabel(event.name)] + summary).joined(separator: "\n")
            if preferences.sound { content.sound = .default }
            var info = event.navigationInfo(scope: eventScope)
            if inApp { info["inApp"] = "1" }
            content.userInfo = info
            try? await self.center.add(UNNotificationRequest(identifier: "operation:\(PadNotificationIdentity.stableDigest(eventScope)):\(event.id)", content: content, trigger: nil))
        }
    }

    private func ensureAuthorization() async -> Bool {
        let settings = await center.notificationSettings()
        switch settings.authorizationStatus {
        case .authorized, .provisional, .ephemeral: return true
        case .notDetermined:
            return (try? await center.requestAuthorization(options: [.alert, .sound, .badge])) == true
        case .denied: return false
        @unknown default: return false
        }
    }
}

@MainActor
final class PadAppDelegate: NSObject, UIApplicationDelegate, @preconcurrency UNUserNotificationCenterDelegate {
    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        return true
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        completionHandler(PadNotificationManager.shared.presentationOptions(for: notification))
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        PadNotificationManager.shared.handleResponse(response)
        completionHandler()
    }
}
#endif


extension OperationNotificationEvent {
    func navigationInfo(scope: String) -> [String: String] {
        var info = ["destination": "operation", "operationEventId": id, "operationScope": scope]
        info["repositoryId"] = repositoryID
        info["worktreeId"] = worktreeID
        info["sessionId"] = sessionID
        info["jobId"] = jobID
        info["decisionMessageId"] = decisionMessageID
        return info
    }
}

extension PadConnection {
    var operationLedgerKey: String { "\(serverID)|\(address)" }
    var operationScope: String {
        let host = operationLedgerKey
        return "\(host.utf8.count):\(host)\(automationNotificationScope)"
    }
}

extension OperationNotificationEvent {
    var needsReview: Bool { outcome == .attention || outcome == .unconfirmed }
    // Decisions with a live owner disappear on reconciliation. One-off notices
    // without such an owner can still be dismissed from the notification center.
    var awaitsResolution: Bool { needsReview && (jobID != nil || decisionMessageID != nil) }
    var showsAction: Bool { outcome != .succeeded && outcome != .cancelled }
    var displayDuration: Duration { .seconds(showsAction ? 6 : 2) }

    func feedbackText(hidingDetails: Bool) -> String {
        let operation = operationNotificationLabel(hidingDetails ? category.title : name)
        if hidingDetails { return operationNotificationLabel(outcome.title) + " · " + operation }
        if name == "Worktree synchronization" {
            if outcome == .succeeded { return PadL10n("已与主分支同步") }
            if outcome == .unconfirmed { return PadL10n("同步结果待核对") }
        }
        if outcome == .succeeded {
            switch name {
            case "Worktree integration": return PadL10n("Worktree 整合完成")
            case "Worktree cleanup": return PadL10n("Worktree 清理完成")
            case "Worktree operation": return PadL10n("Worktree 操作已完成")
            case "Git push": return PadL10n("Git 推送完成")
            case "Development service operation": return PadL10n("开发服务操作已完成")
            default: return operation
            }
        }
        return operationNotificationLabel(outcome.title) + " · " + operation
    }
}

struct PadOperationActivity: Identifiable, Equatable {
    let id: String
    let name: String
    let category: OperationNotificationCategory
    let repositoryID: String?
    let jobID: String?
    let started = ContinuousClock.now

    func text(hidingDetails: Bool) -> String {
        operationNotificationLabel(hidingDetails ? category.title : name)
    }
}

/// Reuse the bounded operation ledger. Only the IDs and read state of notices
/// delivered to this principal are indexed, never another copy of their contents.
@MainActor @Observable
final class PadOperationNotifications {
    private static let devicePreferences = OperationNotificationPreferences()
    static let shared = PadOperationNotifications()
    let preferences: OperationNotificationPreferences
    private let defaults: UserDefaults
    private var scope = ""
    private var isSecondary = false
    private var inbox: OperationNotificationInbox?
    private var ledger: OperationNotificationLedger? { inbox?.ledger }
    @ObservationIgnored private var recovery: Task<Void, Never>?
    @ObservationIgnored var deliver: ((OperationNotificationEvent) -> Void)?
    var history: [OperationNotificationEvent] { inbox?.history ?? [] }
    var banner: OperationNotificationEvent? {
        didSet {
            expiration?.cancel()
            guard let banner else { expiration = nil; return }
            // The lifetime belongs to the result, even if a tab, sheet or undo takes its place.
            expiration = Task { [weak self] in
                do { try await Task.sleep(for: banner.displayDuration) } catch { return }
                if self?.banner?.id == banner.id { self?.banner = nil }
            }
        }
    }
    @ObservationIgnored private var expiration: Task<Void, Never>?
    private(set) var activities: [PadOperationActivity] = []

    // A progress update is transient. Only the existing operation ledger writes final results.
    func beginActivity(_ name: String, category: OperationNotificationCategory, repositoryID: String? = nil,
                       jobID: String? = nil) -> String {
        let id = jobID ?? UUID().uuidString
        if !activities.contains(where: { $0.id == id }) {
            activities.append(.init(id: id, name: name, category: category, repositoryID: repositoryID, jobID: jobID))
        }
        return id
    }

    func endActivity(_ id: String) {
        if let index = activities.firstIndex(where: { $0.id == id }) { activities.remove(at: index) }
    }

    var visibleActivities: [PadOperationActivity] {
        guard preferences.enabled else { return [] }
        return activities.filter { preferences.categoryEnabled($0.category) }
    }

    func present(_ event: OperationNotificationEvent) {
        guard preferences.allows(event), result(event.id) == event else { return }
        // A successful background operation must not replace a decision the user is reading.
        if let banner, banner.showsAction, preferences.allows(banner), !event.showsAction,
           banner.jobID == nil || banner.jobID != event.jobID { return }
        banner = event
    }

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        preferences = defaults === UserDefaults.standard ? Self.devicePreferences : OperationNotificationPreferences(defaults: defaults)
    }

    private var inboxKey: String {
        "corptie.mobile.operationInbox." + scope
    }

    func matches(_ connection: PadConnection) -> Bool {
        scope == connection.operationScope &&
            connection.connected && connection.recoveryBlockedMessage == nil
    }

    func setScope(_ connection: PadConnection) {
        let value = connection.operationScope
        guard scope != value else { return }
        recovery?.cancel(); recovery = nil
        scope = value
        isSecondary = connection.additionalHost
        activities.removeAll()
        banner = nil
        inbox = OperationNotificationInbox(defaults: defaults, scope: connection.operationLedgerKey, inboxKey: inboxKey)
    }

    var hasUnread: Bool { inbox?.hasUnread == true }
    func markRead(_ id: String? = nil) { inbox?.markRead(id) }

    func clearHistory(_ displayed: [OperationNotificationEvent], expectedScope: String) {
        guard scope == expectedScope, let inbox, !displayed.isEmpty else { return }
        let dismissible = displayed.filter { !$0.awaitsResolution }
        inbox.clearHistory(dismissible)
        if let banner, dismissible.contains(banner) { self.banner = nil }
        #if canImport(UIKit)
        if !isSecondary {
            PadNotificationManager.shared.removeSystemNotifications(dismissible.map(\.id), scope: scope)
        }
        #endif
    }

    func resolve(_ id: String) {
        if banner?.id == id { banner = nil }
        inbox?.resolve(id)
    }

    func result(_ id: String) -> OperationNotificationEvent? { history.first { $0.id == id } }
    func track(_ jobID: String, resourceName: String? = nil, kind: String? = nil) { ledger?.track(jobID: jobID, resourceName: resourceName, kind: kind) }
    func observe(_ job: OperationJobSnapshot) {
        guard let ledger, job.schemaVersion == nil || job.schemaVersion == 1 else { return }
        let event = ledger.observe(job)
        if let event {
            endActivity(job.id)
            complete(event)
        } else if job.outcome == nil,
                  ["queued", "running", "replanning", "cancellation_requested"].contains(job.status),
                  !activities.contains(where: { $0.id == job.id }),
                  ledger.isCurrentProgress(job) {
            resolveJobReview(job.id)
            let title = job.plan.operationType == "sync" ? "正在同步 Worktree" : "正在整合 Worktree"
            _ = beginActivity(title, category: .worktree, repositoryID: job.repositoryId, jobID: job.id)
        }
    }
    private func resolveJobReview(_ job: String, excluding current: String? = nil) {
        for prior in history where prior.needsReview && prior.jobID == job && prior.id != current && prior.id.hasPrefix("job:") {
            resolve(prior.id)
        }
    }

    func complete(_ event: OperationNotificationEvent, expectedScope: String? = nil) {
        if let expectedScope, expectedScope != scope { return }
        guard let inbox else { return }
        let receipt = inbox.record(event, preferences: preferences)
        guard receipt != .duplicate else { return }
        if let job = event.jobID, event.id.hasPrefix("job:") {
            resolveJobReview(job, excluding: event.id)
        }
        if let banner, result(banner.id) == nil { self.banner = nil }
        guard receipt == .included else { return }
        if isSecondary {
            // A remote result can be opened locally but must never deep-link
            // a repository or Session ID into the primary host.
            present(event)
        } else {
            deliver?(event)
        }
    }
    func recover(connection: PadConnection) {
        setScope(connection)
        let deletionIDs = ledger?.deletionJobIDs ?? []
        guard recovery == nil, let ids = ledger?.recoverableJobIDs, !ids.isEmpty || !deletionIDs.isEmpty else { return }
        let originalScope = scope
        recovery = Task { [weak self] in
            guard let self else { return }
            defer { if self.scope == originalScope { self.recovery = nil } }
            do {
                let api = ClientWorktreeAPI(transport: try await connection.transport())
                for id in deletionIDs {
                    guard !Task.isCancelled, self.scope == originalScope else { return }
                    if let snapshot = try? await api.deletionNotification(operationId: id),
                       self.scope == originalScope, !Task.isCancelled { self.observe(snapshot) }
                }
                for id in ids {
                    guard !Task.isCancelled, self.scope == originalScope else { return }
                    if let job = try? await api.job(id), let snapshot = job.notification,
                       self.scope == originalScope, !Task.isCancelled { self.observe(snapshot) }
                }
            } catch { /* Reconnect will retry. Never resend a mutation. */ }
        }
    }
}

func operationNotificationLabel(_ key: String) -> String {
    PadL10n(key)
}
