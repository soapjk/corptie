import Foundation
import Observation
import CorptieConversation

/// Shared by mounted rows and the history loader. A distant streaming tail
/// can wait before rendering. Scrolling never waits for Markdown or a network read.
@MainActor @Observable final class PadTimelineMotion {
    private(set) var active = false
    @ObservationIgnored private var waiters: [UUID: CheckedContinuation<Void, Never>] = [:]
    @ObservationIgnored private var firstRowID: String?
    @ObservationIgnored private(set) var heldTail: String?

    func begin(firstRowID: String?) {
        self.firstRowID = firstRowID
        active = true
    }

    // A network page requested earlier can finish during a new gesture.
    // Observe motion only when the leading row changes. Live tail updates
    // and removal of the old row still pass through immediately.
    func presentedIDs(_ ids: [String]) -> [String] {
        guard let firstRowID, firstRowID != ids.first, active,
              let start = ids.firstIndex(of: firstRowID) else { return ids }
        return Array(ids[start...])
    }

    func end() {
        firstRowID = nil
        active = false
        wakeWaiters()
    }

    func setHeldTail(_ id: String?) {
        guard id != heldTail else { return }
        let released = heldTail != nil
        heldTail = id
        if released && !active { wakeWaiters() }
    }

    private func wakeWaiters() {
        guard !waiters.isEmpty else { return }
        let ready = waiters
        waiters.removeAll(keepingCapacity: true)
        for waiter in ready.values { waiter.resume() }
    }

    /// A reused row cancels its own task. Never keep the old body alive
    /// until the end of a potentially long drag.
    func waitUntilIdle(holding rowID: String? = nil) async {
        while !Task.isCancelled && (active || (rowID != nil && rowID == heldTail)) {
            let id = UUID()
            await withTaskCancellationHandler {
                await withCheckedContinuation { waiters[id] = $0 }
            } onCancel: {
                Task { @MainActor in self.waiters.removeValue(forKey: id)?.resume() }
            }
        }
    }
}

/// One worker and one reading-position callback for the life of a timeline.
struct PadMessageRendering: Equatable, Sendable {
    let worker: ConversationMessageRenderer
    let motion: PadTimelineMotion?
    let willUpdate: @MainActor @Sendable () -> Void
    static let fallback = Self(worker: ConversationMessageRenderer(premeasureText: false), motion: nil, willUpdate: {})

    static func == (lhs: Self, rhs: Self) -> Bool { lhs.worker === rhs.worker }
}

/// Keep the presented version separate from the worker's newest layout.
/// In particular, an unrelated view refresh during a drag must not install
/// a newly cached result before the row's task is allowed to publish it.
@MainActor @Observable final class PadMessageBody {
    typealias Snapshot = ConversationMessageRenderer.Snapshot
    static func isStreaming(turnStatus: String?, status: String?) -> Bool {
        func active(_ value: String) -> Bool {
            switch value.lowercased() {
            case "running", "inprogress", "in_progress", "streaming": true
            default: false
            }
        }
        return turnStatus.map(active) == true && (status.map(active) ?? true)
    }
    @ObservationIgnored private var mounted = false
    @ObservationIgnored private var initial: Snapshot?
    private var published: Snapshot?

    func visible(for request: ConversationMessageRenderer.Request,
                 worker: ConversationMessageRenderer) -> Snapshot? {
        if !mounted {
            mounted = true
            initial = worker.cachedSnapshot(for: request)
        }
        guard let body = published ?? initial,
              body.content.request.canDisplayWhilePreparing(request) else { return nil }
        return body
    }

    func publish(_ snapshot: Snapshot, in rendering: PadMessageRendering, holding rowID: String? = nil) async {
        if let motion = rendering.motion { await motion.waitUntilIdle(holding: rowID) }
        guard !Task.isCancelled else { return }
        rendering.willUpdate()
        initial = nil
        published = snapshot
    }
}

/// Local-only numeric/boolean snapshots. No message, session or account data.
struct PadTimelineDiagnosticRecord: Codable, Sendable {
    var timestamp = Date().timeIntervalSince1970
    var uptime = ProcessInfo.processInfo.systemUptime
    let event: String
    let page: UUID
    let flags: [String: Bool]
    let numbers: [String: Double]
}

/// A bounded non-blocking producer; all encoding and file IO stay off main.
final class PadTimelineDiagnosticLog: @unchecked Sendable {
    static let shared = PadTimelineDiagnosticLog(directory: FileManager.default
        .urls(for: .cachesDirectory, in: .userDomainMask)[0]
        .appendingPathComponent("TimelineDiagnostics"))
    private let directory: URL
    private let limit: Int
    private let queue = DispatchQueue(label: "corptie.timeline-diagnostics", qos: .utility)
    private let slots = DispatchSemaphore(value: 128)
    init(directory: URL, limit: Int = 1_048_576) {
        self.directory = directory; self.limit = limit
    }
    func append(_ record: PadTimelineDiagnosticRecord) {
        guard slots.wait(timeout: .now()) == .success else { return }
        queue.async { [self] in
            defer { slots.signal() }
            do {
                var data = try JSONEncoder().encode(record)
                data.append(10)
                guard data.count <= limit else { return }
                let fm = FileManager.default
                try fm.createDirectory(at: directory, withIntermediateDirectories: true)
                let current = directory.appendingPathComponent("current.jsonl")
                let previous = directory.appendingPathComponent("previous.jsonl")
                let size = (try? fm.attributesOfItem(atPath: current.path)[.size] as? NSNumber)?.intValue ?? 0
                if size + data.count > limit {
                    if fm.fileExists(atPath: previous.path) { try fm.removeItem(at: previous) }
                    try fm.moveItem(at: current, to: previous)
                }
                if !fm.fileExists(atPath: current.path) { fm.createFile(atPath: current.path, contents: nil) }
                let handle = try FileHandle(forWritingTo: current)
                defer { try? handle.close() }
                try handle.seekToEnd()
                try handle.write(contentsOf: data)
            } catch {
                // Diagnostics must never interrupt delivery or scrolling.
                NSLog("Timeline diagnostic write failed (%@)", String(describing: type(of: error)))
            }
        }
    }
    /// Only used by host tests, never by the UI.
    func drainForTesting() { queue.sync {} }
}

