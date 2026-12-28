import Foundation
import Testing
@testable import CorptieClientCore

struct BackendUpgradeTests {
    private let id = UUID()
    private let host = UUID()
    private let target = #"{"version":"0.5.4","commit":"bbbbbbbb","buildId":"second","schemaVersion":44}"#

    private func offer() throws -> BackendUpgradePacket {
        let json = """
        {"state":"available","inspectionId":"\(id)","offline":false,"adoption":false,"canInterruptApprovals":true,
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
        #expect(!result.canStart)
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

    @Test func startupRequiresAnInspectedStoppedReleaseButNoUpdatePackage() throws {
        func packet(_ fields: String) throws -> BackendUpgradePacket {
            try JSONDecoder().decode(BackendUpgradePacket.self, from: Data(("{\"current\":" + target + "," + fields + "}").utf8))
        }
        let pin = "\"inspectionId\":\"\(id)\",\"offline\":true"
        let stopped = try packet("\"state\":\"service_offline\"," + pin)
        #expect(stopped.canStart)
        #expect(!stopped.canUpgrade)
        let noUpdate = try packet("\"state\":\"release_unavailable\"," + pin)
        #expect(noUpdate.canStart)
        let missingInspection = try packet(#""state":"service_offline","offline":true"#)
        #expect(!missingInspection.canStart)
        for state in ["service_unresponsive", "running", "startup_failed", "busy"] {
            let result = try packet("\"state\":\"\(state)\"")
            #expect(!result.canStart && !result.canUpgrade)
        }
    }

    @Test(arguments: [BackendUpgradePacket.WorkloadPolicy.interruptPendingApprovals, .interruptAll])
    func installSendsTheInspectedHostAndVerifiesTheStream(policy: BackendUpgradePacket.WorkloadPolicy) async throws {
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
                                 "workloadPolicy": policy.rawValue,
                                 "inspectionId": inspection.uuidString.lowercased(),
                                 "operationId": operation.uuidString.lowercased()])
                return (reply, HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
            })
        let result = try await BackendUpgradePacket.install(transport: transport, connectionID: "machine",
            expectedHostIdentity: "identity", inspection: inspection, operation: operation, target: version,
            workloadPolicy: policy) { _ in }
        #expect(result.state == .completed)
        #expect(result.serverId == host)
    }

    @Test func forcingAnActiveWaitUsesOnlyTheLocalInspectedOperation() async throws {
        let operation = id, inspection = UUID()
        let local = try BackendEndpoint(URL(string: "http://127.0.0.1:47321")!)
        let transport = BackendTransport(endpoint: local, data: { request in
            #expect(request.url?.path == "/internal/client-devices/backend-upgrade-force")
            #expect(request.value(forHTTPHeaderField: "X-Corptie-Local-Client") == "desktop")
            #expect(request.httpMethod == "POST")
            let body = try JSONDecoder().decode([String: String].self, from: #require(request.httpBody))
            #expect(body == ["connectionId": "machine", "expectedHostIdentity": "identity",
                             "workloadPolicy": "interruptAll", "inspectionId": inspection.uuidString.lowercased(),
                             "operationId": operation.uuidString.lowercased()])
            return (Data(#"{"state":"force_accepted"}"#.utf8),
                    HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }, bytes: { _ in throw ClientConnectionError.invalidResponse })
        let state = try await BackendUpgradePacket.forceWaiting(transport: transport, connectionID: "machine",
            expectedHostIdentity: "identity", inspection: inspection, operation: operation)
        #expect(state == .forceAccepted)
        let remote = BackendTransport(endpoint: local, data: { _ in throw ClientConnectionError.invalidResponse },
            bytes: { _ in throw ClientConnectionError.invalidResponse },
            workspaceScope: ClientWorkspaceScope(hostID: host, principalID: UUID()))
        do {
            _ = try await BackendUpgradePacket.forceWaiting(transport: remote, connectionID: "machine",
                expectedHostIdentity: "identity", inspection: inspection, operation: operation)
            Issue.record("A relayed workspace must not upgrade the host")
        } catch ClientConnectionError.outsideEndpoint {}
    }

    @Test func idleWaitIsCancellableProgressAndKeepsTheConfirmedOperation() async throws {
        let text = """
        {"operationId":"\(id)","state":"waiting_for_idle","canForce":true,"blockers":[{"kind":"active_session_turns","count":2,"details":[{"project":"Demo","session":"Build","reason":"blocked","elapsedSeconds":75}]}]}

        {"operationId":"\(id)","state":"cancelled"}
        """ + "\n"
        let version = try #require(try offer().target)
        let result = try await BackendUpgradePacket.receive(stream(text), operation: id, target: version) { packet in
            #expect(packet.state == .waitingForIdle)
            #expect(packet.state.canCancel)
            #expect(packet.canForce == true)
            #expect(packet.blockers?.first?.kind == "active_session_turns")
            #expect(packet.blockers?.first?.count == 2)
            #expect(packet.blockers?.first?.details?.first?.session == "Build")
            #expect(packet.blockers?.first?.details?.first?.elapsedSeconds == 75)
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

    @Test func watchKeepsOneOperationAndReportsOnlyAcknowledgedProgress() async throws {
        let targetVersion = try #require(try offer().target)
        let operation = id
        let input = stream("""
        {"operationId":"\(operation)","state":"reconnecting","reason":"transfer_stalled","progress":25,"receivedBytes":50,"totalBytes":200,"reusedBytes":400}
        {"operationId":"\(operation)","state":"transferring","progress":50,"receivedBytes":100,"totalBytes":200,"reusedBytes":400,"bytesPerSecond":20}
        {"operationId":"\(operation)","state":"checking_result"}
        {"operationId":"\(operation)","state":"completed","serverId":"\(host)","current":\(target)}
        """ + "\n")
        let transport = try BackendTransport(endpoint: BackendEndpoint(URL(string: "http://127.0.0.1:47321")!),
            data: { _ in throw ClientConnectionError.invalidResponse }, bytes: { request in
                #expect(request.url?.path == "/internal/client-devices/backend-upgrade-watch")
                #expect(request.value(forHTTPHeaderField: "X-Corptie-Local-Client") == "desktop")
                let body = try JSONDecoder().decode([String: String].self, from: #require(request.httpBody))
                #expect(body == ["connectionId": "host", "expectedHostIdentity": "pin",
                                 "operationId": operation.uuidString.lowercased()])
                return (input, HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
            })
        let result = try await BackendUpgradePacket.watch(transport: transport, connectionID: "host",
            expectedHostIdentity: "pin", operation: operation, target: targetVersion) { update in
            switch update.state {
            case .reconnecting:
                #expect(update.state.canCancel)
                #expect(update.reason == .transferStalled)
                #expect(update.receivedBytes == 50)
            case .transferring:
                #expect(update.bytesPerSecond == 20)
                #expect(update.totalBytes == 200)
                #expect(update.reusedBytes == 400)
            case .checkingResult:
                #expect(!update.state.canCancel)
            default: Issue.record("Unexpected progress")
            }
        }
        #expect(result.state == .completed)
    }

    @Test func watchRejectsInvalidCountsAndClassifiesLostStream() async throws {
        let version = try #require(try offer().target)
        let invalid = "{\"operationId\":\"\(id)\",\"state\":\"transferring\",\"totalBytes\":3,\"receivedBytes\":4,\"reusedBytes\":0}\n"
        do {
            _ = try await BackendUpgradePacket.receive(stream(invalid), operation: id, target: version) { _ in }
            Issue.record("Impossible upload progress accepted")
        } catch ClientConnectionError.invalidResponse {}
        do {
            _ = try await BackendUpgradePacket.receive(stream("\n"), operation: id, target: version) { _ in }
            Issue.record("A lost stream completed the operation")
        } catch let error as URLError {
            #expect(error.code == .networkConnectionLost)
        }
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
