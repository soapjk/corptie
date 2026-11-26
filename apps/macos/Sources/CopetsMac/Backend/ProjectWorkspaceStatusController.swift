import Foundation

/// Owns Workspace status requests, their stale-response sequence and refresh tasks.
/// The existing supplementary controller remains the sole published state owner.
@MainActor
final class RepositoryWorkspaceStatusController {
    private let baseURL: URL
    private let urlSession: URLSession
    private let state: SessionSupplementaryDataController
    private let selectedSession: () -> TaskSession?
    private let repositoryID: (TaskSession) -> String?
    private let suppressBackgroundPolling: () -> Bool
    private let errorMessage: (Data) -> String?
    private var repositoryStatusRefreshTask: Task<Void, Never>?
    private var repositoryStatusEventRefreshTask: Task<Void, Never>?
    private var repositoryStatusRequestSequence = 0
    private var lastEventRefreshAt: Date?
    private static let eventRefreshMinimumInterval: TimeInterval = 2.0

    init(
        baseURL: URL, urlSession: URLSession = .shared,
        state: SessionSupplementaryDataController,
        selectedSession: @escaping () -> TaskSession?,
        repositoryID: @escaping (TaskSession) -> String?,
        suppressBackgroundPolling: @escaping () -> Bool,
        errorMessage: @escaping (Data) -> String?
    ) {
        self.baseURL = baseURL
        self.urlSession = urlSession
        self.state = state
        self.selectedSession = selectedSession
        self.repositoryID = repositoryID
        self.suppressBackgroundPolling = suppressBackgroundPolling
        self.errorMessage = errorMessage
    }

    func invalidateRequests() {
        repositoryStatusRequestSequence &+= 1
    }

    func stopRefreshing() {
        repositoryStatusRefreshTask?.cancel()
        repositoryStatusRefreshTask = nil
        repositoryStatusEventRefreshTask?.cancel()
        repositoryStatusEventRefreshTask = nil
        lastEventRefreshAt = nil
    }