/// User intent only. The system owns sizing, scrolling and keyboard physics.
struct PadStandardTimelinePolicy: Equatable {
    enum BottomSource { case layout, gesture, finalGesturePosition }

    private(set) var followsLatest = true
    private(set) var interacting = false
    private(set) var unreadBelow = false
    private(set) var restoring = false
    private(set) var atBottom = true
    mutating func begin(saved: PadTimelineReadingPosition?) {
        followsLatest = saved?.followsLatest ?? true
        restoring = saved?.followsLatest == false
    }
    mutating func beginInteraction(bottom: Bool? = nil) {
        if let bottom { atBottom = bottom }
        // Touching/overscrolling the bottom is not leaving it. Geometry may
        // remain unchanged throughout that gesture, so no callback repairs a
        // flag unconditionally cleared here.
        followsLatest = followsLatest && !restoring && atBottom
        interacting = true; restoring = false
    }
    mutating func endInteraction(bottom: Bool? = nil, keyboardChanging: Bool = false,
                                 userReachedBottom: Bool = true) {
        guard interacting else { return }
        if let bottom { atBottom = bottom }
        interacting = false
        if atBottom && userReachedBottom {
            followsLatest = true
            unreadBelow = false
        } else if !atBottom && !keyboardChanging {
            followsLatest = false
        }
    }
    mutating func observeBottom(_ bottom: Bool, keyboardChanging: Bool, source: BottomSource = .layout) {
        atBottom = bottom
        guard !restoring else { return }
        // Content can contract past the reader and then grow again without
        // a single user event. Only an identified gesture can resume following.
        if bottom && ((interacting && source == .gesture) || source == .finalGesturePosition) {
            followsLatest = true
        } else if !bottom && interacting && !keyboardChanging && source == .gesture {
            followsLatest = false
        }
        if bottom && followsLatest { unreadBelow = false }
    }
    static func confirmsBottom(after end: PadNativeTimelineGeometry, now: PadNativeTimelineGeometry) -> Bool {
        end.contentHeight == now.contentHeight && end.viewportHeight == now.viewportHeight &&
            end.topInset == now.topInset && end.bottomInset == now.bottomInset &&
            now.offset >= end.offset && now.isAtBottom
    }
    mutating func contentChanged() { if !followsLatest { unreadBelow = true } }
    mutating func jump() { restoring = false; interacting = false; followsLatest = true; unreadBelow = false }
    mutating func restored() { restoring = false; followsLatest = false }
    /// The native offset, SwiftUI's visible boundary and the realized last
    /// row can settle on different passes during a streaming replacement.
    func tailIsSettled(_ geometry: PadNativeTimelineGeometry, frame: CGRect?, viewport: CGRect) -> Bool {
        guard atBottom, geometry.isAtBottom, let frame else { return false }
        return PadTimelineVisibilityRecovery.isVisible(frame, in: viewport)
    }

    /// A missing frame during a drag can leave us with just the system's
    /// visible ID. Never infer a request for the latest row from a lost bookmark.
    func recoveryTarget(ids: [String], bookmarkID: String?, visibleID: String?) -> String? {
        guard !interacting, let last = ids.last, last != "__history__" else { return nil }
        if followsLatest { return last }
        if let bookmarkID, bookmarkID != "__history__", ids.contains(bookmarkID) { return bookmarkID }
        guard !restoring, let visibleID, visibleID != "__history__", ids.contains(visibleID) else { return nil }
        return visibleID
    }
    func showsJump(hasMessages: Bool, keyboardVisible: Bool, keyboardChanging: Bool) -> Bool {
        hasMessages && !restoring && !atBottom && !keyboardVisible && !keyboardChanging
    }
    static func bottomReached(visibleBottom: CGFloat, contentHeight: CGFloat) -> Bool {
        guard visibleBottom.isFinite, contentHeight.isFinite else { return false }
        return visibleBottom >= contentHeight - 1
    }
    static func prependsHistory(previous: [String], current: [String]) -> Bool {
        guard current.count > previous.count,
              let first = previous.first(where: { $0 != "__history__" }),
              current.first(where: { $0 != "__history__" }) != first else { return false }
        return current.contains(first)
    }
    static func restorationAnchor(minY: CGFloat, viewportHeight: CGFloat, rowHeight: CGFloat) -> CGFloat? {
        let denominator = viewportHeight - rowHeight
        guard abs(denominator) > 1 else { return nil }
        return minY / denominator
    }
}
