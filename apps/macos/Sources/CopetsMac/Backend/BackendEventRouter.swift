import Foundation
import CorptieClientCore
import UserNotifications

private struct UserDecisionNoticeEnvelope: Decodable { let payload: Payload; struct Payload: Decodable { let notice: ClientUserDecisionNotice? } }

private struct VerificationNoticeEnvelope: Decodable { let payload: Payload; struct Payload: Decodable { let notice: ClientVerificationNotice? } }

private struct AutomationClientActionEnvelope: Decodable {
    let payload: Payload
    struct Payload: Decodable {
        let sessionId: String
        let runId: String
        let title: String?
        let body: String?
    }
}

/// Decodes the single Backend event stream and routes wakes to their domain owners.
@MainActor
final class BackendEventRouter {
    struct Ports {
        let channelMessage: (TaskCollaborationFlowEvent.Envelope) -> Void
        let loadSettings: () async -> Void
        let syncNewSessionDefaults: () async -> Void
        let loadProviders: () async -> Void
        let loadAutomations: () async -> Void
        let selectedSession: () -> TaskSession?
        let loadScheduledTasks: (TaskSession) async -> Void
        let repositoryStatus: (String) -> Void
        let terminalAutomation: (AutomationTerminalNotificationEvent) -> Void
        let automationRefresh: (String?) -> Void
        let workspaceSwitched: (TaskSession) -> Void
        let workspaceSwitchFailed: (String) -> Void
        let usageEvent: (String) -> Void
        let inventoryEvent: (String) -> Void
        let timelineChanged: (String) -> Void
        let sessionCleared: (SessionReplacement) -> Void
    }

    private var recoveryGeneration = UUID()
    private var recoveryTask: Task<Void, Never>?
    private var pendingRecovery: Set<String> = []
    private let ports: Ports
    init(ports: Ports) {
        self.ports = ports
        OperationNotificationManager.shared.visibleSessionIDs = {
            guard let session = ports.selectedSession() else { return [] }
            return Set([session.id, session.external?.logicalSessionId].compactMap { $0 })
        }
    }

    func stop() {
        recoveryGeneration = UUID()
        recoveryTask?.cancel()
        recoveryTask = nil
        pendingRecovery.removeAll()
    }

    private func scheduleRecovery(_ event: String) {
        pendingRecovery.insert(event)
        guard recoveryTask == nil else { return }
        let generation = recoveryGeneration
        recoveryTask = Task { [weak self] in
            guard let self else { return }
            defer { if self.recoveryGeneration == generation { self.recoveryTask = nil } }
            while !Task.isCancelled, self.recoveryGeneration == generation, !self.pendingRecovery.isEmpty {
                let events = self.pendingRecovery
                self.pendingRecovery.removeAll()
                await AppStateSyncController.shared.refreshSnapshot()
                guard !Task.isCancelled else { return }
                if events.contains("BackendStoreReady") {
                    await self.ports.loadSettings()
                    await self.ports.syncNewSessionDefaults()
                    await self.ports.loadProviders()
                }
                guard !Task.isCancelled else { return }
                await self.ports.loadAutomations()
                if let selected = self.ports.selectedSession() {
                    await self.ports.loadScheduledTasks(selected)
                }
            }
        }
    }

