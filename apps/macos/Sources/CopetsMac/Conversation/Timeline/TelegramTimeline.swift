import SwiftUI
import CorptieConversation
import CorptieClientCore
@preconcurrency import TGUIKit

struct TelegramTimeline: NSViewRepresentable {
    let input: AppKitChatTimelineView
    var resizeMode = ConversationTextMeasurement.ResizeMode.configured
    #if CORPTIE_RESIZE_PROFILE
    var useMeasuredRowChanges = true
    var limitResizeWork = true
    #endif
    @State private var disclosureSession: String?
    @State private var disclosures: [String: ExecutionPhaseDisclosure] = [:]
    @State private var disclosureRevision: UInt64 = 0
    @Environment(\.conversationSkin) private var skin

    private struct RowVersion: Equatable, Sendable {
        let revision: Int
        let expanded: Bool
        let phase: ExecutionToolLabel?
        let identity: ConversationReplyIdentity?
        let streaming: Bool
        let actions: Bool
        let invalidate: Bool

        init(_ row: AppKitChatTimelineRow, invalidate: Bool = false) {
            revision = row.contentRevision
            expanded = row.isExpanded
            phase = row.phaseButtonLabel
            identity = row.replyIdentity
            streaming = row.isStreamingReply
            actions = row.showsReplyActions
            self.invalidate = invalidate
        }
    }

    @MainActor final class Coordinator: NSObject {
        let planner = ConversationTimelinePlanner()
        var planning: Task<Void, Never>?
        var session: String?
        var revision: UInt64?
        var disclosureRevision: UInt64 = 0
        var skin: ConversationSkin?
        var baseDirectory: String?
        var bottomCommand: Int?
        var models: [AppKitChatTimelineRow] = []
        var remainingPrefix = 0
        var historyFrame: CADisplayLink?
        var appendHistory: (() -> Void)?

        private var processTimer: Timer?
        private var processIndex: Int?
        private weak var processTable: TableView?
        fileprivate private(set) var processClockEnabled = false

        func updateProcessClock(in table: TableView, rows: [AppKitChatTimelineRow], enabled: Bool, rowsChanged: Bool) {
            // A text-only revision cannot introduce a running process. Remember
            // a negative lookup too, so an idle clock never scans the history.
            let changed = enabled != processClockEnabled
            guard changed || (enabled && rowsChanged) else { return }
            processClockEnabled = enabled
            if changed {
                let visible = table.visibleRows()
                if visible.location != NSNotFound {
                    for position in visible.location..<NSMaxRange(visible) where position < table.count {
                        (table.viewNecessary(at: position) as? TelegramTimelineRow)?.setProcessClockActive(enabled)
                    }
                }
            }
            guard let index = rows.lastIndex(where: {
                $0.nativeStyle == .process && $0.processState == .running && $0.processLayout != .tools
            }) else {
                stopProcessClock()
                return
            }
            // The bottom spacer is row zero; prepending older history preserves this index.
            let position = rows.count - index
            guard enabled, rows[index].processStartedAt != nil else {
                stopProcessClock()
                return
            }
            processIndex = position
            guard processTimer == nil else { return }
            let interval = ConversationProcessPresentation.elapsedRefreshInterval
            processTable = table
            let timer = Timer(timeInterval: interval, repeats: true) { [weak self] _ in
                MainActor.assumeIsolated {
                    guard let table = self?.processTable, table.window != nil, !table.isHiddenOrHasHiddenAncestor,
                          let index = self?.processIndex, index < table.count,
                          let view = table.viewNecessary(at: index) as? TelegramTimelineRow else { return }
                    view.refreshProcessElapsed()
                }
            }
            RunLoop.main.add(timer, forMode: .default)
            processTimer = timer
        }

        func stopProcessClock() {
            processTimer?.invalidate()
            processTimer = nil
            processIndex = nil
        }

        func stopHistoryPreparation() {
            historyFrame?.invalidate()
            historyFrame = nil
            appendHistory = nil
        }

        @objc func prepareHistoryFrame() { appendHistory?() }

        fileprivate func scheduleHistory(in table: TableView, makeItem: @escaping (Int) -> TelegramTimelineItem) {
            guard remainingPrefix > 0 else { return }
            appendHistory = { [weak self, weak table] in
                guard let self, let table else { return }
                guard table.window != nil, !table.isHiddenOrHasHiddenAncestor else { return }
                let deadline = CACurrentMediaTime() + 0.002
                var additions: [(Int, TableRowItem)] = []
                repeat {
                    remainingPrefix -= 1
                    additions.append((table.count + additions.count, makeItem(remainingPrefix)))
                } while remainingPrefix > 0 && CACurrentMediaTime() < deadline
                table.merge(with: TableUpdateTransition(deleted: [], inserted: additions, updated: [],
                    state: .saveVisible(.upper, false)))
                if remainingPrefix == 0 {
                    stopHistoryPreparation()
                    if nearTop != nil { scheduleLatestReport(in: table, checkUnderfill: true) }
                }
            }
            let link = table.displayLink(target: self, selector: #selector(prepareHistoryFrame))
            historyFrame = link
            link.add(to: .main, forMode: .default)
        }
        var requestEarlierFromWheel: (() -> Void)?
        var nearTop: ((TableView) -> Void)?
        var reportLatest: ((Bool) -> Void)?
        private var latestReportScheduled = false
        private var checkUnderfillPending = false
        var requestedUnderfillAt: String?
        var historyRequestEpoch = 0
        fileprivate var deferredTail: (item: TelegramTimelineItem, distance: CGFloat)?

        // Coordinate zero is the latest edge. The composer obscures the bottom
        // of the clip, and its clearance is already included in the spacer.
        private func distanceToTail(in table: TableView) -> CGFloat? {
            guard !table.isAtBottom, table.count > 1 else { return nil }
            let viewport = table.clipView.bounds
            let reply = table.rectOf(index: 1)
            guard viewport.height > 0, reply.intersects(viewport) else { return nil }
            return viewport.minY + bottom.clearance - reply.minY
        }

        fileprivate func deferTail(_ item: TelegramTimelineItem, in table: TableView) -> Bool {
            let next = item.row
            guard next.nativeStyle == .agent, next.processCount == nil,
                  let shown = (table.optionalItem(at: 1) as? TelegramTimelineItem)?.row,
                  shown.isStreamingReply, shown.id == next.id, shown.sessionID == next.sessionID,
                  shown.contentSurfaceRole == .assistant, next.contentSurfaceRole == .assistant,
                  shown.isExpanded == next.isExpanded, shown.showsHeader == next.showsHeader,
                  shown.images.isEmpty, next.images.isEmpty else { return false }
            if next.isStreamingReply {
                guard shown.isCommentary == next.isCommentary, shown.replyIdentity == next.replyIdentity,
                      next.nativeText.utf8.count > shown.nativeText.utf8.count else { return false }
            }
            let scrollingDistance = table.clipView.isAnimateScrolling ? deferredTail?.distance : nil
            guard let distance = distanceToTail(in: table) ?? scrollingDistance, distance > 1,
                  next.nativeText.hasPrefix(shown.nativeText) else { return false }
            // Keep the live model current without changing the mounted text.
            // Preserve the previous distance until the queued scroll report:
            // an append can arrive after a wheel event but before that report.
            deferredTail = (item, deferredTail?.distance ?? distance)
            // A partial message can become a final answer with different
            // presentation flags. Commit it outside the SwiftUI layout pass.
            if !next.isStreamingReply { scheduleLatestReport(in: table) }
            return true
        }

        func revealTailIfNeeded(in table: TableView, navigating: Bool = false) {
            guard let (item, previous) = deferredTail, navigating || !table.clipView.isAnimateScrolling else { return }
            if !navigating, item.row.isStreamingReply, let distance = distanceToTail(in: table), distance > 1 {
                // Prefetch one screen only when moving towards the end. A
                // stationary reader half a screen away needs no new layout.
                if distance > previous { deferredTail?.distance = distance }
                guard distance <= table.clipView.bounds.height, distance < previous - 0.5 else { return }
            }
            deferredTail = nil
            guard table.optionalItem(at: 1)?.stableId == item.stableId else { return }
            readingSpace?.replaceStreamingItem(item, at: 1)
        }

        func scheduleLatestReport(in table: TableView, checkUnderfill: Bool = false) {
            if checkUnderfill { checkUnderfillPending = true }
            guard !latestReportScheduled else { return }
            latestReportScheduled = true
            DispatchQueue.main.async { [weak self, weak table] in
                guard let self else { return }
                latestReportScheduled = false
                let shouldCheck = checkUnderfillPending
                checkUnderfillPending = false
                if let table {
                    revealTailIfNeeded(in: table)
                    let latest = table.isAtBottom
                    reportLatest?(latest)
                    // The document rect can be stretched to the whole viewport.
                    // The oldest row includes the composer spacer below it.
                    if shouldCheck, latest, let nearTop, remainingPrefix == 0,
                       let oldest = models.first?.id, requestedUnderfillAt != oldest,
                       !initialRestorePending, bottom.readingHeight <= 0.5, table.count > 1,
                       table.window != nil, !table.isHiddenOrHasHiddenAncestor, !table.inLiveResize,
                       table.rectOf(index: table.count - 1).maxY + table.contentInsets.top
                           < table.clipView.bounds.height - 0.5 {
                        // A merge and the scroll it causes can settle on
                        // different run-loop turns for the same leading row.
                        requestedUnderfillAt = oldest
                        nearTop(table)
                    }
                }
            }
        }

        var positionChanged: ((AppKitChatTimelinePosition) -> Void)?
        var positionPublication: DispatchWorkItem?
        var lastPosition: AppKitChatTimelinePosition?
        var initialRestorePending = true
        var pendingPosition: AppKitChatTimelinePosition?
        var restoreScheduled = false

        func scheduleRestore(in table: TableView) {
            guard !restoreScheduled, initialRestorePending, pendingPosition != nil else { return }
            restoreScheduled = true
            DispatchQueue.main.async { [weak self, weak table] in
                guard let self else { return }
                restoreScheduled = false
                guard initialRestorePending, let position = pendingPosition, let table, table.window != nil,
                      table.frame.height > 0, table.clipView.bounds.height > 0,
                      table.item(stableId: position.rowID) != nil else { return }
                initialRestorePending = false
                pendingPosition = nil
                guard let item = table.item(stableId: position.rowID),
                      let index = table.index(of: item), let list = table.documentView as? NSTableView else { return }
                list.scrollRowToVisible(index)
                list.layoutSubtreeIfNeeded()
                let clip = table.clipView
                var visible = clip.bounds
                visible.origin.y = list.rect(ofRow: index).maxY - visible.height
                    + table.contentInsets.top - CGFloat(position.offset)
                clip.updateBounds(to: clip.constrainBoundsRect(visible).origin, cancel: true)
                table.reflectScrolledClipView(clip)
            }
        }
        var searchRevision: Int?
        var navigationRevision: Int?
        var turnRevision: Int?

        func schedulePosition(in table: TableView) {
            positionPublication?.cancel()
            let publication = DispatchWorkItem { [weak self, weak table] in
                guard let self, let table, table.window != nil else { return }
                let range = table.visibleRows()
                guard range.location != NSNotFound, range.length > 0 else { return }
                let index = min(table.count, NSMaxRange(range)) - 1
                guard index > 0, let item = table.optionalItem(at: index) as? TelegramTimelineItem else { return }
                let anchor = item.row.processParentID.flatMap { table.item(stableId: $0) as? TelegramTimelineItem } ?? item
                let rect = table.rectOf(index: anchor.index)
                let viewport = table.clipView.bounds
                let position = AppKitChatTimelinePosition(rowID: anchor.row.id,
                    offset: Double(rect.maxY - viewport.maxY + table.contentInsets.top),
                    absoluteScrollY: Double(max(0, table.documentSize.height - viewport.maxY)),
                    followsLatest: table.isAtBottom)
                if position != lastPosition {
                    lastPosition = position
                    positionChanged?(position)
                }
            }
            positionPublication = publication
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.12, execute: publication)
        }
        fileprivate let bottom = TelegramTimelineBottomItem(.zero, stableId: 0)
        var readingSpace: ChatReadingSpace?

