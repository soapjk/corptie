import CorptieClientCore
import Foundation

@MainActor
final class SessionChoiceController {
    private let commands: SessionCommandController
    private let selectedSession: () -> TaskSession?
    private let cachedDetail: (String) -> SessionTimelineSnapshot?
    private let sendText: (String, TaskSession, Bool) -> Void
    private let markChoiceHandled: (String, String) -> Void
    private let reportError: (String) -> Void

    init(
        commands: SessionCommandController,
        selectedSession: @escaping () -> TaskSession?,
        cachedDetail: @escaping (String) -> SessionTimelineSnapshot?,
        sendText: @escaping (String, TaskSession, Bool) -> Void,
        markChoiceHandled: @escaping (String, String) -> Void,
        reportError: @escaping (String) -> Void
    ) {
        self.commands = commands
        self.selectedSession = selectedSession
        self.cachedDetail = cachedDetail
        self.sendText = sendText
        self.markChoiceHandled = markChoiceHandled
        self.reportError = reportError
    }

    func respondToCodexApproval(option: CodexApprovalOption, to session: TaskSession) {
        // Kept as a named entry point for call sites that have no item id, but
        // the submission itself is the same one every decision request uses.
        Task { await submitChoice(option: option, choiceId: nil, in: session) }
    }

    func respondToUserInput(sessionID: String, itemID: String,
                            answers: [String: [String]], action: String = "submit") async throws {
        let route = try await DesktopSessionSync.route(sessionID)
        _ = try await ClientSessionAPI(transport: route.transport).respondToUserInput(
            sessionId: route.owner, itemId: itemID, answers: answers, action: action)
    }

    func respondToApproval(sessionID: String, itemID: String, optionID: String) async throws {
        let route = try await DesktopSessionSync.route(sessionID)
        _ = try await ClientSessionAPI(transport: route.transport).respondToApproval(
            sessionId: route.owner, itemId: itemID, optionId: optionID)
        if selectedSession()?.id == sessionID { markChoiceHandled(itemID, optionID) }
    }

    func respondToSuggestedOption(_ option: CodexApprovalOption, in session: TaskSession) {
        Task {
            let detail = cachedDetail(session.id)
            if let choiceId = SuggestedOptionRouting.pendingChoiceId(
                for: option.id, items: detail?.items ?? []
            ) {
                await submitChoice(option: option, choiceId: choiceId, in: session)
            } else {
                sendText(option.label, session, selectedSession()?.id == session.id)
            }
        }
    }

    private func submitChoice(option: CodexApprovalOption, choiceId: String?, in session: TaskSession) async {
        commands.beginSending(in: session.id)
        commands.sendStatusMessage = L10n("Selecting option...")
        defer { commands.endSending(in: session.id) }
        do {
            guard let item = choiceId ?? SuggestedOptionRouting.pendingChoiceId(
                for: option.id, items: cachedDetail(session.id)?.items ?? []) else {
                throw BackendError.message("这项审批已失效，请查看最新请求。")
            }
            try await respondToApproval(sessionID: session.id, itemID: item, optionID: option.id)
            commands.sendStatusMessage = L10nFormat("Selected %@", option.label)
        } catch {
            ClientFailureDiagnostics.log(error, operation: "SessionChoiceController." + #function)
            reportError(error.localizedDescription)
            commands.sendStatusMessage = L10nFormat("Choice failed: %@", error.localizedDescription)
        }
    }
}
