import SwiftUI

/// Both the application command and the General page follow Sparkle's menu validation.
struct CheckForUpdatesButton: View {
    @ObservedObject var updater: SoftwareUpdater
    @ObservedObject var appLanguage = AppLanguageController.shared

    var body: some View {
        Button(L10n("Check for Updates…")) { updater.checkForUpdates() }
            .disabled(!updater.canCheckForUpdates)
            .help(updater.status.text)
    }
}

struct SoftwareUpdateSettingsSection: View {
    @ObservedObject var updater: SoftwareUpdater
    @ObservedObject var appLanguage = AppLanguageController.shared

    private static let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String
    private static let build = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String

    var body: some View {
        SettingsSectionHeading(title: L10n("Software Update"), mode: updater.status.text)
        SettingsOptionRow(title: L10n("Current version"),
                          explanation: Self.versionLabel(version: Self.version, build: Self.build)) {
            CheckForUpdatesButton(updater: updater)
                .accessibilityIdentifier("settings.updates.check")
        }
        SettingsOptionRow(title: L10n("Automatically check for updates"),
                          explanation: L10n("Takes effect immediately")) {
            Toggle(L10n("Automatically check for updates"), isOn: Binding(
                get: { updater.automaticallyChecksForUpdates },
                set: { updater.setAutomaticallyChecksForUpdates($0) }
            ))
            .toggleStyle(.switch)
            .labelsHidden()
            .disabled(!updater.status.canChangeAutomaticChecks)
            .accessibilityIdentifier("settings.updates.automatic")
        }
    }

    static func versionLabel(version: String?, build: String?) -> String {
        let version = version?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let build = build?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if version.isEmpty {
            return build.isEmpty ? L10n("Version unknown") : L10nFormat("Build %@", build)
        }
        return build.isEmpty || build == version ? version : "\(version) (\(build))"
    }
}
