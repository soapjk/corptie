import SwiftUI
import CorptieConversation
import CorptieClientCore
@preconcurrency import TGUIKit

struct TelegramTimeline: NSViewRepresentable {
    let input: AppKitChatTimelineView
    @State private var disclosureSession: String?
    @State private var disclosures: [String: ExecutionPhaseDisclosure] = [:]
    @State private var disclosureRevision: UInt64 = 0
    @Environment(\.conversationSkin) private var skin

    @MainActor final class Coordinator: NSObject {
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

        func updateProcessClock(in table: TableView, rows: [AppKitChatTimelineRow], enabled: Bool, rowsChanged: Bool) {
            guard enabled else {
                stopProcessClock()
                return
            }
            if rowsChanged || processTimer == nil {
                guard let index = rows.lastIndex(where: {
                    $0.nativeStyle == .process && $0.processState == .running && $0.processStartedAt != nil
                }) else {
                    stopProcessClock()
                    return
                }
                // The bottom spacer is row zero; prepending older history preserves this index.
                processIndex = rows.count - index
            }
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
                if remainingPrefix == 0 { stopHistoryPreparation() }
            }
            let link = table.displayLink(target: self, selector: #selector(prepareHistoryFrame))
            historyFrame = link
            link.add(to: .main, forMode: .default)
        }
        var requestEarlierFromWheel: (() -> Void)?
        var nearTop: ((TableView) -> Void)?
        var reportLatest: ((Bool) -> Void)?
        private var latestReportScheduled = false

        func scheduleLatestReport(in table: TableView) {
            guard !latestReportScheduled else { return }
            latestReportScheduled = true
            DispatchQueue.main.async { [weak self, weak table] in
                guard let self else { return }
                latestReportScheduled = false
                if let table { reportLatest?(table.isAtBottom) }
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
                table.scroll(to: .top(id: position.rowID, innerId: nil, animated: false,
                    focus: .init(focus: false), inset: -CGFloat(position.offset)))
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

        fileprivate let measurement = TelegramTimelineRowMeasurement()
    }

    func sizeThatFits(_ proposal: ProposedViewSize, nsView: TableView, context: Context) -> CGSize? {
        let size = proposal.replacingUnspecifiedDimensions()
        return CGSize(width: size.width.isFinite ? max(0, size.width) : 10,
                      height: size.height.isFinite ? max(0, size.height) : 10)
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeNSView(context: Context) -> TableView {
        let table = TelegramTimelineTableView(frame: NSRect(x: 0, y: 0, width: 480, height: 320), isFlipped: false)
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
            }
            state?.scheduleRestore(in: table)
        }
        let bottom = state.bottom
        _ = table.addItem(item: bottom)
        let reading = ChatReadingSpace(table: table, spacerId: bottom.stableId,
            base: { bottom.clearance }, apply: { bottom.readingHeight = $0 })
        state.readingSpace = reading
        table.resizesRowFramesInPlace = true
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
            if state?.remainingPrefix == 0 { state?.nearTop?(table) }
        }
        table.scrollDidUpdate = { [weak table, weak state] _ in
            guard let table else { return }
            state?.scheduleLatestReport(in: table)
            state?.schedulePosition(in: table)
        }
        return table
    }