        func applyClearance(_ value: CGFloat, to table: TableView) {
            guard bottom.clearance != value, let readingSpace else { return }
            readingSpace.perform {
                bottom.clearance = value
                if let needed = readingSpace.required() { readingSpace.adopt(needed) }
                table.noteHeightOfRow(0, false)
            }
        }

    }

    func sizeThatFits(_ proposal: ProposedViewSize, nsView: TableView, context: Context) -> CGSize? {
        let size = proposal.replacingUnspecifiedDimensions()
        return CGSize(width: size.width.isFinite ? max(0, size.width) : 10,
                      height: size.height.isFinite ? max(0, size.height) : 10)
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeNSView(context: Context) -> TableView {
        let table = TelegramTimelineTableView(frame: NSRect(x: 0, y: 0, width: 480, height: 320), isFlipped: false)
        #if CORPTIE_RESIZE_PROFILE
        table.useMeasuredRowChanges = useMeasuredRowChanges
        table.limitResizeWork = limitResizeWork
        #endif
        table.allowsProsePreview = resizeMode == .preview
        table.mergesSaveVisibleInOneGroup = true
        table.getBackgroundColor = { .clear }
        let state = context.coordinator
        var viewportSize = CGSize.zero
        table.didLayoutViewport = { [weak state] table in
            if viewportSize != table.bounds.size {
                viewportSize = table.bounds.size
                // A viewport resize only changes reserved space. Going through
                // a content transition here would animate stationary messages.
                state?.readingSpace?.viewportDidResize()
                let check = state?.nearTop != nil && !table.inLiveResize
                if check || state?.deferredTail != nil { state?.scheduleLatestReport(in: table, checkUnderfill: check) }
            }
            state?.scheduleRestore(in: table)
        }
        table.resizesRowFramesInPlace = true
        table.rendererManagesWidthChanges = true
        table.useAutomaticRowHeights { [weak table] item, nativeTable in
            if let message = item as? TelegramTimelineItem {
                let identifier = NSUserInterfaceItemIdentifier("chat.message")
                let cell = nativeTable.makeView(withIdentifier: identifier, owner: nil) as? TelegramMessageCell ?? TelegramMessageCell()
                cell.identifier = identifier
                cell.timeline = table
                cell.bind(message, width: nativeTable.tableColumns[0].width)
                return cell
            }
            let spacer = state.bottom
            let view = NSTableCellView()
            let constraint = view.heightAnchor.constraint(equalToConstant: spacer.height)
            constraint.isActive = true
            spacer.heightConstraint = constraint
            return view
        }
        let bottom = state.bottom
        _ = table.addItem(item: bottom)
        let reading = ChatReadingSpace(table: table, spacerId: bottom.stableId,
            base: { bottom.clearance }, apply: { bottom.readingHeight = $0 })
        reading.captureStreamingOrigin = { table in
            guard let position = TimelineResizePosition(in: table) else { return nil }
            return { position.textOrigin(in: $0) }
        }
        state.readingSpace = reading
        table.renderingReadingSpace = reading
        table.renderCoordinator = state
        table.instantRowGeometry = true
        table.changeCoordinator = { [weak reading] change in
            if let reading { reading.perform(change) } else { change() }
        }
        table.afterSetupItem = { [weak reading] view, _ in reading?.attach(view) }
        table.clipView.keepsOverscroll = { [weak table] in table?.liveScrolling == true }
        table.onOlderWheelAtEdge = { [weak state] in
            guard state?.remainingPrefix == 0 else { return }
            state?.requestEarlierFromWheel?()
        }
        table.setScrollHandler { [weak table, weak state] position in
            guard let table, table.window != nil, NSMaxRange(position.visibleRows) >= table.count else { return }
            guard let state, state.remainingPrefix == 0, state.nearTop != nil else { return }
            if table.isAtBottom { state.scheduleLatestReport(in: table, checkUnderfill: true) }
            else { state.nearTop?(table) }
        }
        table.scrollDidUpdate = { [weak table, weak state] _ in
            guard let table else { return }
            table.prefetchNeighbors()
            #if CORPTIE_RESIZE_PROFILE
            if !table.limitResizeWork { table.prepareEnteringRows() }
            #endif
            state?.scheduleLatestReport(in: table)
            state?.schedulePosition(in: table)
        }
        return table
    }

    static func dismantleNSView(_ table: TableView, coordinator: Coordinator) {
        coordinator.planning?.cancel()
        coordinator.planning = nil
        (table as? TelegramTimelineTableView)?.cancelRendering()
        (table as? TelegramTimelineTableView)?.cancelResize()
        table.scrollDidUpdate = nil
        table.changeCoordinator = nil
        table.afterSetupItem = nil
        coordinator.stopProcessClock()
        coordinator.stopHistoryPreparation()
        coordinator.deferredTail = nil
        coordinator.readingSpace?.reset()
        coordinator.readingSpace = nil
        coordinator.nearTop = nil
        coordinator.reportLatest = nil
        coordinator.positionPublication?.cancel()
        coordinator.positionChanged = nil
    }

    private func processRows(_ source: [AppKitChatTimelineRow]) -> [AppKitChatTimelineRow] {
        var rows: [AppKitChatTimelineRow] = []
        rows.reserveCapacity(source.count)
        for row in source {
            if let disclosure = row.automationDisclosure {
                rows.append(row)
                for var child in disclosure.children {
                    child.sessionID = row.sessionID
                    child.isWorkspaceCard = row.isWorkspaceCard
                    rows.append(child)
                }
                continue
            }
            guard row.isExpanded, row.images.isEmpty, row.processCount != nil, !row.processPhases.isEmpty else {
                rows.append(row)
                continue
            }
            var header = row
            header.nativeText = ""
            header.hasVirtualProcessChildren = true
            rows.append(header)
            let phases = row.processPhases
            let disclosure = (disclosureSession == input.sessionID ? disclosures[row.id] : nil)
                ?? ExecutionPhaseDisclosure(phases: phases)
            let parentID = row.id
            let scope = input.sessionID
            let language = row.processLanguageCode ?? AppLanguageController.shared.languageCode
            for section in ExecutionPhaseSections(steps: row.processSteps, phases: phases,
                                                   layout: row.processLayout, disclosure: disclosure,
                                                   live: row.processState == .running, language: language) {
                if let label = section.label {
                    let id = parentID + "/" + section.id
                    var button = AppKitChatTimelineRow(id: id, contentRevision: row.contentRevision,
                        nativeText: "", copyText: "", nativeStyle: .process, title: "", metadata: "",
                        expandableTurnId: label.isStatusOnly ? nil : id, isExpanded: section.expanded,
                        processState: label.running ? .running : .completed, showsHeader: false)
                    button.processLayout = .tools
                    button.phaseButtonLabel = label
                    button.isNestedCall = section.nested
                    button.sessionID = row.sessionID
                    button.phaseButtonAction = label.isStatusOnly ? nil : { [session = $disclosureSession, states = $disclosures, revision = $disclosureRevision] in
                        if session.wrappedValue != scope {
                            states.wrappedValue.removeAll()
                            session.wrappedValue = scope
                        }
                        var next = states.wrappedValue[parentID] ?? disclosure
                        section.toggle(in: &next)
                        states.wrappedValue[parentID] = next
                        revision.wrappedValue &+= 1
                    }
                    button.processParentID = parentID
                    rows.append(button)
                }
                for step in row.processSteps[section.visibleSteps] {
                    let text = step.isCommentary ? (step.detail ?? step.title) : ""
                    var child = AppKitChatTimelineRow(id: row.id + "/step/" + step.id,
                        contentRevision: row.contentRevision, nativeText: text, copyText: text,
                        nativeStyle: step.isCommentary ? .agent : .process, title: "", metadata: "", expandableTurnId: nil,
                        isExpanded: !step.isCommentary, processSteps: step.isCommentary ? [] : [step], showsHeader: false)
                    child.sessionID = row.sessionID
                    child.processParentID = row.id
                    child.isCommentary = step.isCommentary
                    child.isNestedCall = section.nested
                    if !step.isCommentary { child.processStep = step }
                    rows.append(child)
                }
            }
        }
        return rows
    }

    func updateNSView(_ table: TableView, context: Context) {
        let state = context.coordinator
        state.planning?.cancel()
        state.planning = nil
        apply(to: table, state: state)
    }

    private func apply(to table: TableView, state: Coordinator,
                       planned: (rows: [AppKitChatTimelineRow], changes: ConversationTimelinePlanner.Changes)? = nil) {
        state.positionChanged = input.onPositionChange
        state.requestEarlierFromWheel = input.hasMoreHistory ? input.onNearTop : nil
        state.nearTop = input.hasMoreHistory ? { table in
            if !table.isAtBottom {
                input.onNearTop()
            } else {
                input.onUnderfilledHistory()
            }
        } : nil
        let follow = input.$followsLatest
        state.reportLatest = { latest in
            if follow.wrappedValue != latest { follow.wrappedValue = latest }
        }
        var ancestor = table.superview
        var clearance = input.bottomClearance
        while let view = ancestor {
            if let region = view as? ConversationFloatingRegion {
                clearance = region.floatingRegionClearance ?? clearance
                region.floatingClearanceDidLayout = { [weak table, weak state] value in
                    if let table { state?.applyClearance(value, to: table) }
                }
                break
            }
            ancestor = view.superview
        }
        state.applyClearance(clearance, to: table)
        if table.contentInsets.top != input.topClearance {
            table.contentInsets = NSEdgeInsets(top: input.topClearance, left: 0, bottom: 0, right: 0)
        }
        let newSession = state.session != input.sessionID
        if newSession {
            state.positionPublication?.cancel()
            state.lastPosition = nil
            state.initialRestorePending = true
            state.pendingPosition = nil
            state.searchRevision = nil
            state.navigationRevision = nil
            state.turnRevision = nil
        }
        var submissionAnchor: String?
        let jump = state.bottomCommand != input.scrollToBottomRevision
        var checkUnderfill = jump || newSession || input.historyRequestEpoch != state.historyRequestEpoch
        if checkUnderfill || !input.hasMoreHistory { state.requestedUnderfillAt = nil }
        let atBottom = table.isAtBottom
        let presentationChanged = state.skin != skin || state.baseDirectory != input.baseDirectory
        let navigating = (
            input.navigationRowID != nil && state.navigationRevision != input.navigationRevision ||
            input.searchRowID != nil && state.searchRevision != input.searchRowRevision ||
            input.scrollToTurnID != nil && state.turnRevision != input.scrollToTurnRevision)
        let needsHistoryTarget = state.remainingPrefix > 0 && navigating
        if newSession || presentationChanged {
            (table as? TelegramTimelineTableView)?.cancelResize()
        } else if navigating || jump {
            (table as? TelegramTimelineTableView)?.forgetReadingPosition()
        }
        let rowsChanged = disclosureRevision != state.disclosureRevision || newSession || presentationChanged || needsHistoryTarget || input.contentRevision == nil || state.revision != input.contentRevision
        var appliedTail = false
        if rowsChanged, !newSession, !presentationChanged, !needsHistoryTarget,
           disclosureRevision == state.disclosureRevision, let revision = input.contentRevision,
           let previous = state.revision, input.coversStreamingTail(after: previous, through: revision),
           let tail = input.rows.last, tail.nativeStyle == .agent, tail.processCount == nil,
           state.models.last?.id == tail.id, table.count > 1,
           table.item(at: 1).stableId == AnyHashable(tail.id), state.readingSpace != nil {
            let item = TelegramTimelineItem(row: tail, width: max(1, table.bounds.width), input: input, skin: skin)
            if !state.deferTail(item, in: table) {
                state.deferredTail = nil
                state.readingSpace?.replaceStreamingItem(item, at: 1)
            }
            state.models[state.models.count - 1] = tail
            state.revision = revision
            appliedTail = true
        }
        if rowsChanged && !appliedTail {
            let old = state.remainingPrefix == 0 ? state.models : Array(state.models.dropFirst(state.remainingPrefix))
            let preparingHistory = state.remainingPrefix > 0
            state.stopHistoryPreparation()
            state.remainingPrefix = 0
            let projected = planned?.rows ?? processRows(input.rows)
            func priorVersions() -> [(String, RowVersion)] {
                old.enumerated().map { i, row in
                    (row.id, RowVersion(row, invalidate: presentationChanged ||
                        (state.deferredTail != nil && i == old.count - 1)))
                }
            }
            // The common streaming tail is already O(1). For long transcripts
            // compare detached value snapshots away from the UI executor.
            if planned == nil, !newSession, !preparingHistory, max(old.count, projected.count) > 64 {
                let before = priorVersions()
                let after = projected.map { ($0.id, RowVersion($0)) }
                let planner = state.planner
                state.planning = Task { @MainActor [weak state, weak table] in
                    guard let changes = try? await planner.changes(from: before, to: after),
                          !Task.isCancelled, let table, let state else { return }
                    state.planning = nil
                    apply(to: table, state: state, planned: (projected, changes))
                }
                return
            }
            var next = projected
            var deleted: [Int] = []
            var inserted: [(Int, TableRowItem)] = []
            var updated: [(Int, TableRowItem)] = []
            func item(_ index: Int) -> TelegramTimelineItem {
                TelegramTimelineItem(row: next[index], width: table.bounds.width > 0 ? table.bounds.width : 480, input: input, skin: skin)
            }
            let openingAtTail = newSession && input.initialPosition?.followsLatest != false &&
                input.navigationRowID == nil && input.searchRowID == nil && input.scrollToTurnID == nil
            if openingAtTail {
                deleted = Array(old.indices)
                var height: CGFloat = 0
                for index in next.indices.reversed() {
                    let prepared = item(index)
                    inserted.append((index, prepared))
                    height += prepared.height
                    if height >= (table.bounds.height > 0 ? table.bounds.height : 320) { break }
                }
                inserted.reverse()
                state.remainingPrefix = inserted.first?.0 ?? 0
            } else if newSession {
                deleted = Array(old.indices)
                inserted = next.indices.map { ($0, item($0)) }
            } else {
                if preparingHistory, input.searchRowID == nil, input.navigationRowID == nil,
                   input.scrollToTurnID == nil, let oldest = old.first,
                   let start = next.lastIndex(where: { $0.id == oldest.id }) {
                    state.remainingPrefix = start
                    next = Array(next[start...])
                }
                ChatPerformanceRecorder.shared.increment(.timelineStructureDiffs)
                let delta = planned?.changes ?? ConversationTimelinePlanner.compare(
                    from: priorVersions(), to: next.map { ($0.id, RowVersion($0)) })
                deleted = delta.deletions
                inserted = delta.insertions.map { ($0, item($0)) }
                updated = delta.replacements.map { ($0, item($0)) }
            }
            // Telegram numbers the bottom spacer zero, then messages newest first.
            // Corptie projects its rows oldest first. Translate each edit once.
            let preservingHistory = !newSession && !atBottom && !jump && !needsHistoryTarget
                && disclosureRevision == state.disclosureRevision && !presentationChanged
            // A simultaneous process-row edit must not force the accumulated
            // append into a visible reply. Keep the other edits in the merge.
            if preservingHistory, !navigating, old.last?.id == next.last?.id,
               let (index, tail) = updated.last, index == next.count - 1,
               let tail = tail as? TelegramTimelineItem, state.deferTail(tail, in: table) {
                updated.removeLast()
            } else {
                state.deferredTail = nil
            }
            if newSession { state.readingSpace?.reset() }
            let removals = deleted.reversed().map { old.count - $0 }
            let additions = inserted.reversed().map { (next.count - $0.0, $0.1) }
            let replacements = updated.reversed().map { (next.count - $0.0, $0.1) }
            checkUnderfill = checkUnderfill || !removals.isEmpty || !additions.isEmpty
            if !removals.isEmpty || !additions.isEmpty || !replacements.isEmpty {
                let contentOnly = !newSession && !presentationChanged && disclosureRevision == state.disclosureRevision
                    && removals.isEmpty && additions.isEmpty && updated.allSatisfy { index, _ in
                        next[index].isStreamingReply || old[index].isStreamingReply
                            || (next[index].executionPlan != nil && old[index].executionPlan != nil)
                    }
                if contentOnly, replacements.count == 1, let (index, item) = replacements.first,
                   state.readingSpace != nil {
                    state.readingSpace?.replaceStreamingItem(item, at: index)
                } else if contentOnly || preservingHistory, let reading = state.readingSpace {
                    reading.performStreamingUpdate {
                        table.merge(with: TableUpdateTransition(deleted: removals, inserted: additions, updated: replacements, state: .none(nil)))
                    }
                } else {
                    table.merge(with: TableUpdateTransition(deleted: removals, inserted: additions, updated: replacements,
                        state: atBottom && disclosureRevision == state.disclosureRevision ? .down(false) : .saveVisible(.upper, false)))
                    if !newSession, !presentationChanged, !preparingHistory, !navigating, !jump,
                       !additions.isEmpty, additions.count <= 20, updated.count <= 20,
                       disclosureRevision != state.disclosureRevision || updated.contains(where: { index, _ in
                           old.indices.contains(index) && old[index].id == next[index].id &&
                               !old[index].isExpanded && next[index].isExpanded && next[index].hasVirtualProcessChildren
                       }),
                       !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
                        // Only a user's disclosure can reveal these rows. Do not
                        // instantiate cells or run another layout to animate them.
                        let steps = additions.compactMap { $0.1 as? TelegramTimelineItem }
                            .filter { $0.row.processParentID != nil }
                        if !steps.isEmpty {
                            DispatchQueue.main.async { [weak table] in
                                guard let table, table.window?.isVisible == true, !table.liveScrolling,
                                      !table.clipView.isAnimateScrolling, !ConsoleNativeSplitView.isResizing(table) else { return }
                                for step in steps { step.mountedCell?.revealStep(step) }
                            }
                        }
                    }
                }
            }
            if input.awaitsFirstSubmission,
               let user = inserted.first(where: { next[$0.0].nativeStyle == .user }) {
                submissionAnchor = next[user.0].id
            } else if !newSession, let userIndex = inserted.lastIndex(where: { next[$0.0].nativeStyle == .user }),
                      let timestamp = next[inserted[userIndex].0].messageDate, abs(timestamp.timeIntervalSinceNow) < 120,
                      inserted.count - userIndex == next.count - inserted[userIndex].0 {
                // A single delivery may already include the reply's process row.
                submissionAnchor = next[inserted[userIndex].0].id
            }
            state.models = projected
            state.disclosureRevision = disclosureRevision
            if state.remainingPrefix > 0 {
                let rows = projected
                let rowInput = input
                let appearance = skin
                state.scheduleHistory(in: table) { [weak table] index in
                    TelegramTimelineItem(row: rows[index], width: max(1, table?.bounds.width ?? 1), input: rowInput,
                                  skin: appearance)
                }
            }
            state.revision = input.contentRevision
            state.session = input.sessionID
            state.skin = skin
            state.baseDirectory = input.baseDirectory
        }
        state.updateProcessClock(in: table, rows: state.models, enabled: input.canAdvanceProcessClock, rowsChanged: rowsChanged && !appliedTail)
        if jump || navigating { state.revealTailIfNeeded(in: table, navigating: true) }
        // Apply explicit navigation after reading-space settlement. A merge
        // preserves the previous reading anchor, including for an empty diff.
        if (jump && !newSession) || submissionAnchor != nil {
            (table as? TelegramTimelineTableView)?.forgetReadingPosition()
            // Resolve the user command against the merged rows and settled spacer.
            state.initialRestorePending = false
            state.pendingPosition = nil
            state.readingSpace?.positionChat(at: jump && !newSession ? nil : submissionAnchor)
            state.scheduleLatestReport(in: table)
        } else if newSession {
            table.scroll(to: .down(false))
        }
        if submissionAnchor != nil && input.awaitsFirstSubmission {
            input.onFirstSubmissionPositioned()
        }
        if state.initialRestorePending, !input.rows.isEmpty {
            if let position = input.initialPosition, !position.followsLatest {
                state.pendingPosition = position
                state.scheduleRestore(in: table)
            } else {
                state.initialRestorePending = false
            }
        }
        if jump && !newSession {
            // A previous search or turn target may only now be present in the table.
            state.searchRevision = input.searchRowRevision
            state.navigationRevision = input.navigationRevision
            state.turnRevision = input.scrollToTurnRevision
        }
        func navigate(_ id: String?, revision: Int, previous: inout Int?) {
            guard previous != revision, let id, table.item(stableId: id) != nil else { return }
            previous = revision
            table.scroll(to: .center(id: id, innerId: nil, animated: false, focus: .init(focus: false), inset: 0))
        }
        navigate(input.searchRowID, revision: input.searchRowRevision, previous: &state.searchRevision)
        navigate(input.navigationRowID, revision: input.navigationRevision, previous: &state.navigationRevision)
        if state.turnRevision != input.scrollToTurnRevision, let turn = input.scrollToTurnID,
           let index = AppKitChatTimelineView.rowIndex(forTurnID: turn, in: input.rows) {
            navigate(input.rows[index].id, revision: input.scrollToTurnRevision, previous: &state.turnRevision)
        }
        state.bottomCommand = input.scrollToBottomRevision
        state.historyRequestEpoch = input.historyRequestEpoch
        if checkUnderfill, input.hasMoreHistory, !navigating, state.remainingPrefix == 0 {
            state.scheduleLatestReport(in: table, checkUnderfill: true)
        }
    }
}

