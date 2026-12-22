import CorptieClientCore
import AppKit
import Combine
import Sparkle

/// One controller for the app menu, status item and settings. The launch
/// delegate starts the configured channel. Opening settings never starts a check.
@MainActor
final class SoftwareUpdater: NSObject, ObservableObject, SPUUpdaterDelegate {
    static let shared = SoftwareUpdater(
        info: Bundle.main.infoDictionary ?? [:], isDevelopment: CorptieAppEnvironment.isDevelopment
    )
    static let releasesURL = URL(string: "https://github.com/soapjk/corptie/releases/latest")!

    enum State: Equatable {
        case development, unknownVersion, invalidConfiguration, startFailed
        case githubReady, newRelease(MacReleaseVersion), currentRelease, aheadOfRelease(MacReleaseVersion)
        case releaseCheckFailed
        case ready, checking, updateAvailable, noUpdate, cancelled, failed

        @MainActor var message: String {
            switch self {
            case .development: L10n("Development builds do not check for production updates.")
            case .unknownVersion: L10n("Cannot check for updates because the installed version is unknown.")
            case .githubReady: L10n("Check GitHub for the latest official release.")
            case .newRelease(let latest): L10nFormat("Version %@ is available. Download it from GitHub.", latest.string)
            case .currentRelease: L10n("You have the latest official release.")
            case .aheadOfRelease(let latest):
                L10nFormat("Your version is newer than the latest official release (%@).", latest.string)
            case .releaseCheckFailed: L10n("Could not check GitHub for updates. Try again or visit the releases page.")
            case .invalidConfiguration: L10n("The update feed or verification key is invalid.")
            case .startFailed: L10n("The software updater could not start.")
            case .ready: L10n("Ready to check for updates.")
            case .checking: L10n("Checking for updates…")
            case .updateAvailable: L10n("An update is available.")
            case .noUpdate: L10n("No compatible updates found.")
            case .cancelled: L10n("Update cancelled.")
            case .failed: L10n("Update failed. Try again or visit the official releases page.")
            }
        }

        static func initial(_ configuration: SoftwareUpdateConfiguration, installedRelease: MacReleaseVersion?) -> Self {
            switch configuration {
            case .configured: .ready
            case .development, .unsupportedBundle: .development
            case .notConfigured: installedRelease == nil ? .unknownVersion : .githubReady
            case .missingFeedURL, .invalidFeedURL, .missingPublicKey, .invalidPublicKey: .invalidConfiguration
            }
        }

        func finishing(with error: Error?) -> Self {
            // Sparkle also completes normally after a dismissed dialog. Only
            // an explicit no-update result can establish that nothing was found.
            guard let error = error as NSError? else { return self == .checking ? .cancelled : self }
            if error.domain == SUSparkleErrorDomain {
                switch error.code {
                case Int(SUError.noUpdateError.rawValue): return .noUpdate
                case Int(SUError.installationCanceledError.rawValue),
                     Int(SUError.installationAuthorizeLaterError.rawValue): return .cancelled
                default: break
                }
            }
            if error.domain == NSURLErrorDomain && error.code == NSURLErrorCancelled { return .cancelled }
            return .failed
        }
    }

    /// Bind to Sparkle's KVO properties, including changes from its own UI.
    /// The actions retain the controller for the lifetime of this session.
    @MainActor
    struct Session {
        let canCheck: AnyPublisher<Bool, Never>
        let inProgress: AnyPublisher<Bool, Never>
        let automaticChecks: AnyPublisher<Bool, Never>
        let setAutomaticChecks: (Bool) -> Void
        let check: () -> Void

        static func start(delegate: SPUUpdaterDelegate) throws -> Self {
            let controller = SPUStandardUpdaterController(
                startingUpdater: false, updaterDelegate: delegate, userDriverDelegate: nil
            )
            try controller.updater.start()
            return Self(
                canCheck: controller.updater.publisher(for: \.canCheckForUpdates).eraseToAnyPublisher(),
                inProgress: controller.updater.publisher(for: \.sessionInProgress).eraseToAnyPublisher(),
                automaticChecks: controller.updater.publisher(for: \.automaticallyChecksForUpdates).eraseToAnyPublisher(),
                setAutomaticChecks: { controller.updater.automaticallyChecksForUpdates = $0 },
                check: { controller.checkForUpdates(nil) }
            )
        }
    }

