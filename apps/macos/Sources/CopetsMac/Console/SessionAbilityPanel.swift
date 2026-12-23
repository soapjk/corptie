import Foundation
import SwiftUI
import CorptieClientCore
import CorptieConversation

extension Notification.Name {
    static let sessionAbilitiesChanged = Notification.Name("Corptie.SessionAbilitiesChanged")
}

struct SessionAbilityPanel: View {
    let sessionID: String
    let logicalSessionID: String?
    @State private var refreshVersion = 0
    var body: some View {
        ConversationSessionAbilities(scope: sessionID, refreshKey: String(refreshVersion), read: {
            try await DesktopSessionSync.abilities(sessionID)
        }, update: { fields, requestID in
            let route = try await DesktopSessionSync.route(sessionID)
            let receipt = try await ClientInspectorAPI(transport: route.transport).command(
                sessionID: route.owner, requestID: requestID, action: "abilities.update", fields: fields)
            guard receipt.status == "completed" else {
                throw ClientServiceFailure(statusCode: 409, code: receipt.errorCode ?? "SESSION_ABILITY_OUTCOME_UNCONFIRMED")
            }
        }).id(sessionID)
        .onReceive(NotificationCenter.default.publisher(for: .sessionAbilitiesChanged)) { notification in
            guard let id = notification.object as? String, id == sessionID || id == logicalSessionID else { return }
            refreshVersion += 1
        }
    }
}

extension DesktopSessionSync {
    static func abilities(_ sessionID: String) async throws -> ClientInspectorValue {
        let route = try await route(sessionID)
        return try await ClientInspectorAPI(transport: route.transport).read(sessionID: route.owner, resource: "abilities")
    }
}
