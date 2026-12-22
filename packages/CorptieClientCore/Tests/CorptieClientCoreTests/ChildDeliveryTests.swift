import Foundation
import Testing
@testable import CorptieClientCore

struct ChildDeliveryTests {
    @Test func parentRequestActionsSendOnlyTheReviewedDispatchAndVersion() async throws {
        for paired in [false, true] {
            let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!), data: { request in
                let url = try #require(request.url)
                #expect(url.path == (paired ? "/client/v1" : "") + "/sessions/logical:main/child-deliveries")
                #expect(request.httpMethod == "POST")
                let data = try #require(request.httpBody)
                let body = try #require(JSONSerialization.jsonObject(with: data) as? [String: String])
                #expect(body.count == 3)
                #expect(body["dispatchId"] == "dispatch:original")
                #expect(body["updatedAt"] == "v1")
                #expect(["retry_creation", "cancel_amendment"].contains(body["action"] ?? ""))
                return (Data(#"{"dispatchId":"dispatch:original"}"#.utf8),
                        HTTPURLResponse(url: url, statusCode: 202, httpVersion: nil, headerFields: nil)!)
            }, bytes: { _ in throw URLError(.unsupportedURL) })
            let api = ClientWorkerSessionHierarchyAPI(transport: transport, surface: paired ? .pairedDevice : .local)
            for action in [ClientWorkerSessionHierarchyAPI.PendingChildAction.retryCreation, .cancelAmendment] {
                try await api.resolvePendingChildRequest(logicalSessionID: "logical:main", action: action,
                                                         dispatchID: "dispatch:original", updatedAt: "v1")
            }
        }
    }

    @Test func resourceLinksSelectDeliveredVersionsAndDecodeOlderReceipts() throws {
        let hash = String(repeating: "a", count: 64)
        let fixed = Data(#"{"artifactId":"artifact:child","title":"Report","referenceId":"artifact_reference:child","version":3,"contentHash":"HASH"}"#.replacingOccurrences(of: "HASH", with: hash).utf8)
        let current = try JSONDecoder().decode(ClientChildDelivery.Artifact.self, from: fixed)
        #expect(current.focus.version == 3)
        #expect(current.focus.hash == hash)
        #expect(current.focus.referenceId == "artifact_reference:child")
        let legacy = try JSONDecoder().decode(ClientChildDelivery.Artifact.self,
            from: Data(#"{"artifactId":"artifact:child","title":"Report","version":1}"#.utf8))
        #expect(legacy.focus.version == 1)
        #expect(legacy.focus.hash == nil)
        #expect(legacy.focus.referenceId == nil)
    }

    @Test func historicalTaskNavigationIsReadOnlyAndRejectsAnotherOwnerOrAmbiguity() async throws {
        let endpoint = try BackendEndpoint(URL(string: "http://127.0.0.1")!)
        for paired in [false, true] {
            for (target, row) in [("logical:one", "session:old"), ("logical:one", "logical:one"),
                                  ("logical:other", "session:old"), ("ambiguous", "session:old")] {
                let api = ClientSessionAPI(transport: BackendTransport(endpoint: endpoint, data: { request in
                    let url = try #require(request.url)
                    #expect(url.path == (paired ? "/client/v1" : "") + "/history/worker-sessions/logical:one/session")
                    #expect(request.httpMethod == "GET")
                    #expect(request.httpBody == nil)
                    let json = target == "ambiguous" ? #"{"code":"HISTORICAL_SESSION_AMBIGUOUS"}"# :
                        #"{"schemaVersion":1,"workerSessionId":"\#(target)","logicalSessionId":"logical:one","historicalSessionId":"\#(row)"}"#
                    return (Data(json.utf8), HTTPURLResponse(url: url, statusCode: target == "ambiguous" ? 409 : 200,
                                                           httpVersion: nil, headerFields: nil)!)
                }, bytes: { _ in throw URLError(.unsupportedURL) }))
                if target == "logical:one" {
                    let route = try await api.historicalWorkerSession(workerSessionID: target, paired: paired)
                    #expect(route.historicalSessionId == row)
                    #expect(route.logicalSessionId == "logical:one")
                } else {
                    await #expect(throws: (any Error).self) { try await api.historicalWorkerSession(workerSessionID: "logical:one", paired: paired) }
                }
            }
        }
    }

    @Test func bothNativeSurfacesUseUserAcceptanceAndOneStableSubmission() async throws {
        for surface in [ClientWorkerSessionHierarchyAPI.Surface.local, .pairedDevice] {
            let transport=BackendTransport(endpoint:try BackendEndpoint(URL(string:"https://unit-test.invalid")!),data:{ request in
                let url=try #require(request.url)
                let prefix=surface == .local ? "" : "/client/v1"
                let bytes=try #require(request.httpBody)
                let body=try #require(JSONSerialization.jsonObject(with:bytes) as? [String:Any])
                #expect(body["actor"] == nil)
                #expect(body["skipConfirmation"] == nil)
                #expect(body["requestId"] as? String == "user_click_123")
                let response: String
                if url.path.hasSuffix("child-acceptance-intents") {
                    #expect(url.path == prefix + "/sessions/logical:child/child-acceptance-intents")
                    #expect(body["displayedWorkerSessionId"] as? String == "logical:child")
                    #expect(body["displayedTaskId"] == nil)
                    #expect(body["displayedTaskTitle"] as? String == "Child")
                    response = #"{"logicalSessionId":"logical:child","intentToken":"fixed-token","requestId":"user_click_123","workerSessionId":"logical:child"}"#
                } else {
                    #expect(url.path == prefix + "/sessions/logical:child/child-acceptance-confirmations")
                    #expect(body["idempotencyKey"] as? String == "child-acceptance:user_click_123")
                    response = #"{"childDelivery":{"operationId":"delivery:1","workerSessionId":"logical:child","parentWorkerSessionId":"logical:parent","title":"Child","state":"queued","phase":"code","errorMessage":null,"canRetry":false,"artifacts":[]}}"#
                }
                return (Data(response.utf8),HTTPURLResponse(url:url,statusCode:200,httpVersion:nil,headerFields:nil)!)
            },bytes:{_ in throw ClientConnectionError.invalidResponse})
            let api=ClientWorkerSessionHierarchyAPI(transport:transport,surface:surface)
            let intent=try await api.prepareChildAcceptance(logicalSessionID:"logical:child",workerSessionID:"logical:child",title:"Child",requestID:"user_click_123")
            let first=try await api.acceptChild(intent)
            let retry=try await api.acceptChild(intent)
            #expect(first.id == retry.id)
        }
    }
    @Test func deliveryStatusCannotSubstituteAnotherChildParentOrOperation() async throws {
        let valid = #"""
        {"workerSessionId":"session:child","logicalSessionId":"session:child","parentLogicalSessionId":"session:parent",
         "parentWorkerSessionId":"session:parent","title":"Result","operation":{"operationId":"delivery:1",
         "workerSessionId":"session:child","parentWorkerSessionId":"session:parent","state":"waiting","phase":"code",
         "gitJobId":"job:original","title":"Result","canRetry":false,"artifacts":[]}}
        """#
        for paired in [false, true] {
            for key in ["", "logicalSessionId", "parentLogicalSessionId", "operation.workerSessionId", "operation.parentWorkerSessionId"] {
                var row = try #require(JSONSerialization.jsonObject(with: Data(valid.utf8)) as? [String: Any])
                if key.hasPrefix("operation.") {
                    var operation = try #require(row["operation"] as? [String: Any])
                    operation[String(key.dropFirst("operation.".count))] = "session:other"
                    row["operation"] = operation
                } else if !key.isEmpty {
                    row[key] = "session:other"
                }
                let data = try JSONSerialization.data(withJSONObject: row)
                let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://localhost")!), data: { request in
                    let url = try #require(request.url)
                    #expect(url.path == (paired ? "/client/v1" : "") + "/sessions/session:child/child-delivery")
                    return (data, HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
                }, bytes: { _ in throw CancellationError() })
                let api = ClientWorkerSessionHierarchyAPI(transport: transport, surface: paired ? .pairedDevice : .local)
                if key.isEmpty {
                    let status = try await api.childDelivery(logicalSessionID: "session:child")
                    #expect(status.operation?.gitJobId == "job:original")
                    #expect(status.operation?.id == "delivery:1")
                } else {
                    await #expect(throws: ClientConnectionError.self) {
                        try await api.childDelivery(logicalSessionID: "session:child")
                    }
                }
            }
        }
    }

    @Test func deliveredGitIdentifiesCommitAndParentBranch() throws {
        let record = try JSONDecoder().decode(ClientChildDelivery.self, from: Data(
            #"{"operationId":"d","workerSessionId":"c","parentWorkerSessionId":"p","title":"Child","state":"completed","phase":"completed","canRetry":false,"artifacts":[],"deliveredGit":{"headOid":"abc123","targetBranch":"task/parent"}}"#.utf8))
        #expect(record.deliveredGit?.headOid == "abc123")
        #expect(record.deliveredGit?.targetBranch == "task/parent")
    }

    @Test func recordsDecodeWithoutInternalPathsOrProviderDependencies() throws {
        let page=try JSONDecoder().decode(ClientChildDeliveryPage.self,from:Data(#"{"items":[{"operationId":"d","workerSessionId":"c","parentWorkerSessionId":"p","title":"Child","state":"completed","phase":"completed","errorMessage":null,"canRetry":false,"artifacts":[{"artifactId":"a","title":"Result","version":2}]}],"nextCursor":"5"}"#.utf8))
        #expect(page.items.first?.artifacts.first?.version == 2)
        #expect(page.nextCursor == "5")
    }
}
