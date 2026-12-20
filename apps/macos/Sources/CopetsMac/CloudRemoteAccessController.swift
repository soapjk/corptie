import AppKit
import AuthenticationServices
import Combine
import CorptieClientCore
import CorptieConversation
import CorptieClientSecurity
import Foundation
import OSLog

struct CloudDirectoryRefreshPolicy {
    private(set) var deviceID: UUID?
    private(set) var syncedAt: Date?
    func requiresRegistration(_ id: UUID) -> Bool { deviceID != id }
    func requiresRefresh(at now: Date = Date()) -> Bool {
        guard let syncedAt else { return true }
        return now.timeIntervalSince(syncedAt) >= 300 || now < syncedAt
    }
    mutating func reconciled(_ id: UUID, at now: Date = Date()) {
        deviceID = id; syncedAt = now
    }
    mutating func invalidate() { deviceID = nil; syncedAt = nil }
    static func requiresReauthentication(_ error: any Error, credentialStage: Bool) -> Bool {
        if error as? CloudOAuthRefreshError == .invalidGrant { return true }
        if let error = error as? ClientConnectionError {
            if error == .invalidCredential { return true }
            if case .httpStatus(let status) = error {
                return status == 401 || status == 403
            }
        }
        if let error = error as? ClientServiceFailure { return error.statusCode == 401 || error.statusCode == 403 }
        return false
    }
}

final class WebAuthenticationCallbackBridge: @unchecked Sendable {
    typealias Delivery = @MainActor @Sendable (URL?, (any Error)?) -> Void

    private struct Payload: @unchecked Sendable {
        let callbackURL: URL?
        let error: (any Error)?
    }

    private let lock = NSLock()
    private let delivery: Delivery
    private var completed = false

    init(delivery: @escaping Delivery) {
        self.delivery = delivery
    }

    func makeCompletionHandler() -> ASWebAuthenticationSession.CompletionHandler {
        { [self] callbackURL, error in
            complete(callbackURL: callbackURL, error: error)
        }
    }

    func complete(callbackURL: URL?, error: (any Error)?) {
        lock.lock()
        guard !completed else {
            lock.unlock()
            return
        }
        completed = true
        lock.unlock()

        let payload = Payload(callbackURL: callbackURL, error: error)
        Task { @MainActor [delivery] in
            delivery(payload.callbackURL, payload.error)
        }
    }
}

@MainActor
final class CloudRemoteAccessController: NSObject, ObservableObject, ASWebAuthenticationPresentationContextProviding {
    private static let connectionLog = Logger(subsystem: "com.corptie.connection", category: "MacCloudRecovery")
    static let shared = CloudRemoteAccessController()

    @Published private(set) var signedIn = false
    @Published private(set) var needsLogin = false
    @Published private(set) var accountNotice: String?
    var canRetryRestore: Bool { !restored && !restoring && accountNotice != nil }
    @Published private(set) var enabled = false
    @Published private(set) var connected = false
    @Published private(set) var busy = false
    @Published private(set) var restoring = false
    @Published private(set) var devices: [CloudDevice] = [] {
        didSet { prepareAccountDirectory() }
    }
    private(set) var accountDeviceDirectory = AccountDeviceDirectory.empty
    private func prepareAccountDirectory() {
        accountDeviceDirectory = .prepare(devices, current: currentDeviceID, preferred: nil)
    }
    @Published private(set) var accountDirectory: AccountDirectoryState = .pending
    @Published private(set) var currentDeviceID: UUID? {
        didSet {
            if oldValue != currentDeviceID { prepareAccountDirectory() }
        }
    }
    @Published private(set) var status = "尚未登录 Corptie Cloud"

    private let vault = MacCredentialServices.store
    private var credentialGeneration: Int?
    private var operationGeneration = UUID()
    private var refreshTask: Task<MacAppCredentialStore.CloudState, Error>?
    private var credential: CloudCredential?
    private var webSession: ASWebAuthenticationSession?
    private var agent: CloudRelayMacAgent?
    private var agentTask: Task<Void, Never>?
    private var restored = false
    private var directoryPolicy = CloudDirectoryRefreshPolicy()
    private var directoryTask: Task<Void, Never>?
    private var directoryGeneration = UUID()
    private var cloudAuthGeneration = UUID()
    private var removedCloudDeviceIDs: Set<UUID> = []

    private override init() {
        enabled = CorptieAppEnvironment.userDefaults.bool(forKey: "cloudRemoteAccessEnabled")
        super.init()
    }

