import Testing
@testable import CorptieClientCore

struct TaskSessionActivityTests {
    @Test func workActivityRequiresALiveWorkerInTheBoundProject() throws {
        func binding(owner: String? = nil, row: String? = "session:one", archived: Bool = false,
                     state: String = "in_progress", purpose: SessionPurpose? = nil) -> TaskActivityBinding? {
            TaskActivityBinding(taskID: "t", projectID: "p", logicalSessionID: owner, currentSessionID: row,
                                archived: archived, lifecycleState: state, purpose: purpose)
        }
        let legacy = try #require(binding())
        let logical = try #require(binding(owner: "session:one", row: "old"))
        #expect(legacy.key == .row("session:one"))
        #expect(logical.key == .logical("session:one"))
        #expect(legacy.key != logical.key)
        #expect(binding(row: nil) == nil)
        #expect(binding(archived: true) == nil)
        #expect(binding(state: "done") == nil)
        #expect(binding(purpose: .coordinationShadow) == nil)

        for candidate in [legacy, logical] {
            func matches(task: String? = "t", project: String? = "p", kind: String? = "worker",
                         purpose: SessionPurpose? = nil, archived: Bool = false, state: String? = nil) -> Bool {
                candidate.matches(taskID: task, projectID: project, kind: kind, purpose: purpose,
                                  archived: archived, lifecycleState: state)
            }
            #expect(matches())
            #expect(matches(kind: nil))
            #expect(!matches(project: "other"))
            #expect(!matches(task: "history"))
            #expect(!matches(kind: "projectChat"))
            #expect(!matches(kind: "assistantChat"))
            #expect(!matches(purpose: .coordinationShadow))
            #expect(!matches(archived: true))
            #expect(!matches(state: "done"))
        }
    }

    @Test func executionMappingAndBindingAreIndependentOfTaskLifecycle() {
        for (raw, expected) in [("running", TaskSessionActivity.processing), ("blocked", .waitingForInput),
            ("completed", .idle), ("cancelled", .interrupted), ("failed", .failed), ("paused", .paused)] {
            #expect(TaskSessionActivity.resolve(hasBinding: true, sessionExecutionStatus: raw,
                taskExecutionStatus: "running") == expected)
            #expect(TaskSessionActivity.resolve(hasBinding: true, sessionExecutionStatus: nil,
                taskExecutionStatus: raw) == expected)
        }
        #expect(TaskSessionActivity.resolve(hasBinding: false, sessionExecutionStatus: nil,
            taskExecutionStatus: "running") == .noSession)
        #expect(TaskSessionActivity.resolve(hasBinding: true, sessionExecutionStatus: "new-state",
            taskExecutionStatus: "running") == .unknown)
        #expect(TaskSessionActivity.resolve(hasBinding: true, sessionExecutionStatus: " INTERRUPTED ",
            taskExecutionStatus: nil) == .interrupted)
    }

    @Test func indicatorUsesDesktopColorsAndDoesNotLetLifecycleOverrideKnownExecution() {
        #expect(TaskSessionActivity.idle.indicatorTone(lifecycleState: "failed") == .secondary)
        #expect(TaskSessionActivity.failed.indicatorTone(lifecycleState: "active") == .red)
        #expect(TaskSessionActivity.interrupted.indicatorTone() == .secondary)
        #expect(TaskSessionActivity.processing.indicatorTone() == .connected)
        #expect(TaskSessionActivity.paused.indicatorTone() == .orange)
        #expect(TaskSessionActivity.noSession.indicatorTone(lifecycleState: "complete") == .green)
        #expect(TaskSessionActivity.unknown.indicatorTone(lifecycleState: "active") == .connected)
        #expect(TaskSessionActivity.noSession.indicatorTone() == .secondary)
    }
}
