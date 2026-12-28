import AppKit
import Combine
import CorptieClientCore
import CorptieConversation
import CorptieClientSecurity
import Foundation
import OSLog

enum MacCloudAccountState: Equatable {
    case signedOut, restoring, signedIn, interrupted, expired

    var hasSavedLogin: Bool { self == .signedIn || self == .interrupted }
    var recovery: CorptieAccountView.Recovery? {
        switch self {
        case .restoring: .restoring
        case .interrupted: .interrupted
        case .signedOut, .signedIn, .expired: nil
        }
    }
}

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
        CloudDeviceManagement.loginExpired(error)
    }
}

@MainActor
final class CloudRemoteAccessController: NSObject, ObservableObject {
    private static let connectionLog = Logger(subsystem: "com.corptie.connection", category: "MacCloudRecovery")
    static let shared = CloudRemoteAccessController()

    @Published private(set) var accountState: MacCloudAccountState = .signedOut
    var signedIn: Bool { accountState == .signedIn }
    var needsLogin: Bool { accountState == .expired }
    var restoring: Bool { accountState == .restoring }
    @Published private(set) var accountNotice: String?
    var canRetryRestore: Bool { accountState == .interrupted || (!restored && !restoring && accountNotice != nil) }
    @Published private(set) var enabled = false
    @Published private(set) var connected = false
    @Published private(set) var busy = false
    @Published private(set) var devices: [CloudDevice] = [] {
        didSet {
            activeMobileDevices = Self.mobileDirectory(devices)
            for (id, access) in workspaces where !devices.contains(where: {
                $0.id == id && $0.revokedAt == nil && $0.requiresHostApproval && $0.publicKey == access.key
            }) {
                workspaces[id] = nil
                Task { await access.client.close() }
            }
            prepareAccountDirectory()
        }
    }
    private(set) var activeMobileDevices: [UUID: CloudDevice] = [:]

    private struct WorkspaceAccess {
        let client: CloudRelayHTTPClient
        let transport: BackendTransport
        let key: String
    }
    private var workspaces: [UUID: WorkspaceAccess] = [:]

    var windowsHosts: [CloudDevice] {
        guard signedIn, accountDirectory != .registrationRequiresLogin else { return [] }
        return devices.filter { $0.requiresHostApproval && $0.revokedAt == nil }
    }

    func workspace(_ target: CloudDevice) async throws -> BackendTransport {
        let generation = cloudAuthGeneration
        func current() -> Bool {
            generation == cloudAuthGeneration && windowsHosts.contains {
                $0.id == target.id && $0.publicKey == target.publicKey
            }
        }
        guard current() else { throw ClientConnectionError.invalidCredential }
        if let access = workspaces[target.id], await access.client.isUsable(), current() {
            return access.transport
        }
        let configuration = try Self.configuration()
        let login = try await validCredential(configuration)
        guard current() else { throw CancellationError() }
        let relay = try await CloudRelayHTTPClient.connect(to: target, endpoint: configuration.endpoint, credential: login)
        do {
            let scope = try await relay.workspaceIdentity(for: target)
            try Task.checkCancellation()
            guard current() else { throw CancellationError() }
            if let previous = workspaces[target.id], await previous.client.isUsable(), current() {
                await relay.close()
                return previous.transport
            }
            guard current() else { throw CancellationError() }
            let route = relay.transport(workspaceScope: scope)
            let old = workspaces.updateValue(.init(client: relay, transport: route, key: target.publicKey), forKey: target.id)
            if let old { Task { await old.client.close() } }
            return route
        } catch {
            await relay.close()
            throw error
        }
    }

    static func mobileDirectory(_ devices: [CloudDevice]) -> [UUID: CloudDevice] {
        var active: [UUID: CloudDevice] = [:]
        for device in devices where device.canAccessAccountHosts && device.revokedAt == nil { active[device.id] = device }
        return active
    }