#if CORPTIE_RESIZE_PROFILE
// The isolated benchmark window is the only observer. Normal builds have no
// clock reads, callbacks or per-window state, including in Release.
@MainActor
protocol TimelineResizeProfiling: AnyObject {
    func recordResize(_ phase: TimelineResizeTimer.Phase, cpuMS: Double)
}

@MainActor
struct TimelineResizeTimer {
    enum Phase {
        case preparation, cards, subtree, viewport, commit(applied: Bool)
        case rows(direct: Int, widthOnly: Int, probes: Int, notified: Int)
        case nativeWidth, layerInstall, handoff, nativeHandoff
    }

    private let start = clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID)

    func finish(_ phase: Phase, in window: NSWindow?) {
        let elapsed = clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID) - start
        (window as? TimelineResizeProfiling)?.recordResize(phase, cpuMS: Double(elapsed) / 1e6)
    }
}
#endif

final class TelegramTimelineTableView: TableView {
    fileprivate let messageRenderer = ConversationMessageRenderer {
        ClickableMessageText.rewriteLinks(in: $0, baseDirectory: nil)
    }
    fileprivate weak var renderingReadingSpace: ChatReadingSpace?
    fileprivate weak var renderCoordinator: TelegramTimeline.Coordinator?
    var hasPendingRowPlan: Bool { renderCoordinator?.planning != nil }
    private let renderedCells = NSHashTable<TelegramMessageCell>.weakObjects()
    private var flushScheduled = false
    private var bodyFrame: CADisplayLink?
    private var prefetch: Task<Void, Never>?
    private var lastRange: NSRange?
    private var prefetchedWidth: CGFloat = 0

