import Foundation

enum SessionHistoryPageMerger {
    static func oldestHistoryItem(in items: [CodexThreadItem]) -> CodexThreadItem? {
        items.first { $0.supplementalHistoryContext != true }
    }

    /// Prepends a page only while the cursor used to request it is still the
    /// active oldest item. A second response for the same cursor is stale after
    /// the first response advances the window and must not be applied again.
    static func prepend(
        pageItems: [CodexThreadItem],
        to currentItems: [CodexThreadItem],
        requestedBeforeID: String
    ) -> [CodexThreadItem]? {
        guard oldestHistoryItem(in: currentItems)?.id == requestedBeforeID else { return nil }

        var positions: [String: Int] = [:]
        positions.reserveCapacity(pageItems.count + currentItems.count)

        var merged: [CodexThreadItem] = []
        merged.reserveCapacity(pageItems.count + currentItems.count)
        for item in pageItems { append(item, to: &merged, positions: &positions) }
        for item in currentItems { append(item, to: &merged, positions: &positions, resident: true) }
        return currentItems.contains { $0.supplementalHistoryContext == true }
            ? stableChronologicalChatItems(merged) : merged
    }

    /// An anchor window can be separated from the currently loaded tail by an
    /// intentional gap. Keep the bounded anchor neighborhood first, retain the
    /// cached tail for an immediate "jump to latest", and remove overlap by
    /// stable item identity without manufacturing intermediate history.
    static func mergeAnchorWindow(
        _ windowItems: [CodexThreadItem],
        with currentItems: [CodexThreadItem],
        retainedTailLimit: Int? = nil
    ) -> [CodexThreadItem] {
        var positions: [String: Int] = [:]
        let tail = retainedTailLimit.map { Array(currentItems.suffix(max(0, $0))) } ?? currentItems
        positions.reserveCapacity(windowItems.count + tail.count)
        var merged: [CodexThreadItem] = []
        merged.reserveCapacity(windowItems.count + tail.count)
        // A jump/restore may attach a distant neighborhood to the live tail.
        // Only an overlap with a contiguous tail row proves the gap is closed.
        let contiguousIDs = Set(tail.lazy.filter { $0.supplementalHistoryContext != true }.map(\.id))
        let detached = !contiguousIDs.isEmpty && windowItems.allSatisfy { !contiguousIDs.contains($0.id) }
        for var item in windowItems {
            if detached { item.supplementalHistoryContext = true }
            append(item, to: &merged, positions: &positions)
        }
        for item in tail { append(item, to: &merged, positions: &positions, resident: true) }
        return stableChronologicalChatItems(merged)
    }

    private static func append(
        _ item: CodexThreadItem,
        to merged: inout [CodexThreadItem],
        positions: inout [String: Int],
        resident: Bool = false
    ) {
        if let index = positions[item.id] {
            let current = merged[index]
            if current.type == "executionPlan", item.type == "executionPlan",
               let currentPlan = current.executionPlan,
               let candidatePlan = item.executionPlan,
               currentPlan.planId == candidatePlan.planId {
                if candidatePlan.revision > currentPlan.revision { merged[index] = item }
            } else if resident {
                // Keep live contents while allowing a page to fill a history gap.
                var latest = item
                if current.supplementalHistoryContext != true { latest.supplementalHistoryContext = nil }
                merged[index] = latest
            }
            return
        }
        positions[item.id] = merged.count
        merged.append(item)
    }
}
