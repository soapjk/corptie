import AppKit
import SwiftUI
import CorptieConversation
import CorptieClientCore

struct AppKitChatTimelineView: NSViewRepresentable {
    @Environment(\.conversationSkin) private var skin
    let sessionID: String
    let rows: [AppKitChatTimelineRow]
    let scrollToBottomRevision: Int
    var projectionSource: String? = nil
    var visibleCheck: UInt64? = nil
    var contentRevision: UInt64? = nil
    var memoryMarkerCounts: [String: Int] = [:]
    var renderInputs: SessionPageRenderInputs? = nil
    var baseDirectory: String? = nil
    var canAdvanceProcessClock = false
    @Binding var followsLatest: Bool
    let onToggleExpansion: (String) -> Void
    var onAction: (AppKitChatTimelineRow.Action) -> Void = { _ in }
    var onNearTop: () -> Void = {}
    var hasMoreHistory: Bool = false
    var onUnderfilledHistory: () -> Void = {}
    var initialPosition: AppKitChatTimelinePosition? = nil
    var onPositionChange: (AppKitChatTimelinePosition) -> Void = { _ in }
    var searchRowID: String? = nil
    var searchRowRevision = 0
    var navigationRowID: String? = nil
    var navigationRevision = 0
    var scrollToTurnID: String? = nil
    var scrollToTurnRevision: Int = 0
    var historyRequestEpoch: Int = 0
    /// Scrollable space occupied by chrome above the native viewport.
    var topClearance: CGFloat = 0
    /// Extend the native scrollable document for chrome overlaid on this viewport.
    /// The full-height clip view lets earlier rows pass beneath the glass.
    var bottomClearance: CGFloat = 0
    var reservesVerticalScrollerGutter = true
    var trailingScrollerExtension: CGFloat = 0
    /// Standard pages own the whole detail width so the overlay indicator can
    /// sit in the trailing blank gutter. The coordinator then keeps the message
    /// table in the centred reading lane. Compact/floating hosts keep the old
    /// full-width table and their own narrow viewport.
    var centersReadingLane = false

    nonisolated static func rowIndex(forTurnID turnID: String, in rows: [AppKitChatTimelineRow]) -> Int? {
        rows.firstIndex(where: {
            $0.id == turnID || $0.expandableTurnId == turnID || $0.id.contains(turnID)
        })
    }

    func makeCoordinator() -> Coordinator {
        let coordinator = Coordinator(
            sessionID: sessionID,
            baseDirectory: baseDirectory,
            canAdvanceProcessClock: canAdvanceProcessClock,
            followsLatest: $followsLatest,
            onToggleExpansion: onToggleExpansion,
            onAction: onAction,
            onNearTop: onNearTop,
            hasMoreHistory: hasMoreHistory,
            onUnderfilledHistory: onUnderfilledHistory,
            onPositionChange: onPositionChange
        )
        if let renderInputs {
            renderInputs.suspendNativePresentation = { [weak coordinator] in coordinator?.setPresentationActive(false) }
            renderInputs.resumeNativePresentation = { [weak coordinator] in coordinator?.setPresentationActive(true) }
            coordinator.setPresentationActive(renderInputs.acceptsPresentationUpdates)
        }
        coordinator.updateSkin(skin)
        return coordinator
    }

    func sizeThatFits(_ proposal: ProposedViewSize, nsView: NSScrollView, context: Context) -> CGSize? {
        // The parent owns the viewport, not the table's document/fitting size.
        // In the compact workspace a long row must wrap inside its card rather
        // than widen the NSViewRepresentable into the neighbouring Project grid.
        let width = proposal.width ?? 10
        let height = proposal.height ?? 10
        return CGSize(
            width: width.isFinite ? max(0, width) : 10,
            height: height.isFinite ? max(0, height) : 10
        )
    }

    func makeNSView(context: Context) -> NSScrollView {
        let tableView = Self.makeTableView()
        let scrollView = Self.makeScrollView(tableView: tableView)

        (scrollView as? FirstLayoutRestoringScrollView)?.trailingScrollerExtension = trailingScrollerExtension
        context.coordinator.setReservesVerticalScrollerGutter(reservesVerticalScrollerGutter)
        context.coordinator.setCentersReadingLane(centersReadingLane)
        context.coordinator.attach(tableView: tableView, scrollView: scrollView)
        (scrollView as? FirstLayoutRestoringScrollView)?.onFloatingClearance = { [weak coordinator = context.coordinator] height in
            coordinator?.setBottomClearance(height)
        }
        context.coordinator.setProcessClockEnabled(canAdvanceProcessClock)
        if let initialPosition, !initialPosition.followsLatest {
            context.coordinator.prepareInitialPosition(initialPosition)
        } else {
            context.coordinator.prepareInitialScrollToBottom()
        }
        context.coordinator.apply(rows: rows, contentRevision: contentRevision, projectionSource: projectionSource, memoryMarkerCounts: memoryMarkerCounts, animated: false)
        context.coordinator.setTopClearance(topClearance)
        context.coordinator.setBottomClearance((scrollView as? FirstLayoutRestoringScrollView)?.currentFloatingClearance ?? bottomClearance)
        context.coordinator.lastScrollToBottomRevision = scrollToBottomRevision
        context.coordinator.lastScrollToTurnRevision = scrollToTurnRevision
        context.coordinator.lastHistoryRequestEpoch = historyRequestEpoch
        context.coordinator.applySearchTarget(rowID: searchRowID, revision: searchRowRevision)
        context.coordinator.applyMessageNavigation(rowID: navigationRowID, revision: navigationRevision)
        return scrollView
    }

