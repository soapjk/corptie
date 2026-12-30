import AppKit
import Combine
import SwiftUI
import CorptieClientCore
import CorptieConversation

private struct WorktreeLocalStateTarget: Identifiable {
    let repositoryID: String
    let worktree: ManagedWorktree
    var id: String { "\(repositoryID):\(worktree.worktreeId)" }
}

private struct WorktreeLocalStateSheet: View {
    let repositoryID: String
    let worktree: ManagedWorktree
    @ObservedObject var client: WorktreeManagementClient
    @Environment(\.dismiss) private var dismiss
    @State private var state: ClientProjectLocalState?
    @State private var error: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text(L10n("检查本地目录")).font(.headline)
            Text(worktree.path).font(.caption).textSelection(.enabled)
            Text(L10n(state?.titleKey ?? (error == nil ? "正在检查本地目录…" : "本地目录需要检查")))
            if let error { Text(error).font(.caption).foregroundStyle(.secondary) }
            HStack {
                Button(L10n("关闭")) { dismiss() }.buttonStyle(.corptieInline)
                Spacer()
                Button(L10n("修复本地目录")) {
                    let name = L10n("修复本地目录")
                    if BackgroundTaskCenter.shared.start(id: "worktree-local-state:\(repositoryID):\(worktree.worktreeId)", title: name, operation: {
                        do {
                            _ = try await client.localState(repositoryId: repositoryID, worktreeId: worktree.worktreeId, repair: true)
                            client.complete(.init(category: .environment, outcome: .succeeded, name: name,
                                repositoryID: repositoryID, worktreeID: worktree.worktreeId))
                            return .success(L10n("本地目录已就绪"))
                        } catch {
                            client.complete(.init(category: .environment, outcome: .errorOutcome(error), name: name,
                                repositoryID: repositoryID, worktreeID: worktree.worktreeId))
                            return .failure(error.localizedDescription)
                        }
                    }) { dismiss() }
                }
                .buttonStyle(.corptieAction)
                .disabled(state?.isReady == true || (state == nil && error == nil))
                .accessibilityIdentifier("worktree.local-state.repair")
            }
        }
        .padding(20).frame(width: 420)
        .task {
            do { state = try await client.localState(repositoryId: repositoryID, worktreeId: worktree.worktreeId) }
            catch is CancellationError { }
            catch { self.error = error.localizedDescription }
        }
    }
}

enum WorktreeAutomaticLoadPolicy {
    static func shouldLoad(
        isBackendOnline: Bool,
        isTabSelected: Bool,
        hasPendingNavigation: Bool = false
    ) -> Bool {
        isBackendOnline && isTabSelected && !hasPendingNavigation
    }

    static func shouldLoad(isBackendOnline: Bool, selectedTab: AppTab) -> Bool {
        shouldLoad(isBackendOnline: isBackendOnline, isTabSelected: selectedTab == .worktrees)
    }
}

private struct WorktreeCommitPolicyFileList: View {
    let files: [WorktreeCommitPolicyFile]
    @Binding var decisions: [String: WorktreeCommitPolicyAction]
    let isMutating: Bool

    var body: some View {
        List(files) { file in
            HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 4) {
                    Text(file.path).font(.body.monospaced()).textSelection(.enabled).lineLimit(2).help(file.path)
                    if let action = file.appliedAction.flatMap(WorktreeCommitPolicyAction.init(rawValue:)) {
                        Label(L10nFormat("Applied: %@", action.title), systemImage: "checkmark.circle.fill")
                            .font(.caption).foregroundStyle(.green)
                    }
                }
                Spacer(minLength: 8)
                CorptiePicker(L10n("Action"), selection: Binding(
                    get: { file.appliedAction.flatMap(WorktreeCommitPolicyAction.init(rawValue:)) ?? decisions[file.path] },
                    set: { decisions[file.path] = $0 }
                )) {
                    Text(L10n("Choose Action")).tag(Optional<WorktreeCommitPolicyAction>.none)
                    ForEach(WorktreeCommitPolicyAction.allCases) { action in
                        Text(action.title).tag(Optional(action))
                            .disabled(!file.supportedActions.contains(action.rawValue))
                    }
                }.labelsHidden().frame(width: 160, alignment: .trailing)
                .disabled(file.appliedAction != nil || isMutating)
                .accessibilityLabel(L10nFormat("Action for %@", file.path))
            }
            .padding(.vertical, 3)
        }
        .frame(minHeight: 120, maxHeight: 250)
    }
}

private struct WorktreeCommitPolicyResolutionSheet: View {
    @ObservedObject var client: WorktreeManagementClient
    @Binding var isPresented: Bool
    @State private var decisions: [String: WorktreeCommitPolicyAction] = [:]

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack(alignment: .top, spacing: 12) {
                Image(systemName: "doc.badge.exclamationmark")
                    .font(.title2)
                    .foregroundStyle(.orange)
                VStack(alignment: .leading, spacing: 4) {
                    Text(L10n("Document commit needs confirmation"))
                        .font(.headline)
                    Text(L10n("These new Markdown files are not authorized for Git history yet."))
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }
            }

            if let blocker = client.visibleJob?.commitPolicyBlocker {
                WorktreeCommitPolicyFileList(files: blocker.files, decisions: $decisions, isMutating: client.isMutating)
            }

            Text(L10n("Choose one action for each file. Converting creates an Artifact and removes the Worktree file; allowing Git tracking records exact-version approval. No action pushes to a remote."))
                .font(.caption)
                .foregroundStyle(.secondary)

            if let error = client.errorMessage, !error.isEmpty {
                Text(error)
                    .font(.caption)
                    .foregroundStyle(.red)
                    .textSelection(.enabled)
            }

            HStack {
                Spacer()
                if client.isMutating { ProgressView().controlSize(.small) }
                Button(L10n("Confirm and Continue")) {
                    Task {
                        guard let files = client.visibleJob?.commitPolicyBlocker?.files else { return }
                        let selected = Dictionary(uniqueKeysWithValues: files.compactMap { file in
                            selectedAction(for: file).map { (file.path, $0) }
                        })
                        if await client.resolveBlockedMarkdownAndContinue(decisions: selected) {
                            isPresented = false
                        }
                    }
                }
                .buttonStyle(.corptiePrimary)
                .disabled(client.isMutating || !hasCompleteDecisionSet)
                .accessibilityIdentifier("worktree.commit-policy.confirm-and-continue")
            }
        }
        .padding(20)
        .frame(width: 680)
        .onChange(of: client.visibleJob?.commitPolicyBlocker?.id, initial: true) { _, _ in
            decisions.removeAll(keepingCapacity: true)
        }
    }

    private var hasCompleteDecisionSet: Bool {
        guard let files = client.visibleJob?.commitPolicyBlocker?.files, !files.isEmpty else { return false }
        return files.allSatisfy { selectedAction(for: $0) != nil }
    }

    private func selectedAction(for file: WorktreeCommitPolicyFile) -> WorktreeCommitPolicyAction? {
        if let applied = file.appliedAction.flatMap(WorktreeCommitPolicyAction.init(rawValue:)) {
            return applied
        }
        return decisions[file.path]
    }
}

private struct WorktreeCommitPolicyResidueResolutionSheet: View {
    @ObservedObject var client: WorktreeManagementClient
    @Binding var isPresented: Bool
    @State private var decisions: [String: WorktreeCommitPolicyResidueAction] = [:]

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Label(L10n("Finish Markdown Recovery"), systemImage: "arrow.triangle.2.circlepath.doc.on.clipboard")
                .font(.headline)
                .foregroundStyle(.orange)
            Text(L10n("A previous integration applied Ignore choices but stopped before committing them. Choose an explicit recovery action for every affected file."))
                .font(.subheadline)
                .foregroundStyle(.secondary)

            if let residue = client.visibleJob?.commitPolicyResidue {
                List(residue.paths, id: \.self) { path in
                    HStack(spacing: 12) {
                        Text(path)
                            .font(.body.monospaced())
                            .textSelection(.enabled)
                            .lineLimit(2)
                        Spacer(minLength: 8)
                        CorptiePicker(
                            L10n("Action"),
                            selection: Binding(
                                get: { decisions[path] },
                                set: { decisions[path] = $0 }
                            )
                        ) {
                            Text(L10n("Choose Action"))
                                .tag(Optional<WorktreeCommitPolicyResidueAction>.none)
                            ForEach(WorktreeCommitPolicyResidueAction.allCases) { action in
                                Text(action.title).tag(Optional(action))
                            }
                        }
                        .labelsHidden()
                        .frame(width: 220, alignment: .trailing)
                        .disabled(client.isMutating)
                        .accessibilityLabel(String(format: L10n("Recovery action for %@"), path))
                    }
                    .padding(.vertical, 3)
                }
                .frame(minHeight: 130, maxHeight: 300)
            }

            Text(L10n("Keep Ignored commits the exact Ignore rule. Allow Git Tracking removes that rule and commits the current file version after authorization. No action pushes to a remote."))
                .font(.caption)
                .foregroundStyle(.secondary)

            if let error = client.errorMessage, !error.isEmpty {
                Text(error)
                    .font(.caption)
                    .foregroundStyle(.red)
                    .textSelection(.enabled)
            }

            HStack {
                Spacer()
                if client.isMutating { ProgressView().controlSize(.small) }
                Button(L10n("Confirm and Continue")) {
                    Task {
                        if await client.resolveCommitPolicyResidue(decisions: decisions) {
                            isPresented = false
                        }
                    }
                }
                .buttonStyle(.corptiePrimary)
                .disabled(client.isMutating || !hasCompleteDecisionSet)
                .accessibilityIdentifier("worktree.commit-policy-residue.confirm-and-continue")
            }
        }
        .padding(20)
        .frame(width: 680)
        .onChange(of: client.visibleJob?.commitPolicyResidue?.id, initial: true) { _, _ in
            decisions.removeAll(keepingCapacity: true)
        }
    }

    private var hasCompleteDecisionSet: Bool {
        guard let paths = client.visibleJob?.commitPolicyResidue?.paths, !paths.isEmpty else { return false }
        return paths.allSatisfy { decisions[$0] != nil }
    }
}

struct WorktreeNavigationTaskTrigger: Equatable {
    let requestId: UUID?
    let isBackendOnline: Bool
    let isTabSelected: Bool

    var canNavigate: Bool {
        requestId != nil && isBackendOnline && isTabSelected
    }
}

private struct PendingGitOperationAction: Identifiable {
    let worktree: ManagedWorktree
    let action: String

    var id: String { "\(worktree.worktreeId):\(action)" }
}

private struct RepositoryDevice: Identifiable {
    let source: DesktopManagementSource
    let client: WorktreeManagementClient?
    var id: String { source.key }
}

private struct DeviceRepositoryRows: View {
    let source: DesktopManagementSource
    @ObservedObject var client: WorktreeManagementClient
    let query: String
    let icons: WorktreeProjectIcons
    let current: Bool
    let choose: (String) -> Void

    var body: some View {
        let rows = client.repositories.filter {
            WorktreePresentationPolicy.matches(query, values: [$0.name, $0.mainPath ?? $0.path, source.name])
        }
        Group {
            if client.isLoading && rows.isEmpty { ProgressView().controlSize(.small) }
            if let error = client.errorMessage, rows.isEmpty {
                Text("\(source.name) · \(error)").font(.caption).foregroundStyle(.secondary)
            } else if !client.isLoading && rows.isEmpty {
                Text(source.name + " · " + L10n(query.isEmpty ? "No Repository Workspaces" : "No Matching Repositories"))
                    .font(.caption).foregroundStyle(.secondary)
            }
            ForEach(rows) { row in
                let selected = current && client.selection.repositoryId == row.id
                Button { choose(row.id) } label: {
                    HStack(spacing: 4) {
                        if let device = source.badge { ProjectTitleDeviceBadge(device) }
                        WorktreeRepositoryRow(repository: row, selected: selected,
                                               icon: icons.source(for: row, local: source.route.local))
                    }
                    .background(selected ? Color.primary.opacity(0.08) : Color.clear, in: RoundedRectangle(cornerRadius: 7))
                    .contentShape(Rectangle())
                }
                .buttonStyle(.corptieContainer)
                .accessibilityAddTraits(selected ? .isSelected : [])
                .accessibilityIdentifier("worktree.repository.\(source.key).\(row.id)")
            }
        }
        .listRowSeparator(.hidden)
        .listRowInsets(EdgeInsets(top: 2, leading: 0, bottom: 2, trailing: 0))
    }
}

struct WorktreeManagementView: View {
    @ObservedObject private var router: AppTabRouter
    @EnvironmentObject private var sidebarState: TabSidebarState
    private let directory: DesktopProjectDirectory
    private let localClient: WorktreeManagementClient
    private let sidebar: MainSidebar
    private let backendClient: BackendClient
    private let localHierarchy: @MainActor () async throws -> ClientWorkerSessionHierarchyAPI
    @State private var devices: [RepositoryDevice] = []
    @State private var icons = WorktreeProjectIcons()

    private var iconUpdates: AnyPublisher<WorktreeProjectIcons, Never> {
        let store = backendClient.appState
        return store.$commitToken.removeDuplicates {
            $0.projects == $1.projects && $0.repositories == $1.repositories
        }
        .combineLatest(EntityAPIClient.shared.$workspaces.removeDuplicates())
        .map { _, workspaces in
            WorktreeProjectIcons(projects: store.projects, repositories: store.repositories, workspaces: workspaces)
        }
        .removeDuplicates()
        .eraseToAnyPublisher()
    }
    @State private var chosen: String?
    @State private var query = ""
    @State private var showingRepositoryPicker = false

    init(router: AppTabRouter = .shared,
         directory: DesktopProjectDirectory = AppStateStore.shared.deviceProjects,
         client: WorktreeManagementClient = .shared, sidebar: MainSidebar = .shared,
         backendClient: BackendClient = .shared,
         hierarchyAPI: @escaping @MainActor () async throws -> ClientWorkerSessionHierarchyAPI = {
             ClientWorkerSessionHierarchyAPI(transport: try BackendTransport(endpoint: BackendEndpoint(CorptieAppEnvironment.backendBaseURL)), surface: .local)
         }) {
        self.router = router
        self.directory = directory
        self.localClient = client
        self.sidebar = sidebar
        self.backendClient = backendClient
        self.localHierarchy = hierarchyAPI
    }

    static func mergeButton(_ title: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Label {
                Text(title)
            } icon: {
                Image(systemName: "arrow.triangle.merge").foregroundStyle(CorptiePalette.primaryText)
            }
            .frame(maxWidth: .infinity, minHeight: 32)
        }
        .buttonStyle(.corptieAction)
    }

    private var selected: RepositoryDevice? {
        if router.pendingWorktreeNavigation != nil {
            let target = router.worktreeScope?.key ?? "local"
            return devices.first { $0.id == target }
        }
        if let chosen { return devices.first { $0.id == chosen } }
        return devices.count == 1 ? devices.first : nil
    }

    var body: some View {
        let current = selected
        Group {
            if let client = current?.client {
                WorktreeDeviceDetail(client: client, router: router, directory: directory,
                                     sidebar: sidebar, backendClient: backendClient,
                                     icons: icons, showingPicker: $showingRepositoryPicker) {
                    if let transport = client.remote {
                        return ClientWorkerSessionHierarchyAPI(transport: transport, surface: .pairedDevice)
                    }
                    return try await localHierarchy()
                }
                .environment(\.worktreeDeviceScope, client.remote?.workspaceScope)
                .id(ObjectIdentifier(client))
            } else {
                ContentUnavailableView {
                    Label(L10n(current == nil && !devices.isEmpty ? "请选择仓库" : "设备暂不可用"), systemImage: "folder")
                } description: {
                    if let issue = current?.source.issue { Text(issue) }
                } actions: {
                    if router.pendingWorktreeNavigation != nil, let id = directory.registration(for: router.worktreeScope),
                       !directory.selection.includes(id) {
                        Button(L10n("显示该设备")) { directory.include(router.worktreeScope) }.buttonStyle(.corptieAction)
                    }
                    Button(L10n("Repositories")) {
                        if sidebar.requestedCollapse { showingRepositoryPicker = true }
                        else { sidebar.controller?.setProjectColumnCollapsed(false) }
                    }
                        .buttonStyle(.corptieAction)
                }
            }
        }
        .mainSidebar(.worktrees, configuration: MainSidebarConfiguration(
            placeholder: L10n("Search repositories"), identifier: "worktree.repository.search",
            text: $query, primary: AnyView(refreshButton), loadsDeviceProjects: true
        )) { repositoryColumn }
        .sheet(isPresented: $showingRepositoryPicker) {
            VStack(spacing: 0) {
                HStack {
                    Text(L10n("Repository Workspaces")).font(.headline)
                    refreshButton
                    Spacer()
                    Button(L10n("Done")) { showingRepositoryPicker = false }.buttonStyle(.corptieAction)
                        .keyboardShortcut(.cancelAction)
                }.padding(12)
                TextField(L10n("Search repositories"), text: $query)
                    .corptieTextField().padding(.horizontal, 12).frame(height: 44)
                    .accessibilityIdentifier("worktree.repository.search")
                repositoryColumn
                if !query.isEmpty {
                    Button(L10n("Clear Search")) { query = "" }.buttonStyle(.corptieAction).padding(6)
                }
            }.frame(width: 360, height: 500).background(WorkbenchStyle.sidebarColor)
        }
        .onReceive(iconUpdates) { if icons != $0 { icons = $0 } }
        .onReceive(directory.managementSourceUpdates) { sources in
            guard devices.map(\.source) != sources else { return }
            devices = sources.map { source in
                if let previous = devices.first(where: { $0.source == source }) { return previous }
                guard source.route.ready else { return RepositoryDevice(source: source, client: nil) }
                if source.route.local { return RepositoryDevice(source: source, client: localClient) }
                let client = WorktreeManagementClient(remote: source.route.transport)
                client.accessIsCurrent = { [directory] in directory.canUse(source) }
                return RepositoryDevice(source: source, client: client)
            }
            if let chosen, !devices.contains(where: { $0.id == chosen }) { self.chosen = nil }
        }
        .onChange(of: router.pendingWorktreeNavigation?.id, initial: true) { _, id in
            if id != nil { chosen = router.worktreeScope?.key ?? "local" }
        }
        .task(id: sidebarState.isSelected ? devices.compactMap { $0.client.map(ObjectIdentifier.init) } : []) {
            if sidebarState.isSelected { await refresh(backgroundOnly: true) }
        }
        .onReceive(directory.worktreeUpdates) { event in
            guard sidebarState.isSelected, event.repository == nil,
                  let entry = devices.first(where: { $0.source.route.scope == event.scope }),
                  entry.id != selected?.id, let client = entry.client, !client.isLoading else { return }
            Task { await client.loadRepositories(presentsLoadingState: false, listOnly: true) }
        }
    }

    private var refreshButton: some View {
        Button { Task { await refresh(backgroundOnly: false) } } label: {
            Image(systemName: "arrow.clockwise").frame(width: 28, height: 28)
        }.buttonStyle(.corptieInline).help(L10n("Refresh")).accessibilityLabel(L10n("Refresh"))
    }

    private func refresh(backgroundOnly: Bool) async {
        let current = selected?.id
        await withTaskGroup(of: Void.self) { group in
            for entry in devices {
                let listOnly = entry.id != current
                guard let client = entry.client, !client.isLoading, !backgroundOnly || listOnly else { continue }
                group.addTask { await client.loadRepositories(forceSelectedReload: !listOnly, listOnly: listOnly) }
            }
        }
    }

    private var repositoryColumn: some View {
        VStack(spacing: 0) {
            HStack(spacing: 6) {
                Text(L10n("Projects"))
                Spacer()
                Text(L10n("Worktree count"))
            }
            .font(WorkbenchTypography.font(for: .conversationMetadata)).foregroundStyle(.secondary)
            .padding(.horizontal, 22).frame(height: 36)
            repositoryList
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("worktree.repository.column")
    }

    private var repositoryList: some View {
        List {
            ForEach(devices) { entry in
                if let client = entry.client {
                    DeviceRepositoryRows(source: entry.source, client: client, query: query, icons: icons, current: selected?.id == entry.id) { id in
                        guard directory.canUse(entry.source), !client.isMutating else { return }
                        if let pending = router.pendingWorktreeNavigation { router.consumeWorktreeNavigation(pending.id) }
                        chosen = entry.id
                        showingRepositoryPicker = false
                        Task { await client.selectRepository(id) }
                    }
                } else {
                    Text(entry.source.name + " · " + (entry.source.issue ?? L10n("设备暂不可用")))
                        .font(.caption).foregroundStyle(.secondary)
                }
            }
        }
        .listStyle(.inset).scrollContentBackground(.hidden)
    }
}

extension EnvironmentValues {
    @Entry var worktreeDeviceScope: ClientWorkspaceScope? = nil
}

