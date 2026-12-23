import CorptieClientCore
import Foundation

extension BackendClient {
    /// UI identifiers are device-scoped. Only the logical owner goes on the wire.
    private func composerRoute(_ session: TaskSession) async throws -> (transport: BackendTransport, owner: String) {
        let id = ClientWorkspaceScope.isScoped(session.id) ? session.id : try DesktopSessionSync.owner(of: session)
        return try await DesktopSessionSync.route(id, directory: appState.deviceProjects)
    }

    private func currentConfiguration(_ session: TaskSession, transport: BackendTransport) throws -> TaskSession {
        guard let current = appState.session(session.id), current.archived != true,
              current.workspaceSessionID == session.workspaceSessionID,
              current.logicalSessionId == session.logicalSessionId,
              current.external?.provider == session.external?.provider,
              current.configurationVersion == session.configurationVersion else {
            throw ClientServiceFailure(statusCode: 409, code: "STALE_SESSION_ROUTE", message: "会话已切换，请核对当前配置")
        }
        if transport.workspaceScope != nil {
            guard try appState.deviceProjects.route(for: session.id) === transport else {
                throw ClientConnectionError.invalidCredential
            }
        }
        return current
    }

    func configureComposer(session: TaskSession, setting: ClientHostSessionSetting) async throws -> TaskSession {
        let route = try await composerRoute(session)
        let api = ClientSessionAPI(transport: route.transport)
        let before = try currentConfiguration(session, transport: route.transport)
        guard let external = before.external, let version = before.configurationVersion else {
            throw ClientServiceFailure(statusCode: 409, code: "SESSION_OWNERSHIP_UPGRADE_REQUIRED",
                                       message: "主机未提供会话路由版本，请更新主机后重试。")
        }
        let resolved = try before.configurationSessionID()
        var current: TaskSession
        if case let .permissions(sandbox, policy) = setting {
            guard before.actions?.updatePermissions?.available == true else {
                throw ClientServiceFailure(statusCode: 409, code: before.actions?.updatePermissions?.reason ?? "CAPABILITY_UNSUPPORTED")
            }
            do {
                try await api.setSessionPermissions(.init(sandbox: sandbox, approval: policy),
                    owner: route.owner, sessionID: resolved, version: version,
                    expectedSandbox: session.external?.sandbox, expectedApprovalPolicy: session.external?.approvalPolicy)
            } catch {
                // A lost reply can follow a committed change. Reconcile without resending.
                _ = try? await loadWorkspaceConfiguration(session: before, route: route)
                if (error as? ClientServiceFailure)?.code == "SESSION_PERMISSIONS_CHANGED" {
                    throw ClientDetailConfigurationFailure.unconfirmed(L10n("权限已在其他设备上更改，请重新选择。"))
                }
                throw error
            }
            current = try currentConfiguration(session, transport: route.transport)
            guard current.external?.sandbox == external.sandbox && current.external?.approvalPolicy == external.approvalPolicy
                || current.external?.sandbox == sandbox && current.external?.approvalPolicy == policy else {
                throw ClientDetailConfigurationFailure.unconfirmed(L10n("权限已在其他设备上更改，请重新选择。"))
            }
            current.external?.sandbox = sandbox
            current.external?.approvalPolicy = policy
        } else {
            let result = try await api.workspaceComposer(owner: route.owner, sessionID: resolved,
                provider: external.provider, version: version, setting: setting)
            current = try currentConfiguration(session, transport: route.transport)
            current.external?.currentModel = result.currentModel
            current.external?.currentReasoningLevel = result.currentReasoningLevel
            current.external?.currentServiceTier = result.currentServiceTier
        }
        if route.transport.workspaceScope != nil {
            appState.deviceProjects.accept(current)
            if external.currentModel != current.external?.currentModel { refreshWorkspaceUsageIfSelected(session.id) }
        } else if !appState.acceptSessionConfiguration(current, requestedSessionID: session.id) {
            throw ClientDetailConfigurationFailure.unconfirmed("会话绑定已变化，请核对当前配置；未重发操作")
        }
        return current
    }

    @discardableResult
    func switchComposerProvider(session: TaskSession, to providerId: String, selectingModel: Bool = false) async -> ComposerProviderSwitchResult {
        do {
            let route = try await composerRoute(session)
            var current = try currentConfiguration(session, transport: route.transport)
            let api = ClientSessionAPI(transport: route.transport)
            for attempt in 0...1 {
                guard let version = current.configurationVersion, current.external?.providerSwitchInFlight != true,
                      current.canSwitchProviderNow, !providerId.isEmpty, providerId != current.external?.provider
                else { throw ClientConnectionError.invalidResponse }
                let status: ClientSessionAPI.ProviderSwitchStatus
                do {
                    status = try await api.switchWorkspaceProvider(owner: route.owner,
                        sessionID: current.configurationSessionID(), version: version, to: providerId)
                } catch let failure as ClientServiceFailure where failure.code == "STALE_SESSION_ROUTE" && attempt == 0 {
                    // The host explicitly rejected this write. Reconcile the same owner once.
                    let latest = try await loadWorkspaceConfiguration(session: current, route: route)
                    guard latest.configurationVersion != version else { throw failure }
                    if latest.external?.provider == providerId { return .committed }
                    current = latest
                    continue
                }
                if status == .waitingForTurn {
                    var waiting = try currentConfiguration(current, transport: route.transport)
                    waiting.external?.providerSwitchInFlight = true
                    if route.transport.workspaceScope != nil { appState.deviceProjects.accept(waiting) }
                    else { appState.acceptSessionWorkspaceTransition(waiting) }
                    sendStatusMessage = L10n("当前回复完成后切换 Provider")
                    return .queued
                }
                let updated = try await loadWorkspaceConfiguration(session: current, route: route)
                guard updated.external?.provider == providerId, (updated.configurationVersion ?? 0) > version else {
                    throw ClientConnectionError.invalidResponse
                }
                if !selectingModel && route.transport.workspaceScope != nil { refreshWorkspaceUsageIfSelected(session.id) }
                sendStatusMessage = L10n("Provider 已切换")
                return .committed
            }
            throw ClientConnectionError.invalidResponse
        } catch {
            lastError = ProjectAccessIssue(error)?.message ?? error.localizedDescription
            return .failed
        }
    }
}

private extension TaskSession {
    var configurationVersion: Int? { external?.routingVersion ?? routingVersion }

    func configurationSessionID() throws -> String {
        guard ClientWorkspaceScope.isScoped(id) else { return id }
        guard let workspaceSessionID else { throw ClientConnectionError.invalidResponse }
        return workspaceSessionID
    }
}
