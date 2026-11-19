import Foundation

/// Development-only, file-backed probe for the live-resize timeline path.
///
/// One session per drag gesture. Each stage accumulates (count, totalMs,
/// maxMs, rows); nested stages are intentional — a parent's self time is its
/// total minus the sum of its children, which is what separates the competing
/// hypotheses (key-view-loop/layout vs forced reconcile vs cell creation).
///
/// The file is written only when a drag ends, never on the hot path. Disabled
/// entirely outside Development, where every call is a single guard.
@MainActor
final class TimelineResizeProbe {
    static let shared = TimelineResizeProbe()

    private static let logPath: String = {
        let directory = NSHomeDirectory() + "/Library/Logs/Corptie"
        try? FileManager.default.createDirectory(atPath: directory,
                                                  withIntermediateDirectories: true)
        return directory + "/timeline-resize-probe.log"
    }()

    enum Stage: String, CaseIterable {
        case frameNotify        // containerFrameDidChange -> containerGeometryDidChange
        case commitGeometry     // commitContainerGeometry
        case synchronizeWidth   // synchronizeTableWidth
        case noteHeight         // invalidateRowHeights -> noteHeightOfRows
        case reconcileLayout    // reconcileLayout(synchronously:)
        case commitCorrection   // commitCorrection
        case viewFor            // tableView(_:viewFor:row:) calls
        case cellCreated        // cache miss: a new cell was allocated
        case cellReused         // cache hit
        case cellWidthUpdate    // updateLayoutIfContentUnchanged/intrinsicContent
    }

    struct Metric {
        var count = 0
        var totalMs = 0.0
        var maxMs = 0.0
        var rows = 0
    }

    /// Opaque per-call token. `nil` means this call was not sampled (probe off
    /// or no session), so `stop` is a no-op and the guard stays off the hot path.
    struct Token {
        let stage: Stage
        let started: TimeInterval
    }

    private let enabled = CorptieAppEnvironment.isDevelopment
    private var sessionOpen = false
    private var sessionStart: TimeInterval = 0
    private var sessionIndex = 0
    private var metrics: [Stage: Metric] = [:]

    // MARK: - Session boundary

    /// Called on every frame-notification entry with the live-resize state
    /// already computed by the coordinator. Opens a session on the first
    /// resizing frame so only gestures that actually touch the timeline count.
    func beginIfNeeded(isResizing: Bool) {
        guard enabled, isResizing, !sessionOpen else { return }
        sessionOpen = true
        sessionIndex += 1
        sessionStart = ProcessInfo.processInfo.systemUptime
        metrics = [:]
    }

    /// Called from windowDidEndLiveResize (also fired for divider tracking).
    func endSession() {
        guard enabled, sessionOpen else { return }
        sessionOpen = false
        let wallMs = (ProcessInfo.processInfo.systemUptime - sessionStart) * 1000
        var line = "t=\(Int(Date().timeIntervalSince1970)) session=\(sessionIndex) wallMs=\(Int(wallMs))"
        for stage in Stage.allCases {
            guard let m = metrics[stage], m.count > 0 else { continue }
            line += " \(stage.rawValue)=\(m.count)/\(Int(m.totalMs))ms"
            line += "/max\(Int(m.maxMs))"
            if stage == .noteHeight { line += "/rows\(m.rows)" }
        }
        line += "\n"
        append(line)
        metrics = [:]
    }

    // MARK: - Recording

    @discardableResult
    func start(_ stage: Stage) -> Token? {
        guard enabled, sessionOpen else { return nil }
        return Token(stage: stage, started: ProcessInfo.processInfo.systemUptime)
    }

    func stop(_ token: Token?, rows: Int = 0) {
        guard enabled, sessionOpen, let token else { return }
        let elapsed = (ProcessInfo.processInfo.systemUptime - token.started) * 1000
        var m = metrics[token.stage, default: Metric()]
        m.count += 1
        m.totalMs += elapsed
        m.maxMs = max(m.maxMs, elapsed)
        m.rows += rows
        metrics[token.stage] = m
    }

    func count(_ stage: Stage, by amount: Int = 1) {
        guard enabled, sessionOpen else { return }
        var m = metrics[stage, default: Metric()]
        m.count += amount
        metrics[stage] = m
    }

    // MARK: - Output

    private func append(_ line: String) {
        guard let data = line.data(using: .utf8) else { return }
        if let handle = FileHandle(forWritingAtPath: Self.logPath) {
            handle.seekToEndOfFile()
            try? handle.write(contentsOf: data)
            try? handle.close()
        } else {
            try? data.write(to: URL(fileURLWithPath: Self.logPath))
        }
    }
}