    func startRepositoryStatusFallbackRefresh(
        for session: TaskSession,
        refreshImmediately: Bool
    ) {
        repositoryStatusRefreshTask?.cancel()
        guard !suppressBackgroundPolling() else {
            repositoryStatusRefreshTask = nil
            return
        }
        repositoryStatusRefreshTask = Task { [weak self] in
            if refreshImmediately { await self?.loadWorkspaceStatus(for: session) }
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(60))
                guard !Task.isCancelled else { return }
                await self?.loadWorkspaceStatus(for: session)
            }
        }
    }

    func loadWorkspaceStatus(for session: TaskSession) async {
        if repositoryID(session) != nil {
            await loadRepositoryWorktreeStatus(for: session)
        } else {
            await loadWorkspaceRecoveryStatus(for: session)
        }
    }

    func scheduleSelectedRepositoryStatusEventRefresh(data: String) {
        guard let session = selectedSession() else { return }
        if let eventRepositoryId = Self.repositoryId(fromEventData: data),
           eventRepositoryId != repositoryID(session) {
            return
        }
        // ProjectWorkspaceChanged bursts (startup replay, batched git events)
        // used to start one full worktree scan per event. Coalesce them: wait
        // out the minimum interval since the last event-driven refresh, so a
        // burst collapses into a single request. The 60s fallback and git-write
        // events still refresh in time; session selection is never delayed.
        let now = Date()
        if let last = lastEventRefreshAt,
           now.timeIntervalSince(last) < Self.eventRefreshMinimumInterval {
            let remaining = Self.eventRefreshMinimumInterval - now.timeIntervalSince(last)
            repositoryStatusEventRefreshTask?.cancel()
            repositoryStatusEventRefreshTask = Task { [weak self] in
                try? await Task.sleep(for: .seconds(remaining))
                guard !Task.isCancelled, self?.selectedSession()?.id == session.id else { return }
                await self?.performEventRefresh(for: session)
            }
            return
        }
        repositoryStatusEventRefreshTask?.cancel()
        repositoryStatusEventRefreshTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(100))
            guard !Task.isCancelled, self?.selectedSession()?.id == session.id else { return }
            await self?.performEventRefresh(for: session)
        }
    }

    private func performEventRefresh(for session: TaskSession) async {
        lastEventRefreshAt = Date()
        await loadRepositoryWorktreeStatus(for: session)
    }

    nonisolated private static func repositoryId(fromEventData data: String) -> String? {
        guard let bytes = data.data(using: .utf8),
              let envelope = try? JSONSerialization.jsonObject(with: bytes) as? [String: Any],
              let payload = envelope["payload"] as? [String: Any] else { return nil }
        return payload["repositoryId"] as? String
            ?? (payload["run"] as? [String: Any])?["repositoryId"] as? String
            ?? payload["projectId"] as? String
    }


    func loadRepositoryWorktreeStatus(for session: TaskSession) async {
        guard selectedSession()?.id == session.id else { return }
        repositoryStatusRequestSequence &+= 1
        let requestSequence = repositoryStatusRequestSequence
        if state.selectedRepositoryWorktreeStatus == nil {
            state.repositoryWorktreeLoadError = nil
        }
        do {
            let url: URL
            if let repositoryId = repositoryID(session) {
                let base = baseURL.appending(path: "repositories/\(repositoryId)/workspaces")
                if let activeWorkspaceId = session.external?.workspace?.id,
                   !activeWorkspaceId.isEmpty,
                   var components = URLComponents(url: base, resolvingAgainstBaseURL: false) {
                    components.queryItems = [
                        URLQueryItem(name: "activeWorkspaceId", value: activeWorkspaceId)
                    ]
                    url = components.url ?? base
                } else {
                    url = base
                }
            } else {
                url = baseURL.appending(path: "sessions/\(session.id)/repository-worktrees")
            }
            let (data, response) = try await urlSession.data(from: url)
            guard let httpResponse = response as? HTTPURLResponse,
                  httpResponse.statusCode == 200 else {
                if selectedSession()?.id == session.id,
                   requestSequence == repositoryStatusRequestSequence {
                    state.repositoryWorktreeLoadError = errorMessage(data)
                        ?? L10n("Could not load repository worktrees")
                }
                await loadWorkspaceRecoveryStatus(for: session)
                return
            }
            let status = try JSONDecoder().decode(RepositoryWorktreeStatusResponse.self, from: data)
            guard selectedSession()?.id == session.id,
                  requestSequence == repositoryStatusRequestSequence else { return }
            state.selectedRepositoryWorktreeStatus = status
            state.repositoryWorktreeLoadError = nil
            state.workspaceRecoveryStatus = nil
            await loadRepositoryIntegrationStatus(for: session, repositoryId: status.repository.repositoryId)
        } catch {
            if selectedSession()?.id == session.id,
               requestSequence == repositoryStatusRequestSequence {
                state.repositoryWorktreeLoadError = error.localizedDescription
            }
            await loadWorkspaceRecoveryStatus(for: session)
        }
    }

    private func loadRepositoryIntegrationStatus(for session: TaskSession, repositoryId: String) async {
        guard selectedSession()?.id == session.id,
              let projectId = session.projectId?.trimmingCharacters(in: .whitespacesAndNewlines),
              !projectId.isEmpty else {
            state.selectedRepositoryIntegrationStatus = nil
            return
        }
        do {
            let url = baseURL.appending(
                path: "repositories/\(repositoryId)/projects/\(projectId)/integrations"
            )
            let (data, response) = try await urlSession.data(from: url)
            guard let httpResponse = response as? HTTPURLResponse,
                  (200..<300).contains(httpResponse.statusCode) else {
                state.selectedRepositoryIntegrationStatus = nil
                return
            }
            let result = try JSONDecoder().decode(RepositoryIntegrationStatusResponse.self, from: data)
            guard selectedSession()?.id == session.id else { return }
            state.selectedRepositoryIntegrationStatus = result
        } catch {
            state.selectedRepositoryIntegrationStatus = nil
        }
    }


    func loadWorkspaceRecoveryStatus(for session: TaskSession) async {
        guard selectedSession()?.id == session.id else { return }
        do {
            let url = baseURL.appending(path: "sessions/\(session.id)/workspace/recovery")
            let (data, response) = try await urlSession.data(from: url)
            guard let httpResponse = response as? HTTPURLResponse,
                  httpResponse.statusCode == 200 else { return }
            let status = try JSONDecoder().decode(WorkspaceRecoveryStatus.self, from: data)
            guard selectedSession()?.id == session.id else { return }
            state.workspaceRecoveryStatus = status.orphaned ? status : nil
        } catch {
            // Recovery is supplementary and must not hide the existing session history.
        }
    }
}
