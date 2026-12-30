import AppKit
import Foundation
import SwiftUI
import XCTest
@testable import CorptieMac

final class WorktreeManagementNavigationTests: XCTestCase {
    func testWorktreeTabIsAnIndependentMainNavigationDestination() {
        XCTAssertEqual(AppTab.allCases, [.console, .automations, .worktrees, .resources, .settings])
        XCTAssertEqual(AppTab.worktrees.systemImage, "arrow.triangle.branch")
        XCTAssertEqual(AppTab.worktrees.index, 2)
    }

    func testWorktreeAutomaticLoadWaitsForBackendAndSelectedTab() {
        XCTAssertFalse(WorktreeAutomaticLoadPolicy.shouldLoad(isBackendOnline: false, selectedTab: .worktrees))
        XCTAssertFalse(WorktreeAutomaticLoadPolicy.shouldLoad(isBackendOnline: true, selectedTab: .console))
        XCTAssertTrue(WorktreeAutomaticLoadPolicy.shouldLoad(isBackendOnline: true, selectedTab: .worktrees))
    }

    @MainActor
    func testChatWorktreeNavigationTargetsTheUnifiedTab() {
        let router = AppTabRouter()
        router.openWorktrees(
            repositoryId: "repository:one",
            worktreeId: "wt:feature",
            worktreePath: "/repo-feature"
        )

        XCTAssertEqual(router.selectedTab, .worktrees)
        XCTAssertEqual(
            router.pendingWorktreeNavigation?.target,
            WorktreeNavigationTarget(
                repositoryId: "repository:one",
                worktreeId: "wt:feature",
                worktreePath: "/repo-feature"
            )
        )
    }

    @MainActor
    func testRepeatedWorktreeNavigationGetsANewRequestAndStaleCompletionCannotConsumeIt() {
        let router = AppTabRouter()
        router.openWorktrees(repositoryId: "repository:one", worktreeId: "wt:feature", worktreePath: "/repo-feature")
        let firstRequestId = try! XCTUnwrap(router.pendingWorktreeNavigation?.id)

        router.openWorktrees(repositoryId: "repository:one", worktreeId: "wt:feature", worktreePath: "/repo-feature")
        let secondRequestId = try! XCTUnwrap(router.pendingWorktreeNavigation?.id)

        XCTAssertNotEqual(firstRequestId, secondRequestId)
        router.consumeWorktreeNavigation(firstRequestId)
        XCTAssertEqual(router.pendingWorktreeNavigation?.id, secondRequestId)
        router.consumeWorktreeNavigation(secondRequestId)
        XCTAssertNil(router.pendingWorktreeNavigation)
    }

    func testWorktreeNavigationRetriesWhenTheTabBecomesReady() {
        let requestId = UUID()
        XCTAssertFalse(WorktreeNavigationTaskTrigger(
            requestId: requestId,
            isBackendOnline: true,
            isTabSelected: false
        ).canNavigate)
        XCTAssertTrue(WorktreeNavigationTaskTrigger(
            requestId: requestId,
            isBackendOnline: true,
            isTabSelected: true
        ).canNavigate)
        XCTAssertFalse(WorktreeAutomaticLoadPolicy.shouldLoad(
            isBackendOnline: true,
            isTabSelected: true,
            hasPendingNavigation: true
        ))
    }

    @MainActor
    func testLateConflictNavigationFailureCannotClearNewerSelection() {
        let router = AppTabRouter()
        router.openTaskSession(workerSessionId: "session:a", sessionId: "session:a", source: .userSelection)
        router.openTaskSession(workerSessionId: "session:b", sessionId: "session:b", source: .userSelection)
        router.failSessionNavigation("session:a")
        XCTAssertEqual(router.pendingSessionId, "session:b")
        XCTAssertEqual(router.pendingWorkerSessionId, "session:b")
        XCTAssertNil(router.navigationError)
        router.failSessionNavigation("session:b")
        XCTAssertNil(router.pendingSessionId)
        XCTAssertNil(router.pendingWorkerSessionId)
        XCTAssertTrue(router.navigationError?.contains("session:b") == true)
    }

    @MainActor
    func testConflictNavigationCarriesTheExactTaskAndSessionUntilConsumed() {
        let router = AppTabRouter()

        router.openTaskSession(
            workerSessionId: "task:conflict",
            sessionId: "session:conflict",
            source: .userSelection
        )

        XCTAssertEqual(router.selectedTab, .console)
        XCTAssertEqual(router.pendingWorkerSessionId, "task:conflict")
        XCTAssertEqual(router.pendingSessionId, "session:conflict")
        XCTAssertEqual(router.pendingSessionNavigationSource, .userSelection)
        router.consumeSessionNavigation("session:other")
        XCTAssertEqual(router.pendingWorkerSessionId, "task:conflict")
        router.consumeSessionNavigation("session:conflict")
        XCTAssertNil(router.pendingWorkerSessionId)
        XCTAssertNil(router.pendingSessionId)
        XCTAssertNil(router.pendingSessionNavigationSource)
    }

    func testNavigationSelectsTheAuthoritativeWorktreeIdBeforeAStalePath() {
        let target = WorktreeNavigationTarget(
            repositoryId: "repository:one",
            worktreeId: "wt:feature",
            worktreePath: "/stale/path"
        )
        XCTAssertEqual(
            target.matchingWorktree(in: [
                worktree("wt:main", isMain: true),
                worktree("wt:feature", isMain: false)
            ])?.worktreeId,
            "wt:feature"
        )
    }

    func testNavigationFallsBackToAStandardizedWorktreePath() {
        let target = WorktreeNavigationTarget(
            repositoryId: "repository:one",
            worktreeId: nil,
            worktreePath: "/feature/../feature"
        )
        XCTAssertEqual(
            target.matchingWorktree(in: [worktree("wt:feature", isMain: false)])?.worktreeId,
            "wt:feature"
        )
    }

    func testNavigationPrefersTheSessionsRepositoryBeforeLoadedProjectState() {
        XCTAssertEqual(
            WorktreeNavigationTarget.preferredRepositoryId(
                sessionRepositoryId: " repository:task ",
                loadedRepositoryId: "repository:previous"
            ),
            "repository:task"
        )
        XCTAssertEqual(
            WorktreeNavigationTarget.preferredRepositoryId(
                sessionRepositoryId: nil,
                loadedRepositoryId: "repository:fallback"
            ),
            "repository:fallback"
        )
    }