    private func cancelPrefetch() {
        prefetch?.cancel()
        prefetch = nil
        lastRange = nil
    }

    fileprivate func cancelRendering() {
        renderingReadingSpace = nil
        stopBodyFrame()
        renderedCells.removeAllObjects()
        cancelPrefetch()
    }

    fileprivate func prefetchNeighbors() {
        guard resizeActive, !isResizing, let list = documentView as? NSTableView,
              let width = list.tableColumns.first?.width, width > 0 else { return }
        let range = visibleRows()
        guard range != lastRange || width != prefetchedWidth,
              range.location != NSNotFound, range.length > 0,
              range.location < count, range.length <= count - range.location else { return }
        let indices = ConversationTimelinePlanner.neighbors(
            of: range.location..<NSMaxRange(range), count: count, previousStart: lastRange?.location)
        lastRange = range
        prefetchedWidth = width
        prefetch?.cancel()
        // Resolve each item lazily. A direction change or cell replacement can
        // invalidate the rest before the first block finishes preparing.
        prefetch = Task(priority: .utility) { @MainActor [weak self, messageRenderer] in
            for index in indices {
                guard !Task.isCancelled, self?.isResizing == false else { return }
                guard let model = self?.optionalItem(at: index) as? TelegramTimelineItem,
                      !model.row.isStreamingReply, MacSharedMessageTextCard.supports(model.row),
                      let request = AppKitSharedMessageTextCell.bodyRequest(for: model.row, skin: model.skin),
                      let content = try? await messageRenderer.prepare(request) else { continue }
                guard !Task.isCancelled, self?.isResizing == false,
                      (self?.optionalItem(at: index) as? TelegramTimelineItem) === model,
                      (self?.documentView as? NSTableView)?.tableColumns.first?.width == width else { return }
                let images = model.row.imageGeometries
                let metrics = AppKitSharedMessageTextCell.bodyMetrics(for: model.row, content: content)
                let card = NativeTimelineLayoutCache.shared.cardWidth(for: model.row,
                    columnWidth: model.readingLane(viewportWidth: width).width, skin: model.skin,
                    typography: request.typography, metrics: metrics, imageGeometries: images)
                _ = try? await messageRenderer.layout(content,
                    width: max(20, card - ChatBubbleWidthPolicy.horizontalPadding), images: images)
            }
        }
    }

    fileprivate func bodyReady(_ cell: TelegramMessageCell) {
        renderedCells.add(cell)
        scheduleBodyFlush()
    }

