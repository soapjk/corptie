import SwiftUI
import CorptieConversation

/// The menu can also route to General to explain an unavailable check.
struct CheckForUpdatesButton: View {
    let title: String
    let isEnabled: Bool
    let status: String
    let action: () -> Void

    var body: some View {
        Button(title, action: action).buttonStyle(.corptieAction)
            .disabled(!isEnabled)
            .help(status)
    }
}

struct SoftwareUpdateSettingsSection: View {
    @ObservedObject var updater: SoftwareUpdater
    @ObservedObject var appLanguage = AppLanguageController.shared

    var body: some View {
        let status = updater.statusMessage
        VStack(alignment: .leading, spacing: 16) {
            SettingsSectionHeading(title: L10n("Software Update"), mode: updater.versionLabel)
                .accessibilityIdentifier("settings.updates.version")

            SettingsOptionRow(title: status) {
                VStack(alignment: .trailing, spacing: 8) {
                    CheckForUpdatesButton(
                        title: L10n("Check Now"), isEnabled: updater.canCheckForUpdates, status: status,
                        action: updater.checkForUpdates
                    )
                    .accessibilityIdentifier("settings.updates.check")
                    if let releasePage = updater.releasePage {
                        Link(L10n("Official releases on GitHub"), destination: releasePage)
                            .accessibilityIdentifier("settings.updates.releases")
                    }
                }
            }

            let title = L10n("Automatically check for updates")
            let explanation = updater.automaticChecksExplanation
            SettingsOptionRow(title: title, explanation: explanation) {
                Toggle(title, isOn: Binding(
                    get: { updater.automaticallyChecksForUpdates },
                    set: updater.setAutomaticChecks
                ))
                .toggleStyle(.switch)
                .labelsHidden()
                .disabled(!updater.canChangeAutomaticChecks)
                .accessibilityLabel(title)
                .accessibilityHint(explanation)
                .accessibilityIdentifier("settings.updates.automatic")
            }
        }
    }
}
