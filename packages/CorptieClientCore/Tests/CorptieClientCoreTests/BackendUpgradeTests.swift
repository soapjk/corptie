import Foundation
import Testing
@testable import CorptieClientCore

struct BackendUpgradeTests {
    private let id = UUID()
    private let host = UUID()
    private let target = #"{"version":"0.5.4","commit":"bbbbbbbb","buildId":"second","schemaVersion":44}"#

    private func offer() throws -> BackendUpgradePacket {
        let json = """
        {"state":"available","inspectionId":"\(id)","adoption":false,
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
        #expect(result.needsBackup)
        #expect(result.current?.label != result.target?.label)
        let missing = try JSONDecoder().decode(BackendUpgradePacket.self, from: Data(#"{"state":"available"}"#.utf8))
        #expect(!missing.canUpgrade)
        #expect(BackendUpgradePacket.State.verifying.canCancel)
        #expect(!BackendUpgradePacket.State.activating.canCancel)
        #expect(!BackendUpgradePacket.State.backingUp.canCancel)
        #expect(!BackendUpgradePacket.State.recoveryRequired.canCancel)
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
