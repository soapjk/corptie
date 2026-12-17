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

/// After the first connection, only restart a registered job that launchd
/// reports has crashed. A slow health probe alone says nothing about its PID.
struct BackendExitRecovery {
    private var attempts = 0
    private var readableProbes = 0

    mutating func recordHealth(_ health: BackendHealthSnapshot) {
        readableProbes = health.stateReadable && health.schemaMigration?.active != true ? readableProbes + 1 : 0
        // Four consecutive 15s probes keep a brief startup from rearming a crash loop.
        if readableProbes >= 4 { attempts = 0 }
    }

    mutating func shouldRestartAfterMiss(job: String?) -> Bool {
        readableProbes = 0
        guard attempts < 2, let job else { return false }
        let lines = job.split(separator: "\n").map { $0.trimmingCharacters(in: .whitespaces) }
        func field(_ name: String) -> String? {
            let prefix = name + " = "
            return lines.first { $0.hasPrefix(prefix) }.map { String($0.dropFirst(prefix.count)) }
        }
        guard field("state") == "not running", field("pid") == nil else { return false }
        if let signal = field("last terminating signal") {
            // launchctl prints e.g. "Trace/BPT trap: 5". Respect deliberate stops.
            guard let number = Int32(signal.split(separator: " ").last ?? ""),
                  number > 0, ![SIGTERM, SIGINT, SIGHUP].contains(number) else { return false }
        } else {
            guard let code = field("last exit code").flatMap(Int.init), code != 0 else { return false }
        }
        attempts += 1
        return true
    }
}