    // Only prepared content waits for a refresh. Native input and window geometry
    // never pass through this queue. Idle single-row updates keep their fast path.
    private func scheduleBodyFlush(carryingWork: Bool = false) {
        guard resizeActive, !flushScheduled, bodyFrame == nil else { return }
        if (carryingWork || liveScrolling || isResizing), window?.occlusionState.contains(.visible) == true {
            let link = displayLink(target: self, selector: #selector(flushBodyFrame))
            bodyFrame = link
            link.add(to: .main, forMode: .common)
        } else {
            flushScheduled = true
            DispatchQueue.main.async { [weak self] in
                self?.flushScheduled = false
                self?.flushPreparedBodies()
            }
        }
    }

    private func stopBodyFrame() {
        bodyFrame?.invalidate()
        bodyFrame = nil
    }

    @objc private func flushBodyFrame() {
        flushPreparedBodies()
        if renderedCells.count == 0 { stopBodyFrame() }
    }

    private func flushPreparedBodies() {
        guard resizeActive else { return }
        var cells = renderedCells.allObjects
        renderedCells.removeAllObjects()
        guard !cells.isEmpty else { return }
        // Use the last reported range instead of forcing table layout to find it.
        if cells.count > 1, let range = lastRange {
            _ = cells.partition { !range.contains($0.model?.index ?? -1) }
        }
        let deadline = CACurrentMediaTime() + 0.002
        // A single prepared body can grow beyond the old document bounds.
        // Give it the same deferred anchor as a synchronous streaming update.
        let stableIndex = cells.count == 1 ? cells[0].model.flatMap { timelineIndex(of: $0) } : nil
        renderingReadingSpace?.performStreamingUpdate(stableIndex: stableIndex) {
            var indexes = IndexSet()
            for cell in cells {
                if !indexes.isEmpty, CACurrentMediaTime() >= deadline {
                    self.renderedCells.add(cell)
                    continue
                }
                guard let model = cell.model, model.mountedCell === cell,
                      let index = self.timelineIndex(of: model),
                      let body = cell.content as? AppKitSharedMessageTextCell,
                      body.commitPreparedBody() else { continue }
                // A streaming revision can replace the model that owned the
                // parked width. Settle the new model even without another frame.
                if body.hasDeferredTables {
                    if self.isResizing { self.deferResizeUntilEnd(cell, model: model) }
                    else { self.requestResize(cell, model: model) }
                }
                indexes.insert(index)
            }
            if !indexes.isEmpty {
                self.updateAutomaticRowHeights(indexes, resettingContainersAt: [])
            }
        }
        if renderedCells.count > 0 { scheduleBodyFlush(carryingWork: true) }
    }

    @MainActor private struct ResizeRequest {
        weak var cell: TelegramMessageCell?
        weak var model: TelegramTimelineItem?
        var width: CGFloat
        var waitsForEnd = false

        var isBound: Bool {
            guard let cell, let model else { return false }
            return cell.model === model && model.mountedCell === cell
        }

        var isCurrent: Bool { isBound && cell?.window != nil }
    }

    private var readingPosition: TimelineResizePosition?
    private var pendingWidths: [ObjectIdentifier: ResizeRequest] = [:]
    // A row can be waiting for visibility, the end of a drag, or both.
    private var parkedWidths: [ObjectIdentifier: ResizeRequest] = [:]
    private var scheduledResize = false
    private var checkEnteringRows = false
    private var settlingBottom = false
    private var endingResize = false
    private var resizeDelay: Task<Void, Never>?
    private var resizeTask: Task<Void, Never>?
    private var measurement: ConversationTextMeasurement?
    private var measuringTargets: [ResizeRequest] = []
    var textResizeInterval = ConversationTextMeasurement.PreviewPolicy.interval
    private typealias Measurement = ConversationTextMeasurement
    private struct PreviewTicket {
        weak var host: ProseResizeHost?
        let index: Int
        let revision: UInt64
        let appearance: NSAppearance.Name
        let scale: CGFloat
        let generation: UInt64
        let request: Measurement.PreviewRequest
    }
    var allowsProsePreview = false
    private weak var activeProse: ProseResizeHost?
    private var previewGeneration: UInt64 = 0
    private var inputOwnsProse = false
    private(set) var previewCommits = 0
    private var nextTextResize: ContinuousClock.Instant?
    private var resizeActive = false
    private var lastScrollOrigin: NSPoint?
    private var deferredScrollUpdate = false
    // A nil measurer uses exactly the same coalescing and geometry with
    // native synchronous sizing. This keeps paired measurements comparable.
    var resizeMeasurer: (@MainActor (ConversationTextMeasurement, [ConversationTextMeasurement.Request],
        ConversationTextMeasurement.PreviewRequest?) async -> ConversationTextMeasurement.BatchResult?)? = {
        await $0.layoutBatch($1, preview: $2)
    }
    private(set) var resizeCommits = 0
    private(set) var measuredBatches = 0
    private(set) var heightInvalidations = 0
    #if DEBUG || CORPTIE_RESIZE_PROFILE
    // Only used by the isolated window benchmark. Always settle at the final width.
    enum ResizeIsolation { case normal, deferWidths, skipHeightUpdates }
    var resizeIsolation: ResizeIsolation = .normal
    #endif
    #if CORPTIE_RESIZE_PROFILE
    // Opt-in drag probe. The enclosing host may still be wider than the
    // window. Don't extend a reply into space its ancestors still clip.
    func sampleVisibleReplyWidths(restore: Bool = false) -> Int {
        guard let list = documentView as? NSTableView else { return 0 }
        let visible = list.visibleRect
        guard restore || (resizeActive && isResizing && !inputOwnsProse && !visible.isEmpty) else { return 0 }
        var changes = 0
        list.enumerateAvailableRowViews { row, index in
            guard restore || row.frame.intersects(visible),
                  let cell = list.view(atColumn: 0, row: index, makeIfNecessary: false) as? TelegramMessageCell else { return }
            if cell.sampleReplyWidth(restore ? nil : visible.width) { changes += 1 }
        }
        return changes
    }

    var useMeasuredRowChanges = true
    var limitResizeWork = true
    fileprivate(set) var skippedLaneFrames = 0
    private(set) var resizePreflights = 0
    private(set) var resizeProbes = 0
    private(set) var directHeightChanges = 0
    private(set) var resizeNotifications = 0
    #else
    private let useMeasuredRowChanges = true
    private let limitResizeWork = true
    #endif
    var hasPendingResize: Bool {
        scheduledResize || resizeDelay != nil || resizeTask != nil || !pendingWidths.isEmpty || settlingBottom
    }

    func forgetReadingPosition() {
        if isResizing || activeProse != nil { endProseInteraction() }
        readingPosition = nil
    }

    func didInstallPreview(_ host: ProseResizeHost) {
        if host === activeProse { previewCommits += 1 }
    }

    func endProseInteraction() {
        inputOwnsProse = isResizing
        finishProse()
    }

    private func finishProse() {
        activeProse?.finish()
        activeProse = nil
        previewGeneration &+= 1
    }

    private func previewTicket(_ candidate: (host: ProseResizeHost, index: Int, measurement: Int)?,
                               requests: [Measurement.Request]) -> PreviewTicket? {
        guard let candidate, let window else { return nil }
        let host = candidate.host
        let visible = host.visibleRect.intersection(host.bounds)
        let scale = window.backingScaleFactor
        guard !visible.isEmpty, requests.indices.contains(candidate.measurement),
              Measurement.PreviewPolicy.allocation(width: requests[candidate.measurement].width,
                  height: visible.height, scale: scale) != nil else { return nil }
        if readingPosition == nil { readingPosition = TimelineResizePosition(in: self) }
        guard let placement = readingPosition?.placement(for: host, visible: visible) else { return nil }
        let appearance = host.effectiveAppearance.name
        let request = Measurement.PreviewRequest(index: candidate.measurement, placement: placement,
            viewportHeight: clipView.bounds.height, scale: scale, appearance: appearance)
        activeProse = host
        host.owner = self
        return PreviewTicket(host: host, index: candidate.index, revision: host.revision,
            appearance: appearance, scale: scale, generation: previewGeneration, request: request)
    }

    private func acceptedPreview(_ result: Measurement.PreviewOutcome, ticket: PreviewTicket?,
                                 index: Int, row: AppKitChatTimelineRow, plan: MessageResizePlan?,
                                 cell: AppKitSharedMessageTextCell) -> Measurement.VisibleBand? {
        guard let ticket, ticket.index == index, ticket.generation == previewGeneration, !inputOwnsProse,
              let host = ticket.host, host === activeProse, host.owner === self,
              host.revision == ticket.revision, let plan, plan.prose == ticket.request.requestIndex,
              cell.previewCandidate(for: row, plan: plan) === host,
              ticket.appearance == host.effectiveAppearance.name, ticket.scale == window?.backingScaleFactor,
              case .ready(let band) = result else { return nil }
        return band
    }

    override func setFrameSize(_ newSize: NSSize) {
        if newSize.width != frame.width, lastRange != nil { cancelPrefetch() }
        // Tiling the clip can move it before the first cell requests a new
        // width. Capture only the cheap bottom case before that happens.
        if resizeActive, readingPosition == nil, newSize.width != frame.width, isAtBottom, isResizing {
            readingPosition = TimelineResizePosition(in: self)
        }
        super.setFrameSize(newSize)
    }

    override func viewWillMove(toWindow newWindow: NSWindow?) {
        if window != nil, window !== newWindow { pauseResize() }
        super.viewWillMove(toWindow: newWindow)
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        for name in [NSWindow.didEndLiveResizeNotification, ConsoleNativeSplitView.didEndDividerTracking,
                     NSWindow.willCloseNotification, NSWindow.didMiniaturizeNotification, NSWindow.didDeminiaturizeNotification] {
            NotificationCenter.default.removeObserver(self, name: name, object: nil)
            if let window {
                NotificationCenter.default.addObserver(self, selector: #selector(resizeWindowChanged(_:)),
                    name: name, object: window)
            }
        }
        resumeResize()
    }

    override func viewDidHide() {
        super.viewDidHide()
        pauseResize()
    }

    override func viewDidUnhide() {
        super.viewDidUnhide()
        resumeResize()
    }

    @objc private func resizeWindowChanged(_ notification: Notification) {
        switch notification.name {
        case NSWindow.willCloseNotification, NSWindow.didMiniaturizeNotification:
            pauseResize()
            return
        case NSWindow.didDeminiaturizeNotification:
            resumeResize()
            return
        default: break
        }
        // The sample timer belongs only to the drag. Leave any actual measurement
        // running so that it can drain the latest width without a second worker.
        cancelResizeDelay()
        if allowsProsePreview {
            previewGeneration &+= 1
            inputOwnsProse = false
            if pendingWidths.isEmpty && resizeTask == nil { finishProse() }
        }
        flushResizeScrollUpdate()
        // Let AppKit finish updating the lane. An in-flight prose batch will
        // also drain parked rows when it returns, even without a new frame.
        guard !pendingWidths.isEmpty || !parkedWidths.isEmpty else {
            if resizeTask == nil {
                if let position = readingPosition, position.followsLatest, !isAtBottom {
                    position.restore(in: self)
                }
                forgetReadingPosition()
            }
            return
        }
        endingResize = true
        scheduleResize()
    }

    private func finishResizePosition() {
        if allowsProsePreview { finishProse() }
        guard let position = readingPosition, position.followsLatest else {
            forgetReadingPosition()
            return
        }
        // Automatic row sizing may adjust the clip after the final commit.
        // Keep the pin for that layout pass only, never across user input.
        guard !settlingBottom else { return }
        settlingBottom = true
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.settlingBottom = false
            guard self.readingPosition === position, !self.hasPendingResize, !self.isResizing else { return }
            if self.documentView?.needsLayout == true { self.documentView?.layoutSubtreeIfNeeded() }
            if !self.isAtBottom { position.restore(in: self) }
            self.forgetReadingPosition()
        }
    }

    private var isResizing: Bool {
        documentView?.inLiveResize == true || ConsoleNativeSplitView.isResizing(self)
    }

    override func scheduleScrollUpdate() {
        // Self-sizing can move the clip again after the row update. Resolve a
        // live bottom pin before publishing that move as a change of intent.
        // Navigation, wheel and live-scroll input clear this anchor first.
        if clipView.bounds.minY > 0.5, let position = readingPosition,
           position.followsLatest, isResizing {
            position.restore(in: self)
        }
        let origin = clipView.bounds.origin
        // A change to the viewport alone doesn't imply a new scroll intent.
        // layout() still prepares newly visible rows, including on height growth.
        if lastScrollOrigin == origin, !liveScrolling, !clipView.isAnimateScrolling, isResizing {
            deferredScrollUpdate = true
            return
        }
        // A retained row can return without a layout callback. Queue the
        // visibility check directly on vertical movement, before the deferred
        // scroll report. Do not ask AppKit for row heights in a bounds observer.
        if limitResizeWork, resizeActive, !parkedWidths.isEmpty, lastScrollOrigin?.y != origin.y {
            checkEnteringRows = true
            scheduleResize()
        }
        lastScrollOrigin = origin
        deferredScrollUpdate = false
        super.scheduleScrollUpdate()
    }

    private func flushResizeScrollUpdate() {
        guard deferredScrollUpdate, resizeActive else { return }
        deferredScrollUpdate = false
        super.scheduleScrollUpdate()
    }

    private func pauseResize() {
        resizeActive = false
        stopBodyFrame()
        cancelPrefetch()
        // Detaching a resident page may interrupt the only sample for a row.
        // Reuse the pending slots at the latest actual width, even if AppKit
        // won't send another frame on reattachment.
        for request in measuringTargets where request.isBound {
            if let cell = request.cell, let model = request.model {
                requestResize(cell, model: model)
            }
        }
        stopMeasurement()
    }

    private func resumeResize() {
        guard let window, !window.isMiniaturized, !isHiddenOrHasHiddenAncestor else { return }
        resizeActive = true
        if renderedCells.count > 0 { scheduleBodyFlush() }
        if deferredScrollUpdate, !isResizing { flushResizeScrollUpdate() }
        guard !pendingWidths.isEmpty || !parkedWidths.isEmpty else { return }
        endingResize = true
        scheduleResize()
    }

    private func cancelResizeDelay() {
        resizeDelay?.cancel()
        resizeDelay = nil
        nextTextResize = nil
    }

    private func stopMeasurement() {
        activeProse?.discard()
        activeProse = nil
        previewGeneration &+= 1
        inputOwnsProse = false
        cancelResizeDelay()
        resizeTask?.cancel()
        resizeTask = nil
        measurement = nil
        measuringTargets = []
        forgetReadingPosition()
    }

