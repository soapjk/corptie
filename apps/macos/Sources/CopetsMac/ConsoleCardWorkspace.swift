import SwiftUI
import Flow
import CorptieConversation
import CorptieClientCore

private struct ProjectCanvasEntryRequest: Equatable {
    let active: Bool
    let ready: Bool
    let ids: [String]
    let size: CGSize
}

private struct ProjectCanvasDataRebuildInput: Equatable {
    let active: Bool
    let projects: [Project]
    let tasks: [CorptieTask]
    let sessions: [CardSessionKey]
}

private struct CanvasTaskHierarchyProjection {
    var roots: [String] = []
    var rowsByRoot: [String: [CorptieTask]] = [:]
    var depths: [String: Int] = [:]
    var childCounts: [String: Int] = [:]
}

/// No transcript reads or per-card observers. Index on collection changes,
/// derive attention membership without changing the selected conversation.
struct ConsoleCardWorkspace<TaskMenu: View>: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    var isActive = true
    let projects: [Project]
    let tasks: [CorptieTask]
    let sessions: [TaskSession]
    let selectedTaskID: String?
    var selectedSessionID: String? = nil
    let query: String
    var sortMode: ProjectOutlineSort = .standard
    var showsArchive = false
    @Binding var attentionCount: Int
    let openChat: (TaskSession) -> Void
    let createChat: () -> Void
    let openTask: (CorptieTask, TaskSession?) -> Void
    let clearSelection: () -> Void
    let discuss: (Project) -> Void
    let createTask: (Project) -> Void
    let taskMenu: (CorptieTask) -> TaskMenu
    @State private var members: [String: [String]] = [:]
    @State private var expandedChildGroups: Set<String> = []
    @State private var cardHierarchyByProject: [String: CanvasTaskHierarchyProjection] = [:]
    @ObservedObject private var displayPreferences = TaskCardDisplayPreferences.shared
    @State private var clickHistory = TaskCardClickHistory()
    @State private var canvasPositions: [String: CGPoint] = Self.loadCanvasPositions()
    @State private var filteredCanvasPositions: [String: CGPoint]? = nil
    @State private var viewportState = ProjectCanvasViewportState()
    @State private var frontProjectID: String?
    @State private var canvasDrag = ProjectCanvasDragController()
    @State private var layoutSnapshot = ProjectCanvasLayoutSnapshot()
    private static var canvasKey: String { "console.freeProjectCanvas.positions.v1" }
    private static var anchorKey: String { "console.freeProjectCanvas.anchor.v1" }
    private var isFilteredCanvas: Bool { !query.isEmpty || showsArchive }
    private var canInitializeCanvas: Bool { reachable || !projects.isEmpty || !sessions.isEmpty }
    private var effectiveCanvasPositions: [String: CGPoint] { filteredCanvasPositions ?? canvasPositions }
    private var canvasOrder: [String] {
        (showsArchive ? [] : [Self.chatCardID]) + orderedProjects.map(\.id)
    }
    private var selectedCardID: String? {
        if let selectedTaskID, let task = tasks.first(where: { $0.id == selectedTaskID }) {
            return task.projectId
        }
        guard let session = sessions.first(where: { $0.id == selectedSessionID }) else { return nil }
        return session.resolvedSessionKind == .assistantChat ? Self.chatCardID : session.projectId
    }
    private static func loadCanvasPositions() -> [String: CGPoint] {
        guard let data = CorptieAppEnvironment.userDefaults.data(forKey: canvasKey),
              let positions = try? JSONDecoder().decode([String: CGPoint].self, from: data) else { return [:] }
        return positions.filter { $0.value.x.isFinite && $0.value.y.isFinite }
    }
    private func saveCanvasPositions() {
        if let data = try? JSONEncoder().encode(canvasPositions) {
            CorptieAppEnvironment.userDefaults.set(data, forKey: Self.canvasKey)
        }
    }

    private func commitCanvasPositions(_ frames: [String: CGRect], anchorID: String) {
        if isFilteredCanvas {
            // Filtering is a temporary projection, not a rewrite of the full canvas.
            filteredCanvasPositions = frames.mapValues(\.origin)
        } else {
            let validIDs = Set(projects.map(\.id) + [Self.chatCardID])
            canvasPositions = canvasPositions.filter { validIDs.contains($0.key) }
                .merging(frames.mapValues(\.origin), uniquingKeysWith: { _, new in new })
            saveCanvasPositions()
            CorptieAppEnvironment.userDefaults.set(anchorID, forKey: Self.anchorKey)
        }
        layoutSnapshot.frames = frames
    }

    private func initializeCanvas(viewport: CGSize, ids: [String]) async {
        guard isActive, canInitializeCanvas, viewportState.entryPending, canvasDrag.activeID == nil else { return }
        await viewportState.initialize(snapshot: layoutSnapshot, viewport: viewport, ids: ids,
            selectedID: selectedCardID,
            previousAnchor: CorptieAppEnvironment.userDefaults.string(forKey: Self.anchorKey)) { frames, anchor in
                commitCanvasPositions(frames, anchorID: anchor)
        }
    }
    @State private var retainedTasks: [String: CorptieTask] = [:]
    @State private var sessionByTask: [String: TaskSession] = [:]
    @State private var runningDiscussionProjectIDs = Set<String>()
    @State private var discussionSessionIDByProject: [String: String] = [:]
    @State private var projectOrder: [String] = []
    @State private var browsing: Project?
    @State private var pageTasks: [CorptieTask] = []
    @State private var cursor: String?
    @State private var hasMore = false
    @State private var isLoading = false
    @State private var loadError: String?
    @State private var browseGeneration = UUID()
    @State private var reachable = AppStateStore.shared.isReachable
    @State private var syncError = AppStateStore.shared.syncError
    @State private var counts: [String: (attention: Int, running: Int)] = [:]
    @State private var residentTaskIDs = Set<String>()
    @State private var tasksByProject: [String: [CorptieTask]] = [:]
    @State private var latestActivityByTask: [String: String] = [:]
    @State private var deferred: [String: ConsoleAttentionPolicy.Receipt] = Self.loadDeferred()
    private static var deferredKey: String { "console.taskCards.deferred.v1" }

    private static func loadDeferred() -> [String: ConsoleAttentionPolicy.Receipt] {
        guard let data = CorptieAppEnvironment.userDefaults.data(forKey: deferredKey) else { return [:] }
        return (try? JSONDecoder().decode([String: ConsoleAttentionPolicy.Receipt].self, from: data)) ?? [:]
    }

    var body: some View {
        // Keep this workspace's State alive across mode changes, without
        // laying out its offscreen cards in the outline's animation frames.
        ZStack(alignment: .topLeading) {
        if isActive {
        VStack(spacing: 8) {
            if !reachable || syncError != nil {
                Text("同步尚未就绪，状态和数量可能不是最新").font(.caption).foregroundStyle(.orange)
            }
            if browsing != nil {
                    Button("返回", systemImage: "arrow.left") {
                        browseGeneration = UUID()
                        browsing = nil
                        isLoading = false
                    }
                    .buttonStyle(.corptieAction)
                    .padding(.horizontal, 10)
            }
                    GeometryReader { viewport in
                            if let browsing {
                              ScrollView {
                               LazyVStack(alignment: .leading, spacing: 12) {
                                Text(browsing.name).font(.headline)
                                ForEach(pageTasks.filter { !isDeferred($0) }) { task in card(task) }
                                if let loadError { Text(loadError).foregroundStyle(.red) }
                                if hasMore || loadError != nil {
                                    Button(isLoading ? "加载中…" : "加载更多") { loadPage(browsing, reset: false) }
                                        .buttonStyle(.corptieAction)
                                        .disabled(isLoading)
                                }
                                if isLoading { ProgressView().controlSize(.small) }
                               }.padding(10)
                                .background(ConsoleOverlayScroller(usesProjectStyle: true))
                              }
                            } else {
                              InfiniteProjectCanvasViewport(origin: canvasOrigin, isActive: isActive,
                                                         cardDragging: canvasDrag.activeID != nil,
                                                         viewportState: viewportState,
                                                         layoutSnapshot: layoutSnapshot, selectedCardID: selectedCardID) {
                                FreeProjectCanvasLayout(
                                    positions: effectiveCanvasPositions,
                                    viewport: CGSize(width: max(1, viewport.size.width - 20), height: max(1, viewport.size.height - 20)),
                                    worldOrigin: canvasOrigin,
                                    frozenFrames: canvasDrag.snapshot,
                                    snapshot: layoutSnapshot
                                ) {
                                    if !showsArchive {
                                    ConsoleChatCanvasCard(sessions: chatSessions, selectedSessionID: selectedSessionID,
                                        isActive: isActive, openChat: openChat, createChat: createChat)
                                        .modifier(groupInteraction(for: Self.chatCardID, availableWidth: max(1, viewport.size.width - 20)))
                                        .modifier(ProjectCanvasMotionModifier(motion: canvasDrag.motion(for: Self.chatCardID),
                                            frozenSize: canvasDrag.snapshot[Self.chatCardID]?.size))
                                        .zIndex(frontProjectID == Self.chatCardID ? 1 : 0)
                                        .layoutValue(key: ProjectPackingID.self, value: Self.chatCardID).id(Self.chatCardID)
                                    }
                                    ForEach(orderedProjects) { project in
                                        group(project, availableWidth: max(1, viewport.size.width - 20))
                                            .modifier(ProjectCanvasMotionModifier(motion: canvasDrag.motion(for: project.id),
                                                frozenSize: canvasDrag.snapshot[project.id]?.size))
                                            .transition(.opacity)
                                            .zIndex(frontProjectID == project.id ? 1 : 0)
                                            .layoutValue(key: ProjectPackingID.self, value: project.id).id(project.id)
                                    }
                                }
                                .coordinateSpace(name: "freeProjectCanvas")
                              }
                              .task(id: ProjectCanvasEntryRequest(active: isActive, ready: canInitializeCanvas,
                                                             ids: canvasOrder, size: viewport.size)) {
                                  await initializeCanvas(viewport: viewport.size, ids: canvasOrder)
                              }
                            }
                    }
        }
        }
        }
        .onAppear { if isActive { rebuild() } }
        .onChange(of: displayPreferences.taskIDs) { _, fixedIDs in
            // Fixing a Task supersedes a prior local dismissal of the same issue.
            let next = deferred.filter { !fixedIDs.contains($0.key) }
            if next != deferred {
                deferred = next
                if let data = try? JSONEncoder().encode(next) {
                    CorptieAppEnvironment.userDefaults.set(data, forKey: Self.deferredKey)
                }
            }
            if isActive { rebuild() }
        }
        .onDisappear { canvasDrag.cancel() }
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didResignActiveNotification)) { _ in canvasDrag.cancel() }
        .onChange(of: isActive ? Set(orderedProjects.map(\.id)) : []) { _, _ in canvasDrag.cancel() }
        .onChange(of: showsArchive) { _, _ in if isActive { rebuild() } }
        .onChange(of: query) { _, _ in filteredCanvasPositions = nil; rebuildHierarchy() }
        .onChange(of: sortMode) { _, _ in rebuildHierarchy() }
        .onChange(of: expandedChildGroups) { _, _ in rebuildHierarchy() }
        .onChange(of: showsArchive) { _, _ in filteredCanvasPositions = nil }
        .onChange(of: browsing?.id) { _, next in
            if next == nil { viewportState.prepareForEntry() }
        }
        .onChange(of: isActive) { _, active in
            if active { viewportState.prepareForEntry(); rebuild() }
            else { viewportState.cancelAutomaticEntry(); canvasDrag.cancel() }
        }
        .onReceive(AppStateStore.shared.$isReachable.removeDuplicates()) { reachable = $0 }
        .onReceive(AppStateStore.shared.$syncError.removeDuplicates()) { syncError = $0 }
        // Activation is handled above. Coalesce data changes into one rebuild,
        // and do not map or compare the hidden canvas's entire inventories.
        .onChange(of: ProjectCanvasDataRebuildInput(active: isActive,
            projects: isActive ? projects : [], tasks: isActive ? tasks : [],
            sessions: isActive ? sessions.map(CardSessionKey.init) : [])) { previous, next in
            if previous.active && next.active { rebuild() }
        }
        .onChange(of: selectedTaskID) { _, _ in if isActive { rebuild() } }
    }

    private var canvasOrigin: CGPoint {
        let points = canvasDrag.snapshot.isEmpty ? Array(effectiveCanvasPositions.values) : canvasDrag.snapshot.values.map(\.origin)
        return CGPoint(x: min(0, points.map(\.x).min() ?? 0), y: min(0, points.map(\.y).min() ?? 0))
    }

    private static var chatCardID: String { "canvas:assistant-chats" }
    private var chatSessions: [TaskSession] {
        let visible = sessions.filter { $0.resolvedSessionKind == .assistantChat && $0.archived != true
            && (query.isEmpty || $0.title.localizedCaseInsensitiveContains(query)) }
        return sortMode.ordered(visible, id: { $0.id }, title: { $0.title },
                                updatedAt: { $0.updatedAt }, activityAt: { $0.lastMessageAt })
    }

    private var orderedProjects: [Project] {
        let index = Dictionary(uniqueKeysWithValues: projects.map { ($0.id, $0) })
        return projectOrder.compactMap { index[$0] }.filter {
            !displayedTasks(for: $0).isEmpty || (ClientWorkspaceScope.isScoped($0.id) && !showsArchive &&
                (query.isEmpty || $0.displayName.localizedCaseInsensitiveContains(query)))
        }
    }

    // Animate structural changes, not streaming messages, hover or container width.
    private var packingAnimationKey: [[String]] {
        orderedProjects.map { project in
            [project.id, project.displayName] + displayedTasks(for: project).flatMap { [$0.id, $0.title] }
        }
    }

    private func rebuild() {
        latestActivityByTask = Dictionary(grouping: sessions.filter { $0.lastMessageAt != nil },
                                         by: { $0.taskId ?? "" })
            .mapValues { $0.compactMap(\.lastMessageAt).max() ?? "" }
        runningDiscussionProjectIDs = Set(sessions.compactMap { session in
            session.archived != true && session.resolvedSessionKind == .projectChat
                && session.executionTaskStatus == .running ? session.projectId : nil
        })
        var discussionSessions: [String: String] = [:]
        for session in sessions where session.archived != true && session.resolvedSessionKind == .projectChat {
            guard let projectID = session.projectId, discussionSessions[projectID] == nil else { continue }
            discussionSessions[projectID] = session.id
        }
        discussionSessionIDByProject = discussionSessions
        let lookup = TaskSessionLookup(sessions: sessions)
        var bindings: [String: TaskSession] = [:]
        for task in tasks { bindings[task.id] = lookup.currentSession(for: task) }
        sessionByTask = bindings
        var nextDeferred = deferred
        for task in tasks {
            guard let saved = nextDeferred[task.id], let session = bindings[task.id] else { continue }
            if saved != ConsoleAttentionPolicy.receipt(task, session: session) {
                nextDeferred.removeValue(forKey: task.id)
            }
        }
        if nextDeferred != deferred {
            deferred = nextDeferred
            if let data = try? JSONEncoder().encode(nextDeferred) {
                CorptieAppEnvironment.userDefaults.set(data, forKey: Self.deferredKey)
            }
        }
        let existingProjects = Set(projects.map(\.id))
        members = members.filter { existingProjects.contains($0.key) }
        projectOrder = projectOrder.filter { existingProjects.contains($0) }
        let known = Set(projectOrder)
        projectOrder.append(contentsOf: projects.filter { !known.contains($0.id) }.map(\.id))
        let grouped = Dictionary(grouping: tasks.filter { ($0.sessionPurpose ?? .ordinary) == .ordinary }, by: \.projectId)
        tasksByProject = grouped
        residentTaskIDs = Set(tasks.map(\.id))
        var nextAttentionCount = 0
        for project in projects {
            let candidates = grouped[project.id] ?? []
            for task in candidates { retainedTasks[task.id] = task }
            let wanted = candidates.filter { task in
                if showsArchive { return task.archived == true }
                let session = bindings[task.id]
                let receipt = ConsoleAttentionPolicy.receipt(task, session: session)
                var input = ConsoleAttentionPolicy.input(task, session: session,
                    selected: task.id == selectedTaskID, deferred: deferred[task.id] == receipt)
                let automaticallyVisible = ConsoleAttentionPolicy.shouldShow(input)
                input.fixedDisplay = displayPreferences.taskIDs.contains(task.id)
                if ConsoleAttentionPolicy.shouldShow(input) {
                    if automaticallyVisible && !input.running && !input.deferred { nextAttentionCount += 1 }
                    return true
                }
                return false
            }
            let wantedIDs = Set(wanted.map(\.id))
            var ids = (members[project.id] ?? []).filter { wantedIDs.contains($0) }
            let old = Set(ids)
            ids.append(contentsOf: wanted.filter { !old.contains($0.id) }.map(\.id))
            members[project.id] = ids
        }
        if attentionCount != nextAttentionCount { attentionCount = nextAttentionCount }
        let retainedIDs = Set(members.values.flatMap { $0 })
        retainedTasks = retainedTasks.filter { retainedIDs.contains($0.key) }
        rebuildHierarchy()
    }

    private func rebuildHierarchy() {
        let byID=Dictionary(tasks.map { ($0.id,$0) },uniquingKeysWith: { _,last in last })
        var result:[String:CanvasTaskHierarchyProjection]=[:]
        for project in projects {
            var candidates=displayedTasks(for:project)
            var seen=Set(candidates.map(\.id))
            var offset=0
            while offset<candidates.count {
                if let id=candidates[offset].parentTaskId,seen.insert(id).inserted,let parent=byID[id],parent.projectId==project.id {candidates.append(parent)}
                offset+=1
            }
            let nodes=candidates.map {TaskHierarchyIndex.Node(id:$0.id,projectId:$0.projectId,parentTaskId:$0.parentTaskId)}
            let index=TaskHierarchyIndex(nodes:nodes)
            let values=Dictionary(candidates.map {($0.id,$0)},uniquingKeysWith: { _,last in last })
            let visible=TaskHierarchyIndex.visibleOrder(nodes:nodes,expanded:query.isEmpty ? expandedChildGroups : seen)
            var projection=CanvasTaskHierarchyProjection(roots:index.rootIDsByProject[project.id] ?? [],
                depths:index.depthByTaskID,childCounts:index.childrenByParentID.mapValues(\.count))
            for id in visible {
                if let root=index.rootByTaskID[id],let task=values[id] {projection.rowsByRoot[root,default:[]].append(task)}
            }
            result[project.id]=projection
        }
        cardHierarchyByProject=result
    }

    private func displayedTasks(for project: Project) -> [CorptieTask] {
        let visible = (members[project.id] ?? []).compactMap { retainedTasks[$0] }.filter {
            ($0.archived == true) == showsArchive
                && (query.isEmpty || $0.title.localizedCaseInsensitiveContains(query) || project.displayName.localizedCaseInsensitiveContains(query))
        }
        return sortMode.ordered(visible, id: { $0.id }, title: { $0.title }, updatedAt: { $0.updatedAt },
                                activityAt: { latestActivityByTask[$0.id] }, prioritizesActivity: true)
    }

    private func group(_ project: Project, availableWidth: CGFloat) -> some View {
        let hierarchy=cardHierarchyByProject[project.id] ?? CanvasTaskHierarchyProjection()
        return
        CompactProjectCard(project: project, isChatRunning: runningDiscussionProjectIDs.contains(project.id),
                        isChatSelected: discussionSessionIDByProject[project.id].map { selectedSessionID == $0 } ?? false,
                        isActive: isActive, discuss: { discuss(project) }, createTask: { createTask(project) }) {
            ProjectTaskCardGrid(itemCount: hierarchy.roots.count, availableWidth: availableWidth) {
                ForEach(hierarchy.roots,id: \.self) { rootID in
                    VStack(alignment:.leading,spacing:6) {
                        ForEach(hierarchy.rowsByRoot[rootID] ?? []) { task in
                            VStack(alignment:.leading,spacing:6) {
                                card(task).frame(maxWidth:.infinity,alignment:.topLeading)
                                let count=max(task.hierarchy?.childCount ?? 0,hierarchy.childCounts[task.id] ?? 0)
                                if count>0 {
                                    Button {
                                        if !expandedChildGroups.insert(task.id).inserted {expandedChildGroups.remove(task.id)}
                                    } label:{Label("\(count) \(L10n("子任务"))",systemImage:expandedChildGroups.contains(task.id) ? "chevron.down" : "chevron.right")}
                                    .font(.caption).buttonStyle(.corptieInline)
                                    .accessibilityLabel(L10n(expandedChildGroups.contains(task.id) ? "收起子任务" : "展开子任务"))
                                }
                            }.padding(.leading,CGFloat(min(hierarchy.depths[task.id] ?? 0,6))*14)
                        }
                    }
                }
            }
        }

        .modifier(groupInteraction(for: project.id, availableWidth: availableWidth))
    }

    private func groupInteraction(for id: String, availableWidth: CGFloat) -> CanvasGroupCardModifier {
        CanvasGroupCardModifier(
            beginDrag: {
                viewportState.cancelAutomaticEntry()
                if canvasDrag.begin(id: id, frames: layoutSnapshot.frames, reducedMotion: reduceMotion) { frontProjectID = id }
            },
            updateDrag: { canvasDrag.update(id: id, translation: $0) },
            cancelDrag: { canvasDrag.cancel() },
            finishDrag: {
                canvasDrag.finish(id: id, width: availableWidth, order: canvasOrder) { frames in
                    commitCanvasPositions(frames, anchorID: id)
                }
            })
    }

    private func card(_ task: CorptieTask) -> some View {
        let session = sessionByTask[task.id] ?? ConsoleTaskSelectionPolicy.session(for: task, in: sessions)
        let execution = session?.executionTaskStatus ?? task.executionStatus.flatMap(TaskStatus.init(rawValue:))
        let needsAttention = session?.attention != nil || ConsoleAttentionPolicy.currentSummary(task, session: session)?.intervention == "required"
        return Button {
            if let selectedTaskID { clickHistory.visit(selectedTaskID) }
            clickHistory.visit(task.id)
            openTask(task, session)
        } label: {
            ConsoleConversationCardLabel(title: task.title, execution: execution, needsAttention: needsAttention,
                status: status(task, session), isSelected: selectedTaskID == task.id,
                isFixed: displayPreferences.taskIDs.contains(task.id), hasScheduledWake: task.hasPendingScheduledWake == true,
                isUnread: session.map(isSessionUnread) ?? false, isActive: isActive, session: session) {
                interventionSummary(task, session: session)
            }
        }
        .buttonStyle(SessionSelectionPressStyle()).consoleHoverFeedback().disabled(task.deletionStatus == "deleting").contextMenu {
            Button("暂不处理") {
                displayPreferences.setFixed(false, taskID: task.id)
                deferred[task.id] = ConsoleAttentionPolicy.receipt(task, session: session)
                if let data = try? JSONEncoder().encode(deferred) {
                    CorptieAppEnvironment.userDefaults.set(data, forKey: Self.deferredKey)
                }
                if selectedTaskID == task.id { returnAfterDeferring(task.id) }
                rebuild()
            }
            .disabled(ConsoleAttentionPolicy.input(task, session: session, selected: false, deferred: false).running)
            .help("立即从本机重点面板移出；若正在浏览，返回上次点击的可用卡片。新回复或新事项出现后重新显示。")
            Divider()
            taskMenu(task)
        }
    }

    private func isDeferred(_ task: CorptieTask) -> Bool {
        if displayPreferences.taskIDs.contains(task.id) { return false }
        guard let receipt = deferred[task.id] else { return false }
        let session = sessionByTask[task.id] ?? ConsoleTaskSelectionPolicy.session(for: task, in: sessions)
        return receipt == ConsoleAttentionPolicy.receipt(task, session: session)
    }

    private func returnAfterDeferring(_ id: String) {
        let projectIDs = Set(projects.map(\.id))
        let candidates = Dictionary((tasks + pageTasks).filter { task in
            (task.sessionPurpose ?? .ordinary) == .ordinary && task.id != id && task.archived != true && task.deletionStatus == nil
                && projectIDs.contains(task.projectId) && !isDeferred(task)
                && (query.isEmpty || task.title.localizedCaseInsensitiveContains(query)
                    || projects.first(where: { $0.id == task.projectId })?.name.localizedCaseInsensitiveContains(query) == true)
        }.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        guard let previous = clickHistory.dismiss(id, eligible: Set(candidates.keys)),
              let task = candidates[previous] else { clearSelection(); return }
        let session = sessionByTask[task.id] ?? ConsoleTaskSelectionPolicy.session(for: task, in: sessions)
        openTask(task, session)
    }

    @ViewBuilder
    private func interventionSummary(_ task: CorptieTask, session: TaskSession?) -> some View {
        let summary = ConsoleAttentionPolicy.currentSummary(task, session: session)
        let decision = ConsoleAttentionPolicy.attentionDecision(task, session: session)
        let systemAction = ConsoleAttentionPolicy.requiresSystemAction(session)
        if decision == .required || systemAction {
            let current = summary?.intervention == "required"
            let reason = systemAction ? (session?.attention?.reason ?? "等待选择或授权") :
                current ? (summary?.reason ?? "") :
                (task.userSummary?.content?.retainedAttention?.reason ?? task.userSummary?.content?.reason ?? "")
            let text = TaskCardSituationText.compact(reason, historical: !current && !systemAction)
            Text(text).font(.system(size: 11)).foregroundStyle(.secondary).lineLimit(4)
                .help(reason)
        } else {
            let text = TaskCardSummaryPreview.text(content: task.userSummary?.content,
                isCurrent: summary != nil, sessionSummary: session?.summary)
            Text(text).font(.system(size: 11)).foregroundStyle(.secondary).lineLimit(4)
                .help(text)
        }
    }

    private func status(_ task: CorptieTask, _ session: TaskSession?) -> String {
        if browsing == nil, !residentTaskIDs.contains(task.id) { return "已移出活动集合 · 刷新后收起" }
        if task.archived == true { return "已归档" }
        if task.lifecycleState == "done" { return "已完成 · 验证情况见详情" }
        switch session?.attention?.kind {
        case "choice": return "等待选择"
        case "failed": return "执行失败"
        case "blocked": return "执行受阻 · 原因待确认"
        default: break
        }
        let execution = session?.executionTaskStatus ?? task.executionStatus.flatMap(TaskStatus.init(rawValue:))
        if execution == .running { return "执行中" }
        if execution == .failed { return "执行失败" }
        if execution == .blocked { return "执行受阻" }
        if ConsoleAttentionPolicy.awaitsInitialInstruction(task, session: session) { return "等待接收指令" }
        if ConsoleAttentionPolicy.currentSummary(task, session: session)?.intervention == "required" { return "需要介入" }
        if task.hasPendingScheduledWake == true { return "等待计划唤醒" }
        if session?.executionTaskStatus == .cancelled { return "已停止" }
        return session == nil ? "尚无可用会话" : "当前未执行"
    }

    private func loadPage(_ project: Project, reset: Bool) {
        guard !isLoading else { return }
        isLoading = true
        loadError = nil
        let generation = UUID()
        browseGeneration = generation
        let nextCursor = reset ? nil : cursor
        Task { @MainActor in
            do {
                var url = URLComponents(url: CorptieAppEnvironment.backendBaseURL.appending(path: "projects/\(project.id)/tasks"), resolvingAgainstBaseURL: false)!
                url.queryItems = [URLQueryItem(name: "limit", value: "50"), URLQueryItem(name: "includeCompleted", value: "true")]
                if let nextCursor { url.queryItems?.append(URLQueryItem(name: "cursor", value: nextCursor)) }
                let (data, response) = try await URLSession.shared.data(from: url.url!)
                guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.badServerResponse) }
                let page = try JSONDecoder().decode(CorptieTaskListEnvelope.self, from: data)
                guard generation == browseGeneration else { return }
                let known = Set(pageTasks.map(\.id))
                let visiblePage = page.tasks.filter { ($0.sessionPurpose ?? .ordinary) == .ordinary }
                pageTasks = reset ? visiblePage : pageTasks + visiblePage.filter { !known.contains($0.id) }
                cursor = page.nextCursor
                hasMore = page.hasMore == true
            } catch {
                guard generation == browseGeneration else { return }
                loadError = "加载失败，请重试"
            }
            if generation == browseGeneration { isLoading = false }
        }
    }
}