    private func install(_ current: CloudCredential, generation: Int?, configuration: CloudOAuthConfiguration) throws {
        guard credentialGeneration != generation || credential?.identity.id != current.identity.id || !signedIn else { return }
        let client = try CloudDeviceClient(endpoint: configuration.endpoint, accessToken: current.tokens.accessToken)
        if let previous = currentDeviceID, previous != current.identity.id {
            stopAgent()
            AccountProfileStore.shared.disconnect()
            accountDirectory = .pending
            devices = []
            directoryPolicy.invalidate()
            removedCloudDeviceIDs.removeAll()
            cloudAuthGeneration = UUID()
        }
        credentialGeneration = generation
        credential = current
        currentDeviceID = current.identity.id
        signedIn = true
        needsLogin = false
        accountNotice = nil
        AccountProfileStore.shared.connect(client: client, deviceID: current.identity.id)
    }

    /// Transient network errors keep the current profile and saved login.
    @discardableResult
    private func requireLoginIfExpired(_ error: Error) -> Bool {
        guard CloudDirectoryRefreshPolicy.requiresReauthentication(error, credentialStage: true) else { return false }
        if needsLogin { return true }
        operationGeneration = UUID()
        refreshTask?.cancel()
        refreshTask = nil
        cloudAuthGeneration = UUID()
        stopAgent()
        AccountProfileStore.shared.disconnect()
        directoryPolicy.invalidate()
        accountDirectory = .pending
        devices = []
        credential = nil
        credentialGeneration = nil
        currentDeviceID = nil
        removedCloudDeviceIDs.removeAll()
        signedIn = false
        needsLogin = true
        status = "Cloud 登录授权已失效，请重新登录；本机凭据未清除。"
        accountNotice = status
        return true
    }

    func restore() async {
        guard !restored, !restoring else { return }
        let generation = operationGeneration
        restored = true
        restoring = true
        accountNotice = nil
        defer { restoring = false }
        do {
            let configuration = try Self.configuration()
            let stored = try await vault.state(configuration: configuration)
            guard generation == operationGeneration else { return }
            guard let saved = stored.credential else { return }
            if saved.tokens.isNearExpiry {
                // The relay already refreshes and retries on network loss.
                // Do not start an independent refresh or connect an expired token.
                if enabled {
                    currentDeviceID = saved.identity.id
                    credential = saved
                    signedIn = true
                    startAgent()
                    return
                }
                _ = try await validCredential(configuration, savedState: stored)
                guard generation == operationGeneration else { return }
            } else {
                try install(saved, generation: stored.generation, configuration: configuration)
            }
            if enabled { startAgent() }
            else { status = "已登录；远程连接已关闭" }
        } catch {
            guard generation == operationGeneration, !requireLoginIfExpired(error) else { return }
            restored = false
            status = "暂时无法恢复 Cloud 登录，请检查网络或本地凭据存储后重试。"
            accountNotice = status
        }
    }

    func signIn() async {
        guard !busy, !restoring else { return }
        busy = true
        accountNotice = nil
        let keepRemoteOff = signedIn && !enabled
        var installedNewLogin = false
        defer { busy = false }
        do {
            let configuration = try Self.configuration()
            let generation = UUID(); operationGeneration = generation
            refreshTask?.cancel(); refreshTask = nil
            let stored = try await vault.state(configuration: configuration)
            let authorization = try CloudOAuthAuthorization(configuration: configuration)
            let callback = try await authenticate(at: authorization.url)
            let code = try authorization.code(from: callback, configuration: configuration)
            let tokens = try await CloudOAuthTokenClient(configuration: configuration).exchange(
                code: code, verifier: authorization.verifier
            )
            let name = Host.current().localizedName ?? "Corptie Mac"
            guard generation == operationGeneration else { return }
            // A successful session transfer closes the old relay immediately.
            // Stop it before renewal so its recovery cannot race the vault save.
            stopAgent()
            defer { if !installedNewLogin && enabled && signedIn { startAgent() } }
            let identity = try await CloudDeviceIdentity.forSignIn(
                kind: .mac, displayName: name, previous: stored.credential?.identity,
                client: CloudDeviceClient(endpoint: configuration.endpoint, accessToken: tokens.accessToken)
            )
            let next = CloudCredential(tokens: tokens, identity: identity)
            guard generation == operationGeneration else { return }
            let savedGeneration = try await vault.save(next, configuration: configuration, expectedGeneration: stored.generation)
            guard generation == operationGeneration else { return }
            cloudAuthGeneration = UUID()
            directoryPolicy.invalidate()
            restored = true
            try install(next, generation: savedGeneration, configuration: configuration)
            installedNewLogin = true
            if keepRemoteOff {
                status = "已登录，远程连接已关闭"
                // Reauthorization may leave signedIn unchanged, so the page task won't restart.
                await readAccountDevices()
                return
            }
            enabled = true
            CorptieAppEnvironment.userDefaults.set(true, forKey: "cloudRemoteAccessEnabled")
            guard try await registerAndLoad(next, configuration: configuration) else { return }
            status = "正在连接 Corptie Cloud…"
            startAgent()
        } catch let error as ASWebAuthenticationSessionError where error.code == .canceledLogin {
            status = "Cloud 登录已取消"
            accountNotice = status
        } catch {
            if installedNewLogin && enabled {
                if requireLoginIfExpired(error) { return }
                status = "账号已登录，设备注册未完成，正在自动重试…"
                startAgent()
            } else {
                status = "Cloud 登录未完成，请重试"
                accountNotice = status
            }
        }
    }