    static func dismantleNSView(_ scrollView: NSScrollView, coordinator: Coordinator) {
        // A Session switch removes this host immediately. Flush the viewport
        // synchronously so the 120ms scroll debounce cannot lose the user's
        // last position while the coordinator is being released.
        coordinator.publishPositionImmediately()
    }

    static func makeTableView() -> NSTableView {
        let tableView = IntrinsicHeightTableView()
        // Modern macOS otherwise chooses the inset table style. That inset is
        // outside the column: a viewport-wide chat column is shifted right and
        // its trailing edge gets clipped. Cards own their spacing, so the table
        // itself must stay edge-to-edge.
        tableView.style = .plain
        tableView.headerView = nil
        tableView.backgroundColor = .clear
        tableView.gridStyleMask = []
        tableView.intercellSpacing = NSSize(width: 0, height: 2)
        tableView.rowHeight = 100 // SDK estimate for unmounted rows.
        tableView.usesAutomaticRowHeights = true
        tableView.selectionHighlightStyle = .none
        tableView.allowsEmptySelection = true
        tableView.focusRingType = .none
        tableView.columnAutoresizingStyle = .uniformColumnAutoresizingStyle
        let column = NSTableColumn(identifier: Coordinator.columnIdentifier)
        column.resizingMask = .autoresizingMask
        column.minWidth = 0
        column.maxWidth = CGFloat.greatestFiniteMagnitude
        tableView.addTableColumn(column)
        return tableView
    }

    static func makeScrollView(tableView: NSTableView) -> NSScrollView {
        let scrollView = FirstLayoutRestoringScrollView()
        scrollView.forcesOverlayScrollers = true
        scrollView.contentView = NSClipView()
        scrollView.automaticallyAdjustsContentInsets = false
        scrollView.drawsBackground = false
        scrollView.hasVerticalScroller = true
        scrollView.verticalScroller = TimelineIntentScroller()
        ProjectNavigationScrollStyle.configure(scrollView)
        scrollView.contentView.drawsBackground = false
        scrollView.hasHorizontalScroller = false
        scrollView.autohidesScrollers = true
        scrollView.verticalScrollElasticity = .none
        scrollView.horizontalScrollElasticity = .none
        let documentView = TimelineScrollDocumentView()
        documentView.autoresizingMask = [.width]
        // Width-autoresizing is the default; the coordinator switches it off
        // only for the centred reading lane, where it owns the table's origin.
        tableView.autoresizingMask = [.width]
        documentView.addSubview(tableView)
        scrollView.documentView = documentView
        return scrollView
    }

    func updateNSView(_ scrollView: NSScrollView, context: Context) {
        let trace = SessionSwitchTrace.shared.start(.timelineUpdate, sessionID: sessionID)
        defer { SessionSwitchTrace.shared.finish(trace) }
        context.coordinator.switchSessionIfNeeded(
            to: sessionID,
            initialPosition: initialPosition,
            deferReloadUntilRowsArrive: true
        )
        (scrollView as? FirstLayoutRestoringScrollView)?.trailingScrollerExtension = trailingScrollerExtension
        context.coordinator.setReservesVerticalScrollerGutter(reservesVerticalScrollerGutter)
        context.coordinator.setCentersReadingLane(centersReadingLane)
        context.coordinator.updateSkin(skin)
        context.coordinator.updateBaseDirectory(baseDirectory)
        context.coordinator.updateProcessCollapseLocalization()
        context.coordinator.setProcessClockEnabled(canAdvanceProcessClock)
        context.coordinator.onToggleExpansion = onToggleExpansion
        context.coordinator.onAction = onAction
        context.coordinator.onNearTop = onNearTop
        context.coordinator.onUnderfilledHistory = onUnderfilledHistory
        context.coordinator.updateHistoryAvailability(hasMoreHistory)
        context.coordinator.onPositionChange = onPositionChange
        context.coordinator.reconcileVisibleViewport(check: visibleCheck)
        context.coordinator.apply(rows: rows, contentRevision: contentRevision, projectionSource: projectionSource, memoryMarkerCounts: memoryMarkerCounts, animated: context.transaction.animation != nil)
        // Decide whether to follow new rows against the previous stable
        // viewport before changing the document's chrome clearances.
        context.coordinator.setTopClearance(topClearance)
        context.coordinator.setBottomClearance((scrollView as? FirstLayoutRestoringScrollView)?.currentFloatingClearance ?? bottomClearance)
        if let initialPosition {
            context.coordinator.restoreIfNeeded(position: initialPosition)
        }
        if context.coordinator.lastScrollToBottomRevision != scrollToBottomRevision {
            context.coordinator.lastScrollToBottomRevision = scrollToBottomRevision
            context.coordinator.jumpToLatest()
        }
        context.coordinator.applySearchTarget(rowID: searchRowID, revision: searchRowRevision)
        context.coordinator.applyMessageNavigation(rowID: navigationRowID, revision: navigationRevision)
        if context.coordinator.lastScrollToTurnRevision != scrollToTurnRevision {
            context.coordinator.lastScrollToTurnRevision = scrollToTurnRevision
            if let scrollToTurnID { context.coordinator.scrollToTurn(scrollToTurnID) }
        }
        if context.coordinator.lastHistoryRequestEpoch != historyRequestEpoch {
            context.coordinator.lastHistoryRequestEpoch = historyRequestEpoch
            context.coordinator.rearmHistoryRequest()
        }
    }

    typealias Coordinator = AppKitChatTimelineCoordinator
}

/// The table owns only message rows. Its enclosing document owns scrollable
/// clearance under the overlaid header and composer.
final class TimelineScrollDocumentView: NSView {
    override var isFlipped: Bool { true }
}
