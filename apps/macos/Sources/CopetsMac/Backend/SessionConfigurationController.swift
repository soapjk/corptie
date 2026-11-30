import Foundation
import CorptieClientCore

/// Model, reasoning, and permission commands commit authoritative Session projections.
@MainActor
final class SessionConfigurationController {
    private let transport: BackendTransport
    private let commands: SessionCommandController
    private let appState: AppStateStore
    private let modelCatalog: ProviderCatalogStore
    private let currentSession: () -> TaskSession?
    private let currentModel: () -> String?
    private let currentError: () -> String?
    private let reportError: (String?) -> Void

    private var selectedSession: TaskSession? { currentSession() }
    private var selectedCurrentModel: String? { currentModel() }
    private var isSwitchingModel: Bool {
        get { commands.isSwitchingModel }
        set { commands.isSwitchingModel = newValue }
    }
    private var isSwitchingReasoning: Bool {
        get { commands.isSwitchingReasoning }
        set { commands.isSwitchingReasoning = newValue }
    }
    private var sendStatusMessage: String? {
        get { commands.sendStatusMessage }
        set { commands.sendStatusMessage = newValue }
    }
    private var lastError: String? {
        get { currentError() }
        set { reportError(newValue) }
    }

    init(transport: BackendTransport, commands: SessionCommandController, appState: AppStateStore,
         modelCatalog: ProviderCatalogStore, currentSession: @escaping () -> TaskSession?,
         currentModel: @escaping () -> String?, currentError: @escaping () -> String?,
         reportError: @escaping (String?) -> Void) {
        self.transport = transport
        self.commands = commands
        self.appState = appState
        self.modelCatalog = modelCatalog
        self.currentSession = currentSession
        self.currentModel = currentModel
        self.currentError = currentError
        self.reportError = reportError
    }

    func switchSelectedCodexModel(to model: CodexModel) {
        guard let selectedSession,
              selectedSession.canSwitchModelNow else {
            sendStatusMessage = L10n("Model switching is not available for this session.")
            return
        }

        Task {
            isSwitchingModel = true
            defer { isSwitchingModel = false }

            do {
                let command: SessionConfigurationCommandResponse = try await ClientHostSessionSetting.model(model.id).apply(to: selectedSession.id, using: transport)
                guard appState.acceptSessionConfiguration(
                    command.session,
                    requestedSessionID: selectedSession.id
                ) else {
                    throw BackendError.message(L10n("The model response did not match the current session."))
                }
                sendStatusMessage = L10nFormat("Switching model to %@", model.name)
            } catch {
                ClientFailureDiagnostics.log(error, operation: "SessionConfigurationController.switchSelectedCodexModel")
                lastError = error.localizedDescription
                sendStatusMessage = L10nFormat("Model switch failed: %@", error.localizedDescription)
            }
        }
    }

    /// Provider-neutral entry used by the shared Detail controls. The existing
    /// session configuration route owns Provider dispatch and authorization.
    func configureModel(session: TaskSession, id: String) async throws {
        guard selectedSession?.id == session.id, selectedSession?.external?.provider == session.external?.provider,
              selectedSession?.canSwitchModelNow == true, !isSwitchingModel,
              let model = modelCatalog.models(for: session.external?.provider).first(where: { $0.id == id }) else {
            throw ClientDetailConfigurationFailure.unavailable
        }
        isSwitchingModel = true
        defer { isSwitchingModel = false }
        try await configure(session: session, setting: .model(model.id))
        sendStatusMessage = L10nFormat("Switching model to %@", model.name)
    }

