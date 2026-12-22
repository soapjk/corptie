import Foundation
import Testing
@testable import CorptieMac

struct CorptieTaskDeletionInteractionTests {
    @Test func deletionUsesTheSelectedRowAndNeverFallsBackToAnotherOwner() throws {
        let decoder = JSONDecoder()
        var task = try decoder.decode(CorptieWorkerSession.self, from: Data(#"{"id":"task:a","projectId":"p","title":"A","priority":"high","lifecycleState":"active","resourceVersion":1,"revision":1,"createdAt":"","updatedAt":""}"#.utf8))
        var row = try decoder.decode(TaskSession.self, from: Data(#"{"id":"session:legacy","logicalSessionId":"logical:row","workerSessionId":"task:a","projectId":"p","title":"A","agent":"a","status":"complete","progress":1,"summary":"","updatedAt":"","accent":"mint"}"#.utf8))
        let inspected = task.deletionTarget(for: row)
        #expect(task.logicalSessionId == nil)
        task.logicalSessionId = "logical:changed"
        #expect(inspected.logicalSessionId == "logical:row")
        #expect(task.deletionTarget(for: nil).logicalSessionId == "logical:changed")
        row.workerSessionId = "task:other"
        #expect(task.deletionTarget(for: row).logicalSessionId == nil)
        row.workerSessionId = task.id
        row.projectId = "other"
        #expect(task.deletionTarget(for: row).logicalSessionId == nil)
        row.projectId = task.projectId
        row.sessionPurpose = .coordinationShadow
        #expect(task.deletionTarget(for: row).logicalSessionId == nil)
        row.sessionPurpose = .ordinary
        row.logicalSessionId = nil
        #expect(task.deletionTarget(for: row).logicalSessionId == nil)
    }

    @Test func recoveryPlanDecodesWithoutWeakeningTheBlocker() throws {
        let data = Data(#"{"workerSessionId":"task:one","status":"blocked","retryable":true,"associatedSessionCount":1,"recoveryAvailable":true,"risks":[],"blockers":[{"code":"TASK_DELETE_SCOPE_INVALID","message":"目标已被替换"}]}"#.utf8)
        let plan = try JSONDecoder().decode(CorptieWorkerSessionDeletionPlan.self, from: data)
        #expect(plan.recoveryAvailable == true)
        #expect(plan.blockers.first?.code == "TASK_DELETE_SCOPE_INVALID")
    }
    @Test func forceDeletionUsesRiskConfirmationWithoutTextEntry() throws {
        let desktop = try warRoomSource("WorkTasks/TaskDeletionConfirmation.swift")
        let package = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let mobile = try String(contentsOf: package.appendingPathComponent("../ipad/Sources/PadEntityMenus.swift"), encoding: .utf8)
        for source in [desktop, mobile] {
            #expect(source.contains("TaskDeletionConfirmationPolicy.isTaskLevelBlocker"))
            #expect(source.contains("删除此会话及其子会话；已合入父分支的代码不受影响。"))
        }
        #expect(!desktop.contains("TextField("))
        #expect(desktop.contains("onDelete(true, deleteWorktree, artifactDisposition, options)"))
        #expect(mobile.contains("request.acknowledgeDataLoss = true"))
        let mobileDeletion = try #require(mobile.components(separatedBy: "struct PadDeleteTaskSheet: View").last)
        #expect(!mobileDeletion.contains("TextField("))
        let worktree = try warRoomSource("ProjectWorkspace/WorktreeOperationViews.swift")
        let worktreeDeletion = try #require(worktree.components(separatedBy: "struct ForceDeleteWorktreeConfirmationView: View").last?.components(separatedBy: "struct WorktreeCommitReviewView").first)
        #expect(!worktreeDeletion.contains("TextField("))
        #expect(worktreeDeletion.contains("onConfirm()"))
    }
    @Test
    func taskCardsExposeTheSafeDeletionFlowFromAContextMenu() throws {
        let contents = try warRoomSource("WorkTasks/TaskBoardViews.swift")

        #expect(contents.contains(".contextMenu {"))
        #expect(!contents.contains("Button(L10n(\"Open Details\"), systemImage: \"sidebar.right\")"))
        #expect(contents.contains("Button(L10n(\"编辑\"), systemImage: \"square.and.pencil\")"))
        #expect(contents.contains("Label(L10n(\"删除 CorptieTask\"), systemImage: \"trash\")"))
        #expect(contents.contains("onRequestDeletion(item)"))
        #expect(contents.contains(".disabled(pendingDeletionIds.contains(item.id))"))
        #expect(contents.contains(".contentShape(Rectangle())"))
    }

    @Test
    func projectRowsExposeFullWidthEditAndDeleteContextActions() throws {
        let contents = try warRoomSource()

        #expect(contents.contains("Button(L10n(\"View Tasks\"), systemImage: \"rectangle.grid.1x2\")"))
        #expect(contents.contains("projectPendingEdit = project"))
        #expect(contents.contains("projectPendingDeletion = project"))
        #expect(contents.contains("private func deleteProject(_ project: Project) async"))

        let clientSource = try entityAPIClientSource()
        #expect(clientSource.contains("!(200..<300).contains(http.statusCode)"))
        #expect(clientSource.contains("envelope?.displayMessage ?? L10n(\"Unable to delete Project.\")"))
    }

    @Test
    func productionConsoleProjectAvatarsAndTaskRowsExposeContextActions() throws {
        let source = try unifiedConsoleSource()

        #expect(source.contains("var projectOutlineList: some View"))
        #expect(source.contains("projectPendingEdit = project"))
        #expect(source.contains("projectPendingDeletion = project"))
        #expect(source.contains("func taskRow(_ task: CorptieWorkerSession, ownsContextMenu: Bool = true"))
        #expect(!source.contains("Button(L10n(\"Open Details\"), systemImage: \"sidebar.right\")"))
        #expect(source.contains("taskPendingEdit = task"))
        #expect(source.contains("taskDeletionPresentation = task"))
    }

    @Test func deletionInspectionRunsInsideThePresentedSheetAtEveryDesktopEntryPoint() throws {
        let sources = try [warRoomSource(), warRoomSource("WorkTasks/CorptieTaskDetailView.swift"), unifiedConsoleSource()]
        for source in sources {
            #expect(source.contains("TaskDeletionInspectionView(task: task"))
            #expect(!source.contains("await client.inspectWorkerSessionDeletion"))
        }
    }

    @Test
    func confirmedDeletionDismissesTheSheetBeforeStartingBackgroundWork() throws {
        let contents = try warRoomSource()
        let functionStart = try #require(contents.range(of: "private func enqueueDeletion("))
        let functionEnd = try #require(contents.range(
            of: "private func deletionNoticeView",
            range: functionStart.upperBound..<contents.endIndex
        ))
        let functionBody = contents[functionStart.lowerBound..<functionEnd.lowerBound]

        let dismiss = try #require(functionBody.range(of: "deletionPresentation = nil"))
        let backgroundTask = try #require(functionBody.range(of: "BackgroundTaskCenter.shared.start("))
        let request = try #require(functionBody.range(of: "client.deleteWorkerSession("))
        #expect(dismiss.lowerBound < backgroundTask.lowerBound)
        #expect(backgroundTask.lowerBound < request.lowerBound)
        #expect(functionBody.contains("return .failure"))
        #expect(functionBody.contains("return .success"))
        #expect(functionBody.contains("tasks.removeAll { $0.id == task.id }"))
    }

    @Test
    func deletionFailureEnvelopeKeepsTheBackendReasonForPresentation() throws {
        let data = Data(#"{"error":"CorptieTask 仍绑定不可随之删除的 Artifact：验收证据。","code":"TASK_DELETE_BLOCKED"}"#.utf8)
        let envelope = try JSONDecoder().decode(EntityErrorEnvelope.self, from: data)
        #expect(envelope.code == "TASK_DELETE_BLOCKED")
        #expect(envelope.displayMessage == "CorptieTask 仍绑定不可随之删除的 Artifact：验收证据。")

        let clientSource = try entityAPIClientSource()
        #expect(clientSource.contains("envelope?.displayMessage ?? L10n(\"Unable to inspect CorptieTask deletion.\")"))
        #expect(clientSource.contains("envelope?.displayMessage ?? L10n(\"Unable to delete CorptieTask.\")"))
    }

    @Test
    func deletionConfirmationWarnsThatSessionsAndConversationHistoryArePermanent() throws {
        let contents = try warRoomSource("WorkTasks/TaskDeletionConfirmation.swift")

        #expect(contents.contains("plan.associatedSessionCount"))
        #expect(contents.contains("关联会话及完整会话历史"))
        #expect(contents.contains("此操作无法撤销"))
        #expect(contents.contains("@State private var deleteWorktree = true"))
        #expect(contents.contains("@State private var artifactDisposition: CorptieWorkerSessionArtifactDisposition = .delete"))
        #expect(contents.contains("移入项目层级"))
        #expect(contents.contains("留在原地"))
    }

    @Test
    func selectingASessionReusesReadyBindingStateAndProbesOnlyWhenNotReady() throws {
        let source = try backendClientSource()
            + warRoomSource("Backend/BackendClientSelection.swift")

        #expect(source.contains("/preparation"))
        #expect(source.contains("selectionRequiresProviderBindingVerification"))
        #expect(source.contains("sessionIsReady: self.selectedSession?.isReady == true"))
        #expect(source.contains("bindingVerificationSessionIDs.insert(session.id)"))
        #expect(source.contains("bindingVerificationSessionIDs.contains(id) { return false }"))
        #expect(source.contains("await AppStateSyncController.shared.refreshSnapshot()"))
    }

    private func warRoomSource(_ fileName: String = "WarRoomView.swift") throws -> String {
        let source = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/CopetsMac/\(fileName)")
        return try String(contentsOf: source, encoding: .utf8)
    }

    private func unifiedConsoleSource() throws -> String {
        let testsURL = URL(fileURLWithPath: #filePath)
        let packageRoot = testsURL
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        return try ["UnifiedConsoleView.swift", "Console/UnifiedConsoleOutline.swift", "Console/UnifiedConsoleWorkTaskList.swift"]
            .map { try String(contentsOf: packageRoot.appendingPathComponent("Sources/CopetsMac/\($0)"), encoding: .utf8) }
            .joined(separator: "\n")
    }

    private func entityAPIClientSource() throws -> String {
        let source = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/CopetsMac/EntityAPIClient.swift")
        return try String(contentsOf: source, encoding: .utf8)
    }

    private func backendClientSource() throws -> String {
        let source = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/CopetsMac/BackendClient.swift")
        return try String(contentsOf: source, encoding: .utf8)
    }
}
