import AppKit
import CorptieClientCore
import Foundation
import SwiftUI
import Testing
@testable import CorptieMac

struct CorptieTaskDeletionInteractionTests {
    @Test @MainActor func manualCleanupKeepsDraftsWithNoOpenEditor() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let disk = ComposerDraftImageStore(directory: directory)
        try await disk.save(.init(text: "Unsent", images: []), sessionID: "saved")
        try await disk.save(.init(text: "", images: [], files: [
            .init(id: UUID(), fileName: "notes.txt", byteLength: 10)
        ]), sessionID: "attachment")
        try await disk.save(.init(text: "", images: []), sessionID: "empty")
        let repository = ComposerDraftRepository(imageStore: disk)
        let items = try ["saved", "attachment", "empty"].map { id in
            try JSONDecoder().decode(TaskSessionCleanupItem.self, from: Data("""
                {"workerSessionId":"task-\(id)","logicalSessionId":"task-\(id)","sessionId":"\(id)",
                 "state":"eligible","stamp":"selection-\(id)"}
                """.utf8))
        }
        let protected = try await repository.protectedWorkerSessionIDs(items)
        #expect(protected == ["task-saved", "task-attachment"])
        try await repository.removeDeletedSession("attachment", preserveDraft: true)
        let restored = try await disk.load(sessionID: "attachment")
        #expect(restored?.files?.first?.fileName == "notes.txt")
        try await repository.removeDeletedSession("saved")
        let discarded = try await disk.load(sessionID: "saved")
        #expect(discarded == nil)
        try await repository.removeDeletedSession("empty", preserveDraft: true)
        let empty = try await disk.load(sessionID: "empty")
        #expect(empty == nil)
    }

    @Test @MainActor func completedCleanupPreservesEditsStillWaitingForTheDraftWriter() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let disk = ComposerDraftImageStore(directory: directory)
        let repository = ComposerDraftRepository(imageStore: disk)
        let draft = repository.draft(for: "editing")
        _ = draft.updateFromEditor("Unsent text")
        try await repository.removeDeletedSession("editing", preserveDraft: true)
        let saved = try await disk.load(sessionID: "editing")
        #expect(saved?.text == "Unsent text")
        #expect(!repository.hasPendingWrites)
    }

    @Test func deletionUsesTheSelectedRowAndNeverFallsBackToAnotherOwner() throws {
        let decoder = JSONDecoder()
        var task = try decoder.decode(CorptieWorkerSession.self, from: Data(#"{"id":"task:a","projectId":"p","title":"A","lifecycleState":"active","resourceVersion":1,"revision":1,"createdAt":"","updatedAt":""}"#.utf8))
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
            + warRoomSource("WorkTasks/TaskDeletionReview.swift")
        let package = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let mobile = try String(contentsOf: package.appendingPathComponent("../ipad/Sources/PadEntityMenus.swift"), encoding: .utf8)
        for source in [desktop, mobile] {
            #expect(source.contains("TaskDeletionConfirmationPolicy.isTaskLevelBlocker"))
            #expect(!source.contains("TaskDeletionProcessDetails"))
            #expect(!source.contains("停止进程并删除"))
            #expect(!source.contains("停止后台进程并删除"))
            #expect(source.contains("删除此会话及其子会话；已合入父分支的代码不受影响。"))
        }
        #expect(!desktop.contains("TextField("))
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
        #expect(contents.contains(".disabled(pendingDeletionIds.contains(item.id) || !DesktopTaskSessionDeletion.available"))
        #expect(contents.contains("DesktopTaskSessionDeletion.cleanup.isPending(item.id)"))
        #expect(contents.contains(".taskSessionCleanupRow(DesktopTaskSessionDeletion.cleanup"))
        let detail = try warRoomSource("WorkTasks/CorptieTaskDetailView.swift")
        #expect(detail.contains(".taskSessionCleanupRow(DesktopTaskSessionDeletion.cleanup"))
        for entry in [try warRoomSource(), detail, try unifiedConsoleSource()] {
            #expect(entry.contains("DesktopTaskSessionDeletion.request(task, session: session"))
        }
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
        #expect(source.contains("taskDeletionPresentation = presentation"))
    }

    @Test func deletionInspectionRunsInsideThePresentedSheetAtEveryDesktopEntryPoint() throws {
        let sources = try [warRoomSource(), warRoomSource("WorkTasks/CorptieTaskDetailView.swift"), unifiedConsoleSource()]
        for source in sources {
            #expect(source.contains("TaskDeletionInspectionView(task: presentation.task"))
            #expect(source.contains("cleanupReason: presentation.reason"))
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
    func deletionFailureEnvelopeKeepsTheBackendReasonForPresentation() async throws {
        let data = Data(#"{"error":"CorptieTask 仍绑定不可随之删除的 Artifact：验收证据。","code":"TASK_DELETE_BLOCKED"}"#.utf8)
        let envelope = try JSONDecoder().decode(EntityErrorEnvelope.self, from: data)
        #expect(envelope.code == "TASK_DELETE_BLOCKED")
        #expect(envelope.displayMessage == "CorptieTask 仍绑定不可随之删除的 Artifact：验收证据。")

        let transport = try BackendTransport(endpoint: BackendEndpoint(URL(string: "http://127.0.0.1:47321")!), data: { request in
            (data, HTTPURLResponse(url: request.url!, statusCode: 409, httpVersion: nil, headerFields: nil)!)
        }, bytes: { _ in throw ClientConnectionError.invalidResponse })
        let api = try ClientDesktopWorkerSessionAPI(transport: transport)
        var options = ClientWorkerSessionDeletionOptions()
        options.selection = try JSONDecoder().decode(ClientDeletionSelection.self, from:
            Data(#"{"workerSessionId":"session:a","projectId":"p","sessionIds":["session:a"],"childIds":[],"artifactIds":[],"jobIds":[]}"#.utf8))
        for inspect in [true, false] {
            do {
                if inspect {
                    _ = try await api.inspectDeletion("session:a")
                } else {
                    _ = try await api.delete("session:a", expectedWorkerSessionID: "session:a", projectID: "p",
                                             force: true, deleteWorktree: true, artifactDisposition: "delete", options: options)
                }
                Issue.record("A rejected deletion must surface the service failure")
            } catch let failure as ClientServiceFailure {
                #expect(failure.code == envelope.code)
                #expect(failure.localizedDescription.contains(envelope.displayMessage))
            }
        }
    }

    @MainActor @Test
    func deletionConfirmationWarnsThatSessionsAndConversationHistoryArePermanent() throws {
        let contents = try warRoomSource("WorkTasks/TaskDeletionConfirmation.swift")
        #expect(contents.contains("删除后无法撤销"))
        let plan = deletionPlan()
        #expect(plan.linkedDeletionSummary == [L10nFormat("%d 个子任务", 2),
                                               L10nFormat("%d 个会话及全部历史", 1)].joined(separator: L10n("、")))
        let empty = try JSONDecoder().decode(CorptieWorkerSessionDeletionPlan.self, from: Data(
            #"{"workerSessionId":"session:a","status":"safe","retryable":true,"associatedSessionCount":0,"risks":[],"blockers":[]}"#.utf8))
        #expect(empty.linkedDeletionSummary == nil)
        #expect(empty.codeWarning == nil)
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

    private func deletionPlan(risks: [CorptieWorkerSessionDeletionRisk] = [],
                              blockers: [CorptieWorkerSessionDeletionRisk] = [],
                              branch: String = "task/example", artifactCount: Int = 8) -> CorptieWorkerSessionDeletionPlan {
        let artifacts = (0..<artifactCount).map {
            CorptieWorkerSessionDeletionArtifact(artifactId: "artifact:\($0)", title: "Design \($0)",
                                                  visibility: nil, status: nil)
        }
        let tree = CorptieWorkerSessionDeletionWorktree(
            worktreeId: "tree", path: "/fixtures/\(branch)", branchName: branch, isMain: false,
            dirty: risks.contains { $0.files != nil }, mergedIntoMain: risks.isEmpty, aheadOfMain: risks.isEmpty ? 0 : 9)
        return CorptieWorkerSessionDeletionPlan(
            workerSessionId: "session:a", status: blockers.isEmpty ? (risks.isEmpty ? "safe" : "risky") : "blocked",
            retryable: true, associatedSessionCount: 1, childWorkerSessionIds: ["child:1", "child:2"],
            artifacts: artifacts, worktree: tree, risks: risks, blockers: blockers)
    }

    private func risk(_ code: String, files: [String]? = nil, commits: Int? = nil) -> CorptieWorkerSessionDeletionRisk {
        .init(code: code, message: code, files: files, commitCount: commits)
    }

    private var changes: [CorptieWorkerSessionDeletionRisk] {
        [risk("UNCOMMITTED_CHANGES", files: [" M App.swift", "A  View.swift"]),
         risk("UNTRACKED_FILES", files: ["New.swift"]), risk("NOT_MERGED_INTO_MAIN", commits: 2)]
    }

    @MainActor @Test func codeSummaryUsesTheInspectedTargetAndIncludesUntrackedFiles() {
        #expect(deletionPlan().codeWarning == nil)
        let main = deletionPlan(risks: changes)
        #expect(main.codeWarning == [L10nFormat("%d 个文件未提交", 3),
                                     L10nFormat("%d 个提交未合并", 2)].joined(separator: L10n("，")))
        var child = deletionPlan(risks: [risk("NOT_DELIVERED_TO_PARENT", commits: 1)])
        child.parentWorkerSessionId = "parent"
        #expect(child.codeWarning == L10nFormat("%d 个提交未交付到父分支", 1))
        var delivered = deletionPlan(risks: [risk("UNTRACKED_FILES", files: ["draft.swift"])])
        delivered.parentWorkerSessionId = "parent"
        #expect(delivered.codeWarning == L10nFormat("%d 个文件未提交", 1))
    }

    @Test func keepingWorkspaceNeverStopsItsProcessesOrDeletesSharingSessions() {
        var plan = deletionPlan()
        plan.sharedWorktree = true
        let shared = TaskDeletionReview(plan: plan, deleteWorktree: false, selection: .init())
        #expect(!shared.options.stopRunning && shared.blockers.isEmpty)
        let exclusive = deletionPlan()
        let deleting = TaskDeletionReview(plan: exclusive, deleteWorktree: true, selection: .init())
        #expect(!deleting.options.stopRunning && !deleting.requiresSessionStop && deleting.blockers.isEmpty)
        let keeping = TaskDeletionReview(plan: exclusive, deleteWorktree: false, selection: .init())
        #expect(!keeping.controls.stopRunning && !keeping.options.stopRunning && keeping.blockers.isEmpty)
    }

    @Test func stoppingSessionDoesNotOverrideOtherDeletionConditions() {
        let plan = deletionPlan(blockers: ["SESSION_BUSY", "START_IN_PROGRESS",
                                            "ACTIVE_WORKTREE_INTEGRATION_JOB", "TASK_DELETE_SCOPE_INVALID"].map { risk($0) })
        let initial = TaskDeletionReview(plan: plan, deleteWorktree: true, selection: .init())
        #expect(initial.requiresSessionStop && !initial.options.stopRunning)
        #expect(initial.controls.cancelStartup && initial.controls.cancelIntegration)
        var accepted = ClientWorkerSessionDeletionOptions()
        accepted.stopRunning = true
        accepted.cancelStartup = true
        accepted.cancelIntegration = true
        for delete in [true, false] {
            let review = TaskDeletionReview(plan: plan, deleteWorktree: delete, selection: accepted)
            #expect(review.blockers.map(\.code) == ["TASK_DELETE_SCOPE_INVALID"])
            #expect(review.blockingMessages == ["TASK_DELETE_SCOPE_INVALID"])
        }
        let denied = deletionPlan(blockers: [risk("TASK_BACKGROUND_IDENTITY_UNPROVEN")])
        let review = TaskDeletionReview(plan: denied, deleteWorktree: true, selection: accepted)
        #expect(!review.controls.stopRunning && !review.options.stopRunning)
        #expect(review.blockingMessages == ["TASK_BACKGROUND_IDENTITY_UNPROVEN"])
    }

    @MainActor @Test func deletionSheetKeepsLargeActionsAndSubmitsOnlyTheVisibleChoices() async throws {
        _ = NSApplication.shared
        let cases: [CorptieWorkerSessionArtifactDisposition?] = [.delete, .project, .retain, nil]
        for disposition in cases {
            let long = disposition == .retain
            let dark = disposition == .project
            var task = try JSONDecoder().decode(CorptieWorkerSession.self, from: Data(
                #"{"id":"session:a","projectId":"p","title":"设备管理与本机共享开发验证","lifecycleState":"active","resourceVersion":1,"revision":1,"createdAt":"","updatedAt":""}"#.utf8))
            if long { task.title = String(repeating: task.title, count: 20) }
            let inaccessible = CorptieWorkerSessionDeletionRisk(code: "WORKTREE_UNAVAILABLE",
                message: String(repeating: "Cannot access the working directory. ", count: 80), files: nil, commitCount: nil)
            let plan = deletionPlan(risks: changes, blockers: disposition == nil ? [inaccessible] : [],
                                    branch: long ? String(repeating: "task/branch-", count: 50) : "task/c1e4",
                                    artifactCount: long ? 1000 : 8)
            var cancelled = false
            var submissions: [(Bool, Bool, CorptieWorkerSessionArtifactDisposition, ClientWorkerSessionDeletionOptions)] = []
            let host = NSHostingView(rootView: CorptieTaskDeletionConfirmationView(
                task: task, plan: plan, onCancel: { cancelled = true }, onMergeFirst: { Issue.record("Unexpected merge") },
                onDelete: { submissions.append(($0, $1, $2, $3)) }
            ).environment(\.accessibilityEnabled, true).environment(\.colorScheme, dark ? .dark : .light))
            let size = host.fittingSize
            #expect(size.width == 548 && size.height >= 400)
            if disposition == nil {
                #expect(size.height <= 592)
            } else {
                #expect(size.height < 590)
            }
            let window = NSWindow(contentRect: NSRect(origin: .init(x: -10000, y: -10000), size: size),
                                  styleMask: .borderless, backing: .buffered, defer: false)
            window.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
            window.isReleasedWhenClosed = false
            window.contentView = host
            window.orderBack(nil)
            defer { window.contentView = nil; window.close() }

            func control(_ id: String, in node: NSObject) -> NSObject? {
                if node.responds(to: #selector(NSAccessibilityProtocol.accessibilityIdentifier)),
                   node.value(forKey: "accessibilityIdentifier") as? String == "task.deletion.\(id)" { return node }
                guard node.responds(to: #selector(NSAccessibilityProtocol.accessibilityChildren)) else { return nil }
                for child in node.value(forKey: "accessibilityChildren") as? [NSObject] ?? [] {
                    if let match = control(id, in: child) { return match }
                }
                return nil
            }
            func press(_ id: String) async throws {
                _ = host.accessibilityChildrenInNavigationOrder()
                let button = try #require(control(id, in: host), "Missing \(id)")
                let pressed = (button as AnyObject).accessibilityPerformPress?()
                #expect(pressed == true)
                try await Task.sleep(for: .milliseconds(60))
                host.layoutSubtreeIfNeeded()
            }

            host.layoutSubtreeIfNeeded()
            _ = host.accessibilityChildrenInNavigationOrder()
            try await Task.sleep(for: .milliseconds(60))
            #expect(window.defaultButtonCell == nil)
            for (id, width) in [("cancel", CGFloat(106)), ("confirm", CGFloat(166))] {
                let button = try #require(control(id, in: host))
                let frame = try #require((button as AnyObject).accessibilityFrame?())
                #expect(frame.height >= 44 && frame.width >= width)
            }
            let started = ContinuousClock.now
            let bitmap = try #require(host.bitmapImageRepForCachingDisplay(in: host.bounds))
            host.cacheDisplay(in: host.bounds, to: bitmap)
            print("Task deletion sheet \(disposition?.rawValue ?? "cancel") \(size), render and readback \(started.duration(to: .now))")
            guard let disposition else {
                let confirm = try #require(control("confirm", in: host))
                #expect((confirm as AnyObject).isAccessibilityEnabled?() == false)
                try await press("cancel")
                #expect(cancelled && submissions.isEmpty)
                continue
            }
            let key = dark ? "CORPTIE_DELETION_DARK_PNG" : "CORPTIE_DELETION_LIGHT_PNG"
            if !long, let path = ProcessInfo.processInfo.environment[key] {
                let png = try #require(bitmap.representation(using: .png, properties: [:]))
                try png.write(to: URL(fileURLWithPath: path))
            }

            if disposition != .delete { try await press("worktree.keep") }
            if disposition != .retain {
                try await press("artifact.\(disposition.rawValue)")
            }
            #expect(submissions.isEmpty)
            try await press("confirm")
            #expect(submissions.count == 1)
            let submission = try #require(submissions.first)
            #expect(submission.0)
            #expect(submission.1 == (disposition == .delete))
            #expect(submission.2 == disposition)
            #expect(!submission.3.stopRunning)
        }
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
