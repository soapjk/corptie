import Foundation
import Testing
@testable import CorptieClientCore

struct ClientLocalImageAPITests {
    @Test func localPathImportIsRestrictedToHostEndpoint() throws {
        let remote = try #require(URL(string: "https://example.org"))
        #expect(throws: ClientConnectionError.outsideEndpoint) {
            try ClientLocalImageAPI(baseURL: remote)
        }
        let local = try #require(URL(string: "http://127.0.0.1:49000"))
        let api = try ClientLocalImageAPI(baseURL: local)
        let path = "images/a+b #2.png"
        let url = try #require(try api.resourceURL(sessionID: "session:1", managedPath: path))
        #expect(URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems == [.init(name: "path", value: path)])
        #expect(throws: ClientConnectionError.invalidEndpoint) {
            try api.resourceURL(sessionID: "../other", managedPath: path)
        }
    }
}
