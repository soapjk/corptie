import CorptieClientCore
import Foundation

@MainActor
protocol SessionUsageServing: AnyObject {
    func cached(for sessionID: String) -> SessionUsageResponse?
    func remember(_ usage: SessionUsageResponse, for sessionID: String)
    func fetch(for sessionID: String) async throws -> SessionUsageResponse?
    func fetchFreshAccount(for sessionID: String) async throws -> SessionUsageResponse?
    func applyingEvent(_ data: String, sessionID: String?, current: SessionUsageResponse?) -> SessionUsageResponse?
}

/// Usage transport and per-Session cache; refresh coordination is separate.
@MainActor
final class SessionUsageClient: SessionUsageServing {
    private let api: ClientHostUsageAPI
    private var cachedUsage: [String: SessionUsageResponse] = [:]

    init(baseURL: URL, urlSession: URLSession = .shared) {
        api = ClientHostUsageAPI(baseURL: baseURL, urlSession: urlSession)
    }

    func cached(for sessionID: String) -> SessionUsageResponse? {
        cachedUsage[sessionID]
    }

    func remember(_ usage: SessionUsageResponse, for sessionID: String) {
        cachedUsage[sessionID] = usage
    }

    func fetch(for sessionID: String) async throws -> SessionUsageResponse? {
        try await fetch(for: sessionID, requireFreshAccount: false)
    }

    func fetchFreshAccount(for sessionID: String) async throws -> SessionUsageResponse? {
        try await fetch(for: sessionID, requireFreshAccount: true)
    }

    private func fetch(for sessionID: String, requireFreshAccount: Bool) async throws -> SessionUsageResponse? {
        if ClientWorkspaceScope.isScoped(sessionID) {
            let route = try DesktopSessionSync.workspace(sessionID)
            let usage = try await ClientSessionAPI(transport: route.transport)
                .usage(sessionId: route.owner, freshAccount: requireFreshAccount)
            guard let session = AppStateStore.shared.session(sessionID),
                  try AppStateStore.shared.deviceProjects.route(for: sessionID) === route.transport,
                  usage.sessionId == route.owner || session.workspaceSessionID == nil || usage.sessionId == session.workspaceSessionID
            else { throw ClientConnectionError.invalidResponse }
            return usage.hostSessionUsage
        }
        return try await api.usage(sessionID: sessionID, requireFreshAccount: requireFreshAccount)
    }

    func applyingEvent(
        _ data: String, sessionID: String?, current: SessionUsageResponse?
    ) -> SessionUsageResponse? {
        guard let payload = data.data(using: .utf8),
              let event = try? JSONDecoder().decode(SessionUsageEventEnvelope.self, from: payload),
              sessionID == event.payload.sessionId,
              let current,
              event.payload.providerId == current.account.provider,
              event.payload.model == current.account.model else { return nil }
        let usage = SessionUsageResponse(
            account: current.account, context: event.payload.context,
            accountFresh: current.accountFresh,
            accountLoadFailed: current.accountLoadFailed,
            contextLoadFailed: false,
            resetForecast: current.resetForecast
        )
        remember(usage, for: event.payload.sessionId)
        return usage
    }
}