    func testSessionNavigationSelectsExactWorktreeByIdBeforePathFallback() {
        var selection = WorktreeManagementSelection(repositoryId: "repository:one", worktreeId: "wt:main")
        let worktrees = [worktree("wt:main", isMain: true), worktree("wt:feature", isMain: false)]

        let selected = selection.select(
            target: WorktreeNavigationTarget(
                repositoryId: "repository:one",
                worktreeId: "wt:feature",
                worktreePath: "/stale-session-path"
            ),
            worktrees: worktrees
        )

        XCTAssertTrue(selected)
        XCTAssertEqual(selection.worktreeId, "wt:feature")
    }

    func testSessionNavigationKeepsTargetPendingWhenWorktreeIsNotLoaded() {
        var selection = WorktreeManagementSelection(repositoryId: "repository:one", worktreeId: "wt:main")
        let selected = selection.select(
            target: WorktreeNavigationTarget(
                repositoryId: "repository:one",
                worktreeId: "wt:missing",
                worktreePath: "/missing"
            ),
            worktrees: [worktree("wt:main", isMain: true)]
        )

        XCTAssertFalse(selected)
        XCTAssertEqual(selection.worktreeId, "wt:main")
    }

    func testChatBranchButtonsNoLongerOpenTheLegacyWorktreeWindow() throws {
        let source = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/CopetsMac/Conversation/ConversationHeader.swift")
        let contents = try String(contentsOf: source, encoding: .utf8)

        XCTAssertFalse(contents.contains("RepositoryWorktreeWindowManager.shared.show"))
        XCTAssertTrue(contents.contains("openWorktreeManagement()"))
    }

    func testWorktreeViewDeclaresThreeColumnAccessibilityContract() throws {
        let source = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/CopetsMac/WorktreeManagementView.swift")
        let contents = try String(contentsOf: source, encoding: .utf8)

        XCTAssertTrue(contents.contains("AnyLayout(VStackLayout(spacing: 0))"))
        XCTAssertTrue(contents.contains("AnyLayout(HStackLayout(spacing: 0))"))
        XCTAssertTrue(contents.contains("worktree.toggle-details"))
        XCTAssertFalse(contents.contains("compactShowsList"))
        XCTAssertFalse(contents.contains("worktrees.listHidden"))
        XCTAssertTrue(contents.contains("worktree.job.status"))
        XCTAssertTrue(contents.contains("worktree.detail.more"))
        XCTAssertTrue(contents.contains("worktree.repository.column"))
        XCTAssertTrue(contents.contains("worktree.list.column"))
        XCTAssertTrue(contents.contains("worktree.detail.column"))
        XCTAssertFalse(contents.contains(".mainWindowPageCard(.lightweight)"))
        XCTAssertTrue(contents.contains(".mainSidebar(.worktrees, configuration:"))
        XCTAssertTrue(contents.contains(")) { repositoryColumn }"))
        XCTAssertTrue(contents.contains(".background(WorkbenchStyle.canvas.ignoresSafeArea"))
        XCTAssertFalse(contents.contains(".padding(MainWindowPageLayoutMetrics.outerPadding)"))
        XCTAssertTrue(contents.contains("alignment: .topLeading"))
        XCTAssertTrue(contents.contains(".onReceive(backendClient.$isOnline.removeDuplicates())"))
        XCTAssertTrue(contents.contains(".task(id: worktreeReloadTrigger)"))
        XCTAssertTrue(contents.contains("guard isBackendOnline else"))
        XCTAssertTrue(contents.contains("WorktreeAutomaticLoadPolicy.shouldLoad("))
        XCTAssertTrue(contents.contains(".task(id: worktreeNavigationTrigger)"))
        XCTAssertTrue(contents.contains("guard worktreeNavigationTrigger.canNavigate"))
        XCTAssertTrue(contents.contains("router.consumeWorktreeNavigation(request.id)"))
        XCTAssertTrue(contents.contains("ScrollViewReader { proxy in"))
        XCTAssertTrue(contents.contains(".task(id: worktreeScrollRequest)"))
        XCTAssertTrue(contents.contains("proxy.scrollTo(request.worktreeId, anchor: .center)"))
        XCTAssertTrue(contents.contains("await client.activate()"))
        XCTAssertFalse(contents.contains(".task { await client.loadRepositories() }"))
        XCTAssertTrue(AppTab.worktrees.extendsUnderTransparentTitlebar)
    }

    func testWorktreeTabPushActionCoversLoadingFeedbackAndDisabledReasons() throws {
        let macRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let view = try String(
            contentsOf: macRoot.appendingPathComponent("Sources/CopetsMac/WorktreeManagementView.swift"),
            encoding: .utf8
        )
        let client = try String(
            contentsOf: macRoot.appendingPathComponent("Sources/CopetsMac/WorktreeManagementClient.swift"),
            encoding: .utf8
        )
        let models = try String(
            contentsOf: macRoot.appendingPathComponent("Sources/CopetsMac/WorktreeManagementModels.swift"),
            encoding: .utf8
        )
        XCTAssertTrue(view.contains("L10n(\"Push to GitHub\")"))
        XCTAssertTrue(view.contains("L10n(\"Pushing to GitHub…\")"))
        XCTAssertTrue(view.contains("L10n(\"Checking GitHub…\")"))
        XCTAssertTrue(view.contains("worktree.push-github.\\(worktree.worktreeId)"))
        XCTAssertTrue(view.contains("ManagedWorktreeGitHubPushPolicy.canPush(worktree)"))
        XCTAssertTrue(view.contains("client.pushingWorktreeIds.contains(worktree.worktreeId)"))
        XCTAssertTrue(client.contains("!pushingWorktreeIds.contains(worktree.worktreeId)"))
        XCTAssertTrue(client.contains("func activate() async"))
        XCTAssertTrue(client.contains("automaticRefreshInterval"))
        XCTAssertTrue(client.contains("scheduleGitHubPushInspection()"))
        XCTAssertTrue(client.contains("github-push-status"))
        XCTAssertTrue(client.contains("presentsLoadingState: !hasVisibleContent"))
        XCTAssertTrue(client.contains("actions/push"))
        XCTAssertTrue(client.contains("guard envelope.result.pushed else"))
        XCTAssertTrue(client.contains("operationNoticeTitle = \"Pushed to GitHub\""))
        XCTAssertFalse(view.contains(".alert(L10n(client.operationNoticeTitle)"))
        XCTAssertFalse(view.contains(".sheet(item: $client.cleanupResult)"))
        XCTAssertTrue(view.contains("worktree.passive-operation-feedback"))
        XCTAssertTrue(view.contains("worktree.passive-cleanup-result"))
        XCTAssertTrue(client.contains("func dismissCleanupResult()"))
        XCTAssertTrue(client.contains("errorMessage = error.localizedDescription"))
        XCTAssertTrue(models.contains("push.error ?? L10n(\"This Worktree cannot be pushed to GitHub.\")"))
        XCTAssertTrue(models.contains("This branch is already up to date with GitHub"))
    }

