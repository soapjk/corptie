import Foundation
import XCTest
@testable import CorptieMac

private final class ArtifactCollectionProtocol: URLProtocol, @unchecked Sendable {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}
    override func startLoading() {
        if request.url!.path.contains("slow") {
            DispatchQueue.global().asyncAfter(deadline: .now() + 0.15) { self.complete() }
        } else { complete() }
    }
    private func complete() {
        let revoked = request.url!.path.contains("revoked") && request.url?.query?.contains("offset=") == true
        let status = revoked ? 403 : (request.url!.path.contains("failure") ? 503 : 200)
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: status,
            httpVersion: nil, headerFields: nil)!, cacheStoragePolicy: .notAllowed)
        let url = request.url!
        if url.path == "/artifacts/artifact:one/local-file" {
            let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
            XCTAssertTrue(items.contains(.init(name: "version", value: "2")))
            XCTAssertTrue(items.contains(.init(name: "referenceId", value: "artifact_reference:second")))
            XCTAssertTrue(items.contains(.init(name: "contentHash", value: String(repeating: "e", count: 64))))
            let json = #"{"artifactId":"artifact:one","version":2,"referenceId":"artifact_reference:second","contentHash":"\#(String(repeating: "e", count: 64))","path":"/fixture/one.png","suggestedFilename":"one.png","mimeType":"image/png"}"#
            client?.urlProtocol(self, didLoad: Data(json.utf8))
            client?.urlProtocolDidFinishLoading(self)
            return
        }
        XCTAssertFalse(url.path.hasPrefix("/resources/"))
        let id = url.deletingLastPathComponent().lastPathComponent
        var page: [String: Any] = ["artifacts": [], "nextOffset": 100]
        if url.path.hasPrefix("/sessions/") {
            page["logicalSessionId"] = id == "logical:wrong" ? "logical:other" : id
        }
        client?.urlProtocol(self, didLoad: try! JSONSerialization.data(withJSONObject: page))
        client?.urlProtocolDidFinishLoading(self)
    }
}

@MainActor final class ArtifactCollectionCacheTests: XCTestCase {
    private func makeClient(limit: Int = 32) -> (ArtifactAPIClient, URLSession) {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [ArtifactCollectionProtocol.self]
        let session = URLSession(configuration: configuration)
        return (ArtifactAPIClient(baseURL: URL(string: "http://artifact-cache.test")!,
            urlSession: session, collectionCacheLimit: limit, resolveOwner: { "logical:" + $0 }), session)
    }
    func testPageFromAnotherOwnerCannotPopulateTheCache() async {
        let (client, session) = makeClient()
        defer { session.invalidateAndCancel() }
        await client.refresh(taskId: "wrong")
        XCTAssertNil(client.artifactsByCorptieTask["wrong"])
        XCTAssertFalse(client.hasMore(projectId: "p", taskId: "wrong"))
        guard case .failed(_, nil)? = client.taskLoadStates["wrong"] else { return XCTFail("Expected owner rejection") }
    }

    func testPinnedLocalFileReusesSelectedReferenceWithoutRefetchingDetails() async throws {
        let (client, session) = makeClient()
        defer { session.invalidateAndCancel() }
        let receipt = try await client.localFile(artifactID: "artifact:one", version: 2,
            referenceID: "artifact_reference:second", hash: String(repeating: "e", count: 64))
        XCTAssertEqual(receipt.artifactId, "artifact:one")
        XCTAssertEqual(receipt.version, 2)
    }

    func testRevokedSecondPageRetiresCachedRowsAndOffset() async {
        let (client, session) = makeClient()
        defer { session.invalidateAndCancel() }
        await client.refresh(taskId: "revoked")
        XCTAssertTrue(client.hasMore(projectId: "p", taskId: "revoked"))
        await client.loadMore(projectId: "p", taskId: "revoked")
        XCTAssertNil(client.artifactsByCorptieTask["revoked"])
        XCTAssertFalse(client.hasMore(projectId: "p", taskId: "revoked"))
        guard case .failed(_, nil)? = client.taskLoadStates["revoked"] else { return XCTFail("Expected revoked scope") }
    }

    func testNextPageMustKeepOwnerAndAdvance() throws {
        let page = ArtifactListEnvelope(logicalSessionId: "logical:one", artifacts: [], totalCount: nil, nextOffset: 100)
        XCTAssertNoThrow(try page.validatePage(owner: "logical:one", offset: 0))
        XCTAssertThrowsError(try page.validatePage(owner: "logical:one", offset: 100))
        XCTAssertThrowsError(try page.validatePage(owner: "logical:old", offset: 0))
    }
    func testProjectAndTaskShareDefault32CollectionBudget() async {
        let (client, session) = makeClient()
        defer { session.invalidateAndCancel() }
        for index in 0..<16 { await client.refresh(projectId: "project-\(index)") }
        for index in 0..<17 { await client.refresh(taskId: "task-\(index)") }
        XCTAssertEqual(client.projectLoadStates.count + client.taskLoadStates.count, 32)
        XCTAssertEqual(client.artifactsByProject.count + client.artifactsByCorptieTask.count, 32)
        XCTAssertNil(client.projectLoadStates["project-0"])
        XCTAssertFalse(client.hasMore(projectId: "project-0", taskId: nil))
    }
    func testAccessKeepsRecentCollectionAndEvictionClearsPaginationAndFailure() async {
        let (client, session) = makeClient(limit: 2)
        defer { session.invalidateAndCancel() }
        await client.refresh(projectId: "a")
        await client.refresh(taskId: "failure")
        _ = client.artifact(artifactId: "missing", projectId: "a", taskId: nil)
        await client.refresh(taskId: "c")
        XCTAssertNotNil(client.artifactsByProject["a"])
        XCTAssertNil(client.taskLoadStates["failure"])
        await client.refresh(projectId: "d")
        XCTAssertNil(client.artifactsByProject["a"])
        XCTAssertFalse(client.hasMore(projectId: "a", taskId: nil))
        await client.loadMore(projectId: "a", taskId: nil)
        XCTAssertNil(client.projectLoadStates["a"])
    }
    func testLateResponseCannotResurrectEvictedCollection() async {
        let (client, session) = makeClient(limit: 1)
        defer { session.invalidateAndCancel() }
        let slow = Task { await client.refresh(projectId: "slow") }
        while client.projectLoadStates["slow"] == nil { await Task.yield() }
        await client.refresh(taskId: "current")
        await slow.value
        XCTAssertNil(client.projectLoadStates["slow"])
        XCTAssertNil(client.artifactsByProject["slow"])
        XCTAssertFalse(client.hasMore(projectId: "slow", taskId: nil))
        XCTAssertEqual(client.taskLoadStates.count, 1)
    }
}
