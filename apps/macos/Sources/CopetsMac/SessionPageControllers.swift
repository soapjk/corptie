import Foundation
import Observation

/// Synchronous local selection authority. Selecting a row never starts I/O;
/// transports observe the committed identity afterwards.
@MainActor
@Observable
final class SessionSelectionController: ObservableObject {
    @ObservationIgnored @Published private(set) var selectedSessionID: String?
    @ObservationIgnored @Published private(set) var selectedSessionRevision: UInt64 = 0
    @ObservationIgnored private(set) var generation: UInt64 = 0

    /// SwiftUI tracks this read through BackendClient computed selectors. Keep
    /// the Combine publishers for explicit subscribers, without broadcasting
    /// selection to every observer of the shared BackendClient.
    var presentationSessionID: String? {
        access(keyPath: \.presentationSessionID)
        return selectedSessionID
    }

    @discardableResult
    func select(_ sessionID: String) -> UInt64 {
        guard selectedSessionID != sessionID else { return generation }
        generation &+= 1
        withMutation(keyPath: \.presentationSessionID) { selectedSessionID = sessionID }
        return generation
    }

    func clear() {
        guard selectedSessionID != nil else { return }
        generation &+= 1
        withMutation(keyPath: \.presentationSessionID) { selectedSessionID = nil }
    }

    /// The Session value remains in SessionIndexStore/AppStateStore. This
    /// revision only invalidates the selected surface when that one row changes.
    func notifySelectedSessionChanged(_ sessionID: String) {
        guard selectedSessionID == sessionID else { return }
        withMutation(keyPath: \.presentationSessionID) { selectedSessionRevision &+= 1 }
    }
}

/// Supplementary panel state is keyed independently from Timeline state so a
/// Usage/Workspace/Automation refresh cannot rebuild rows or the Session index.
@MainActor
final class SessionSupplementaryDataController: ObservableObject {
    struct State: Equatable {
        var isLoading = false
        var error: String?
        var revision: UInt64 = 0
    }
    @Published private(set) var selectedSessionID: String?
    @Published var selectedSessionUsage: SessionUsageResponse?
    @Published var usageLoadState: UsageLoadState = .loading
    var contextReferencesSessionID: String?
    @Published var selectedContextReferences: [SessionContextReference] = []
    @Published var isLoadingContextReferences = false
    @Published var selectedRepositoryWorktreeStatus: RepositoryWorktreeStatusResponse?
    @Published var selectedRepositoryIntegrationStatus: RepositoryIntegrationStatusResponse?
    @Published var repositoryWorktreeLoadError: String?
    @Published var isLoadingRepositoryWorktrees = false
    @Published var workspaceRecoveryStatus: WorkspaceRecoveryStatus?
    @Published var selectedScheduledTasks: [ScheduledSessionTask] = []
    @Published var isLoadingScheduledTasks = false
    private var states: [String: State] = [:]

    func select(_ sessionID: String?) { selectedSessionID = sessionID }
    func state(for sessionID: String) -> State { states[sessionID] ?? State() }
    func update(_ sessionID: String, _ transform: (inout State) -> Void) {
        var value = states[sessionID] ?? State()
        transform(&value)
        value.revision &+= 1
        states[sessionID] = value
        if selectedSessionID == sessionID { objectWillChange.send() }
    }
}

/// Command in-flight state is isolated from selection and data projections.
@MainActor
final class SessionCommandController: ObservableObject {
    // A choice or confirmation can overlap a text submission in the same session.
    @Published private(set) var sendingCounts: [String: Int] = [:]
    @Published var sendStatusMessage: String?
    @Published private(set) var sendFailures: [String: String] = [:]

    private var failedMessageIDs: [String: String] = [:]

    func setSendFailure(_ message: String?, sessionID: String, messageID: String? = nil) {
        failedMessageIDs[sessionID] = message == nil ? nil : messageID
        if sendFailures[sessionID] == message { return }
        sendFailures[sessionID] = message
    }
    func clearSendFailure(sessionID: String, messageID: String) {
        guard failedMessageIDs[sessionID] == messageID else { return }
        let previous = sendFailures[sessionID]
        setSendFailure(nil, sessionID: sessionID)
        if sendStatusMessage == previous { sendStatusMessage = nil }
    }

    func reconcileSendFailure(sessionID: String, items: [CodexThreadItem]) {
        guard let id = failedMessageIDs[sessionID],
              let item = items.first(where: { $0.type == "userMessage" && ($0.id == id || $0.clientMessageId == id) }),
              item.sourceType != "local_submission", item.sourceType != "local_acknowledgement",
              let status = item.userMessageStatus,
              ["queued", "preparing", "processing", "consumed"].contains(status) else { return }
        clearSendFailure(sessionID: sessionID, messageID: id)
    }

    @Published var scheduledTaskMutationIds = Set<String>()
    @Published var scheduledTaskError: String?
    @Published var isSwitchingModel = false
    @Published var isSwitchingReasoning = false
    @Published var connectionTransitionSessionIds = Set<String>()
    @Published var restartingSessionIds = Set<String>()
    @Published var repositoryWorktreeActionError: String?
    @Published var repositoryWorktreeActionIds = Set<String>()
    @Published var isCleaningMergedRepositoryWorktrees = false
    @Published var isIntegratingCompletedWorktrees = false
    @Published var isCreatingIntegrationConflictCorptieTask = false
    @Published var isRecoveringWorkspace = false
    @Published var isGeneratingWorktreeCommitMessage = false

    func beginSending(in sessionID: String) {
        sendingCounts[sessionID, default: 0] += 1
    }

    func endSending(in sessionID: String) {
        guard let count = sendingCounts[sessionID] else { return }
        sendingCounts[sessionID] = count == 1 ? nil : count - 1
    }

    func isSendingMessage(in sessionID: String) -> Bool {
        sendingCounts[sessionID] != nil
    }
}

/// Restart presentation is isolated from unrelated command mutations so a
/// normal send cannot invalidate or briefly replay restart UI.
@MainActor
final class SessionRestartActivityController: ObservableObject {
    @Published var activityBySessionID: [String: SessionRestartActivity] = [:]
}
