import XCTest
@testable import CorptieMac

final class BackendResponseDecoderTests: XCTestCase {
    func testSavedSessionWorkspaceWinsOverProviderProcessDirectory() {
        XCTAssertEqual(
            BackendResponseDecoder.preferredWorkspacePath(
                authoritativePath: "/Volumes/T9/projects/corptie",
                providerPath: "/Applications/Corptie.app/Contents/Resources/backend"
            ),
            "/Volumes/T9/projects/corptie"
        )
    }

    func testProviderWorkspaceIsUsedWhenNoSavedSessionWorkspaceExists() {
        XCTAssertEqual(
            BackendResponseDecoder.preferredWorkspacePath(
                authoritativePath: nil,
                providerPath: "/Volumes/T9/projects/new-project"
            ),
            "/Volumes/T9/projects/new-project"
        )
    }

    func testRoutedWorkspaceWinsOverLegacyAndProviderPaths() {
        XCTAssertEqual(
            BackendResponseDecoder.preferredWorkspacePath(
                authoritativePath: "/repo/source",
                providerPath: "/Applications/Corptie/backend",
                workspacePath: "/repo/feature worktree"
            ),
            "/repo/feature worktree"
        )
    }

    func testSessionWorkspaceProjectionDecodesStableLogicalRoute() async throws {
        let data = Data(
            """
            {
              "sessions": [{
                "id": "codex:stable-ui",
                "title": "Stable UI",
                "workId": "work:existing",
                "sessionKind": "workChat",
                "agent": "Codex",
                "status": "complete",
                "progress": 1,
                "summary": "Done",
                "updatedAt": "2026-07-28T00:00:00.000Z",
                "accent": "cyan",
                "external": {
                  "provider": "codex-app-server",
                  "threadId": "thread-after-fork",
                  "cwd": "/repo/feature worktree",
                  "logicalSessionId": "logical:one",
                  "workspace": {
                    "id": "worktree:feature",
                    "repositoryId": "repository:one",
                    "path": "/repo/feature worktree",
                    "availability": "available",
                    "branchName": "feature/workspace",
                    "headOid": "abc123"
                  },
                  "routingVersion": 4
                }
              }]
            }
            """.utf8
        )

        let session = try await BackendResponseDecoder.sessions(from: data).first
        XCTAssertEqual(session?.id, "codex:stable-ui")
        XCTAssertEqual(session?.projectId, "work:existing")
        XCTAssertEqual(session?.resolvedSessionKind, .projectChat)
        XCTAssertEqual(session?.external?.workspace?.repositoryId, "repository:one")
        let encoded = try JSONEncoder().encode(XCTUnwrap(session))
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: encoded) as? [String: Any])
        XCTAssertEqual(object["projectId"] as? String, "work:existing")
        XCTAssertEqual(object["sessionKind"] as? String, "projectChat")
        XCTAssertNil(object["workId"])
        XCTAssertEqual(session?.external?.threadId, "thread-after-fork")
        XCTAssertEqual(session?.external?.logicalSessionId, "logical:one")
        XCTAssertEqual(session?.external?.workspace?.path, "/repo/feature worktree")
        XCTAssertEqual(session?.external?.workspace?.branchName, "feature/workspace")
        XCTAssertEqual(session?.external?.routingVersion, 4)
    }

    func testIntegrationStatusKeepsRepositoryAndProjectBindingsSeparate() throws {
        let fields: [String: Any] = ["eligibleWorktrees": [], "excludedWorktrees": [], "eligibleAgents": []]
        let project = ["id": "work:existing", "name": "Existing project"]
        func decode(_ bindings: [String: Any]) throws -> RepositoryIntegrationStatusResponse {
            let object = fields.merging(bindings) { _, value in value }
            return try JSONDecoder().decode(RepositoryIntegrationStatusResponse.self,
                                            from: JSONSerialization.data(withJSONObject: object))
        }
        for bindings in [["repositoryId": "repository:one", "project": project] as [String: Any],
                         ["projectId": "repository:one", "work": project]] {
            let result = try decode(bindings)
            XCTAssertEqual(result.repositoryId, "repository:one")
            XCTAssertEqual(result.project.id, "work:existing")
        }
        XCTAssertThrowsError(try decode(["projectId": "work:existing", "project": project]))
    }

    func testWorkspaceInventoryEventDecodesNewlyDiscoveredWorktrees() throws {
        let data = Data(
            """
            {
              "payload": {
                "newlyDiscoveredWorkspaces": [{
                  "worktreeId": "worktree:new",
                  "path": "/repo/feature worktree"
                }]
              }
            }
            """.utf8
        )

        let event = try JSONDecoder().decode(WorkspaceInventoryEventEnvelope.self, from: data)
        XCTAssertEqual(event.payload.newlyDiscoveredWorkspaces.first?.worktreeId, "worktree:new")
        XCTAssertEqual(event.payload.newlyDiscoveredWorkspaces.first?.path, "/repo/feature worktree")
    }

    func testSessionActionsDriveBehaviorRegardlessOfProviderBrand() async throws {
        let data = Data(
            """
            {
              "sessions": [
                {
                  "id": "logical:codex",
                  "title": "Codex",
                  "agent": "Codex",
                  "status": "running",
                  "progress": 0.5,
                  "summary": "Working",
                  "transitionState": "sessionRecovery",
                  "updatedAt": "2026-08-08T00:00:00.000Z",
                  "accent": "cyan",
                  "capabilities": { "canSend": false, "canInterrupt": false },
                  "actions": {
                    "prepareExecution": { "available": true },
                    "send": { "available": true },
                    "interrupt": { "available": true },
                    "approve": { "available": false, "reason": "NO_PENDING_APPROVAL" },
                    "switchModel": { "available": true },
                    "switchReasoning": { "available": false, "reason": "CAPABILITY_UNSUPPORTED" },
                    "switchWorkspace": { "available": false, "reason": "TURN_RUNNING", "retryable": true },
                    "switchProvider": { "available": false, "reason": "TURN_RUNNING", "retryable": true }
                  },
                  "external": { "provider": "codex-app-server" }
                },
                {
                  "id": "logical:claude",
                  "title": "Claude",
                  "agent": "Claude",
                  "status": "running",
                  "progress": 0.5,
                  "summary": "Working",
                  "updatedAt": "2026-08-08T00:00:00.000Z",
                  "accent": "mint",
                  "capabilities": { "canSend": false, "canInterrupt": false },
                  "actions": {
                    "prepareExecution": { "available": true },
                    "send": { "available": true },
                    "interrupt": { "available": true },
                    "approve": { "available": false, "reason": "NO_PENDING_APPROVAL" },
                    "switchModel": { "available": true },
                    "switchReasoning": { "available": false, "reason": "CAPABILITY_UNSUPPORTED" },
                    "switchWorkspace": { "available": false, "reason": "TURN_RUNNING", "retryable": true },
                    "switchProvider": { "available": false, "reason": "TURN_RUNNING", "retryable": true }
                  },
                  "external": { "provider": "claude-sdk" }
                }
              ]
            }
            """.utf8
        )

        let sessions = try await BackendResponseDecoder.sessions(from: data)
        XCTAssertEqual(sessions.first?.transitionState, "sessionRecovery")
        XCTAssertEqual(sessions.map(\.canSendNow), [true, true])
        XCTAssertEqual(sessions.map(\.canPrepareExecutionNow), [true, true])
        XCTAssertEqual(sessions.map(\.canInterruptNow), [true, true])
        XCTAssertEqual(sessions.map(\.canSwitchModelNow), [true, true])
    }
}
