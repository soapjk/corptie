import AppKit
import CorptieClientCore

@MainActor
enum CorptieAppEnvironment {
    private static let environment = ProcessInfo.processInfo.environment
    private static let storage: RunIsolationAppPaths = {
        let bundle = Bundle.main
        let productionBundle = bundle.bundleIdentifier == "com.corptie.mac"
            && bundle.bundleURL.pathExtension.lowercased() == "app"
            && bundle.url(forResource: "com.corptie.backend", withExtension: "plist") != nil
        do {
            return try RunIsolationAppPaths(environment: environment, productionBundle: productionBundle)
        } catch {
            let detail = error.localizedDescription
            NSLog("operation=app_start stage=validate_storage reason=invalid_configuration %@", detail)
            if environment["CORPTIE_DEVELOPMENT_LAUNCH_MODE"] != "background" {
                _ = NSApplication.shared
                let alert = NSAlert()
                alert.messageText = "Corptie 启动配置无效"
                alert.informativeText = detail
                alert.runModal()
            }
            exit(EX_CONFIG)
        }
    }()

    static let developmentSourceBranch = environment["CORPTIE_DEVELOPMENT_SOURCE_BRANCH"] ?? "unknown branch"
    static var isDevelopment: Bool { storage.isDevelopment }
    static var canManageProductionBackend: Bool { !storage.isDevelopment }
    static let displayName = isDevelopment ? "Development" : "Production"
    static let appName = isDevelopment ? "Corptie Dev" : "Corptie"
    static let appSupportFolderName = isDevelopment ? "Corptie Development" : "Corptie"
    static var credentialEnvironmentID: String { storage.suite }
    static let credentialDirectory = storage.credentialDirectory(
        applicationSupportURL: FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
    )
    // Device credentials stay in their private security directory. Conversation
    // files and logs follow the same production selector as the backend.
    static var clientDirectory: URL {
        if let selected = ClientStoragePaths.directory { return selected }
        return credentialDirectory.deletingLastPathComponent()
    }
    static var logDirectory: URL {
        if let path = environment["CORPTIE_LOG_DIR"] { return URL(fileURLWithPath: path) }
        return (ClientStoragePaths.directory?.deletingLastPathComponent().deletingLastPathComponent()
            ?? clientDirectory).appendingPathComponent("logs", isDirectory: true)
    }
    static var detailActionRecoveryDirectory: URL {
        clientDirectory.appendingPathComponent("DetailActionRecovery", isDirectory: true)
    }
    static var cloudCredentialService: String { storage.cloudCredentialService }
    static let usesDataProtectionCloudKeychain = canManageProductionBackend &&
        (Bundle.main.object(forInfoDictionaryKey: "CorptieCloudDataProtectionKeychain") as? Bool == true)

    static let backendPort: Int = {
        if let value = ProcessInfo.processInfo.environment["CORPTIE_BACKEND_PORT"],
           let port = Int(value) {
            return port
        }
        return isDevelopment ? 47322 : 47321
    }()

    static let backendBaseURL = URL(string: "http://127.0.0.1:\(backendPort)")!
    // Remote switching stays disabled until all API/resource paths are migrated.
    static let backendEndpoint = try! BackendEndpoint(backendBaseURL)
    static let backendTransport = try! BackendTransport(endpoint: backendEndpoint)

    static let developmentBackendConfiguration: DevelopmentBackendConfiguration? = {
        CorptieProcessLifecycle.developmentBackendConfiguration(
            environment: environment,
            isDevelopment: isDevelopment
        )
    }()

    static var userDefaults: UserDefaults { storage.defaults }

    static let presentationDatabaseURL: URL = {
        if let dataDirectory = ClientStoragePaths.directory ?? storage.dataDirectory {
            return dataDirectory.appendingPathComponent("presentation.sqlite3")
        }
        let support = FileManager.default.urls(
            for: .applicationSupportDirectory,
            in: .userDomainMask
        ).first ?? FileManager.default.temporaryDirectory
        return support.appendingPathComponent(appSupportFolderName, isDirectory: true)
            .appendingPathComponent("presentation.sqlite3")
    }()
}

struct DevelopmentBackendConfiguration: Equatable {
    let launcherURL: URL
    let logURL: URL
}

enum CorptieProcessLifecycle {
    static func developmentBackendConfiguration(
        environment: [String: String],
        isDevelopment: Bool
    ) -> DevelopmentBackendConfiguration? {
        guard isDevelopment,
              let launcherPath = environment["CORPTIE_DEVELOPMENT_BACKEND_LAUNCHER"],
              let logPath = environment["CORPTIE_DEVELOPMENT_BACKEND_LOG"],
              launcherPath.hasPrefix("/Volumes/"),
              logPath.hasPrefix("/Volumes/"),
              URL(fileURLWithPath: launcherPath).standardizedFileURL.path == launcherPath,
              URL(fileURLWithPath: logPath).standardizedFileURL.path == logPath else {
            return nil
        }
        return DevelopmentBackendConfiguration(
            launcherURL: URL(fileURLWithPath: launcherPath),
            logURL: URL(fileURLWithPath: logPath)
        )
    }
}

