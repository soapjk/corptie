import AppKit
import Combine
import Sparkle

/// One controller for the app menu, status item and settings. Only the launch
/// delegate starts Sparkle. Opening settings never schedules or starts a check.
@MainActor
final class SoftwareUpdater: NSObject, ObservableObject, SPUUpdaterDelegate {
    static let shared = SoftwareUpdater(
        info: Bundle.main.infoDictionary ?? [:], isDevelopment: CorptieAppEnvironment.isDevelopment
    )
    static let releasesURL = URL(string: "https://github.com/soapjk/corptie/releases/latest")!

    enum State: Equatable {
        case development, unconfigured, invalidConfiguration, startFailed
        case ready, checking, updateAvailable, noUpdate, cancelled, failed

        @MainActor var message: String {
            switch self {
            case .development: L10n("Development builds do not check for production updates.")
            case .unconfigured: L10n("This build has no update feed or verification key.")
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

        static func initial(info: [String: Any], isDevelopment: Bool) -> Self {
            guard !isDevelopment, info["CFBundleIdentifier"] as? String == "com.corptie.mac" else {
                return .development
            }
            if info["SUFeedURL"] == nil && info["SUPublicEDKey"] == nil { return .unconfigured }
            guard let feed = info["SUFeedURL"] as? String,
                  let url = URL(string: feed, encodingInvalidCharacters: false),
                  url.scheme?.lowercased() == "https", url.host?.isEmpty == false,
                  url.user == nil, url.password == nil, url.fragment == nil,
                  let key = info["SUPublicEDKey"] as? String, validKeyEncoding(key)
            else { return .invalidConfiguration }
            return .ready
        }

        private static func validKeyEncoding(_ key: String) -> Bool {
            guard var bytes = Data(base64Encoded: key), bytes.count == 32,
                  bytes.base64EncodedString() == key else { return false }
            // The top bit is the sign of x. Reject noncanonical y and 0, ±1.
            bytes[31] &= 0x7f
            if bytes[0] <= 1 && bytes.dropFirst().allSatisfy({ $0 == 0 }) { return false }
            return bytes[31] != 0x7f || bytes[0] < 0xec || bytes[1..<31].contains(where: { $0 != 0xff })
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
    @Published private(set) var state: State
    @Published private(set) var canCheckForUpdates = false
    @Published private(set) var automaticallyChecksForUpdates = false
    @Published private var sessionInProgress = false

    init(info: [String: Any], isDevelopment: Bool) {
        feed = info["SUFeedURL"] as? String
        version = (info["CFBundleShortVersionString"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        build = (info["CFBundleVersion"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        state = State.initial(info: info, isDevelopment: isDevelopment)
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
    var isAvailable: Bool { session != nil }
    var menuEnabled: Bool { !isAvailable || canCheckForUpdates }
    var canChangeAutomaticChecks: Bool { isAvailable && (canCheckForUpdates || sessionInProgress) }

    var statusMessage: String {
        if state == .ready {
            if sessionInProgress { return L10n("Update in progress…") }
            if !canCheckForUpdates { return L10n("The updater is unavailable.") }
        }
        return state.message
    }

    func start(connect: @MainActor (SPUUpdaterDelegate) throws -> Session = Session.start) {
        guard state == .ready, session == nil else { return }
        do {
            let session = try connect(self)
            self.session = session
            session.canCheck.removeDuplicates().assign(to: &$canCheckForUpdates)
            session.inProgress.removeDuplicates().assign(to: &$sessionInProgress)
            session.automaticChecks.removeDuplicates().assign(to: &$automaticallyChecksForUpdates)
        } catch {
            state = .startFailed
        }
    }

    func checkForUpdates() {
        guard canCheckForUpdates else { return }
        session?.check()
    }

    func setAutomaticChecks(_ enabled: Bool) {
        guard canChangeAutomaticChecks, enabled != automaticallyChecksForUpdates else { return }
        session?.setAutomaticChecks(enabled)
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