    @MainActor
    func testMergeEntryUsesASubtleFillInBothAppearances() throws {
        for scheme in [ColorScheme.light, .dark] {
            let canvas = scheme == .light ? Color.white : Color(white: 0.1)
            let row = HStack(spacing: 8) {
                WorktreeManagementView.mergeButton("一键合并至目标分支") {}
                Image(systemName: "ellipsis")
            }
            .padding(12)
            .frame(width: 390)
            .background(canvas)
            .environment(\.colorScheme, scheme)
            let renderer = ImageRenderer(content: row)
            renderer.scale = 2
            let bitmap = NSBitmapImageRep(cgImage: try XCTUnwrap(renderer.cgImage))
            // Sample the solid fill on both sides of the title, away from the shadow.
            func brightness(_ x: Int) throws -> CGFloat {
                try XCTUnwrap(bitmap.colorAt(x: x, y: bitmap.pixelsHigh / 2)?.usingColorSpace(.sRGB)).redComponent
            }
            let background = try brightness(4)
            for x in [60, bitmap.pixelsWide - 100] {
                let fill = try brightness(x)
                let difference = scheme == .light ? background - fill : fill - background
                XCTAssertGreaterThan(difference, 0.02)
                XCTAssertLessThan(difference, 0.25)
            }
            if let directory = ProcessInfo.processInfo.environment["CORPTIE_UI_EVIDENCE_DIR"] {
                let file = scheme == .light ? "merge-light.png" : "merge-dark.png"
                let data = try XCTUnwrap(bitmap.representation(using: .png, properties: [:]))
                try data.write(to: URL(fileURLWithPath: directory).appendingPathComponent(file))
            }
        }
    }

    func testWorktreeBatchOperationsExposeSelectionOrderingAndAllThreeSemantics() throws {
        let macRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let view = try String(
            contentsOf: macRoot.appendingPathComponent("Sources/CopetsMac/WorktreeManagementView.swift"),
            encoding: .utf8
        )
        let client = try String(
            contentsOf: macRoot.appendingPathComponent("Sources/CopetsMac/WorktreeManagementClient.swift"),
            encoding: .utf8
        )
        let models = try String(
            contentsOf: macRoot.appendingPathComponent("Sources/CopetsMac/WorktreeManagementModels.swift"),
            encoding: .utf8
        )

        XCTAssertTrue(view.contains("worktree.batch.select"))
        XCTAssertTrue(view.contains("worktree.batch.actions"))
        XCTAssertTrue(view.contains(".onMove { offsets, destination in"))
        XCTAssertTrue(view.contains("\"batch_merge\""))
        XCTAssertTrue(view.contains("\"one_way_sync\""))
        XCTAssertTrue(view.contains("\"converge\""))
        XCTAssertTrue(view.contains("Make all selected branches identical"))
        XCTAssertTrue(client.contains("func prepareBranchOperation("))
        XCTAssertTrue(client.contains("ClientWorktreePlanRequest(operation: operation, sources: sourceWorktreeIds,"))
        XCTAssertTrue(client.contains("target: targetWorktreeId, taskScope: taskScope, syncStrategy: syncStrategy"))
        XCTAssertTrue(client.contains("ClientWorktreeStartRequest(candidateId: candidate.id"))
        XCTAssertTrue(models.contains("let operationType: String?"))
        XCTAssertTrue(models.contains("let convergenceStatus: String?"))
    }

