import Testing
@testable import CorptieMac

@MainActor
struct ConsoleTaskSelectionPolicyTests {
    @Test
    func archivedTaskIsNotAnActiveSelectionUntilRestored() {
        var task = makeTask(id: "task:archived", projectID: "project:current")
        task.archived = true
        #expect(!ConsoleTaskSelectionPolicy.isValidSelection(task: task, selectedProjectID: task.projectId))
        task.archived = false
        #expect(ConsoleTaskSelectionPolicy.isValidSelection(task: task, selectedProjectID: task.projectId))
    }

    @Test
    func preservesAnActiveTaskWithoutASessionAsAValidSelection() {
        let task = makeTask(id: "task:target", projectID: "project:current")

        #expect(ConsoleTaskSelectionPolicy.isValidSelection(
            task: task,
            selectedProjectID: "project:current"
        ))
        #expect(ConsoleTaskSelectionPolicy.session(for: task, in: []) == nil)
    }

    @Test
    func rejectsAStaleCurrentSessionThatBelongsToAnotherTask() {
        let task = makeTask(
            id: "task:target",
            projectID: "project:current",
            currentSessionID: "session:stale"
        )
        let stale = makeSession(
            id: "session:stale",
            workerSessionID: "task:other",
            projectID: "project:current"
        )
        let matching = makeSession(
            id: "session:matching",
            workerSessionID: task.id,
            projectID: task.projectId
        )

        #expect(ConsoleTaskSelectionPolicy.session(
            for: task,
            in: [stale, matching]
        )?.id == matching.id)
    }

    @Test
    func openingAnAssignedTaskWithoutASessionDoesNotCreateFromTheUI() {
        var task = makeTask(id: "task:target", projectID: "project:current")
        task.mainRoleId = " agent:owner "

        #expect(ConsoleTaskOpenDecision.resolve(
            task: task,
            session: nil
        ) == .showWithoutSession)
    }

    @Test
    func openingATaskWithASessionSelectsItWithoutCreatingAnother() {
        let task = makeTask(id: "task:target", projectID: "project:current")
        let session = makeSession(
            id: "session:current",
            workerSessionID: task.id,
            projectID: task.projectId
        )

        #expect(ConsoleTaskOpenDecision.resolve(
            task: task,
            session: session
        ) == .selectSession(id: session.id))
    }

    private func makeTask(
        id: String,
        projectID: String,
        currentSessionID: String? = nil
    ) -> CorptieWorkerSession {
        var value = CorptieWorkerSession(
            id: id,
            projectId: projectID,
            title: "Task",

            priority: "medium",
            lifecycleState: "todo",
            mainRoleId: nil,
            currentSessionId: currentSessionID,
            executionStatus: "idle",
            createdAt: "2026-09-04T00:00:00Z",
            updatedAt: "2026-09-04T00:00:00Z"
        )
        value.logicalSessionId = "logical:" + id
        return value
    }

    private func makeSession(
        id: String,
        workerSessionID: String,
        projectID: String
    ) -> TaskSession {
        var value = TaskSession(
            id: id,
            title: id,
            agent: "Agent",
            roleId: "agent:one",
            sessionKind: .worker,
            projectId: projectID,
            workerSessionId: workerSessionID,
            status: .complete,
            progress: 1,
            summary: "",
            suggestedOptions: nil,
            suggestedPrompt: nil,
            activityStatus: nil,
            updatedAt: "2026-09-04T00:00:00Z",
            accent: .cyan,
            archived: false,
            pinned: false,
            sortOrder: nil,
            capabilities: nil,
            external: nil,
            actions: nil
        )
        value.logicalSessionId = "logical:" + workerSessionID
        return value
    }
}
