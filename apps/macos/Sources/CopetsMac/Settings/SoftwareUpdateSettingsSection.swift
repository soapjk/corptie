import SwiftUI

struct SoftwareUpdateSettingsSection: View {
    @ObservedObject var updater: SoftwareUpdater

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            SettingsSectionHeading(title: L10n("Software Update"), mode: updater.versionLabel)
                .accessibilityIdentifier("settings.update.version")

            SettingsOptionRow(title: updater.state.message) {
                VStack(alignment: .trailing, spacing: 8) {
                    Button(L10n("Check Now")) { updater.checkForUpdates() }
                        .disabled(!updater.canCheckForUpdates)
                        .accessibilityIdentifier("settings.update.check")
                    if !updater.isAvailable || updater.state == .failed {
                        Link(L10n("Official releases on GitHub"), destination: SoftwareUpdater.releasesURL)
                            .accessibilityIdentifier("settings.update.releases")
                    }
                }
            }

            let title = L10n("Automatically check for updates")
            let explanation = L10n("Takes effect immediately. This setting does not enable automatic installation.")
            SettingsOptionRow(title: title, explanation: explanation) {
                Toggle(title, isOn: Binding(
                    get: { updater.automaticallyChecksForUpdates },
                    set: updater.setAutomaticChecks
                ))
                .toggleStyle(.switch)
                .labelsHidden()
                .disabled(!updater.isAvailable)
                .accessibilityLabel(title)
                .accessibilityHint(explanation)
                .accessibilityIdentifier("settings.update.automaticChecks")
            }
        }
    }
}