    func testWorktreeStatusOpensProviderNeutralIndividualOperationReview() throws {
        let macRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let view = try String(
            contentsOf: macRoot.appendingPathComponent("Sources/CopetsMac/WorktreeManagementView.swift"),
            encoding: .utf8
        )
        let client = try String(
            contentsOf: macRoot.appendingPathComponent("Sources/CopetsMac/WorktreeManagementClient.swift"),
            encoding: .utf8
        )

        XCTAssertTrue(view.contains("pendingOperation = worktree"))
        XCTAssertTrue(view.contains("IndividualWorktreeOperationView("))
        XCTAssertTrue(view.contains("worktree.operation.\\(worktree.worktreeId)"))
        XCTAssertTrue(view.contains("L10nFormat(\"Merge into %@\", target)"))
        XCTAssertTrue(view.contains("L10nFormat(\"Sync from %@\", target)"))
        XCTAssertTrue(view.contains("private func executeOperation()"))
        XCTAssertTrue(view.contains("case .completed: onClose()"))
        XCTAssertTrue(view.contains("WorktreeCommitPolicyFileList("))
        XCTAssertTrue(view.contains("submissionError = message; requiresReview = needsReview"))
        XCTAssertTrue(view.contains("worktree.commit.\\(worktree.worktreeId)"))
        XCTAssertTrue(view.contains("if worktree.dirty == true, !worktree.isDetached"))
        XCTAssertTrue(view.contains("client.commitWorktreeChanges("))
        XCTAssertTrue(view.contains("L10n(\"Auto Fill\")"))
        XCTAssertTrue(view.contains("worktree.operation.auto-fill-commit-message"))
        XCTAssertTrue(view.contains("client.generateIndividualCommitMessage(for: worktree)"))
        XCTAssertFalse(view.contains("commitMessage = preparation?.commitMessage"))
        XCTAssertTrue(client.contains("func generateIndividualCommitMessage(for worktree:"))
        XCTAssertTrue(view.contains("private func confirmAndDismiss()"))
        XCTAssertFalse(view.contains("onClose()\n        Task"))
        XCTAssertTrue(view.contains("if await client.confirmPlan(commitProtectionDecisions: decisions)"))
        XCTAssertTrue(view.contains("protectionDecisionBinding(for: item.worktreeId)"))
        XCTAssertTrue(view.contains("item.associations.filter(\\.active)"))
        XCTAssertTrue(view.contains("Retry after Manual Resolution"))
        XCTAssertTrue(view.contains("worktree.integrate.retry-manual-conflict"))
        XCTAssertTrue(view.contains("worktree.integrate.open-plan-conflict-agent"))
        XCTAssertTrue(view.contains("WorktreeIntegrationFlowSheet"))
        XCTAssertTrue(view.contains("worktree.integrate.preparing.cancel"))
        XCTAssertTrue(view.contains("worktree.integrate.blocking-risks"))
        XCTAssertTrue(view.contains("if !candidate.plan.blockingRisks.isEmpty"))
        XCTAssertTrue(view.contains("ForEach(candidate.plan.blockingRisks.indices"))
        XCTAssertTrue(view.contains("Affected Worktree: %@"))
        XCTAssertTrue(view.contains("Affected Worktree ID: %@"))
        XCTAssertTrue(view.contains("Conflict files: %@"))
        XCTAssertTrue(view.contains("risk.message != localizedMessage"))
        XCTAssertFalse(view.contains("private func repreflightAndReview()"))
        XCTAssertFalse(view.contains("worktree.integrate.blocked-repreflight"))
        XCTAssertTrue(view.contains("$0.commitStatus != \"not_needed\" || $0.mergeStatus != \"not_needed\""))
        XCTAssertFalse(view.contains("Toggle(L10n(\"Delete this Worktree\")"))
        XCTAssertTrue(client.contains("repositories/\\(repositoryId)/workspaces/\\(worktree.worktreeId)/actions/merge"))
        XCTAssertTrue(client.contains("repositories/\\(repositoryId)/workspaces/\\(worktree.worktreeId)/actions/commit"))
        XCTAssertTrue(client.contains("func commitWorktreeChanges("))
        XCTAssertTrue(client.contains("decisions: commitProtectionDecisions.sorted { $0.worktreeId < $1.worktreeId }"))
        XCTAssertTrue(client.contains("body: JSONEncoder().encode(submission)"))
        XCTAssertTrue(client.contains("await loadRepository(repositoryId, force: true, presentsLoadingState: false)\n            errorMessage = operationError"))
        XCTAssertTrue(client.contains("body: body"))
    }

    func testWorktreeTabExposesConfirmedSafeDeletionAndCleanupResults() throws {
        let macRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let view = try String(
            contentsOf: macRoot.appendingPathComponent("Sources/CopetsMac/WorktreeManagementView.swift"),
            encoding: .utf8
        )
        let client = try String(
            contentsOf: macRoot.appendingPathComponent("Sources/CopetsMac/WorktreeManagementClient.swift"),
            encoding: .utf8
        )

        XCTAssertTrue(view.contains(".contextMenu"))
        XCTAssertTrue(view.contains("worktree.delete.\\(worktree.worktreeId)"))
        XCTAssertTrue(view.contains("worktree.cleanup"))
        let presentation = try String(contentsOf: macRoot.appendingPathComponent("Sources/CopetsMac/WorktreePresentation.swift"), encoding: .utf8)
        XCTAssertTrue(presentation.contains("Delete this Worktree?"))
        XCTAssertTrue(view.contains(".sheet(item: $pendingDeletion)"))
        XCTAssertTrue(view.contains("Only these Worktrees"))
        XCTAssertTrue(view.contains("WorktreeCleanupConfirmationView("))
        XCTAssertTrue(view.contains("ScrollView(.vertical)"))
        XCTAssertTrue(view.contains("LazyVStack(alignment: .leading, spacing: 0)"))
        XCTAssertTrue(view.contains("worktree.cleanup.confirmation.list"))
        XCTAssertTrue(view.contains("worktree.cleanup.confirmation.confirm"))
        XCTAssertTrue(view.contains("WorktreeCleanupConfirmationLayout.preferredHeight(for: worktrees.count)"))
        XCTAssertTrue(view.contains(".scrollIndicators(.automatic)"))
        XCTAssertFalse(view.contains("Only these Worktrees, whose branches are merged into main and have no unfinished CorptieTask or active Session association, will be removed with their local branches:\\n%@"))
        XCTAssertTrue(view.contains("HStack(spacing: 8)"))
        XCTAssertTrue(view.contains("Merge into Target Branch"))
        XCTAssertTrue(view.contains("Clean Up Orphaned Worktrees"))
        XCTAssertFalse(view.contains("Blocked from cleanup (%d)"))
        XCTAssertFalse(view.contains("worktree.cleanup.blocker.\\(worktree.worktreeId)"))
        XCTAssertFalse(view.contains("Generate a reviewable local-only integration plan before anything is changed."))
        XCTAssertFalse(view.contains("Remove merged Worktrees that have no unfinished CorptieTask or active Session association."))
        XCTAssertTrue(view.contains("WorktreeCleanupResultView"))
        XCTAssertTrue(view.contains("Removed: %d   Skipped: %d   Failed: %d"))
        XCTAssertTrue(view.contains("worktree.cleanup.progress"))
        XCTAssertTrue(view.contains("worktree.cleanup.command"))
        XCTAssertTrue(view.contains("Deleting %d of %d: %@"))
        XCTAssertTrue(client.contains("worktree-management/repositories/\\(repositoryId)/worktrees/\\(worktree.worktreeId)/delete"))
        XCTAssertTrue(client.contains("for (offset, worktree) in worktrees.enumerated()"))
        XCTAssertTrue(client.contains("cleanupProgress = .deleting("))
        XCTAssertTrue(client.contains("await loadRepository(repositoryId)"))
    }

