import AppKit
import SwiftUI
import CorptieConversation
import CorptieClientCore

struct AppKitChatTimelineView: View {
    let sessionID: String
    let rows: [AppKitChatTimelineRow]
    let scrollToBottomRevision: Int
    var projectionSource: String? = nil
    var visibleCheck: UInt64? = nil
    var contentRevision: UInt64? = nil
    var streamingTailRevision: UInt64? = nil
    var streamingTailBaseRevision: UInt64? = nil
    var memoryMarkerCounts: [String: Int] = [:]
    var renderInputs: SessionPageRenderInputs? = nil
    var baseDirectory: String? = nil
    var canAdvanceProcessClock = false

    func coversStreamingTail(after previous: UInt64, through revision: UInt64) -> Bool {
        guard streamingTailRevision == revision else { return false }
        if previous &+ 1 == revision { return true }
        guard let base = streamingTailBaseRevision else { return false }
        return base <= previous && previous < revision
    }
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
    var awaitsFirstSubmission = false
    var onFirstSubmissionPositioned: () -> Void = {}

    nonisolated static func rowIndex(forTurnID turnID: String, in rows: [AppKitChatTimelineRow]) -> Int? {
        rows.firstIndex(where: {
            $0.id == turnID || $0.expandableTurnId == turnID || $0.id.contains(turnID)
        })
    }

    var body: some View { TelegramTimeline(input: self) }
}

@MainActor
func conversationReadingLane(viewportWidth: CGFloat, centers: Bool) -> CGRect {
    let lane = centers
        ? WorkbenchStyle.lane(viewportWidth: viewportWidth)
        : CGRect(x: 0, y: 0, width: viewportWidth, height: 0)
    let laneWidth = min(viewportWidth, max(120, lane.width))
    let laneMinX = centers ? (viewportWidth - laneWidth) / 2 : 0
    // Row content reserves its own leading gutter. Rebase that gutter into
    // the viewport margin so reply edges meet the composer's outer lane.
    // Grow only to the left: right-aligned user messages keep their edge.
    let leadingGutter = centers ? min(ReplyLeadingLayout.contentLeading, laneMinX) : 0
    let tableWidth = laneWidth + leadingGutter
    return CGRect(x: laneMinX - leadingGutter, y: 0, width: tableWidth, height: 0)
}
