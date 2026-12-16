import Foundation
import Testing
@testable import CorptieClientCore

@Suite struct ClientTaskStartupTests {
    @Test func bothRoutesCarryExactTaskAndFailedOperationWithoutAutomaticRetry() async throws {
        for paired in [false, true] {
            let probe = StartupProbe(paired: paired)
            let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!),
                data: { try await probe.handle($0) }, bytes: { _ in throw URLError(.cancelled) })
            let api = ClientTaskStartupAPI(transport: transport, route: paired ? .paired : .desktop, sourceSessionId: "session:source", logicalSessionID: "logical:child")
            let failed = try await api.status(taskId: "task:child")
            #expect(failed.canRetry)
            #expect(failed.reasonKey.contains("未提交改动"))
            #expect(await probe.methods == ["GET"])
            _ = try await api.retry(taskId: failed.taskId, startupOperationId: "startup:failed")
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
            {"taskId":"t","projectId":"p","status":"failed","phase":"failed_manual_cleanup","canRetry":false,
             "error":{"code":"ERR_SQLITE_ERROR","retryable":true},"cleanupFailure":{"phase":"\(phase)","code":"\(code)"}}
            """
            let status = try JSONDecoder().decode(ClientTaskStartup.self, from: Data(json.utf8))
            #expect(status.error?.code == "ERR_SQLITE_ERROR")
            #expect(status.cleanupFailure?.reasonKey == reason)
        }
    }

    @Test func oldSuccessfulCreationAndNewPartialFailureBothDecode() throws {
        let decoder = JSONDecoder()
        let old = try decoder.decode(ClientTaskCreationResult.self,
            from: Data(#"{"taskId":"t","sessionId":"s","projectId":"w"}"#.utf8))
        #expect(old.startupOperationId == nil)
        let failed = try decoder.decode(ClientCommandReceipt.self, from: Data(#"{"schemaVersion":1,"requestId":"r","sessionId":"source","kind":"create_task","status":"failed","errorCode":"PARENT_WORKTREE_DIRTY","updatedAt":"now","taskResult":{"taskId":"t","sessionId":"","projectId":"w","startupOperationId":"failed"}}"#.utf8))
        #expect(failed.taskResult?.taskId == "t")
        #expect(failed.taskResult?.startupOperationId == "failed")
        #expect(failed.status != "completed")
    }
}

private actor StartupProbe {
    let paired: Bool
    var methods: [String] = []
    init(paired: Bool) { self.paired = paired }
    func handle(_ request: URLRequest) throws -> (Data, HTTPURLResponse) {
        methods.append(request.httpMethod ?? "GET")
        #expect(request.url?.path == (paired ? "/client/v1/sessions/logical:child/startup-recovery" : "/sessions/logical:child/startup-recovery"))
        #expect(request.value(forHTTPHeaderField: "X-Corptie-Logical-Session-Id") == (paired ? "session:source" : nil))
        if request.httpMethod == "POST" {
            let body = try JSONSerialization.jsonObject(with: request.httpBody!) as! [String: String]
            #expect(body["startupOperationId"] == "startup:failed")
            #expect(body["taskId"] == nil)
        } else if paired {
            #expect(URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.queryItems == nil)
        }
        let data = Data(#"{"taskId":"task:child","logicalSessionId":"logical:child","projectId":"project","parentTaskId":"parent","status":"failed","startupOperationId":"startup:failed","sessionId":null,"canRetry":true,"error":{"code":"PARENT_WORKTREE_DIRTY","retryable":true}}"#.utf8)
        return (data, HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
    }
}
