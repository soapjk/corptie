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
        let status = request.url!.path.contains("failure") ? 503 : 200
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: status,
            httpVersion: nil, headerFields: nil)!, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(#"{"artifacts":[],"nextOffset":100}"#.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
}

@MainActor final class ArtifactCollectionCacheTests: XCTestCase {
    private func makeClient(limit: Int = 32) -> (ArtifactAPIClient, URLSession) {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [ArtifactCollectionProtocol.self]
        let session = URLSession(configuration: configuration)
        return (ArtifactAPIClient(baseURL: URL(string: "http://artifact-cache.test")!,
            urlSession: session, collectionCacheLimit: limit), session)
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
