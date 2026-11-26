import Foundation
import CorptieClientCore

enum BackendResponseDecoder {
    static func sessions(from data: Data) async throws -> [TaskSession] {
        try await Task.detached(priority: .userInitiated) {
            try JSONDecoder().decode(SessionsResponse.self, from: data).sessions
        }.value
    }

    static func detail(
        from data: Data,
        threadId: String,
        authoritativeCwd: String?,
        workspacePath: String? = nil
    ) async throws -> SessionTimelineSnapshot {
        try await Task.detached(priority: .userInitiated) {
            let snapshot = try ClientDecodingDiagnostics.decode(UnifiedSessionSnapshotResponse.self, from: data,
                context: "stored-snapshot:\(threadId)").session
            return SessionTimelineSnapshot(
                id: threadId,
                title: snapshot.title,
                source: snapshot.source,
                cwd: preferredWorkspacePath(
                    authoritativePath: authoritativeCwd,
                    providerPath: snapshot.cwd,
                    workspacePath: workspacePath
                ),
                createdAt: snapshot.createdAt,
                updatedAt: snapshot.updatedAt,
                turnCount: snapshot.turnCount,
                items: snapshot.items,
                lastAgentMessageSequence: snapshot.lastAgentMessageSequence,
                hasMoreHistory: snapshot.hasMoreHistory,
                historyItemsCount: snapshot.historyItemsCount
            )
        }.value
    }

    static func preferredWorkspacePath(
        authoritativePath: String?,
        providerPath: String?,
        workspacePath: String? = nil
    ) -> String? {
        let workspace = workspacePath?.trimmingCharacters(in: .whitespacesAndNewlines)
        if let workspace, !workspace.isEmpty {
            return workspace
        }
        let saved = authoritativePath?.trimmingCharacters(in: .whitespacesAndNewlines)
        if let saved, !saved.isEmpty {
            return saved
        }
        let provider = providerPath?.trimmingCharacters(in: .whitespacesAndNewlines)
        return provider?.isEmpty == false ? provider : nil
    }

    static func streamedDetail(from data: Data) async throws -> SessionTimelineSnapshot {
        try await Task.detached(priority: .userInitiated) {
            try JSONDecoder().decode(ThreadTimelineSnapshotResponse.self, from: data).thread
        }.value
    }
}
