import Foundation
import Testing
@testable import CorptieMac

@MainActor
struct SoftwareUpdateSettingsTests {
    @Test func versionUsesOnlyAvailableBundleValues() {
        @MainActor func label(_ version: String?, _ build: String?) -> String {
            var info: [String: String] = [:]
            info["CFBundleShortVersionString"] = version
            info["CFBundleVersion"] = build
            return SoftwareUpdater(info: info, isDevelopment: true).versionLabel
        }
        #expect(label(" 2.1.0", "301\n") == L10nFormat("Version %@ (build %@)", "2.1.0", "301"))
        #expect(label("2.1.0", nil) == "2.1.0")
        #expect(label("301", "301") == "301")
        #expect(label(" ", "301") == L10nFormat("Build %@", "301"))
        #expect(label(nil, "") == L10n("Version unknown"))
    }

    @Test func onlyProductionCanCheckManuallyWithoutSparkle() {
        let info = ["CFBundleIdentifier": "com.corptie.mac", "CFBundleShortVersionString": "0.5.337"]
        let development = SoftwareUpdater(info: info, isDevelopment: true)
        let unconfigured = SoftwareUpdater(info: info, isDevelopment: false)
        #expect(!development.canCheckForUpdates)
        #expect(unconfigured.canCheckForUpdates && unconfigured.state == .manualOnly)
        #expect(unconfigured.automaticChecksExplanation == L10n("This build supports manual checks only. Download and install updates from GitHub."))
        for updater in [development, unconfigured] {
            #expect(!updater.canChangeAutomaticChecks)
            updater.setAutomaticChecks(true)
            #expect(!updater.automaticallyChecksForUpdates)
        }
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
                "Version %@ (build %@)", "Check Now", "Official releases on GitHub", "Automatically check for updates",
                "Takes effect immediately. This setting does not enable automatic installation.",
                "Development builds do not check for production updates.",
                "Cannot check for updates because the installed version is unknown.",
                "Check GitHub for the latest official release.", "Version %@ is available. Download it from GitHub.",
                "You have the latest official release.", "Your version is newer than the latest official release (%@).",
                "Could not check GitHub for updates. Try again or visit the releases page.",
                "This build supports manual checks only. Download and install updates from GitHub.",
                "The update feed or verification key is invalid.", "The software updater could not start.",
                "Ready to check for updates.", "Checking for updates…", "Update in progress…", "The updater is unavailable.",
                "An update is available.", "No compatible updates found.", "Update cancelled.",
                "Update failed. Try again or visit the official releases page."
            ] {
                let value = try #require(values[key])
                #expect(!value.isEmpty)
                if language == "zh-Hans" { #expect(value != key) }
            }
            #expect(values["Build %@"]?.contains("%@") == true)
        }
    }
}
