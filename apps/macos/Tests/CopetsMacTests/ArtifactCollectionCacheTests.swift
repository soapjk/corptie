import Foundation
import CryptoKit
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
        if url.path == "/artifacts/artifact:draft/local-file" {
            let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems
            XCTAssertEqual(items, [.init(name: "version", value: "2")])
            let json = #"{"artifactId":"artifact:draft","version":2,"referenceId":null,"path":"/fixture/review.html","suggestedFilename":"review.html","mimeType":"text/html"}"#
            client?.urlProtocol(self, didLoad: Data(json.utf8))
            client?.urlProtocolDidFinishLoading(self)
            return
        }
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

private final class AttachmentCreationProtocol: URLProtocol, @unchecked Sendable {
    private final class Requests: @unchecked Sendable {
        private let lock = NSLock()
        private var pending: [String: String] = [:]
        func firstAttempt(_ id: String, key: String) -> Bool {
            lock.lock()
            defer { lock.unlock() }
            if let expected = pending.removeValue(forKey: id) {
                XCTAssertEqual(key, expected)
                return false
            }
            pending[id] = key
            return true
        }
    }
    private static let requests = Requests()
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}
    override func startLoading() {
        do {
            let url = try XCTUnwrap(request.url)
            if request.httpMethod == "GET" {
                XCTAssertEqual(url.path, "/sessions/logical:one/artifacts")
                try respond(["logicalSessionId": "logical:one", "artifacts": []], url: url)
                return
            }
            XCTAssertEqual(request.httpMethod, "POST")
            var bytes = request.httpBody ?? Data()
            if bytes.isEmpty, let stream = request.httpBodyStream {
                stream.open()
                defer { stream.close() }
                var buffer = [UInt8](repeating: 0, count: 4096)
                while true {
                    let count = stream.read(&buffer, maxLength: 4096)
                    if count <= 0 { break }
                    bytes.append(contentsOf: buffer.prefix(count))
                }
            }
            let body = try XCTUnwrap(JSONSerialization.jsonObject(with: bytes) as? [String: Any])
            let key = try XCTUnwrap(body["idempotencyKey"] as? String)
            let contentHash: (String) -> String = { text in
                SHA256.hash(data: Data(text.utf8)).map { String(format: "%02x", $0) }.joined()
            }
            if url.path == "/sessions/logical:one/artifacts/artifact:one/publish" {
                XCTAssertEqual(body["referenceId"] as? String, "artifact_reference:one")
                XCTAssertEqual(body["expectedPinnedHash"] as? String, contentHash("body"))
                XCTAssertEqual(body["expectedPinnedVersion"] as? Int, 1)
                XCTAssertEqual(body["expectedResourceVersion"] as? Int, 1)
                let swapped = Self.requests.firstAttempt("publish", key: key)
                let hash = contentHash(swapped ? "swap" : "edit")
                let version: [String: Any] = ["artifactId": "artifact:one", "version": 2, "byteLength": 4,
                    "mimeType": "text/markdown", "approvalStatus": "approved", "contentHash": hash,
                    "createdByActorId": "local", "createdAt": "now"]
                let reference: [String: Any] = ["artifactId": "artifact:one", "referenceId": "artifact_reference:one",
                    "projectId": "p", "logicalSessionId": "logical:one", "sessionId": "session:runtime", "relation": "handoff", "required": true,
                    "versionPolicy": "fixed", "pinnedVersion": 2, "pinnedHash": hash, "authorizedByActorId": "local",
                    "authorizedAt": "now", "resourceVersion": 2]
                let artifact: [String: Any] = ["artifactId": "artifact:one", "projectId": "p", "title": "body",
                    "summary": "", "status": "active", "visibility": "session_private", "boundSessionId": "session:runtime",
                    "currentVersion": 2, "createdByActorId": "local", "createdAt": "now", "updatedAt": "now",
                    "resourceVersion": 2, "versions": [version], "references": [reference], "audit": []]
                try respond(["logicalSessionId": "logical:one", "contentHash": hash, "referenceId": "artifact_reference:one",
                             "artifact": artifact, "version": version, "reference": reference], url: url)
                return
            }
            XCTAssertEqual(url.path, "/projects/p/artifacts")
            let title = try XCTUnwrap(body["title"] as? String)
            XCTAssertEqual(body["logicalSessionId"] as? String, "logical:one")
            XCTAssertEqual(body["visibility"] as? String, "session_private")
            XCTAssertNil(body["boundTaskId"])
            XCTAssertNil(body["workerSessionId"])
            XCTAssertNil(body["sessionId"])
            let importing = body["importPath"] != nil
            XCTAssertEqual(body["relation"] as? String, importing ? "implementation_spec" : "handoff")
            XCTAssertEqual(body["versionPolicy"] as? String, "fixed")
            XCTAssertEqual(body["required"] as? Bool, !importing)
            if Self.requests.firstAttempt(title, key: key) {
                client?.urlProtocol(self, didFailWithError: URLError(.networkConnectionLost))
                return
            }
            let hash = importing ? String(repeating: "a", count: 64) : contentHash("body")
            let version: [String: Any] = ["artifactId": "artifact:one", "version": 1, "byteLength": 4,
                "mimeType": importing ? "image/png" : "text/markdown", "approvalStatus": "approved",
                "createdByActorId": "local", "createdAt": "now", "contentHash": hash]
            let reference: [String: Any] = ["artifactId": "artifact:one", "referenceId": "artifact_reference:one",
                "projectId": "p", "logicalSessionId": "logical:one", "sessionId": "session:runtime", "relation": importing ? "implementation_spec" : "handoff",
                "required": !importing, "versionPolicy": "fixed", "pinnedVersion": 1, "pinnedHash": hash,
                "authorizedByActorId": "local", "authorizedAt": "now", "resourceVersion": 1]
            let artifact: [String: Any] = ["artifactId": "artifact:one", "referenceId": "artifact_reference:one",
                "projectId": "p", "title": title, "summary": "", "status": "active", "visibility": "session_private",
                "boundSessionId": "session:runtime", "currentVersion": 1, "version": 1, "contentHash": hash,
                "createdByActorId": "local", "createdAt": "now", "updatedAt": "now", "resourceVersion": 1,
                "versions": [version], "references": [reference], "audit": [], "availableActions": ["publish_and_repin"]]
            let receipt: [String: Any] = ["sourcePath": "/fixture/fixed.png", "sourcePreserved": true, "byteLength": 4,
                "contentHash": hash, "remoteWrite": false]
            let response: [String: Any] = importing ? ["artifact": artifact, "receipt": receipt] : artifact
            try respond(response, url: url)
        } catch { client?.urlProtocol(self, didFailWithError: error) }
    }
    private func respond(_ response: [String: Any], url: URL) throws {
        let data = try JSONSerialization.data(withJSONObject: response)
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: url, statusCode: request.httpMethod == "GET" ? 200 : 201,
                            httpVersion: nil, headerFields: nil)!, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: data)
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
    func testCreateAndImportReuseOneRequestKeyAndOneReferenceAfterReplyLoss() async throws {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [AttachmentCreationProtocol.self]
        let session = URLSession(configuration: config)
        defer { session.invalidateAndCancel() }
        let client = ArtifactAPIClient(baseURL: URL(string: "http://artifact-cache.test")!,
            urlSession: session, resolveOwner: { "logical:" + $0 })
        for importing in [false, true] {
            func submit() async -> ProjectArtifact? {
                if importing {
                    let result = await client.importFile(projectId: "p", fileURL: URL(fileURLWithPath: "/fixture/fixed.png"),
                        visibility: .sessionPrivate, workerSessionId: "one")
                    return result?.artifact
                }
                return await client.create(projectId: "p", title: "body", summary: "", content: "body",
                    visibility: .sessionPrivate, workerSessionId: "one", relation: "handoff", required: true)
            }
            let lost = await submit()
            XCTAssertNil(lost)
            let replay = await submit()
            XCTAssertEqual(replay?.referenceId, "artifact_reference:one")
            XCTAssertEqual(replay?.references.count, 1)
            XCTAssertEqual(replay?.versions.first?.contentHash, replay?.contentHash)
            if !importing {
                let artifact = try XCTUnwrap(replay)
                let swapped = await client.publish(artifact: artifact, workerSessionId: "one", content: "edit", summary: "")
                XCTAssertFalse(swapped, "A consistent receipt for different bytes must not consume the request key")
                let published = await client.publish(artifact: artifact, workerSessionId: "one", content: "edit", summary: "")
                XCTAssertTrue(published)
            }
        }
    }

    func testPageFromAnotherOwnerCannotPopulateTheCache() async {
        let (client, session) = makeClient()
        defer { session.invalidateAndCancel() }
        await client.refresh(workerSessionId: "wrong")
        XCTAssertNil(client.artifactsByCorptieTask["wrong"])
        XCTAssertFalse(client.hasMore(projectId: "p", workerSessionId: "wrong"))
        guard case .failed(_, nil)? = client.taskLoadStates["wrong"] else { return XCTFail("Expected owner rejection") }
    }

    func testLocalFileUsesOnlyTheSelectedVersionAndExplicitReferenceWithoutRefetchingDetails() async throws {
        let (client, session) = makeClient()
        defer { session.invalidateAndCancel() }
        let draft = try await client.localFile(.init(id: "artifact:draft", version: 2))
        XCTAssertNil(draft.referenceId)
        XCTAssertEqual(draft.fileURL.pathExtension, "html")
        let receipt = try await client.localFile(.init(id: "artifact:one", version: 2,
            hash: String(repeating: "e", count: 64), referenceId: "artifact_reference:second"))
        XCTAssertEqual(receipt.artifactId, "artifact:one")
        XCTAssertEqual(receipt.version, 2)
    }

    func testRevokedSecondPageRetiresCachedRowsAndOffset() async {
        let (client, session) = makeClient()
        defer { session.invalidateAndCancel() }
        await client.refresh(workerSessionId: "revoked")
        XCTAssertTrue(client.hasMore(projectId: "p", workerSessionId: "revoked"))
        await client.loadMore(projectId: "p", workerSessionId: "revoked")
        XCTAssertNil(client.artifactsByCorptieTask["revoked"])
        XCTAssertFalse(client.hasMore(projectId: "p", workerSessionId: "revoked"))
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
        for index in 0..<17 { await client.refresh(workerSessionId: "task-\(index)") }
        XCTAssertEqual(client.projectLoadStates.count + client.taskLoadStates.count, 32)
        XCTAssertEqual(client.artifactsByProject.count + client.artifactsByCorptieTask.count, 32)
        XCTAssertNil(client.projectLoadStates["project-0"])
        XCTAssertFalse(client.hasMore(projectId: "project-0", workerSessionId: nil))
    }
    func testAccessKeepsRecentCollectionAndEvictionClearsPaginationAndFailure() async {
        let (client, session) = makeClient(limit: 2)
        defer { session.invalidateAndCancel() }
        await client.refresh(projectId: "a")
        await client.refresh(workerSessionId: "failure")
        _ = client.artifact(artifactId: "missing", projectId: "a", workerSessionId: nil)
        await client.refresh(workerSessionId: "c")
        XCTAssertNotNil(client.artifactsByProject["a"])
        XCTAssertNil(client.taskLoadStates["failure"])
        await client.refresh(projectId: "d")
        XCTAssertNil(client.artifactsByProject["a"])
        XCTAssertFalse(client.hasMore(projectId: "a", workerSessionId: nil))
        await client.loadMore(projectId: "a", workerSessionId: nil)
        XCTAssertNil(client.projectLoadStates["a"])
    }
    func testLateResponseCannotResurrectEvictedCollection() async {
        let (client, session) = makeClient(limit: 1)
        defer { session.invalidateAndCancel() }
        let slow = Task { await client.refresh(projectId: "slow") }
        while client.projectLoadStates["slow"] == nil { await Task.yield() }
        await client.refresh(workerSessionId: "current")
        await slow.value
        XCTAssertNil(client.projectLoadStates["slow"])
        XCTAssertNil(client.artifactsByProject["slow"])
        XCTAssertFalse(client.hasMore(projectId: "slow", workerSessionId: nil))
        XCTAssertEqual(client.taskLoadStates.count, 1)
    }
}