    static func mobileSyncBody(_ active: [UUID: CloudDevice]) -> [String: [[String: String]]] {
        // Membership must include devices which have not reported a model yet.
        let devices = active.values.map { device in
            var entry = ["id": device.id.uuidString.lowercased()]
            let icon = device.displayIcon
            if icon != .mobile { entry["deviceIcon"] = icon.rawValue }
            return entry
        }
        return ["activeCloudDevices": devices]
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

    private let vault: MacAppCredentialStore
    private let profileStore: AccountProfileStore
    private let renew: (@MainActor (CloudOAuthConfiguration, CloudOAuthTokens) async throws -> CloudOAuthTokens)?
    private var credentialGeneration: Int?
    private var operationGeneration = UUID()
    private var refreshTask: Task<CloudCredential, Error>?
    private var credential: CloudCredential?
    private var agent: CloudRelayMacAgent?
    private var agentTask: Task<Void, Never>?
    private var restored = false
    private var directoryPolicy = CloudDirectoryRefreshPolicy()
    private var directoryTask: Task<Void, Never>?
    private var directoryGeneration = UUID()
    private var cloudAuthGeneration = UUID()
    private var removedCloudDeviceIDs: Set<UUID> = []

    init(vault: MacAppCredentialStore = MacCredentialServices.store,
         profileStore: AccountProfileStore = .shared,
         enabled: Bool = CorptieAppEnvironment.userDefaults.bool(forKey: "cloudRemoteAccessEnabled"),
         renew: (@MainActor (CloudOAuthConfiguration, CloudOAuthTokens) async throws -> CloudOAuthTokens)? = nil) {
        self.vault = vault
        self.profileStore = profileStore
        self.renew = renew
        self.enabled = enabled
        super.init()
    }

    private func install(_ current: CloudCredential, generation: Int?, configuration: CloudOAuthConfiguration) throws {
        guard credentialGeneration != generation || credential?.identity.id != current.identity.id || !signedIn else { return }
        if let previous = currentDeviceID, previous != current.identity.id {
            stopAgent()
            profileStore.disconnect()
            accountDirectory = .pending
            devices = []
            directoryPolicy.invalidate()
            removedCloudDeviceIDs.removeAll()
            cloudAuthGeneration = UUID()
        }
        let client = try cloudAPI(configuration, current.tokens.accessToken)
        credentialGeneration = generation
        credential = current
        currentDeviceID = current.identity.id
        accountState = .signedIn
        accountNotice = nil
        profileStore.connect(client: client, deviceID: current.identity.id,
                             authorizationID: cloudAuthGeneration) { [weak self] in
            guard let self else { throw CancellationError() }
            _ = try await self.validCredential(configuration)
        }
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
        profileStore.disconnect()
        directoryPolicy.invalidate()
        accountDirectory = .pending
        devices = []
        credential = nil
        credentialGeneration = nil
        currentDeviceID = nil
        removedCloudDeviceIDs.removeAll()
        accountState = .expired
        status = "Cloud 登录授权已失效，请重新登录；本机凭据未清除。"
        accountNotice = status
        return true
    }

    func restore(retry: Bool = false) async {
        let retryingConnection = retry && accountState == .interrupted
        guard !restoring, !restored || (retryingConnection && !busy) else { return }
        let generation = operationGeneration
        restored = true
        accountState = .restoring
        accountNotice = nil
        if retryingConnection && enabled && !connected && accountDirectory != .registrationRequiresLogin {
            // Interrupt the backoff, but let a renewal already in flight finish.
            if refreshTask == nil {
                agentTask?.cancel()
                agentTask = nil
            }
            startAgent()
            return
        }
        do {
            let configuration = try Self.configuration()
            let stored = try await vault.state(configuration: configuration)
            guard generation == operationGeneration else { return }
            guard let saved = stored.credential else { accountState = .signedOut; return }
            if saved.tokens.isNearExpiry || saved.tokens.requiresUpgrade {
                // The relay owns automatic retries. A saved token is not a
                // usable login until renewal completes and install runs.
                if enabled && !retry {
                    startAgent()
                    return
                }
                _ = try await validCredential(configuration, savedState: stored)
                guard generation == operationGeneration else { return }
            } else {
                try install(saved, generation: stored.generation, configuration: configuration)
            }
            if enabled { startAgent() }
            else { status = "已登录，本机共享已关闭" }
        } catch {
            guard generation == operationGeneration, !requireLoginIfExpired(error),
                  accountState != .interrupted else { return }
            accountState = .interrupted
            restored = false
            status = (error as? ClientUpdateRequired)?.message ?? (error is LocalCredentialError ? "暂时无法读取或保存本机登录信息，请重试。" : "暂时无法恢复 Cloud 登录，请重试。")
            accountNotice = status
        }
    }

    func signIn(email: String, password: String) async throws {
        guard !busy, !restoring else { throw CloudEmailError.busy }
        busy = true
        accountNotice = nil
        let keepRemoteOff = !enabled
        var installedNewLogin = false
        defer {
            busy = false
            if !installedNewLogin && enabled && accountState.hasSavedLogin { startAgent() }
        }
        do {
            let configuration = try Self.configuration()
            let generation = UUID(); operationGeneration = generation
            if accountState == .interrupted && !connected { stopAgent() }
            refreshTask?.cancel(); refreshTask = nil
            let stored = try await vault.state(configuration: configuration)
            let tokens = try await CloudOAuthTokenClient(configuration: configuration)
                .signIn(email: email, password: password)
            try Task.checkCancellation()
            let name = Host.current().localizedName ?? "Corptie Mac"
            guard generation == operationGeneration else { throw CancellationError() }
            // A successful session transfer closes the old relay immediately.
            // Stop it before renewal so its recovery cannot race the vault save.
            stopAgent()
            let client = try CloudDeviceClient(endpoint: configuration.endpoint, accessToken: tokens.accessToken)
            let subject = try await client.accountProfile().id
            let remembered = try await vault.identity(configuration: configuration, subject: subject)
            guard generation == operationGeneration else { throw CancellationError() }
            let identity = try await CloudDeviceIdentity.forSignIn(
                kind: .mac, displayName: name, previous: stored.credential?.identity,
                remembered: remembered, client: client
            )
            let next = CloudCredential(tokens: tokens, identity: identity)
            guard generation == operationGeneration else { throw CancellationError() }
            let savedGeneration = try await vault.save(next, configuration: configuration, expectedGeneration: stored.generation, subject: subject)
            guard generation == operationGeneration else { throw CancellationError() }
            cloudAuthGeneration = UUID()
            directoryPolicy.invalidate()
            restored = true
            try install(next, generation: savedGeneration, configuration: configuration)
            installedNewLogin = true
            if keepRemoteOff {
                status = "已登录，本机共享已关闭"
                _ = try await registerAndLoad(next, configuration: configuration)
                return
            }
            enabled = true
            CorptieAppEnvironment.userDefaults.set(true, forKey: "cloudRemoteAccessEnabled")
            guard try await registerAndLoad(next, configuration: configuration) else { return }
            status = "正在连接 Corptie Cloud…"
            startAgent()
        } catch {
            if let update = error as? ClientUpdateRequired {
                status = update.message
                accountNotice = status
                throw update
            }
            if installedNewLogin && enabled {
                if requireLoginIfExpired(error) { return }
                status = "账号已登录，设备注册未完成，正在自动重试…"
                startAgent()
            } else {
                throw error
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
            profileStore.refresh()
        } catch is CancellationError {
        } catch {
            guard auth == cloudAuthGeneration, !requireLoginIfExpired(error), signedIn else { return }
            accountNotice = (error as? ClientUpdateRequired)?.message ?? (error is LocalCredentialError ? "暂时无法读取或保存本机登录信息，请重试。" : "暂时无法恢复 Cloud 登录，请重试。")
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
            if force {
                await refreshDeviceDirectory()
                if !connected { startAgent() }
            }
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
            let client = try cloudAPI(configuration, current.tokens.accessToken)
            let list = try await client.list()
            guard !Task.isCancelled, auth == cloudAuthGeneration, !enabled || blocked else { return }
            if !blocked && !list.contains(where: { $0.id == current.identity.id }) {
                // A previously signed-in Mac may never have published its own backend.
                _ = try await registerAndLoad(current, configuration: configuration)
                return
            }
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
            let client = try cloudAPI(configuration, current.tokens.accessToken)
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
                guard generation == cloudAuthGeneration else { return }
                if CloudDeviceManagement.loginExpired(error) { requireLoginIfExpired(error); return }
                status = "设备已移除；设备列表暂未刷新，请稍后刷新核对。"
            }
        } catch is CancellationError {
        } catch {
            guard generation == cloudAuthGeneration else { return }
            if CloudDeviceManagement.loginExpired(error) {
                requireLoginIfExpired(error)
                return
            }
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
        devices = []
        profileStore.disconnect()
        var serverRevoked = false
        if let configuration = try? Self.configuration(),
           let current = try? await validCredential(configuration),
           let client = try? CloudDeviceClient(endpoint: configuration.endpoint, accessToken: current.tokens.accessToken) {
            serverRevoked = (try? await client.signOut()) != nil
        }
        do {
            try await vault.remove(configuration: Self.configuration())
        }
        catch {
            status = "无法清除本机 Cloud 凭据，请重试退出。"
            accountNotice = status
            return
        }
        profileStore.disconnect()
        credential = nil
        credentialGeneration = nil
        directoryPolicy.invalidate()
        accountState = .signedOut
        enabled = false
        connected = false
        accountDirectory = .pending
        devices = []
        currentDeviceID = nil
        CorptieAppEnvironment.userDefaults.removeObject(forKey: "cloudRemoteAccessEnabled")
        status = serverRevoked
            ? "已退出 Corptie Cloud，并撤销此 Mac 的登录"
            : "已退出本机 Cloud 登录；离线时无法确认服务端撤销状态"
        accountNotice = serverRevoked ? nil : status
    }

    private func startAgent() {
        guard enabled, restoring || accountState.hasSavedLogin, agentTask == nil,
              accountDirectory != .registrationRequiresLogin else { return }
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
                    self.publishHost(current.identity.id)
                    self.accountNotice = nil
                    self.status = "远程连接在线 · 通信内容端到端加密"
                    self.refreshDirectoryIfNeeded(current, configuration: configuration)
                    delay = 1
                    stage = "cloud-socket-running"
                    Self.connectionLog.info("Mac relay connected: elapsed=\(String(describing: started.duration(to: .now)), privacy: .public)")
                    try await next.run(renewAfter: current.tokens.expiresAt.addingTimeInterval(-300)) { [weak self] in
                        guard let self, await self.cloudAuthGeneration == auth else { return nil }
                        return try? await self.validCredential(configuration).tokens.expiresAt.addingTimeInterval(-300)
                    }
                } catch is CancellationError { break }
                catch {
                    guard !Task.isCancelled, auth == self.cloudAuthGeneration else { return }
                    Self.connectionLog.error("Mac relay recovery: stage=\(stage, privacy: .public) reason=\(ConnectionDiagnostic.failure(error), privacy: .public) elapsed=\(String(describing: started.duration(to: .now)), privacy: .public) retrySeconds=\(delay)")
                    self.connected = false
                    self.agent = nil
                    if let update = error as? ClientUpdateRequired {
                        self.status = update.message
                        self.accountNotice = update.message
                        if self.restoring { self.accountState = .interrupted }
                        break
                    }
                    if error is LocalCredentialError {
                        self.accountState = .interrupted
                        self.status = "暂时无法读取或保存登录凭据，请检查本机存储后重试。"
                        self.accountNotice = self.status
                        self.restored = false
                        break
                    }
                    if stage != "local-admin", self.requireLoginIfExpired(error) { return }
                    if stage != "credential", self.accountDirectory == .pending { self.accountDirectory = .unavailable }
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

    // Serialize updates so a slow announce cannot overtake sign-out.
    private var hostAnnouncement: Task<Void, Never>?

    private func publishHost(_ id: UUID?) {
        guard let root = BackendClient.shared.settings?.dataRoot, !root.isEmpty else { return }
        let previous = hostAnnouncement
        hostAnnouncement = Task {
            await previous?.value
            let value: Any = id.map { $0.uuidString as Any } ?? NSNull()
            _ = try? await LocalDeviceAdminClient.request(
                dataRoot: root, action: "cloud-host", body: ["registrationId": value])
        }
    }

    private func stopAgent() {
        publishHost(nil)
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

    private func cloudAPI(_ configuration: CloudOAuthConfiguration, _ access: String) throws -> CloudDeviceClient {
        let generation = cloudAuthGeneration
        return try CloudDeviceClient(endpoint: configuration.endpoint, accessToken: access) { @MainActor [weak self] in
            guard let self, generation == self.cloudAuthGeneration, !self.needsLogin else { throw CancellationError() }
            return try await self.validCredential(configuration, rejected: access).tokens.accessToken
        }
    }

    private func validCredential(_ configuration: CloudOAuthConfiguration,
                                 savedState: MacAppCredentialStore.CloudState? = nil, rejected: String? = nil) async throws -> CloudCredential {
        let generation = operationGeneration
        if let refreshTask { return try await refreshedCredential(refreshTask, generation: generation) }
        let stored: MacAppCredentialStore.CloudState
        if let savedState { stored = savedState }
        else { stored = try await vault.state(configuration: configuration) }
        try Task.checkCancellation()
        guard generation == operationGeneration else { throw CancellationError() }
        guard let current = stored.credential else { throw ClientConnectionError.invalidCredential }
        // Actor reentrancy while reading the file may have installed a refresh.
        if let refreshTask { return try await refreshedCredential(refreshTask, generation: generation) }
        if current.tokens.accessToken != rejected && !current.tokens.isNearExpiry && !current.tokens.requiresUpgrade {
            try install(current, generation: stored.generation, configuration: configuration)
            return current
        }
        // Publish one result for the relay, profile and directory even if they
        // all needed the same renewal. A superseded login cannot change it.
        let task = Task<CloudCredential, Error> {
            defer { if generation == operationGeneration { refreshTask = nil } }
            let tokens: CloudOAuthTokens
            do {
                if let renew { tokens = try await renew(configuration, current.tokens) }
                else { tokens = try await current.refreshedTokens(configuration: configuration) }
            } catch {
                guard generation == operationGeneration, !Task.isCancelled else { throw CancellationError() }
                if !requireLoginIfExpired(error), accountState != .interrupted {
                    accountState = .interrupted
                    accountNotice = (error as? ClientUpdateRequired)?.message
                }
                throw error
            }
            try Task.checkCancellation()
            let next = CloudCredential(tokens: tokens, identity: current.identity)
            _ = try await vault.save(next, configuration: configuration, expectedGeneration: stored.generation)
            let result = try await vault.state(configuration: configuration)
            guard generation == operationGeneration, let saved = result.credential else { throw CancellationError() }
            try install(saved, generation: result.generation, configuration: configuration)
            return saved
        }
        refreshTask = task
        return try await refreshedCredential(task, generation: generation)
    }

    private func refreshedCredential(_ task: Task<CloudCredential, Error>, generation: UUID) async throws -> CloudCredential {
        let result = try await task.value
        guard generation == operationGeneration else { throw CancellationError() }
        return result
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
        let client = try cloudAPI(configuration, current.tokens.accessToken)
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
            if accountDirectory == .unavailable { profileStore.retryUnavailableProfile() }
            accountDirectory = .ready
            accountNotice = nil
        }
        guard enabled else { return true }
        guard let dataRoot = BackendClient.shared.settings?.dataRoot, !dataRoot.isEmpty else {
            throw ClientConnectionError.invalidResponse
        }
        _ = try await LocalDeviceAdminClient.request(
            dataRoot: dataRoot, action: "cloud-sync", body: Self.mobileSyncBody(activeMobileDevices)
        )
        try Task.checkCancellation()
        guard generation == cloudAuthGeneration, directory == directoryGeneration,
              credential?.identity.id == current.identity.id else { throw CancellationError() }
        directoryPolicy.reconciled(current.identity.id)
        return true
    }

    static func configuration() throws -> CloudOAuthConfiguration {
        #if DEBUG
        let override = ProcessInfo.processInfo.environment["CORPTIE_CLOUD_BASE_URL"]
        #else
        let override: String? = nil
        #endif
        return try CorptieCloudService.nativeOAuth(clientID: "corptie-macos", developmentBaseURL: override,
                                                   proofStore: MacCredentialServices.store)
    }
}