struct RunIsolationAppPaths {
    let isDevelopment: Bool
    let suite: String
    let defaults: UserDefaults
    let dataDirectory: URL?

    init(environment: [String: String], productionBundle: Bool) throws {
        let isolated = !(environment["CORPTIE_RUN_ID"] ?? "").isEmpty
        let mode = environment["CORPTIE_ENV"]?.lowercased() ?? "production"
        isDevelopment = isolated || !productionBundle || ["dev", "development"].contains(mode)

        if let value = environment["CORPTIE_USER_DEFAULTS_SUITE"] {
            guard (isolated ? value.hasPrefix("com.corptie.run.") : isDevelopment && value.hasPrefix("com.corptie.development.")),
                  value.range(of: #"^[A-Za-z0-9.-]{1,255}$"#, options: .regularExpression) != nil else {
                throw ConfigurationError("CORPTIE_USER_DEFAULTS_SUITE 与当前启动模式不匹配或格式无效。")
            }
            suite = value
        } else {
            guard !isolated else { throw ConfigurationError("隔离运行缺少 CORPTIE_USER_DEFAULTS_SUITE。") }
            suite = isDevelopment ? "com.corptie.mac.development" : "com.corptie.mac.production"
        }

        let key = isolated ? "CORPTIE_DATA_DIR" : "CORPTIE_PRESENTATION_DATA_DIR"
        if let path = environment[key] {
            let url = URL(fileURLWithPath: path, isDirectory: true).standardizedFileURL
            guard path.hasPrefix("/Volumes/"), url.path.hasPrefix("/Volumes/") else {
                throw ConfigurationError("\(key) 必须指向 /Volumes/ 下的数据目录。")
            }
            dataDirectory = url
        } else {
            guard !isolated else { throw ConfigurationError("隔离运行缺少 \(key)。") }
            dataDirectory = nil
        }
        guard let defaults = UserDefaults(suiteName: suite) else {
            throw ConfigurationError("无法打开 CORPTIE_USER_DEFAULTS_SUITE 指定的偏好域。")
        }
        self.defaults = defaults
    }

    func credentialDirectory(applicationSupportURL: URL) -> URL {
        if let dataDirectory { return dataDirectory.appendingPathComponent("security", isDirectory: true) }
        var root = applicationSupportURL.appendingPathComponent(isDevelopment ? "Corptie Development" : "Corptie", isDirectory: true)
        if isDevelopment { root.appendPathComponent(suite, isDirectory: true) }
        return root.appendingPathComponent("security", isDirectory: true)
    }

    var cloudCredentialService: String {
        let base = "com.corptie.mac.cloud-credentials"
        return isDevelopment ? "\(base).\(suite)" : base
    }

    private struct ConfigurationError: LocalizedError {
        let errorDescription: String?
        init(_ message: String) { errorDescription = message }
    }
}

// Called once under the production instance lock, before opening any client DB.
enum MacStorageMigration {
    static func prepare(support: URL, home: URL, files: FileManager = .default) throws -> URL {
        struct Selection: Decodable { let dataRoot: String }
        let legacy = support.appendingPathComponent("Corptie", isDirectory: true)
        let selector = legacy.appendingPathComponent("data-root.json")
        let root: URL
        do {
            let path = try JSONDecoder().decode(Selection.self, from: Data(contentsOf: selector)).dataRoot
            guard path.hasPrefix("/") else { throw CocoaError(.fileReadCorruptFile) }
            let selected = URL(fileURLWithPath: path, isDirectory: true)
            guard try selected.resourceValues(forKeys: [.isDirectoryKey]).isDirectory == true
            else { throw CocoaError(.fileReadNoSuchFile) }
            root = selected
        } catch let error as CocoaError where error.code == .fileReadNoSuchFile &&
            !files.fileExists(atPath: selector.path) {
            root = home.appendingPathComponent(".corptie", isDirectory: true)
        }
        let parent = root.appendingPathComponent("clients", isDirectory: true)
        let destination = parent.appendingPathComponent("macos", isDirectory: true)
        let permissions: [FileAttributeKey: Any] = [.posixPermissions: 0o700]
        if !files.fileExists(atPath: destination.path) {
            let stage = parent.appendingPathComponent(".macos-" + UUID().uuidString, isDirectory: true)
            try files.createDirectory(at: stage, withIntermediateDirectories: true, attributes: permissions)
            defer { try? files.removeItem(at: stage) }
            // Copy the WAL together with the database. SQLite rebuilds the shared memory file.
            for name in ["presentation.sqlite3", "presentation.sqlite3-wal", "presentation.sqlite3-journal",
                         "ComposerDrafts", "LoopbackMessageOutbox", "MessageOutbox", "TimelineCache",
                         "DetailActionRecovery", "appearance"] {
                let source = (name == "appearance" ? support.appendingPathComponent("com.corptie.mac") : legacy)
                    .appendingPathComponent(name)
                if files.fileExists(atPath: source.path) {
                    try files.copyItem(at: source, to: stage.appendingPathComponent(name))
                }
            }
            try files.moveItem(at: stage, to: destination)
        }
        try files.createDirectory(at: destination.appendingPathComponent("tmp"), withIntermediateDirectories: true,
                                  attributes: permissions)
        return destination
    }
}
