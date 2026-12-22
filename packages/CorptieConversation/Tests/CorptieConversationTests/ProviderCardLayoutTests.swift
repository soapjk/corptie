import Foundation
import Testing
import CorptieClientCore
@testable import CorptieConversation

@MainActor struct ProviderCardLayoutTests {
    @Test(arguments: ["ready", "error"])
    func oldProviderSnapshotsCannotRestoreTheCardOrItsSlot(_ state: String) throws {
        let scope = ClientDetailBusinessScope(serverID: "test", ownerID: "test", principalID: "test",
            sessionID: "session:test", workerSessionID: nil, projectID: nil)
        let handle = ClientDetailBusinessRepository().entry(for: scope)
        let cards: [[String: Any]] = [
            ["id": "provider", "kind": "provider", "version": 1, "revision": "1", "loadState": state,
             "data": ["providerId": "engine", "name": "Test", "model": "Test", "reasoning": "", "switching": false, "providers": []], "actions": []],
            ["id": "summary", "kind": "chatSummary", "version": 1, "revision": "1", "loadState": "ready",
             "data": ["text": "Summary"], "actions": []],
            ["id": "references", "kind": "contextReferences", "version": 1, "revision": "1", "loadState": "ready",
             "data": ["items": [], "hasMore": false], "actions": []]
        ]
        try handle.store.receive(ClientDetailBusinessDocument.decode(JSONSerialization.data(withJSONObject: [
            "protocolVersion": 1, "catalog": "native-business-v1", "documentId": "detail", "sessionId": scope.sessionID,
            "generation": "generation", "revision": "1", "cards": cards, "order": ["provider", "summary", "references"]
        ])))
        let suite = "detail-retired-card-\(UUID())"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let key = "corptie.detail.cardKindOrder.v1"
        defaults.set(["contextReferences", "provider", "chatSummary"], forKey: key)
        let arrangement = ConversationDetailCardArrangement(defaults: defaults)
        let chat = ClientDetailContext(sessionKind: "assistantChat", workerSessionID: nil, projectID: nil)
        for context in [chat, .init(sessionKind: "projectChat", workerSessionID: nil, projectID: "p"),
                        .init(sessionKind: "worker", workerSessionID: "task", projectID: "p")] {
            let visible = ClientDetailCardPolicy.orderedCards(in: handle.store, context: context)
            #expect(arrangement.ordered(visible).map(\.id) == (context.kind == .chat ? ["references", "summary"] : ["references"]))
        }
        let visible = ClientDetailCardPolicy.orderedCards(in: handle.store, context: chat)
        arrangement.move(["summary"], before: "references", cards: visible)
        #expect(defaults.stringArray(forKey: key) == ["chatSummary", "contextReferences"])
    }
}
