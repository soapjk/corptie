import Foundation

/// Separate from the content worker: a slow formula must never queue a
/// structural update behind it. Only IDs and value revisions enter this actor.
public actor ConversationTimelinePlanner {
    public init() {}

    public struct Changes: Sendable {
        public var deletions: [Int] = []
        public var insertions: [Int] = []
        public var replacements: [Int] = []
    }

    public func changes<Version: Sendable & Equatable>(
        from old: [(String, Version)], to next: [(String, Version)]
    ) throws -> Changes {
        try Task.checkCancellation()
        let result = Self.compare(from: old, to: next)
        try Task.checkCancellation()
        return result
    }

    /// The same comparison is also used synchronously for small, bounded pages.
    public nonisolated static func compare<Version: Equatable>(
        from old: [(String, Version)], to next: [(String, Version)]
    ) -> Changes {
        let delta = next.map(\.0).difference(from: old.map(\.0))
        var result = Changes()
        for change in delta {
            switch change {
            case .remove(let i, _, _): result.deletions.append(i)
            case .insert(let i, _, _): result.insertions.append(i)
            }
        }
        result.deletions.reverse()
        var removed = result.deletions.makeIterator(), added = result.insertions.makeIterator()
        var remove = removed.next(), insert = added.next(), previous = 0
        for i in next.indices {
            if insert == i { insert = added.next(); continue }
            while remove == previous { previous += 1; remove = removed.next() }
            if old[previous].1 != next[i].1 { result.replacements.append(i) }
            previous += 1
        }
        return result
    }

    /// Native diffable collections handle insertion and deletion. Only ask
    /// UIKit to reconfigure retained rows with an actual presentation change.
    public func refresh<Version: Sendable & Equatable>(
        ids: [String], installed: Set<String>, previous: [String: Version],
        next: [String: Version], widthChanged: Bool
    ) throws -> [String] {
        try ids.filter { id in
            try Task.checkCancellation()
            return installed.contains(id) && (widthChanged || previous[id] != next[id])
        }
    }

    /// The native viewport is authoritative, including variable-height rows.
    /// Prefetch only adjacent rows, never the entire history on a jump.
    public nonisolated static func neighbors(of visible: Range<Int>, count: Int, radius: Int = 3,
                                               previousStart: Int? = nil) -> [Int] {
        guard !visible.isEmpty, radius > 0, count > 0,
              visible.lowerBound >= 0, visible.upperBound <= count else { return [] }
        let start = max(0, visible.lowerBound - radius)
        let end = visible.upperBound + min(radius, count - visible.upperBound)
        let lower = start..<visible.lowerBound
        let upper = visible.upperBound..<end
        guard let previousStart else { return Array(lower) + Array(upper) }
        // Look toward motion first, closest row first on either side.
        return visible.lowerBound > previousStart
            ? Array(upper) + lower.reversed()
            : Array(lower.reversed()) + upper
    }
}
