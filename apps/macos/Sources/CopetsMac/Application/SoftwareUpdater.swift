import AppKit
import Sparkle

/// Sparkle owns scheduling, download verification, replacement and relaunch.
/// Development bundles never subscribe to the production update channel.
@MainActor
final class SoftwareUpdater: NSObject {
    private var controller: SPUStandardUpdaterController?

    func start() {
        guard configurationStatus.isConfigured, controller == nil else { return }
        controller = SPUStandardUpdaterController(
            startingUpdater: true, updaterDelegate: nil, userDriverDelegate: nil
        )
    }

    func checkForUpdates() {
        guard let controller else {
            let alert = NSAlert()
            alert.messageText = L10n("Check for Updates…")
            alert.informativeText = L10n("Automatic updates are not configured for this build.")
            alert.runModal()
            return
        }
        controller.checkForUpdates(nil)
    }
}