    func cancelResize() {
        cancelPrefetch()
        stopMeasurement()
        lastScrollOrigin = nil
        checkEnteringRows = false
        deferredScrollUpdate = false
        pendingWidths.removeAll()
        for request in parkedWidths.values where request.isBound {
            request.cell?.defersLaneUntilVisible = false
        }
        parkedWidths.removeAll()
        endingResize = false
    }

    fileprivate func requestResize(_ cell: TelegramMessageCell, model: TelegramTimelineItem) {
        // Widths are taken from real cell frames, never speculative SwiftUI
        // proposals. A reverse drag overwrites the target even at its origin.
        let key = ObjectIdentifier(cell)
        if (cell.content as? AppKitSharedMessageTextCell)?.canClipTableToLane == true, isResizing {
            // Auto Layout already clips the leading-aligned table to this
            // lane. No host update or automatic row measurement is needed.
            pendingWidths.removeValue(forKey: key)
            parkedWidths[key] = ResizeRequest(cell: cell, model: model, width: cell.laneWidth, waitsForEnd: true)
            return
        }
        parkedWidths.removeValue(forKey: key)
        pendingWidths[key] = ResizeRequest(cell: cell, model: model, width: cell.laneWidth)
        scheduleResize()
    }

    fileprivate func deferResizeUntilEnd(_ cell: TelegramMessageCell, model: TelegramTimelineItem) {
        let key = ObjectIdentifier(cell)
        // A newer frame already supersedes this sample. A streaming rebind
        // can instead leave a request pointing at a previous row model.
        guard pendingWidths[key]?.isCurrent != true, parkedWidths[key]?.isCurrent != true else { return }
        parkedWidths[key] = ResizeRequest(cell: cell, model: model, width: cell.laneWidth, waitsForEnd: true)
    }

    private func scheduleResize() {
        guard resizeActive, resizeDelay == nil, resizeTask == nil, !scheduledResize else { return }
        scheduledResize = true
        DispatchQueue.main.async { [weak self] in
            self?.scheduledResize = false
            self?.beginResize()
        }
    }

    // NSTableView can keep several screens of cells attached. Only measure
    // one short overscan strip. A cached cell moving back into view must be
    // brought up to date even when AppKit reuses its existing frame.
    func prepareEnteringRows() {
        guard resizeActive, !parkedWidths.isEmpty, let list = documentView as? NSTableView else { return }
        let live = isResizing
        // A queued width batch already needs this same range. Let it also
        // pick up new arrivals, without forcing row sizing on each frame.
        if limitResizeWork, checkEnteringRows || !pendingWidths.isEmpty { return }
        // Querying rows(in:) can synchronously trigger automatic row sizing.
        // A parked table alone cannot become eligible while still dragging.
        if live && !parkedWidths.values.contains(where: { !$0.waitsForEnd }) { return }
        resumeRows(in: list.rows(in: clipView.bounds.insetBy(dx: 0, dy: -32)), list: list, live: live)
        if !pendingWidths.isEmpty { scheduleResize() }
    }

    private func resumeRows(in range: NSRange, list: NSTableView, live: Bool) {
        for (key, var request) in parkedWidths {
            guard request.isBound, let cell = request.cell, let model = request.model else {
                parkedWidths.removeValue(forKey: key)
                continue
            }
            guard (!live || !request.waitsForEnd), range.contains(model.index),
                  cell.window != nil else { continue }
            if cell.defersLaneUntilVisible {
                // A retained cell's frame may still precede the column resize.
                // Use the same source of truth as binding a freshly visible row.
                guard let width = list.tableColumns.first?.width, width > 0 else { continue }
                cell.resumeLane(for: model, width: width)
            }
            request.width = cell.laneWidth
            pendingWidths[key] = request
            parkedWidths.removeValue(forKey: key)
        }
    }

    private func beginResize() {
        guard resizeActive, resizeTask == nil, window != nil, !pendingWidths.isEmpty || !parkedWidths.isEmpty else { return }
        let live = isResizing
        #if DEBUG || CORPTIE_RESIZE_PROFILE
        if live && resizeIsolation == .deferWidths { return }
        #endif
        if live && pendingWidths.isEmpty && !checkEnteringRows { return }
        let measureBatch = live || endingResize
        // Keep one wake-up per timeline. New frames replace pendingWidths
        // without walking the rows, making plans or moving the deadline.
        if live, let deadline = nextTextResize, ContinuousClock.now < deadline {
            resizeDelay = Task(priority: .userInitiated) { [weak self] in
                try? await Task.sleep(until: deadline, clock: .continuous)
                guard !Task.isCancelled, let self else { return }
                self.resizeDelay = nil
                self.beginResize()
            }
            return
        }
        #if CORPTIE_RESIZE_PROFILE
        let preparationTimer = TimelineResizeTimer()
        #endif
        checkEnteringRows = false
        let list = documentView as? NSTableView
        let range = list?.rows(in: clipView.bounds.insetBy(dx: 0, dy: -32))
        if let list, let range, !parkedWidths.isEmpty, !live || limitResizeWork {
            resumeRows(in: range, list: list, live: live)
        }
        endingResize = false
        var targets: [ResizeRequest] = []
        var plans: [MessageResizePlan?] = []
        var measurements: [ConversationTextMeasurement.Request] = []
        var candidate: (host: ProseResizeHost, index: Int, measurement: Int)?
        // The first live width is also transient. Avoid a synchronous native
        // rewrap before the first band, keeping the original text for handoff.
        let canPreview = allowsProsePreview && live && !inputOwnsProse
        // The first native sizing reply proves height, not the location of a
        // reader's character. Keep native fitting for the first unpinned wrap.
        let useInitialSize = limitResizeWork && measureBatch && (readingPosition?.followsLatest ?? isAtBottom)
        if let activeProse, activeProse.owner !== self { self.activeProse = nil }
        for (key, request) in pendingWidths where request.isCurrent {
            guard let model = request.model else { continue }
            let shared = request.cell?.content as? AppKitSharedMessageTextCell
            let deferred = request.waitsForEnd || shared?.hasDeferredTables == true
            let outside = range?.contains(model.index) == false
            if (live && request.waitsForEnd) || ((measureBatch || deferred) && outside) {
                // AppKit can retain offscreen cells through the entire drag.
                // Leave their request parked instead of replacing it per frame.
                if limitResizeWork, live, outside, !deferred {
                    request.cell?.defersLaneUntilVisible = true
                }
                parkedWidths[key] = request
                continue
            }
            var plan: MessageResizePlan?
            if let shared, !shared.prepareResize(model.row, width: request.width, deferTables: live,
                measure: resizeMeasurer != nil && (measureBatch || deferred), plan: &plan, requests: &measurements,
                position: readingPosition, useGeometry: useMeasuredRowChanges, useInitialSize: useInitialSize) {
                if shared.hasDeferredTables {
                    var parked = request
                    parked.waitsForEnd = true
                    parkedWidths[key] = parked
                }
                continue
            }
            if canPreview, let shared, let plan, let measurement = plan.prose,
               let host = shared.previewCandidate(for: model.row, plan: plan),
               activeProse == nil || activeProse === host {
                let height = host.visibleRect.height
                if let current = candidate {
                    let currentHeight = current.host.visibleRect.height
                    if height > currentHeight || (height == currentHeight && model.index < (targets[current.index].model?.index ?? .max)) {
                        candidate = (host, targets.count, measurement)
                    }
                } else {
                    candidate = (host, targets.count, measurement)
                }
            }
            targets.append(request)
            plans.append(plan)
        }
        pendingWidths.removeAll(keepingCapacity: true)
        guard !targets.isEmpty else {
            if !live { finishResizePosition() }
            return
        }
        // A one-off programmatic frame change must settle by the next
        // AppKit layout pass, including a hidden window before presentation.
        guard !measurements.isEmpty, let measure = resizeMeasurer else {
            if live { nextTextResize = .now.advanced(by: textResizeInterval) }
            commitResize(targets, plans: plans, batch: nil, deferTables: live)
            return
        }
        // One serial batch per timeline plus the newest target per mounted
        // cell. Never apply sampled heights to a different card width.
        let ticket = previewTicket(candidate, requests: measurements)
        measuredBatches += 1
        let worker = measurement ?? ConversationTextMeasurement()
        measurement = worker
        measuringTargets = targets
        #if CORPTIE_RESIZE_PROFILE
        preparationTimer.finish(.preparation, in: window)
        #endif
        resizeTask = Task(priority: .userInitiated) { [weak self, measurements] in
            guard !Task.isCancelled else { return }
            let result = await ChatPerformanceTrace.measure("TimelineResizeMeasure") {
                // Count from dispatch, so a slow measurement consumes the
                // interval instead of adding another delay on completion.
                if live, let self, self.isResizing {
                    self.nextTextResize = .now.advanced(by: self.textResizeInterval)
                }
                return await measure(worker, measurements, ticket?.request)
            }
            guard !Task.isCancelled, let self else { return }
            self.measuringTargets = []
            if let result {
                ChatPerformanceTrace.measure("TimelineResizeCommit") {
                    self.commitResize(targets, plans: plans, batch: result, deferTables: live, ticket: ticket)
                }
            } else if ticket?.generation == self.previewGeneration {
                self.finishProse()
            }
            guard !Task.isCancelled else { return }
            self.resizeTask = nil
            self.beginResize()
        }
    }