extension AppTabRouter {
    func openWorktreeSession(_ id: String, worker: String? = nil, scope: ClientWorkspaceScope?) {
        if let scope {
            guard let target = AppStateStore.shared.deviceProjects.presentationID(id, in: scope) else { return }
            openSession(target, source: .userSelection)
        } else if let worker, !worker.isEmpty {
            openTaskSession(workerSessionId: worker, sessionId: id, source: .userSelection)
        } else {
            openSession(id, source: .userSelection)
        }
    }
}

private struct WorktreeJobContent<Content: View>: View {
    let client: WorktreeManagementClient
    @ViewBuilder let content: (WorktreeIntegrationJob?) -> Content

    var body: some View { content(client.job) }
}

// Geometry and divider drag updates must not repeatedly rebuild the inventory
// or replace either pane's scroll view when the window changes shape.
private struct WorktreePanes<ListContent: View, Detail: View>: View {
    @Binding var layoutMode: WorktreeLayoutMode
    @Binding var shortList: Bool
    let detailCollapsed: Bool
    let list: ListContent
    let detail: Detail
    @State private var listWidth: CGFloat = 390
    @GestureState private var dividerOffset: CGFloat = 0

    var body: some View {
        GeometryReader { geometry in
            pageColumns(size: geometry.size)
                .onChange(of: geometry.size.width, initial: true) { _, width in
                    let next = layoutMode.resized(to: width)
                    if next != layoutMode { layoutMode = next }
                }
                .onChange(of: geometry.size.height < 640, initial: true) { _, short in shortList = short }
        }
    }

    private func pageColumns(size: CGSize) -> some View {
        let stacked = layoutMode == .compact
        let layout = stacked ? AnyLayout(VStackLayout(spacing: 0)) : AnyLayout(HStackLayout(spacing: 0))
        let width = WorktreeLayoutMode.listWidth(preferred: listWidth, available: size.width)
        let adjusted = WorktreeLayoutMode.listWidth(preferred: width + dividerOffset, available: size.width)
        return layout {
            list
                .modifier(WorktreePanel(sidebar: true))
                .frame(width: stacked ? nil : adjusted,
                       height: stacked ? WorktreeLayoutMode.listHeight(available: size.height, collapsed: detailCollapsed) : nil)
                .clipped()
            Rectangle()
                .fill(Color(nsColor: .separatorColor))
                .frame(width: stacked ? nil : 1, height: stacked ? 1 : nil)
                .overlay {
                    if !stacked {
                        Color.clear.frame(width: 9)
                            .contentShape(Rectangle())
                            .gesture(DragGesture(minimumDistance: 1, coordinateSpace: .global)
                                .updating($dividerOffset) { value, offset, _ in offset = value.translation.width }
                                .onEnded { value in
                                    listWidth = WorktreeLayoutMode.listWidth(preferred: width + value.translation.width,
                                                                            available: size.width)
                                })
                            .onHover { inside in
                                (inside ? NSCursor.resizeLeftRight : NSCursor.arrow).set()
                            }
                            .accessibilityElement()
                            .accessibilityLabel(L10n("Branch list width"))
                            .accessibilityValue("\(Int(adjusted))")
                            .accessibilityAdjustableAction { direction in
                                let step: CGFloat = direction == .increment ? 20 : -20
                                listWidth = WorktreeLayoutMode.listWidth(preferred: width + step, available: size.width)
                            }
                    }
                }
                .zIndex(1)
            detail
                .modifier(WorktreePanel())
                .clipped()
        }
    }
}

private struct WorktreeDeviceDetail: View {
    private let router: AppTabRouter
    private let directory: DesktopProjectDirectory
    private let sidebar: MainSidebar
    private let hierarchyAPI: @MainActor () async throws -> ClientWorkerSessionHierarchyAPI
    @Environment(\.colorScheme) private var colorScheme
    @ObservedObject private var language = AppLanguageController.shared
    @EnvironmentObject private var sidebarState: TabSidebarState
    private let backendClient: BackendClient
    @State private var isBackendOnline: Bool
    @State private var pendingNavigationID: UUID?
    @ObservedObject private var client: WorktreeManagementClient
    @State private var showingPlan = false
    @State private var operationChoice: IndividualWorktreeAction?
    @State private var pendingHierarchySync: ManagedWorktree?
    @State private var pendingOperation: ManagedWorktree?
    @State private var localStateWorktree: WorktreeLocalStateTarget?
    @State private var pendingDeletion: WorktreeDeletionReview?
    @State private var deletionBlocker: WorktreeDeletionBlockerPresentation?
    @State private var pendingCleanup: WorktreeCleanupRequest?
    @State private var pendingBranchReview: WorktreeBranchReview?
    @State private var worktreeScrollRequest: WorktreeListScrollRequest?
    @State private var isBatchSelecting = false
    @State private var selectedWorktreeIds: [String] = []
    @State private var batchOperationDraft: WorktreeBatchOperationDraft?
    @State private var showingCommitPolicyResolution = false
    @State private var showingCommitPolicyResidueResolution = false
    @State private var pendingGitOperationAction: PendingGitOperationAction?
    @State private var pendingIntegrationCancellationJobID: String?
    @State private var pendingRollbackJob: WorktreeIntegrationJob?
    @State private var stopAfterRollbackDismissal: String?
    @State private var showingIntegrationSelection = false
    @State private var scannedIntegrationRepository: ManagedGitRepository?
    @State private var scanningIntegrationSources = false
    @State private var integrationSources: (target: String, sources: [String])?

    @State private var layoutMode: WorktreeLayoutMode = .threeColumns
    private let icons: WorktreeProjectIcons
    @State private var detailCollapsed = false
    @State private var shortList = false
    @Binding private var showingRepositoryPicker: Bool
    @State private var detailTab: WorktreeDetailTab = .overview
    @State private var worktreeQuery = ""
    @State private var statusFilter: WorktreeStatusFilter = .all
    @State private var projection = WorktreeListProjection()
    @State private var visibleTrees: [ManagedWorktree] = []
    @State private var mergedStart = 0
    @State private var branchesByName: [String: ManagedLocalBranch] = [:]
    @State private var unattachedBranches: [ManagedLocalBranch] = []
    @State private var selectedBranchName: String?
    @State private var selectionNotice: String?

    init(client: WorktreeManagementClient, router: AppTabRouter, directory: DesktopProjectDirectory,
         sidebar: MainSidebar, backendClient: BackendClient, icons: WorktreeProjectIcons, showingPicker: Binding<Bool>,
         hierarchyAPI: @escaping @MainActor () async throws -> ClientWorkerSessionHierarchyAPI) {
        self.client = client
        self.router = router
        self.directory = directory
        self.sidebar = sidebar
        self.backendClient = backendClient
        self.icons = icons
        _showingRepositoryPicker = showingPicker
        _pendingNavigationID = State(initialValue: router.pendingWorktreeNavigation?.id)
        _isBackendOnline = State(initialValue: client.remote != nil || backendClient.isOnline)
        self.hierarchyAPI = hierarchyAPI
    }