    static func dismantleNSView(_ table: TableView, coordinator: Coordinator) {
        table.scrollDidUpdate = nil
        table.changeCoordinator = nil
        table.afterSetupItem = nil
        coordinator.stopProcessClock()
        coordinator.stopHistoryPreparation()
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
                                                   disclosure: disclosure, language: language) {
                let id = parentID + "/" + section.id
                var button = AppKitChatTimelineRow(id: id, contentRevision: row.contentRevision,
                    nativeText: "", copyText: "", nativeStyle: .process, title: "", metadata: "",
                    expandableTurnId: id, isExpanded: section.expanded, showsHeader: false)
                button.phaseButtonTitle = section.title
                button.phaseButtonAction = { [session = $disclosureSession, states = $disclosures, revision = $disclosureRevision] in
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
                for step in row.processSteps[section.visibleSteps] {
                    var child = AppKitChatTimelineRow(id: row.id + "/step/" + step.id,
                        contentRevision: row.contentRevision, nativeText: "", copyText: "",
                        nativeStyle: .process, title: "", metadata: "", expandableTurnId: nil,
                        isExpanded: true, processSteps: [step], showsHeader: false)
                    child.processParentID = row.id
                    child.processStep = step
                    rows.append(child)
                }
            }
        }
        return rows
    }

    func updateNSView(_ table: TableView, context: Context) {
        let state = context.coordinator
        state.positionChanged = input.onPositionChange
        state.requestEarlierFromWheel = input.hasMoreHistory ? input.onNearTop : nil
        state.nearTop = input.hasMoreHistory ? { table in
            if !table.isAtBottom {
                input.onNearTop()
            } else if table.documentSize.height <= table.clipView.bounds.height {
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
        let atBottom = table.isAtBottom
        let presentationChanged = state.skin != skin || state.baseDirectory != input.baseDirectory
        let needsHistoryTarget = state.remainingPrefix > 0 && (
            input.navigationRowID != nil && state.navigationRevision != input.navigationRevision ||
            input.searchRowID != nil && state.searchRevision != input.searchRowRevision ||
            input.scrollToTurnID != nil && state.turnRevision != input.scrollToTurnRevision)
        let rowsChanged = disclosureRevision != state.disclosureRevision || newSession || presentationChanged || needsHistoryTarget || input.contentRevision == nil || state.revision != input.contentRevision
        if rowsChanged {
            let old = state.remainingPrefix == 0 ? state.models : Array(state.models.dropFirst(state.remainingPrefix))
            let preparingHistory = state.remainingPrefix > 0
            state.stopHistoryPreparation()
            state.remainingPrefix = 0
            let projected = processRows(input.rows)
            var next = projected
            let measurement = state.measurement
            var deleted: [Int] = []
            var inserted: [(Int, TableRowItem)] = []
            var updated: [(Int, TableRowItem)] = []
            func item(_ index: Int) -> TelegramTimelineItem {
                TelegramTimelineItem(row: next[index], width: table.bounds.width > 0 ? table.bounds.width : 480, input: input, skin: skin,
                              measurement: measurement)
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
                let changes = next.difference(from: old, by: { $0.id == $1.id })
                for change in changes.removals {
                    if case let .remove(index, _, _) = change { deleted.append(index) }
                }
                for change in changes.insertions {
                    if case let .insert(index, _, _) = change {
                        inserted.append((index, item(index)))
                    }
                }
                var removed = deleted.makeIterator()
                var added = inserted.makeIterator()
                var nextRemoved = removed.next()
                var nextAdded = added.next()?.0
                var previous = 0
                for index in next.indices {
                    if nextAdded == index {
                        nextAdded = added.next()?.0
                        continue
                    }
                    while nextRemoved == previous {
                        previous += 1
                        nextRemoved = removed.next()
                    }
                    if presentationChanged || old[previous].contentRevision != next[index].contentRevision
                        || old[previous].isExpanded != next[index].isExpanded
                        || old[previous].phaseButtonTitle != next[index].phaseButtonTitle
                        || old[previous].replyIdentity != next[index].replyIdentity
                        || old[previous].isStreamingReply != next[index].isStreamingReply
                        || old[previous].showsReplyActions != next[index].showsReplyActions {
                        updated.append((index, item(index)))
                    }
                    previous += 1
                }
            }
            // Telegram numbers the bottom spacer zero, then messages newest first.
            // Corptie projects its rows oldest first. Translate each edit once.
            if newSession { state.readingSpace?.reset() }
            let removals = deleted.reversed().map { old.count - $0 }
            let additions = inserted.reversed().map { (next.count - $0.0, $0.1) }
            let replacements = updated.reversed().map { (next.count - $0.0, $0.1) }
            if !removals.isEmpty || !additions.isEmpty || !replacements.isEmpty {
                let streamingOnly = !newSession && !presentationChanged && disclosureRevision == state.disclosureRevision
                    && removals.isEmpty && additions.isEmpty && updated.allSatisfy { index, _ in
                        next[index].isStreamingReply || old[index].isStreamingReply
                    }
                if streamingOnly, let reading = state.readingSpace {
                    reading.performStreamingUpdate {
                        table.merge(with: TableUpdateTransition(deleted: [], inserted: [], updated: replacements, state: .none(nil)))
                    }
                } else {
                    table.merge(with: TableUpdateTransition(deleted: removals, inserted: additions, updated: replacements,
                        state: atBottom && disclosureRevision == state.disclosureRevision ? .down(false) : .saveVisible(.upper, false)))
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
                                  skin: appearance, measurement: measurement)
                }
            }
            state.revision = input.contentRevision
            state.session = input.sessionID
            state.skin = skin
            state.baseDirectory = input.baseDirectory
        }
        state.updateProcessClock(in: table, rows: state.models, enabled: input.canAdvanceProcessClock, rowsChanged: rowsChanged)
        // Apply explicit navigation after reading-space settlement. A merge
        // preserves the previous reading anchor, including for an empty diff.
        if (jump && !newSession) || submissionAnchor != nil {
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
    }
}

private final class TelegramTimelineTableView: TableView {
    var didLayoutViewport: ((TableView) -> Void)?
    var onOlderWheelAtEdge: (() -> Void)?
    override func scrollWheel(with event: NSEvent) {
        // An underfilled document has no bounds change. Animated line-wheel
        // scrolling also bypasses TableView's bounds-based pagination handler.
        defer {
            if event.scrollingDeltaY > 0, abs(event.scrollingDeltaX) < event.scrollingDeltaY,
               !event.modifierFlags.contains(.shift), !event.modifierFlags.contains(.control),
               clipView.bounds.maxY >= documentSize.height - 1 {
                onOlderWheelAtEdge?()
            }
        }
        guard !event.hasPreciseScrollingDeltas, event.phase.isEmpty, event.momentumPhase.isEmpty,
              event.scrollingDeltaX == 0, event.scrollingDeltaY != 0,
              !event.modifierFlags.contains(.shift), !event.modifierFlags.contains(.control),
              !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion,
              clipView.layer != nil else {
            super.scrollWheel(with: event)
            return
        }
        let delta = event.scrollingDeltaY * verticalLineScroll * (documentView?.isFlipped == true ? -1 : 1)
        let presented = clipView.layer?.presentation()?.bounds.minY ?? clipView.bounds.minY
        var proposed = clipView.bounds
        if let destination = clipView.destination, (destination.y - presented) * delta >= 0 {
            proposed.origin.y = destination.y
        } else {
            proposed.origin.y = presented
        }
        proposed.origin.y += delta
        let target = clipView.constrainBoundsRect(proposed).origin
        clipView.scroll(to: target, animated: true, timingFunction: .easeOut, duration: 0.14)
    }

    override func layout() {
        super.layout()
        didLayoutViewport?(self)
    }
}

private final class TelegramTimelineBottomItem: TableRowItem, @unchecked Sendable {
    var clearance: CGFloat = 0
    var readingHeight: CGFloat = 0
    override var height: CGFloat { clearance + readingHeight }
}

// The timeline creates, measures and merges its items exclusively on the AppKit thread.
@MainActor
fileprivate final class TelegramTimelineRowMeasurement {
    private var shared: NSHostingController<MacSharedMessageTextCard>?
    private var native: AppKitChatNativeTextCell?

    func height(of item: TelegramTimelineItem, width: CGFloat) -> CGFloat {
        if MacSharedMessageTextCard.supports(item.row) {
            let layout = NativeTimelineLayoutCache.shared.intrinsicContent(for: item.row, columnWidth: width, skin: item.skin)
            let card = MacSharedMessageTextCard(skin: item.skin, row: item.row, layout: layout, baseDirectory: item.baseDirectory)
            let controller: NSHostingController<MacSharedMessageTextCard>
            if let shared {
                shared.rootView = card
                controller = shared
            } else {
                controller = NSHostingController(rootView: card)
                shared = controller
            }
            // Give SwiftUI the mounted lane width and let wrapped text choose its height.
            return max(1, ceil(controller.sizeThatFits(in: CGSize(width: width, height: .greatestFiniteMagnitude)).height))
        }
        let view = item.cell(width: width, reusing: native)
        native = view as? AppKitChatNativeTextCell
        // TextKit and hosting views consult their actual bounds during layout.
        view.setFrameSize(NSSize(width: width, height: view.frame.height))
        let constraint = view.widthAnchor.constraint(equalToConstant: width)
        constraint.isActive = true
        defer { constraint.isActive = false }
        view.layoutSubtreeIfNeeded()
        return max(1, ceil(view.fittingSize.height))
    }
}

fileprivate final class TelegramTimelineItem: TableRowItem, @unchecked Sendable {
    let row: AppKitChatTimelineRow
    let baseDirectory: String?
    let toggle: (String) -> Void
    let action: (AppKitChatTimelineRow.Action) -> Void
    let skin: ConversationSkin
    let centersReadingLane: Bool
    private let measurement: TelegramTimelineRowMeasurement
    private var measuredImageGeometries: [MessageImageGeometry?] = []
    private var measuredLaneWidth: CGFloat?
    private var measured: CGFloat = 1
    override var height: CGFloat { measured }
    override var accessibilityLabel: String? { row.title.isEmpty ? row.nativeText : row.title }
    override var accessibilityIncludesChildren: Bool { true }
    override func viewClass() -> AnyClass { TelegramTimelineRow.self }

    @MainActor init(row: AppKitChatTimelineRow, width: CGFloat, input: AppKitChatTimelineView,
                    skin: ConversationSkin, measurement: TelegramTimelineRowMeasurement) {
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
        self.measurement = measurement
        super.init(NSSize(width: width, height: 0), stableId: row.id)
        if row.processStep != nil { measured = 60 }
        _ = makeSize(width)
    }

    @MainActor func prepareMountedHeight(width: CGFloat) {
        guard row.processStep != nil else { return }
        let lane = readingLane(viewportWidth: width)
        guard lane.width > 0, measuredLaneWidth != lane.width else { return }
        let previous = measured
        measured = measurement.height(of: self, width: lane.width)
        measuredLaneWidth = lane.width
        guard measured != previous else { return }
        DispatchQueue.main.async { [weak self] in
            guard let self, let table = self.table, table.item(stableId: self.stableId) === self else { return }
            self.noteHeightOfRow(animated: false)
        }
    }

    @MainActor func cell(width: CGFloat, reusing existing: (NSTableCellView & AppKitChatRowRendering)? = nil) -> NSTableCellView & AppKitChatRowRendering {
        let identifier = NSUserInterfaceItemIdentifier("corptie.telegramTimeline")
        let cell: NSTableCellView & AppKitChatRowRendering
        if MacSharedMessageTextCard.supports(row) {
            cell = existing as? AppKitSharedMessageTextCell ?? AppKitSharedMessageTextCell(identifier: identifier)
        } else {
            cell = existing as? AppKitChatNativeTextCell ?? AppKitChatNativeTextCell(identifier: identifier)
        }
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

    @MainActor func refreshImageGeometry() {
        guard let table, table.item(stableId: stableId) === self,
              let width = measuredLaneWidth, measuredImageGeometries != row.imageGeometries else { return }
        measuredImageGeometries = row.imageGeometries
        measured = measurement.height(of: self, width: width)
        redraw(animated: false)
    }

    override func makeSize(_ width: CGFloat, oldWidth: CGFloat = 0) -> Bool {
        if self.oldWidth == width { return false }
        _ = super.makeSize(width, oldWidth: oldWidth)
        MainActor.assumeIsolated {
            let lane = readingLane(viewportWidth: width)
            // A wider viewport can move a capped reading lane without rewrapping its text.
            guard (row.processStep == nil || view != nil), measuredLaneWidth != lane.width else { return }
            measuredImageGeometries = row.imageGeometries
            measured = measurement.height(of: self, width: lane.width)
            measuredLaneWidth = lane.width
        }
        return true
    }
}

private final class TelegramTimelineRow: TableRowView {
    private var content: (NSTableCellView & AppKitChatRowRendering)?
    func refreshProcessElapsed() { content?.refreshProcessElapsed(now: Date()) }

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
        let sameItem = self.item === item
        super.set(item: item, animated: animated)
        guard let model = item as? TelegramTimelineItem else { return }
        model.prepareMountedHeight(width: bounds.width)
        let lane = model.readingLane(viewportWidth: bounds.width)
        let frame = NSRect(x: lane.minX, y: 0, width: lane.width, height: bounds.height)
        // A repeated SDK assignment of the identical immutable text item needs no new host root.
        if sameItem, model.row.images.isEmpty, let content, content.frame == frame { return }
        let view = model.cell(width: max(1, lane.width), reusing: content)
        if model.row.images.isEmpty {
            view.onImageGeometryChanged = nil
        } else {
            // Decoding may finish before this offscreen item first mounts.
            // Defer height notifications until TGUIKit finishes installing the row.
            let refresh = { [weak model] in
                DispatchQueue.main.async { [weak model] in model?.refreshImageGeometry() }
            }
            view.onImageGeometryChanged = refresh
            refresh()
        }
        if view !== content {
            content?.setAccessibilityParent(nil)
            content?.removeFromSuperview()
            content?.releaseRenderingResources()
            // TGUIKit exposes rows through stand-ins, without NSTableColumns.
            // Keep AppKit from synthesizing a cell parent for column zero.
            view.setAccessibilityParent(accessibilityStandIn)
            addSubview(view)
            content = view
        }
        if view.frame != frame { view.frame = frame }
    }

    override func layout() {
        super.layout()
        guard let model = item as? TelegramTimelineItem, let content else { return }
        let lane = model.readingLane(viewportWidth: bounds.width)
        let frame = NSRect(x: lane.minX, y: 0, width: lane.width, height: bounds.height)
        guard content.frame != frame else { return }
        if content.frame.width != lane.width {
            _ = content.reflow(model.row, availableWidth: lane.width)
        }
        content.frame = frame
    }
}
