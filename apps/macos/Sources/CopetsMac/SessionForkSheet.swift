import SwiftUI
import CorptieClientCore
import CorptieConversation

struct SessionForkResponse: Decodable {
    let session: TaskSession
    let workerSessionId: String?
    let sourceSessionId: String
    let sourceItemId: String
    let schemaVersion: Int
}

struct SessionForkSheet: View {
    let selection: SessionForkSelection
    @ObservedObject var backendClient: BackendClient

    var body: some View {
        ConversationForkSheet(selection: selection, localize: { L10n($0) }, load: backendClient.previewSessionFork) {
            selection, requestID, sourceBindingID, title, priority in
            do {
                let result = try await backendClient.createSessionFork(selection, requestID: requestID,
                    sourceBindingID: sourceBindingID, title: title,
                    priority: priority)
                backendClient.acceptCreatedSession(result.session, selectImmediately: false)
                OperationNotificationManager.shared.complete(.init(category: .environment, outcome: .succeeded,
                    name: "Session fork", summary: title, sessionID: result.session.id))
            } catch {
                OperationNotificationManager.shared.complete(.init(category: .environment,
                    outcome: OperationNotificationOutcome.errorOutcome(error),
                    name: "Session fork", summary: error.localizedDescription))
            }
        }
    }
}
