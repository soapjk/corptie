import Foundation
import SwiftUI
import CorptieConversation
import CorptieClientCore

@MainActor
final class UnifiedSearchNavigation: ObservableObject {
    static let shared = UnifiedSearchNavigation()
    struct Target: Equatable {
        let token: UUID
        let sessionID: String
        let messageID: String
    }
    @Published private(set) var target: Target?
    @Published private(set) var matches: [UnifiedSearchHit] = []
    @Published var error: String?
    func setMatches(_ hits: [UnifiedSearchHit], sessionID: String) {
        matches = Array(hits.filter { $0.sessionId == sessionID && $0.messageId != nil }.prefix(300))
    }
    func step(_ delta: Int) {
        guard let target, let index = matches.firstIndex(where: { $0.messageId == target.messageID }),
              matches.indices.contains(index + delta), let id = matches[index + delta].messageId else { return }
        request(sessionID: target.sessionID, messageID: id)
    }
    func request(sessionID: String, messageID: String) {
        error = nil
        target = Target(token: UUID(), sessionID: sessionID, messageID: messageID)
    }
}

struct SearchMessageNavigationBar: View {
    let sessionID: String
    @ObservedObject private var navigation = UnifiedSearchNavigation.shared
    var body: some View {
        SearchMessageNavigationSurface(sessionID: sessionID, target: navigation.target,
            matches: navigation.matches, step: navigation.step)
    }
}

struct SearchMessageNavigationSurface: View {
    let sessionID: String
    let target: UnifiedSearchNavigation.Target?
    let matches: [UnifiedSearchHit]
    let step: (Int) -> Void
    private var index: Int? {
        matches.firstIndex { $0.messageId == target?.messageID }
    }
    var body: some View {
        if target?.sessionID == sessionID, let index, !matches.isEmpty {
            HStack {
                Text(L10n("Search match") + " \(index + 1)/\(matches.count)").font(.caption).foregroundStyle(.secondary)
                Button(L10n("Previous match"), systemImage: "chevron.up") { step(-1) }.buttonStyle(.corptieAction)
                    .disabled(index == 0)
                Button(L10n("Next match"), systemImage: "chevron.down") { step(1) }.buttonStyle(.corptieAction)
                    .disabled(index + 1 == matches.count)
                Spacer()
            }.controlSize(.small)
        }
    }
}

extension UnifiedConsoleView {
    func openSearchHit(_ hit: UnifiedSearchHit) async throws {
        if let sessionID = hit.sessionId, hit.kind == "session" || hit.kind == "message" {
            var session = backendClient.sessions.first(where: { $0.id == sessionID })
                ?? backendClient.archivedSessions.first(where: { $0.id == sessionID })
            if session == nil { session = await backendClient.loadArchivedSession(id: sessionID) }
            try Task.checkCancellation()
            guard let session else { throw BackendError.message(L10n("This conversation no longer exists.")) }
            isShowingWorkerArchive = isArchivedWorkerSession(session)
            selectSessionAfterHighlight(session)
            if let messageID = hit.messageId {
                UnifiedSearchNavigation.shared.request(sessionID: sessionID, messageID: messageID)
            }
            return
        }
        if hit.kind == "task" {
            let transport = try BackendTransport(endpoint: BackendEndpoint(backendClient.baseURL))
            let target = try await ClientSessionAPI(transport: transport).historicalWorkerSession(workerSessionID: hit.resourceId, paired: false)
            let owner = target.logicalSessionId
            let known = (backendClient.sessions + backendClient.archivedSessions).first {
                ($0.logicalSessionId ?? $0.external?.logicalSessionId) == owner &&
                    (target.historicalSessionId == nil || target.historicalSessionId == $0.id)
            }
            let historicalID = target.historicalSessionId ?? known?.id ?? owner
            var session = known
            if session == nil { session = await backendClient.loadArchivedSession(id: historicalID) }
            try Task.checkCancellation()
            guard let session else { throw BackendError.message(L10n("This conversation no longer exists.")) }
            guard session.id == historicalID else { throw ClientConnectionError.invalidResponse }
            if let active = session.logicalSessionId ?? session.external?.logicalSessionId, active != owner {
                throw ClientConnectionError.invalidResponse
            }
            isShowingWorkerArchive = isArchivedWorkerSession(session)
            selectSessionAfterHighlight(session)
        } else if hit.kind == "project" || hit.kind == "work" {
            let (data, response) = try await URLSession.shared.data(from: backendClient.baseURL.appending(path: "projects/\(hit.resourceId)"))
            guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw BackendError.message(L10n("This Project no longer exists.")) }
            try Task.checkCancellation()
            AppStateStore.shared.hydrate(projects: [try JSONDecoder().decode(Project.self, from: data)])
            creationFocus = .project(hit.resourceId)
            selectedCategory = .worker; selectedProjectId = hit.resourceId; selectedWorkerSessionId = nil
            backendClient.closeDetail()
        }
    }
}
