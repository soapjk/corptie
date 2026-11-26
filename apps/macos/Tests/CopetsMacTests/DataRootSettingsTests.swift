import Foundation
import Testing
import CorptieClientCore
@testable import CorptieMac

struct DataRootSettingsTests {
    @Test @MainActor func unifiedSaveIncludesSessionDefaultsAndCanClearOptionalSelections() throws {
        let body = BackendSettingsAPI.updateBody(dataRoot: "/test", expectedSourceDataRoot: nil,
            choiceParser: nil, codexBackend: nil, codeDiff: nil, agentProxy: nil, gateway: nil,
            sessionCreationDefaults: .init(providerId: "neutral", model: "selected", reasoningLevel: "high"))
        let settings = try #require(body["newSessionDefaults"] as? [String: Any])
        let defaults = try #require(settings["taskCreation"] as? [String: Any])
        #expect(defaults["model"] as? String == "selected")
        #expect(defaults["reasoningLevel"] as? String == "high")
        #expect(JSONSerialization.isValidJSONObject(body))
        let cleared = BackendSettingsAPI.updateBody(dataRoot: "/test", expectedSourceDataRoot: nil,
            choiceParser: nil, codexBackend: nil, codeDiff: nil, agentProxy: nil, gateway: nil,
            sessionCreationDefaults: .init())
        #expect(JSONSerialization.isValidJSONObject(cleared))
        let clearedSettings = try #require(cleared["newSessionDefaults"] as? [String: Any])
        let clearedDefaults = try #require(clearedSettings["taskCreation"] as? [String: Any])
        #expect(clearedDefaults["model"] is NSNull)
    }
    @Test func backendSettingsDecodesTheControlledMigrationOperation() throws {
        let data = Data(#"""
        {
          "environment":"development",
          "dataRoot":"/Users/example/.corptie",
          "dataRootMigration":{
            "operationId":"data_root_migration:one",
            "generation":8,
            "phase":"restartRequired",
            "sourceDataRoot":"/old/root",
            "targetDataRoot":"/Users/example/.corptie",
            "restartRequired":true,
            "oldDataRootRetained":true,
            "history":[{"phase":"preflight","at":"2026-08-28T00:00:00.000Z"}],
            "receipt":{
              "databaseIntegrity":"ok",
              "keyRecordCounts":{"projects":2,"tasks":3,"sessions":4,"artifact_versions":5},
              "artifactCount":5,
              "artifactBytes":128,
              "verifiedFileCount":9,
              "verifiedFileBytes":512,
              "sourceDataRoot":"/old/root",
              "dataRoot":"/Users/example/.corptie"
            }
          }
        }
        """#.utf8)
        let settings = try JSONDecoder().decode(BackendSettings.self, from: data)
        #expect(settings.dataRoot == "/Users/example/.corptie")
        #expect(settings.dataRootMigration?.phase == "restartRequired")
        #expect(settings.dataRootMigration?.restartRequired == true)
        #expect(settings.dataRootMigration?.receipt?.keyRecordCounts["sessions"] == 4)
    }

    @Test func backendSettingsRejectsUnknownAndDeprecatedPathFields() {
        for field in ["dataDir", "logDir", "dbPath", "configPath", "mysteryPath"] {
            let data = Data("{\"dataRoot\":\"/tmp/corptie\",\"\(field)\":\"/tmp/retired\"}".utf8)
            #expect(throws: DecodingError.self) {
                try JSONDecoder().decode(BackendSettings.self, from: data)
            }
        }
    }

    @Test func settingsViewOnlyOffersTheUnifiedDataRoot() throws {
        let source = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/CopetsMac/Settings/SettingsView.swift")
        let contents = try String(contentsOf: source, encoding: .utf8)
        #expect(contents.contains("Text(L10n(\"Data Root\"))"))
        #expect(contents.contains("chooseDataRoot()"))
        #expect(contents.contains("dataRootMigrationPhaseLabel"))
        #expect(contents.contains("DataRootMigrationDialogState"))
        #expect(contents.contains("Migrate and Restart"))
        #expect(contents.contains("confirmDataRootMigration"))
        #expect(contents.contains("await backendClient.loadSettings()"))
        #expect(contents.contains("dataRoot = backendClient.settings?.dataRoot"))
        #expect(contents.contains("never deleted automatically"))
        #expect(!contents.contains("Text(L10n(\"Log Directory\"))"))
        #expect(!contents.contains("settings.dbPath"))
        #expect(!contents.contains("settings.configPath"))
    }

    @Test func migrationProgressAdvancesAcrossControlledRestartPhases() {
        let phases = [
            "preflight", "quiescing", "checkpointing", "copying", "verifying",
            "switching", "restartRequired", "reconnecting", "completed"
        ]
        let progress = phases.map(DataRootMigrationPresentation.progress(for:))
        #expect(progress == progress.sorted())
        #expect(progress.first == 0.08)
        #expect(progress.last == 1.0)
        #expect(DataRootMigrationPresentation.progress(for: "failed") == 0)
        #expect(DataRootMigrationPresentation.pathsEqual("/tmp/corptie", "/tmp/example/../corptie/"))
        #expect(!DataRootMigrationPresentation.pathsEqual("/tmp/corptie", "/tmp/other"))
    }

    @Test func migrationFailureDecodesConcretePersistentWriterBlockers() throws {
        let data = Data(#"""
        {
          "operationId":"data_root_migration:busy",
          "generation":2,
          "phase":"failed",
          "sourceDataRoot":"/old/root",
          "targetDataRoot":"/new/root",
          "restartRequired":false,
          "oldDataRootRetained":true,
          "error":{
            "code":"DATA_ROOT_MIGRATION_BUSY",
            "message":"Data Root migration is blocked by active persistent project.",
            "details":{"blockers":[
              {"kind":"active_session_turns","count":2},
              {"kind":"scheduled_tasks","count":1}
            ]}
          },
          "history":[]
        }
        """#.utf8)
        let operation = try JSONDecoder().decode(DataRootMigrationOperation.self, from: data)
        #expect(operation.error?.code == "DATA_ROOT_MIGRATION_BUSY")
        #expect(operation.error?.details?.blockers?.map(\.count) == [2, 1])
    }

    @Test func migrationFailureDecodesAffectedArtifactWithoutExposingAnAbsolutePath() throws {
        let data = Data(#"""
        {
          "operationId":"data_root_migration:artifact",
          "generation":3,
          "phase":"failed",
          "sourceDataRoot":"/old/root",
          "targetDataRoot":"/new/root",
          "restartRequired":false,
          "oldDataRootRetained":true,
          "error":{
            "code":"DATA_ROOT_ARTIFACT_MISSING",
            "message":"Artifact content referenced by the active database is missing.",
            "details":{"artifactId":"artifact:one","version":2,"storageKey":"objects/aa/hash"}
          },
          "history":[]
        }
        """#.utf8)
        let operation = try JSONDecoder().decode(DataRootMigrationOperation.self, from: data)
        #expect(operation.error?.details?.artifactId == "artifact:one")
        #expect(operation.error?.details?.version == 2)
        #expect(operation.error?.message.contains("/old/root") == false)
    }

    @Test func settingsControllerDecodesStructuredMigrationFailuresAndPollsProgress() throws {
        let source = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/CopetsMac/Backend/BackendSettingsController.swift")
        let contents = try String(contentsOf: source, encoding: .utf8)
        #expect(contents.contains("DataRootMigrationErrorEnvelope"))
        let apiURL = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/CopetsMac/Backend/BackendSettingsAPI.swift")
        let api = try String(contentsOf: apiURL, encoding: .utf8)
        #expect(contents.contains("settingsAPI.currentMigration()"))
        #expect(api.contains("data-root-migrations/current"))
        #expect(contents.contains("refreshDataRootMigrationStatus(expectedTarget:"))
        #expect(contents.contains("dataRootMigrationPresentationPhase = operation.phase"))
        #expect(contents.contains("settingsAPI.patch(body, timeoutInterval: 60 * 60)"))
        #expect(api.contains("request.timeoutInterval = timeoutInterval"))
        #expect(contents.contains("expectedSourceDataRoot: migrationRequested ? settings?.dataRoot : nil"))
        #expect(api.contains("body[\"expectedSourceDataRoot\"] = activeDataRoot"))
        #expect(contents.contains("try await completeDataRootMigrationHandoff(operation)"))
    }

    @Test func pendingMigrationRecoverySurvivesAnAppProcessRestart() throws {
        let pending = PendingDataRootMigrationRecovery(
            operationId: "data_root_migration:app-crash",
            targetDataRoot: "/Volumes/Data/Corptie",
            recordedAt: Date(timeIntervalSince1970: 1_787_875_200)
        )
        let restored = try JSONDecoder().decode(
            PendingDataRootMigrationRecovery.self,
            from: JSONEncoder().encode(pending)
        )
        #expect(restored == pending)

        let intent = PendingDataRootMigrationRecovery(
            operationId: nil,
            targetDataRoot: "/Volumes/Data/Corptie",
            recordedAt: Date(timeIntervalSince1970: 1_787_875_201)
        )
        let restoredIntent = try JSONDecoder().decode(
            PendingDataRootMigrationRecovery.self,
            from: JSONEncoder().encode(intent)
        )
        #expect(restoredIntent == intent)

        let source = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/CopetsMac/Backend/BackendSettingsController.swift")
        let contents = try String(contentsOf: source, encoding: .utf8)
        #expect(contents.contains("recoverPendingDataRootMigrationIfNeeded"))
        #expect(contents.contains("ensureBackendRunningForPendingDataRootMigration"))
        #expect(contents.contains("clearPendingDataRootMigration"))
        #expect(contents.contains("persistPendingDataRootMigration(targetDataRoot: trimmed)"))
        #expect(contents.contains("pending.operationId == nil || pending.operationId == operation.operationId"))
    }
}