    var body: some View {
        WorktreePanes(layoutMode: $layoutMode, shortList: $shortList, detailCollapsed: detailCollapsed,
                      list: worktreeColumn, detail: detailColumn)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(WorkbenchStyle.canvas.ignoresSafeArea(.container, edges: .vertical))
        .ignoresSafeArea(.container, edges: .top)
        .onReceive(directory.worktreeUpdates
            .filter { $0.scope == client.remote?.workspaceScope && sidebarState.isSelected &&
                ($0.repository == nil || $0.repository == client.selection.repositoryId) }
            .debounce(for: .milliseconds(300), scheduler: RunLoop.main)) { event in
                guard sidebarState.isSelected else { return }
                Task { await client.receiveRemoteUpdate(scope: event.scope, repositoryID: event.repository) }
            }
        .onReceive(backendClient.$isOnline.removeDuplicates()) { isBackendOnline = client.remote != nil || $0 }
        .onReceive(router.$pendingWorktreeNavigation.map { $0?.id }.removeDuplicates()) { pendingNavigationID = $0 }
        .toolbar(removing: .sidebarToggle)
        .onChange(of: client.detail?.inventory.worktrees, initial: true) { _, trees in
            rebuildProjection(trees: trees ?? [])
            let previous = selectedWorktreeIds.count
            selectedWorktreeIds = WorktreeBatchSelectionPolicy.reconcile(selectedWorktreeIds, trees: trees ?? [])
            if previous > selectedWorktreeIds.count {
                selectionNotice = L10nFormat("%d unavailable selections were removed. Review the selection before continuing.", previous - selectedWorktreeIds.count)
            }
        }
        .onChange(of: client.detail?.inventory.branches, initial: true) { _, branches in
            let inventory = branches ?? []
            branchesByName = Dictionary(uniqueKeysWithValues: inventory.map { ($0.name, $0) })
            updateUnattachedBranches()
            if let name = selectedBranchName {
                if let id = branchesByName[name]?.worktreeId {
                    selectedBranchName = nil
                    client.selectWorktree(id)
                } else if branchesByName[name] == nil {
                    selectedBranchName = nil
                }
            }
        }
        .task(id: "\(worktreeQuery):\(statusFilter.rawValue)") {
            do { try await Task.sleep(for: .milliseconds(150)) } catch { return }
            rebuildProjection(trees: client.detail?.inventory.worktrees ?? [])
            updateUnattachedBranches()
        }
        .onChange(of: expandedHierarchyWorktrees) { _, _ in updateVisibleTrees() }
        .onChange(of: client.selection.worktreeId) { _, id in
            if id != nil { detailCollapsed = false }
        }
        .onChange(of: pendingNavigationID) { _, id in
            if id != nil { selectedBranchName = nil; detailCollapsed = false }
        }
        .onChange(of: client.selection.repositoryId, initial: true) { _, id in
            detailCollapsed = false
            selectedBranchName = nil
            pendingBranchReview = nil
            endBatchSelection()
            batchOperationDraft = nil
            selectionNotice = nil
            worktreeQuery = ""
            statusFilter = .all
            showingRepositoryPicker = false
            if client.remote == nil { OperationNotificationManager.shared.visibleRepositoryID = id }
        }
        .onChange(of: client.visibleJobID, initial: true) { _, id in
            if client.remote == nil { OperationNotificationManager.shared.visibleJobID = id }
        }
        .task(id: worktreeReloadTrigger) {
            guard isBackendOnline else {
                client.dismissError()
                return
            }
            guard WorktreeAutomaticLoadPolicy.shouldLoad(
                isBackendOnline: isBackendOnline,
                isTabSelected: sidebarState.isSelected,
                hasPendingNavigation: router.pendingWorktreeNavigation != nil
            ) else { return }
            await client.activate()
        }
        .task(id: worktreeNavigationTrigger) {
            guard worktreeNavigationTrigger.canNavigate,
                  let request = router.pendingWorktreeNavigation,
                  request.target.sourceSessionID.flatMap({ ClientWorkspaceScope.parse($0)?.scope }) == client.remote?.workspaceScope
            else { return }
            if await client.navigate(to: request.target) {
                guard router.pendingWorktreeNavigation?.id == request.id else { return }
                if client.errorMessage == nil, let worktreeId = client.selection.worktreeId {
                    let trees = client.detail?.inventory.worktrees ?? []
                    var next = trees.first { $0.worktreeId == worktreeId }?.hierarchy?.parentWorktreeId
                    var parents = Set<String>()
                    while let parent = next, parents.insert(parent).inserted {
                        next = trees.first { $0.worktreeId == parent }?.hierarchy?.parentWorktreeId
                    }
                    expandedHierarchyWorktrees.formUnion(parents)
                    worktreeQuery = ""
                    statusFilter = .all
                    rebuildProjection(trees: trees)
                    worktreeScrollRequest = WorktreeListScrollRequest(worktreeId: worktreeId)
                }
                router.consumeWorktreeNavigation(request.id)
            }
        }
        .sheet(isPresented: $showingPlan, onDismiss: client.discardCandidateReview) {
            WorktreeIntegrationFlowSheet(client: client, isPresented: $showingPlan)
        }
        .sheet(isPresented: $showingIntegrationSelection, onDismiss: {
            let project = scannedIntegrationRepository
            let choice = integrationSources
            scannedIntegrationRepository = nil
            integrationSources = nil
            guard let project, let choice, client.selection.repositoryId == project.repositoryId else { return }
            showingPlan = true
            Task { await client.prepareBranchIntegration(project: project, sourceBranches: choice.sources, targetBranch: choice.target) }
        }) {
            if let project = scannedIntegrationRepository {
                WorktreeMainIntegrationSelection(project: project, compare: { target in
                    try await client.compareIntegrationBranches(repositoryID: project.repositoryId, target: target)
                }) { target, sources in
                    integrationSources = (target, sources)
                }
            }
        }
        .sheet(item: $batchOperationDraft) { draft in
            WorktreeBatchOperationFlowSheet(
                draft: draft,
                worktrees: client.detail?.inventory.worktrees ?? [],
                client: client,
                onClose: { batchOperationDraft = nil }
            )
        }
        .sheet(item: $localStateWorktree) { target in
            WorktreeLocalStateSheet(repositoryID: target.repositoryID, worktree: target.worktree, client: client)
        }
        .sheet(item: $pendingOperation, onDismiss: {
            guard let tree = pendingHierarchySync, let hierarchy = tree.hierarchy else { return }
            pendingHierarchySync = nil
            showingPlan = true
            Task { await client.prepareHierarchyOperation(tree, action: hierarchy.role == "child" ? "sync_children" : "sync_main") }
        }) { worktree in
            IndividualWorktreeOperationView(
                worktree: worktree,
                client: client,
                initialAction: operationChoice,
                reviewHierarchySync: { pendingHierarchySync = worktree },
                onClose: { pendingOperation = nil }
            )
        }
        .sheet(isPresented: $showingCommitPolicyResolution) {
            WorktreeCommitPolicyResolutionSheet(
                client: client,
                isPresented: $showingCommitPolicyResolution
            )
        }
        .sheet(isPresented: $showingCommitPolicyResidueResolution) {
            WorktreeCommitPolicyResidueResolutionSheet(
                client: client,
                isPresented: $showingCommitPolicyResidueResolution
            )
        }
        .confirmationDialog(
            L10n("Update this Git operation?"),
            isPresented: Binding(
                get: { pendingGitOperationAction != nil },
                set: { if !$0 { pendingGitOperationAction = nil } }
            ),
            titleVisibility: .visible,
            presenting: pendingGitOperationAction
        ) { request in
            Button(
                request.action == "continue" ? L10n("Continue Git Operation") : L10n("Abort Git Operation"),
                role: request.action == "abort" ? .destructive : nil
            ) {
                pendingGitOperationAction = nil
                Task { _ = await client.handleGitOperation(request.action, for: request.worktree) }
            }
            Button(L10n("Cancel"), role: .cancel) { pendingGitOperationAction = nil }
        } message: { request in
            Text(request.action == "continue"
                ? L10nFormat(
                    "Corptie will continue the %@ operation only if the displayed HEAD and operation still match. Unresolved conflicts must be staged first.",
                    localizedGitOperation(request.worktree.operationState ?? "")
                )
                : L10nFormat(
                    "Git will abort the %@ operation in %@. Changes created by that operation may be discarded; Corptie will refuse if the displayed repository state is stale.",
                    localizedGitOperation(request.worktree.operationState ?? ""),
                    request.worktree.branchName ?? request.worktree.path
                ))
        }
        .modifier(WorktreeIntegrationCancellationDialog(jobID: $pendingIntegrationCancellationJobID) { jobID in
            Task { await client.cancelIntegration(expectedJobID: jobID) }
        })
        .sheet(item: $pendingRollbackJob, onDismiss: {
            if let jobID = stopAfterRollbackDismissal {
                stopAfterRollbackDismissal = nil
                pendingIntegrationCancellationJobID = jobID
            }
        }) { selected in
            WorktreeRollbackReviewView(phase: client.job?.id == selected.id ? client.job?.phase : nil, prepare: {
                try await client.prepareRollbackReview(expectedJobID: selected.id)
            }, confirm: { reviewID, discardChanges, includeAdditional in
                try await client.confirmRollback(expectedJobID: selected.id, reviewID: reviewID,
                    discardChanges: discardChanges, includeAdditionalCommits: includeAdditional)
            }, resume: {
                try await client.resumeRollbackReview(expectedJobID: selected.id)
            }, requestStop: client.job?.id == selected.id && client.job?.canCancel == true && client.job?.status == "paused" ? {
                stopAfterRollbackDismissal = selected.id
            } : nil)
            .frame(minWidth: 640, minHeight: 420)
        }
        .sheet(item: $pendingDeletion) { review in
            WorktreeDeletionConfirmation(review: review) {
                Task { _ = await client.deleteWorktree(review.tree, expectedRepositoryID: review.repositoryID) }
            }
        }
        .sheet(item: $pendingCleanup) { request in
            WorktreeCleanupConfirmationView(
                worktrees: request.worktrees,
                onConfirm: {
                    pendingCleanup = nil
                    Task { await client.cleanupMergedWorktrees(request.worktrees, expectedRepositoryID: request.repositoryID) }
                },
                onCancel: { pendingCleanup = nil }
            )
        }
        .sheet(item: $pendingBranchReview) { review in
            WorktreeBranchReviewView(review: review, canDelete: isBackendOnline && !client.isMutating
                && client.visibleJobID == nil && client.selection.repositoryId == review.repositoryID) { request in
                Task { await client.deleteMergedBranches(request, repositoryID: review.repositoryID) }
            }
            .frame(width: 640, height: WorktreeCleanupConfirmationLayout.preferredHeight(for: review.branches.count))
        }
        .alert(item: $deletionBlocker) { presentation in
            Alert(
                title: Text(L10n("Worktree cannot be deleted")),
                message: Text("\(presentation.worktree.branchName ?? presentation.worktree.path): \(localizedDeletionBlocker(presentation.blocker))"),
                dismissButton: .cancel(Text(L10n("OK")))
            )
        }
        .environment(\.locale, language.locale)
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if let error = client.errorMessage {
                VStack(alignment: .leading, spacing: 8) {
                    HStack {
                        Label(L10n("Worktree operation failed"), systemImage: "exclamationmark.triangle.fill")
                            .foregroundStyle(.orange)
                        Spacer()
                        Button(L10n("刷新状态")) { Task { await client.refreshSelected() } }
                            .buttonStyle(.corptieAction)
                            .disabled(client.isLoading || client.isMutating)
                        Button(L10n("关闭")) { client.dismissError() }.buttonStyle(.corptieInline)
                    }
                    Text(L10n("读取或操作未完成。刷新只检查当前状态，不会重复执行合并、推送或删除。"))
                        .font(.callout).foregroundStyle(.secondary)
                    WorktreeErrorDetailsView(error, localize: L10n)
                }.padding(14).background(WorkbenchStyle.canvas)
            }
        }
    }

    private func openRepositories() {
        showingRepositoryPicker = true
    }

    private func rebuildProjection(trees: [ManagedWorktree]) {
        projection = WorktreeListProjection(trees: trees, query: worktreeQuery, filter: statusFilter)
        updateVisibleTrees()
    }

    private func updateUnattachedBranches() {
        unattachedBranches = (client.detail?.inventory.branches ?? []).filter { branch in
            statusFilter.includes(branch) && WorktreePresentationPolicy.matches(
                worktreeQuery, values: [branch.name, branch.upstream ?? "", branch.headOid])
        }
    }

    private func updateVisibleTrees() {
        let visible = projection.visible(expanded: expandedHierarchyWorktrees, repositoryID: client.selection.repositoryId ?? "")
        visibleTrees = visible
        mergedStart = projection.firstMergedID.flatMap { id in visible.firstIndex { $0.id == id } } ?? visible.count
    }

    @ViewBuilder private var offlineNotice: some View {
        if !isBackendOnline {
            Label(L10n("Backend offline. Previously loaded data may be out of date."), systemImage: "wifi.slash")
                .font(.callout).padding(8).frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private var repositoryPicker: some View {
        let repository = client.repositories.first { $0.id == client.selection.repositoryId }
        let name = repository?.name ?? L10n("Repositories")
        return Button(action: openRepositories) {
            HStack(spacing: 6) {
                ConsoleProjectIcon(source: icons.source(for: repository, local: client.remote == nil), isExpanded: true)
                Text(verbatim: name).truncationMode(.middle)
                Image(systemName: "chevron.down").font(.system(size: 10, weight: .semibold)).foregroundStyle(.secondary)
            }
        }
        .buttonStyle(.corptieInline)
        .accessibilityLabel(L10n("Repositories"))
        .accessibilityValue(name)
        .accessibilityIdentifier("worktree.show-repositories")
        .help(name)
    }

    private var worktreeReloadTrigger: String {
        "\(isBackendOnline):\(sidebarState.isSelected)"
    }

    private var worktreeNavigationTrigger: WorktreeNavigationTaskTrigger {
        WorktreeNavigationTaskTrigger(
            requestId: pendingNavigationID,
            isBackendOnline: isBackendOnline,
            isTabSelected: sidebarState.isSelected
        )
    }

    @State private var expandedHierarchyWorktrees: Set<String> = []
    private var worktreeEntries: [ManagedWorktreeEntry] {
        client.repositories.first { $0.id == client.selection.repositoryId }?.worktreeEntries ?? []
    }

    private var worktreeColumn: some View {
        VStack(spacing: 0) {
            branchListHeader
            VStack(spacing: layoutMode == .compact ? 5 : 10) {
                HStack(spacing: 6) {
                    Image(systemName: "magnifyingglass").foregroundStyle(CorptiePalette.mutedText)
                    TextField(L10n("Search branches and Worktrees"), text: $worktreeQuery)
                        .textFieldStyle(.plain).foregroundStyle(CorptiePalette.primaryText)
                        .accessibilityIdentifier("worktree.list.search")
                    if !worktreeQuery.isEmpty {
                        Button { worktreeQuery = "" } label: {
                            Image(systemName: "xmark.circle.fill").foregroundStyle(CorptiePalette.mutedText)
                        }
                        .buttonStyle(.corptieShaped)
                        .accessibilityLabel(L10n("Clear Search"))
                    }
                }
                .padding(.horizontal, 8)
                .frame(height: MainWindowPageLayoutMetrics.headerPrimaryRowHeight)
                .background(Color(nsColor: .quaternaryLabelColor).opacity(0.4), in: RoundedRectangle(cornerRadius: 8))
                Picker(L10n("Status"), selection: $statusFilter) {
                    ForEach(WorktreeStatusFilter.allCases, id: \.self) { Text($0.title).tag($0) }
                }
                .pickerStyle(.segmented).labelsHidden().controlSize(.regular)
                .tint(.secondary).disabled(client.detail == nil)
                .accessibilityIdentifier("worktree.list.filter")
                Divider()
            }
            .padding(.top, MainWindowPageLayoutMetrics.sidebarHeaderRowSpacing)
            .padding(.horizontal, 16)
            if isBatchSelecting {
                let hiddenCount = selectedWorktreeIds.filter { !projection.matches.contains($0) }.count
                if hiddenCount > 0 {
                    Text(L10nFormat("%d selected Worktrees are outside these results.", hiddenCount))
                        .font(.callout).foregroundStyle(.secondary).padding(.horizontal, 12)
                }
            }
            if let selectionNotice {
                Text(selectionNotice).font(.callout).foregroundStyle(.secondary).padding(12)
            }
            if let inventory = client.detail?.inventory {
                if let error = inventory.branchInventoryError {
                    Label(L10nFormat("Could not load branches: %@", error), systemImage: "exclamationmark.triangle")
                        .font(.caption).foregroundStyle(.secondary).textSelection(.enabled).padding(.horizontal, 12)
                }
                if inventory.worktrees.isEmpty && (inventory.branches ?? []).isEmpty {
                    ContentUnavailableView(L10n("No Git Worktrees"), systemImage: "arrow.triangle.branch")
                } else {
                    ScrollViewReader { proxy in
                        List(selection: Binding(
                            get: { selectedBranchName.map { "refs/heads/\($0)" } ?? client.selection.worktreeId },
                            set: { value in
                                if let value, value.hasPrefix("refs/heads/") {
                                    selectedBranchName = String(value.dropFirst("refs/heads/".count))
                                } else {
                                    selectedBranchName = nil
                                    client.selectWorktree(value)
                                }
                                detailCollapsed = false
                            }
                        )) {
                            worktreeRows(visibleTrees[..<mergedStart], merged: false)
                            if mergedStart < visibleTrees.count {
                                HStack {
                                    Text(L10n("Merged"))
                                    Spacer()
                                    if let main = inventory.mainBranch { Text(L10nFormat("Behind %@", main)) }
                                }
                                .foregroundStyle(CorptiePalette.mutedText)
                                .font(WorkbenchTypography.font(for: .conversationMetadata))
                                .padding(.horizontal, 10).padding(.vertical, 8)
                                .selectionDisabled()
                                .accessibilityAddTraits(.isHeader)
                                .accessibilityIdentifier("worktree.group.merged")
                                worktreeRows(visibleTrees[mergedStart...], merged: true)
                            }
                            if !isBatchSelecting && !unattachedBranches.isEmpty {
                                Text(L10n("Local branches"))
                                    .font(WorkbenchTypography.font(for: .navigationHeading))
                                    .foregroundStyle(CorptiePalette.mutedText).padding(.vertical, 8).padding(.leading, 10)
                                    .selectionDisabled()
                                    .accessibilityAddTraits(.isHeader)
                                ForEach(unattachedBranches, id: \.name) { branch in
                                    localBranchRow(branch)
                                        .id("refs/heads/\(branch.name)")
                                        .tag("refs/heads/\(branch.name)")
                                        .accessibilityIdentifier("worktree.branch.\(branch.name)")
                                }
                            }
                        }
                        .listStyle(.inset)
                        .tint(.secondary)
                        .scrollContentBackground(.hidden)
                        .overlay {
                            if visibleTrees.isEmpty && (isBatchSelecting || unattachedBranches.isEmpty) {
                                ContentUnavailableView {
                                    Label(L10n("No matching branches or Worktrees"), systemImage: "magnifyingglass")
                                } actions: {
                                    Button(L10n("Clear Filters")) { worktreeQuery = ""; statusFilter = .all }
                                        .buttonStyle(.corptieAction)
                                }
                            }
                        }
                        .task(id: worktreeScrollRequest) {
                            guard let request = worktreeScrollRequest,
                                  inventory.worktrees.contains(where: {
                                      $0.worktreeId == request.worktreeId
                                  }) else { return }
                            // Selection is applied after an async repository load. Let
                            // List materialize and measure the target row before asking
                            // ScrollViewReader to reveal it.
                            await Task.yield()
                            try? await Task.sleep(for: .milliseconds(16))
                            guard !Task.isCancelled else { return }
                            proxy.scrollTo(request.worktreeId, anchor: .center)
                        }
                    }
                }
                Divider().padding(.horizontal, 16)
                if isBatchSelecting {
                    batchActionBar(inventory).disabled(!isBackendOnline)
                } else {
                    worktreeActions(inventory).disabled(!isBackendOnline)
                }
            } else if !worktreeEntries.isEmpty {
                List(selection: Binding(get: { client.selection.worktreeId }, set: { id in
                    client.selectWorktree(id)
                    detailCollapsed = false
                })) {
                    ForEach(worktreeEntries.filter {
                        WorktreePresentationPolicy.matches(worktreeQuery, values: [$0.branchName ?? "", $0.path])
                    }) { entry in
                        VStack(alignment: .leading) {
                            Text(entry.branchName ?? URL(fileURLWithPath: entry.path).lastPathComponent)
                            Text(entry.path).font(.caption).foregroundStyle(CorptiePalette.mutedText).lineLimit(1).truncationMode(.middle)
                        }.tag(entry.id)
                    }
                }.listStyle(.plain)
                if case .failed(let message) = client.listLoadState {
                    Text(message).font(.caption).textSelection(.enabled)
                    Button(L10n("Retry")) { Task { await client.refreshSelected() } }
                        .buttonStyle(.corptieAction)
                }
            } else if client.isLoading {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if case .failed(let message) = client.listLoadState {
                ContentUnavailableView {
                    Label(L10n("Could Not Load Worktrees"), systemImage: "exclamationmark.triangle")
                } description: {
                    Text(message)
                } actions: {
                    Button(L10n("Retry")) { Task { await client.refreshSelected() } }
                        .buttonStyle(.corptieAction)
                }
            } else {
                ContentUnavailableView(L10n("Select a Repository Workspace"), systemImage: "sidebar.left")
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .environment(\.colorScheme, colorScheme)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("worktree.list.column")
    }

    private func batchSelectionHeader(_ inventory: ManagedGitRepository) -> some View {
        HStack(spacing: 8) {
            if isBatchSelecting {
                Text(L10nFormat("%d selected", selectedWorktreeIds.count))
                    .font(.caption.weight(.semibold))
                Menu(L10n("Selection")) {
                    Button(L10n(projection.isFiltering ? "Select Available Results" : "Select All Available")) {
                        let matches = projection.batchMatches(selected: selectedWorktreeIds, mainID: inventory.mainWorktreeId)
                        selectedWorktreeIds = WorktreeBatchSelectionPolicy.adding(matches, to: selectedWorktreeIds)
                        selectionNotice = matches.count == projection.eligibleMatches.count ? nil
                            : L10n("Only Worktrees in the same project can be selected together.")
                    }
                    Button(L10n("Clear Selection")) { selectedWorktreeIds = []; selectionNotice = nil }
                }.corptieMenuStyle().controlSize(.small)
                Spacer()
                Button(L10n("Done")) { endBatchSelection() }.buttonStyle(.corptieAction)
                    .controlSize(.small)
            } else {
                Spacer()
                Button {
                    isBatchSelecting = true
                    selectedWorktreeIds = []
                } label: {
                    Image(systemName: "checkmark.square").foregroundStyle(CorptiePalette.secondaryText).frame(width: 24, height: 26)
                }
                .buttonStyle(.corptieInline)
                .help(L10n("Select Worktrees"))
                .accessibilityLabel(L10n("Select Worktrees"))
                .disabled(!isBackendOnline || client.isMutating || client.visibleJobID != nil)
                .accessibilityIdentifier("worktree.batch.select")
            }
        }
    }

    private func batchActionBar(_ inventory: ManagedGitRepository) -> some View {
        HStack(spacing: 8) {
            WorktreeManagementView.mergeButton(L10n("Merge Into…")) {
                presentBatchOperation(.merge, inventory: inventory)
            }
            .disabled(selectedWorktreeIds.isEmpty || client.isMutating)
            Button {
                presentBatchOperation(.synchronize, inventory: inventory)
            } label: {
                Label(L10n("Synchronize…"), systemImage: "arrow.triangle.2.circlepath")
                    .foregroundStyle(CorptiePalette.primaryText)
                    .frame(maxWidth: .infinity)
            }
            .buttonStyle(.corptieAction)
            .disabled(selectedWorktreeIds.isEmpty || client.isMutating)
            Button(L10n("Cancel"), role: .cancel) { endBatchSelection() }.buttonStyle(.corptieInline)
        }
        .controlSize(.small)
        .padding(10)
        .background(WorkbenchStyle.canvas)
        .accessibilityIdentifier("worktree.batch.actions")
    }

    private func presentBatchOperation(_ kind: WorktreeBatchOperationKind, inventory: ManagedGitRepository) {
        let selectedSet = Set(selectedWorktreeIds)
        let selected = inventory.worktrees
            .filter { selectedSet.contains($0.worktreeId) && isBatchEligible($0) }
            .sorted { left, right in
                if left.isMain != right.isMain { return !left.isMain }
                let leftDistance = (left.behindMain ?? 0) + (left.aheadOfMain ?? 0)
                let rightDistance = (right.behindMain ?? 0) + (right.aheadOfMain ?? 0)
                if leftDistance != rightDistance { return leftDistance < rightDistance }
                return (left.branchName ?? left.path).localizedStandardCompare(right.branchName ?? right.path) == .orderedAscending
            }
            .map(\.worktreeId)
        guard !selected.isEmpty else { return }
        let targets = WorktreeBatchSelectionPolicy.targets(for: selected, trees: inventory.worktrees, converging: false)
        let preferred = kind == .synchronize && selected.count > 1 ? selected[0] : inventory.mainWorktreeId
        let target = targets.first { $0.worktreeId == preferred } ?? targets.first
        guard let target else {
            selectionNotice = L10n("No compatible target is available for these Worktrees.")
            return
        }
        selectionNotice = nil
        batchOperationDraft = WorktreeBatchOperationDraft(kind: kind, sourceWorktreeIds: selected, targetWorktreeId: target.worktreeId)
    }

    private func toggleBatchSelection(_ worktree: ManagedWorktree) {
        guard isBatchEligible(worktree) else { return }
        selectionNotice = nil
        if let index = selectedWorktreeIds.firstIndex(of: worktree.worktreeId) {
            selectedWorktreeIds.remove(at: index)
        } else {
            selectedWorktreeIds.append(worktree.worktreeId)
        }
    }

    private func endBatchSelection() {
        isBatchSelecting = false
        selectedWorktreeIds = []
        selectionNotice = nil
    }

    private func isBatchEligible(_ worktree: ManagedWorktree) -> Bool {
        projection.batchBlocker(worktree, selected: selectedWorktreeIds) == nil
    }

    private func batchEligibilityExplanation(_ worktree: ManagedWorktree) -> String {
        projection.batchBlocker(worktree, selected: selectedWorktreeIds) ?? L10n("Include this Worktree in a batch operation.")
    }

    private var jobStatus: some View {
        WorktreeJobContent(client: client) { job in
            if let job, job.id == client.visibleJobID {
                let status = localizedIntegrationStatus(job.status)
                Button {
                    selectedBranchName = nil
                    detailTab = .execution
                    detailCollapsed = false
                } label: {
                    HStack(spacing: 6) {
                        Image(systemName: job.shouldPoll ? "arrow.triangle.merge" : "exclamationmark.circle")
                        ViewThatFits(in: .horizontal) {
                            Text(status).fixedSize()
                            Color.clear.frame(width: 0, height: 0)
                        }
                        Text("\(job.progress.completed)/\(job.progress.total)").monospacedDigit().fixedSize()
                    }
                    .font(.callout.weight(.medium))
                    .frame(height: 24)
                }
                .buttonStyle(.corptieInline)
                .help(status + " · " + L10n("Execution Record"))
                .accessibilityLabel(status + " · " + L10n("Execution Record"))
                .accessibilityValue("\(job.progress.completed)/\(job.progress.total)")
                .accessibilityIdentifier("worktree.job.status")
            }
        }
    }

    private var detailHeader: some View {
        let compact = layoutMode == .compact
        let branch = selectedBranchName ?? client.selectedWorktree?.branchName
        return WorktreeColumnHeader(sidebar: sidebar, reserveWindowControls: !compact) {
            if compact {
                let toggle = L10n(detailCollapsed ? "Expand Details" : "Collapse Details")
                Button { detailCollapsed.toggle() } label: {
                    Label(toggle, systemImage: detailCollapsed ? "chevron.up" : "chevron.down")
                        .frame(minHeight: 26)
                }
                .buttonStyle(.corptieAction)
                .fixedSize()
                .accessibilityIdentifier("worktree.toggle-details")
            } else if !sidebar.requestedCollapse {
                repositoryPicker
                Text("/").foregroundStyle(.tertiary)
            }
            if let branch {
                Text(verbatim: branch).truncationMode(.middle).help(branch)
            }
            Spacer(minLength: 0)
            jobStatus.layoutPriority(1)
            MainWindowTaskSurfaceView()
            if selectedBranchName == nil, let tree = client.selectedWorktree {
                if client.remote == nil && !compact {
                    Button {
                        NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: tree.path)])
                    } label: {
                        Image(systemName: "folder").frame(width: 28, height: 28)
                    }
                    .buttonStyle(.corptieInline)
                    .disabled(tree.availability != "available")
                    .accessibilityLabel(L10n("Show in Finder"))
                    .help(L10n("Show in Finder"))
                }
                Menu {
                    if client.remote == nil && compact {
                        Button {
                            NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: tree.path)])
                        } label: {
                            Label(L10n("Show in Finder"), systemImage: "folder")
                        }.disabled(tree.availability != "available")
                        Divider()
                    }
                    deleteAction(tree)
                } label: {
                    Image(systemName: "ellipsis").frame(width: 28, height: 28)
                }
                .corptieIconMenuStyle()
                .menuIndicator(.hidden)
                .help(L10n("More Actions"))
                .accessibilityLabel(L10n("More Actions"))
                .accessibilityIdentifier("worktree.detail.more")
            }
        }
    }

    private func deleteAction(_ worktree: ManagedWorktree) -> some View {
        Button(role: .destructive) {
            requestDeletion(of: worktree)
        } label: {
            Label(L10n(worktree.isStaleRegistration ? "Clean Stale Registration" : "Delete Worktree"), systemImage: "trash")
        }
        .disabled(!isBackendOnline || client.isMutating)
        .accessibilityIdentifier("worktree.delete.\(worktree.worktreeId)")
    }

    private var detailColumn: some View {
        VStack(spacing: 0) {
            detailHeader.padding(.vertical, layoutMode == .compact ? 11 : 0)
            if layoutMode != .compact || !detailCollapsed {
                Divider()
                offlineNotice
                detailContents
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("worktree.detail.column")
    }

    @ViewBuilder private var detailContents: some View {
        if let name = selectedBranchName, let branch = branchesByName[name], let project = client.detail?.inventory {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    operationFeedback
                    Label(branch.name, systemImage: "arrow.triangle.branch")
                        .font(WorkbenchTypography.font(for: .pageTitle))
                    if let path = branch.worktreePath {
                        Text(path).lineLimit(1).truncationMode(.middle).foregroundStyle(.secondary)
                    } else {
                        WorktreeBranchStatus(branch)
                        Text(L10n("This local branch has no working directory. Only committed changes can be compared."))
                            .font(.callout).foregroundStyle(.secondary)
                    }
                    detailPair("HEAD", branch.headOid, monospaced: true)
                    if branch.worktreePath == nil, branch.name != project.mainBranch {
                        Button(L10n("Check out and sync from local main")) {
                            Task { await client.checkoutAndSynchronize(repositoryID: project.repositoryId, branch: branch.name) }
                        }
                        .buttonStyle(.corptieAction)
                        .disabled(client.isMutating || !isBackendOnline)
                    }
                    remoteSection(branch, project: project)
                }
                .padding(16).frame(maxWidth: .infinity, alignment: .leading)
            }
        } else if let worktree = client.selectedWorktree {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 20) {
                    VStack(alignment: .leading, spacing: 14) {
                        WorktreeDetailHeading(tree: worktree) { id in
                            router.openWorktreeSession(id, scope: client.remote?.workspaceScope)
                        }
                        if projection.isFiltering && !projection.matches.contains(worktree.worktreeId) {
                            Button(L10n("Current Worktree is outside the results. Clear filters")) { worktreeQuery = ""; statusFilter = .all }
                                .buttonStyle(.corptieAction)
                        }
                        Picker(L10n("Worktree details"), selection: $detailTab) {
                            ForEach(WorktreeDetailTab.allCases, id: \.self) { tab in
                                let count = worktree.changedFiles.count
                                Text(tab == .changes && count > 0 ? "\(tab.title) (\(count))" : tab.title).tag(tab)
                            }
                        }
                        .pickerStyle(.segmented).labelsHidden()
                        .tint(.secondary).frame(maxWidth: 320, alignment: .leading)
                        .accessibilityIdentifier("worktree.detail.tabs")
                    }
                    operationFeedback
                    if let result = client.cleanupResult {
                        WorktreeCleanupResultView(result: result, onClose: client.dismissCleanupResult)
                    }
                    switch detailTab {
                    case .overview:
                        // Reset disclosures and approval together when switching Worktrees.
                        VStack(alignment: .leading, spacing: 24) {
                            overviewSections(worktree)
                        }
                        .id(worktree.worktreeId)
                    case .changes:
                        if let inventory = client.detail?.inventory {
                            WorktreeChangesView(tree: worktree, revision: inventory.inventoryVersion) { file in
                                try await client.worktreeChanges(repositoryId: inventory.repositoryId, worktreeId: worktree.worktreeId, file: file)
                            }.id(worktree.worktreeId)
                        }
                    case .execution:
                        WorktreeJobContent(client: client) { job in
                            if let job {
                                jobProgress(job)
                                WorktreeAuditView(job: job, worktreeID: worktree.worktreeId)
                            } else {
                                ContentUnavailableView(L10n("No Recent Integration Record"), systemImage: "clock")
                            }
                        }
                    }
                }
                .padding(.horizontal, detailInset).padding(.top, 12).padding(.bottom, 24)
                .frame(maxWidth: 840, alignment: .leading)
                .frame(maxWidth: .infinity, alignment: .topLeading)
            }
        } else if let entry = worktreeEntries.first(where: { $0.id == client.selection.worktreeId }) {
            VStack(alignment: .leading, spacing: 8) {
                Text(entry.branchName ?? URL(fileURLWithPath: entry.path).lastPathComponent)
                    .font(WorkbenchTypography.font(for: .pageTitle))
                Text(entry.path).textSelection(.enabled).lineLimit(1).truncationMode(.middle)
                if client.isLoading { ProgressView() }
            }.padding()
        } else {
            ContentUnavailableView(L10n("Select a Worktree"), systemImage: "arrow.triangle.branch")
        }
    }

    private var detailInset: CGFloat {
        layoutMode == .threeColumns ? 30 : 16
    }

    private func remoteSection(_ branch: ManagedLocalBranch, project: ManagedGitRepository) -> some View {
        BranchRemoteControls(repositoryID: project.repositoryId, branch: branch,
                             remotes: project.remotes ?? [], remoteBranches: project.remoteBranches ?? [],
                             lastFetchAt: project.lastFetchAt, client: client)
            .id("\(project.repositoryId)/\(branch.name)")
            .disabled(!isBackendOnline)
    }

    @ViewBuilder
    private func overviewSections(_ worktree: ManagedWorktree) -> some View {
        WorktreeChangeSummary(tree: worktree, mainBranch: client.detail?.inventory.mainBranch) {
            HStack(spacing: 14) {
                if worktree.dirty == true || !worktree.conflictFiles.isEmpty {
                    Button { detailTab = .changes } label: {
                        HStack(spacing: 4) {
                            Text(L10n("View changes")).frame(minHeight: 34)
                            Image(systemName: "chevron.right").font(.caption)
                        }
                    }
                    .buttonStyle(.corptieAction)
                    .accessibilityIdentifier("worktree.view-changes")
                }
                if worktree.dirty == true, !worktree.isDetached {
                    Button {
                        operationChoice = .commit
                        pendingOperation = worktree
                    } label: {
                        Label(L10n("Commit Changes"), systemImage: "checkmark").padding(.horizontal, 8).frame(minHeight: 34)
                    }
                    .buttonStyle(.corptiePrimary)
                    .disabled(!isBackendOnline || client.isMutating || worktree.availability != "available"
                              || worktree.operationState != nil || !worktree.conflictFiles.isEmpty)
                    .accessibilityIdentifier("worktree.commit.\(worktree.worktreeId)")
                }
            }
        }
        if client.detail?.inventory.branches == nil || worktree.operationState != nil {
            individualActions(worktree)
        }
        if let hierarchy = worktree.hierarchy {
            branchIntegrationActions(worktree, hierarchy)
                .disabled(!isBackendOnline)
        } else if !worktree.isMaintenanceRoot {
            localBranchActions(worktree)
                .disabled(!isBackendOnline)
        }
        if let name = worktree.branchName, let branch = branchesByName[name], let project = client.detail?.inventory {
            remoteSection(branch, project: project)
        }
        gitStatus(worktree)
        relatedDetails(worktree)
        if let repositoryStatus = client.repositoryStatus { developmentServiceSection(repositoryStatus) }
    }

    private func individualActions(_ worktree: ManagedWorktree) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 150), alignment: .leading)], alignment: .leading, spacing: 10) {
                if client.detail?.inventory.branches == nil {
                    Button {
                        Task { await client.pushWorktreeToGitHub(worktree) }
                    } label: {
                        if client.inspectingGitHubPushWorktreeIds.contains(worktree.worktreeId) {
                            ProgressView().controlSize(.small)
                            Text(L10n("Checking GitHub…"))
                        } else if client.pushingWorktreeIds.contains(worktree.worktreeId) {
                            ProgressView().controlSize(.small)
                            Text(L10n("Pushing to GitHub…"))
                        } else {
                            WorktreeActionLabel(title: L10n("Push to GitHub"), symbol: "arrow.up.circle", height: 40)
                        }
                    }
                    .buttonStyle(.corptieAction)
                    .disabled(
                        client.isMutating
                            || client.inspectingGitHubPushWorktreeIds.contains(worktree.worktreeId)
                            || client.pushingWorktreeIds.contains(worktree.worktreeId)
                            || !ManagedWorktreeGitHubPushPolicy.canPush(worktree)
                    )
                    .help(worktreePushExplanation(worktree))
                    .accessibilityIdentifier("worktree.push-github.\(worktree.worktreeId)")
                }
                if let operation = worktree.operationState,
                   ["merge", "rebase", "am", "cherry_pick", "cherry-pick", "revert"].contains(operation) {
                    Button {
                        pendingGitOperationAction = PendingGitOperationAction(
                            worktree: worktree,
                            action: "continue"
                        )
                    } label: {
                        WorktreeActionLabel(title: L10n("Continue Git Operation"), symbol: "play.fill", height: 40)
                    }
                    .buttonStyle(.corptieAction)
                    .disabled(client.isMutating || !worktree.conflictFiles.isEmpty)
                    .help(worktree.conflictFiles.isEmpty
                        ? L10n("Continue the current Git operation after validating its live state.")
                        : L10n("Resolve and stage all conflicts before continuing."))
                    .accessibilityIdentifier("worktree.git-operation.continue.\(worktree.worktreeId)")
                    Button(role: .destructive) {
                        pendingGitOperationAction = PendingGitOperationAction(
                            worktree: worktree,
                            action: "abort"
                        )
                    } label: {
                        WorktreeActionLabel(title: L10n("Abort Git Operation"), symbol: "xmark.circle", height: 40)
                    }
                    .buttonStyle(.corptieAction)
                    .disabled(client.isMutating)
                    .accessibilityIdentifier("worktree.git-operation.abort.\(worktree.worktreeId)")
                }
            }
            .disabled(!isBackendOnline)
            if client.detail?.inventory.branches == nil {
                Text(worktreePushExplanation(worktree)).font(.caption).foregroundStyle(.secondary)
            }
        }
    }

    private func localBranchActions(_ tree: ManagedWorktree) -> some View {
        let target = client.detail?.inventory.mainBranch ?? L10n("维护分支")
        let merged = tree.mergedIntoMain == true && tree.dirty != true
        return WorktreeOverviewGroup(title: L10n("Local branch")) {
            comparison(target, ahead: tree.aheadOfMain, behind: tree.behindMain)
        } content: {
            HStack(spacing: 10) {
                if !tree.isDetached {
                    Button {
                        operationChoice = .sync
                        pendingOperation = tree
                    } label: {
                        WorktreeActionLabel(title: L10nFormat("Sync from %@", target), symbol: "arrow.down.to.line")
                    }
                    .buttonStyle(.corptieAction)
                    .accessibilityIdentifier("worktree.sync.\(tree.id)")
                }
                Button {
                    operationChoice = .merge
                    pendingOperation = tree
                } label: {
                    WorktreeActionLabel(title: L10nFormat("Merge into %@", target), symbol: "arrow.triangle.merge")
                }
                .buttonStyle(tree.dirty == false && !merged ? CorptieButtonStyle.corptiePrimary : .corptieAction)
                .disabled(merged)
                .accessibilityIdentifier("worktree.merge.\(tree.id)")
            }
            .disabled(client.isMutating || tree.availability != "available" || tree.operationState != nil)
        }
    }

    private func comparison(_ target: String, ahead: Int?, behind: Int?) -> some View {
        HStack(spacing: 8) {
            Text(L10nFormat("Relative to %@", target))
                .lineLimit(1).truncationMode(.middle).help(target)
            Text("↑\(ahead.map(String.init) ?? "—")  ↓\(behind.map(String.init) ?? "—")")
                .monospacedDigit().fixedSize()
                .accessibilityLabel(L10nFormat("%@ ahead, %@ behind", ahead.map(String.init) ?? "—", behind.map(String.init) ?? "—"))
        }
        .font(WorkbenchTypography.font(for: .conversationMetadata)).foregroundStyle(.secondary)
    }

    private func gitStatus(_ worktree: ManagedWorktree) -> some View {
        WorktreeOverviewGroup(title: L10n("Git Status")) {
            Button {
                if let repositoryID = client.detail?.repository.id {
                    localStateWorktree = WorktreeLocalStateTarget(repositoryID: repositoryID, worktree: worktree)
                }
            } label: {
                Label(L10n("检查本地目录"), systemImage: "folder").frame(minHeight: 26)
            }
            .buttonStyle(.corptieAction)
            .disabled(!isBackendOnline || worktree.availability != "available")
            .accessibilityIdentifier("worktree.local-state.inspect")
        } content: {
            WorktreeGitFacts(tree: worktree, availability: localizedIntegrationStatus(worktree.availability),
                             operation: worktree.operationState.map(localizedGitOperation) ?? L10n("None"))
            if let summary = worktree.statusSummary, !summary.isEmpty {
                DisclosureGroup(L10n("Git status details")) {
                    Text(verbatim: summary).font(.caption.monospaced()).textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        }
    }

    private func relatedDetails(_ worktree: ManagedWorktree) -> some View {
        VStack(alignment: .leading, spacing: 14) {
            Divider()
            DisclosureGroup(L10n("Linked tasks and sessions")) {
                if worktree.associations.isEmpty {
                    Text(L10n("No associated CorptieTask or Session")).foregroundStyle(.secondary)
                } else {
                    ForEach(worktree.associations, id: \.logicalSessionId) { association in
                        VStack(alignment: .leading, spacing: 3) {
                            if let task = association.taskTitle ?? association.workerSessionId {
                                Text(task).fontWeight(.medium)
                            }
                            if let sessionId = association.sessionId {
                                Button(association.title ?? sessionId) {
                                    router.openWorktreeSession(sessionId, scope: client.remote?.workspaceScope)
                                }
                                .buttonStyle(.corptieLink)
                                .controlSize(.small)
                            } else {
                                Text(association.title ?? association.logicalSessionId)
                                    .font(.caption).foregroundStyle(.secondary)
                            }
                        }
                    }
                }
            }
            Divider()
            DisclosureGroup(L10n("Latest Integration Result")) {
                WorktreeJobContent(client: client) { job in
                    if let item = job?.plan.items.first(where: { $0.worktreeId == worktree.worktreeId }) {
                        detailPair(L10n("Commit"), localizedIntegrationStatus(item.commitStatus))
                        detailPair(L10n("Merge"), localizedIntegrationStatus(item.mergeStatus))
                        if !item.conflictFiles.isEmpty {
                            ForEach(item.conflictFiles, id: \.self) { Label($0, systemImage: "exclamationmark.triangle.fill").foregroundStyle(.orange) }
                        }
                        if let error = item.error { Text(error).foregroundStyle(.red).textSelection(.enabled) }
                    } else {
                        Text(L10n("No integration result")).foregroundStyle(.secondary)
                    }
                }
            }
        }
    }

    private func branchIntegrationActions(_ tree: ManagedWorktree, _ hierarchy: WorktreeHierarchy) -> some View {
        let isChild = hierarchy.role == "child"
        let ready = hierarchy.childCount == 0 || hierarchy.integratedChildCount == hierarchy.childCount
        let target = hierarchy.comparison.branchName ?? L10n(isChild ? "父分支" : "维护分支")
        let sync = isChild ? hierarchy.actions.syncFromParent : hierarchy.actions.syncFromMain
        let syncButton = hierarchyAction(L10nFormat("Sync from %@", target), tree, isChild ? "sync_children" : "sync_main", sync)
        return WorktreeOverviewGroup(title: L10n("Local branch")) {
            comparison(target, ahead: hierarchy.comparison.ahead, behind: hierarchy.comparison.behind)
        } content: {
            if hierarchy.childCount > 0 {
                HStack(spacing: 10) {
                    Image(systemName: ready ? "checkmark.circle" : "arrow.triangle.branch").foregroundStyle(.secondary)
                    if let integrated = hierarchy.integratedChildCount {
                        Text(L10nFormat("%d / %d 个子分支已合入当前分支", integrated, hierarchy.childCount))
                            .font(.body.weight(.medium)).monospacedDigit()
                    }
                    Spacer(minLength: 0)
                    Menu {
                        hierarchyAction(L10n("将当前分支同步到所有子分支"), tree, "sync_own_children", hierarchy.actions.syncChildren, menu: true)
                        if ready && hierarchy.actions.mergeChildren.available {
                            hierarchyAction(L10n("合入子分支改动"), tree, "merge_own_children", hierarchy.actions.mergeChildren, menu: true)
                        }
                    } label: {
                        Image(systemName: "ellipsis").frame(width: 28, height: 28)
                    }
                    .corptieIconMenuStyle()
                    .accessibilityLabel(L10n("Child branch actions"))
                    .help(L10n("Child branch actions"))
                }
            }
            if isChild {
                if let state = hierarchy.changeState {
                    let label = switch state {
                    case "no_changes": "无代码改动"
                    case "history_only": "仅提交历史变化"
                    case "code_changes": "存在代码改动"
                    default: "工作区状态需要检查"
                    }
                    Text(L10n(label)).font(.callout).foregroundStyle(.secondary)
                }
                HStack(spacing: 10) {
                    syncButton
                    hierarchyAction(L10nFormat("合入 %@", target), tree, "merge_children", hierarchy.actions.mergeToParent)
                }
            } else if ready {
                ConversationIntegrationAcceptance(workerSessionID: hierarchy.rootLogicalSessionId ?? "", api: hierarchyAPI,
                   openParent: { openConflictSession(sessionId: $0, workerSessionId: hierarchy.rootWorkerSessionId) },
                   localize: L10n, worktreeTarget: target) { status in
                    HStack(spacing: 10) {
                        syncButton
                        hierarchyAction(L10nFormat("合入 %@", target), tree, "promote_parent", hierarchy.actions.promoteToMain,
                                        receipt: status?.receiptId)
                    }
                }
                .id("\(hierarchy.rootWorkerSessionId):\(hierarchy.hierarchyRevision):\(hierarchy.bindingRevision)")
            } else {
                HStack(spacing: 10) {
                    syncButton
                    hierarchyAction(L10n("合入子分支改动"), tree, "merge_own_children", hierarchy.actions.mergeChildren)
                }
            }
        }
    }

    private func hierarchyAction(_ title: String, _ tree: ManagedWorktree, _ action: String,
                                 _ capability: TaskHierarchyAction, receipt: String? = nil, menu: Bool = false) -> some View {
        let merge = !action.hasPrefix("sync")
        return Button {
            showingPlan = true
            Task { await client.prepareHierarchyOperation(tree, action: action, receiptID: receipt) }
        } label: {
            if menu {
                Text(title)
            } else {
                WorktreeActionLabel(title: title, symbol: merge ? "arrow.triangle.merge" : "arrow.down.to.line")
            }
        }
        .buttonStyle(merge && tree.dirty == false && capability.available ? CorptieButtonStyle.corptiePrimary : .corptieAction)
        .disabled(!capability.available || client.isPreparingPlan || client.isMutating)
        .help(capability.reason ?? title)
    }

    private func worktreeActions(_ inventory: ManagedGitRepository) -> some View {
        let eligible = ManagedWorktreeDeletionPolicy.eligibleWorktrees(from: inventory.worktrees)
        let stale = inventory.worktrees.filter { $0.isStaleRegistration && ManagedWorktreeDeletionPolicy.blocker(for: $0) == nil }
        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                WorktreeManagementView.mergeButton(scanningIntegrationSources ? L10n("Scanning Worktrees…") : L10n("Merge into Target Branch")) {
                    integrationSources = nil
                    selectionNotice = nil
                    scanningIntegrationSources = true
                    Task {
                        defer { scanningIntegrationSources = false }
                        do {
                            scannedIntegrationRepository = try await client.scanMainIntegrationSources(repositoryID: inventory.repositoryId)
                            showingIntegrationSelection = true
                        } catch is CancellationError { }
                        catch { if client.selection.repositoryId == inventory.repositoryId { selectionNotice = error.localizedDescription } }
                    }
                }
                .disabled(scanningIntegrationSources || client.isMutating || client.isPreparingPlan || client.visibleJobID != nil)
                .accessibilityIdentifier("worktree.integrate.preflight")

                Menu {
                    Button(role: .destructive) {
                        pendingCleanup = WorktreeCleanupRequest(repositoryID: inventory.repositoryId, worktrees: stale)
                    } label: {
                        Label(L10n("Clean Stale Registrations"), systemImage: "trash")
                    }
                    .disabled(stale.isEmpty || client.isMutating)
                    Button(role: .destructive) {
                        pendingCleanup = WorktreeCleanupRequest(repositoryID: inventory.repositoryId, worktrees: eligible)
                    } label: {
                        Label(L10n("Clean Up Orphaned Worktrees"), systemImage: "trash")
                    }
                    .disabled(eligible.isEmpty || client.isMutating)
                    Button(role: .destructive) {
                        pendingBranchReview = WorktreeBranchReview(repositoryID: inventory.repositoryId,
                            repositoryName: client.detail?.repository.name ?? inventory.mainPath,
                            branches: unattachedBranches.filter(\.isCleanupCandidate))
                    } label: {
                        Label(L10n("Delete Merged Local Branches…"), systemImage: "trash")
                    }
                    .disabled(!unattachedBranches.contains(where: \.isCleanupCandidate) || client.isMutating
                        || client.visibleJobID != nil || client.isPreparingPlan)
                    .accessibilityIdentifier("worktree.branches.cleanup")
                } label: {
                    Image(systemName: "ellipsis")
                        .foregroundStyle(CorptiePalette.primaryText)
                        .frame(width: 24, height: 26)
                }
                .corptieIconMenuStyle()
                .help(L10n("Clean Up Worktrees and Branches"))
                .accessibilityLabel(L10n("Clean Up Worktrees and Branches"))
                .accessibilityIdentifier("worktree.cleanup")
            }
            if let progress = client.cleanupProgress {
                VStack(alignment: .leading, spacing: 5) {
                    HStack {
                        Text(L10nFormat(
                            "Deleting %d of %d: %@",
                            progress.currentIndex,
                            progress.total,
                            progress.branchName
                        ))
                        .font(.caption.weight(.semibold))
                        Spacer()
                        Text("\(progress.completed)/\(progress.total)")
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(.secondary)
                    }
                    ProgressView(value: progress.fraction)
                        .accessibilityIdentifier("worktree.cleanup.progress")
                    Text(progress.command)
                        .font(.caption2.monospaced())
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                        .textSelection(.enabled)
                        .help(progress.command)
                        .accessibilityIdentifier("worktree.cleanup.command")
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, layoutMode == .compact ? 5 : 12)
    }

    private func requestDeletion(of worktree: ManagedWorktree) {
        guard isBackendOnline, !client.isMutating else { return }
        if let blocker = ManagedWorktreeDeletionPolicy.blocker(for: worktree) {
            deletionBlocker = WorktreeDeletionBlockerPresentation(worktree: worktree, blocker: blocker)
        } else {
            if let repository = client.detail?.repository {
                pendingDeletion = WorktreeDeletionReview(repositoryID: repository.id, repositoryName: repository.name, tree: worktree)
            }
        }
    }

    private func worktreePushExplanation(_ worktree: ManagedWorktree) -> String {
        if client.inspectingGitHubPushWorktreeIds.contains(worktree.worktreeId) {
            return L10n("Checking this Worktree's GitHub push status.")
        }
        return ManagedWorktreeGitHubPushPolicy.explanation(for: worktree)
    }

    private func jobProgress(_ job: WorktreeIntegrationJob) -> some View {
        VStack(alignment: .leading, spacing: 7) {
            HStack {
                Text(localizedIntegrationPhase(job.phase)).font(.caption.weight(.semibold))
                Spacer()
                Text("\(job.progress.completed)/\(job.progress.total)").font(.caption.monospacedDigit())
            }
            ProgressView(value: job.progress.fraction)
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 154), alignment: .leading)], alignment: .leading, spacing: 8) {
                if job.phase == "awaiting_integration_acceptance" {
                    if let sessionId = job.graphExecution?.acceptanceSessionId,
                       let state = job.graphExecution, state.steps.indices.contains(state.index) {
                        Button(L10n("Open Parent Acceptance Session")) {
                            openConflictSession(sessionId: sessionId, workerSessionId: state.steps[state.index].rootWorkerSessionId)
                        }.buttonStyle(.corptieAction)
                    }
                } else if job.supports("repreflight") {
                    Button(L10n("Generate New Merge Plan")) {
                        Task {
                            let sources = client.visibleJob?.plan.orchestration?.requestedWorktreeIds
                            guard await client.finishJobForFreshPreflight() else { return }
                            showingPlan = true
                            if let sources {
                                await client.prepareMainIntegration(sourceWorktreeIds: sources)
                            } else {
                                await client.prepareFreshPlan()
                            }
                        }
                    }
                    .buttonStyle(.corptieAction)
                    .disabled(client.isMutating)
                    .accessibilityIdentifier("worktree.integrate.repreflight")
                } else if job.hasMergeConflict,
                          let resolution = job.currentConflictResolution,
                          let sessionId = resolution.sessionId {
                    conflictSessionButton(job, sessionId: sessionId, workerSessionId: resolution.workerSessionId,
                        identifier: "worktree.integrate.open-conflict-agent")
                    if job.supports("retry"), resolution.status == "ready" {
                        Button(L10n("Revalidate and Continue")) { Task { await client.retryJob() } }
                            .buttonStyle(.corptieAction)
                            .disabled(client.isMutating)
                            .accessibilityIdentifier("worktree.integrate.revalidate")
                    } else if resolution.status == "failed", job.supports("resolve_conflict_with_agent") {
                        agentConflictRetryButton()
                        manualConflictRetryButton()
                    }
                } else if job.canResolveCommitPolicyResidue {
                    Button(L10n("Finish Markdown Recovery")) {
                        showingCommitPolicyResidueResolution = true
                    }
                    .buttonStyle(.corptieAction)
                    .disabled(client.isMutating)
                    .accessibilityIdentifier("worktree.integrate.resolve-markdown-residue")
                } else if job.canHandleCommitPolicy {
                    Button(L10n("Handle Markdown Files")) {
                        Task {
                            if await client.prepareCommitPolicyResolution() {
                                showingCommitPolicyResolution = true
                            }
                        }
                    }
                    .buttonStyle(.corptieAction)
                    .disabled(client.isMutating)
                    .accessibilityIdentifier("worktree.integrate.handle-markdown-policy")
                } else if job.hasMergeConflict, job.supports("resolve_conflict_with_agent") {
                    if let sessionId = job.conflictAutomation?.sessionId {
                        conflictSessionButton(job, sessionId: sessionId, workerSessionId: job.conflictAutomation?.workerSessionId,
                            identifier: "worktree.integrate.open-plan-conflict-agent")
                    }
                    Button(L10n(job.conflictAutomation?.status == "blocked"
                        ? "Restart Resolution Session"
                        : (job.isStartingConflictAgent
                            ? "Starting Resolution Session…"
                            : "Resolve Conflicts in Session"))) {
                        Task { await client.resolveConflictWithAgent() }
                    }
                    .buttonStyle(.corptieAction)
                    .disabled(client.isMutating || job.isStartingConflictAgent)
                    .accessibilityIdentifier("worktree.integrate.resolve-with-agent")
                    manualConflictRetryButton()
                } else if job.supports("retry") {
                    Button(job.phase == "outcome_unknown" || job.stagedTreeBlocker != nil ? L10n("Revalidate and Continue") : L10n("Retry")) {
                        Task { await client.retryJob() }
                    }
                    .buttonStyle(.corptieAction)
                    .disabled(client.isMutating)
                    .accessibilityIdentifier("worktree.integrate.retry")
                }
                if job.supports("repreflight"), let resolution = job.currentConflictResolution,
                   let sessionId = resolution.sessionId {
                    conflictSessionButton(job, sessionId: sessionId, workerSessionId: resolution.workerSessionId,
                        identifier: "worktree.integrate.open-previous-conflict-agent")
                }
                if job.supports("resume") {
                    Button(L10n("继续合并")) {
                        Task { try? await client.resumeRollbackReview(expectedJobID: job.id) }
                    }.buttonStyle(.corptieAction).disabled(client.isMutating)
                }
                if job.canCancel {
                    let runningMerge = job.plan.operationType != "sync" && job.status != "awaiting_confirmation"
                    Button(L10n(runningMerge ? "Stop Task and Keep Merges" : "Cancel")) {
                        pendingIntegrationCancellationJobID = job.id
                    }
                    .buttonStyle(.corptieAction)
                    .disabled(client.isMutating || job.phase == "rollback_running")
                    .accessibilityIdentifier("worktree.integrate.cancel")
                    if runningMerge {
                        Button(L10n("查看回滚范围"), role: .destructive) { pendingRollbackJob = job }
                            .buttonStyle(.corptieAction)
                            .disabled(client.isMutating)
                            .accessibilityIdentifier("worktree.integrate.review-rollback")
                    }
                }
            }
            if let graph = job.graphExecution {
                WorktreeIntegrationStepsView(steps: graph.steps)
                if job.phase == "awaiting_integration_acceptance", graph.steps.indices.contains(graph.index),
                   let workerSessionID=graph.steps[graph.index].rootLogicalSessionId {
                    ConversationIntegrationAcceptance(workerSessionID: workerSessionID, api: hierarchyAPI,
                       openParent: { openConflictSession(sessionId: $0, workerSessionId: workerSessionID) }, localize: L10n) { status in
                        Button(L10n("继续合并到主分支")) { Task { await client.retryJob() } }
                            .buttonStyle(.corptieAction)
                            .disabled(status?.mayPromote != true || client.isMutating)
                    }
                }
            }
            if job.status == "cancellation_requested" {
                Text(L10n("Cancellation requested. Corptie is stopping at the next safe boundary; repository changes are preserved."))
                    .font(.caption)
                    .foregroundStyle(.orange)
            } else if job.isActive {
                Text(L10n("This Project merge is active. You can leave it running, or cancel it safely with the Cancel button above."))
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            if job.plan.operationType == "sync" && job.status == "running" {
                syncExecutionProgress(job)
            } else if let current = job.currentWorktreeId,
               let item = job.plan.items.first(where: { $0.worktreeId == current }) {
                Text(item.branchName ?? item.path).font(.caption).foregroundStyle(.secondary)
            }
            if let residue = job.commitPolicyResidue {
                Text(L10nFormat(
                    "A previous Markdown decision left %d uncommitted Ignore change(s). Resolve each file before integration continues.",
                    residue.paths.count
                ))
                .font(.caption)
                .foregroundStyle(.orange)
            } else if job.isWaitingForCommitPolicyDecision, let blocker = job.commitPolicyBlocker {
                Text(L10nFormat(
                    "Document commit needs confirmation · %d file(s). Choose how to handle them before integration continues.",
                    blocker.files.count
                ))
                .font(.caption)
                .foregroundStyle(.orange)
            } else if job.requiresPlanRegeneration {
                Text(localizedIntegrationRecovery(job))
                    .font(.caption)
                    .foregroundStyle(.orange)
            } else if job.isStartingConflictAgent {
                Text(L10n("Corptie is starting the conflict Session in the preserved Integration Worktree. The merge will be marked as running only after its first instruction is durably accepted."))
                    .font(.caption)
                    .foregroundStyle(.orange)
            } else if job.status == "completed", let automation = job.conflictAutomation, automation.workerSessionId != nil {
                Text(automation.cleanup?.statusTitle ?? "已合入，等待回收")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .textSelection(.enabled)
            } else if job.status != "canceled", job.conflictAutomation?.status == "blocked" {
                blockedConflictAutomation(job)
            } else if let resolution = job.currentConflictResolution {
                conflictAgentProgress(job: job, resolution: resolution)
                if job.phase == "failed", let error = job.error {
                    Text(L10nFormat(
                        "Corptie could not confirm the merge. %@ Review the target branch and resolution, then revalidate and continue.",
                        error
                    ))
                    .font(.caption)
                    .foregroundStyle(.red)
                    .textSelection(.enabled)
                } else {
                    Text(resolution.status == "ready"
                        ? L10n("Corptie is checking the target branch and will continue the merge automatically.")
                        : (resolution.status == "failed"
                            ? L10n("The Session stopped before the merge was confirmed. Open the Session to review its progress or resume.")
                            : L10nFormat(
                                "Session %@ is resolving conflicts in %@. Corptie will check the merged commits and continue automatically.",
                                resolution.agentName ?? L10n("BOT"),
                                resolution.workspace.branchName ?? resolution.workspace.path
                            )))
                    .font(.caption)
                    .foregroundStyle(.orange)
                }
            } else if job.hasMergeConflict, let item = currentConflictItem(job) {
                Text(L10nFormat(
                    "Resolve the conflicts in main (%@), stage the resolved files, then choose Retry after Manual Resolution. Conflicts: %@",
                    job.plan.executionPath ?? job.plan.mainPath,
                    item.conflictFiles.isEmpty ? "—" : item.conflictFiles.joined(separator: ", ")
                ))
                .font(.caption)
                .foregroundStyle(.orange)
                .textSelection(.enabled)
            } else if let blocker = job.integrationPostconditionBlocker {
                Text(L10n("The previous merge recorded these local changes. Retry to verify the current Git operation and merge result."))
                    .font(.caption)
                    .foregroundStyle(.orange)
                ForEach(blocker.changedFiles, id: \.self) { path in
                    Text(path)
                        .font(.caption.monospaced())
                        .foregroundStyle(.secondary)
                        .textSelection(.enabled)
                }
            } else if let blocker = job.stagedTreeBlocker {
                stagedTreeBlockerDetails(blocker)
            } else if let error = job.error, job.errorSummary != error {
                Text(error).font(.caption).foregroundStyle(.red)
            }
            if let diagnostic = job.diagnosticText ?? job.error {
                WorktreeErrorDetailsView(diagnostic, summary: job.errorSummary, showSummary: job.conflictAutomation?.status != "blocked", localize: L10n)
            }
            if job.status == "completed" {
                if let evidence = job.completionEvidence {
                    Text("\(evidence.branchName ?? "main") @ \(evidence.mainHead)\n\(evidence.verifiedAt)")
                        .font(.caption.monospaced()).textSelection(.enabled)
                }
                Text(job.plan.orchestration != nil ? L10nFormat("Merged into %@.", job.completionEvidence?.branchName ?? job.plan.targetBranchName ?? "—") : L10n("Integration plan completed. All planned Worktrees reached a final state."))
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.green)
                Text(finalWorktreeStatuses(job))
                    .font(.caption.monospaced())
                    .foregroundStyle(.secondary)
                    .textSelection(.enabled)
            }
        }
        .padding(10)
        .background((job.status == "paused" ? Color.orange : Color.primary).opacity(0.06), in: RoundedRectangle(cornerRadius: 8))
        .accessibilityIdentifier("worktree.integration.progress")
    }

    private func syncExecutionProgress(_ job: WorktreeIntegrationJob) -> some View {
        let active = job.plan.items.filter { !$0.isMain && ["running", "conflict", "failed"].contains($0.mergeStatus) }
        let runningCount = active.filter { $0.mergeStatus == "running" }.count
        return VStack(alignment: .leading, spacing: 4) {
            Text(L10nFormat("Synchronizing %d Worktree(s)", runningCount))
                .font(.caption)
                .foregroundStyle(.secondary)
            ForEach(active, id: \.worktreeId) { item in
                HStack(alignment: .top, spacing: 6) {
                    Image(systemName: item.mergeStatus == "running" ? "arrow.triangle.2.circlepath" : "exclamationmark.circle")
                    Text(item.branchName ?? item.path)
                        .lineLimit(1)
                        .truncationMode(.middle)
                    if let error = item.error {
                        WorktreeErrorDetailsView(error, localize: L10n)
                    }
                }
                .font(.caption)
                .foregroundStyle(item.mergeStatus == "running" ? Color.secondary : Color.orange)
            }
        }
        .accessibilityIdentifier("worktree.sync.execution-progress")
    }

    @ViewBuilder
    private func stagedTreeBlockerDetails(_ blocker: WorktreeStagedTreeBlocker) -> some View {
        Text(L10n("Git rejected unsafe paths in the pending commit. Correct the listed paths in this Worktree, then revalidate and continue."))
            .font(.caption)
            .foregroundStyle(.orange)
        ForEach(blocker.violations) { violation in
            VStack(alignment: .leading, spacing: 2) {
                Text(violation.path)
                    .font(.caption.monospaced())
                    .textSelection(.enabled)
                Text(localizedStagedTreeViolation(violation))
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .textSelection(.enabled)
            }
        }
    }

    private func localizedStagedTreeViolation(_ violation: WorktreeStagedTreeViolation) -> String {
        switch violation.code {
        case "CORPTIE_INTERNAL_PATH_STAGED":
            return L10n("Corptie internal state must not be tracked by Git.")
        case "UNDECLARED_GITLINK":
            return L10n("Nested Git repository is not declared as a submodule.")
        case "SYMLINK_ESCAPES_REPOSITORY":
            if let target = violation.target, !target.isEmpty {
                return L10nFormat("Symbolic link points outside the repository: %@", target)
            }
            return L10n("Symbolic link points outside the repository.")
        default:
            return violation.code
        }
    }

    @ViewBuilder
    private func conflictAgentProgress(
        job: WorktreeIntegrationJob,
        resolution: WorktreeConflictResolution
    ) -> some View {
        HStack(spacing: 7) {
            if resolution.status == "running" {
                ProgressView().controlSize(.small)
                Text(L10n("BOT is resolving conflicts…"))
            } else if resolution.status == "ready" {
                Image(systemName: "checkmark.circle.fill").foregroundStyle(.green)
                Text(job.phase == "failed"
                    ? L10n("BOT finished; automatic validation needs attention")
                    : L10n("Session resolved the conflicts; validating and continuing automatically…"))
            } else {
                Image(systemName: "exclamationmark.circle.fill").foregroundStyle(.red)
                Text(L10n("BOT stopped before resolving the conflicts"))
            }
        }
        .font(.caption.weight(.semibold))
        .accessibilityIdentifier("worktree.integrate.conflict-agent-progress")
    }

    private func currentConflictItem(_ job: WorktreeIntegrationJob) -> WorktreeIntegrationItem? {
        job.plan.items.first { $0.worktreeId == job.currentWorktreeId && $0.mergeStatus == "conflict" }
    }

    private func conflictSessionButton(_ job: WorktreeIntegrationJob, sessionId: String, workerSessionId: String?,
                                       identifier: String) -> some View {
        let decision = job.pendingConflictDecision(for: sessionId)
        return Button(L10n("View Resolution Session")) {
            openConflictSession(sessionId: sessionId, workerSessionId: workerSessionId)
        }.buttonStyle(.corptieAction)
        .overlay(alignment: .topTrailing) {
            if decision != nil {
                Circle()
                    .fill(Color.red)
                    .frame(width: 7, height: 7)
                    .offset(x: 2, y: -2)
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
            }
        }
        .accessibilityHint(decision == nil ? "" : L10n("This conflict session needs your input."))
        .accessibilityIdentifier(identifier)
    }

    private func openConflictSession(sessionId: String, workerSessionId: String?) {
        router.openWorktreeSession(sessionId, worker: workerSessionId, scope: client.remote?.workspaceScope)
    }

    private func manualConflictRetryButton() -> some View {
        Button(L10n("Retry after Manual Resolution")) { Task { await client.retryJob() } }
            .buttonStyle(.corptieAction)
            .disabled(client.isMutating)
            .accessibilityIdentifier("worktree.integrate.retry-manual-conflict")
    }

    private func agentConflictRetryButton() -> some View {
        Button(L10n("Restart Resolution Session")) {
            Task { await client.resolveConflictWithAgent() }
        }
        .buttonStyle(.corptieAction)
        .disabled(client.isMutating)
        .accessibilityIdentifier("worktree.integrate.retry-agent-conflicts")
    }

    @ViewBuilder
    private func blockedConflictAutomation(_ job: WorktreeIntegrationJob) -> some View {
        if let automation = job.conflictAutomation,
           let worktreeId = automation.blockedWorktreeId,
           let item = job.plan.items.first(where: { $0.worktreeId == worktreeId }) {
            Text(L10nFormat("Automatic conflict resolution is blocked at %@.", "\(item.branchName ?? item.path) → \(job.plan.targetBranchName ?? job.plan.mainPath)"))
                .font(.caption.weight(.semibold))
                .foregroundStyle(.red)
            Text(L10nFormat(
                "Conflicting files: %@",
                automation.conflictFiles.isEmpty ? "—" : automation.conflictFiles.joined(separator: ", ")
            ))
            .font(.caption)
            .textSelection(.enabled)
            Text(automation.failureCode == "TASK_OUTSIDE_WORK" && automation.sessionId == nil
                ? L10n("The conflict Session could not start. Restart it to continue with this Project’s chat.")
                : automation.failureReason ?? job.error ?? L10n("The conflict could not be resolved automatically."))
                .font(.caption)
                .foregroundStyle(.red)
                .textSelection(.enabled)
            Text(L10n("The Integration Worktree, conflict files, and completed merge progress were preserved. Restart the BOT, inspect the failed Session, continue manually, or cancel safely."))
                .font(.caption)
                .foregroundStyle(.secondary)
        }
    }

    private func finalWorktreeStatuses(_ job: WorktreeIntegrationJob) -> String {
        job.plan.items
            .filter { !$0.isMain }
            .map { "\($0.branchName ?? $0.path): \(localizedIntegrationStatus($0.mergeStatus))" }
            .joined(separator: "  ·  ")
    }

    @ViewBuilder private var operationFeedback: some View {
        if let message = client.operationNotice {
            WorktreeOperationFeedbackView(title: L10n(client.operationNoticeTitle), message: message, onClose: client.dismissOperationNotice)
        }
    }

    private func localBranchRow(_ branch: ManagedLocalBranch) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 10) {
                Image(systemName: "arrow.triangle.branch").foregroundStyle(CorptiePalette.mutedText).frame(width: 16)
                Text(verbatim: branch.name).foregroundStyle(CorptiePalette.primaryText).font(WorkbenchTypography.font(for: .navigation).weight(.medium))
                    .lineLimit(1).truncationMode(.middle).help(branch.name)
                Spacer(minLength: 0)
                if let relation = branch.mainComparison {
                    Text("↑\(relation.ahead) ↓\(relation.behind) · \(relation.target)")
                        .font(WorkbenchTypography.font(for: .conversationMetadata))
                        .monospacedDigit().foregroundStyle(CorptiePalette.mutedText).lineLimit(1)
                }
            }
            if layoutMode != .compact || !shortList {
                Text(branch.upstream != nil ? branch.upstreamSummary : L10n("Not checked out"))
                    .font(WorkbenchTypography.font(for: .conversationMetadata)).foregroundStyle(CorptiePalette.mutedText)
                    .lineLimit(1).padding(.leading, 26)
            }
        }
        .padding(.leading, 22).frame(minHeight: layoutMode == .compact ? (shortList ? 28 : 44) : 54)
        .listRowInsets(EdgeInsets(top: 4, leading: 4, bottom: 4, trailing: 10))
    }

    private func worktreeRows(_ trees: ArraySlice<ManagedWorktree>, merged: Bool) -> some View {
        ForEach(trees) { worktree in
            HStack(spacing: 8) {
                if isBatchSelecting {
                    Button {
                        toggleBatchSelection(worktree)
                    } label: {
                        Image(systemName: selectedWorktreeIds.contains(worktree.worktreeId)
                            ? "checkmark.square.fill" : "square")
                            .foregroundStyle(selectedWorktreeIds.contains(worktree.worktreeId)
                                ? CorptiePalette.primaryText : CorptiePalette.mutedText)
                    }
                    .buttonStyle(.corptieInline)
                    .disabled(!isBatchEligible(worktree) || !projection.matches.contains(worktree.worktreeId))
                    .help(batchEligibilityExplanation(worktree))
                    .accessibilityLabel(L10nFormat(
                        "%@ %@",
                        selectedWorktreeIds.contains(worktree.worktreeId) ? L10n("Deselect") : L10n("Select"),
                        worktree.branchName ?? worktree.path
                    ))
                }
                worktreeRow(worktree, merged: merged)
            }
            .contentShape(Rectangle())
            .listRowInsets(EdgeInsets(top: 4, leading: 4, bottom: 4, trailing: 10))
            .listRowSeparator(worktree.isMaintenanceRoot ? .visible : .hidden, edges: .bottom)
            .id(worktree.worktreeId)
            .tag(worktree.worktreeId)
            .accessibilityIdentifier("worktree.item.\(worktree.worktreeId)")
            .contextMenu { deleteAction(worktree) }
        }
    }

    private func worktreeRow(_ worktree: ManagedWorktree, merged: Bool) -> some View {
        let selected = selectedBranchName == nil && client.selection.worktreeId == worktree.id
        let title = worktree.branchName ?? L10n("Detached HEAD")
        let showPath = worktree.isDetached || worktree.availability != "available"
        let singleLine = (layoutMode == .compact && shortList)
            || (worktree.isMaintenanceRoot && worktree.associations.isEmpty && !showPath)
        return HStack(spacing: 0) {
            if worktree.hierarchy?.role == "parent" {
                let expanded = expandedHierarchyWorktrees.contains(worktree.id) || (projection.isFiltering && projection.parentIDs.contains(worktree.id))
                Button {
                    if !expandedHierarchyWorktrees.insert(worktree.id).inserted {
                        expandedHierarchyWorktrees.remove(worktree.id)
                    }
                } label: {
                    Image(systemName: expanded ? "chevron.down" : "chevron.right").foregroundStyle(CorptiePalette.secondaryText)
                        .font(.caption.weight(.semibold)).frame(width: 18, height: 26)
                }
                .buttonStyle(.corptieInline)
                .accessibilityLabel(L10n(expanded ? "Collapse child branches" : "展开子分支"))
                .disabled(projection.isFiltering && projection.parentIDs.contains(worktree.id))
            } else {
                Color.clear.frame(width: 18, height: 1)
            }
            VStack(alignment: .leading, spacing: 5) {
                HStack(spacing: 10) {
                    Image(systemName: worktree.isMaintenanceRoot ? "house" : "arrow.triangle.branch")
                        .foregroundStyle(CorptiePalette.mutedText).frame(width: 16)
                    Text(verbatim: title).foregroundStyle(CorptiePalette.primaryText)
                        .font(selected || worktree.isMaintenanceRoot
                              ? WorkbenchTypography.font(for: .conversationTitle).weight(selected ? .semibold : .medium)
                              : WorkbenchTypography.font(for: .navigation).weight(.medium))
                        .lineLimit(1).truncationMode(.middle).help(title)
                    Spacer(minLength: 0)
                    worktreeStateControl(worktree, merged: merged)
                        .font(WorkbenchTypography.font(for: .conversationMetadata))
                        .lineLimit(1).layoutPriority(1)
                }
                if !singleLine {
                    rowSubtitle(worktree, showPath: showPath)
                        .font(WorkbenchTypography.font(for: .conversationMetadata))
                        .foregroundStyle(CorptiePalette.mutedText)
                        .lineLimit(1).padding(.leading, 26)
                }
            }
        }
        .padding(.leading, worktree.hierarchy?.role == "child" ? 16 : 0)
        .frame(minHeight: layoutMode == .compact ? (shortList ? 28 : 44) : (singleLine ? 42 : 54))
    }

    @ViewBuilder
    private func rowSubtitle(_ tree: ManagedWorktree, showPath: Bool) -> some View {
        if showPath {
            Text(verbatim: tree.path).truncationMode(.middle).help(tree.path)
        } else if let name = WorktreePresentationPolicy.sessionTitle(tree) {
            if let id = tree.associations.first?.sessionId {
                Button { router.openWorktreeSession(id, scope: client.remote?.workspaceScope) } label: {
                    Text(verbatim: name).truncationMode(.tail)
                }.buttonStyle(.corptieInline).help(name)
            } else {
                Text(verbatim: name).help(name)
            }
        } else if tree.associations.contains(where: { $0.sessionId != nil }) {
            Menu(L10nFormat("%d linked sessions", tree.associations.count)) {
                WorktreeSessionLinks(associations: tree.associations)
            }.corptieMenuStyle().fixedSize()
        } else if let name = tree.branchName, let upstream = branchesByName[name]?.upstream {
            Text(verbatim: upstream).truncationMode(.middle).help(upstream)
        } else {
            Text(verbatim: tree.path).truncationMode(.middle).help(tree.path)
        }
    }

    private var branchListHeader: some View {
        WorktreeColumnHeader(sidebar: sidebar) {
            if !isBatchSelecting {
                if sidebar.requestedCollapse || layoutMode == .compact {
                    repositoryPicker.layoutPriority(1)
                }
                if !sidebar.requestedCollapse || layoutMode == .compact {
                    Text(L10n("Branches and Worktrees")).foregroundStyle(CorptiePalette.primaryText)
                        .accessibilityAddTraits(.isHeader)
                }
            }
            if let inventory = client.detail?.inventory {
                batchSelectionHeader(inventory)
            } else {
                Spacer()
            }
            if client.isLoading { ProgressView().controlSize(.small) }
            Button { Task { await client.refreshSelected() } } label: {
                Image(systemName: "arrow.clockwise").foregroundStyle(CorptiePalette.secondaryText).frame(width: 24, height: 26)
            }
            .buttonStyle(.corptieInline)
            .disabled(!isBackendOnline)
            .help(L10n("Refresh")).accessibilityLabel(L10n("Refresh"))
            .accessibilityIdentifier("worktree.list.refresh")
        }
    }

    private func detailSection<Content: View>(_ title: String, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(title).font(.headline)
            content()
        }
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func detailPair(_ label: String, _ value: String, monospaced: Bool = false) -> some View {
        HStack(alignment: .firstTextBaseline) {
            Text(label).foregroundStyle(.secondary)
            Spacer()
            Text(value).font(monospaced ? .caption.monospaced() : .callout).textSelection(.enabled)
        }
    }

    private func statusBadge(_ text: String, color: Color) -> some View {
        WorktreeStatusBadge(text, color: color).font(WorkbenchTypography.font(for: .conversationMetadata))
    }

    @ViewBuilder
    private func worktreeStateControl(_ worktree: ManagedWorktree, merged: Bool) -> some View {
        if !isBackendOnline || worktree.isDetached || (worktree.isMaintenanceRoot && worktree.dirty != true) {
            rowStatus(worktree, merged: merged)
        } else {
            Button { operationChoice = nil; pendingOperation = worktree } label: {
                rowStatus(worktree, merged: merged)
            }
            .buttonStyle(.corptieShaped)
            .help(L10n("Open Worktree operations"))
            .disabled(client.isMutating || worktree.availability != "available" || worktree.operationState != nil)
            .accessibilityIdentifier("worktree.operation.\(worktree.worktreeId)")
        }
    }

    @ViewBuilder
    private func rowStatus(_ worktree: ManagedWorktree, merged: Bool) -> some View {
        let state = WorktreePresentationPolicy.localState(worktree)
        if worktree.isStaleRegistration {
            statusBadge(L10n("Stale registration"), color: .orange)
        } else if worktree.availability != "available" || !worktree.conflictFiles.isEmpty ||
                    worktree.operationState != nil || worktree.isLocked || worktree.dirty == nil {
            statusBadge(state.title, color: state.color)
        } else if worktree.dirty == true {
            let count = worktree.changedFiles.count
            Label(count == 0 ? state.title : L10nFormat("%d files", count), systemImage: "pencil")
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(CorptiePalette.amber)
                .padding(.horizontal, 8).padding(.vertical, 3)
                .background(.orange.opacity(0.12), in: Capsule())
        } else if worktree.isMaintenanceRoot {
            Text(L10n("维护分支")).foregroundStyle(CorptiePalette.mutedText)
        } else if merged, client.detail?.inventory.mainBranch != nil, let behind = worktree.behindMain {
            Text(L10nFormat("%d commits", behind)).monospacedDigit().foregroundStyle(CorptiePalette.mutedText)
        } else if worktree.pendingIntegration {
            Text(L10n("Pending merge")).foregroundStyle(CorptiePalette.mutedText)
        } else if worktree.mergedIntoMain == true {
            Text(L10n("Merged")).foregroundStyle(CorptiePalette.mutedText)
        } else if worktree.synchronizedWithMain == true {
            Text(L10n("Synchronized")).foregroundStyle(CorptiePalette.mutedText)
        } else {
            Text(L10n("Pending merge")).foregroundStyle(CorptiePalette.mutedText)
        }
    }

    @ViewBuilder
    private func developmentServiceSection(_ status: RepositoryDevelopmentServiceStatus) -> some View {
        detailSection(L10n("Repository Development Service")) {
            HStack {
                Label(serviceLabel(status.service), systemImage: "server.rack")
                    .foregroundStyle(serviceColor(status.service))
                    .fontWeight(.semibold)
                Spacer()
                if status.service.running == true {
                    Button(L10n("Rebuild and Restart")) {
                        Task { await client.runDevelopmentServiceAction("restart") }
                    }
                    .buttonStyle(.corptieAction)
                    Button(L10n("Stop")) {
                        Task { await client.runDevelopmentServiceAction("stop") }
                    }
                    .buttonStyle(.corptieAction)
                } else {
                    Button(L10n("Build and Start")) {
                        Task { await client.runDevelopmentServiceAction("start") }
                    }
                    .buttonStyle(.corptieAction)
                }
            }
            .disabled(client.isMutating)

            if status.toolset.configured, !status.toolset.profiles.isEmpty {
                CorptiePicker(L10n("Service profile"), selection: Binding(
                    get: { status.toolset.selectedProfile },
                    set: { profileId in
                        Task { await client.runDevelopmentServiceAction("profile", profileId: profileId) }
                    }
                )) {
                    ForEach(status.toolset.profiles) { profile in
                        Text(profile.label).tag(profile.id)
                    }
                }
                .disabled(client.isMutating)
            } else {
                Button(status.toolset.requiresUpdate ? L10n("Update Corptie Scripts Tools Set") : L10n("Initialize Toolset")) {
                    Task {
                        await client.runDevelopmentServiceAction(status.toolset.requiresUpdate ? "update" : "initialize")
                    }
                }
                .buttonStyle(.corptieAction)
                .disabled(client.isMutating)
            }
        }
    }

    private func serviceLabel(_ service: RepositoryServiceStatus) -> String {
        switch service.freshness {
        case "current": L10n("Running main latest")
        case "stale": L10n("Restart required")
        case "configurationMismatch": L10n("Service profile mismatch")
        case "unverifiedBuild": L10n("Build version unverified")
        case "toolsetUpdateRequired": L10n("Toolset update required")
        case "unhealthy": L10n("Service unhealthy")
        case "stopped": L10n("Stopped")
        default: L10n("Version unknown")
        }
    }

    private func serviceColor(_ service: RepositoryServiceStatus) -> Color {
        switch service.freshness {
        case "current": .green
        case "stopped": .secondary
        case "stale", "configurationMismatch", "unverifiedBuild", "toolsetUpdateRequired", "unhealthy": .orange
        default: .secondary
        }
    }
}

