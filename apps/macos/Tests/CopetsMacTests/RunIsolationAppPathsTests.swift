import XCTest
@testable import CorptieMac

final class RunIsolationAppPathsTests: XCTestCase {
    func testDevelopmentBackendConfigurationRequiresExternalCanonicalPaths() {
        let environment = [
            "CORPTIE_DEVELOPMENT_BACKEND_LAUNCHER": "/Volumes/T9/project/scripts/start-backend-development.sh",
            "CORPTIE_DEVELOPMENT_BACKEND_LOG": "/Volumes/T9/data/backend.log"
        ]
        XCTAssertEqual(
            CorptieProcessLifecycle.developmentBackendConfiguration(
                environment: environment,
                isDevelopment: true
            ),
            DevelopmentBackendConfiguration(
                launcherURL: URL(fileURLWithPath: environment["CORPTIE_DEVELOPMENT_BACKEND_LAUNCHER"]!),
                logURL: URL(fileURLWithPath: environment["CORPTIE_DEVELOPMENT_BACKEND_LOG"]!)
            )
        )
        XCTAssertNil(CorptieProcessLifecycle.developmentBackendConfiguration(
            environment: environment,
            isDevelopment: false
        ))
        XCTAssertNil(CorptieProcessLifecycle.developmentBackendConfiguration(
            environment: [
                "CORPTIE_DEVELOPMENT_BACKEND_LAUNCHER": "/tmp/start-backend-development.sh",
                "CORPTIE_DEVELOPMENT_BACKEND_LOG": "/Volumes/T9/data/backend.log"
            ],
            isDevelopment: true
        ))
        XCTAssertNil(CorptieProcessLifecycle.developmentBackendConfiguration(
            environment: [
                "CORPTIE_DEVELOPMENT_BACKEND_LAUNCHER": "/Volumes/T9/project/../bad.sh",
                "CORPTIE_DEVELOPMENT_BACKEND_LOG": "/Volumes/T9/data/backend.log"
            ],
            isDevelopment: true
        ))
    }

    func testProductionStandaloneAndDevelopmentStorage() throws {
        let support = URL(fileURLWithPath: "/tmp/synthetic-support")
        let production = try RunIsolationAppPaths(environment: [:], productionBundle: true)
        let standalone = try RunIsolationAppPaths(environment: [:], productionBundle: false)
        let development = try RunIsolationAppPaths(environment: [
            "CORPTIE_ENV": "development",
            "CORPTIE_USER_DEFAULTS_SUITE": "com.corptie.development.first",
            "CORPTIE_PRESENTATION_DATA_DIR": "/Volumes/T9/dev/first"
        ], productionBundle: true)
        XCTAssertFalse(production.isDevelopment)
        XCTAssertEqual(production.suite, "com.corptie.mac.production")
        XCTAssertEqual(production.cloudCredentialService, "com.corptie.mac.cloud-credentials")
        XCTAssertTrue(standalone.isDevelopment)
        XCTAssertEqual(standalone.suite, "com.corptie.mac.development")
        XCTAssertNotEqual(production.credentialDirectory(applicationSupportURL: support),
                          standalone.credentialDirectory(applicationSupportURL: support))
        XCTAssertEqual(development.credentialDirectory(applicationSupportURL: support).path, "/Volumes/T9/dev/first/security")
        XCTAssertEqual(development.cloudCredentialService, "com.corptie.mac.cloud-credentials.com.corptie.development.first")
    }

    func testIsolatedRunUsesOnlyItsOwnSuiteAndDirectoryEvenInProductionBundle() throws {
        let config = try RunIsolationAppPaths(environment: [
            "CORPTIE_RUN_ID": "run:one", "CORPTIE_USER_DEFAULTS_SUITE": "com.corptie.run.one",
            "CORPTIE_DATA_DIR": "/Volumes/T9/runs/one", "CORPTIE_PRESENTATION_DATA_DIR": "/tmp/unused"
        ], productionBundle: true)
        XCTAssertTrue(config.isDevelopment)
        XCTAssertEqual(config.suite, "com.corptie.run.one")
        XCTAssertEqual(config.cloudCredentialService, "com.corptie.mac.cloud-credentials.com.corptie.run.one")
        XCTAssertEqual(config.dataDirectory?.path, "/Volumes/T9/runs/one")
    }

    func testInvalidStartupIdentifiesTheField() {
        let suite = "CORPTIE_USER_DEFAULTS_SUITE"
        let data = "CORPTIE_DATA_DIR"
        let presentation = "CORPTIE_PRESENTATION_DATA_DIR"
        let cases: [([String: String], String)] = [
            ([suite: "com.corptie.run.other"], suite),
            (["CORPTIE_RUN_ID": "one"], suite),
            (["CORPTIE_RUN_ID": "one", suite: "com.corptie.run.one"], data),
            (["CORPTIE_RUN_ID": "one", suite: "com.corptie.run.one", data: "/tmp/invalid"], data),
            ([presentation: "/tmp/invalid"], presentation),
            ([presentation: "/Volumes/../private/tmp"], presentation)
        ]
        for (environment, field) in cases {
            XCTAssertThrowsError(try RunIsolationAppPaths(environment: environment, productionBundle: false)) {
                XCTAssertTrue($0.localizedDescription.contains(field))
            }
        }
    }
}
