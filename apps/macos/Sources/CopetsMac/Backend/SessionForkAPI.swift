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
        try await sdk.create(selection, requestID: requestID, sourceBindingID: sourceBindingID,
                               title: title, priority: priority, returning: SessionForkResponse.self)
    }

}
