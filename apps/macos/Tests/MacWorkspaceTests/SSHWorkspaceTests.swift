import AppKit
import SwiftUI
import XCTest
@testable import CorptieMac

@MainActor
final class SSHWorkspaceTests: XCTestCase {
    private let longCommand = "ssh -i \"/tmp/" + String(repeating: "key directory/", count: 200) + "key\" -p 2222 alice@192.0.2.1"

    func testLongCommandSurvivesInputAndIsDiscardedWhenSelectingAlias() {
        let input = SSHConnectionInput()
        input.enterCommand(longCommand)
        XCTAssertEqual(input.command, longCommand)
        XCTAssertTrue(input.canInspect)
        input.selectAlias("saved-host")
        XCTAssertEqual(input.command, "")
        XCTAssertEqual(input.alias, "saved-host")
        input.enterCommand("\n\t ")
        XCTAssertEqual(input.alias, "")
        XCTAssertFalse(input.canInspect)
    }

    func testConnectionSourceSwitchClearsAllOtherParameters() {
        let input = SSHConnectionInput()
        XCTAssertFalse(input.canInspect)
        input.enterCommand("ssh -p 2222 -i key alice@192.0.2.1")
        XCTAssertTrue(input.canInspect)
        XCTAssertEqual(input.alias, "")
        input.selectAlias("production")
        XCTAssertEqual(input.command, "")
        XCTAssertEqual(input.alias, "production")
        input.enterCommand("ssh bob@192.0.2.2")
        XCTAssertEqual(input.alias, "")
        XCTAssertEqual(input.command, "ssh bob@192.0.2.2")
        input.enterCommand("   ")
        XCTAssertFalse(input.canInspect)
        input.selectAlias("")
        XCTAssertFalse(input.canInspect)
    }

