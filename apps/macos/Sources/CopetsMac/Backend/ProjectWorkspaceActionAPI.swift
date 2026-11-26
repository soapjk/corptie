import Foundation
import CorptieClientCore

@MainActor
struct RepositoryWorkspaceActionAPI {
    let baseURL: URL
    let urlSession: URLSession
    let errorMessage: (Data) -> String?

    func recover(sessionID: String, action: String, targetWorktreeID: String?) async throws {
        var body: [String: Any] = ["action": action]
        if let targetWorktreeID { body["targetWorktreeId"] = targetWorktreeID }
        _ = try await post(
            path: "sessions/\(sessionID)/workspace/recovery", body: body,
            fallback: L10n("Workspace recovery failed.")
        )
    }

    func serviceAction(repositoryID: String, action: String, body: [String: Any] = [:], fallback: String) async throws {
        _ = try await post(
            path: "repositories/\(repositoryID)/development-service/actions/\(action)",
            body: body, fallback: fallback
        )
    }

    func deleteMergedWorktree(repositoryID: String, worktreeID: String) async throws {
        _ = try await post(
            path: "repositories/\(repositoryID)/workspaces/\(worktreeID)/actions/delete",
            body: ["deleteBranch": true], fallback: L10n("Worktree action failed.")
        )
    }

    func worktreeAction(
        sessionID: String, repositoryID: String?, worktreeID: String,
        action: String, body: [String: Any]
    ) async throws -> RepositoryWorktreeActionResponse? {
        let path: String
        if action == "restart", let repositoryID {
            path = "repositories/\(repositoryID)/workspaces/\(worktreeID)/actions/restart"
        } else {
            path = "sessions/\(sessionID)/repository-worktrees/\(worktreeID)/\(action)"
        }
        let data = try await post(path: path, body: body, fallback: L10n("Worktree action failed."))
        return try? JSONDecoder().decode(RepositoryWorktreeActionResponse.self, from: data)
    }

    /// Unresolved Git effects on this Session's repository (the fence behind
    /// WORKSPACE_EFFECT_OUTCOME_UNKNOWN). Reuses the shared ClientCore DTO.
    func gitEffects(sessionID: String, worktreeID: String) async throws -> [ClientGitWorkspaceEffect] {
        struct Envelope: Decodable { let effects: [ClientGitWorkspaceEffect] }
        let data = try await post(
            path: "sessions/\(sessionID)/repository-worktrees/\(worktreeID)/git-effects",
            body: ["worktreeId": worktreeID], fallback: L10n("Could not inspect Git operations."))
        return (try? JSONDecoder().decode(Envelope.self, from: data).effects) ?? []
    }

    func resolveGitEffect(sessionID: String, worktreeID: String, effectID: String,
                          decision: String, reason: String?) async throws -> [ClientGitWorkspaceEffect] {
        struct Envelope: Decodable { let effects: [ClientGitWorkspaceEffect] }
        let data = try await post(
            path: "sessions/\(sessionID)/repository-worktrees/\(worktreeID)/git-effect-resolve",
            body: ["worktreeId": worktreeID, "effectId": effectID, "decision": decision, "reason": reason as Any],
            fallback: L10n("Could not resolve the Git operation."))
        return (try? JSONDecoder().decode(Envelope.self, from: data).effects) ?? []
    }

    private func post(path: String, body: [String: Any], fallback: String) async throws -> Data {
        var request = URLRequest(url: baseURL.appending(path: path))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        let (data, response) = try await urlSession.data(for: request)
        guard let response = response as? HTTPURLResponse,
              (200..<300).contains(response.statusCode) else {
            let parsed = BackendClient.errorCodeAndMessage(from: data)
            if let code = parsed.code, !code.isEmpty {
                throw BackendError.coded(code: code, message: parsed.message ?? fallback)
            }
            throw BackendError.message(errorMessage(data) ?? fallback)
        }
        return data
    }
}