    func configureReasoning(session: TaskSession, level: String) async throws {
        guard selectedSession?.id == session.id, selectedSession?.external?.provider == session.external?.provider,
              selectedSession?.canSwitchReasoningNow == true, !isSwitchingReasoning,
              !level.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw ClientDetailConfigurationFailure.unavailable
        }
        let models = modelCatalog.models(for: session.external?.provider)
        let levels = SessionReasoningSelection.availableLevels(modelID: session.external?.currentModel ?? "", models: models, supportsSwitch: true)
        guard levels.contains(level) else { throw ClientDetailConfigurationFailure.unavailable }
        isSwitchingReasoning = true
        defer { isSwitchingReasoning = false }
        try await configure(session: session, setting: .reasoning(level))
        sendStatusMessage = L10nFormat("Switching reasoning to %@", reasoningLabel(level))
    }

    private func configure(session: TaskSession, setting: ClientHostSessionSetting) async throws {
        let command: SessionConfigurationCommandResponse = try await setting.apply(to: session.id, using: transport)
        guard selectedSession?.id == session.id, selectedSession?.external?.provider == session.external?.provider,
              appState.acceptSessionConfiguration(command.session, requestedSessionID: session.id) else {
            throw ClientDetailConfigurationFailure.unconfirmed("会话绑定已变化，请核对当前配置；未重发操作")
        }
    }

    func switchSelectedCodexReasoning(to reasoningLevel: String) {
        let trimmedReasoningLevel = reasoningLevel.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedReasoningLevel.isEmpty else {
            return
        }
        guard let selectedSession,
              selectedSession.canSwitchReasoningNow else {
            sendStatusMessage = L10n("Reasoning switching is not available for this session.")
            return
        }
        if let currentModelID = selectedCurrentModel,
           let currentModel = modelCatalog.codexModels.first(where: { $0.id == currentModelID }),
           let supportedLevels = currentModel.reasoningLevels,
           !supportedLevels.contains(where: {
               $0.caseInsensitiveCompare(trimmedReasoningLevel) == .orderedSame
           }) {
            sendStatusMessage = L10n("This reasoning strength is not supported by the current model.")
            return
        }

        Task {
            isSwitchingReasoning = true
            defer { isSwitchingReasoning = false }

            do {
                let command: SessionConfigurationCommandResponse = try await ClientHostSessionSetting.reasoning(trimmedReasoningLevel).apply(to: selectedSession.id, using: transport)
                guard appState.acceptSessionConfiguration(
                    command.session,
                    requestedSessionID: selectedSession.id
                ) else {
                    throw BackendError.message(L10n("The reasoning response did not match the current session."))
                }
                sendStatusMessage = L10nFormat("Switching Codex reasoning to %@", reasoningLabel(trimmedReasoningLevel))
            } catch {
                ClientFailureDiagnostics.log(error, operation: "SessionConfigurationController.switchSelectedCodexReasoning")
                lastError = error.localizedDescription
                sendStatusMessage = L10nFormat("Reasoning switch failed: %@", error.localizedDescription)
            }
        }
    }

    /// Also used before a newly created Session is selected; no navigation side effect.
    func configureComposer(session: TaskSession, setting: ClientHostSessionSetting) async throws -> TaskSession {
        let command: SessionConfigurationCommandResponse = try await setting.apply(to: session.id, using: transport)
        let result = command.session
        guard result.id == session.id else { throw BackendError.message(L10n("Session configuration mismatch.")) }
        _ = appState.acceptSessionConfiguration(result, requestedSessionID: session.id)
        return result
    }

    func updateSessionPermissions(
        session: TaskSession,
        sandbox: String,
        approvalPolicy: String
    ) async -> Bool {
        do {
            let result: SessionConfigurationCommandResponse = try await ClientHostSessionSetting.permissions(
                sandbox: sandbox, approvalPolicy: approvalPolicy).apply(to: session.id, using: transport)
            _ = appState.acceptSessionConfiguration(result.session, requestedSessionID: session.id)
            sendStatusMessage = L10n("Session permissions updated.")
            return true
        } catch {
            ClientFailureDiagnostics.log(error, operation: "SessionConfigurationController.updateSessionPermissions")
            lastError = error.localizedDescription
            sendStatusMessage = L10nFormat("Permission update failed: %@", error.localizedDescription)
            return false
        }
    }
}

@MainActor
private func reasoningLabel(_ value: String) -> String {
    switch value.lowercased() {
    case "low": L10n("Low")
    case "medium": L10n("Medium")
    case "high": L10n("High")
    case "xhigh": L10n("Extra High")
    default: value
    }
}
