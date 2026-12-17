import Foundation
import Testing
@testable import CorptieMac

struct BackendRecoveryTests {
    private let crashedJob = """
    gui/501/com.corptie.backend = {
        state = not running
        last terminating signal = Trace/BPT trap: 5
        resource coalition = {
            state = active
        }
        job state = exited
    }
    """

    @Test func runtimeRecoveryRequiresAnAbnormalExitOfAnInactiveJob() {
        var recovery = BackendExitRecovery()
        func check(_ job: String?) -> Bool { recovery.shouldRestartAfterMiss(job: job) }
        #expect(!check(nil))
        for job in [
            "state = running\npid = 123\nlast terminating signal = Trace/BPT trap: 5",
            "state = not running\npid = 123\nlast exit code = 1",
            "state = spawning\nlast exit code = 1",
            "state = not running\nlast exit code = (never exited)",
            "state = not running\nlast exit code = 0",
            "state = not running\nlast terminating signal = Terminated: 15",
            "state = not running\nlast terminating signal = unknown",
            "last exit code = 1"
        ] {
            #expect(!check(job))
        }
        #expect(check(crashedJob))
        #expect(check("state = not running\nlast exit code = 1"))
    }

    @Test func runtimeRecoveryOnlyRearmsAfterSustainedReadiness() throws {
        var recovery = BackendExitRecovery()
        func crash() -> Bool { recovery.shouldRestartAfterMiss(job: crashedJob) }
        let ready = BackendHealthSnapshot(stateReadable: true, schemaMigration: nil)
        #expect(crash())
        recovery.recordHealth(ready)
        #expect(crash())
        for _ in 0..<3 { recovery.recordHealth(ready) }
        recovery.recordHealth(BackendHealthSnapshot(stateReadable: false, schemaMigration: nil))
        recovery.recordHealth(ready)
        #expect(!crash())
        let migration = try JSONDecoder().decode(SchemaMigrationProgress.self,
            from: Data(#"{"active":true,"phase":"backup","completed":0,"total":1}"#.utf8))
        for _ in 0..<4 {
            recovery.recordHealth(BackendHealthSnapshot(stateReadable: true, schemaMigration: migration))
        }
        #expect(!crash())
        for _ in 0..<4 { recovery.recordHealth(ready) }
        #expect(crash())
    }

    @Test func rapidRelaunchRetriesAfterOldServiceDisappearsAndStops() {
        var state = BackendRecovery()
        let actions = (0...60).map { state.observe(now: Double($0), reachable: false, migration: nil) }
        #expect(actions.indices.filter { actions[$0] == .ensureRunning } == [2,6,14,30])
        #expect(actions.indices.filter { actions[$0] == .diagnose } == [45])
        #expect(state.observe(now: 61, reachable: true, migration: nil) == .wait)
        #expect(state.observe(now: 62, reachable: false, migration: nil) == .wait)
        #expect(state.observe(now: 64, reachable: false, migration: nil) == .ensureRunning)
    }

    @Test func backupCheckAndProgressDoNotRestartBackend() throws {
        let json = #"{"active":true,"phase":"backup","completed":0,"total":1,"step":"quick_check","progressSeq":198}"#
        var migration = try JSONDecoder().decode(SchemaMigrationProgress.self, from: Data(json.utf8))
        var state = BackendRecovery()
        for time: Double in [0, 45, 240, 345] {
            #expect(state.observe(now: time, reachable: true, migration: migration) == .wait)
        }
        #expect(state.observe(now: 3600, reachable: true, migration: migration) == .diagnose)
        migration.step = "copy"
        #expect(state.observe(now: 3601, reachable: true, migration: migration) == .wait)
        migration.progressSeq = 199
        #expect(state.observe(now: 3839, reachable: true, migration: migration) == .wait)
        #expect(state.observe(now: 4079, reachable: true, migration: migration) == .diagnose)
    }
}

extension BackendRecoveryTests {
    @Test func diagnosticsRemoveUserContent() {
        let log = """
        private
        [backend-startup] {"stage":"resolveDataPath.stalled","stalledMs":30000,"message":"private"}
        [backend-stall] {"queueWaitMs":13000,"workers":[{"method":"decideRuntimeQueueOperation","elapsedMs":8000,"queueDepth":5,"args":["private"]}]}
        [backend-stall] {"workers":[{"method":"/private/user","elapsedMs":6000}]}
        """
        let report = CorptieBackendSupervisor.diagnosticEvents(Data(log.utf8))
        #expect(!report.contains("private"))
        #expect(report.contains("resolveDataPath.stalled"))
        #expect(report.contains("decideRuntimeQueueOperation elapsedMs=8000 queueDepth=5"))
    }
}
