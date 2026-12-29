import AppKit
import Combine
import CorptieClientCore
import CorptieConversation
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

// Page-local presentation only; retained pages do not share mailbox state.
private struct SessionMailboxVisibilityKey: EnvironmentKey {
    static let defaultValue: Binding<Bool>? = nil
}
extension EnvironmentValues {
    var sessionMailboxVisibility: Binding<Bool>? {
        get { self[SessionMailboxVisibilityKey.self] }
        set { self[SessionMailboxVisibilityKey.self] = newValue }
    }
}

extension TaskSession {
    func showsScheduledWake(in tasks: [CorptieWorkerSession]) -> Bool {
        if hasPendingScheduledWake == true { return true }
        guard let workerSessionId else { return false }
        return tasks.first { $0.id == workerSessionId }?.hasPendingScheduledWake == true
    }
}

/// Legacy observation stays outside the value-only header used by retained pages.
struct DetailHeaderView: View {
    let session: TaskSession?
    var historicalWorkspacePath: String? = nil
    var activity: ConversationDetailPresentationActivity? = nil
    @EnvironmentObject private var backendClient: BackendClient
    @ObservedObject private var entityClient = EntityAPIClient.shared
    @ObservedObject private var supplementaryData = BackendClient.shared.supplementaryDataController
    @ObservedObject private var commandState = BackendClient.shared.sessionCommandController
    var body: some View {
        SessionConversationHeaderSurface(session: session, historicalWorkspacePath: historicalWorkspacePath,
            activity: activity, backendClient: backendClient,
            repositoryStatus: supplementaryData.selectedSessionID == session?.id ? supplementaryData.selectedRepositoryWorktreeStatus : nil,
            showsHistoricalThread: backendClient.sessionSelectionController.selectedSessionID == session?.id && backendClient.viewingHistoricalThreadId != nil,
            hasPendingScheduledWake: session?.showsScheduledWake(in: entityClient.tasks) == true)
    }
}