    func setEnabled(_ value: Bool) {
        guard signedIn else { return }
        enabled = value
        CorptieAppEnvironment.userDefaults.set(value, forKey: "cloudRemoteAccessEnabled")
        if value && accountDirectory == .registrationRequiresLogin {
            status = "请在“我的账号”中重新登录以登记本机。"
        } else if value {
            status = "正在连接 Corptie Cloud…"
            startAgent()
        } else {
            stopAgent()
            status = "已登录；远程连接已关闭"
        }
    }

    func refreshDevices() async throws {
        let configuration = try Self.configuration()
        let current = try await validCredential(configuration)
        try await registerAndLoad(current, configuration: configuration)
    }

    func refreshAccountProfile() async {
        guard signedIn, !busy, !restoring else { return }
        let auth = cloudAuthGeneration
        do {
            _ = try await validCredential(Self.configuration())
            guard auth == cloudAuthGeneration else { return }
            accountNotice = nil
            AccountProfileStore.shared.refresh()
        } catch {
            guard auth == cloudAuthGeneration, !requireLoginIfExpired(error) else { return }
            accountNotice = "暂时无法刷新账号资料，请稍后重试。"
        }
    }

    func loadAccountDevicesIfNeeded(force: Bool = false) async {
        // Preserve the active relay’s directory reconciliation on explicit retry.
        // When remote access is off, never enable or register a relay from the overview.
        guard signedIn, !busy else { return }
        if accountDirectory == .registrationRequiresLogin {
            if force { await readAccountDevices() }
            return
        }
        if enabled {
            if force { await refreshDeviceDirectory() }
            return
        }
        guard force || devices.isEmpty else { return }
        await readAccountDevices()
    }

    private func readAccountDevices() async {
        let blocked = accountDirectory == .registrationRequiresLogin
        if !blocked { accountDirectory = .pending }
        let auth = cloudAuthGeneration
        do {
            let configuration = try Self.configuration()
            let current = try await validCredential(configuration)
            let client = try CloudDeviceClient(endpoint: configuration.endpoint, accessToken: current.tokens.accessToken)
            let list = try await client.list()
            guard !Task.isCancelled, auth == cloudAuthGeneration, !enabled || blocked else { return }
            if !blocked { accountDirectory = .ready }
            accountNotice = nil
            devices = list.filter { !removedCloudDeviceIDs.contains($0.id) }
        } catch is CancellationError {
        } catch {
            guard !Task.isCancelled, auth == cloudAuthGeneration, !enabled || blocked, !requireLoginIfExpired(error) else { return }
            if !blocked { accountDirectory = .unavailable }
        }
    }

    func refreshDeviceDirectory() async {
        guard !busy, signedIn else { return }
        let generation = cloudAuthGeneration
        busy = true
        defer { busy = false }
        if accountDirectory == .registrationRequiresLogin {
            await readAccountDevices()
            return
        }
        do {
            try await refreshDevices()
        } catch is CancellationError {
        } catch {
            guard generation == cloudAuthGeneration, !requireLoginIfExpired(error) else { return }
            if accountDirectory != .ready { accountDirectory = .unavailable }
            status = "设备列表暂未刷新，请稍后重试；现有连接和凭据已保留。"
        }
    }