/// Keep hover state within one Project card, not the workspace projection.
private struct CompactProjectCard<Content: View>: View {
    let project: Project
    let isChatRunning: Bool
    let isChatSelected: Bool
    let isActive: Bool
    let discuss: () -> Void
    let createTask: () -> Void
    @ViewBuilder let content: Content
    @State private var isHovering = false
    @FocusState private var isCreateTaskFocused: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
                HStack(spacing: 6) {
                    ObjectiveAvatarView(objectiveID: project.id, name: project.name, avatarPath: project.avatarPath, size: 14)
                    Text(project.displayName).font(.system(size: 10, weight: .medium)).foregroundStyle(.secondary).lineLimit(2)
                }
                if let target = AppStateStore.shared.deviceProjects.target(project.id) {
                    ProjectDeviceBadge(name: target.host.label)
                    Button(L10n("加载任务")) {
                        Task { await AppStateStore.shared.deviceProjects.load(project.id) }
                    }.buttonStyle(.corptieLink)
                } else {
                    Button(action: discuss) {
                        Text("讨论")
                            .font(.system(size: 10, weight: isChatSelected ? .semibold : .regular))
                            .foregroundStyle(isChatSelected ? Color.accentColor : Color.secondary)
                            .padding(.horizontal, 7)
                            .frame(height: 19)
                            .background {
                                RoundedRectangle(cornerRadius: 6, style: .continuous)
                                    .fill(isChatSelected ? Color.accentColor.opacity(0.16) : Color.secondary.opacity(0.07))
                            }
                            .contentShape(Rectangle())
                    }
                        .buttonStyle(SessionSelectionPressStyle())
                        .consoleHoverFeedback()
                        .fixedSize()
                        .overlay { ConsoleDiscussionActivityIndicator(isRunning: isChatRunning, isActive: isActive) }
                        .accessibilityValue(isChatSelected ? L10n("Selected") : "")
                        .help("打开项目讨论")
                }
                Spacer(minLength: 8)
                Button(action: createTask) {
                    Image(systemName: "plus")
                        .font(.system(size: 10, weight: .semibold))
                        .frame(width: 20, height: 18)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.corptieContainer)
                .consoleHoverFeedback()
                .focused($isCreateTaskFocused)
                .opacity(isHovering || isCreateTaskFocused ? 1 : 0)
                .accessibilityLabel(L10nFormat("Create Task in %@", project.displayName))
                .help(L10nFormat("Create Task in %@", project.displayName))
            }
            .frame(maxWidth: .infinity, alignment: .topLeading)
            content
        }
        .onHover { isHovering = $0 }
    }
}