    private func commitResize(_ targets: [ResizeRequest], plans: [MessageResizePlan?], batch: Measurement.BatchResult?,
                              deferTables: Bool, ticket: PreviewTicket? = nil) {
        guard window != nil, let list = documentView as? NSTableView else { return }
        #if CORPTIE_RESIZE_PROFILE
        let commitTimer = TimelineResizeTimer()
        let before = resizeCommits
        var confirmedWidthOnly = 0
        defer { commitTimer.finish(.commit(applied: resizeCommits != before), in: window) }
        #endif
        var dirty = IndexSet()
        var changed = IndexSet()
        var measuredLine: Measurement.LinePosition?
        var appliedWidthOnly = false
        let live = isResizing
        // A prose-only batch can finish after mouse-up. Conversely a new
        // drag can start while the previous final widths are being measured.
        let holdTables = deferTables || live
        let pinned = readingPosition?.followsLatest == true
        var fitOnlyDirtyCells = limitResizeWork && batch != nil
        defer {
            // A stale batch may return after mouse-up while the final width
            // is still queued. Keep the same anchor for its replacement.
            if !live, pendingWidths.isEmpty {
                finishResizePosition()
            }
        }
        // Self-sizing can shift the clip between two samples. Keep the
        // bottom pin until actual scroll input, navigation or drag end.
        if let position = readingPosition, !pinned,
           abs(position.expectedOrigin - clipView.bounds.minY) > 0.5 {
            forgetReadingPosition()
        }
        #if CORPTIE_RESIZE_PROFILE
        let cardsTimer = TimelineResizeTimer()
        #endif
        for slot in targets.indices {
            let request = targets[slot]
            let plan = plans[slot]
            guard request.isCurrent, let model = request.model, let cell = request.cell,
                  let content = cell.content else { continue }
            let shared = content as? AppKitSharedMessageTextCell
            if request.width != cell.laneWidth {
                guard live else { continue }
                // A reverse drag may already be back at the displayed width.
                // Let the pending request settle it without flashing the old one.
                if let displayed = shared?.measuredWidth,
                   !Measurement.PreviewPolicy.accepts(width: request.width, displayed: displayed, latest: cell.laneWidth) {
                    continue
                }
            }
            guard let index = timelineIndex(of: model) else { continue }
            if live, shared?.canClipTableToLane == true {
                // The next gesture began before a previous measurement returned.
                deferResizeUntilEnd(cell, model: model)
                continue
            }
            defer {
                if shared?.hasDeferredTables == true { deferResizeUntilEnd(cell, model: model) }
            }
            if readingPosition == nil { readingPosition = TimelineResizePosition(in: self) }
            let result: TimelineCellReflow
            var effect = Measurement.RowEffect.systemFitting
            if let shared {
                let band = live && ticket?.index == slot
                    ? acceptedPreview(batch?.preview ?? .notRequested, ticket: ticket, index: slot,
                                      row: model.row, plan: plan, cell: shared) : nil
                if let batch, plan?.baseline != nil {
                    effect = shared.validatedRowEffect(batch.rowEffects, plan: plan, row: model.row)
                    // A staged band leaves the native text at its earlier size. Its
                    // host must deliver the new fitting height before AppKit moves
                    // the clip, otherwise coverage and the reading line use old bounds.
                    if case .heightChanged = effect,
                       band != nil || (batch.linePosition == nil && shared.readingCharacter(readingPosition) != nil) {
                        effect = .systemFitting
                    }
                }
                result = shared.reflow(model.row, availableWidth: request.width, plan: plan, heights: batch?.heights ?? [],
                    deferTables: holdTables, preview: band)
                if let line = batch?.linePosition, line.requestIndex == plan?.prose,
                   let plan, line.width == plan.cardWidth - ChatBubbleWidthPolicy.horizontalPadding,
                   result != .needsContent, result != .unchanged, effect != .systemFitting,
                   shared.readingCharacter(readingPosition) == line.character {
                    measuredLine = line
                }
            } else {
                result = content.reflow(model.row, availableWidth: request.width)
                // The last live frame may already have applied the final width.
                // Recheck just these rows after mouse-up, even if reflow is a no-op.
                if live, result == .resized || cell.needsHeightCheck {
                    cell.needsHeightCheck = true
                    deferResizeUntilEnd(cell, model: model)
                }
            }
            // bind derives the reading lane from the full column, including
            // its gutters. Passing the reduced lane would inset it twice.
            if result == .needsContent { cell.bind(model, width: cell.frame.width) }
            let checkHeight = !live && shouldRemeasureAfterResize(cell)
            if checkHeight || result == .needsContent {
                fitOnlyDirtyCells = false
                dirty.insert(index)
            } else if result != .unchanged {
                switch effect {
                case .unchangedHeight:
                    #if CORPTIE_RESIZE_PROFILE
                    confirmedWidthOnly += 1
                    #endif
                    appliedWidthOnly = true
                case .heightChanged:
                    // Only the leaf can change height. AppKit still owns the resulting row frame.
                    changed.insert(index)
                case .systemFitting:
                    if result == .widthOnly && plan?.baseline == nil {
                        appliedWidthOnly = true
                    } else {
                        if plan?.hasStableBody != true || plan?.prose == nil || plan?.baseline != nil {
                            fitOnlyDirtyCells = false
                        }
                        dirty.insert(index)
                    }
                }
            }
        }
        #if CORPTIE_RESIZE_PROFILE
        cardsTimer.finish(.cards, in: window)
        #endif
        guard !dirty.isEmpty || !changed.isEmpty || appliedWidthOnly else { return }
        resizeCommits += 1
        #if DEBUG || CORPTIE_RESIZE_PROFILE
        if live && resizeIsolation == .skipHeightUpdates { return }
        #endif
        // At the latest edge the regular layout pass can display a width-only
        // change. A reader further up may need to pin a rewrapped text line.
        if dirty.isEmpty, changed.isEmpty, isAtBottom {
            #if CORPTIE_RESIZE_PROFILE
            // Width-only commits are the fast path, with no AppKit row work to time.
            (window as? TimelineResizeProfiling)?.recordResize(
                .rows(direct: 0, widthOnly: confirmedWidthOnly, probes: 0, notified: 0), cpuMS: 0)
            #endif
            return
        }
        NSAnimationContext.runAnimationGroup { context in
            context.duration = 0
            context.allowsImplicitAnimation = false
            #if CORPTIE_RESIZE_PROFILE
            let rowsTimer = TimelineResizeTimer()
            let direct = changed.count
            directHeightChanges += direct
            let startProbes = resizeProbes
            #endif
            // SwiftUI can install a new prose frame after noteHeightOfRows. A preview
            // must have the new bounds before coverage is checked, and a changed
            // text origin must be current before converting the reader's line.
            let needsPlacement = activeProse?.isPresenting == true || (measuredLine != nil && !changed.isEmpty)
            let needsNativeLine = changed.isEmpty && measuredLine == nil
                && (!useMeasuredRowChanges || readingPosition?.hasTextAnchor == true)
            // Without an exact prior frame, ask the SDK for the cell's
            // fitting size once. Plain fixed-size text at the latest edge
            // doesn't require laying out the hierarchy before that query.
            // Dynamic cards, scroll thresholds and readers keep the full pass.
            let fitLocally = fitOnlyDirtyCells && readingPosition?.followsLatest == true
                && !needsPlacement && !needsNativeLine
            if (!dirty.isEmpty && !fitLocally) || needsPlacement || needsNativeLine {
                #if CORPTIE_RESIZE_PROFILE
                resizePreflights += 1
                #endif
                list.layoutSubtreeIfNeeded()
                #if CORPTIE_RESIZE_PROFILE
                rowsTimer.finish(.subtree, in: window)
                #endif
            }
            var stale = IndexSet()
            var restoreSelections: [() -> Void] = []
            for index in dirty {
                guard let cell = list.view(atColumn: 0, row: index, makeIfNecessary: false) as? TelegramMessageCell else {
                    changed.insert(index)
                    continue
                }
                let frame = list.rect(ofRow: index)
                #if CORPTIE_RESIZE_PROFILE
                resizeProbes += 1
                #endif
                guard abs(ceil(cell.fittingSize.height) - frame.height) >= 0.5 else { continue }
                changed.insert(index)
                // AppKit can retain the taller native row after text unwraps.
                // Retain the renderer and only reset containers outside a drag.
                if !live, frame.intersects(clipView.bounds),
                   let native = cell.content as? AppKitChatNativeTextCell {
                    if let restore = native.selectionRestorerForResize() { restoreSelections.append(restore) }
                    stale.insert(index)
                }
            }
            if !changed.isEmpty {
                heightInvalidations += changed.count
                #if CORPTIE_RESIZE_PROFILE
                resizeNotifications += 1
                #endif
                updateAutomaticRowHeights(changed, resettingContainersAt: stale)
                for restore in restoreSelections { restore() }
            }
            #if CORPTIE_RESIZE_PROFILE
            rowsTimer.finish(.rows(direct: direct, widthOnly: confirmedWidthOnly,
                                   probes: resizeProbes - startProbes, notified: changed.count), in: window)
            let viewportTimer = TimelineResizeTimer()
            #endif
            didLayoutViewport?(self)
            readingPosition?.restore(in: self, measuredLine: measuredLine)
            activeProse?.validateCoverage()
            #if CORPTIE_RESIZE_PROFILE
            viewportTimer.finish(.viewport, in: window)
            #endif
        }
    }

    var didLayoutViewport: ((TableView) -> Void)?
    var onOlderWheelAtEdge: (() -> Void)?

    override func shouldRemeasureAfterResize(_ cell: NSView) -> Bool {
        guard let message = cell as? TelegramMessageCell else { return false }
        defer { message.needsHeightCheck = false }
        return message.needsHeightCheck
    }

    override func scrollWillStartLiveScrolling() {
        forgetReadingPosition()
        super.scrollWillStartLiveScrolling()
    }

    override func scrollWheel(with event: NSEvent) {
        cancelReadingTarget()
        forgetReadingPosition()
        // Let AppKit handle both discrete wheels and continuous trackpad input.
        // A short document may never change bounds, so keep its explicit edge request.
        super.scrollWheel(with: event)
        if event.scrollingDeltaY > 0, abs(event.scrollingDeltaX) < event.scrollingDeltaY,
           !event.modifierFlags.contains(.shift), !event.modifierFlags.contains(.control),
           clipView.bounds.maxY >= documentSize.height - 1 {
            onOlderWheelAtEdge?()
        }
    }

    override func layout() {
        super.layout()
        prepareEnteringRows()
        didLayoutViewport?(self)
        activeProse?.validateCoverage()
    }
}

private final class TelegramTimelineBottomItem: TableRowItem, @unchecked Sendable {
    weak var heightConstraint: NSLayoutConstraint?
    var clearance: CGFloat = 0 { didSet { heightConstraint?.constant = height } }
    var readingHeight: CGFloat = 0 { didSet { heightConstraint?.constant = height } }
    override var height: CGFloat { clearance + readingHeight }
}

