import AppKit
import CorptieClientCore
import Foundation
import Observation
import OSLog
@preconcurrency import UserNotifications

@MainActor
@Observable
final class ConflictDecisionInbox {
    private(set) var pending: [ClientUserDecisionNotice] = []

    func receive(_ notice: ClientUserDecisionNotice) {
        guard notice.id.hasPrefix("conflict-decision:") else { return }
        if notice.resolved == true {
            if pending.contains(where: { $0.id == notice.id }) { pending.removeAll { $0.id == notice.id } }
        } else if !pending.contains(where: { $0.id == notice.id }) {
            pending.append(notice)
        }
    }
}

/// App-scoped observer; no dependency on the Worktree window or its polling task.
@MainActor
@Observable
final class OperationNotificationManager {
    static let shared = OperationNotificationManager()
    let conflictDecisions = ConflictDecisionInbox()
    let preferences: OperationNotificationPreferences
    let inbox: OperationNotificationInbox
    private var ledger: OperationNotificationLedger { inbox.ledger }
    private let baseURL: URL
    private(set) var noticesBySession: [String: [OperationNotificationEvent]] = [:]
    var visibleRepositoryID: String?
    var visibleJobID: String?
    var visibleSessionIDs: () -> Set<String> = { [] }
    private var recovery: Task<Void, Never>?
    private static let logger = Logger(subsystem: "com.corptie.mac", category: "OperationNotifications")

    init(defaults: UserDefaults = CorptieAppEnvironment.userDefaults,
         baseURL: URL = CorptieAppEnvironment.backendBaseURL) {
        self.baseURL = baseURL
        preferences = OperationNotificationPreferences(defaults: defaults)
        inbox = OperationNotificationInbox(defaults: defaults, scope: baseURL.absoluteString)
        refreshSessionNotices()
    }

    private func refreshSessionNotices() {
        noticesBySession = Dictionary(grouping: ledger.results.reversed().filter { $0.sessionID != nil },
                                      by: { $0.sessionID! })
    }

    func track(jobID: String, resourceName: String? = nil) { ledger.track(jobID: jobID, resourceName: resourceName) }

    func observe(data: String) {
        struct Envelope: Decodable {
            let payload: Payload
            struct Payload: Decodable {
                let job: Job
                struct Job: Decodable { let notification: OperationJobSnapshot? }
            }
        }
        guard let bytes = data.data(using: .utf8),
              let value = try? JSONDecoder().decode(Envelope.self, from: bytes),
              let job = value.payload.job.notification else { return }
        observe(job)
    }

    func observe(_ job: OperationJobSnapshot) {
        if let event = ledger.observe(job) { complete(event) }
    }

    /// One bounded reconciliation on stream start/gap; existing SSE owns live updates.
    func recoverJobs() {
        guard recovery == nil else { return }
        recovery = Task { [weak self] in
            guard let self else { return }
            defer { self.recovery = nil }
            struct Envelope: Decodable {
                let job: Job
                struct Job: Decodable { let notification: OperationJobSnapshot? }
            }
            do {
                struct Budgets: Decodable { let notices: [ClientVerificationNotice]? }
                let (data, response) = try await URLSession.shared.data(from: self.baseURL.appending(path: "settings/verification-budget"))
                if (response as? HTTPURLResponse)?.statusCode == 200 {
                    for notice in try JSONDecoder().decode(Budgets.self, from: data).notices ?? [] {
                        if let event = notice.notification { self.complete(event) }
                    }
                }
            } catch { Self.logger.debug("Verification notice recovery deferred") }
            do {
                struct Notices: Decodable { let notices: [ClientUserDecisionNotice] }
                let (data,response) = try await URLSession.shared.data(from:self.baseURL.appending(path:"child-progress/notices"))
                if (response as? HTTPURLResponse)?.statusCode == 200 {
                    for notice in try JSONDecoder().decode(Notices.self,from:data).notices { self.receive(notice) }
                }
            } catch { Self.logger.debug("Child notice recovery deferred") }
            for id in self.ledger.recoverableJobIDs {
                guard !Task.isCancelled else { return }
                do {
                    let (data, response) = try await URLSession.shared.data(from:
                        self.baseURL.appending(path: "worktree-management/jobs/\(id)"))
                    guard (response as? HTTPURLResponse)?.statusCode == 200,
                          let job = try JSONDecoder().decode(Envelope.self, from: data).job.notification else { continue }
                    self.observe(job)
                } catch { Self.logger.debug("Operation recovery deferred") }
            }
        }
    }

    private func summary(_ event: OperationNotificationEvent) -> String {
        var lines = [event.summary].filter { !$0.isEmpty }
        if let counts = event.counts {
            lines.append(L10nFormat("Completed %d; failed %d; pending %d", counts.completed, counts.failed, counts.pending))
        }
        return lines.joined(separator: "\n")
    }

