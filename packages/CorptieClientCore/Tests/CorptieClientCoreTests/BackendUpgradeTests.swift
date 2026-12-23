import Foundation
import Testing
@testable import CorptieClientCore

struct BackendUpgradeTests {
    private let id = UUID()
    private let host = UUID()
    private let target = #"{"version":"0.5.4","commit":"bbbbbbbb","buildId":"second","schemaVersion":44}"#

    private func offer() throws -> BackendUpgradePacket {
        let json = """
        {"state":"available","inspectionId":"\(id)","adoption":false,"canInterruptApprovals":true,
         "current":{"version":"0.5.4","commit":"aaaaaaaa","buildId":"first","schemaVersion":43},"target":\(target)}
        """
        return try JSONDecoder().decode(BackendUpgradePacket.self, from: Data(json.utf8))
    }

    private func stream(_ text: String) -> BackendByteStream {
        BackendByteStream(chunks: AsyncThrowingStream { continuation in
            for byte in text.utf8 { continuation.yield(Data([byte])) }
            continuation.finish()
        })
    }

    @Test func offerDistinguishesBuildsWithTheSameVersion() throws {
        let result = try offer()
        #expect(result.canUpgrade)
        #expect(result.canInterruptApprovals == true)
        #expect(result.needsBackup)
        #expect(result.current?.label != result.target?.label)
        let missing = try JSONDecoder().decode(BackendUpgradePacket.self, from: Data(#"{"state":"available"}"#.utf8))
        #expect(!missing.canUpgrade)
        #expect(BackendUpgradePacket.State.verifying.canCancel)
        #expect(!BackendUpgradePacket.State.activating.canCancel)
        #expect(!BackendUpgradePacket.State.backingUp.canCancel)
        #expect(!BackendUpgradePacket.State.recoveryRequired.canCancel)
    }

    @Test func installSendsTheInspectedHostAndVerifiesTheStream() async throws {
        let inspection = UUID()
        let operation = id
        let version = try #require(try offer().target)
        let reply = stream("""
            {"operationId":"\(operation)","state":"completed","serverId":"\(host)","current":\(target)}
            """ + "\n")
        let transport = try BackendTransport(endpoint: BackendEndpoint(URL(string: "http://127.0.0.1:47321")!),
            data: { _ in throw ClientConnectionError.invalidResponse }, bytes: { request in
                #expect(request.url?.path == "/internal/client-devices/backend-upgrade")
                #expect(request.httpMethod == "POST")
                #expect(request.value(forHTTPHeaderField: "X-Corptie-Local-Client") == "desktop")
                #expect(request.timeoutInterval == 90)
                let body = try JSONDecoder().decode([String: String].self, from: #require(request.httpBody))
                #expect(body == ["connectionId": "machine", "expectedHostIdentity": "identity",
                                 "approvalPolicy": "interruptPending",
                                 "inspectionId": inspection.uuidString.lowercased(),
                                 "operationId": operation.uuidString.lowercased()])
                return (reply, HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
            })
        let result = try await BackendUpgradePacket.install(transport: transport, connectionID: "machine",
            expectedHostIdentity: "identity", inspection: inspection, operation: operation, target: version) { _ in }
        #expect(result.state == .completed)
        #expect(result.serverId == host)
    }

    @Test func idleWaitIsCancellableProgressAndKeepsTheConfirmedOperation() async throws {
        let text = """
        {"operationId":"\(id)","state":"waiting_for_idle","blockers":[{"kind":"active_session_turns","count":2}]}

        {"operationId":"\(id)","state":"cancelled"}
        """ + "\n"
        let version = try #require(try offer().target)
        let result = try await BackendUpgradePacket.receive(stream(text), operation: id, target: version) { packet in
            #expect(packet.state == .waitingForIdle)
            #expect(packet.state.canCancel)
            #expect(packet.blockers?.first?.kind == "active_session_turns")
            #expect(packet.blockers?.first?.count == 2)
        }
        #expect(result.state == .cancelled)
        #expect(!result.state.canCancel)
    }

    @Test func fragmentedProgressAndHeartbeatRequireMatchingCompletion() async throws {
        let text = """
        {"operationId":"\(id)","state":"transferring","progress":50}

        {"operationId":"\(id)","state":"completed","serverId":"\(host)","current":\(target)}
        """ + "\n"
        let candidate = try offer()
        let version = try #require(candidate.target)
        let result = try await BackendUpgradePacket.receive(stream(text), operation: id, target: version) { packet in
            #expect(packet.progress == 50)
            #expect(packet.state == .transferring)
        }
        #expect(result.state == .completed)
        #expect(result.serverId == host)
    }

    @Test func noSuccessAfterLostReplyWrongOperationOrWrongVersion() async throws {
        let candidate = try offer()
        let version = try #require(candidate.target)
        for line in [
            #"{"state":"completed"}"#,
            "{\"operationId\":\"\(id)\",\"state\":\"starting\"}",
            "{\"operationId\":\"\(UUID())\",\"state\":\"cancelled\"}",
            "{\"operationId\":\"\(id)\",\"state\":\"transferring\",\"progress\":110}",
            "{\"operationId\":\"\(id)\",\"state\":\"completed\",\"serverId\":\"\(host)\",\"current\":{\"version\":\"0.5.3\"}}",
            String(repeating: "a", count: 8193)
        ] {
            do {
                _ = try await BackendUpgradePacket.receive(stream(line + "\n"), operation: id, target: version) { _ in }
                Issue.record("Invalid or incomplete activation accepted")
            } catch { }
        }
    }

    @Test @MainActor func upgradeNotificationCanBeDisabledSeparately() throws {
        let suite = "BackendUpgradeTests." + UUID().uuidString
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let preferences = OperationNotificationPreferences(defaults: defaults)
        preferences.enabled = true
        preferences.success = true
        let event = OperationNotificationEvent(category: .backendUpgrade, outcome: .succeeded, name: "upgrade")
        #expect(preferences.allows(event))
        preferences.setCategory(.backendUpgrade, enabled: false)
        #expect(!preferences.allows(event))
        #expect(preferences.categoryEnabled(.worktree))
    }
}