    func handle(_ eventName: String, data: String) async {
        if eventName == "SessionTimelineChanged" {
            struct Envelope: Decodable {
                struct Payload: Decodable { let sessionId: String }
                let payload: Payload
            }
            if let event = try? JSONDecoder().decode(Envelope.self, from: Data(data.utf8)) {
                ports.timelineChanged(event.payload.sessionId)
            }
            return
        }
        if eventName == "MessageMemorySourcesChanged" {
            struct Envelope: Decodable { let payload: MessageMemorySourcesChanged }
            if let event = try? JSONDecoder().decode(Envelope.self, from: Data(data.utf8)) {
                NotificationCenter.default.post(name: .messageMemorySourcesChanged, object: event.payload)
            }
            return
        }
        if eventName == "SessionAbilitiesChanged", let bytes = data.data(using: .utf8),
           let envelope = try? JSONSerialization.jsonObject(with: bytes) as? [String: Any],
           let payload = envelope["payload"] as? [String: Any], let id = payload["sessionId"] as? String {
            NotificationCenter.default.post(name: .sessionAbilitiesChanged, object: id)
            return
        }
        if eventName == "WorkerSessionChanged", let bytes = data.data(using: .utf8),
           let event = try? JSONDecoder().decode(ChecklistWorkerSessionChangedEnvelope.self, from: bytes) {
            let payload = event.payload
            let entityID = payload.entity?.logicalSessionId ?? payload.entity?.logical_session_id ?? payload.entity?.id
            let target = payload.workerSessionId ?? payload.logicalSessionId ?? entityID
            if let target {
                NotificationCenter.default.post(name: .executionChecklistAssignmentChanged, object: target)
                UnifiedCreationProgressEvents.publish(workerSessionID: target, action: payload.action)
            }
            let parent = payload.parentWorkerSessionId ?? payload.parentLogicalSessionId
            let entityParent = payload.entity?.parentWorkerSessionId ?? payload.entity?.parentLogicalSessionId
            let rowParent = payload.entity?.parent_logical_session_id ?? payload.entity?.parent_worker_session_id
            if let parentID = parent ?? entityParent ?? rowParent, parentID != target {
                NotificationCenter.default.post(name: .executionChecklistAssignmentChanged, object: parentID)
            }
        }
        if eventName == "ExecutionChecklistChanged" {
            if let bytes = data.data(using: .utf8),
               let event = try? JSONDecoder().decode(ExecutionChecklistChangedEnvelope.self, from: bytes) {
                let owner = event.payload.logicalSessionId ?? event.payload.checklist?.logicalSessionId
                let worker = event.payload.workerSessionId ?? event.payload.checklist?.workerSessionId
                guard let target = owner ?? worker, !target.isEmpty else { return }
                var info: [AnyHashable: Any] = [:]
                if var plan = event.payload.checklist {
                    guard plan.logicalSessionId == nil || plan.logicalSessionId == owner else { return }
                    plan.logicalSessionId = owner
                    info["checklist"] = plan
                }
                NotificationCenter.default.post(name: .executionChecklistChanged, object: target, userInfo: info)
            }
            return
        }
        if eventName == "WorktreeGitOperationChanged" {
            struct BranchEvent: Decodable {
                struct Payload: Decodable { let repositoryId: String }
                let payload: Payload
            }
            if let event = try? JSONDecoder().decode(BranchEvent.self, from: Data(data.utf8)) {
                Task { await WorktreeManagementClient.shared.receiveBranchChange(repositoryID: event.payload.repositoryId) }
            }
            return
        }
        if eventName == "WorktreeIntegrationJobChanged" {
            if !(await WorktreeManagementClient.shared.receiveJobEvent(data)) {
                OperationNotificationManager.shared.observe(data: data)
            }
            return
        }
        if eventName == "EventReplayRequired" || eventName == "BackendStoreReady" {
            NotificationCenter.default.post(name: .messageMemorySourcesNeedRefresh, object: nil)
            OperationNotificationManager.shared.recoverJobs()
            Task { await WorktreeManagementClient.shared.recoverAfterEventGap() }
        }
        if eventName == "SessionChannelMessageSent", let bytes = data.data(using: .utf8),
           let envelope = try? JSONDecoder().decode(TaskCollaborationFlowEvent.Envelope.self, from: bytes) {
            ports.channelMessage(envelope)
        }
        if eventName == "BackendStoreReady" || eventName == "EventReplayRequired" {
            scheduleRecovery(eventName)
            return
        }
        if eventName == "RepositoryWorkspaceChanged"
            || eventName == "RepositoryWorktreeIntegrationStarted"
            || eventName == "RepositoryWorktreeIntegrationCompleted"
            || eventName == "ProjectWorkspaceChanged"
            || eventName == "ProjectWorktreeIntegrationStarted"
            || eventName == "ProjectWorktreeIntegrationCompleted" {
            ports.repositoryStatus(data)
            return
        }
        if eventName == "AutomationSessionActivationRequested" {
            // Background activation must never mutate foreground navigation.
            // The queued message wakes the Session; only an explicit user
            // action (for example clicking its notification) may open it.
            return
        }
        if eventName == "ChildTaskDiscardConfirmationRequested" || eventName == "ChildTaskAttentionRequired" {
            if let bytes = data.data(using: .utf8), let value = try? JSONDecoder().decode(UserDecisionNoticeEnvelope.self, from: bytes),
               let notice = value.payload.notice { OperationNotificationManager.shared.receive(notice) }
            return
        }
        if eventName == "VerificationBudgetChanged" {
            if let bytes = data.data(using: .utf8), let value = try? JSONDecoder().decode(VerificationNoticeEnvelope.self, from: bytes),
               let event = value.payload.notice?.notification { OperationNotificationManager.shared.complete(event) }
            return
        }
        if eventName == "AutomationLocalNotificationRequested" {
            guard let payload = data.data(using: .utf8),
                  let event = try? JSONDecoder().decode(AutomationClientActionEnvelope.self, from: payload),
                  let center = SystemNotificationCenter.currentIfAvailable() else { return }
            let content = UNMutableNotificationContent()
            content.title = event.payload.title ?? L10n("Corptie Automation")
            content.body = event.payload.body ?? L10n("Automation completed.")
            content.userInfo = ["sessionId": event.payload.sessionId]
            try? await center.add(UNNotificationRequest(
                identifier: "automation:\(event.payload.runId)",
                content: content,
                trigger: nil
            ))
            return
        }
        if ScheduledSessionEventMapping.authoritativeEventNames.contains(eventName) {
            if ScheduledSessionEventMapping.terminalNotificationEventNames.contains(eventName),
               let event = AutomationTerminalNotificationEvent.decode(eventName: eventName, data: data) {
                ports.terminalAutomation(event)
            }
            let payload = data.data(using: .utf8)
            ports.automationRefresh(payload.flatMap(ScheduledSessionEventMapping.sessionId))
            // Timeline projection and its revision event are emitted by the
            // backend mutation; selected state never pulls detail here.
            return
        }
        if eventName == "SessionWorkspaceSwitched" {
            if let payload = data.data(using: .utf8),
               let event = try? JSONDecoder().decode(SessionWorkspaceSwitchedEventEnvelope.self, from: payload) {
                ports.workspaceSwitched(event.payload.session)
            }
            if let selectedSession = ports.selectedSession() { await ports.loadScheduledTasks(selectedSession) }
            ports.repositoryStatus(data)
            return
        }
        if eventName == "SessionWorkspaceSwitchFailed" {
            if let payload = data.data(using: .utf8),
               let event = try? JSONDecoder().decode(SessionTransitionEventEnvelope.self, from: payload),
               let sessionId = event.payload.sessionId {
                ports.workspaceSwitchFailed(sessionId)
            }
            return
        }
        if eventName == "ProviderSwitchPending" {
            return
        }
        if eventName == "ProviderSwitched" {
            return
        }
        if eventName == "ProviderSessionChanged" {
            return
        }
        if eventName == "SessionUsageUpdated" {
            ports.usageEvent(data)
            return
        }
        if eventName == "WorkspaceInventoryChanged" {
            ports.inventoryEvent(data)
            return
        }
        if eventName == "SessionCleared" {
            if let payload = data.data(using: .utf8),
               let event = try? JSONDecoder().decode(SessionClearedEventEnvelope.self, from: payload) {
                ports.sessionCleared(event.payload)
                return
            }
            return
        }
    }
}

private struct ExecutionChecklistChangedEnvelope: Decodable {
    let payload: Payload
    struct Payload: Decodable {
        let logicalSessionId: String?
        let workerSessionId: String?
        let checklist: ConversationExecutionPlan?
    }
}

private struct ChecklistWorkerSessionChangedEnvelope: Decodable {
    let payload: Payload
    struct Payload: Decodable {
        let logicalSessionId: String?
        let parentLogicalSessionId: String?
        let parentWorkerSessionId: String?
        let workerSessionId: String?
        let action: String?
        let entity: Entity?
    }
    struct Entity: Decodable {
        let id: String?
        let logicalSessionId: String?
        let logical_session_id: String?
        let parentLogicalSessionId: String?
        let parentWorkerSessionId: String?
        let parent_logical_session_id: String?
        let parent_worker_session_id: String?
    }
}