private struct CompletedWorktreeJobView: View {
    let job: WorktreeIntegrationJob
    @AppStorage private var isDismissed: Bool
    @State private var isExpanded = false

    init(job: WorktreeIntegrationJob) {
        self.job = job
        _isDismissed = AppStorage(
            wrappedValue: false,
            "worktree.completed.dismissed.\(job.repositoryId).\(job.id)",
            store: CorptieAppEnvironment.userDefaults
        )
    }

    var body: some View {
        if !isDismissed {
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    DisclosureGroup(isExpanded: $isExpanded) {
                        EmptyView()
                    } label: {
                        Label(L10n("Completed"), systemImage: "checkmark.circle")
                        Text("\(job.progress.completed)/\(job.progress.total)")
                            .monospacedDigit()
                    }
                    Button { isDismissed = true } label: {
                        Image(systemName: "xmark")
                    }
                    .buttonStyle(.corptieInline)
                    .accessibilityLabel(L10n("Close"))
                }
                if isExpanded {
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 8) {
                            ForEach(job.plan.items, id: \.worktreeId) { item in
                                VStack(alignment: .leading, spacing: 3) {
                                    Text(item.branchName ?? item.path)
                                        .fontWeight(.medium)
                                    WorktreeSessionLinks(associations: item.associations)
                                    Text("\(L10n("Commit")): \(localizedIntegrationStatus(item.commitStatus)) · \(L10n("Merge")): \(localizedIntegrationStatus(item.mergeStatus))")
                                        .foregroundStyle(.secondary)
                                    if let error = item.error {
                                        Text(error).foregroundStyle(.red)
                                    }
                                }
                                .textSelection(.enabled)
                            }
                        }
                    }
                    .frame(maxHeight: 180)
                    .fixedSize(horizontal: false, vertical: true)
                }
            }
            .font(.caption)
            .padding(10)
        }
    }
}

