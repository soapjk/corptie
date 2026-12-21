import Foundation
import Testing
import CorptieClientCore
@testable import CorptieMobileState

@MainActor
struct PadCloudSignInTests {
    @Test func overlappingLoginCannotReplaceExistingConnection() async {
        let connection = PadConnection()
        let state = connection.cloudAccountState
        connection.busy = true
        await #expect(throws: CloudEmailError.busy) {
            try await connection.signInCloud(email: "fixture@example.test", password: "unused", deviceName: "iPhone")
        }
        #expect(connection.busy)
        #expect(connection.cloudAccountState == state)
        #expect(!connection.cloudSignInPreparing)
    }

    @Test func nativeLoginUsesTheMobileClientAndAppCallback() throws {
        let configuration = try PadConnection.cloudConfiguration()
        #expect(configuration.clientID == "corptie-ios")
        #expect(configuration.redirectURI.absoluteString == "corptie://oauth/callback")
        #expect(configuration.scopes.contains("offline_access"))
        #expect(configuration.scopes.contains("devices:write"))
    }

    @Test func cloudLoginErrorsAreDistinguishableFromMacConnectionErrors() {
        #expect(PadConnection.explainCloudSignIn(CloudOAuthError.stateMismatch).contains("登录状态"))
        #expect(PadConnection.explainCloudSignIn(ClientConnectionError.httpStatus(401)).contains("授权"))
        #expect(PadConnection.explainCloudSignIn(ClientConnectionError.httpStatus(503)).contains("503"))
    }
}
