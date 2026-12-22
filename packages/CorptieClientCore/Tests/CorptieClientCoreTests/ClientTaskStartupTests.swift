import Foundation
import Testing
@testable import CorptieClientCore

@Suite struct ClientSessionStartupTests {
    @Test func startupRoutesCarryExactWorkerAndFailedOperationWithoutAutomaticRetry() async throws {
        for (paired, source) in [(false, ""), (true, ""), (true, "session:source")] {
            let probe = StartupProbe(paired: paired, fromConversation: !source.isEmpty)
            let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!),
                data: { try await probe.handle($0) }, bytes: { _ in throw URLError(.cancelled) })
            let api = ClientSessionStartupAPI(transport: transport, route: paired ? .paired : .desktop, sourceSessionId: source, logicalSessionID: "logical:child")
            await #expect(throws: ClientConnectionError.self) {
                try await api.status(workerSessionId: "session:other")
            }
            let failed = try await api.status(workerSessionId: "logical:child")
            #expect(failed.canRetry)
            #expect(failed.reasonKey.contains("未提交改动"))
            #expect(await probe.methods == ["GET"])
            _ = try await api.retry(workerSessionId: failed.workerSessionId, startupOperationId: "startup:failed")
            #expect(await probe.methods == ["GET", "POST"])
        }
    }

    @Test func interruptedCleanupShowsItsOwnReasonAlongsideTheStartupError() throws {
        let examples = [
            ("compensate_session", "EPERM", "清理原会话时权限不足。"),
            ("compensate_worktree", "NOT_MERGED_INTO_MAIN", "回收工作树时，分支尚未合入主分支。")
        ]
        for (phase, code, reason) in examples {
            let json = """
            {"workerSessionId":"t","projectId":"p","status":"failed","phase":"failed_manual_cleanup","canRetry":false,
             "error":{"code":"ERR_SQLITE_ERROR","retryable":true},"cleanupFailure":{"phase":"\(phase)","code":"\(code)"}}
            """
            let status = try JSONDecoder().decode(ClientSessionStartup.self, from: Data(json.utf8))
            #expect(status.error?.code == "ERR_SQLITE_ERROR")
            #expect(status.cleanupFailure?.reasonKey == reason)
        }
    }

    @Test func oldSuccessfulCreationAndNewPartialFailureBothDecode() throws {
        let decoder = JSONDecoder()
        let old = try decoder.decode(ClientWorkerSessionCreationResult.self,
            from: Data(#"{"taskId":"t","sessionId":"s","projectId":"w"}"#.utf8))
        #expect(old.startupOperationId == nil)
        let failed = try decoder.decode(ClientCommandReceipt.self, from: Data(#"{"schemaVersion":1,"requestId":"r","sessionId":"source","kind":"create_task","status":"failed","errorCode":"PARENT_WORKTREE_DIRTY","updatedAt":"now","taskResult":{"workerSessionId":"t","sessionId":"","projectId":"w","startupOperationId":"failed"}}"#.utf8))
        #expect(failed.taskResult?.workerSessionId == "t")
        #expect(failed.taskResult?.startupOperationId == "failed")
        #expect(failed.status != "completed")
    }
}

private actor StartupProbe {
    let paired: Bool
    var methods: [String] = []
    let fromConversation: Bool
    init(paired: Bool, fromConversation: Bool) {
        self.paired = paired
        self.fromConversation = fromConversation
    }
    func handle(_ request: URLRequest) throws -> (Data, HTTPURLResponse) {
        methods.append(request.httpMethod ?? "GET")
        let path = fromConversation ? "/client/v1/sessions/session:source/session-startup"
            : (paired ? "/client/v1" : "") + "/sessions/logical:child/startup-recovery"
        #expect(request.url?.path == path)
        #expect(request.value(forHTTPHeaderField: "X-Corptie-Logical-Session-Id") == nil)
        if request.httpMethod == "POST" {
            let body = try JSONSerialization.jsonObject(with: request.httpBody!) as! [String: String]
            #expect(body["startupOperationId"] == "startup:failed")
            #expect(body["workerSessionId"] == (fromConversation ? "logical:child" : nil))
            #expect(body["taskId"] == nil)
        } else {
            let query = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.queryItems ?? []
            #expect(query == (fromConversation ? [URLQueryItem(name: "workerSessionId", value: "logical:child")] : []))
        }
        let data = Data(#"{"workerSessionId":"logical:child","logicalSessionId":"logical:child","projectId":"project","parentWorkerSessionId":"parent","status":"failed","startupOperationId":"startup:failed","sessionId":null,"canRetry":true,"error":{"code":"PARENT_WORKTREE_DIRTY","retryable":true}}"#.utf8)
        return (data, HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
    }
}
