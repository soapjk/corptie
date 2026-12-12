import Foundation
import Testing
@testable import CorptieMac

@MainActor
struct SoftwareUpdateSettingsTests {
    @Test func versionUsesOnlyAvailableBundleValues() {
        #expect(SoftwareUpdateSettingsSection.versionLabel(version: "2.1.0", build: "301") == "2.1.0 (301)")
        #expect(SoftwareUpdateSettingsSection.versionLabel(version: "2.1.0", build: nil) == "2.1.0")
        #expect(SoftwareUpdateSettingsSection.versionLabel(version: "301", build: "301") == "301")
        #expect(SoftwareUpdateSettingsSection.versionLabel(version: " ", build: "301") == L10nFormat("Build %@", "301"))
        #expect(SoftwareUpdateSettingsSection.versionLabel(version: nil, build: "") == L10n("Version unknown"))
    }

    @Test func inactiveUpdaterCannotChangeAutomaticChecks() {
        let updater = SoftwareUpdater()
        #expect(!updater.canCheckForUpdates)
        #expect(!updater.status.canChangeAutomaticChecks)
        updater.setAutomaticallyChecksForUpdates(true)
        #expect(!updater.automaticallyChecksForUpdates)
    }

    @Test func automaticCheckPreferenceDependsOnUpdaterAvailability() {
        #expect(SoftwareUpdateStatus.configured.canChangeAutomaticChecks)
        #expect(SoftwareUpdateStatus.inProgress.canChangeAutomaticChecks)
        #expect(!SoftwareUpdateStatus.unavailable.canChangeAutomaticChecks)
        #expect(!SoftwareUpdateStatus.development.canChangeAutomaticChecks)
        #expect(!SoftwareUpdateStatus.missingConfiguration.canChangeAutomaticChecks)
        #expect(SoftwareUpdateStatus.development.text != SoftwareUpdateStatus.missingConfiguration.text)
    }

    @Test func bothLanguagesCoverUpdateControlsAndStates() throws {
        let resources = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Sources/CopetsMac/Resources")
        for language in ["en", "zh-Hans"] {
            let file = resources.appendingPathComponent("\(language).lproj/Localizable.strings")
            let values = try #require(PropertyListSerialization.propertyList(
                from: Data(contentsOf: file), format: nil
            ) as? [String: String])
            for key in [
                "Software Update", "Current version", "Version unknown", "Build %@", "Check for Updates…",
                "Automatically check for updates", "Updates are configured.", "Updates are not configured for this build.",
                "Update checks are disabled in development builds.", "Update in progress…", "The updater is unavailable."
            ] {
                let value = try #require(values[key])
                #expect(!value.isEmpty)
                if language == "zh-Hans" { #expect(value != key) }
            }
            #expect(values["Build %@"]?.contains("%@") == true)
        }
    }
}
