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

struct ProjectCanvasRequest: Equatable, Sendable {
    let entities: UInt64
    let devices: UInt64
    let sessions: UInt64
    let selectedWorkerSessionID: String?
    let query: String
    let sort: ProjectOutlineSort
    let archive: Bool
    let expanded: Set<String>
    let fixed: Set<String>
    let deferralRevision: UInt64
}

struct CanvasTaskHierarchyProjection: Sendable {
    var roots: [String] = []
    var rowsByRoot: [String: [CorptieWorkerSession]] = [:]
    var depths: [String: Int] = [:]
    var childCounts: [String: Int] = [:]
}

struct ProjectCanvasSnapshot: Sendable {
    var members: [String: [String]] = [:]
    var order: [String] = []
    var projects: [Project] = []
    var chats: [TaskSession] = []
    var runningDiscussions: Set<String> = []
    var discussionIDs: [String: String] = [:]
    var hierarchy: [String: CanvasTaskHierarchyProjection] = [:]
    var tasksByID: [String: CorptieWorkerSession] = [:]
    var attentionCount = 0
    var deferred: [String: ConsoleAttentionPolicy.Receipt] = [:]
    var usedMainThread = false
}

/// Prepare attention membership and layout inputs together. The view retains
/// live selection, hit testing, drag positions and the previous valid canvas.
actor ProjectCanvasPlanner {
    func prepare(_ request: ProjectCanvasRequest, projects: [Project], tasks: [CorptieWorkerSession],
                 orderedIDs: [String], lookup: TaskSessionLookup,
                 previous: ProjectCanvasSnapshot, deferred: [String: ConsoleAttentionPolicy.Receipt])
        -> ProjectCanvasSnapshot? {
        guard !Task.isCancelled else { return nil }
        var next = ProjectCanvasSnapshot()
        next.usedMainThread = Thread.isMainThread
        var activity: [String: String] = [:]
        var chats: [TaskSession] = []
        for id in orderedIDs {
            guard !Task.isCancelled else { return nil }
            guard let session = lookup.byID[id], !session.isCoordinationShadow else { continue }
            if let workerSessionID = session.workerSessionId, let date = session.lastMessageAt {
                activity[workerSessionID] = max(date, activity[workerSessionID] ?? "")
            }
            guard session.archived != true else { continue }
            if session.resolvedSessionKind == .projectChat, let projectID = session.projectId {
                if next.discussionIDs[projectID] == nil { next.discussionIDs[projectID] = id }
                if session.executionTaskStatus == .running { next.runningDiscussions.insert(projectID) }
            } else if session.resolvedSessionKind == .assistantChat,
                      request.query.isEmpty || session.title.localizedCaseInsensitiveContains(request.query) {
                chats.append(session)
            }
        }
        next.chats = request.sort.ordered(chats, id: { $0.id }, title: { $0.title },
            updatedAt: { $0.updatedAt }, activityAt: { $0.lastMessageAt })
        next.deferred = deferred.filter { !request.fixed.contains($0.key) }
        next.tasksByID = Dictionary(tasks.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
        let grouped = Dictionary(grouping: tasks.filter { ($0.sessionPurpose ?? .ordinary) == .ordinary }, by: \.projectId)
        let byID = Dictionary(projects.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
        next.order = previous.order.filter { byID[$0] != nil }
        let known = Set(next.order)
        next.order.append(contentsOf: projects.filter { !known.contains($0.id) }.map(\.id))
        for projectID in next.order {
            guard !Task.isCancelled, let project = byID[projectID] else { return nil }
            var wanted: [String] = []
            for task in grouped[projectID] ?? [] {
                guard !Task.isCancelled else { return nil }
                let session = lookup.currentSession(for: task)
                let receipt = ConsoleAttentionPolicy.receipt(task, session: session)
                if session != nil, next.deferred[task.id] != receipt { next.deferred[task.id] = nil }
                if request.archive {
                    if task.archived == true { wanted.append(task.id) }
                    continue
                }
                var input = ConsoleAttentionPolicy.input(task, session: session,
                    selected: task.id == request.selectedWorkerSessionID, deferred: next.deferred[task.id] == receipt)
                let automaticallyVisible = ConsoleAttentionPolicy.shouldShow(input)
                input.fixedDisplay = request.fixed.contains(task.id)
                if ConsoleAttentionPolicy.shouldShow(input) {
                    if automaticallyVisible && !input.running && !input.deferred { next.attentionCount += 1 }
                    wanted.append(task.id)
                }
            }
            let wantedIDs = Set(wanted)
            var ids = (previous.members[projectID] ?? []).filter { wantedIDs.contains($0) }
            let retained = Set(ids)
            ids.append(contentsOf: wanted.filter { !retained.contains($0) })
            next.members[projectID] = ids
            let showAll = request.query.isEmpty || project.displayName.localizedCaseInsensitiveContains(request.query)
            let visible = ids.compactMap { next.tasksByID[$0] }.filter {
                ($0.archived == true) == request.archive && (showAll || $0.title.localizedCaseInsensitiveContains(request.query))
            }
            guard !visible.isEmpty || (ClientWorkspaceScope.isScoped(projectID) && !request.archive && showAll) else { continue }
            next.projects.append(project)
            var candidates = request.sort.ordered(visible, id: { $0.id }, title: { $0.title }, updatedAt: { $0.updatedAt },
                activityAt: { activity[$0.id] }, prioritizesActivity: true)
            var seen = Set(candidates.map(\.id))
            var offset = 0
            while offset < candidates.count {
                if let id = candidates[offset].parentWorkerSessionId, seen.insert(id).inserted,
                   let parent = next.tasksByID[id], parent.projectId == projectID { candidates.append(parent) }
                offset += 1
            }
            let nodes = candidates.map { TaskHierarchyIndex.Node(id: $0.id, projectId: projectID, parentWorkerSessionId: $0.parentWorkerSessionId) }
            let index = TaskHierarchyIndex(nodes: nodes)
            let order = TaskHierarchyIndex.visibleOrder(nodes: nodes, expanded: request.query.isEmpty ? request.expanded : seen)
            var hierarchy = CanvasTaskHierarchyProjection(roots: index.rootIDsByProject[projectID] ?? [],
                depths: index.depthByWorkerSessionID, childCounts: index.childrenByParentID.mapValues(\.count))
            for id in order {
                if let root = index.rootByWorkerSessionID[id], let task = next.tasksByID[id] {
                    hierarchy.rowsByRoot[root, default: []].append(task)
                }
            }
            next.hierarchy[projectID] = hierarchy
        }
        return next
    }
}

/// No transcript reads or per-card observers. Index on collection changes,
/// derive attention membership without changing the selected conversation.
struct ConsoleCardWorkspace<TaskMenu: View>: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    var isActive = true
    let projects: [Project]
    let tasks: [CorptieWorkerSession]
    let sessionIndex: SessionIndexStore
    var entityRevision: UInt64 = 0
    var deviceRevision: UInt64 = 0
    var sessionRevision: UInt64 = 0
    let selectedWorkerSessionID: String?
    var selectedSessionID: String? = nil
    let query: String
    var sortMode: ProjectOutlineSort = .standard
    var showsArchive = false
    @Binding var attentionCount: Int
    let openChat: (TaskSession) -> Void
    let createChat: () -> Void
    let openTask: (CorptieWorkerSession, TaskSession?) -> Void
    let clearSelection: () -> Void
    let discuss: (Project) -> Void
    let createTask: (Project) -> Void
    let taskMenu: (CorptieWorkerSession) -> TaskMenu
    @State private var planner = ProjectCanvasPlanner()
    @State private var canvas = ProjectCanvasSnapshot()
    @State private var expandedChildGroups: Set<String> = []
    @State private var deferralRevision: UInt64 = 0
    @State private var hasPreparedCanvas = false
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
    private var canInitializeCanvas: Bool {
        hasPreparedCanvas && (reachable || !projects.isEmpty || !sessionIndex.orderedIDs.isEmpty)
    }
    private var effectiveCanvasPositions: [String: CGPoint] { filteredCanvasPositions ?? canvasPositions }
    private var canvasOrder: [String] {
        (showsArchive ? [] : [Self.chatCardID]) + canvas.projects.map(\.id)
    }
    private var selectedCardID: String? {
        if let selectedWorkerSessionID, let task = canvas.tasksByID[selectedWorkerSessionID] {
            return task.projectId
        }
        guard let selectedSessionID, let session = sessionIndex.row(id: selectedSessionID)?.session else { return nil }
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
    @State private var browsing: Project?
    @State private var pageTasks: [CorptieWorkerSession] = []
    @State private var cursor: String?
    @State private var hasMore = false
    @State private var isLoading = false
    @State private var loadError: String?
    @State private var browseGeneration = UUID()
    @State private var reachable = AppStateStore.shared.isReachable
    @State private var syncError = AppStateStore.shared.syncError
    @State private var counts: [String: (attention: Int, running: Int)] = [:]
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
                Text(L10n("同步尚未就绪，状态和数量可能不是最新")).font(.caption).foregroundStyle(.orange)
            }
            if browsing != nil {
                    Button(L10n("返回"), systemImage: "arrow.left") {
                        browseGeneration = UUID()
                        browsing = nil
                        isLoading = false
                    }
                    .buttonStyle(.corptieActionRow)
                    .padding(.horizontal, 10)
            }
                    GeometryReader { viewport in
                            if let browsing {
                              ScrollView {
                               LazyVStack(alignment: .leading, spacing: 12) {
                                Text(browsing.name).font(.headline)
                                ForEach(pageTasks.filter { !cleanup.hiddenWorkerSessionIDs.contains($0.id) && !isDeferred($0) }) { task in
                                    card(task)
                                        .taskSessionCleanupRow(cleanup, workerSessionID: task.id, sessionID: task.currentSessionId, title: task.title)
                                }
                                if let loadError { Text(loadError).foregroundStyle(.red) }
                                if hasMore || loadError != nil {
                                    Button(isLoading ? L10n("加载中…") : L10n("加载更多")) { loadPage(browsing, reset: false) }
                                        .buttonStyle(.corptieActionRow)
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
                                    ConsoleChatCanvasCard(sessions: canvas.chats, selectedSessionID: selectedSessionID,
                                        isActive: isActive, openChat: openChat, createChat: createChat)
                                        .modifier(groupInteraction(for: Self.chatCardID, availableWidth: max(1, viewport.size.width - 20)))
                                        .modifier(ProjectCanvasMotionModifier(motion: canvasDrag.motion(for: Self.chatCardID),
                                            frozenSize: canvasDrag.snapshot[Self.chatCardID]?.size))
                                        .zIndex(frontProjectID == Self.chatCardID ? 1 : 0)
                                        .layoutValue(key: ProjectPackingID.self, value: Self.chatCardID).id(Self.chatCardID)
                                    }
                                    ForEach(canvas.projects) { project in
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
        .task(id: canvasRequest) {
            guard let request = canvasRequest else { return }
            let hidden = cleanup.hiddenWorkerSessionIDs
            let result = await planner.prepare(request, projects: projects, tasks: hidden.isEmpty ? tasks : tasks.filter { !hidden.contains($0.id) },
                orderedIDs: sessionIndex.orderedIDs.filter { AppStateStore.shared.deviceProjects.includes($0) }, lookup: sessionIndex.taskSessionLookup,
                previous: canvas, deferred: deferred)
            guard !Task.isCancelled, let result, request == canvasRequest else { return }
            canvas = result
            hasPreparedCanvas = true
            if attentionCount != result.attentionCount { attentionCount = result.attentionCount }
            if result.deferred != deferred {
                deferred = result.deferred
                if let data = try? JSONEncoder().encode(deferred) {
                    CorptieAppEnvironment.userDefaults.set(data, forKey: Self.deferredKey)
                }
            }
        }
        .onDisappear { canvasDrag.cancel() }
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didResignActiveNotification)) { _ in canvasDrag.cancel() }
        .onChange(of: isActive ? Set(canvas.projects.map(\.id)) : []) { _, _ in canvasDrag.cancel() }
        .onChange(of: query) { _, _ in filteredCanvasPositions = nil }
        .onChange(of: showsArchive) { _, _ in filteredCanvasPositions = nil }
        .onChange(of: browsing?.id) { _, next in
            if next == nil { viewportState.prepareForEntry() }
        }
        .onChange(of: isActive) { _, active in
            if active { viewportState.prepareForEntry() }
            else { hasPreparedCanvas = false; viewportState.cancelAutomaticEntry(); canvasDrag.cancel() }
        }
        .onReceive(AppStateStore.shared.$isReachable.removeDuplicates()) { reachable = $0 }
        .onReceive(AppStateStore.shared.$syncError.removeDuplicates()) { syncError = $0 }
    }

    private var cleanup: TaskSessionCleanup { BackgroundTaskCenter.shared.taskSessionCleanup }

    private var canvasRequest: ProjectCanvasRequest? {
        guard isActive else { return nil }
        return ProjectCanvasRequest(entities: entityRevision &+ cleanup.revision, devices: deviceRevision,
            sessions: sessionRevision, selectedWorkerSessionID: selectedWorkerSessionID,
            query: query, sort: sortMode, archive: showsArchive, expanded: expandedChildGroups,
            fixed: displayPreferences.workerSessionIDs, deferralRevision: deferralRevision)
    }

    private var canvasOrigin: CGPoint {
        let points = canvasDrag.snapshot.isEmpty ? Array(effectiveCanvasPositions.values) : canvasDrag.snapshot.values.map(\.origin)
        return CGPoint(x: min(0, points.map(\.x).min() ?? 0), y: min(0, points.map(\.y).min() ?? 0))
    }

    private static var chatCardID: String { "canvas:assistant-chats" }
    private func group(_ project: Project, availableWidth: CGFloat) -> some View {
        let hierarchy = canvas.hierarchy[project.id] ?? CanvasTaskHierarchyProjection()
        return
        CompactProjectCard(project: project, isChatRunning: canvas.runningDiscussions.contains(project.id),
                        isChatSelected: canvas.discussionIDs[project.id].map { selectedSessionID == $0 } ?? false,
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
                            }
                            .taskSessionCleanupRow(cleanup, workerSessionID: task.id, sessionID: task.currentSessionId, title: task.title)
                            .padding(.leading,CGFloat(min(hierarchy.depths[task.id] ?? 0,6))*14)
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

    private func card(_ task: CorptieWorkerSession) -> some View {
        let session = sessionIndex.taskSessionLookup.currentSession(for: task)
        let execution = session?.executionTaskStatus ?? task.executionStatus.flatMap(TaskStatus.init(rawValue:))
        let needsAttention = session?.attention != nil || ConsoleAttentionPolicy.currentSummary(task, session: session)?.intervention == "required"
        return Button {
            if let selectedWorkerSessionID { clickHistory.visit(selectedWorkerSessionID) }
            clickHistory.visit(task.id)
            openTask(task, session)
        } label: {
            ConsoleConversationCardLabel(title: task.title, execution: execution, needsAttention: needsAttention,
                status: status(task, session), isSelected: selectedWorkerSessionID == task.id,
                isFixed: displayPreferences.workerSessionIDs.contains(task.id), hasScheduledWake: task.hasPendingScheduledWake == true,
                isUnread: session.map(isSessionUnread) ?? false, isActive: isActive, session: session) {
                interventionSummary(task, session: session)
            }
        }
        .buttonStyle(SessionSelectionPressStyle()).consoleHoverFeedback().disabled(task.deletionStatus == "deleting").contextMenu {
            Button(L10n("暂不处理")) {
                displayPreferences.setFixed(false, workerSessionID: task.id)
                deferred[task.id] = ConsoleAttentionPolicy.receipt(task, session: session)
                if let data = try? JSONEncoder().encode(deferred) {
                    CorptieAppEnvironment.userDefaults.set(data, forKey: Self.deferredKey)
                }
                if selectedWorkerSessionID == task.id { returnAfterDeferring(task.id) }
                deferralRevision &+= 1
            }
            .disabled(ConsoleAttentionPolicy.input(task, session: session, selected: false, deferred: false).running)
            .help(L10n("立即从本机重点面板移出；若正在浏览，返回上次点击的可用卡片。新回复或新事项出现后重新显示。"))
            Divider()
            taskMenu(task)
        }
    }

    private func isDeferred(_ task: CorptieWorkerSession) -> Bool {
        if displayPreferences.workerSessionIDs.contains(task.id) { return false }
        guard let receipt = deferred[task.id] else { return false }
        let session = sessionIndex.taskSessionLookup.currentSession(for: task)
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
        let session = sessionIndex.taskSessionLookup.currentSession(for: task)
        openTask(task, session)
    }

    @ViewBuilder
    private func interventionSummary(_ task: CorptieWorkerSession, session: TaskSession?) -> some View {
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

    private func status(_ task: CorptieWorkerSession, _ session: TaskSession?) -> String {
        if browsing == nil, canvas.tasksByID[task.id] == nil { return "已移出活动集合 · 刷新后收起" }
        if task.archived == true { return "已归档" }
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
                var url = URLComponents(url: CorptieAppEnvironment.backendBaseURL.appending(path: "projects/\(project.id)/worker-sessions"), resolvingAgainstBaseURL: false)!
                url.queryItems = [URLQueryItem(name: "limit", value: "50"), URLQueryItem(name: "includeCompleted", value: "true")]
                if let nextCursor { url.queryItems?.append(URLQueryItem(name: "cursor", value: nextCursor)) }
                let (data, response) = try await URLSession.shared.data(from: url.url!)
                guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.badServerResponse) }
                let page = try JSONDecoder().decode(CorptieWorkerSessionListEnvelope.self, from: data)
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
                        Text(L10n("讨论"))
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
                        .help(L10n("打开项目讨论"))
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