private struct WorktreeListScrollRequest: Equatable {
    let id = UUID()
    let worktreeId: String
}

private struct IndividualWorktreeOperationView: View {
    let worktree: ManagedWorktree
    @ObservedObject var client: WorktreeManagementClient
    let reviewHierarchySync: () -> Void
    let onClose: () -> Void

    @State private var action: IndividualWorktreeAction
    @State private var preparation: IndividualWorktreeOperationPreparation?
    @State private var commitMessage = ""
    @State private var privateFilesDecision: String?
    @State private var neverRemindPrivateFiles = false
    @State private var isPreparing = true
    @State private var isAutoFilling = false
    @State private var markdownDecisions: [String: WorktreeCommitPolicyAction] = [:]
    @State private var artifactProjectId: String?
    @State private var submissionError: String?
    @State private var requiresReview = false

    init(
        worktree: ManagedWorktree,
        client: WorktreeManagementClient,
        initialAction: IndividualWorktreeAction?,
        reviewHierarchySync: @escaping () -> Void,
        onClose: @escaping () -> Void
    ) {
        self.worktree = worktree
        self.client = client
        self.onClose = onClose
        self.reviewHierarchySync = reviewHierarchySync
        _action = State(initialValue: initialAction ?? (worktree.dirty == true || worktree.isMaintenanceRoot ? .commit : .sync))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            VStack(alignment: .leading, spacing: 4) {
                Text(L10n(worktree.isMaintenanceRoot ? "Commit Changes" : "Worktree Operations"))
                    .font(.title3.weight(.semibold))
                Text(worktree.branchName ?? L10n("Detached HEAD"))
                    .font(.caption.monospaced())
                    .foregroundStyle(.secondary)
                Text(worktree.path).font(.caption).foregroundStyle(.secondary).lineLimit(1)
            }

            if !worktree.isMaintenanceRoot {
                CorptiePicker(L10n("Action"), selection: $action) {
                    if worktree.dirty == true { Text(L10n("Commit Changes")).tag(IndividualWorktreeAction.commit) }
                    if let hierarchy = worktree.hierarchy {
                        Text(L10nFormat("从 %@ 同步到当前分支", hierarchy.comparison.branchName ?? "—"))
                            .tag(IndividualWorktreeAction.sync)
                    } else {
                        Text(L10nFormat("Sync from %@", client.detail?.inventory.mainBranch ?? L10n("维护分支"))).tag(IndividualWorktreeAction.sync)
                        Text(L10nFormat("Merge into %@", client.detail?.inventory.mainBranch ?? L10n("维护分支"))).tag(IndividualWorktreeAction.merge)
                            .disabled(mergeIsUnnecessary)
                    }
                    Text(L10n("Restart service")).tag(IndividualWorktreeAction.restart)
                }.disabled(client.isMutating)
            }
            if action == .sync {
                Text(worktree.hierarchy != nil ? L10n("Review Synchronization Plan")
                    : L10nFormat("Merge %@ into %@.", client.detail?.inventory.mainBranch ?? "—", worktree.branchName ?? worktree.path))
                    .foregroundStyle(.secondary)
            }
            if needsCommitPreparation {
                VStack(alignment: .leading, spacing: 8) {
                    HStack {
                        Text(L10n("Commit message")).font(.headline)
                        Spacer()
                        Button {
                            autoFillCommitMessage()
                        } label: {
                            if isAutoFilling {
                                HStack(spacing: 6) {
                                    ProgressView().controlSize(.small)
                                    Text(L10n("Generating…"))
                                }
                            } else {
                                Label(L10n("Auto Fill"), systemImage: "wand.and.stars")
                            }
                        }
                        .buttonStyle(.corptieAction)
                        .disabled(isAutoFilling || isPreparing)
                        .accessibilityIdentifier("worktree.operation.auto-fill-commit-message")
                    }
                    TextField(L10n("Enter a commit message"), text: $commitMessage)
                        .corptieTextField()
                        .font(.body.monospaced())
                    Text(L10n("Enter your own message, or choose Auto Fill to generate one."))
                        .font(.caption)
                        .foregroundStyle(.secondary)

                    if isPreparing {
                        HStack(spacing: 6) {
                            ProgressView().controlSize(.small)
                            Text(L10n("Checking protected-file rules…"))
                        }
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    } else if let protection = preparation?.protection,
                              protection.requiresDecision {
                        Label(L10n("Protected local files were detected."), systemImage: "exclamationmark.shield.fill")
                            .foregroundStyle(.orange)
                        if let directory = protection.ignoreDirectory {
                            DisclosureGroup(L10nFormat("/%@/ · %d matching paths", directory, protection.protectedPaths.count)) {
                                ForEach(protection.protectedPaths, id: \.self) { path in
                                    Text(path).font(.caption.monospaced()).textSelection(.enabled)
                                }
                            }
                        } else {
                            ForEach(protection.protectedPaths, id: \.self) { path in
                                Text(path).font(.caption.monospaced()).textSelection(.enabled)
                            }
                        }
                        CorptiePicker(L10n("Handle protected files"), selection: $privateFilesDecision) {
                            Text(L10n("Choose…")).tag(String?.none)
                            if let directory = protection.ignoreDirectory {
                                Text(L10nFormat("Ignore /%@/ including future files", directory))
                                    .tag(String?.some("ignore_directory:" + directory))
                                Text(L10n("Ignore only the listed paths")).tag(String?.some("ignore_listed"))
                            } else {
                                Text(L10n("Add matching paths to .gitignore")).tag(String?.some("ignore"))
                            }
                            Text(L10n("Include files in this commit")).tag(String?.some("include"))
                        }
                        Toggle(L10n("Do not remind me again for this repository"), isOn: $neverRemindPrivateFiles)
                    }
                }
            }

            if action == .commit, let blocker = preparation?.commitPolicyBlocker, !blocker.files.isEmpty {
                Text(L10n("Document commit needs confirmation")).font(.headline)
                WorktreeCommitPolicyFileList(files: blocker.files, decisions: $markdownDecisions, isMutating: client.isMutating)
                if let owners = blocker.artifactOwners, owners.count > 1 {
                    CorptiePicker(L10n("Artifact Project"), selection: $artifactProjectId) {
                        Text(L10n("Choose…")).tag(String?.none)
                        ForEach(owners) { owner in Text(owner.title).tag(Optional(owner.projectId)) }
                    }
                } else if blocker.artifactOwners?.isEmpty == true {
                    Text(L10n("No Project owns this repository. Artifact conversion and tracking approval are unavailable."))
                        .font(.caption).foregroundStyle(.secondary)
                }
                Text(L10n("Delete removes the local file. Convert saves an Artifact before removing it. Allow Git Tracking authorizes only this exact file version."))
                    .font(.caption).foregroundStyle(.secondary)
            }
            if let error = submissionError {
                Text(error).font(.caption).foregroundStyle(.red).textSelection(.enabled)
                if needsCommitPreparation && (requiresReview || preparation == nil) {
                    Button(L10n("Review Latest Changes")) { Task { await reloadPreparation() } }
                        .buttonStyle(.corptieAction)
                        .disabled(client.isMutating || isPreparing)
                }
            }
            Text(L10n(action == .commit ? "This commits all current changes in this Worktree. No remote push is performed." : "This operation runs locally."))
                .font(.caption)
                .foregroundStyle(.secondary)

            Spacer()
            HStack {
                Button(L10n("Close"), action: onClose).buttonStyle(.corptieInline)
                    .keyboardShortcut(.cancelAction).disabled(client.isMutating)
                Spacer()
                Button(L10n(client.isMutating ? "Processing…" : action == .commit ? (preparation?.commitPolicyBlocker == nil ? "Commit Changes" : "Handle Files and Commit") : "Execute")) {
                    executeOperation()
                }
                .buttonStyle(.corptiePrimary)
                .keyboardShortcut(.defaultAction)
                .disabled(!canExecute)
                .accessibilityIdentifier("worktree.operation.execute")
            }
        }
        .padding(20)
        .frame(width: preparation?.commitPolicyBlocker == nil ? 480 : 680, height: preparation?.commitPolicyBlocker == nil ? (worktree.dirty == true ? 520 : 370) : 760)
        .interactiveDismissDisabled(client.isMutating)
        .task(id: action) {
            submissionError = nil
            if needsCommitPreparation { await reloadPreparation() }
        }
    }

    private var needsCommitPreparation: Bool {
        worktree.dirty == true && (action == .commit || action == .merge)
    }

    private var mergeIsUnnecessary: Bool {
        worktree.mergedIntoMain == true && worktree.dirty != true
    }

    private var canExecute: Bool {
        guard !client.isMutating, !isAutoFilling else { return false }
        if needsCommitPreparation, isPreparing || preparation == nil || requiresReview { return false }
        if action == .commit {
            guard worktree.dirty == true,
                  !commitMessage.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return false }
            if preparation?.protection?.requiresDecision == true, privateFilesDecision == nil { return false }
            if let blocker = preparation?.commitPolicyBlocker {
                guard blocker.files.allSatisfy({ file in
                    if file.appliedAction != nil { return true }
                    guard let action = markdownDecisions[file.path] else { return false }
                    return file.supportedActions.contains(action.rawValue)
                }) else { return false }
                let needsOwner = blocker.files.contains { ["artifact", "track"].contains($0.appliedAction ?? markdownDecisions[$0.path]?.rawValue ?? "") }
                if needsOwner, (blocker.artifactOwners?.count ?? 0) > 1, artifactProjectId == nil { return false }
            }
            return true
        }
        if let hierarchy = worktree.hierarchy {
            if action == .merge { return false }
            if action == .sync {
                let capability = hierarchy.role == "child" ? hierarchy.actions.syncFromParent : hierarchy.actions.syncFromMain
                return capability.available && !client.isPreparingPlan
            }
        }
        if action == .merge, mergeIsUnnecessary { return false }
        if worktree.dirty == true, action == .merge, commitMessage.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return false
        }
        if preparation?.protection?.requiresDecision == true, action == .merge, privateFilesDecision == nil {
            return false
        }
        return true
    }

    private func autoFillCommitMessage() {
        guard !isAutoFilling else { return }
        isAutoFilling = true
        Task {
            if let suggestion = await client.generateIndividualCommitMessage(for: worktree) {
                commitMessage = suggestion
            }
            isAutoFilling = false
        }
    }

    private func reloadPreparation() async {
        isPreparing = true
        privateFilesDecision = nil
        let previous = preparation?.commitPolicyBlocker
        preparation = await client.prepareIndividualOperation(for: worktree)
        submissionError = client.individualPreparationError
        requiresReview = preparation == nil
        if let files = preparation?.commitPolicyBlocker?.files {
            markdownDecisions = markdownDecisions.filter { path, _ in
                files.contains { file in file.path == path && previous?.files.first(where: { $0.path == path })?.contentHash == file.contentHash }
            }
        } else { markdownDecisions.removeAll() }
        isPreparing = false
    }

    private func executeOperation() {
        let selected = action
        if selected == .sync, worktree.hierarchy != nil {
            reviewHierarchySync()
            onClose()
            return
        }
        let message = commitMessage.isEmpty ? nil : commitMessage
        let protectedFilesDecision = privateFilesDecision
        let neverRemind = neverRemindPrivateFiles
        Task {
            if selected == .commit, let message {
                let decisions = Dictionary(uniqueKeysWithValues: (preparation?.commitPolicyBlocker?.files ?? []).compactMap { file in
                    (file.appliedAction.flatMap(WorktreeCommitPolicyAction.init(rawValue:)) ?? markdownDecisions[file.path]).map { (file.path, $0) }
                })
                let outcome = await client.commitWorktreeChanges(
                    worktree: worktree,
                    commitMessage: message,
                    privateFilesDecision: protectedFilesDecision,
                    neverRemindPrivateFiles: neverRemind,
                    reviewId: preparation?.reviewId,
                    decisions: decisions,
                    artifactProjectId: artifactProjectId
                )
                switch outcome {
                case .completed: onClose()
                case let .blocked(blocker, reviewId, message, needsReview):
                    preparation = IndividualWorktreeOperationPreparation(protection: preparation?.protection, reviewId: reviewId, commitPolicyBlocker: blocker)
                    submissionError = message; requiresReview = needsReview
                case let .failed(message, needsReview):
                    submissionError = message; requiresReview = needsReview
                }
            } else {
                if await client.executeIndividualOperation(
                    worktree: worktree,
                    action: selected,
                    commitMessage: message,
                    privateFilesDecision: protectedFilesDecision,
                    neverRemindPrivateFiles: neverRemind
                ) { onClose() } else { submissionError = client.errorMessage }
            }
        }
    }
}