struct SessionConversationHeaderSurface: View {
    @Environment(\.detailColumnVisibility) private var detailColumnVisibility
    let session: TaskSession?
    let historicalWorkspacePath: String?
    var activity: ConversationDetailPresentationActivity? = nil
    private var isPresentationActive: Bool { activity?.isActive ?? true }
    private var isDetached: Bool { renderInputs?.window == .detached }
    private var canAct: Bool {
        if let renderInputs { return renderInputs.actionSession(generation: renderInputs.activity.generation) != nil }
        return (activity?.allows(generation: activity?.generation ?? 0) ?? true)
            && session?.id != nil && backendClient.sessionSelectionController.selectedSessionID == session?.id
    }
    private let backendClient: BackendClient
    @Environment(\.isLiquidGlass) private var isLiquidGlass
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.sessionMailboxVisibility) private var mailboxVisibility
    @State private var didCopySessionTitle = false
    @State private var sessionTitleCopyFeedbackTask: Task<Void, Never>?
    @State private var didCopyWorkspacePath = false
    @State private var showingFiles = false
    @State private var workspacePathCopyFeedbackTask: Task<Void, Never>?
    struct RepositoryStatusSnapshot {
        let serverID: String
        let sessionID: String?
        let workspacePath: String?
        let status: RepositoryWorktreeStatusResponse
        func value(serverID: String, sessionID: String?, workspacePath: String?) -> RepositoryWorktreeStatusResponse? {
            self.serverID == serverID && self.sessionID == sessionID && self.workspacePath == workspacePath ? status : nil
        }
    }
    @State private var lastRepositoryStatus: RepositoryStatusSnapshot?
    private let incomingRepositoryStatus: RepositoryWorktreeStatusResponse?
    private var displayedRepositoryStatus: RepositoryWorktreeStatusResponse? {
        incomingRepositoryStatus ?? lastRepositoryStatus?.value(serverID: backendClient.baseURL.absoluteString, sessionID: session?.id, workspacePath: workspacePath)
    }
    private let showsHistoricalThread: Bool
    private let hasPendingScheduledWake: Bool
    private let renderInputs: SessionPageRenderInputs?
    private let initialTitle: String?

    init(inputs: SessionPageRenderInputs, backendClient: BackendClient) {
        self.init(session: inputs.session, historicalWorkspacePath: inputs.timelineSnapshot?.cwd,
            backendClient: backendClient, repositoryStatus: inputs.repositoryStatus,
            showsHistoricalThread: inputs.historicalThreadID != nil,
            hasPendingScheduledWake: inputs.session.showsScheduledWake(in: inputs.tasks),
            renderInputs: inputs)
    }

    init(session: TaskSession?, historicalWorkspacePath: String? = nil,
         activity: ConversationDetailPresentationActivity? = nil, backendClient: BackendClient,
         repositoryStatus: RepositoryWorktreeStatusResponse?, showsHistoricalThread: Bool,
         hasPendingScheduledWake: Bool, renderInputs: SessionPageRenderInputs? = nil,
         initialTitle: String? = nil) {
        self.initialTitle = initialTitle
        self.session = session; self.historicalWorkspacePath = historicalWorkspacePath
        self.activity = renderInputs?.activity ?? activity; self.backendClient = backendClient
        self.incomingRepositoryStatus = repositoryStatus; self.showsHistoricalThread = showsHistoricalThread
        self.hasPendingScheduledWake = hasPendingScheduledWake
        self.renderInputs = renderInputs
    }

    var body: some View {
        let _ = SessionSwitchTrace.shared.mark(.headerBody, sessionID: session?.id ?? "")
        headerControls
            .sheet(isPresented: $showingFiles) {
                if let id = session?.id {
                    WorkspaceFiles { try await DesktopSessionSync.route(id) }.id(id)
                }
            }
            .onChange(of: incomingRepositoryStatus, initial: true) { _, status in
                guard let status else { return }
                lastRepositoryStatus = RepositoryStatusSnapshot(serverID: backendClient.baseURL.absoluteString, sessionID: session?.id, workspacePath: workspacePath, status: status)
            }
            .onReceive(backendClient.gitHubPushController.$preparation.dropFirst().whilePresented(isPresentationActive && !isDetached)) { preparation in
                guard canAct else { return }
                if let preparation {
                    GitHubPushConfirmationWindowManager.shared.show(
                        preparation: preparation,
                        backendClient: backendClient
                    )
                } else {
                    GitHubPushConfirmationWindowManager.shared.close()
                }
            }
            .onChange(of: session?.id) { _, _ in
                showingFiles = false
                sessionTitleCopyFeedbackTask?.cancel()
                sessionTitleCopyFeedbackTask = nil
                didCopySessionTitle = false
                workspacePathCopyFeedbackTask?.cancel(); workspacePathCopyFeedbackTask = nil
                didCopyWorkspacePath = false
            }
            .onChange(of: isPresentationActive) { _, active in
                guard !active else { return }
                showingFiles = false
                sessionTitleCopyFeedbackTask?.cancel(); sessionTitleCopyFeedbackTask = nil
                workspacePathCopyFeedbackTask?.cancel(); workspacePathCopyFeedbackTask = nil
                didCopySessionTitle = false; didCopyWorkspacePath = false
            }
            .onDisappear {
                sessionTitleCopyFeedbackTask?.cancel()
                sessionTitleCopyFeedbackTask = nil
                workspacePathCopyFeedbackTask?.cancel(); workspacePathCopyFeedbackTask = nil
                didCopySessionTitle = false; didCopyWorkspacePath = false
            }
    }

    @ViewBuilder
    private var headerControls: some View {
        if #available(macOS 26.0, *), isLiquidGlass {
            GlassEffectContainer(spacing: 6) { headerControlRow }
        } else {
            headerControlRow
        }
    }

    @Environment(\.compactMainHeader) private var compactMainHeader

    private var headerControlRow: some View {
        HStack(alignment: .top, spacing: 10) {
            HStack {
                if isLiquidGlass {
                    Button {
                        withAnimation(.easeOut(duration: 0.16)) {
                            guard canAct else { return }
                            backendClient.closeDetail()
                        }
                    } label: {
                        Image(systemName: "chevron.left")
                            .font(.system(size: 13, weight: .bold))
                            .frame(width: 28, height: 28)
                    }
                    .buttonStyle(.corptieInline)

                    .help(L10n("Back to task list"))
                }
            }
            .frame(width: isLiquidGlass ? 28 : 0, alignment: .leading)

            headerIdentityCapsule
                .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)

            if isPresentationActive, !isLiquidGlass {
                MainWindowTaskSurfaceView()
                    .frame(height: MainWindowPageLayoutMetrics.headerPrimaryRowHeight)
            }

            HStack(spacing: 6) {
                if !compactMainHeader, let action = primaryHeaderAction { headerActionButton(action) }
                if session != nil {
                    if !compactMainHeader {
                        if let visibility = detailColumnVisibility {
                            Button {
                                guard canAct else { return }
                                mailboxVisibility?.wrappedValue = true
                                if mailboxVisibility?.wrappedValue == true { visibility.wrappedValue = true }
                            } label: {
                                HStack(spacing: 2) {
                                    Image(systemName: "envelope")
                                    if let count = session?.mailboxPendingCount, count > 0 { Text(count > 99 ? "99+" : "\(count)").font(.caption2) }
                                }.frame(minWidth: 28, minHeight: 28)
                            }.buttonStyle(.corptieInline).disabled(mailboxVisibility == nil).help(L10n("打开会话信箱")).accessibilityLabel(L10n("打开会话信箱"))
                            Button {
                                visibility.wrappedValue.toggle()
                            } label: {
                                Image(systemName: "sidebar.right")
                                    .font(.system(size: 12, weight: .semibold))
                                    .frame(width: 28, height: 28)
                            }
                            .buttonStyle(.corptieInline)
                            .help(L10n(visibility.wrappedValue ? "Hide Detail" : "Show Detail"))
                            .accessibilityLabel(L10n(visibility.wrappedValue ? "Hide Detail" : "Show Detail"))
                            .accessibilityIdentifier("session.detail.toggle-column")
                            .background(DetailToggleClickTarget())
                        }
                        if !isDetached {
                            Button {
                                guard canAct, let session else { return }
                                DetachedChatWindowManager.shared.show(session: session)
                            } label: {
                                Image(systemName: "macwindow.on.rectangle")
                                    .font(.system(size: 12, weight: .semibold))
                                    .frame(width: 28, height: 28)
                            }
                            .buttonStyle(.corptieInline)
                            .help(L10n("Open chat in floating window"))
                            .accessibilityLabel(L10n("Open chat in floating window"))
                            .accessibilityIdentifier("session.detail.detach")
                        }
                    }
                    Menu {
                        if compactMainHeader {
                            if let action = primaryHeaderAction { headerActionButton(action) }
                            if let visibility = detailColumnVisibility {
                                Button(L10n("打开会话信箱")) {
                                    mailboxVisibility?.wrappedValue = true
                                    visibility.wrappedValue = true
                                }.disabled(mailboxVisibility == nil || !canAct)
                                Button(L10n(visibility.wrappedValue ? "Hide Detail" : "Show Detail")) {
                                    visibility.wrappedValue.toggle()
                                }
                            }
                            if !isDetached {
                                Button(L10n("Open chat in floating window")) {
                                    if canAct, let session { DetachedChatWindowManager.shared.show(session: session) }
                                }
                            }
                        }
                        headerActionMenu
                        if session?.workerSessionId != nil, !showsHistoricalThread {
                            Button(L10n("工作区文件"), systemImage: "folder") {
                                if canAct { showingFiles = true }
                            }
                        }
                        Button(L10n("Resources and audit"), systemImage: "doc.text.magnifyingglass") {
                            if let session {
                                let project = session.projectId.map { ClientWorkspaceScope.parse($0)?.resource ?? $0 }
                                AppTabRouter.shared.openResource(.init(id: "", projectId: project), from: session.id)
                            } else { AppTabRouter.shared.selectTab(.resources) }
                        }
                    } label: {
                        Image(systemName: "ellipsis")
                            .font(.system(size: 13, weight: .semibold))
                            .frame(width: 28, height: 28)
                    }
                    .corptieIconMenuStyle()
                    .menuIndicator(.hidden)
                    .frame(width: 28, height: 28)

                    .help(L10n("More actions"))
                    .accessibilityLabel(L10n("More actions"))
                    .accessibilityIdentifier("session.detail.actions")
                }
            }
            .fixedSize(horizontal: true, vertical: false)
            .foregroundStyle(.secondary)
        }

    }

    private var showsContinuationFailure: Bool {
        session?.external?.workspace?.continuationState == "failed"
    }

    private var headerIdentityCapsule: some View {
        VStack(alignment: .leading, spacing: 2) {
            if let selectedTitle {
                Button {
                    copySessionTitle(selectedTitle)
                } label: {
                    HStack(spacing: 4) {
                        Text(selectedTitle)
                            .font(WorkbenchTypography.font(for: .conversationTitle))
                            .foregroundStyle(.primary)
                            .lineLimit(1)
                            .minimumScaleFactor(0.75)
                            .truncationMode(.tail)
                            .multilineTextAlignment(.leading)
                            .accessibilityAddTraits(.isHeader)
                        if hasPendingScheduledWake {
                            ConsoleScheduledWakeIcon(isActive: scenePhase == .active && isPresentationActive)
                                .accessibilityIdentifier("conversation-task-scheduled-wake")
                        }
                        // Status badges ride on the title row. A separate row
                        // would make the capsule taller than the fixed header
                        // accessory height and clip the path line underneath.
                        if showsHistoricalThread {
                            Label(L10n("Read-only history"), systemImage: "clock.arrow.circlepath")
                                .font(.system(size: 9, weight: .bold))
                                .foregroundStyle(.orange)
                                .fixedSize(horizontal: true, vertical: false)
                        } else if showsContinuationFailure {
                            Label(L10n("Worktree continuation failed"), systemImage: "exclamationmark.triangle.fill")
                                .font(.system(size: 9, weight: .bold))
                                .foregroundStyle(.orange)
                                .fixedSize(horizontal: true, vertical: false)
                        }
                        copyConfirmation(visible: didCopySessionTitle)
                    }
                }
                .buttonStyle(.corptieInline)
                .help(L10n("Click to copy Session title"))
                .accessibilityLabel(L10n("Copy Session title"))
                .accessibilityValue(selectedTitle)
                .accessibilityIdentifier("conversation-task-title")
                // Match the sidebar's primary row; metadata stays on its own second row.
                .frame(height: MainWindowPageLayoutMetrics.headerPrimaryRowHeight)
            }
            HStack(alignment: .center, spacing: 6) {
                if let selectedSession = session {
                    ComposerStatusSurface(sessionID: selectedSession.id,
                        status: selectedSession.executionTaskStatus, isReady: selectedSession.isReady,
                        notReadyReason: selectedSession.notReadyReason, renderInputs: renderInputs)
                        .layoutPriority(1)
                }
                if let cwd = workspacePath, !cwd.isEmpty {
                    Button(action: copyWorkspacePath) {
                        HStack(spacing: 4) {
                            Text(repositoryName ?? URL(fileURLWithPath: cwd).lastPathComponent)
                                .lineLimit(1)
                            if didCopyWorkspacePath {
                                copyConfirmation(visible: true)
                            }
                        }
                        .font(WorkbenchTypography.font(for: .conversationMetadata))
                        .foregroundStyle(.secondary)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.corptieLink)
                    .help(L10nFormat("Copy full workspace path: %@", cwd))
                }
                if let status = displayedRepositoryStatus {
                    RepositoryServiceStatusDot(status: status.service)
                        .help(repositoryServiceStatusHelp(status))
                }
                if hasWorktreeTarget, remoteTask || workspacePath != nil || session?.external?.workspace?.id != nil {
                    Button(action: openWorktreeManagement) {
                        Image(systemName: "arrow.triangle.branch")
                            .font(WorkbenchTypography.font(for: .conversationMetadata))
                            .frame(width: 20)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.corptieInline)
                    .foregroundStyle(.secondary)
                    .help(L10n("Show in Worktree Management"))
                    .accessibilityLabel(L10n("Show in Worktree Management"))
                    .accessibilityIdentifier("session.detail.worktree")
                }
            }

        }
        .padding(.horizontal, 8)
        .help(selectedTitle ?? "")
    }

    private var selectedTitle: String? {
        guard let session else { return initialTitle }
        return Self.displayTitle(session: session)
    }

    static func displayTitle(session: TaskSession) -> String {
        session.title
    }

    private var selectedSessionWorktree: RepositoryWorktreeStatus? {
        guard let sessionId = session?.id,
              let status = displayedRepositoryStatus else { return nil }
        if let bound = status.repository.worktrees.first(where: { worktree in
            worktree.sessions.contains(where: { $0.sessionId == sessionId })
        }) {
            return bound
        }
        guard let workspacePath else { return nil }
        let normalized = URL(fileURLWithPath: workspacePath).standardizedFileURL.path
        return status.repository.worktrees.first {
            URL(fileURLWithPath: $0.path).standardizedFileURL.path == normalized
        }
    }

    private enum HeaderAction {
        case returnToActiveThread
        case reconnect
    }

    private var primaryHeaderAction: HeaderAction? {
        if showsHistoricalThread {
            return .returnToActiveThread
        }
        if canReconnectSelectedSession {
            return .reconnect
        }
        return nil
    }

    private var canReconnectSelectedSession: Bool {
        session?.canResumeNow == true
            && session?.isConnected == false
    }

    private var remoteTask: Bool {
        ClientWorkspaceScope.isScoped(session?.id) && session?.workerSessionId != nil
    }

    private var hasWorktreeTarget: Bool {
        remoteTask || session?.external?.workspace?.id != nil || session?.external?.workspace?.repositoryId != nil || displayedRepositoryStatus != nil
    }

    @ViewBuilder
    private func headerActionButton(_ action: HeaderAction) -> some View {
        switch action {
        case .returnToActiveThread:
            Button {
                guard canAct, backendClient.selectedSession?.id == session?.id else { return }
                backendClient.returnToActiveThread()
            } label: {
                Label(L10n("Active thread"), systemImage: "arrow.forward.circle")
                    .font(.system(size: 11, weight: .semibold))
            }
            .buttonStyle(.corptieInline)
            .help(L10n("Return to the active workspace thread"))
        case .reconnect:
            Button {
                guard canAct, let session else { return }
                backendClient.reconnect(session: session)
            } label: {
                Image(systemName: "link")
                    .font(.system(size: 11, weight: .bold))
                    .frame(width: 28, height: 28)
            }
            .buttonStyle(.corptieInline)
            .help(L10n("Reconnect session"))
        }
    }

    @ViewBuilder
    private var headerActionMenu: some View {
        if showsHistoricalThread {
            Button {
                guard canAct, backendClient.selectedSession?.id == session?.id else { return }
                backendClient.returnToActiveThread()
            } label: {
                Label(L10n("Active thread"), systemImage: "arrow.forward.circle")
            }
        }

        if canReconnectSelectedSession {
            Button {
                guard canAct, let session else { return }
                backendClient.reconnect(session: session)
            } label: {
                Label(L10n("Reconnect session"), systemImage: "link")
            }
        }

        Button {
            openWorktreeManagement()
        } label: {
            Label(L10n("Manage repository worktrees and service"), systemImage: "arrow.triangle.branch")
        }
        .disabled(!hasWorktreeTarget)

        Divider()

        Button(action: openWorkspaceInVSCode) {
            Label(L10n("Open in Visual Studio Code"), systemImage: "chevron.left.forwardslash.chevron.right")
        }
        .disabled(workspacePath == nil)

        Button(action: openWorkspaceInTerminal) {
            Label(L10n("Open Terminal"), systemImage: "terminal")
        }
        .disabled(workspacePath == nil)

        Button(action: openWorkspaceInFinder) {
            Label(L10n("Open in Finder"), systemImage: "folder")
        }
        .disabled(workspacePath == nil)
    }

    private func openWorktreeManagement() {
        guard canAct else { return }
        if let id = session?.id, ClientWorkspaceScope.isScoped(id) {
            AppTabRouter.shared.openRemoteWorktrees(from: id)
            return
        }
        AppDelegate.shared?.openWorktreeManagement(
            repositoryId: WorktreeNavigationTarget.preferredRepositoryId(
                sessionRepositoryId: session?.external?.workspace?.repositoryId,
                loadedRepositoryId: displayedRepositoryStatus?.repository.repositoryId
            ),
            worktreeId: showsHistoricalThread && historicalWorkspacePath?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
                ? nil : (session?.external?.workspace?.id ?? selectedSessionWorktree?.worktreeId),
            worktreePath: workspacePath
        )
    }

    private func repositoryServiceStatusHelp(_ status: RepositoryWorktreeStatusResponse) -> String {
        let service: String
        switch status.service.freshness {
        case "current": service = L10n("Service is running the latest code")
        case "stale": service = L10n("Service is running older or modified code")
        case "configurationMismatch": service = L10n("Service profile does not match the selected profile")
        case "unverifiedBuild": service = L10n("Running build cannot be verified")
        case "toolsetUpdateRequired": service = L10n("Update the repository toolset to verify this service")
        case "unhealthy": service = L10n("Service is running but unhealthy")
        case "stopped": service = L10n("Service is stopped")
        default: service = L10n("Service version is unknown")
        }
        return service
    }

    private var workspacePath: String? {
        if showsHistoricalThread {
            let historicalPath = historicalWorkspacePath?
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if let historicalPath, !historicalPath.isEmpty {
                return historicalPath
            }
        }
        let routedPath = session?.external?.workspace?.path?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if let routedPath, !routedPath.isEmpty {
            return routedPath
        }
        let sessionPath = session?.external?.cwd?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return sessionPath?.isEmpty == false ? sessionPath : nil
    }

    private var repositoryName: String? {
        let repositoryPath = session?.external?.workspace?.repositoryPath?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let path = repositoryPath?.isEmpty == false ? repositoryPath : workspacePath
        guard let path, !path.isEmpty else { return nil }
        return URL(fileURLWithPath: path).standardizedFileURL.lastPathComponent
    }

    private var canInterruptCurrentRun: Bool {
        session?.canInterruptNow == true
    }

    private func copyConfirmation(visible: Bool) -> some View {
        Image(systemName: "checkmark")
            .font(.system(size: 9, weight: .semibold))
            .foregroundStyle(CorptiePalette.connected)
            .frame(width: 12, height: 12)
            .opacity(visible ? 1 : 0)
            .animation(reduceMotion ? nil : .easeOut(duration: 0.12), value: visible)
            .accessibilityHidden(true)
            .allowsHitTesting(false)
    }

    private func copyWorkspacePath() {
        guard copySessionNameToPasteboard(workspacePath) else { return }
        workspacePathCopyFeedbackTask?.cancel()
        didCopyWorkspacePath = true
        workspacePathCopyFeedbackTask = Task { @MainActor in
            do { try await Task.sleep(for: .milliseconds(900)) }
            catch { return }
            didCopyWorkspacePath = false
            workspacePathCopyFeedbackTask = nil
        }
    }

    private func copySessionTitle(_ title: String) {
        guard copySessionNameToPasteboard(title) else { return }
        sessionTitleCopyFeedbackTask?.cancel()
        didCopySessionTitle = true
        sessionTitleCopyFeedbackTask = Task { @MainActor in
            do { try await Task.sleep(for: .milliseconds(900)) }
            catch { return }
            didCopySessionTitle = false
            sessionTitleCopyFeedbackTask = nil
        }
    }

    private func openWorkspaceInTerminal() {
        guard let workspacePath else { return }
        let directory = URL(fileURLWithPath: workspacePath, isDirectory: true)
        Task { @MainActor in
            do {
                let values = try directory.resourceValues(forKeys: [.isDirectoryKey])
                guard values.isDirectory == true else { throw CocoaError(.fileReadNoSuchFile) }
                guard let application = NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.apple.Terminal")
                else { throw CocoaError(.fileNoSuchFile) }
                _ = try await NSWorkspace.shared.open([directory], withApplicationAt: application,
                    configuration: NSWorkspace.OpenConfiguration())
            } catch {
                NSAlert(error: error).runModal()
            }
        }
    }

    private func openWorkspaceInFinder() {
        guard let workspacePath else { return }
        NSWorkspace.shared.open(URL(fileURLWithPath: workspacePath, isDirectory: true))
    }

    private func openWorkspaceInVSCode() {
        guard let workspacePath else { return }
        let workspaceURL = URL(fileURLWithPath: workspacePath, isDirectory: true)
        if let applicationURL = NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.microsoft.VSCode") {
            NSWorkspace.shared.open(
                [workspaceURL],
                withApplicationAt: applicationURL,
                configuration: NSWorkspace.OpenConfiguration()
            )
            return
        }
        var components = URLComponents()
        components.scheme = "vscode"
        components.host = "file"
        components.path = workspaceURL.path
        if let url = components.url {
            NSWorkspace.shared.open(url)
        }
    }
}