    func testCleanupConfirmationHeightFitsShortListsAndCapsLongLists() {
        XCTAssertEqual(WorktreeCleanupConfirmationLayout.preferredHeight(for: 0), 340)
        XCTAssertEqual(WorktreeCleanupConfirmationLayout.preferredHeight(for: 3), 384)
        XCTAssertEqual(WorktreeCleanupConfirmationLayout.preferredHeight(for: 6), 558)
        XCTAssertEqual(WorktreeCleanupConfirmationLayout.preferredHeight(for: 7), 560)
        XCTAssertEqual(WorktreeCleanupConfirmationLayout.preferredHeight(for: 100), 560)
    }

    @MainActor
    func testLongCleanupConfirmationRendersAtBoundedHeightWithNativeScrollView() {
        let view = WorktreeCleanupConfirmationView(
            worktrees: (0..<100).map { worktree("worktree:\($0)", isMain: false) },
            onConfirm: {},
            onCancel: {}
        )
        let hostingView = NSHostingView(rootView: view)
        hostingView.frame = NSRect(x: 0, y: 0, width: 640, height: 560)
        hostingView.layoutSubtreeIfNeeded()

        XCTAssertEqual(hostingView.fittingSize.width, 640, accuracy: 1)
        XCTAssertEqual(hostingView.fittingSize.height, 560, accuracy: 1)
        XCTAssertFalse(descendants(of: hostingView, matching: NSScrollView.self).isEmpty)
    }