private struct WorktreeDeletionBlockerPresentation: Identifiable {
    let id = UUID()
    let worktree: ManagedWorktree
    let blocker: ManagedWorktreeDeletionBlocker
}

private struct WorktreeCleanupRequest: Identifiable {
    let id = UUID()
    let repositoryID: String
    let worktrees: [ManagedWorktree]
}

enum WorktreeCleanupConfirmationLayout {
    static func preferredHeight(for worktreeCount: Int) -> CGFloat {
        min(560, max(340, 210 + CGFloat(worktreeCount) * 58))
    }
}

struct WorktreeCleanupConfirmationView: View {
    let worktrees: [ManagedWorktree]
    let onConfirm: () -> Void
    let onCancel: () -> Void
    private var registrationOnly: Bool { worktrees.first?.isStaleRegistration == true }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text(registrationOnly ? L10n("Clean stale registrations?") : L10nFormat("Clean up %d merged Worktrees?", worktrees.count))
                .font(.title2.weight(.semibold))
            Text(L10n(registrationOnly ? "Only the listed stale Git registrations will be removed. Local branches will be retained." : "Only these Worktrees, whose branches are merged into main and have no unfinished CorptieTask or active Session association, will be removed with their local branches:"))
                .font(.callout)
                .foregroundStyle(.secondary)

