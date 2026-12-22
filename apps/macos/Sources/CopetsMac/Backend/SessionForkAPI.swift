import CorptieClientCore
import Foundation

@MainActor
struct SessionForkAPI {
    let sdk: ClientSessionForkAPI

    func previewSessionFork(_ selection: SessionForkSelection) async throws -> SessionForkPreview {
        try await sdk.preview(selection)
    }

    func createSessionFork(_ selection: SessionForkSelection, requestID: String, sourceBindingID: String,
                           title: String, priority: String) async throws -> SessionForkResponse {
        let result = try await sdk.create(selection, requestID: requestID, sourceBindingID: sourceBindingID,
                                          title: title, priority: priority, returning: SessionForkResponse.self)
        guard result.schemaVersion == 1, result.sourceSessionId == selection.sessionID,
              result.sourceItemId == selection.itemID, result.session.id != selection.sessionID,
              result.workerSessionId == result.session.workerSessionId, !result.session.isCoordinationShadow,
              result.session.parentLogicalSessionId == nil else { throw ClientConnectionError.invalidResponse }
        return result
    }

}