/// Project and Chat share the same surface and whole-card drag interaction.
struct CanvasGroupCardModifier: ViewModifier {
    @Environment(\.projectCanvasInteractionTransform) private var interactionTransform
    let beginDrag: () -> Void
    let updateDrag: (CGSize) -> Void
    let cancelDrag: () -> Void
    let finishDrag: () -> Void
    @State private var dragging = false
    @GestureState private var gestureActive = false

    func body(content: Content) -> some View {
        content.padding(.horizontal, 12)
        .padding(.vertical, 6)
        .frame(maxWidth: .infinity, alignment: .leading)
        .fixedSize(horizontal: false, vertical: true)
        .modifier(ConversationSkinSurface(role: .project, radius: 12,
            legacyFill: CorptiePalette.projectCardSurface))
        .contentShape(Rectangle())
        // Apply to the whole card, including Task buttons. The nonzero distance
        // leaves ordinary clicks intact; a recognized drag takes precedence.
        .highPriorityGesture(DragGesture(minimumDistance: 4, coordinateSpace: .global)
            .updating($gestureActive) { _, active, _ in active = true }
            .onChanged { value in
                if !dragging { dragging = true; beginDrag() }
                updateDrag(ProjectCanvasCamera.worldDelta(value.translation, scale: interactionTransform?.scale ?? 1))
            }
            .onEnded { value in
                updateDrag(ProjectCanvasCamera.worldDelta(value.translation, scale: interactionTransform?.scale ?? 1))
                finishDrag()
                dragging = false
            }, including: .all)
        .onChange(of: gestureActive) { _, active in
            if !active && dragging { dragging = false; cancelDrag() }
        }
        .onDisappear { dragging = false }
    }
}

private struct CardSessionKey: Equatable {
    let id: String
    let projectID: String?
    let isProjectChat: Bool
    let taskID: String?
    let status: TaskStatus
    let attention: SessionAttention?
    let archived: Bool?
    let received: Int?
    let read: Int?
    let timelineRevision: Int?
    let lastMessageAt: String?

    init(_ session: TaskSession) {
        id = session.id
        projectID = session.projectId
        isProjectChat = session.resolvedSessionKind == .projectChat
        taskID = session.taskId
        status = session.executionTaskStatus
        attention = session.attention
        archived = session.archived
        received = session.lastAgentMessageSequence
        read = session.lastReadMessageSequence
        timelineRevision = session.timelineRevision
        lastMessageAt = session.lastMessageAt
    }
}