    // Keep the app's request encoding, response decoding and error handling.
    // The replacement is scoped to this client; it never registers a global URL protocol.
    private func fixtureClient(
        _ reply: @escaping @MainActor (String, [String: String]) throws -> (Int, String)
    ) -> SSHWorkspaceHTTPClient {
        SSHWorkspaceHTTPClient(baseURL: URL(string: "http://127.0.0.1:1")!) { request in
            let url = try XCTUnwrap(request.url)
            XCTAssertEqual(request.httpMethod, "POST")
            let body = try JSONDecoder().decode([String: String].self, from: XCTUnwrap(request.httpBody))
            let (status, json) = try reply(url.path, body)
            let response = try XCTUnwrap(HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: nil))
            return (Data(json.utf8), response)
        }
    }

    func testSavedHostHealthFeedback() async throws {
        let client = fixtureClient { path, body in
            XCTAssertEqual(path, "/ssh/connections/backend-health")
            XCTAssertEqual(Set(body.keys), ["connectionId"])
            switch body["connectionId"] {
            case "ready": return (200, #"{"serviceDetected":true,"ready":true,"version":"1.2.3"}"#)
            case "starting": return (200, #"{"serviceDetected":true,"ready":false,"version":"1.2.3"}"#)
            case "absent": return (200, #"{"serviceDetected":false,"ready":false,"version":""}"#)
            case "offline": return (503, #"{"code":"SSH_BACKEND_UNAVAILABLE","error":"SSH connection failed"}"#)
            default: throw URLError(.badURL)
            }
        }
        let ready = try await client.checkHost("ready")
        let starting = try await client.checkHost("starting")
        let absent = try await client.checkHost("absent")
        XCTAssertTrue(ready.serviceDetected && ready.ready)
        XCTAssertTrue(starting.serviceDetected && !starting.ready)
        XCTAssertFalse(absent.serviceDetected)
        XCTAssertEqual(ready.message, "Corptie 1.2.3 · " + L10n("主机已就绪"))
        XCTAssertEqual(starting.message, L10n("SSH 已连通，主机正在初始化"))
        XCTAssertEqual(absent.message, L10n("SSH 已连通，未检测到 Corptie 服务"))
        do {
            _ = try await client.checkHost("offline")
            XCTFail("An SSH failure must not appear as a successful service check")
        } catch {
            XCTAssertEqual(error.localizedDescription, "SSH connection failed")
        }
    }

    func testSwitchAfterProbeRequiresNewFingerprintBeforeConfirming() async throws {
        let input = SSHConnectionInput()
        let command = longCommand
        var paths: [String] = []
        let client = fixtureClient { path, body in
            paths.append(path)
            let byAlias = body["hostAlias"] == "saved-host"
            let source = byAlias ? ["hostAlias": "saved-host"] : ["command": command]
            let pin = byAlias ? "SHA256:alias" : "SHA256:command"
            switch path {
            case "/ssh/connections/inspect":
                XCTAssertEqual(body, source)
                return (200, #"{"hostAlias":"fixture","target":{"hostname":"127.0.0.1","port":"2222","user":"alice"},"keys":[{"algorithm":"ssh-ed25519","fingerprint":"\#(pin)"}]}"#)
            case "/ssh/connections/test":
                XCTAssertEqual(body, source.merging(["fingerprint": pin]) { _, new in new })
                return (200, #"{"connected":true,"serviceDetected":\#(!byAlias)}"#)
            case "/ssh/connections":
                XCTAssertEqual(body, ["hostAlias": "saved-host", "fingerprint": "SHA256:alias", "label": "fixture", "verifyConnection": "yes"])
                return (201, #"{"connection":{"connectionId":"ssh:fixture","label":"fixture","hostAlias":"saved-host","hostIdentity":"key"}}"#)
            default: throw URLError(.badURL)
            }
        }
        input.enterCommand("   ")
        try await input.test(using: client)
        XCTAssertTrue(paths.isEmpty)
        input.enterCommand(command)
        try await input.test(using: client)
        XCTAssertEqual(input.serviceDetected, true)
        XCTAssertNil(input.savedConnection)
        input.selectAlias("saved-host")
        XCTAssertNil(input.serviceDetected)
        try await input.confirm(using: client)
        XCTAssertNil(input.savedConnection)
        XCTAssertEqual(paths, ["/ssh/connections/inspect", "/ssh/connections/test"])
        try await input.test(using: client)
        XCTAssertEqual(input.serviceDetected, false)
        try await input.confirm(using: client)
        XCTAssertEqual(input.savedConnection?.id, "ssh:fixture")
        XCTAssertNil(input.serviceDetected)
        try await input.confirm(using: client)
        XCTAssertEqual(paths.filter { $0 == "/ssh/connections" }.count, 1)
        input.enterCommand(command)
        XCTAssertNil(input.savedConnection)
    }

    func testRejectedTestAndConfirmationLeaveNoSuccessfulReview() async throws {
        let input = SSHConnectionInput()
        let command = "ssh -p 2222 alice@127.0.0.1"
        input.enterCommand(command)
        var loginAllowed = false
        var saves = 0
        let client = fixtureClient { path, body in
            XCTAssertEqual(body["command"], command)
            XCTAssertNil(body["hostAlias"])
            switch path {
            case "/ssh/connections/inspect":
                return (200, #"{"hostAlias":"fixture","target":{"hostname":"127.0.0.1","port":"2222","user":"alice"},"keys":[{"algorithm":"ssh-ed25519","fingerprint":"SHA256:abc"}]}"#)
            case "/ssh/connections/test":
                if loginAllowed { return (200, #"{"connected":true,"serviceDetected":true}"#) }
                return (409, #"{"code":"SSH_LOGIN_FAILED","error":"Login refused"}"#)
            case "/ssh/connections":
                saves += 1
                XCTAssertEqual(body["fingerprint"], "SHA256:abc")
                XCTAssertEqual(body["verifyConnection"], "yes")
                return (409, #"{"code":"SSH_HOST_KEY_CHANGED","error":"Host key changed"}"#)
            default: throw URLError(.badURL)
            }
        }
        do {
            try await input.test(using: client)
            XCTFail("A refused login must fail the test")
        } catch {
            XCTAssertEqual(error.localizedDescription, "Login refused")
        }
        XCTAssertNil(input.serviceDetected)
        try await input.confirm(using: client)
        XCTAssertEqual(saves, 0)
        loginAllowed = true
        try await input.test(using: client)
        XCTAssertEqual(input.serviceDetected, true)
        do {
            try await input.confirm(using: client)
            XCTFail("A changed key must not be saved")
        } catch {
            XCTAssertEqual(error.localizedDescription, "Host key changed")
        }
        XCTAssertNil(input.serviceDetected)
        XCTAssertNil(input.savedConnection)
        try await input.confirm(using: client)
        XCTAssertEqual(saves, 1)
    }

    func testDelayedProbeDoesNotRestorePreviousConfirmation() async throws {
        let input = SSHConnectionInput()
        input.selectAlias("first")
        let client = fixtureClient { path, _ in
            switch path {
            case "/ssh/connections/inspect":
                return (200, #"{"hostAlias":"first","target":{"hostname":"127.0.0.1","port":"22","user":"alice"},"keys":[{"algorithm":"ssh-ed25519","fingerprint":"SHA256:first"}]}"#)
            case "/ssh/connections/test":
                input.enterCommand("ssh alice@127.0.0.1")
                input.selectAlias("first")
                return (200, #"{"connected":true,"serviceDetected":true}"#)
            default: throw URLError(.badURL)
            }
        }
        try await input.test(using: client)
        XCTAssertNil(input.serviceDetected)
        try await input.confirm(using: client)
        XCTAssertNil(input.savedConnection)
    }

    // Opt in only in an allocated local verification slot. SSH is real. The health
    // response is synthetic unless an isolated Corptie service port is supplied.
    func testIsolatedLoopbackProbeAndConfirmation() async throws {
        let environment = ProcessInfo.processInfo.environment
        guard environment["CORPTIE_RUN_SSH_LOOPBACK"] == "1" else {
            throw XCTSkip("Set CORPTIE_RUN_SSH_LOOPBACK=1 to run the isolated OpenSSH fixture.")
        }
        let apps = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let process = Process()
        let output = Pipe()
        let lifetime = Pipe()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/env")
        process.arguments = ["node", apps.appending(path: "backend/tests/fixtures/sshWorkspaceLoopback.mjs").path]
        let allowed = ["PATH", "TMPDIR", "USER", "LOGNAME", "CORPTIE_RUN_SSH_LOOPBACK", "CORPTIE_SSH_TEST_SERVICE_PORT"]
        process.environment = environment.filter { allowed.contains($0.key) }
        process.standardOutput = output
        process.standardInput = lifetime
        try process.run()
        defer {
            try? lifetime.fileHandleForWriting.close()
            process.waitUntilExit()
            XCTAssertEqual(process.terminationStatus, 0)
        }
        struct Fixture: Decodable { let base: URL; let alias: String; let command: String }
        var lines = output.fileHandleForReading.bytes.lines.makeAsyncIterator()
        let firstLine = try await lines.next()
        let fixture = try JSONDecoder().decode(Fixture.self, from: Data(try XCTUnwrap(firstLine).utf8))
        guard fixture.base.host == "127.0.0.1", fixture.base.scheme == "http",
              let port = fixture.base.port, port != 47321 else { throw URLError(.badURL) }
        let ready = SSHWorkspaceHTTPClient(baseURL: fixture.base.appending(path: "ready"))
        let absent = SSHWorkspaceHTTPClient(baseURL: fixture.base.appending(path: "absent"))
        let offline = SSHWorkspaceHTTPClient(baseURL: fixture.base.appending(path: "offline"))
        let initial = try await ready.listConnections()
        XCTAssertEqual(initial.aliases, [fixture.alias])
        XCTAssertTrue(initial.connections.isEmpty)
        let input = SSHConnectionInput()
        input.selectAlias(fixture.alias)
        try await input.test(using: absent)
        XCTAssertEqual(input.serviceDetected, false)
        input.enterCommand(fixture.command)
        XCTAssertNil(input.serviceDetected)
        try await input.test(using: ready)
        XCTAssertEqual(input.serviceDetected, true)
        let beforeSave = try await ready.listConnections()
        XCTAssertTrue(beforeSave.connections.isEmpty)
        try await input.confirm(using: ready)
        let saved = try XCTUnwrap(input.savedConnection)
        let afterSave = try await ready.listConnections()
        XCTAssertEqual(afterSave.connections, [saved])
        let status = try await ready.checkHost(saved.id)
        XCTAssertTrue(status.message.hasSuffix(" · " + L10n("主机已就绪")))
        let missing = try await absent.checkHost(saved.id)
        XCTAssertEqual(missing.message, L10n("SSH 已连通，未检测到 Corptie 服务"))
        input.selectAlias(fixture.alias)
        try await input.test(using: ready)
        do {
            try await input.confirm(using: offline)
            XCTFail("Registration must fail once the fixture sshd has stopped")
        } catch {
            XCTAssertEqual((error as NSError).domain, "SSHWorkspace")
            XCTAssertEqual(error.localizedDescription, "SSH 连接失败，请检查用户、密钥、主机指纹和远端服务。")
        }
        XCTAssertNil(input.savedConnection)
        XCTAssertNil(input.serviceDetected)
        do {
            _ = try await offline.checkHost(saved.id)
            XCTFail("A stopped sshd must not be reported as a missing service")
        } catch {
            XCTAssertEqual((error as NSError).domain, "SSHWorkspace")
            XCTAssertTrue(error.localizedDescription.contains("SSH 连接失败"))
        }
        let finalList = try await ready.listConnections()
        XCTAssertEqual(finalList.connections, [saved])
        print("SSH loopback health source:", environment["CORPTIE_SSH_TEST_SERVICE_PORT"] == nil ? "fixture" : "allocated service")
    }

    func testLocalWorkspaceDecodingKeepsExistingExecutionBehavior() throws {
        let workspace = try JSONDecoder().decode(WorkspaceResource.self, from: Data(#"{"workspaceId":"workspace:local","kind":"linkedLocal","ownership":"userManaged","rootPath":"/local","canonicalRootPath":"/local","status":"ready"}"#.utf8))
        XCTAssertNil(workspace.location)
        XCTAssertTrue(workspace.supportsProjectExecution)
    }

    func testRemoteConnectionDoesNotImplyVerifiedExecution() throws {
        let workspace = try JSONDecoder().decode(WorkspaceResource.self, from: Data(#"{"workspaceId":"workspace:ssh","kind":"sshRemote","ownership":"externalManaged","rootPath":"/remote/repo","canonicalRootPath":"/remote/repo","status":"pending","location":{"transport":"ssh","connectionId":"ssh:host","hostIdentity":"host:key","hostLabel":"Development","hostAlias":"dev","rootPath":"/remote/repo","identity":"ssh-workspace:one","connectionState":"connected","cwdIsSandbox":false,"executionSupported":false}}"#.utf8))
        XCTAssertFalse(workspace.supportsProjectExecution)
        XCTAssertEqual(workspace.location?.connectionState, "connected")
        XCTAssertEqual(workspace.location?.cwdIsSandbox, false)
        let roundtrip = try JSONDecoder().decode(WorkspaceResource.self, from: JSONEncoder().encode(workspace))
        XCTAssertEqual(roundtrip, workspace)
    }

    func testNativeConfigurationFormLayoutAndSnapshot() async throws {
        _ = NSApplication.shared
        let input = SSHConnectionInput()
        let host = NSHostingView(rootView: SSHWorkspaceSetupView(workspaceId: .constant(nil), hostSetup: true, input: input, client: OfflineSSHWorkspaceAPI())
            .background(Color(nsColor: .windowBackgroundColor)))
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 520, height: 430), styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.appearance = NSAppearance(named: .aqua)
        window.contentView = host
        defer { window.contentView = nil; window.close() }
        func checkSize(_ state: String) {
            host.layoutSubtreeIfNeeded()
            let size = host.fittingSize
            XCTAssertEqual(size.width, 520, accuracy: 1, state)
            XCTAssertGreaterThan(size.height, 150, state)
            XCTAssertLessThanOrEqual(size.height, 430, state)
        }
        checkSize("empty alias list")
        input.enterCommand(longCommand)
        let client = fixtureClient { path, _ in
            switch path {
            case "/ssh/connections/inspect":
                return (200, #"{"hostAlias":"fixture","target":{"hostname":"127.0.0.1","port":"2222","user":"alice"},"keys":[{"algorithm":"ssh-ed25519","fingerprint":"SHA256:abc"}]}"#)
            case "/ssh/connections/test": return (200, #"{"connected":true,"serviceDetected":false}"#)
            default: throw URLError(.badURL)
            }
        }
        try await input.test(using: client)
        await Task.yield()
        XCTAssertEqual(input.serviceDetected, false)
        checkSize("long command and confirmation")
        let started = ContinuousClock.now
        for _ in 0..<50 {
            host.needsLayout = true
            host.layoutSubtreeIfNeeded()
        }
        print("SSH native Form 50 layouts: \(started.duration(to: .now))")
        let bitmap = try XCTUnwrap(host.bitmapImageRepForCachingDisplay(in: host.bounds))
        host.cacheDisplay(in: host.bounds, to: bitmap)
        let data = try XCTUnwrap(bitmap.representation(using: .png, properties: [:]))
        XCTAssertFalse(data.isEmpty)
    }

    func testRemoteInventoryDecodingRetainsBranchAndUnknownDirectoryFlags() throws {
        let json = #"{"observation":{"rootPath":"/remote","observedAt":"2026-09-06T00:00:00Z","worktrees":[{"path":"/remote/task","headOid":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","branchRef":"refs/heads/task","detached":false,"locked":true,"prunable":true}]}}"#
        let envelope = try JSONDecoder().decode(SSHWorkspaceObservationEnvelope.self, from: Data(json.utf8))
        let tree = try XCTUnwrap(envelope.observation?.worktrees.first)
        XCTAssertEqual(tree.branchRef, "refs/heads/task")
        XCTAssertTrue(tree.locked)
        XCTAssertTrue(tree.prunable)
    }
}

@MainActor
private struct OfflineSSHWorkspaceAPI: SSHWorkspaceAPI {
    func checkHost(_ connectionId: String) async throws -> SSHHostHealth { throw URLError(.notConnectedToInternet) }
    func removeConnection(_ id: String) async throws { throw URLError(.notConnectedToInternet) }
    func observation(workspaceId: String) async throws -> SSHWorkspaceObservationEnvelope { .init(observation: nil) }
    func probe(workspaceId: String) async throws -> SSHWorkspaceObservationEnvelope { throw CancellationError() }
    func listConnections() async throws -> SSHConnectionsEnvelope { .init(connections: [], aliases: []) }
    func inspectCommand(_ command: String) async throws -> SSHHostInspection { throw CancellationError() }
    func registerCommand(_ command: String, label: String, fingerprint: String) async throws -> SSHConnectionEnvelope { throw CancellationError() }
    func inspectAlias(_ alias: String) async throws -> SSHHostInspection { throw CancellationError() }
    func testConnection(source: String, fingerprint: String) async throws -> Bool { throw CancellationError() }
    func registerConnection(alias: String, label: String, fingerprint: String) async throws -> SSHConnectionEnvelope { throw CancellationError() }
    func registerWorkspace(connectionId: String, rootPath: String) async throws -> WorkspaceRegistrationEnvelope { throw CancellationError() }
}
