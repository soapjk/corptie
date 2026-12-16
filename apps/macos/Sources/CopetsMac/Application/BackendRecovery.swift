import Foundation

/// The service may still be registered while launchd is finishing a bootout.
/// Only an unreachable transport warrants another attempt to start it.
struct BackendRecovery {
    private static let retrySeconds: [TimeInterval] = [2, 6, 14, 30]
    private var next = 0
    private var since: TimeInterval?
    private var marker: String?
    private var reported = false

    enum Action: Equatable { case wait, ensureRunning, diagnose }

    mutating func observe(now: TimeInterval, reachable: Bool, migration: SchemaMigrationProgress?) -> Action {
        let active = migration?.active == true
        let key = active ? "migration-\(migration?.phase ?? "")-\(migration?.step ?? "")-\(migration?.progressSeq ?? migration?.completed ?? 0)"
            : (reachable ? "initializing" : "offline")
        if marker != key {
            marker = key
            since = now
            next = 0
            reported = false
        }
        let elapsed = now - (since ?? now)
        let timeout: TimeInterval = active ? (migration?.step == "quick_check" ? 3600 : 240) : 45
        if elapsed >= timeout {
            guard !reported else { return .wait }
            reported = true
            return .diagnose
        }
        if !reachable && next < Self.retrySeconds.count && elapsed >= Self.retrySeconds[next] {
            next += 1
            return .ensureRunning
        }
        return .wait
    }
}
