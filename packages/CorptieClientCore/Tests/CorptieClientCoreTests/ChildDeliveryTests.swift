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
            let api = ClientTaskHierarchyAPI(transport: transport, surface: paired ? .pairedDevice : .local)
            for action in [ClientTaskHierarchyAPI.PendingChildAction.retryCreation, .cancelAmendment] {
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
            for target in ["task:old", "task:other", "ambiguous"] {
                let api = ClientSessionAPI(transport: BackendTransport(endpoint: endpoint, data: { request in
                    let url = try #require(request.url)
                    #expect(url.path == (paired ? "/client/v1" : "") + "/history/tasks/task:old/session")
                    #expect(request.httpMethod == "GET")
                    #expect(request.httpBody == nil)
                    let json = target == "ambiguous" ? #"{"code":"HISTORICAL_SESSION_AMBIGUOUS"}"# :
                        #"{"schemaVersion":1,"taskId":"\#(target)","logicalSessionId":"logical:one","historicalSessionId":"session:old"}"#
                    return (Data(json.utf8), HTTPURLResponse(url: url, statusCode: target == "ambiguous" ? 409 : 200,
                                                           httpVersion: nil, headerFields: nil)!)
                }, bytes: { _ in throw URLError(.unsupportedURL) }))
                if target == "task:old" {
                    let route = try await api.historicalTaskSession(taskID: target, paired: paired)
                    #expect(route.historicalSessionId == "session:old")
                    #expect(route.logicalSessionId == "logical:one")
                } else {
                    await #expect(throws: (any Error).self) { try await api.historicalTaskSession(taskID: "task:old", paired: paired) }
                }
            }
        }
    }

    @Test func bothNativeSurfacesUseUserAcceptanceAndOneStableSubmission() async throws {
        for surface in [ClientTaskHierarchyAPI.Surface.local, .pairedDevice] {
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
                    #expect(body["displayedTaskTitle"] as? String == "Child")
                    response = #"{"logicalSessionId":"logical:child","intentToken":"fixed-token","requestId":"user_click_123","taskId":"task:c"}"#
                } else {
                    #expect(url.path == prefix + "/sessions/logical:child/child-acceptance-confirmations")
                    #expect(body["idempotencyKey"] as? String == "child-acceptance:user_click_123")
                    response = #"{"childDelivery":{"operationId":"delivery:1","taskId":"task:c","parentTaskId":"task:p","title":"Child","state":"queued","phase":"code","errorMessage":null,"canRetry":false,"artifacts":[]}}"#
                }
                return (Data(response.utf8),HTTPURLResponse(url:url,statusCode:200,httpVersion:nil,headerFields:nil)!)
            },bytes:{_ in throw ClientConnectionError.invalidResponse})
            let api=ClientTaskHierarchyAPI(transport:transport,surface:surface)
            let intent=try await api.prepareChildAcceptance(logicalSessionID:"logical:child",taskID:"task:c",title:"Child",requestID:"user_click_123")
            let first=try await api.acceptChild(intent)
            let retry=try await api.acceptChild(intent)
            #expect(first.id == retry.id)
        }
    }
    @Test func deliveredGitIdentifiesCommitAndParentBranch() throws {
        let record = try JSONDecoder().decode(ClientChildDelivery.self, from: Data(
            #"{"operationId":"d","taskId":"c","parentTaskId":"p","title":"Child","state":"completed","phase":"completed","canRetry":false,"artifacts":[],"deliveredGit":{"headOid":"abc123","targetBranch":"task/parent"}}"#.utf8))
        #expect(record.deliveredGit?.headOid == "abc123")
        #expect(record.deliveredGit?.targetBranch == "task/parent")
    }

    @Test func recordsDecodeWithoutInternalPathsOrProviderDependencies() throws {
        let page=try JSONDecoder().decode(ClientChildDeliveryPage.self,from:Data(#"{"items":[{"operationId":"d","taskId":"c","parentTaskId":"p","title":"Child","state":"completed","phase":"completed","errorMessage":null,"canRetry":false,"artifacts":[{"artifactId":"a","title":"Result","version":2}]}],"nextCursor":"5"}"#.utf8))
        #expect(page.items.first?.artifacts.first?.version == 2)
        #expect(page.nextCursor == "5")
    }
}
