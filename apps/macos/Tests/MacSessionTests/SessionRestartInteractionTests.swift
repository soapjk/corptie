import Foundation
import Testing
@testable import CorptieMac

struct SessionRestartInteractionTests {
    @Test
    func flatAndGroupedWorkerEntriesShareTaskActionsWithoutChangingSessionDeletionTarget() throws {
        let outline = try contents(of: "Console/UnifiedConsoleOutline.swift")
        let host = try contents(of: "UnifiedConsoleView.swift")
        let menus = try contents(of: "Console/UnifiedConsoleWorkTaskList.swift")
        let row = try contents(of: "Console/ConsoleSessionRows.swift")
        let session = try contents(of: "Console/SessionContextMenuContent.swift")
        #expect(outline.contains("sessionContextMenuContent(for: session, isRenaming: isRenaming)"))
        #expect(host.contains("sessionContextMenuContent(for: session, isRenaming: isRenaming)"))
        #expect(row.contains("menuContent(session, $isRenaming)"))
        #expect(menus.contains("let task = entityClient.task(workerSessionID)"))
        #expect(menus.contains("taskContextMenuContent(for: task, session: session)"))
        #expect(outline.contains("let parent = entityClient.task(id)"))
        #expect(session.contains("backendClient.delete(session: session)"))
        #expect(session.contains("Delete This Session…"))
        #expect(menus.contains("DesktopTaskSessionDeletion.retain(task, reason: \"CLEANUP_SCOPE_CHANGED\")"))
        #expect(menus.contains("Button(L10n(\"删除会话\"), systemImage: \"trash\""))
        #expect(row.contains(".taskSessionCleanupRow("))
        #expect(menus.contains(".taskSessionCleanupRow("))
        #expect(try contents(of: "ConsoleCardWorkspace.swift").contains(".taskSessionCleanupRow("))
        let start = try #require(menus.range(of: "func sessionContextMenuContent("))
        #expect(!menus[start.lowerBound...].contains("entityClient.tasks.first(where:"))
    }

    @Test
    func restartMenusObserveTheClientThatExecutesTheAction() throws {
        let session = try contents(of: "Console/SessionContextMenuContent.swift")
        let task = try contents(of: "Console/UnifiedConsoleWorkTaskList.swift")
        #expect(session.contains("@ObservedObject var commandState: SessionCommandController"))
        #expect(!session.contains("BackendClient.shared.sessionCommandController"))
        #expect(session.contains("SessionRestartMenuButton(commandState: backendClient.sessionCommandController"))
        #expect(task.contains("SessionRestartMenuButton(commandState: backendClient.sessionCommandController"))
    }

    @Test
    func selectedTaskContextMenuKeepsTaskOperationsAndAnExplicitSessionSection() throws {
        let source = try contents(of: "Console/UnifiedConsoleWorkTaskList.swift")
        let menuStart = try #require(source.range(of: "func taskContextMenuContent("))
        let row = source[menuStart.lowerBound...]

        #expect(row.contains("taskPendingRename = task"))
        #expect(row.contains("taskPendingEdit = task"))
        #expect(row.contains("restartTask(task)"))
        #expect(!row.contains("taskDeletionPresentation = task"))
        #expect(row.contains("Menu(L10n(\"This Session\"))"))
        #expect(row.contains("SessionContextMenuContent(session: session"))
        #expect(row.contains("showsDelete: false"))
        #expect(row.components(separatedBy: "systemImage: \"trash\"").count - 1 == 1)
        #expect(row.contains("requestTaskSessionDeletion(task, session: session)"))
        #expect(row.contains("!canStartSessionCleanup"))
        #expect(row.contains("DesktopTaskSessionDeletion.request(task, session: session"))
        #expect(row.contains("DesktopTaskSessionDeletion.retain(task, reason: \"CLEANUP_SCOPE_CHANGED\")"))
        #expect(row.contains("taskDeletionPresentation = presentation"))
        let actions = try contents(of: "Console/UnifiedConsoleTaskActions.swift")
        #expect(actions.contains("BackendClient.shared.isOnline && BackendClient.shared.storeReady"))
        #expect(actions.contains("TaskDeletionConfirmationPolicy.canBeginCountdown(state)"))
        #expect(actions.contains("let target = task.deletionTarget(for: session)"))
        #expect(actions.contains("review(.init(task: current, reason: taskSessionCleanupReason(reason)))"))
        #expect(!actions.contains("review(target, nil)"))
        #expect(actions.contains("current.logicalSessionId == logicalID"))
        #expect(actions.contains("current.currentSessionId == sessionID"))
        #expect(actions.contains("ComposerDraftRepository.shared.protectedWorkerSessionIDs(items)"))
        #expect(actions.contains("review: review, canSubmit: { available }, submitting:"))
        #expect(try contents(of: "UnifiedConsoleView.swift").contains("taskSessionCleanup.cancelUnsent()"))
        #expect(try contents(of: "Console/UnifiedConsoleTaskActions.swift").contains("restartWorkerSession(workerSessionId: task.id)"))
    }

