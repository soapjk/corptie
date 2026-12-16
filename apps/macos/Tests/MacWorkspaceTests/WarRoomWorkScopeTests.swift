import Testing
@testable import CorptieMac

struct WarRoomProjectScopeTests {
    @Test func defaultsToAllWhenThereIsNoSavedProject() {
        #expect(WarRoomProjectScope.restoredSelection(
            savedId: nil,
            projects: [project(id: "project:one")]
        ) == WarRoomProjectScope.allSelectionId)
    }

    @Test func restoresAllOrAnExistingProjectButNotADeletedProject() {
        let projects = [project(id: "project:one")]
        #expect(WarRoomProjectScope.restoredSelection(
            savedId: WarRoomProjectScope.allSelectionId,
            projects: projects
        ) == WarRoomProjectScope.allSelectionId)
        #expect(WarRoomProjectScope.restoredSelection(
            savedId: "project:one",
            projects: projects
        ) == "project:one")
        #expect(WarRoomProjectScope.restoredSelection(
            savedId: "project:deleted",
            projects: projects
        ) == WarRoomProjectScope.allSelectionId)
    }
}

private func project(id: String) -> Project {
    Project(
        id: id,
        workspaceId: "workspace:\(id)",
        name: id,
        description: "",
        status: "active",
        profile: "general",
        tags: [],
        contributorRoleIds: [],
        createdAt: "2026-08-19T00:00:00Z",
        updatedAt: "2026-08-19T00:00:00Z"
    )
}