    func testEveryIntegrationClickBuildsAFreshOneTimePlan() throws {
        let macRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let view = try String(
            contentsOf: macRoot.appendingPathComponent("Sources/CopetsMac/WorktreeManagementView.swift"),
            encoding: .utf8
        )
        let client = try String(
            contentsOf: macRoot.appendingPathComponent("Sources/CopetsMac/WorktreeManagementClient.swift"),
            encoding: .utf8
        )

        XCTAssertTrue(view.contains("showingIntegrationSelection = true"))
        XCTAssertTrue(view.contains("sourceBranches: choice.sources, targetBranch: choice.target"))
        XCTAssertTrue(view.contains("client.cancelPlanPreparation()"))
        XCTAssertFalse(view.contains("worktree.integrate.regenerate"))
        XCTAssertFalse(view.contains("Regenerate Plan"))
        XCTAssertTrue(client.contains("func prepareFreshPlan() async"))
        XCTAssertTrue(client.contains("integration-candidates"))
        XCTAssertTrue(client.contains("integration-jobs"))
        XCTAssertTrue(client.contains("operationType: candidate.operationType"))
        XCTAssertTrue(client.contains("sourceWorktreeIds: candidate.sourceWorktreeIds"))
        XCTAssertTrue(client.contains("targetWorktreeId: candidate.targetWorktreeId"))
        XCTAssertTrue(client.contains("selection.repositoryId == candidate.repositoryId"))
        XCTAssertTrue(client.contains("func retryCandidatePreparation() async"))
        XCTAssertTrue(client.range(of: #"discardCandidateReview\(\)\s+selection\.repositoryId = repositoryId"#, options: .regularExpression) != nil)
        XCTAssertTrue(view.contains("worktree.integrate.preparation-failed"))
        XCTAssertTrue(view.contains("worktree.integrate.no-work-review"))
        XCTAssertTrue(view.contains("L10n(\"Confirm No Changes\")"))
        XCTAssertTrue(view.contains("client.candidateReview.wasRefreshed"))
        XCTAssertTrue(view.contains("L10n(\"Rechecking repository…\")"))
        XCTAssertTrue(view.contains(".disabled(client.isMutating)"))
        XCTAssertFalse(client.contains("existing.status == \"awaiting_confirmation\""))
    }

    func testStateDriftFailuresRequireRepreflightInsteadOfBlindRetry() {
        for code in [
            "PLAN_STALE", "MAIN_HEAD_CHANGED", "MAIN_DIRTY",
            "WORKTREE_HEAD_CHANGED", "WORKTREE_CHANGES_CHANGED", "UNRELATED_MERGE_IN_PROGRESS"
        ] {
            XCTAssertTrue(WorktreeIntegrationRecoveryPolicy.requiresRepreflight(
                status: "paused", phase: "failed", auditCode: code
            ))
        }
        XCTAssertFalse(WorktreeIntegrationRecoveryPolicy.requiresRepreflight(
            status: "paused", phase: "conflict", auditCode: "MERGE_CONFLICT"
        ))
    }

    func testRunningIntegrationCanBeCanceledWithoutGeneratingAnotherPlan() throws {
        let macRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let view = try String(
            contentsOf: macRoot.appendingPathComponent("Sources/CopetsMac/WorktreeManagementView.swift"),
            encoding: .utf8
        )
        let client = try String(
            contentsOf: macRoot.appendingPathComponent("Sources/CopetsMac/WorktreeManagementClient.swift"),
            encoding: .utf8
        )
        let models = try String(
            contentsOf: macRoot.appendingPathComponent("Sources/CopetsMac/WorktreeManagementModels.swift"),
            encoding: .utf8
        )

        XCTAssertTrue(view.contains("worktree.integrate.cancel"))
        XCTAssertTrue(view.contains("Task { await client.cancelIntegration(expectedJobID: jobID) }"))
        XCTAssertFalse(view.contains("Stop this task and generate a new integration plan?"))
        XCTAssertFalse(view.contains("worktree.integrate.stop-and-repreflight"))
        XCTAssertFalse(view.contains("Stop and Re-preflight"))
        XCTAssertTrue(view.contains("replanning_cleanup_failed"))
        XCTAssertFalse(view.contains("Conflicts are preserved for review"))
        XCTAssertTrue(client.contains("func cancelIntegration(expectedJobID: String) async"))
        XCTAssertTrue(client.contains("body: [\"replan\": false]"))
        XCTAssertTrue(models.contains("cancellation_requested"))
        XCTAssertTrue(models.contains("replanning"))
        XCTAssertTrue(models.contains("phase == \"plan_stale\""))
        XCTAssertTrue(models.contains("let availableActions: [String]?"))
        XCTAssertTrue(models.contains("func supports(_ action: String) -> Bool"))
        XCTAssertTrue(view.contains("job.supports(\"repreflight\")"))
        XCTAssertTrue(view.contains("worktree.integrate.repreflight"))
        XCTAssertTrue(client.contains("func finishJobForFreshPreflight() async -> Bool"))
    }

    func testMergeConflictCanLaunchAndOpenAProviderNeutralAgentSession() throws {
        let macRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let view = try String(
            contentsOf: macRoot.appendingPathComponent("Sources/CopetsMac/WorktreeManagementView.swift"),
            encoding: .utf8
        )
        let client = try String(
            contentsOf: macRoot.appendingPathComponent("Sources/CopetsMac/WorktreeManagementClient.swift"),
            encoding: .utf8
        )
        let models = try String(
            contentsOf: macRoot.appendingPathComponent("Sources/CopetsMac/WorktreeManagementModels.swift"),
            encoding: .utf8
        )
        let console = try String(
            contentsOf: macRoot.appendingPathComponent("Sources/CopetsMac/UnifiedConsoleView.swift"),
            encoding: .utf8
        )

        XCTAssertTrue(view.contains("worktree.integrate.resolve-with-agent"))
        XCTAssertTrue(view.contains("worktree.integrate.open-conflict-agent"))
        XCTAssertTrue(view.contains("source: .userSelection"))
        XCTAssertTrue(view.contains("let sessionId = resolution.sessionId"))
        XCTAssertTrue(view.contains("if let sessionId = job.conflictAutomation?.sessionId"))
        XCTAssertEqual(view.components(separatedBy: "conflictSessionButton(job, sessionId: sessionId").count - 1, 3)
        XCTAssertTrue(view.contains("let decision = job.pendingConflictDecision(for: sessionId)"))
        XCTAssertFalse(view.contains("MacConflictProcessingPanel"))
        XCTAssertTrue(view.contains("openConflictSession(sessionId: sessionId, workerSessionId: workerSessionId)"))
        XCTAssertTrue(view.contains(".accessibilityHint(decision == nil ?"))
        XCTAssertTrue(view.contains("router.openWorktreeSession(sessionId, worker: workerSessionId, scope: client.remote?.workspaceScope)"))
        XCTAssertTrue(console.contains("session.workerSessionId != workerSessionId"))
        XCTAssertTrue(console.contains("selectedWorkerSessionId = session.isCoordinationShadow ? nil : workerSessionId ?? session.workerSessionId"))
        XCTAssertTrue(console.contains("router.consumeSessionNavigation(requestedSessionId)"))
        XCTAssertTrue(view.contains("Task { await client.resolveConflictWithAgent() }"))
        XCTAssertTrue(view.contains("job.currentConflictResolution"))
        XCTAssertTrue(view.contains("Resolve Conflicts in Session"))
        XCTAssertFalse(view.contains("currentConflictItem(job)?.associations.contains"))
        XCTAssertTrue(view.contains("View Resolution Session"))
        XCTAssertTrue(view.contains("conflictAgentProgress(job: job, resolution: resolution)"))
        XCTAssertTrue(view.contains("validating and continuing automatically"))
        XCTAssertTrue(view.contains("Corptie is checking the target branch"))
        XCTAssertTrue(view.contains("Corptie could not confirm the merge"))
        XCTAssertFalse(view.contains("main remains unchanged"))
        XCTAssertTrue(view.contains("Revalidate and Continue"))
        XCTAssertTrue(view.contains("worktree.integrate.retry-agent-conflicts"))
        XCTAssertTrue(view.contains("Restart Resolution Session"))
        XCTAssertTrue(view.contains("job.isStartingConflictAgent"))
        XCTAssertTrue(view.contains("Automatic conflict resolution is blocked at %@."))
        XCTAssertTrue(view.contains("Conflicting files: %@"))
        XCTAssertTrue(view.contains("Integration plan completed. All planned Worktrees reached a final state."))
        XCTAssertTrue(view.contains("finalWorktreeStatuses(job)"))
        XCTAssertFalse(view.contains("resolution.status != \"ready\""))
        XCTAssertFalse(view.contains("if let sessionId = await client.resolveConflictWithAgent()"))
        XCTAssertFalse(view.contains("await client.pollJob()"))
        XCTAssertTrue(client.contains("worktree-management/jobs/\\(job.id)/resolve-conflict"))
        XCTAssertTrue(client.contains("func resolveConflictWithAgent() async"))
        XCTAssertTrue(client.contains("await AppStateSyncController.shared.refreshSnapshot()"))
        XCTAssertTrue(client.contains("if changed { applyJob(envelope.job) }"))
        XCTAssertTrue(models.contains("let conflictAutomation: WorktreeConflictAutomation?"))
        XCTAssertFalse(client.contains("return envelope.job.currentConflictResolution?.sessionId"))
        XCTAssertFalse(client.contains("codex"))
        XCTAssertFalse(client.contains("claude"))
    }

    func testWorktreeTabHasChineseTranslationsForUIAndBackendStatuses() throws {
        let macRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let localization = try String(
            contentsOf: macRoot.appendingPathComponent(
                "Sources/CopetsMac/Resources/zh-Hans.lproj/Localizable.strings"
            ),
            encoding: .utf8
        )

        for expected in [
            "\"Worktrees\" = \"Worktree\";",
            "\"Repository Workspaces\" = \"仓库工作区\";",
            "\"Review Plan\" = \"查看计划\";",
            "\"Preflight complete\" = \"预检完成\";",
            "\"Not needed\" = \"无需处理\";",
            "\"Pending merge\" = \"待合并\";",
            "\"Development Service\" = \"开发服务\";",
            "\"Inspecting Worktree changes…\" = \"正在检查 Worktree 修改…\";",
            "\"Protected local files were detected.\" = \"检测到受保护的本地文件。\";",
            "\"Operations run in the displayed order. No remote push or deletion is performed.\" = \"操作将按显示顺序执行；不会远程推送或删除任何内容。\";",
            "\"No Worktree changes require integration.\" = \"没有需要集成的 Worktree 修改。\";",
            "\"Merge into Target Branch\" = \"一键合并至目标分支\";",
            "\"Clean Up Orphaned Worktrees\" = \"清理游离 Worktree\";",
            "\"Preparing Worktree merge…\" = \"正在准备合并 Worktree…\";",
            "\"The integration state changed. Cancel this operation and start again.\" = \"Worktree 状态已变化，请取消本次操作后重新开始。\";",
            "\"Stopping at a safe boundary\" = \"正在安全步骤边界停止\";",
            "\"The integration plan is stale. Regenerate and review it before continuing.\" = \"代码状态已变化，当前集成计划已失效。请重新生成并审阅后再继续。\";",
            "\"Resolve Conflicts in Session\" = \"在会话中解决冲突\";",
            "\"Restart Resolution Session\" = \"重新启动冲突解决会话\";",
            "\"Starting Resolution Session…\" = \"正在启动冲突解决会话…\";",
            "\"View Resolution Session\" = \"查看冲突解决会话\";",
            "\"Conflict resolved; continuing automatically\" = \"冲突已解决，正在自动继续\";",
            "\"Session resolved the conflicts; validating and continuing automatically…\" = \"会话已解决冲突，正在验证并自动继续…\";",
            "\"Blocking risk details\" = \"阻断风险详情\";",
            "\"Affected Worktree: %@\" = \"受影响的 Worktree：%@\";",
            "\"Affected Worktree ID: %@\" = \"受影响的 Worktree ID：%@\";",
            "\"Conflict files: %@\" = \"冲突文件：%@\";"
        ] {
            XCTAssertTrue(localization.contains(expected), "Missing localization: \(expected)")
        }
    }

    func testRemovedRepositoryAndWorktreeFallBackWithoutStaleSelection() {
        let first = repository("repository:first")
        let second = repository("repository:second")
        var selection = WorktreeManagementSelection(
            repositoryId: second.id,
            worktreeId: "wt:removed"
        )

        selection.reconcile(
            repositories: [first],
            worktrees: [worktree("wt:main", isMain: true), worktree("wt:feature", isMain: false)]
        )

        XCTAssertEqual(selection.repositoryId, first.id)
        XCTAssertEqual(selection.worktreeId, "wt:main")
    }

    func testEmptyInventoryClearsBothSelections() {
        var selection = WorktreeManagementSelection(repositoryId: "repository:gone", worktreeId: "wt:gone")
        selection.reconcile(repositories: [], worktrees: [])
        XCTAssertNil(selection.repositoryId)
        XCTAssertNil(selection.worktreeId)
    }

    func testBackendJobContractDecodesProgressConflictAndAuditForUIRecovery() throws {
        let json = #"""
        {
          "id":"job:1","repositoryId":"repository:1","status":"paused","phase":"conflict",
          "planFingerprint":"abc","error":"Resolve conflicts","createdAt":"2026-08-19T00:00:00Z",
          "updatedAt":"2026-08-19T00:01:00Z","confirmedAt":"2026-08-19T00:00:30Z","completedAt":null,
          "currentWorktreeId":"wt:feature","progress":{"completed":2,"total":3,"fraction":0.666},
          "conflictResolution":{"status":"running","worktreeId":"wt:feature","conflictKey":"conflict:1","workspace":{"worktreeId":"wt:integration","path":"/integration","branchName":"integration/job-1","headOid":"main:1"},"workerSessionId":"task:conflict","sessionId":"session:conflict","agentId":"agent:one","agentName":"Conflict Agent"},
          "conflictAutomation":{"status":"blocked","scopeWorktreeIds":["wt:feature","wt:next"],"completedWorktreeIds":[],"workerSessionId":"task:plan-conflicts","sessionId":"session:plan-conflicts","sessionName":"Resolve all plan conflicts","agentId":"agent:one","agentName":"Conflict Agent","workspaceId":"wt:integration","workspacePath":"/integration","currentWorktreeId":"wt:feature","blockedWorktreeId":"wt:feature","conflictFiles":["shared.swift"],"failureCode":"CONFLICT_AGENT_STOPPED","failureReason":"Agent stopped","startedAt":"2026-08-19T00:00:45Z","completedAt":null},
          "audit":[{"at":"2026-08-19T00:01:00Z","event":"merge_paused","worktreeId":"wt:feature","code":"MERGE_CONFLICT"}],
          "plan":{"repositoryId":"repository:1","mainWorktreeId":"wt:main","mainPath":"/repo",
            "mainHeadBefore":"main:1","inventoryVersion":"inventory:1","mergeOrder":["wt:feature"],
            "blockingRisks":[],"items":[{"ordinal":1,"worktreeId":"wt:feature","path":"/feature",
              "branchName":"feature/one","isMain":false,"availability":"available","sourceHeadBefore":"head:1",
              "statusSummary":"","changedFiles":[],"dirty":false,"aheadOfMain":1,"behindMain":0,
              "mergedIntoMain":false,"associations":[],"risks":[],"commitMessage":null,
              "commitStatus":"not_needed","commitHead":null,"mergeStatus":"conflict","mergeMainHead":null,
              "conflictFiles":["shared.swift"],"error":"Resolve conflicts"}]}
        }
        """#
        let job = try JSONDecoder().decode(WorktreeIntegrationJob.self, from: Data(json.utf8))
        XCTAssertEqual(job.status, "paused")
        XCTAssertEqual(job.currentWorktreeId, "wt:feature")
        XCTAssertEqual(job.plan.items[0].conflictFiles, ["shared.swift"])
        XCTAssertEqual(job.audit[0].event, "merge_paused")
        XCTAssertFalse(job.isActive)
        XCTAssertFalse(job.requiresPlanRegeneration)
        XCTAssertTrue(job.hasMergeConflict)
        XCTAssertEqual(job.conflictResolution?.sessionId, "session:conflict")
        XCTAssertEqual(job.conflictResolution?.workspace.path, "/integration")
        XCTAssertEqual(job.currentConflictResolution?.sessionId, "session:conflict")
        XCTAssertEqual(job.conflictAutomation?.scopeWorktreeIds, ["wt:feature", "wt:next"])
        XCTAssertEqual(job.conflictAutomation?.workerSessionId, "task:plan-conflicts")
        XCTAssertEqual(job.conflictAutomation?.sessionId, "session:plan-conflicts")
        XCTAssertEqual(job.conflictAutomation?.workspacePath, "/integration")
        XCTAssertEqual(job.conflictAutomation?.blockedWorktreeId, "wt:feature")
        XCTAssertEqual(job.conflictAutomation?.conflictFiles, ["shared.swift"])
        XCTAssertEqual(job.conflictAutomation?.failureReason, "Agent stopped")
        XCTAssertTrue(job.shouldPoll)

        let staleJSON = json.replacingOccurrences(
            of: "\"worktreeId\":\"wt:feature\",\"conflictKey\"",
            with: "\"worktreeId\":\"wt:previous\",\"conflictKey\""
        )
        let staleJob = try JSONDecoder().decode(WorktreeIntegrationJob.self, from: Data(staleJSON.utf8))
        XCTAssertNil(staleJob.currentConflictResolution)
        XCTAssertFalse(staleJob.shouldPoll)
    }

    func testWorktreeJobPollingIsBoundedAndBacksOffWithoutExceedingFiveSeconds() {
        XCTAssertEqual(WorktreeJobPollingPolicy.maximumUnchangedPolls, 720)
        XCTAssertEqual(WorktreeJobPollingPolicy.delaySeconds(afterUnchangedPolls: 0), 1)
        XCTAssertEqual(WorktreeJobPollingPolicy.delaySeconds(afterUnchangedPolls: 4), 2)
        XCTAssertEqual(WorktreeJobPollingPolicy.delaySeconds(afterUnchangedPolls: 100), 5)
    }

    func testMarkdownCommitPolicyBlockerHasAnExplicitInPageResolutionFlow() throws {
        let source = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/CopetsMac/WorktreeManagementView.swift")
        let contents = try String(contentsOf: source, encoding: .utf8)

        XCTAssertTrue(contents.contains("job.isWaitingForCommitPolicyDecision"))
        XCTAssertTrue(contents.contains("worktree.integrate.handle-markdown-policy"))
        XCTAssertTrue(contents.contains("prepareCommitPolicyResolution"))
        XCTAssertTrue(contents.contains("worktree.commit-policy.confirm-and-continue"))
        XCTAssertTrue(contents.contains("WorktreeCommitPolicyAction.allCases"))
        XCTAssertTrue(contents.contains("resolveBlockedMarkdownAndContinue"))
        XCTAssertTrue(contents.contains("Choose Action"))
        XCTAssertFalse(contents.contains("decisions[file.path] ?? .ignore"))
        XCTAssertTrue(contents.contains("worktree.integrate.resolve-markdown-residue"))
        XCTAssertTrue(contents.contains("resolveCommitPolicyResidue"))
        XCTAssertFalse(contents.contains("Button(L10n(\"Later\"))"))
    }

    func testGitOperationAndActiveMergeExposeExplicitRecoveryControls() throws {
        let root = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let view = try String(
            contentsOf: root.appendingPathComponent("Sources/CopetsMac/WorktreeManagementView.swift"),
            encoding: .utf8
        )
        let client = try String(
            contentsOf: root.appendingPathComponent("Sources/CopetsMac/WorktreeManagementClient.swift"),
            encoding: .utf8
        )

        XCTAssertTrue(view.contains("worktree.git-operation.continue"))
        XCTAssertTrue(view.contains("worktree.git-operation.abort"))
        XCTAssertTrue(view.contains("Stop this task and keep completed merges?"))
        XCTAssertTrue(view.contains("cancellation_requested"))
        XCTAssertTrue(client.contains("/git-operation"))
        XCTAssertTrue(client.contains("force: true"))
    }

    func testJobEventsRefreshCompletionWithoutStartingAViewPollingLoop() throws {
        let root = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let view = try String(
            contentsOf: root.appendingPathComponent("Sources/CopetsMac/WorktreeManagementView.swift"),
            encoding: .utf8
        )
        let client = try String(
            contentsOf: root.appendingPathComponent("Sources/CopetsMac/WorktreeManagementClient.swift"),
            encoding: .utf8
        )

        XCTAssertFalse(view.contains(".task(id: client.jobPollingTaskID)"))
        XCTAssertTrue(client.contains("if becameTerminal, detail != nil"))
        XCTAssertTrue(client.contains("loadRepository(next.repositoryId, force: true, presentsLoadingState: false)"))
        XCTAssertTrue(view.contains("if worktree.mergedIntoMain == true"))
        XCTAssertFalse(view.contains("completedItem.mergeStatus"))
    }

    func testUnsafeStagedTreeFailureShowsStructuredPathRecovery() throws {
        let root = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let view = try String(
            contentsOf: root.appendingPathComponent("Sources/CopetsMac/WorktreeManagementView.swift"),
            encoding: .utf8
        )

        XCTAssertTrue(view.contains("job.stagedTreeBlocker"))
        XCTAssertTrue(view.contains("stagedTreeBlockerDetails"))
        XCTAssertTrue(view.contains("SYMLINK_ESCAPES_REPOSITORY"))
        XCTAssertTrue(view.contains("Revalidate and Continue"))
    }

    private func repository(_ id: String) -> ManagedRepository {
        ManagedRepository(
            id: id, path: "/repo/.git", name: id, discoveredAt: "now", lastValidatedAt: "now",
            mainPath: "/repo", availability: "available", worktreeCount: 2
        )
    }

    private func worktree(_ id: String, isMain: Bool) -> ManagedWorktree {
        ManagedWorktree(
            worktreeId: id, path: isMain ? "/repo" : "/feature", isMain: isMain,
            availability: "available", headOid: "head", branchName: isMain ? "main" : "feature/one",
            isDetached: false, isLocked: false, lockReason: nil, isPrunable: false, pruneReason: nil,
            state: "clean", dirty: false,
            statusSummary: "", diffStat: "", changedFiles: [], operationState: nil, conflictFiles: [],
            mergedIntoMain: isMain, synchronizedWithMain: true, aheadOfMain: 0, behindMain: 0,
            pendingIntegration: false, associations: [], deletionBlocker: nil
        )
    }

    @MainActor
    private func descendants<ViewType: NSView>(
        of view: NSView,
        matching type: ViewType.Type
    ) -> [ViewType] {
        view.subviews.flatMap { child in
            let matchingChild = (child as? ViewType).map { [$0] } ?? []
            return matchingChild + descendants(of: child, matching: type)
        }
    }
}