    private var session: Session?
    private let feed: String?
    private let version: String
    private let build: String
    private let installedRelease: MacReleaseVersion?
    private let fetchRelease: MacReleaseAPI.Fetch
    // Keep this opt-in separate from Sparkle's own preferences and scheduling.
    private static let automaticReleaseChecksKey = "corptie.updates.automaticGitHubChecks"
    private let defaults: UserDefaults
    private let waitForCheck: @Sendable (Duration) async throws -> Void
    private var scheduledCheck: Task<Void, Never>?
    private var automaticRequest: (task: Task<Void, Never>, previous: State)?
    let configurationStatus: SoftwareUpdateConfiguration
    @Published private(set) var state: State
    @Published private var sparkleCanCheck = false
    @Published private(set) var automaticallyChecksForUpdates: Bool
    @Published private var sessionInProgress = false

    init(
        info: [String: Any], isDevelopment: Bool, defaults: UserDefaults = .standard,
        waitForCheck: @escaping @Sendable (Duration) async throws -> Void = {
            try await Task.sleep(for: $0, tolerance: .seconds(60))
        },
        fetchRelease: @escaping MacReleaseAPI.Fetch = MacReleaseAPI.fetch
    ) {
        self.defaults = defaults
        self.waitForCheck = waitForCheck
        self.fetchRelease = fetchRelease
        feed = info["SUFeedURL"] as? String
        version = (info["CFBundleShortVersionString"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        build = (info["CFBundleVersion"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        configurationStatus = .resolve(
            isDevelopment: isDevelopment, bundleIdentifier: info["CFBundleIdentifier"] as? String,
            feedURL: info["SUFeedURL"], publicKey: info["SUPublicEDKey"]
        )
        // Only ordinary production packages without either Sparkle setting
        // can use the public check. Never mask a broken or partial channel.
        installedRelease = configurationStatus == .notConfigured ? MacReleaseVersion(version) : nil
        state = .initial(configurationStatus, installedRelease: installedRelease)
        automaticallyChecksForUpdates = installedRelease != nil && defaults.bool(forKey: Self.automaticReleaseChecksKey)
    }

    deinit {
        scheduledCheck?.cancel()
        automaticRequest?.task.cancel()
    }

    var versionLabel: String {
        if version.isEmpty {
            return build.isEmpty ? L10n("Version unknown") : L10nFormat("Build %@", build)
        }
        if build.isEmpty || build == version { return version }
        return L10nFormat("Version %@ (build %@)", version, build)
    }

    // Sparkle can bring an existing prompt forward during an active session.
    // Keep action availability separate from progress and the last check result.
    var hasSparkleSession: Bool { session != nil }
    var isAvailable: Bool { hasSparkleSession || installedRelease != nil }
    var canCheckForUpdates: Bool { installedRelease != nil ? state != .checking : sparkleCanCheck }
    var menuEnabled: Bool { !isAvailable || canCheckForUpdates }
    var canChangeAutomaticChecks: Bool {
        installedRelease != nil || (hasSparkleSession && (sparkleCanCheck || sessionInProgress))
    }

    var releasePage: URL? {
        if case .newRelease(let latest) = state { return latest.releasePage }
        if !isAvailable || state == .failed || state == .releaseCheckFailed { return Self.releasesURL }
        return nil
    }

    var automaticChecksExplanation: String {
        if installedRelease != nil {
            return L10n("Checks GitHub at launch and daily. Updates are installed manually.")
        }
        return L10n("Takes effect immediately. This setting does not enable automatic installation.")
    }

    var statusMessage: String {
        if state == .ready {
            if sessionInProgress { return L10n("Update in progress…") }
            if !canCheckForUpdates { return L10n("The updater is unavailable.") }
        }
        return state.message
    }

    func start(connect: @MainActor (SPUUpdaterDelegate) throws -> Session = Session.start) {
        if installedRelease != nil {
            if automaticallyChecksForUpdates && scheduledCheck == nil { checkRelease(automatic: true) }
            return
        }
        guard state == .ready, session == nil else { return }
        do {
            let session = try connect(self)
            self.session = session
            session.canCheck.removeDuplicates().assign(to: &$sparkleCanCheck)
            session.inProgress.removeDuplicates().assign(to: &$sessionInProgress)
            session.automaticChecks.removeDuplicates().assign(to: &$automaticallyChecksForUpdates)
        } catch {
            state = .startFailed
        }
    }

    func checkForUpdates() {
        guard canCheckForUpdates else { return }
        if installedRelease != nil {
            checkRelease(automatic: false)
        } else {
            session?.check()
        }
    }

    func setAutomaticChecks(_ enabled: Bool) {
        guard canChangeAutomaticChecks, enabled != automaticallyChecksForUpdates else { return }
        guard installedRelease != nil else {
            session?.setAutomaticChecks(enabled)
            return
        }
        defaults.set(enabled, forKey: Self.automaticReleaseChecksKey)
        automaticallyChecksForUpdates = enabled
        if enabled {
            checkRelease(automatic: true)
        } else {
            scheduledCheck?.cancel()
            scheduledCheck = nil
            if let request = automaticRequest {
                request.task.cancel()
                automaticRequest = nil
                state = request.previous
            }
        }
    }

    // Manual and scheduled checks share one request and reset the same deadline.
    // Turning the switch off must never interrupt a user-initiated check.
    private func checkRelease(automatic: Bool) {
        guard let installed = installedRelease, state != .checking else { return }
        scheduledCheck?.cancel()
        scheduledCheck = nil
        let previous = state
        state = .checking
        let request = Task { [weak self, fetchRelease] in
            guard !Task.isCancelled else { return }
            let result: State
            do {
                let latest = try await MacReleaseCheck.latest(using: fetchRelease)
                if latest > installed {
                    result = .newRelease(latest)
                } else {
                    result = latest == installed ? .currentRelease : .aheadOfRelease(latest)
                }
            } catch {
                let cancelled = error is CancellationError || (error as? URLError)?.code == .cancelled
                result = cancelled ? .cancelled : .releaseCheckFailed
            }
            guard let self, !Task.isCancelled else { return }
            self.automaticRequest = nil
            self.state = result
            if self.automaticallyChecksForUpdates { self.scheduleNextCheck() }
        }
        if automatic { automaticRequest = (request, previous) }
    }

    private func scheduleNextCheck() {
        let retry = state == .releaseCheckFailed || state == .cancelled
        let delay = Duration.seconds(retry ? 3_600 : 86_400)
        scheduledCheck = Task { [weak self, waitForCheck] in
            do { try await waitForCheck(delay) } catch { return }
            guard let self, !Task.isCancelled, self.automaticallyChecksForUpdates else { return }
            self.scheduledCheck = nil
            self.checkRelease(automatic: true)
        }
    }

    // Give the validated, bundled feed priority over Sparkle's legacy
    // user-defaults override without mutating any saved preferences.
    func feedURLString(for updater: SPUUpdater) -> String? {
        feed
    }

    func updater(_ updater: SPUUpdater, mayPerform updateCheck: SPUUpdateCheck) throws {
        state = .checking
    }

    func updater(_ updater: SPUUpdater, didFindValidUpdate item: SUAppcastItem) {
        state = .updateAvailable
    }

    func updaterDidNotFindUpdate(_ updater: SPUUpdater) {
        state = .noUpdate
    }

    func userDidCancelDownload(_ updater: SPUUpdater) {
        state = .cancelled
    }

    func updater(_ updater: SPUUpdater, didFinishUpdateCycleFor updateCheck: SPUUpdateCheck, error: Error?) {
        state = state.finishing(with: error)
    }
}