fileprivate final class TelegramTimelineItem: TableRowItem, @unchecked Sendable {
    let row: AppKitChatTimelineRow
    let baseDirectory: String?
    let toggle: (String) -> Void
    let action: (AppKitChatTimelineRow.Action) -> Void
    let skin: ConversationSkin
    let centersReadingLane: Bool
    @MainActor fileprivate weak var mountedCell: TelegramMessageCell?
    // TGUIKit uses an estimate for preparing the initial page before AppKit installs its rows.
    override var height: CGFloat {
        MainActor.assumeIsolated { mountedCell.map { max(1, $0.frame.height) } ?? MacSharedMessageTextCard.estimatedHeight }
    }
    override var canBeAnchor: Bool {
        MainActor.assumeIsolated {
            guard let cell = mountedCell else { return false }
            return (cell.content as? AppKitSharedMessageTextCell)?.hasEstimatedBodyHeight != true
        }
    }
    override var accessibilityLabel: String? { row.title.isEmpty ? row.nativeText : row.title }
    override var accessibilityIncludesChildren: Bool { true }
    override var allowsEditingWithoutSelection: Bool { row.userInputStatus == "pending" }
    override func viewClass() -> AnyClass { TelegramTimelineRow.self }

    @MainActor init(row: AppKitChatTimelineRow, width: CGFloat, input: AppKitChatTimelineView,
                    skin: ConversationSkin) {
        var scopedRow = row
        if scopedRow.sessionID == nil { scopedRow.sessionID = input.sessionID }
        self.row = scopedRow
        baseDirectory = input.baseDirectory
        if let action = row.phaseButtonAction {
            toggle = { _ in action() }
        } else {
            toggle = input.onToggleExpansion
        }
        action = input.onAction
        self.skin = skin
        centersReadingLane = input.centersReadingLane && input.reservesVerticalScrollerGutter
        super.init(NSSize(width: width, height: 0), stableId: row.id)
    }

    @MainActor func cell(width: CGFloat, preview: Bool = false, worker: ConversationMessageRenderer? = nil,
                          reusing existing: (NSTableCellView & AppKitChatRowRendering)? = nil) -> NSTableCellView & AppKitChatRowRendering {
        let identifier = NSUserInterfaceItemIdentifier("corptie.telegramTimeline")
        let cell: NSTableCellView & AppKitChatRowRendering
        if MacSharedMessageTextCard.supports(row) {
            cell = existing as? AppKitSharedMessageTextCell ?? AppKitSharedMessageTextCell(identifier: identifier)
        } else {
            cell = existing as? AppKitChatNativeTextCell ?? AppKitChatNativeTextCell(identifier: identifier)
        }
        (cell as? AppKitSharedMessageTextCell)?.allowsProsePreview = preview
        (cell as? AppKitSharedMessageTextCell)?.messageRenderer = worker
        cell.updateAppearance(skin: skin)
        cell.setContent(row, availableWidth: width, baseDirectory: baseDirectory, onToggleExpansion: toggle, onAction: action)
        return cell
    }

    @MainActor func readingLane(viewportWidth: CGFloat) -> CGRect {
        var lane = conversationReadingLane(viewportWidth: viewportWidth, centers: centersReadingLane)
        // Flat replies draw prose inside the card padding. Let that trailing
        // padding occupy the viewport margin, just as the leading padding does.
        if centersReadingLane, row.nativeStyle == .agent, row.contentSurfaceRole == .assistant,
           skin.surface(for: .assistant) != .legacy {
            lane.size.width += min(ReplyLeadingLayout.contentLeading, max(0, viewportWidth - lane.maxX))
        }
        return lane
    }

}

private final class TelegramTimelineRow: TableRowView {
    // The timeline drives its own process clock and text reveal.
    override class var observesAnimatableContent: Bool { false }

    func refreshProcessElapsed() {
        (item as? TelegramTimelineItem)?.mountedCell?.content?.refreshProcessElapsed(now: Date())
    }

    func setProcessClockActive(_ active: Bool) {
        let renderer = (item as? TelegramTimelineItem)?.mountedCell?.content as? AppKitSharedMessageTextCell
        renderer?.processClockActive = active
    }

    override func canAnimateUpdate(_ item: TableRowItem) -> Bool {
        if let next = item as? TelegramTimelineItem, let previous = self.item as? TelegramTimelineItem,
           previous.row.id == next.row.id, previous.row.sessionID == next.row.sessionID,
           previous.row.isStreamingReply || next.row.isStreamingReply {
            // TextKit reveals the appended characters. Wrapping must settle at the
            // new height without starting another vertical glide for every chunk.
            return false
        }
        return super.canAnimateUpdate(item)
    }

    override func set(item: TableRowItem, animated: Bool) {
        let previous = self.item as? TelegramTimelineItem
        super.set(item: item, animated: animated)
        if let model = item as? TelegramTimelineItem, previous?.stableId == model.stableId,
           let cell = previous?.mountedCell, cell.model !== model {
            cell.bind(model, width: bounds.width)
        }
    }
}

/// NSTableView owns the row height. The mounted renderer supplies its natural
/// height through its top and bottom constraints, including after text wraps.
fileprivate final class TelegramMessageCell: NSTableCellView {
    private static let revealKey = "corptie.processStep"

    fileprivate func revealStep(_ step: TelegramTimelineItem) {
        guard model === step, !visibleRect.isEmpty, let layer else { return }
        let fade = CABasicAnimation(keyPath: "opacity")
        fade.fromValue = 0
        fade.toValue = 1
        fade.duration = 0.10
        fade.timingFunction = CAMediaTimingFunction(name: .easeOut)
        layer.add(fade, forKey: Self.revealKey)
    }

    weak var timeline: TelegramTimelineTableView?
    fileprivate weak var model: TelegramTimelineItem?
    fileprivate var content: (NSTableCellView & AppKitChatRowRendering)?
    private var laneCenter: NSLayoutConstraint?
    private var laneSpan: NSLayoutConstraint?
    private var fixedSpan = false
    private static let fullLaneThreshold = WorkbenchStyle.readingWidth + 2 * WorkbenchStyle.readingInset
    fileprivate private(set) var laneWidth: CGFloat = 0
    fileprivate var needsHeightCheck = false
    fileprivate var defersLaneUntilVisible = false

    func bind(_ model: TelegramTimelineItem, width: CGFloat) {
        if self.model?.row.processParentID != nil { layer?.removeAnimation(forKey: Self.revealKey) }
        defersLaneUntilVisible = false
        needsHeightCheck = false
        if self.model?.mountedCell === self { self.model?.mountedCell = nil }
        self.model = model
        model.mountedCell = self
        let lane = model.readingLane(viewportWidth: width)
        let renderer = model.cell(width: max(1, lane.width), preview: timeline?.allowsProsePreview == true, worker: timeline?.messageRenderer, reusing: content)
        if model.row.processState == .running, let coordinator = timeline?.renderCoordinator {
            (renderer as? AppKitSharedMessageTextCell)?.processClockActive = coordinator.processClockEnabled
        }
        (renderer as? AppKitSharedMessageTextCell)?.scheduleBodyCommit = { [weak self, weak model] in
            guard let self, let model, self.model === model else { return }
            self.timeline?.bodyReady(self)
        }
        if renderer !== content {
            content?.removeFromSuperview()
            content?.releaseRenderingResources()
            content = renderer
            renderer.translatesAutoresizingMaskIntoConstraints = false
            addSubview(renderer)
            let center = renderer.centerXAnchor.constraint(equalTo: centerXAnchor)
            laneCenter = center
            laneSpan = nil
            NSLayoutConstraint.activate([center, renderer.topAnchor.constraint(equalTo: topAnchor),
                                         renderer.bottomAnchor.constraint(equalTo: bottomAnchor)])
        }
        renderer.onImageGeometryChanged = { [weak self] in self?.invalidateIntrinsicContentSize() }
        laneWidth = lane.width
        updateLane(lane, width: width, model: model)
        if (renderer as? AppKitSharedMessageTextCell)?.hasDeferredTables == true {
            timeline?.deferResizeUntilEnd(self, model: model)
        }
    }

    override func setFrameSize(_ newSize: NSSize) {
        let previousWidth = frame.width
        super.setFrameSize(newSize)
        let width = frame.width
        guard width != previousWidth, width > 0 else { return }
        if defersLaneUntilVisible {
            #if CORPTIE_RESIZE_PROFILE
            timeline?.skippedLaneFrames += 1
            #endif
            return
        }
        guard !fixedSpan || width < Self.fullLaneThreshold, let model else { return }
        updateLane(model.readingLane(viewportWidth: width), width: width, model: model)
    }

    fileprivate func resumeLane(for model: TelegramTimelineItem, width: CGFloat) {
        let lane = model.readingLane(viewportWidth: width)
        // The caller moves the existing request to the pending batch. Set
        // laneWidth first so updating constraints cannot submit it twice.
        laneWidth = lane.width
        defersLaneUntilVisible = false
        updateLane(lane, width: width, model: model)
    }

    #if CORPTIE_RESIZE_PROFILE
    fileprivate func sampleReplyWidth(_ visibleWidth: CGFloat?) -> Bool {
        guard !fixedSpan, !defersLaneUntilVisible, let model, model.mountedCell === self,
              model.row.contentSurfaceRole == .assistant,
              let text = content as? AppKitSharedMessageTextCell,
              !text.canClipTableToLane, !text.hasDeferredTables else { return false }
        let width = bounds.width
        guard width > 0 else { return false }
        let lane = model.readingLane(viewportWidth: min(width, visibleWidth ?? width))
        guard lane.width != laneWidth else { return false }
        // Constraints remain relative to the real cell. Reuse requestResize
        // and its single worker, cancellation and reading-position handling.
        updateLane(lane, width: width, model: model)
        return true
    }
    #endif

    private func updateLane(_ lane: CGRect, width: CGFloat, model: TelegramTimelineItem) {
        guard let content else { return }
        // The leading and trailing gutters can be asymmetric. In the wide
        // range AppKit can center a constant span without updating either
        // gutter per row. Otherwise the span tracks the column directly.
        let offset = lane.midX - width / 2
        if laneCenter?.constant != offset { laneCenter?.constant = offset }
        let fixed = model.centersReadingLane && width >= Self.fullLaneThreshold
        let span = fixed ? lane.width : lane.width - width
        if let laneSpan, fixedSpan == fixed {
            if laneSpan.constant != span { laneSpan.constant = span }
        } else {
            laneSpan?.isActive = false
            fixedSpan = fixed
            laneSpan = fixed ? content.widthAnchor.constraint(equalToConstant: span)
                             : content.widthAnchor.constraint(equalTo: widthAnchor, constant: span)
            laneSpan?.isActive = true
        }
        if laneWidth != lane.width {
            laneWidth = lane.width
            if let timeline, timeline.rendererManagesWidthChanges {
                timeline.requestResize(self, model: model)
            } else if content.reflow(model.row, availableWidth: lane.width) == .resized {
                // Keep a pending synchronous height check across width proposals.
                needsHeightCheck = true
            }
        }
    }
}