    @Test
    func sessionHeaderUsesDisplayedSessionTitle() throws {
        let source = try contents(of: "Conversation/ConversationHeader.swift")
        let headerStart = try #require(source.range(of: "struct DetailHeaderView: View"))
        let header = source[headerStart.lowerBound...]

        #expect(header.contains("let session: TaskSession?"))
        #expect(header.contains("Self.displayTitle(session: session)"))
        #expect(header.contains("session.title"))
        #expect(header.contains("guard let session else { return initialTitle }"))
        #expect(try contents(of: "UnifiedConversationCreateView.swift")
            .contains("initialTitle: draftState.submission?.initialTitle"))
        #expect(!header.contains("backendClient.selectedSession?.title"))
        #expect(try contents(of: "Conversation/SessionConversationContent.swift")
            .contains("DetailHeaderView(session: selectedSession, historicalWorkspacePath: displayedTimelineSnapshot?.cwd)"))
        #expect(header.contains("Text(selectedTitle)"))
        #expect(header.contains("copySessionTitle(selectedTitle)"))
        #expect(header.contains("copyConfirmation(visible: didCopySessionTitle)"))
        #expect(header.contains("if didCopyWorkspacePath {"))
        #expect(header.contains("copyConfirmation(visible: true)"))
        #expect(!header.contains("Label(L10n(\"Copied\"), systemImage: \"checkmark\")"))
        #expect(!header.contains(".transition(.opacity.combined(with: .scale"))
    }

    @Test
    func sessionHeaderHidesGitHubPushEntryButKeepsOtherActions() throws {
        let source = try contents(of: "Conversation/ConversationHeader.swift")
        #expect(!source.contains("GitHubPushButtonVisual"))
        #expect(!source.contains("prepareGitHubPush()"))
        #expect(!source.contains("Commit and Push to GitHub"))
        #expect(!source.contains("case manageWorktrees"))
        #expect(source.contains("case reconnect"))
        #expect(source.contains("openWorktreeManagement()"))
    }

    @Test
    func sessionHeaderKeepsStatusPathAndServiceDotWithoutProviderBranding() throws {
        let source = try contents(of: "Conversation/ConversationHeader.swift")
        let rowStart = try #require(source.range(of: "private var headerControlRow: some View"))
        let rowEnd = try #require(source.range(of: "private var selectedTitle:", range: rowStart.upperBound..<source.endIndex))
        let row = source[rowStart.lowerBound..<rowEnd.lowerBound]

        #expect(source.contains("GlassEffectContainer(spacing: 6)"))
        #expect(row.contains("headerIdentityCapsule"))
        // Keep the title close to the path/worktree metadata line: two rows
        // only, so the capsule has a constant height that fits the pinned
        // header accessory. Badges ride along the title row instead of adding
        // a third row that would clip the path line.
        #expect(row.contains("VStack(alignment: .leading, spacing: 2)"))
        #expect(row.contains("if showsHistoricalThread {"))
        #expect(row.contains("} else if showsContinuationFailure {"))
        #expect(!row.contains("HStack(alignment: .firstTextBaseline, spacing: 6)"))
        #expect(row.contains(".frame(height: MainWindowPageLayoutMetrics.headerPrimaryRowHeight)"))
        #expect(MainWindowPageLayoutMetrics.headerPrimaryRowHeight == 28)
        #expect(row.contains(".multilineTextAlignment(.leading)"))
        #expect(row.contains("ComposerStatusSurface(sessionID: selectedSession.id"))
        #expect(!row.contains("SessionHeaderProviderIdentity("))
        #expect(!row.contains("ProviderBrandLabel("))
        #expect(row.contains(".foregroundStyle(.primary)"))
        #expect(row.contains("if let cwd = workspacePath"))
        #expect(!row.contains("gitHeadState.stampText"))
        #expect(!row.contains("GitBranchStamp(headState: gitHeadState)"))
        #expect(!row.contains("Label(L10n(\"Context handoff\")"))
        #expect(row.contains("RepositoryServiceStatusDot(status: status.service)"))
        #expect(!row.contains("headerActionButton(.manageWorktrees)"))
        #expect(!row.contains("RepositoryWorktreeStatusChip"))
        #expect(!source.contains("shouldSuggestWorktreeManagement"))
        #expect(source.contains("session?.external?.workspace?.repositoryId != nil || displayedRepositoryStatus != nil"))
        #expect(row.contains("Button(action: openWorktreeManagement)"))
        #expect(row.contains(".accessibilityIdentifier(\"session.detail.worktree\")"))
        #expect(!row.contains(".padding(.top, 8)"))
        #expect(row.contains(".accessibilityIdentifier(\"session.detail.detach\")"))
        #expect(row.contains(".accessibilityIdentifier(\"session.detail.actions\")"))
        #expect(row.contains(".accessibilityIdentifier(\"session.detail.toggle-column\")"))
        #expect(row.contains("visibility.wrappedValue.toggle()"))
        #expect(row.contains(".corptieIconMenuStyle()"))
        #expect(row.contains(".menuIndicator(.hidden)"))
        #expect(!row.contains(".conversationGlassControl()"))
    }

    @Test
    func conversationHeaderCallSitesGiveBackTheBottomPadding() throws {
        let host = try contents(of: "Console/SessionPageHostSwitcher.swift")
        #expect(host.contains("showsHeader: false"))
        #expect(host.contains("renderInputs: inputs"))
        #expect(host.contains("} header: {\n            SessionConversationHeaderSurface(inputs: inputs"))
        let surface = try contents(of: "Conversation/SessionConversationContent.swift")
        #expect(surface.contains("if showsHeader { conversationHeader }"))
        let start = try #require(surface.range(of: "private var conversationHeader: some View"))
        let end = try #require(surface.range(of: "private var currentSessionDisplayEntries", range: start.upperBound..<surface.endIndex))
        let header = surface[start.upperBound..<end.lowerBound]
        #expect(header.contains("SessionConversationHeaderSurface(inputs:"))
        #expect(!header.contains(".padding(.bottom, 8)"))
    }

    @Test
    func selectedSessionHeaderMenuOnlyOpensTheWorkspaceAndHidesItsIndicator() throws {
        let source = try contents(of: "Conversation/ConversationHeader.swift")
        let headerStart = try #require(source.range(of: "struct DetailHeaderView: View"))
        let menuEnd = try #require(source.range(of: ".accessibilityIdentifier(\"session.detail.actions\")"))
        let menuStart = try #require(source.range(
            of: "if session != nil {",
            range: headerStart.upperBound..<menuEnd.lowerBound
        ))
        let menu = source[menuStart.lowerBound..<menuEnd.upperBound]

        #expect(menu.contains("headerActionMenu"))
        #expect(source.components(separatedBy: "Button(action: openWorkspaceInVSCode)").count - 1 == 1)
        #expect(source.components(separatedBy: "Button(action: openWorkspaceInFinder)").count - 1 == 1)
        #expect(menu.contains(".menuIndicator(.hidden)"))
        #expect(!menu.contains("SessionContextMenuContent("))
    }

    @Test
    func selectedSessionHeaderHidesOrdinaryWorkspaceContinuationState() throws {
        let source = try contents(of: "Conversation/ConversationHeader.swift")

        #expect(!source.contains("Continuing after Worktree switch"))
        #expect(source.contains("Worktree continuation failed"))
    }

    @Test
    func sessionsTabSidebarExposesRestartThroughTheSharedContextMenu() throws {
        let sessionsSource = try contents(of: "Console/ConsoleSessionRows.swift")
        let rowStart = try #require(sessionsSource.range(of: "struct ConsoleSessionRow<MenuContent: View>: View"))
        let rowEnd = try #require(sessionsSource.range(
            of: "func sessionMatchingPendingSelection",
            range: rowStart.upperBound..<sessionsSource.endIndex
        ))
        let row = sessionsSource[rowStart.lowerBound..<rowEnd.lowerBound]

        #expect(row.contains(".contextMenu"))
        #expect(row.contains("menuContent(session, $isRenaming)"))
    }

    @Test
    func restartRemainsDiscoverableWhenTemporarilyUnavailable() throws {
        let source = try contents(of: "Console/SessionContextMenuContent.swift")
        let menuStart = try #require(source.range(of: "struct SessionContextMenuContent: View"))
        let menu = source[menuStart.lowerBound...]

        #expect(menu.contains("L10n(\"Restart Session\")"))
        #expect(menu.contains(".disabled(session?.canRequestRestart != true || isPending"))
        #expect(try contents(of: "DesktopProjectDirectory.swift").contains("actions?.restart?.available ??"))
        #expect(!menu.contains("if session.canRequestRestart"))
        #expect(!menu.contains("if session.actions?.restart?.available == true"))
    }

    @Test
    func restartRequestCarriesAStableOperationKeyAndSurfacesFailures() throws {
        let backendSource = try contents(of: "Backend/SessionLifecycleController.swift")
        let restartStart = try #require(backendSource.range(of: "func restart(session: TaskSession)"))
        let restartEnd = try #require(backendSource.range(
            of: "private func beginRestartActivity(",
            range: restartStart.upperBound..<backendSource.endIndex
        ))
        let restart = backendSource[restartStart.lowerBound..<restartEnd.lowerBound]

        #expect(restart.contains("perform(.restart, for: session)"))
        #expect(restart.contains("failRestartActivity(for: session.id)"))
        #expect(restart.contains("Restart failed: %@"))

        let consoleSource = try contents(of: "Console/UnifiedConsoleTaskActions.swift")
        let taskRestartStart = try #require(consoleSource.range(of: "func restartTask(_ task: CorptieWorkerSession)"))
        let taskRestartEnd = try #require(consoleSource.range(
            of: "func prepareTaskChat(",
            range: taskRestartStart.upperBound..<consoleSource.endIndex
        ))
        let taskRestart = consoleSource[taskRestartStart.lowerBound..<taskRestartEnd.lowerBound]
        #expect(taskRestart.contains("guard await entityClient.restartWorkerSession"))
        #expect(taskRestart.contains("taskRestartError = entityClient.errorMessage"))
    }

    @Test
    func providerSwitchReconcilesAndRetriesAStaleRouteExactlyOnce() throws {
        let source = try contents(of: "Backend/SessionConfigurationController.swift")
        #expect(source.contains("for attempt in 0...1"))
        #expect(source.contains(#"failure.code == "STALE_SESSION_ROUTE" && attempt == 0"#))
        #expect(source.contains(".switchWorkspaceProvider("))
        #expect(source.contains("loadWorkspaceConfiguration(session: current, route: route)"))
    }

    private func contents(of fileName: String) throws -> String {
        let sourceRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/CopetsMac")
        return try String(
            contentsOf: sourceRoot.appendingPathComponent(fileName),
            encoding: .utf8
        )
    }
}