    func revoke(_ device: CloudDevice) async {
        guard !busy, signedIn, device.revokedAt == nil, device.id != currentDeviceID else { return }
        let generation = cloudAuthGeneration
        busy = true
        defer { busy = false }
        do {
            let configuration = try Self.configuration()
            let current = try await validCredential(configuration)
            guard generation == cloudAuthGeneration else { return }
            let client = try CloudDeviceClient(endpoint: configuration.endpoint, accessToken: current.tokens.accessToken)
            let receipt = try await client.revoke(device.id)
            guard generation == cloudAuthGeneration else { return }
            try CloudDeviceManagement.validateRevocation(receipt, requestedID: device.id)
            removedCloudDeviceIDs.insert(device.id)
            devices.removeAll { $0.id == device.id }
            directoryTask?.cancel(); directoryTask = nil
            directoryGeneration = UUID()
            directoryPolicy.invalidate()
            status = "已移除 \(device.displayName) 的 Cloud 访问。"
            guard accountDirectory != .registrationRequiresLogin else { return }
            do {
                // Also reconcile the local mobile-device allowlist through the existing path.
                try await registerAndLoad(current, configuration: configuration)
            } catch {
                guard generation == cloudAuthGeneration, !requireLoginIfExpired(error) else { return }
                status = "设备已移除；设备列表暂未刷新，请稍后刷新核对。"
            }
        } catch is CancellationError {
        } catch {
            guard generation == cloudAuthGeneration, !requireLoginIfExpired(error) else { return }
            status = CloudDeviceManagement.failureMessage(error)
        }
    }

