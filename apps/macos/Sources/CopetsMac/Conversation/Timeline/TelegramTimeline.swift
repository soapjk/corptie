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
        private var processClockEnabled = false

        func updateProcessClock(in table: TableView, rows: [AppKitChatTimelineRow], enabled: Bool, rowsChanged: Bool) {
            // A text-only revision cannot introduce a running process. Remember
            // a negative lookup too, so an idle clock never scans the history.
            guard rowsChanged || enabled != processClockEnabled else { return }
            processClockEnabled = enabled
            guard enabled else {
                stopProcessClock()
                return
            }
            guard let index = rows.lastIndex(where: {
                $0.nativeStyle == .process && $0.processState == .running && $0.processStartedAt != nil
            }) else {
                stopProcessClock()
                return
            }
            // The bottom spacer is row zero; prepending older history preserves this index.
            processIndex = rows.count - index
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
        fileprivate var deferredTail: TelegramTimelineItem?

        // The table grows upwards. A visible row can contain several screens
        // of text below the reader. Keep one screen of rendered text ahead.
        private func readingAboveTail(in table: TableView) -> Bool {
            guard !table.isAtBottom, table.count > 1 else { return false }
            let viewport = table.clipView.bounds
            let reply = table.rectOf(index: 1)
            return viewport.height > 0 && reply.intersects(viewport)
                && viewport.minY - reply.minY > viewport.height
        }

        fileprivate func applyStreamingItem(_ item: TableRowItem, at index: Int, in table: TableView) {
            if index == 1, let next = item as? TelegramTimelineItem,
               next.row.nativeStyle == .agent, next.row.processCount == nil,
               let shown = table.optionalItem(at: 1) as? TelegramTimelineItem,
               shown.row.isStreamingReply, shown.row.id == next.row.id, shown.row.sessionID == next.row.sessionID,
               shown.row.contentSurfaceRole == .assistant, next.row.contentSurfaceRole == .assistant,
               shown.row.isCommentary == next.row.isCommentary, shown.row.isExpanded == next.row.isExpanded,
               shown.row.replyIdentity == next.row.replyIdentity, shown.row.showsHeader == next.row.showsHeader,
               shown.row.images.isEmpty, next.row.images.isEmpty,
               readingAboveTail(in: table) || (deferredTail != nil && table.clipView.isAnimateScrolling),
               next.row.nativeText.utf8.count > shown.row.nativeText.utf8.count,
               next.row.nativeText.hasPrefix(shown.row.nativeText) {
                // Keep models current. Leave the mounted TextKit storage,
                // selection and scroll origin untouched until the reader nears the end.
                deferredTail = next
                // Finalizing a long reply can add several screens at once.
                // Reconcile outside the enclosing SwiftUI layout pass, just
                // like a scroll-driven reveal, so AppKit can settle the row
                // before ChatReadingSpace restores its top edge.
                if !next.row.isStreamingReply { scheduleLatestReport(in: table) }
                return
            }
            if index == 1 { deferredTail = nil }
            readingSpace?.replaceStreamingItem(item, at: index)
        }

        func revealTailIfNeeded(in table: TableView, navigating: Bool = false) {
            guard let item = deferredTail,
                  navigating || (!table.clipView.isAnimateScrolling
                    && (!item.row.isStreamingReply || !readingAboveTail(in: table))) else { return }
            deferredTail = nil
            guard table.optionalItem(at: 1)?.stableId == item.stableId else { return }
            readingSpace?.replaceStreamingItem(item, at: 1)
        }

        func scheduleLatestReport(in table: TableView) {
            guard !latestReportScheduled else { return }
            latestReportScheduled = true
            DispatchQueue.main.async { [weak self, weak table] in
                guard let self else { return }
                latestReportScheduled = false
                if let table {
                    revealTailIfNeeded(in: table)
                    reportLatest?(table.isAtBottom)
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
        table.mergesSaveVisibleInOneGroup = true
        table.getBackgroundColor = { .clear }
        let state = context.coordinator
        table.wheelDidSettle = { [weak state, weak table] in
            if let table { state?.revealTailIfNeeded(in: table) }
        }
        var viewportSize = CGSize.zero
        table.didLayoutViewport = { [weak state] table in
            if viewportSize != table.bounds.size {
                viewportSize = table.bounds.size
                // A viewport resize only changes reserved space. Going through
                // a content transition here would animate stationary messages.
                state?.readingSpace?.viewportDidResize()
                if state?.deferredTail != nil { state?.scheduleLatestReport(in: table) }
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
        state.readingSpace = reading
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
            table.prepareEnteringRows()
            state?.scheduleLatestReport(in: table)
            state?.schedulePosition(in: table)
        }
        return table
    }

    static func dismantleNSView(_ table: TableView, coordinator: Coordinator) {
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
            state.applyStreamingItem(item, at: 1, in: table)
            state.models[state.models.count - 1] = tail
            state.revision = revision
            appliedTail = true
        }
        if rowsChanged && !appliedTail {
            let old = state.remainingPrefix == 0 ? state.models : Array(state.models.dropFirst(state.remainingPrefix))
            let preparingHistory = state.remainingPrefix > 0
            state.stopHistoryPreparation()
            state.remainingPrefix = 0
            let projected = processRows(input.rows)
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
                    // A structural edit can move the pending reply away from
                    // row 1 even when the server revision has not changed.
                    if presentationChanged || (state.deferredTail != nil && previous == old.count - 1)
                        || old[previous].contentRevision != next[index].contentRevision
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
            state.deferredTail = nil
            if newSession { state.readingSpace?.reset() }
            let removals = deleted.reversed().map { old.count - $0 }
            let additions = inserted.reversed().map { (next.count - $0.0, $0.1) }
            let replacements = updated.reversed().map { (next.count - $0.0, $0.1) }
            if !removals.isEmpty || !additions.isEmpty || !replacements.isEmpty {
                let streamingOnly = !newSession && !presentationChanged && disclosureRevision == state.disclosureRevision
                    && removals.isEmpty && additions.isEmpty && updated.allSatisfy { index, _ in
                        next[index].isStreamingReply || old[index].isStreamingReply
                    }
                let preservingHistory = !newSession && !atBottom && !jump && !needsHistoryTarget
                    && disclosureRevision == state.disclosureRevision && !presentationChanged
                if streamingOnly, replacements.count == 1, let (index, item) = replacements.first,
                   state.readingSpace != nil {
                    state.applyStreamingItem(item, at: index, in: table)
                } else if streamingOnly || preservingHistory, let reading = state.readingSpace {
                    reading.performStreamingUpdate {
                        table.merge(with: TableUpdateTransition(deleted: removals, inserted: additions, updated: replacements, state: .none(nil)))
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
    }
}

final class TelegramTimelineTableView: TableView {
    @MainActor private struct ResizeRequest {
        weak var cell: TelegramMessageCell?
        weak var model: TelegramTimelineItem?
        let width: CGFloat
        var waitsForEnd = false

        var isCurrent: Bool {
            guard let cell, let model else { return false }
            return cell.model === model && model.mountedCell === cell && cell.window != nil
        }
    }

    private var readingPosition: TimelineResizePosition?
    private var pendingWidths: [ObjectIdentifier: ResizeRequest] = [:]
    // A row can be waiting for visibility, the end of a drag, or both.
    private var parkedWidths: [ObjectIdentifier: ResizeRequest] = [:]
    private var scheduledResize = false
    private var endingResize = false
    private var resizeTask: Task<Void, Never>?
    // A nil measurer uses exactly the same coalescing and geometry with
    // native synchronous sizing. This keeps paired measurements comparable.
    var resizeMeasurer: (@MainActor ([ConversationTextMeasurement.Request]) async -> [CGFloat])? = {
        await ConversationTextMeasurement.shared.heights(for: $0)
    }
    private(set) var resizeCommits = 0
    private(set) var measuredBatches = 0
    private(set) var heightInvalidations = 0
    var hasPendingResize: Bool { scheduledResize || resizeTask != nil || !pendingWidths.isEmpty }

    func forgetReadingPosition() { readingPosition = nil }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        for name in [NSWindow.didEndLiveResizeNotification, ConsoleNativeSplitView.didEndDividerTracking] {
            NotificationCenter.default.removeObserver(self, name: name, object: nil)
            if let window {
                NotificationCenter.default.addObserver(self, selector: #selector(resizeDidEnd(_:)),
                    name: name, object: window)
            }
        }
    }

    @objc private func resizeDidEnd(_ notification: Notification) {
        // Let AppKit finish updating the lane. An in-flight prose batch will
        // also drain parked rows when it returns, even without a new frame.
        guard !pendingWidths.isEmpty || !parkedWidths.isEmpty else { return }
        endingResize = true
        scheduleResize()
    }

    private var isResizing: Bool {
        documentView?.inLiveResize == true || ConsoleNativeSplitView.isResizing(self)
    }

    func cancelResize() {
        resizeTask?.cancel()
        resizeTask = nil
        pendingWidths.removeAll()
        parkedWidths.removeAll()
        endingResize = false
        forgetReadingPosition()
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
        guard resizeTask == nil, !scheduledResize else { return }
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
        guard !parkedWidths.isEmpty, let list = documentView as? NSTableView else { return }
        let live = isResizing
        // Querying rows(in:) can synchronously trigger automatic row sizing.
        // A parked table alone cannot become eligible while still dragging.
        if live && !parkedWidths.values.contains(where: { !$0.waitsForEnd }) { return }
        resumeRows(in: list.rows(in: clipView.bounds.insetBy(dx: 0, dy: -32)), live: live)
        if !pendingWidths.isEmpty { scheduleResize() }
    }

    private func resumeRows(in range: NSRange, live: Bool) {
        for (key, request) in parkedWidths {
            guard request.isCurrent, let model = request.model else {
                parkedWidths.removeValue(forKey: key)
                continue
            }
            if (!live || !request.waitsForEnd) && range.contains(model.index) {
                pendingWidths[key] = request
                parkedWidths.removeValue(forKey: key)
            }
        }
    }

    private func beginResize() {
        guard resizeTask == nil, window != nil, !pendingWidths.isEmpty || !parkedWidths.isEmpty else { return }
        let live = isResizing
        if live && pendingWidths.isEmpty { return }
        let range = (documentView as? NSTableView)?.rows(in: clipView.bounds.insetBy(dx: 0, dy: -32))
        if !live, let range { resumeRows(in: range, live: false) }
        var measureBatch = live || endingResize
        endingResize = false
        var targets: [ResizeRequest] = []
        for (key, request) in pendingWidths where request.isCurrent {
            guard let model = request.model else { continue }
            let deferred = request.waitsForEnd || (request.cell?.content as? AppKitSharedMessageTextCell)?.hasDeferredTables == true
            let outside = range?.contains(model.index) == false
            if (live && request.waitsForEnd) || ((live || deferred) && outside) {
                parkedWidths[key] = request
            } else {
                targets.append(request)
                if deferred { measureBatch = true }
            }
        }
        pendingWidths.removeAll(keepingCapacity: true)
        guard !targets.isEmpty else { return }
        // A one-off programmatic frame change must settle by the next
        // AppKit layout pass, including a hidden window before presentation.
        guard measureBatch, let measure = resizeMeasurer else {
            commitResize(targets, plans: Array(repeating: nil, count: targets.count), heights: [], deferTables: live)
            return
        }
        var measurements: [ConversationTextMeasurement.Request] = []
        let plans = targets.map { request -> MessageResizePlan? in
            guard let cell = request.cell?.content as? AppKitSharedMessageTextCell,
                  let model = request.model else { return nil }
            return cell.prepareResize(model.row, width: request.width, deferTables: live, requests: &measurements)
        }
        guard !measurements.isEmpty else {
            commitResize(targets, plans: plans, heights: [], deferTables: live)
            return
        }
        // One serial batch per timeline plus the newest target per mounted
        // cell. Finish a sampled width as a whole, even when a newer one is
        // waiting. Never apply its heights to a different card width.
        measuredBatches += 1
        resizeTask = Task(priority: .userInitiated) { [weak self, measurements] in
            let heights = await ChatPerformanceTrace.measure("TimelineResizeMeasure") {
                await measure(measurements)
            }
            guard !Task.isCancelled, let self else { return }
            ChatPerformanceTrace.measure("TimelineResizeCommit") {
                self.commitResize(targets, plans: plans, heights: heights, deferTables: live)
            }
            self.resizeTask = nil
            self.beginResize()
        }
    }

    private func commitResize(_ targets: [ResizeRequest], plans: [MessageResizePlan?], heights: [CGFloat],
                              deferTables: Bool) {
        guard window != nil, let list = documentView as? NSTableView else { return }
        var dirty = IndexSet()
        let live = isResizing
        // A prose-only batch can finish after mouse-up. Conversely a new
        // drag can start while the previous final widths are being measured.
        let holdTables = deferTables || live
        if let position = readingPosition, abs(position.expectedOrigin - clipView.bounds.minY) > 0.5 {
            forgetReadingPosition()
        }
        for (request, plan) in zip(targets, plans) {
            guard request.isCurrent, let model = request.model, let cell = request.cell,
                  let content = cell.content, let index = index(of: model), optionalItem(at: index) === model else { continue }
            if !live, request.width != cell.laneWidth { continue }
            let shared = content as? AppKitSharedMessageTextCell
            if live, shared?.canClipTableToLane == true {
                // The next gesture began before a previous measurement returned.
                deferResizeUntilEnd(cell, model: model)
                continue
            }
            defer {
                if shared?.hasDeferredTables == true { deferResizeUntilEnd(cell, model: model) }
            }
            if shared?.canKeepLayout(for: model.row, width: request.width, deferTables: holdTables) == true { continue }
            if readingPosition == nil { readingPosition = TimelineResizePosition(in: self) }
            let result: TimelineCellReflow
            if let shared {
                result = shared.reflow(model.row, availableWidth: request.width, plan: plan, heights: heights,
                    deferTables: holdTables)
            } else {
                result = content.reflow(model.row, availableWidth: request.width)
                // The last live frame may already have applied the final width.
                // Recheck just these rows after mouse-up, even if reflow is a no-op.
                if live, result == .resized || cell.needsHeightCheck {
                    cell.needsHeightCheck = true
                    deferResizeUntilEnd(cell, model: model)
                }
            }
            if result == .needsContent { cell.bind(model, width: cell.laneWidth) }
            let checkHeight = !live && shouldRemeasureAfterResize(cell)
            if result != .unchanged || checkHeight { dirty.insert(index) }
        }
        guard !dirty.isEmpty else { return }
        resizeCommits += 1
        NSAnimationContext.runAnimationGroup { context in
            context.duration = 0
            context.allowsImplicitAnimation = false
            list.layoutSubtreeIfNeeded()
            var changed = IndexSet()
            var stale = IndexSet()
            var restoreSelections: [() -> Void] = []
            for index in dirty {
                guard let cell = list.view(atColumn: 0, row: index, makeIfNecessary: false) as? TelegramMessageCell else {
                    changed.insert(index)
                    continue
                }
                let frame = list.rect(ofRow: index)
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
                updateAutomaticRowHeights(changed, resettingContainersAt: stale)
                for restore in restoreSelections { restore() }
            }
            didLayoutViewport?(self)
            readingPosition?.restore(in: self)
        }
        if !live { forgetReadingPosition() }
    }

    var didLayoutViewport: ((TableView) -> Void)?
    var wheelDidSettle: (() -> Void)?
    var onOlderWheelAtEdge: (() -> Void)?

    override func shouldRemeasureAfterResize(_ cell: NSView) -> Bool {
        guard let message = cell as? TelegramMessageCell else { return false }
        defer { message.needsHeightCheck = false }
        return message.needsHeightCheck
    }

    override func scrollWheel(with event: NSEvent) {
        forgetReadingPosition()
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
        clipView.scroll(to: target, animated: true, timingFunction: .easeOut, duration: 0.14) { [weak self] finished in
            if finished { self?.wheelDidSettle?() }
        }
    }

    override func layout() {
        super.layout()
        prepareEnteringRows()
        didLayoutViewport?(self)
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
        MainActor.assumeIsolated { mountedCell.map { max(1, $0.frame.height) } ?? 60 }
    }
    override var accessibilityLabel: String? { row.title.isEmpty ? row.nativeText : row.title }
    override var accessibilityIncludesChildren: Bool { true }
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

}

private final class TelegramTimelineRow: TableRowView {
    func refreshProcessElapsed() {
        (item as? TelegramTimelineItem)?.mountedCell?.content?.refreshProcessElapsed(now: Date())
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
    weak var timeline: TelegramTimelineTableView?
    fileprivate weak var model: TelegramTimelineItem?
    fileprivate var content: (NSTableCellView & AppKitChatRowRendering)?
    private var leading: NSLayoutConstraint?
    private var trailing: NSLayoutConstraint?
    fileprivate private(set) var laneWidth: CGFloat = 0
    fileprivate var needsHeightCheck = false

    func bind(_ model: TelegramTimelineItem, width: CGFloat) {
        needsHeightCheck = false
        if self.model?.mountedCell === self { self.model?.mountedCell = nil }
        self.model = model
        model.mountedCell = self
        let lane = model.readingLane(viewportWidth: width)
        let renderer = model.cell(width: max(1, lane.width), reusing: content)
        if renderer !== content {
            content?.releaseRenderingResources()
            content?.removeFromSuperview()
            content = renderer
            renderer.translatesAutoresizingMaskIntoConstraints = false
            addSubview(renderer)
            let left = renderer.leadingAnchor.constraint(equalTo: leadingAnchor)
            let right = renderer.trailingAnchor.constraint(equalTo: trailingAnchor)
            leading = left
            trailing = right
            NSLayoutConstraint.activate([left, right, renderer.topAnchor.constraint(equalTo: topAnchor),
                                         renderer.bottomAnchor.constraint(equalTo: bottomAnchor)])
        }
        renderer.onImageGeometryChanged = { [weak self] in self?.invalidateIntrinsicContentSize() }
        laneWidth = lane.width
        updateLane(width: width)
        if (renderer as? AppKitSharedMessageTextCell)?.hasDeferredTables == true {
            timeline?.deferResizeUntilEnd(self, model: model)
        }
    }

    override func setFrameSize(_ newSize: NSSize) {
        super.setFrameSize(newSize)
        updateLane(width: newSize.width)
    }

    private func updateLane(width: CGFloat) {
        guard width > 0, let model else { return }
        let lane = model.readingLane(viewportWidth: width)
        if leading?.constant != lane.minX { leading?.constant = lane.minX }
        let end = lane.maxX - width
        if trailing?.constant != end { trailing?.constant = end }
        if laneWidth != lane.width {
            laneWidth = lane.width
            if let timeline, timeline.rendererManagesWidthChanges {
                timeline.requestResize(self, model: model)
            } else if content?.reflow(model.row, availableWidth: lane.width) == .resized {
                // Keep a pending synchronous height check across width proposals.
                needsHeightCheck = true
            }
        }
    }
}