    func receive(_ notice: ClientUserDecisionNotice) {
        conflictDecisions.receive(notice)
        if notice.resolved == true {
            inbox.resolve(notice.id)
            removeSystemNotifications([notice.id])
        } else if let event = notice.notification { complete(event, messageId: notice.messageId) }
    }

    func clearHistory(_ displayed: [OperationNotificationEvent]) {
        inbox.clearHistory(displayed)
        removeSystemNotifications(displayed.map(\.id))
    }

    private func removeSystemNotifications(_ eventIDs: [String]) {
        guard let center = SystemNotificationCenter.currentIfAvailable() else { return }
        let identifiers = eventIDs.map { "operation:\($0)" }
        center.removePendingNotificationRequests(withIdentifiers: identifiers)
        center.removeDeliveredNotifications(withIdentifiers: identifiers)
    }

    func complete(_ event: OperationNotificationEvent, messageId: String? = nil) {
        let receipt = inbox.record(event, preferences: preferences)
        guard receipt != .duplicate else { return }
        refreshSessionNotices()
        guard receipt == .included,
              let center = SystemNotificationCenter.currentIfAvailable() else { return }
        Task {
            let settings = await center.notificationSettings()
            guard [.authorized, .provisional].contains(settings.authorizationStatus),
                  inbox.history.contains(event), preferences.allows(event) else { return }
            let content = UNMutableNotificationContent()
            content.title = L10n(event.outcome.title)
            content.body = preferences.hideDetails ? L10n(event.category.title)
                : [L10n(event.name), summary(event)].filter { !$0.isEmpty }.joined(separator: "\n")
            if preferences.sound { content.sound = .default }
            var info = ["destination": "operation", "operationEventId": event.id]
            if let id = event.repositoryID { info["repositoryId"] = id }
            if let id = event.worktreeID { info["worktreeId"] = id }
            if let id = event.sessionID { info["sessionId"] = id }
            if let id = event.jobID { info["jobId"] = id }
            info["messageId"] = messageId
            info["category"] = event.category.rawValue
            content.userInfo = info
            do {
                try await center.add(UNNotificationRequest(identifier: "operation:\(event.id)", content: content, trigger: nil))
            } catch { Self.logger.error("Operation notification could not be submitted") }
        }
    }

    func presentationOptions(_ info: [AnyHashable: Any]) -> UNNotificationPresentationOptions {
        if !preferences.enabled { return [] }
        if let id = info["operationEventId"] as? String,
           let event = ledger.results.first(where: { $0.id == id }), !preferences.allows(event) { return [] }
        if preferences.suppressWhenVisible, NSApp.isActive,
           let session = info["sessionId"] as? String, visibleSessionIDs().contains(session) { return [] }
        if preferences.suppressWhenVisible, NSApp.isActive,
           AppTabRouter.shared.selectedTab == .worktrees,
           let repository = info["repositoryId"] as? String, repository == visibleRepositoryID,
           (info["jobId"] == nil || info["jobId"] as? String == visibleJobID) { return [] }
        return preferences.sound ? [.banner, .sound] : [.banner]
    }

    func handleResponse(_ info: [AnyHashable: Any]) {
        let eventID = info["operationEventId"] as? String
        if let eventID { inbox.markRead(eventID) }
        let event = eventID.flatMap { id in ledger.results.first { $0.id == id } }
        let repository = info["repositoryId"] as? String ?? event?.repositoryID
        let session = info["sessionId"] as? String ?? event?.sessionID
        let category = info["category"] as? String ?? event?.category.rawValue
        let prefersSession = category == OperationNotificationCategory.verification.rawValue
            || eventID?.hasPrefix("child-discard:") == true

        if let session, let id = eventID, id.hasPrefix("conflict-decision:") {
            let notice = conflictDecisions.pending.first(where: { $0.id == id })
            AppDelegate.shared?.openProcessing(session: session, message: notice?.messageId ?? info["messageId"] as? String ?? id,
                title: notice?.title ?? event?.name ?? "合并冲突处理", reason: notice?.body ?? event?.summary ?? "", jobID: notice?.jobId ?? event?.jobID ?? info["jobId"] as? String)
        } else if let session, prefersSession || repository == nil {
            NotificationCenter.default.openConversation(sessionId: session, messageId: info["messageId"] as? String)
        } else if repository != nil || category == OperationNotificationCategory.worktree.rawValue {
            AppDelegate.shared?.openWorktreeManagement(repositoryId: repository,
                worktreeId: info["worktreeId"] as? String ?? event?.worktreeID, worktreePath: nil,
                jobId: info["jobId"] as? String ?? event?.jobID)
        } else {
            AppDelegate.shared?.openSettings()
        }
    }
}