    func signOut() async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        operationGeneration = UUID()
        refreshTask?.cancel(); refreshTask = nil
        cloudAuthGeneration = UUID()
        removedCloudDeviceIDs.removeAll()
        stopAgent()
        AccountProfileStore.shared.disconnect()
        var serverRevoked = false
        // /current refers to the session owner, which may be another device.
        let blocked = accountDirectory == .registrationRequiresLogin
        if !blocked, let configuration = try? Self.configuration(),
           let current = credential,
           let client = try? CloudDeviceClient(endpoint: configuration.endpoint, accessToken: current.tokens.accessToken) {
            serverRevoked = (try? await client.revokeCurrent()) != nil
        }
        do {
            try await vault.remove(configuration: Self.configuration())
        }
        catch {
            status = "无法清除本机 Cloud 凭据，请重试退出。"
            accountNotice = status
            return
        }
        credential = nil
        credentialGeneration = nil
        directoryPolicy.invalidate()
        signedIn = false
        needsLogin = false
        enabled = false
        connected = false
        accountDirectory = .pending
        devices = []
        currentDeviceID = nil
        CorptieAppEnvironment.userDefaults.removeObject(forKey: "cloudRemoteAccessEnabled")
        status = blocked ? "已退出本机 Cloud 登录，其他设备授权已保留。" : serverRevoked
            ? "已退出 Corptie Cloud，并撤销此 Mac 的登录"
            : "已退出本机 Cloud 登录；离线时无法确认服务端撤销状态"
        accountNotice = serverRevoked ? nil : status
    }

    private func startAgent() {
        guard enabled, signedIn, agentTask == nil, accountDirectory != .registrationRequiresLogin else { return }
        let auth = cloudAuthGeneration
        agentTask = Task { [weak self] in
            guard let self else { return }
            var delay = 1
            while !Task.isCancelled, self.enabled {
                let started = ContinuousClock.now
                var stage = "credential"
                do {
                    let configuration = try Self.configuration()
                    let current = try await self.validCredential(configuration)
                    try Task.checkCancellation()
                    if self.directoryPolicy.requiresRegistration(current.identity.id) {
                        stage = "directory-registration"
                        guard try await self.registerAndLoad(current, configuration: configuration) else { return }
                    }
                    stage = "local-admin"
                    guard let dataRoot = BackendClient.shared.settings?.dataRoot, !dataRoot.isEmpty else {
                        throw ClientConnectionError.invalidResponse
                    }
                    let localAccessToken = try await LocalDeviceAdminClient.adminToken(dataRoot: dataRoot)
                    let key = try CloudRelayDeviceKey(rawRepresentation: current.identity.privateKey)
                    stage = "cloud-socket-connect"
                    let next = try await CloudRelayMacAgent.connect(
                        cloudEndpoint: configuration.endpoint,
                        accessToken: current.tokens.accessToken,
                        deviceID: current.identity.id,
                        localBackend: CorptieAppEnvironment.backendEndpoint,
                        localAccessToken: localAccessToken,
                        deviceKey: key
                    )
                    guard !Task.isCancelled, auth == self.cloudAuthGeneration else {
                        await next.close()
                        return
                    }
                    self.agent = next
                    self.connected = true
                    self.status = "远程连接在线 · 通信内容端到端加密"
                    self.refreshDirectoryIfNeeded(current, configuration: configuration)
                    delay = 1
                    stage = "cloud-socket-running"
                    Self.connectionLog.info("Mac relay connected: elapsed=\(String(describing: started.duration(to: .now)), privacy: .public)")
                    try await next.run()
                } catch is CancellationError { break }
                catch {
                    guard !Task.isCancelled, auth == self.cloudAuthGeneration else { return }
                    Self.connectionLog.error("Mac relay recovery: stage=\(stage, privacy: .public) reason=\(ConnectionDiagnostic.failure(error), privacy: .public) elapsed=\(String(describing: started.duration(to: .now)), privacy: .public) retrySeconds=\(delay)")
                    self.connected = false
                    self.agent = nil
                    if error is LocalCredentialError {
                        self.status = "本地登录凭据无法保存或读取，请检查存储后重新登录"
                        self.accountNotice = self.status
                        self.restored = false
                        break
                    }
                    if stage != "local-admin", self.requireLoginIfExpired(error) { return }
                    if self.accountDirectory == .pending { self.accountDirectory = .unavailable }
                    self.status = "Cloud 连接中断，正在自动重连…"
                    do { try await Task.sleep(for: .seconds(delay)) } catch { break }
                    delay = min(delay * 2, 30)
                }
            }
            guard !Task.isCancelled, auth == self.cloudAuthGeneration else { return }
            self.connected = false
            self.agent = nil
            self.agentTask = nil
        }
    }

    private func stopAgent() {
        directoryGeneration = UUID()
        directoryTask?.cancel(); directoryTask = nil
        agentTask?.cancel()
        agentTask = nil
        if let agent { Task { await agent.close() } }
        agent = nil
        connected = false
    }

    private func refreshDirectoryIfNeeded(_ current: CloudCredential, configuration: CloudOAuthConfiguration) {
        guard directoryTask == nil, directoryPolicy.requiresRefresh() else { return }
        let generation = UUID()
        directoryGeneration = generation
        directoryTask = Task { [weak self] in
            guard let self else { return }
            defer { if self.directoryGeneration == generation { self.directoryTask = nil } }
            do {
                try Task.checkCancellation()
                try await self.registerAndLoad(current, configuration: configuration)
            } catch is CancellationError { }
            catch {
                guard !Task.isCancelled, self.directoryGeneration == generation,
                      self.credential == current, !self.requireLoginIfExpired(error) else { return }
                Self.connectionLog.error("Directory refresh deferred: reason=\(ConnectionDiagnostic.failure(error), privacy: .public)")
            }
        }
    }

    private func validCredential(_ configuration: CloudOAuthConfiguration,
                                 savedState: MacAppCredentialStore.CloudState? = nil) async throws -> CloudCredential {
        let generation = operationGeneration
        if let refreshTask {
            let value = try await refreshTask.value
            guard generation == operationGeneration, let credential = value.credential else { throw CancellationError() }
            return credential
        }
        let stored: MacAppCredentialStore.CloudState
        if let savedState { stored = savedState }
        else { stored = try await vault.state(configuration: configuration) }
        guard generation == operationGeneration else { throw CancellationError() }
        guard let current = stored.credential else { throw ClientConnectionError.invalidCredential }
        // Actor reentrancy while reading the file may have installed a refresh.
        if let refreshTask {
            let value = try await refreshTask.value
            guard generation == operationGeneration, let next = value.credential else { throw CancellationError() }
            return next
        }
        if !current.tokens.isNearExpiry {
            try install(current, generation: stored.generation, configuration: configuration)
            return current
        }
        let vault = self.vault
        let task = Task<MacAppCredentialStore.CloudState, Error> {
            let tokens = try await CloudOAuthTokenClient(configuration: configuration).refresh(current.tokens)
            try Task.checkCancellation()
            let next = CloudCredential(tokens: tokens, identity: current.identity)
            _ = try await vault.save(next, configuration: configuration, expectedGeneration: stored.generation)
            return try await vault.state(configuration: configuration)
        }
        refreshTask = task
        defer { if generation == operationGeneration { refreshTask = nil } }
        let result = try await task.value
        guard generation == operationGeneration, let next = result.credential else { throw CancellationError() }
        try install(next, generation: result.generation, configuration: configuration)
        return next
    }

    func importLegacyCredentials() async {
        guard !busy, !restoring else { return }
        busy = true
        defer { busy = false }
        do {
            let configuration = try Self.configuration()
            let legacy = CloudCredentialVault(service: CorptieAppEnvironment.cloudCredentialService,
                storage: CorptieAppEnvironment.usesDataProtectionCloudKeychain ? .dataProtectionKeychain : .legacyKeychain)
            var saved = try await legacy.load(configuration: configuration)
            if saved == nil && CorptieAppEnvironment.usesDataProtectionCloudKeychain {
                saved = try await CloudCredentialVault(service: "com.corptie.mac.cloud-credentials").load(configuration: configuration)
            }
            guard let saved else { status = "未找到旧登录，请重新登录"; return }
            try await vault.importCloud(saved, configuration: configuration)
            restored = false
            await restore()
        } catch { status = "旧登录导入未完成；原凭据已保留，请重试或重新登录" }
    }

    @discardableResult
    private func registerAndLoad(_ current: CloudCredential, configuration: CloudOAuthConfiguration) async throws -> Bool {
        let generation = cloudAuthGeneration
        let directory = directoryGeneration
        let key = try CloudRelayDeviceKey(rawRepresentation: current.identity.privateKey)
        let client = try CloudDeviceClient(endpoint: configuration.endpoint, accessToken: current.tokens.accessToken)
        let result = try await client.registerAndList(.init(
            id: current.identity.id,
            kind: .mac,
            displayName: current.identity.displayName,
            publicKey: key.publicKeyBase64
        ))
        try Task.checkCancellation()
        guard generation == cloudAuthGeneration, directory == directoryGeneration,
              credential?.identity.id == current.identity.id else { throw CancellationError() }
        switch result {
        case .registrationRequiresLogin(let list):
            stopAgent()
            directoryPolicy.invalidate()
            if let list { devices = list.filter { !removedCloudDeviceIDs.contains($0.id) } }
            accountDirectory = .registrationRequiresLogin
            status = "请在“我的账号”中重新登录以登记本机。"
            return false
        case .registered(let list):
            devices = list.filter { !removedCloudDeviceIDs.contains($0.id) }
            accountDirectory = .ready
            accountNotice = nil
        }
        guard let dataRoot = BackendClient.shared.settings?.dataRoot, !dataRoot.isEmpty else {
            throw ClientConnectionError.invalidResponse
        }
        let activeMobileIDs = devices.filter {
            $0.kind == .mobile && $0.revokedAt == nil
        }
            .map { $0.id.uuidString.lowercased() }
        _ = try await LocalDeviceAdminClient.request(
            dataRoot: dataRoot, action: "cloud-sync", body: ["activeCloudDeviceIds": activeMobileIDs]
        )
        try Task.checkCancellation()
        guard generation == cloudAuthGeneration, directory == directoryGeneration,
              credential?.identity.id == current.identity.id else { throw CancellationError() }
        directoryPolicy.reconciled(current.identity.id)
        return true
    }

    private func authenticate(at url: URL) async throws -> URL {
        try await withCheckedThrowingContinuation { continuation in
            let bridge = WebAuthenticationCallbackBridge { [weak self] callback, error in
                self?.webSession = nil
                if let callback { continuation.resume(returning: callback) }
                else { continuation.resume(throwing: error ?? CloudOAuthError.invalidCallback) }
            }
            let session = ASWebAuthenticationSession(
                url: url,
                callbackURLScheme: "corptie",
                completionHandler: bridge.makeCompletionHandler()
            )
            session.presentationContextProvider = self
            session.prefersEphemeralWebBrowserSession = true
            webSession = session
            if !session.start() {
                bridge.complete(callbackURL: nil, error: CloudOAuthError.invalidCallback)
            }
        }
    }

    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        NSApp.keyWindow ?? NSApp.windows.first ?? ASPresentationAnchor()
    }

    private static func configuration() throws -> CloudOAuthConfiguration {
        #if DEBUG
        let override = ProcessInfo.processInfo.environment["CORPTIE_CLOUD_BASE_URL"]
        #else
        let override: String? = nil
        #endif
        return try CorptieCloudService.nativeOAuth(clientID: "corptie-macos", developmentBaseURL: override)
    }
}
