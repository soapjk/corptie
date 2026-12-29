import Foundation
import Testing

@testable import CorptieMac

struct ArchivedSessionPaginationTests {
    @Test
    func archiveRequestsUseBoundedCursorPagesAndExposeProgress() throws {
        let sources = try sourceFiles()
        let backend = sources.backend

        #expect(backend.contains("URLQueryItem(name: \"limit\", value: \"50\")"))
        #expect(backend.contains("URLQueryItem(name: \"cursor\", value: cursor)"))
        #expect(backend.contains("URLQueryItem(name: \"sessionKind\", value: archivedSessionsKind.rawValue)"))
        #expect(backend.contains("while archivedSessionsKind == nil"))
        #expect(backend.contains("func loadMoreArchivedSessions() async"))
        #expect(backend.contains("func loadArchivedSession(id: String) async -> TaskSession?"))
        let base = try #require(URL(string: "http://127.0.0.1"))
        let lookup = SessionsResponse.lookupURL(baseURL: base, id: "session:archived", archived: true)
        let query = try #require(URLComponents(url: lookup, resolvingAgainstBaseURL: false)?.queryItems)
        #expect(query.contains(URLQueryItem(name: "sessionId", value: "session:archived")))
        #expect(query.contains(URLQueryItem(name: "archived", value: "true")))
        #expect(query.contains(URLQueryItem(name: "limit", value: "1")))
        #expect(sources.settings.contains("More archived sessions are available."))
        #expect(sources.settings.contains("Could not load more archived sessions"))
        #expect(sources.console.contains("More archived sessions"))
        #expect(sources.settings.contains("refreshArchivedSessions(sessionKind: .assistantChat)"))
        #expect(sources.console.contains("refreshArchivedSessions()"))
        #expect(sources.console.contains("archivedWorkerSessionList(project)"))
        #expect(sources.console.contains("loadArchivedSession(id: pendingId)"))
    }

    private func sourceFiles() throws -> (backend: String, settings: String, console: String) {
        let testFile = URL(fileURLWithPath: #filePath)
        let root = testFile.deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        return (
            try String(contentsOf: root.appendingPathComponent("Sources/CopetsMac/Backend/ArchivedSessionController.swift"), encoding: .utf8),
            try String(contentsOf: root.appendingPathComponent("Sources/CopetsMac/Settings/ArchivedSessionsSettingsTab.swift"), encoding: .utf8),
            try ["UnifiedConsoleView.swift", "Console/UnifiedConsoleOutline.swift", "Console/UnifiedConsoleWorkTaskList.swift"]
                .map { try String(contentsOf: root.appendingPathComponent("Sources/CopetsMac/\($0)"), encoding: .utf8) }
                .joined(separator: "\n")
        )
    }
}