            ScrollView(.vertical) {
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(worktrees) { worktree in
                        VStack(alignment: .leading, spacing: 3) {
                            Text(worktree.branchName ?? L10n("Detached HEAD"))
                                .fontWeight(.medium)
                            WorktreeSessionLinks(associations: worktree.associations)
                            Text(worktree.path)
                                .font(.caption.monospaced())
                                .foregroundStyle(.secondary)
                                .textSelection(.enabled)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.vertical, 9)
                        Divider()
                    }
                }
            }
            .accessibilityIdentifier("worktree.cleanup.confirmation.list")
            .scrollIndicators(.automatic)

            HStack {
                Spacer()
                Button(L10n("Cancel"), action: onCancel).buttonStyle(.corptieInline)
                    .keyboardShortcut(.cancelAction)
                Button(L10n("Clean Up Worktrees"), role: .destructive, action: onConfirm)
                    .buttonStyle(.corptieAction)
                    .accessibilityIdentifier("worktree.cleanup.confirmation.confirm")
            }
        }
        .padding(24)
        .frame(
            width: 640,
            height: WorktreeCleanupConfirmationLayout.preferredHeight(for: worktrees.count)
        )
        .accessibilityIdentifier("worktree.cleanup.confirmation")
    }
}

private struct WorktreeOperationFeedbackView: View {
    let title: String
    let message: String
    let onClose: () -> Void

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: "checkmark.circle.fill")
                .foregroundStyle(.green)
            VStack(alignment: .leading, spacing: 3) {
                Text(title).font(.callout.weight(.semibold))
                Text(message)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .textSelection(.enabled)
            }
            Spacer(minLength: 8)
            Button(action: onClose) {
                Image(systemName: "xmark")
            }
            .buttonStyle(.corptieInline)
            .help(L10n("Close"))
        }
        .padding(12)
        .background(Color.green.opacity(0.08), in: RoundedRectangle(cornerRadius: 9))
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("worktree.passive-operation-feedback")
    }
}

private struct WorktreeCleanupResultView: View {
    let result: WorktreeCleanupResult
    let onClose: () -> Void
    @State private var isExpanded = false

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Image(systemName: result.counts.failed > 0 ? "exclamationmark.circle.fill" : "checkmark.circle.fill")
                    .foregroundStyle(result.counts.failed > 0 ? .red : .green)
                Text(L10n("Worktree Cleanup Results")).font(.callout.weight(.semibold))
                Spacer()
                Button(action: onClose) {
                    Image(systemName: "xmark")
                }
                .buttonStyle(.corptieInline)
                .help(L10n("Close"))
            }
            Text(L10nFormat(
                "Removed: %d   Skipped: %d   Failed: %d",
                result.counts.removed,
                result.counts.skipped,
                result.counts.failed
            ))
            .font(.caption.monospacedDigit())
            DisclosureGroup(L10n("Details"), isExpanded: $isExpanded) {
                LazyVStack(alignment: .leading, spacing: 12) {
                    resultSection(L10n("Removed"), entries: result.removed, color: .green)
                    resultSection(L10n("Skipped"), entries: result.skipped, color: .orange)
                    resultSection(L10n("Failed"), entries: result.failed, color: .red)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.top, 6)
            }
            .font(.caption)
        }
        .padding(12)
        .background(Color.secondary.opacity(0.07), in: RoundedRectangle(cornerRadius: 9))
        .accessibilityIdentifier("worktree.passive-cleanup-result")
    }

    @ViewBuilder
    private func resultSection(_ title: String, entries: [WorktreeDeletionResult], color: Color) -> some View {
        if !entries.isEmpty {
            VStack(alignment: .leading, spacing: 7) {
                Text("\(title) (\(entries.count))").font(.headline).foregroundStyle(color)
                ForEach(entries) { entry in
                    VStack(alignment: .leading, spacing: 2) {
                        Text(entry.branchName ?? entry.path).fontWeight(.medium)
                        Text(entry.path).font(.caption).foregroundStyle(.secondary).textSelection(.enabled)
                        if let reason = entry.reason {
                            Text(reason).font(.caption).foregroundStyle(color).textSelection(.enabled)
                        }
                    }
                }
            }
        }
    }
}

@MainActor
func localizedIntegrationStatus(_ value: String) -> String {
    switch value {
    case "available": L10n("Available")
    case "unavailable": L10n("Unavailable")
    case "awaiting_confirmation": L10n("Awaiting confirmation")
    case "queued": L10n("Queued")
    case "running": L10n("Running")
    case "paused": L10n("Paused")
    case "completed": L10n("Completed")
    case "failed": L10n("Failed")
    case "pending": L10n("Pending")
    case "not_needed": L10n("Not needed")
    case "recovered": L10n("Recovered")
    case "conflict": L10n("Conflict")
    case "skipped": L10n("Skipped")
    case "canceled": L10n("Canceled")
    case "cancellation_requested": L10n("Stopping")
    case "replanning": L10n("Generating a new plan")
    case "replanning_cleanup_failed": L10n("Could not restore main for re-preflight")
    case "cancellation_cleanup_failed": L10n("Could not finish canceling the Git operation")
    case "replanning_failed": L10n("Could not generate a new plan")
    default: value.replacingOccurrences(of: "_", with: " ")
    }
}

@MainActor
private func localizedDeletionBlocker(_ blocker: ManagedWorktreeDeletionBlocker) -> String {
    switch blocker.code {
    case "MAIN_WORKTREE": L10n("The main Worktree cannot be deleted.")
    case "WORKTREE_UNAVAILABLE": L10n("This Worktree is unavailable and cannot be removed safely.")
    case "WORKTREE_LOCKED": L10n("This Worktree is locked by another operation.")
    case "WORKTREE_PRUNABLE": L10n("This Worktree has invalid or prunable Git metadata.")
    case "GIT_OPERATION_IN_PROGRESS": L10n("A Git operation is already in progress in this Worktree.")
    case "UNRESOLVED_CONFLICTS": L10n("This Worktree contains unresolved conflicts.")
    case "UNCOMMITTED_CHANGES": L10n("This Worktree has uncommitted changes. Commit or discard them before deleting it.")
    case "NOT_MERGED_INTO_MAIN": L10n("This Worktree has commits that are not merged into main.")
    case "WORKTREE_BRANCH_AMBIGUOUS": L10n("The branch for this Worktree cannot be determined safely.")
    case "TASK_ASSOCIATED", "WORKTREE_IN_USE": blocker.reason
    default: blocker.reason
    }
}

@MainActor
private func localizedIntegrationPhase(_ value: String) -> String {
    switch value {
    case "preflight_complete": L10n("Preflight complete")
    case "validating": L10n("Validating")
    case "committing": L10n("Creating local commits")
    case "merging": L10n("Merging branches")
    case "rollback_stopping": L10n("正在停止后续合并")
    case "rollback_review": L10n("等待确认取消并回滚")
    case "rollback_running": L10n("正在回滚本轮合并")
    case "canceled_rolled_back": L10n("已取消并回滚，来源提交已保留")
    case "rebasing": L10n("Rebasing source Worktrees")
    case "preparing_convergence": L10n("Preparing isolated convergence Worktree")
    case "fast_forwarding": L10n("Publishing the unified commit")
    case "partial_completed": L10n("Partially completed")
    case "conflict": L10n("Waiting for conflict resolution")
    case "conflict_resolution_preparing": L10n("Preparing the BOT conflict workspace")
    case "conflict_resolution_running": L10n("BOT is resolving conflicts")
    case "conflict_resolution_resume_queued": L10n("Conflict resolved; continuing automatically")
    case "validating_resolution": L10n("Validating the Session result")
    case "retry_queued": L10n("Retry queued")
    case "recovery_queued": L10n("Recovery queued")
    case "recovery_required": L10n("Revalidate and Continue")
    case "awaiting_integration_acceptance": L10n("Waiting for Parent Acceptance")
    case "awaiting_session_idle": L10n("Waiting for Session messages to finish")
    case "step_queued", "step_running": L10n("Executing Integration Steps")
    case "plan_stale": L10n("Plan changed")
    case "stopping": L10n("Stopping at a safe boundary")
    case "replanning": L10n("Generating a new plan")
    case "canceled_conflict_preserved": L10n("Stopped; conflict preserved")
    case "completed": L10n("Completed")
    default: localizedIntegrationStatus(value)
    }
}

@MainActor
private func localizedIntegrationRecovery(_ job: WorktreeIntegrationJob) -> String {
    switch job.recovery?.kind {
    case "resolve_commit_policy": L10n("Choose an action for every blocked Markdown file, then continue.")
    case "repreflight": L10n("Repository state changed. Generate and review a fresh integration plan.")
    case "resolve_conflict_with_agent": L10n("Resolve the preserved conflict with a BOT or manually, then retry.")
    case "retry": L10n("The operation is paused and can be retried from its preserved state.")
    default: job.recovery?.message ?? L10n("The integration state changed. Generate a new merge plan.")
    }
}

@MainActor
private func localizedGitOperation(_ value: String) -> String {
    switch value {
    case "merge": L10n("Merge in progress")
    case "rebase": L10n("Rebase in progress")
    case "cherry_pick", "cherry-pick": L10n("Cherry-pick in progress")
    case "revert": L10n("Revert in progress")
    case "am": L10n("Patch application in progress")
    case "bisect": L10n("Bisect in progress")
    case "sequencer": L10n("Git sequence in progress")
    case "unmerged_index": L10n("Unresolved index conflicts")
    default: value
    }
}

@MainActor
private func localizedIntegrationRisk(_ risk: WorktreeIntegrationRisk) -> String {
    switch risk.code {
    case "MAIN_UNCOMMITTED_CHANGES": L10n("main contains uncommitted changes. Corptie will leave them untouched.")
    case "WORKTREE_UNAVAILABLE": L10n("This Worktree is unavailable.")
    case "WORKTREE_LOCKED": L10n("This Worktree is locked by another operation.")
    case "WORKTREE_PRUNABLE": L10n("This Worktree has invalid or prunable Git metadata.")
    case "GIT_OPERATION_IN_PROGRESS": L10n("A Git operation is already in progress in this Worktree.")
    case "WORKTREE_BRANCH_AMBIGUOUS": L10n("The branch for this Worktree cannot be determined safely.")
    case "UNRESOLVED_CONFLICTS": L10n("This Worktree contains unresolved conflicts.")
    case "ACTIVE_SESSION_IN_PROGRESS": L10n("An active Session is still modifying this Worktree. Stop it before integrating.")
    case "GIT_LOCAL_AGENT_SYMLINK_NOT_COMMITTABLE": L10n("Local Agent configuration links cannot be committed. Replace them with real repository files first.")
    default: risk.message
    }
}

private enum WorktreeBatchOperationKind: String {
    case merge
    case synchronize
}

private struct WorktreeBatchOperationDraft: Identifiable {
    let id = UUID()
    let kind: WorktreeBatchOperationKind
    let sourceWorktreeIds: [String]
    let targetWorktreeId: String
}

private struct WorktreeBatchOperationFlowSheet: View {
    let draft: WorktreeBatchOperationDraft
    let worktrees: [ManagedWorktree]
    @ObservedObject var client: WorktreeManagementClient
    let onClose: () -> Void

    @State private var sourceWorktreeIds: [String]
    @State private var targetWorktreeId: String
    @State private var synchronizationMode = "one_way_sync"
    @State private var hasRequestedPlan = false

    init(
        draft: WorktreeBatchOperationDraft,
        worktrees: [ManagedWorktree],
        client: WorktreeManagementClient,
        onClose: @escaping () -> Void
    ) {
        self.draft = draft
        self.worktrees = worktrees
        self.client = client
        self.onClose = onClose
        _sourceWorktreeIds = State(initialValue: draft.sourceWorktreeIds)
        _targetWorktreeId = State(initialValue: draft.targetWorktreeId)
    }

    var body: some View {
        Group {
            if hasRequestedPlan {
                WorktreeIntegrationFlowSheet(
                    client: client,
                    isPresented: Binding(get: { true }, set: { if !$0 { onClose() } })
                )
            } else {
                configuration
            }
        }
        .interactiveDismissDisabled(client.isPreparingPlan || client.isMutating)
        .onChange(of: synchronizationMode) { _, _ in
            if !targetCandidates.contains(where: { $0.worktreeId == targetWorktreeId }) {
                targetWorktreeId = targetCandidates.first?.worktreeId ?? ""
            }
        }
    }

    private var configuration: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text(draft.kind == .merge ? L10n("Merge Selected Worktrees") : L10n("Synchronize Selected Worktrees"))
                .font(.title2.weight(.semibold))
            Text(operationExplanation)
                .foregroundStyle(.secondary)

            if draft.kind == .synchronize {
                Picker(L10n("Synchronization mode"), selection: $synchronizationMode) {
                    Text(L10n("Synchronize each source to a target")).tag("one_way_sync")
                    Text(L10n("Make all selected branches identical")).tag("converge")
                }
                .pickerStyle(.segmented)
            }

            WorktreeTargetPicker(title: targetLabel, worktrees: targetCandidates, selection: $targetWorktreeId, beforeOpeningSession: onClose)
            if !hasValidTarget {
                Text(L10n("No compatible target is available for these Worktrees.")).foregroundStyle(.secondary)
            }

            Text(L10n("Recommended order — drag to adjust"))
                .font(.headline)
            List {
                ForEach(orderedSourceIds, id: \.self) { id in
                    if let worktree = worktrees.first(where: { $0.worktreeId == id }) {
                        HStack {
                            Image(systemName: "line.3.horizontal")
                                .foregroundStyle(.secondary)
                            VStack(alignment: .leading) {
                                Text(worktree.branchName ?? worktree.path)
                                WorktreeSessionLinks(associations: worktree.associations, beforeOpeningSession: onClose)
                            }
                            Spacer()
                            Text(String((worktree.headOid ?? "—").prefix(8)))
                                .font(.caption.monospaced())
                                .foregroundStyle(.secondary)
                        }
                    }
                }
                .onMove { offsets, destination in
                    moveSources(from: offsets, to: destination)
                }
            }
            .frame(minHeight: 180, maxHeight: 300)

            HStack {
                Button(L10n("Cancel"), role: .cancel) { onClose() }.buttonStyle(.corptieInline)
                    .keyboardShortcut(.cancelAction)
                Spacer()
                Button(L10n("Generate Review Plan")) {
                    hasRequestedPlan = true
                    Task {
                        await client.prepareBranchOperation(
                            operationType: operationType,
                            sourceWorktreeIds: submittedSourceIds,
                            targetWorktreeId: targetWorktreeId
                        )
                    }
                }
                .buttonStyle(.corptiePrimary)
                .disabled(orderedSourceIds.isEmpty || !hasValidTarget)
                .accessibilityIdentifier("worktree.batch.generate-plan")
            }
        }
        .padding(20)
        .frame(width: 680, height: 560)
    }

    private var operationType: String {
        draft.kind == .merge ? "batch_merge" : synchronizationMode
    }

    private var isConvergence: Bool {
        draft.kind == .synchronize && synchronizationMode == "converge"
    }

    private var targetCandidates: [ManagedWorktree] {
        WorktreeBatchSelectionPolicy.targets(for: sourceWorktreeIds, trees: worktrees, converging: isConvergence)
    }

    private var hasValidTarget: Bool {
        targetCandidates.contains { $0.worktreeId == targetWorktreeId }
    }

    private var orderedSourceIds: [String] {
        sourceWorktreeIds.filter { $0 != targetWorktreeId }
    }

    private var submittedSourceIds: [String] {
        isConvergence ? sourceWorktreeIds : orderedSourceIds
    }

    private var targetLabel: String {
        isConvergence ? L10n("Integration base") : L10n("Target branch")
    }

    private var operationExplanation: String {
        if draft.kind == .merge {
            return L10n("The selected branches are merged into the target in order. Source branches remain unchanged.")
        }
        if isConvergence {
            return L10n("Corptie creates one unified commit, then fast-forwards every selected branch to the same HEAD.")
        }
        return L10n("Each selected source is rebased independently onto the target. The target branch remains unchanged.")
    }

    private func moveSources(from offsets: IndexSet, to destination: Int) {
        var reordered = orderedSourceIds
        reordered.move(fromOffsets: offsets, toOffset: destination)
        sourceWorktreeIds = sourceWorktreeIds.contains(targetWorktreeId)
            ? [targetWorktreeId] + reordered
            : reordered
    }
}

private struct WorktreeIntegrationFlowSheet: View {
    @ObservedObject var client: WorktreeManagementClient
    @Binding var isPresented: Bool
    private let router = AppTabRouter.shared

