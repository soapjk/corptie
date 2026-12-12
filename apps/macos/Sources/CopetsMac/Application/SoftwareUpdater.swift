import AppKit
import Combine
import Sparkle

/// Sparkle owns scheduling, download verification, replacement and relaunch.
/// Development bundles never subscribe to the production update channel.
@MainActor
final class SoftwareUpdater: NSObject, ObservableObject {
    static let shared = SoftwareUpdater()

    private var controller: SPUStandardUpdaterController? {
        didSet {
            if let updater = controller?.updater { observe(updater) }
        }
    }
    @Published private(set) var canCheckForUpdates = false
    @Published private(set) var automaticallyChecksForUpdates = false
    @Published private var sessionInProgress = false

    var status: SoftwareUpdateStatus {
        guard controller != nil else {
            return CorptieAppEnvironment.isDevelopment ? .development : .missingConfiguration
        }
        if sessionInProgress { return .inProgress }
        return canCheckForUpdates ? .configured : .unavailable
    }

    func start() {
        guard !CorptieAppEnvironment.isDevelopment,
              controller == nil,
              Bundle.main.bundleIdentifier == "com.corptie.mac",
              let feed = Bundle.main.object(forInfoDictionaryKey: "SUFeedURL") as? String,
              URL(string: feed)?.scheme == "https",
              let key = Bundle.main.object(forInfoDictionaryKey: "SUPublicEDKey") as? String,
              Data(base64Encoded: key)?.count == 32 else { return }
        controller = SPUStandardUpdaterController(
            startingUpdater: true, updaterDelegate: nil, userDriverDelegate: nil
        )
    }

    private func observe(_ updater: SPUUpdater) {
        // Sparkle can bring an existing prompt forward during an active session.
        // Keep action availability separate from the session's progress.
        updater.publisher(for: \.canCheckForUpdates)
            .removeDuplicates().assign(to: &$canCheckForUpdates)
        updater.publisher(for: \.sessionInProgress)
            .removeDuplicates().assign(to: &$sessionInProgress)
        updater.publisher(for: \.automaticallyChecksForUpdates)
            .removeDuplicates().assign(to: &$automaticallyChecksForUpdates)
    }

    func setAutomaticallyChecksForUpdates(_ enabled: Bool) {
        guard status.canChangeAutomaticChecks, let updater = controller?.updater,
              updater.automaticallyChecksForUpdates != enabled else { return }
        updater.automaticallyChecksForUpdates = enabled
    }

    func checkForUpdates() {
        guard let controller else {
            let alert = NSAlert()
            alert.messageText = L10n("Check for Updates…")
            alert.informativeText = status.text
            alert.runModal()
            return
        }
        guard controller.updater.canCheckForUpdates else { return }
        controller.checkForUpdates(nil)
    }
}

enum SoftwareUpdateStatus: Equatable {
    case development, missingConfiguration, configured, inProgress, unavailable

    var canChangeAutomaticChecks: Bool {
        self == .configured || self == .inProgress
    }

    @MainActor var text: String {
        switch self {
        case .development: L10n("Update checks are disabled in development builds.")
        case .missingConfiguration: L10n("Updates are not configured for this build.")
        case .configured: L10n("Updates are configured.")
        case .inProgress: L10n("Update in progress…")
        case .unavailable: L10n("The updater is unavailable.")
        }
    }
}
