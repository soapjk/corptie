import Foundation
import Testing
@testable import CorptieMac

struct BackendRecoveryTests {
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