    var body: some View {
        Group {
            if client.isPreparingPlan {
                VStack(spacing: 18) {
                    ProgressView()
                        .controlSize(.large)
                    Text(L10n("Preparing Worktree merge…"))
                        .font(.headline)
                    Button(L10n("Cancel"), role: .cancel) {
                        client.cancelPlanPreparation()
                        isPresented = false
                    }
                    .buttonStyle(.corptieInline)
                    .keyboardShortcut(.cancelAction)
                    .accessibilityIdentifier("worktree.integrate.preparing.cancel")
                }
                .frame(width: 520, height: 260)
            } else if let candidate = client.candidate {
                if candidate.noWorkRequired {
                    WorktreeIntegrationNoProjectReview(candidate: candidate, client: client, isPresented: $isPresented)
                } else {
                    WorktreeIntegrationPlanReview(candidate: candidate, client: client, isPresented: $isPresented)
                }
            } else if let preparationError = client.candidatePreparationError {
                VStack(spacing: 14) {
                    ContentUnavailableView(
                        L10n("Could not generate the integration plan."),
                        systemImage: "exclamationmark.triangle",
                        description: Text(preparationError)
                    )
                    if let diagnosis = client.candidateReview.diagnosis {
                        VStack(alignment: .leading, spacing: 6) {
                            Text(diagnosis.taskTitle ?? diagnosis.workerSessionId).font(.headline)
                            Text(diagnosis.workerSessionId).font(.caption).textSelection(.enabled)
                            Text(L10n("Recover this task's startup or delivery binding before retrying. No resources were modified."))
                                .font(.caption).foregroundStyle(.secondary)
                            if let sessionId = diagnosis.sessionId {
                                Button(L10n("Open Task Session")) {
                                    isPresented = false
                                    router.openWorktreeSession(sessionId, worker: diagnosis.workerSessionId, scope: client.remote?.workspaceScope)
                                }
                                .buttonStyle(.corptieAction)
                            }
                        }
                        .padding(.horizontal)
                    }
                    HStack {
                        Button(L10n("Return to Worktree Selection")) { isPresented = false }
                            .buttonStyle(.corptieAction)
                            .keyboardShortcut(.cancelAction)
                        if client.canRetryCandidatePreparation {
                            Button(L10n("Retry")) {
                                Task { await client.retryCandidatePreparation() }
                            }
                            .buttonStyle(.corptiePrimary)
                        }
                    }
                }
                .frame(width: 520, height: client.candidateReview.diagnosis == nil ? 300 : 420)
                .accessibilityIdentifier("worktree.integrate.preparation-failed")
            } else {
                VStack(spacing: 18) {
                    ProgressView()
                    Text(L10n("Preparing Worktree merge…"))
                        .font(.headline)
                    Button(L10n("Cancel"), role: .cancel) {
                        client.cancelPlanPreparation()
                        isPresented = false
                    }
                    .buttonStyle(.corptieInline)
                    .keyboardShortcut(.cancelAction)
                }
                .frame(width: 520, height: 300)
            }
        }
        .interactiveDismissDisabled()
        .onDisappear { client.discardCandidateReview() }
    }
}

private struct WorktreeDeliveryNotices: View {
    let notices: [WorktreeDeliveryNotice]

    var body: some View {
        ForEach(notices) { notice in
            Label(L10nFormat("Excluded failed task with no delivery resources: %@", notice.taskTitle ?? notice.workerSessionId), systemImage: "info.circle")
                .font(.caption).foregroundStyle(.secondary)
                .help(notice.workerSessionId)
        }
    }
}

private struct WorktreeIntegrationNoProjectReview: View {
    let candidate: WorktreeIntegrationCandidate
    @ObservedObject var client: WorktreeManagementClient
    @Binding var isPresented: Bool

    var body: some View {
        VStack(spacing: 18) {
            WorktreeDeliveryNotices(notices: candidate.notices ?? [])
            ContentUnavailableView(
                L10n("No Worktree changes require integration."),
                systemImage: "checkmark.circle",
                description: Text(L10n("Confirm the recheck to record an up-to-date no-work integration result."))
            )
            Text(L10nFormat("Generated: %@", candidate.generatedAt))
                .font(.caption.monospacedDigit())
                .foregroundStyle(.secondary)
            if client.candidateReview.wasRefreshed {
                Label(
                    L10n("The repository changed. Review this refreshed plan before confirming again."),
                    systemImage: "arrow.triangle.2.circlepath"
                )
                .font(.caption.weight(.semibold))
                .foregroundStyle(.orange)
            }
            HStack {
                Button(L10n("Close")) {
                    client.discardCandidateReview()
                    isPresented = false
                }
                .buttonStyle(.corptieInline)
                .keyboardShortcut(.cancelAction)
                .disabled(client.isMutating)
                Button {
                    Task {
                        if await client.confirmPlan() { isPresented = false }
                    }
                } label: {
                    if client.isMutating {
                        HStack(spacing: 7) {
                            ProgressView().controlSize(.small)
                            Text(L10n("Rechecking repository…"))
                        }
                    } else {
                        Text(L10n("Confirm No Changes"))
                    }
                }
                .buttonStyle(.corptiePrimary)
                .disabled(client.isMutating)
            }
        }
        .padding(20)
        .frame(width: 520, height: 320)
        .accessibilityIdentifier("worktree.integrate.no-work-review")
    }
}

private struct WorktreeIntegrationPlanReview: View {
    let candidate: WorktreeIntegrationCandidate
    @ObservedObject var client: WorktreeManagementClient
    @Binding var isPresented: Bool
    @State private var protectionDecisions: [String: String] = [:]
    @State private var neverRemindWorktrees: Set<String> = []

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text(reviewTitle).font(.title2.weight(.semibold))
            Text(reviewExplanation)
                .foregroundStyle(.secondary)
            candidateSafety
            if client.candidateReview.wasRefreshed {
                candidateRefreshNotice(client.candidateRefreshDiff)
            }
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    WorktreeDeliveryNotices(notices: candidate.notices ?? [])
                    preflightStatus
                    if let graph = candidate.plan.orchestration {
                        Text(L10nFormat("Target: %@", candidate.plan.targetBranchName ?? candidate.plan.mainPath))
                            .font(.caption).foregroundStyle(.orange)
                        if !graph.addedWorktreeIds.isEmpty {
                            Text(L10nFormat("Added dependencies: %@", labels(for: graph.addedWorktreeIds)))
                                .font(.caption).foregroundStyle(.orange)
                        }
                        WorktreeIntegrationStepsView(steps: graph.steps)
                    }
                    if !candidate.plan.blockingRisks.isEmpty {
                        blockingRiskDetails
                    }
                    if reviewItems.isEmpty {
                        ContentUnavailableView(
                            L10n("No Worktree changes require integration."),
                            systemImage: "checkmark.circle"
                        )
                    }
                    ForEach(reviewItems) { item in
                        VStack(alignment: .leading, spacing: 4) {
                            Text(item.isTarget == true
                                ? L10nFormat("Target: %@", item.branchName ?? item.path)
                                : (item.branchName ?? item.path)).fontWeight(.semibold)
                            WorktreeSessionLinks(associations: item.associations) { isPresented = false }
                            Text(item.dirty ? L10nFormat("%d changed files; commit: %@", item.changedFiles.count, item.commitMessage ?? "—") : L10n("No local commit required"))
                                .font(.caption)
                            if !item.isMain {
                                Text(L10nFormat("Merge order #%d: %@", item.ordinal, localizedIntegrationStatus(item.mergeStatus)))
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                            ForEach(item.associations.filter(\.active), id: \.logicalSessionId) { association in
                                Label(
                                    L10nFormat("Active Session: %@", association.title ?? association.sessionId ?? association.logicalSessionId),
                                    systemImage: "person.crop.circle.badge.clock"
                                )
                                .font(.caption)
                                .foregroundStyle(.orange)
                            }
                            if let protection = item.commitProtection, protection.requiresDecision {
                                Label(L10n("Protected local files were detected."), systemImage: "exclamationmark.shield.fill")
                                    .foregroundStyle(.orange)
                                ForEach(protection.protectedPaths, id: \.self) { path in
                                    Text(path).font(.caption.monospaced()).textSelection(.enabled)
                                }
                                CorptiePicker(
                                    L10n("Handle protected files"),
                                    selection: protectionDecisionBinding(for: item.worktreeId)
                                ) {
                                    Text(L10n("Choose…")).tag("")
                                    Text(L10n("Add matching paths to .gitignore")).tag("ignore")
                                    Text(L10n("Include files in this commit")).tag("include")
                                }
                                Toggle(
                                    L10n("Do not remind me again for this repository"),
                                    isOn: neverRemindBinding(for: item.worktreeId)
                                )
                            }
                        }
                        Divider()
                    }
                }
            }
            .frame(maxHeight: 420)
            .fixedSize(horizontal: false, vertical: true)
            HStack {
                Button(L10n("Cancel"), role: .cancel) {
                    client.discardCandidateReview()
                    isPresented = false
                }
                .buttonStyle(.corptieInline)
                .keyboardShortcut(.cancelAction)
                .disabled(client.isMutating)
                Spacer()
                if candidate.plan.blockingRisks.isEmpty {
                    Button {
                        confirmAndDismiss()
                    } label: {
                        if client.isMutating {
                            HStack(spacing: 7) {
                                ProgressView()
                                    .controlSize(.small)
                                Text(L10n("Rechecking repository…"))
                            }
                        } else {
                            Text(confirmLabel)
                        }
                    }
                    .buttonStyle(.corptiePrimary)
                    .disabled(client.isMutating || hasMissingProtectionDecisions)
                    .accessibilityIdentifier("worktree.integrate.confirm")
                }
            }
        }
        .padding(20)
        .frame(width: 680, height: 620)
        .onChange(of: candidate.reviewIdentity) { _, _ in
            protectionDecisions.removeAll(keepingCapacity: true)
            neverRemindWorktrees.removeAll(keepingCapacity: true)
        }
    }

    private var candidateSafety: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 12) {
                Text(L10nFormat("Generated: %@", candidate.generatedAt))
                Text(L10nFormat("Expires: %@", candidate.expiresAt))
            }
            .font(.caption.monospacedDigit())
            Text(L10n("Corptie will recheck the repository before creating a durable Job. If anything changed, nothing runs until you review the updated plan."))
                .font(.caption)
                .foregroundStyle(.secondary)
        }
        .padding(10)
        .background(Color.accentColor.opacity(0.06), in: RoundedRectangle(cornerRadius: 8))
        .accessibilityIdentifier("worktree.integrate.candidate-safety")
    }

    private func candidateRefreshNotice(_ diff: WorktreeIntegrationCandidateDiff?) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            Label(L10n("The repository changed. Review this refreshed plan before confirming again."), systemImage: "arrow.triangle.2.circlepath")
                .fontWeight(.semibold)
            if let diff, !diff.isEmpty {
                HStack(spacing: 10) {
                    if !diff.addedWorktreeIds.isEmpty {
                        Text(L10nFormat("Added: %@", labels(for: diff.addedWorktreeIds)))
                    }
                    if !diff.removedWorktreeIds.isEmpty {
                        Text(L10nFormat("Removed: %@", labels(for: diff.removedWorktreeIds)))
                    }
                    if !diff.changedWorktrees.isEmpty {
                        Text(L10nFormat("Changed: %@", labels(for: diff.changedWorktrees.map(\.worktreeId))))
                    }
                }
                .lineLimit(2)
                if diff.risks.changed || diff.mergeOrder.changed {
                    Text(L10nFormat(
                        "Risks: %d → %d%@",
                        diff.risks.before.count,
                        diff.risks.after.count,
                        diff.mergeOrder.changed ? L10n(" · order changed") : ""
                    ))
                }
                if let contextChanges = diff.contextChanges, !contextChanges.isEmpty {
                    Text(L10nFormat(
                        "Context changed: %@",
                        contextChanges.map(\.field).joined(separator: ", ")
                    ))
                } else if diff.reason == "plan_changed" {
                    Text(L10n("Other plan details changed."))
                }
            }
        }
        .font(.caption)
        .foregroundStyle(.orange)
        .padding(10)
        .background(Color.orange.opacity(0.08), in: RoundedRectangle(cornerRadius: 8))
        .accessibilityIdentifier("worktree.integrate.candidate-diff")
    }

    private func labels(for worktreeIds: [String]) -> String {
        let items = Dictionary(uniqueKeysWithValues: candidate.plan.items.map { ($0.worktreeId, $0) })
        return worktreeIds.map { items[$0]?.branchName ?? $0 }.joined(separator: ", ")
    }

    private var reviewTitle: String {
        switch candidate.plan.operationType {
        case "merge": L10n("Review Batch Merge Plan")
        case "sync": L10n("Review Synchronization Plan")
        case "converge": L10n("Review Branch Convergence Plan")
        default: L10n("Review Worktree Integration Plan")
        }
    }

    private var reviewExplanation: String {
        let safety = L10n("Nothing is pushed, deleted, reset, or force-cleaned.")
        switch candidate.plan.operationType {
        case "sync": return L10n("Each source will be rebased independently onto the target. The target remains unchanged. ") + safety
        case "converge": return L10n("A unified commit will be created, then every selected branch will be fast-forwarded to the same HEAD. ") + safety
        case "merge": return L10n("The selected branches will be merged into the target in the reviewed order. ") + safety
        default: return L10n("Only local commits and merges will be performed. ") + safety
        }
    }

    private var confirmLabel: String {
        switch candidate.plan.operationType {
        case "sync": L10nFormat("Confirm and Synchronize %d Worktrees", candidate.plan.sourceWorktreeIds?.count ?? 0)
        case "converge": L10nFormat("Confirm and Unify %d Branches", (candidate.plan.sourceWorktreeIds?.count ?? 0) + 1)
        case "integrate", "merge": L10nFormat("Confirm Merge into %@", candidate.plan.targetBranchName ?? L10n("Target"))
        default: L10n("Confirm")
        }
    }

    @ViewBuilder
    private var preflightStatus: some View {
        switch candidate.plan.preflightState {
        case .ready:
            Label(L10n("Preflight passed. The reviewed local-only plan can be started."), systemImage: "checkmark.shield.fill")
                .foregroundStyle(.green)
        case .taskConflict:
            taskConflictNotice
        case .mainUncommittedChanges:
            mainChangesNotice
        case .taskConflictAndMainUncommittedChanges:
            VStack(alignment: .leading, spacing: 10) {
                Label(L10n("Two independent blockers were detected"), systemImage: "exclamationmark.octagon.fill")
                    .font(.headline)
                    .foregroundStyle(.orange)
                mainChangesNotice
                taskConflictNotice
            }
        case .otherBlockingRisks:
            Label(
                L10n("The plan is blocked by the risks listed below. Resolve them in the affected Worktrees, then re-run preflight."),
                systemImage: "exclamationmark.triangle.fill"
            )
            .foregroundStyle(.orange)
        }
    }

    private var mainChangesNotice: some View {
        VStack(alignment: .leading, spacing: 5) {
            Label(L10n("main has uncommitted local changes"), systemImage: "externaldrive.badge.exclamationmark")
                .fontWeight(.semibold)
            Text(L10n("Impact: integration is blocked. Corptie will not switch main, commit it, clean it, or overwrite any file."))
                .font(.caption)
            if let main = candidate.plan.items.first(where: \.isMain) {
                Text(main.path).font(.caption.monospaced()).textSelection(.enabled)
                if client.remote == nil {
                    Button(L10n("Show main in Finder")) { reveal(main.path) }
                        .buttonStyle(.corptieLink)
                }
            }
            Text(L10n("Next: preserve these changes yourself (for example commit or stash them), then return and re-run preflight."))
                .font(.caption)
                .foregroundStyle(.secondary)
        }
        .padding(10)
        .background(Color.orange.opacity(0.08), in: RoundedRectangle(cornerRadius: 8))
    }

    private var taskConflictNotice: some View {
        VStack(alignment: .leading, spacing: 5) {
            Label(L10n("Task Worktree changes are conflicted"), systemImage: "arrow.triangle.merge")
                .fontWeight(.semibold)
            Text(L10n("Impact: only the listed task Worktrees require manual repair, but no plan step can start until their Git conflicts are resolved."))
                .font(.caption)
            ForEach(conflictedTaskItems) { item in
                HStack {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(item.branchName ?? item.path).font(.caption.weight(.semibold))
                        Text(item.path).font(.caption2.monospaced()).textSelection(.enabled)
                        if !item.conflictFiles.isEmpty {
                            Text(item.conflictFiles.joined(separator: ", ")).font(.caption2).foregroundStyle(.secondary)
                        }
                    }
                    Spacer()
                    if client.remote == nil { Button(L10n("Show in Finder")) { reveal(item.path) }.buttonStyle(.corptieAction) }
                }
            }
            Text(L10n("Next: finish or abort the existing Git operation in each task Worktree, resolve all conflict files, then re-run preflight."))
                .font(.caption)
                .foregroundStyle(.secondary)
        }
        .padding(10)
        .background(Color.orange.opacity(0.08), in: RoundedRectangle(cornerRadius: 8))
    }

    private var blockingRiskDetails: some View {
        let itemsByWorktreeId = candidate.plan.items.reduce(into: [String: WorktreeIntegrationItem]()) {
            $0[$1.worktreeId] = $1
        }
        return VStack(alignment: .leading, spacing: 8) {
            Label(L10n("Blocking risk details"), systemImage: "exclamationmark.octagon.fill")
                .font(.headline)
                .foregroundStyle(.orange)
            ForEach(candidate.plan.blockingRisks.indices, id: \.self) { index in
                let risk = candidate.plan.blockingRisks[index]
                blockingRiskRow(risk, item: risk.worktreeId.flatMap { itemsByWorktreeId[$0] })
            }
        }
        .padding(10)
        .background(Color.orange.opacity(0.08), in: RoundedRectangle(cornerRadius: 8))
        .accessibilityIdentifier("worktree.integrate.blocking-risks")
    }

    private func blockingRiskRow(
        _ risk: WorktreeIntegrationRisk,
        item: WorktreeIntegrationItem?
    ) -> some View {
        let localizedMessage = localizedIntegrationRisk(risk)
        return VStack(alignment: .leading, spacing: 3) {
            Label(localizedMessage, systemImage: "exclamationmark.triangle.fill")
                .fontWeight(.semibold)
            if let item {
                Text(L10nFormat("Affected Worktree: %@", item.branchName ?? item.path))
                    .font(.caption.weight(.semibold))
                Text(item.path)
                    .font(.caption2.monospaced())
                    .textSelection(.enabled)
                if !item.conflictFiles.isEmpty {
                    Text(L10nFormat("Conflict files: %@", item.conflictFiles.joined(separator: ", ")))
                        .font(.caption2)
                        .textSelection(.enabled)
                }
                if client.remote == nil {
                    Button(L10n("Show in Finder")) { reveal(item.path) }
                        .buttonStyle(.corptieLink)
                }
            } else if let worktreeId = risk.worktreeId {
                Text(L10nFormat("Affected Worktree ID: %@", worktreeId))
                    .font(.caption2.monospaced())
                    .textSelection(.enabled)
            } else {
                Text(L10n("The backend did not identify an affected Worktree for this risk."))
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }
            if !risk.message.isEmpty, risk.message != localizedMessage {
                Text(risk.message)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .textSelection(.enabled)
            }
        }
        .padding(.vertical, 3)
    }

    private var conflictedTaskItems: [WorktreeIntegrationItem] {
        let ids = Set(candidate.plan.blockingRisks.compactMap { risk in
            risk.code == "UNRESOLVED_CONFLICTS" ? risk.worktreeId : nil
        })
        return candidate.plan.items.filter { !$0.isMain && ids.contains($0.worktreeId) }
    }

    private func reveal(_ path: String) {
        NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: path)])
    }

    private var reviewItems: [WorktreeIntegrationItem] {
        candidate.plan.items.filter {
            $0.commitStatus != "not_needed" || $0.mergeStatus != "not_needed"
        }
    }

    private var hasMissingProtectionDecisions: Bool {
        reviewItems.contains { item in
            item.commitProtection?.requiresDecision == true
                && !["ignore", "include"].contains(protectionDecisions[item.worktreeId])
        }
    }

    private func protectionDecisionBinding(for worktreeId: String) -> Binding<String> {
        Binding(
            get: { protectionDecisions[worktreeId] ?? "" },
            set: { protectionDecisions[worktreeId] = $0 }
        )
    }

    private func neverRemindBinding(for worktreeId: String) -> Binding<Bool> {
        Binding(
            get: { neverRemindWorktrees.contains(worktreeId) },
            set: { selected in
                if selected { neverRemindWorktrees.insert(worktreeId) }
                else { neverRemindWorktrees.remove(worktreeId) }
            }
        )
    }

    private func confirmAndDismiss() {
        let itemsByWorktreeId = Dictionary(uniqueKeysWithValues: candidate.plan.items.map { ($0.worktreeId, $0) })
        let decisions = protectionDecisions.map { worktreeId, decision in
            WorktreeCommitProtectionDecision(
                worktreeId: worktreeId,
                decision: decision,
                neverRemind: neverRemindWorktrees.contains(worktreeId),
                candidateFingerprint: candidate.planFingerprint,
                protectedPathsDigest: itemsByWorktreeId[worktreeId]?.commitProtection?.protectedPathsDigest
            )
        }
        Task {
            if await client.confirmPlan(commitProtectionDecisions: decisions) {
                isPresented = false
            }
        }
    }
}

private struct WorktreeIntegrationCancellationDialog: ViewModifier {
    @Binding var jobID: String?
    let confirm: (String) -> Void

    func body(content: Content) -> some View {
        content.confirmationDialog(
            L10n("Stop this task and keep completed merges?"),
            isPresented: Binding(
                get: { jobID != nil },
                set: { if !$0 { jobID = nil } }
            ),
            titleVisibility: .visible,
            presenting: jobID
        ) { selectedJobID in
            Button(L10n("Stop Task"), role: .destructive) {
                jobID = nil
                confirm(selectedJobID)
            }
            Button(L10n("Cancel"), role: .cancel) {}
        } message: { _ in
            Text(L10n("Corptie will stop at a safe boundary and preserve completed commits and unresolved repository state. You can refresh and start a new merge plan afterward."))
        }
    }
}
