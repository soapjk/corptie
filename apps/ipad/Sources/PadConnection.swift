import Foundation
import Observation
#if canImport(UIKit)
import UIKit
#endif
import Network
import OSLog
import CorptieClientCore
import CorptieClientSecurity
import CorptieConversation

typealias PadDeviceStatus = (text: String, state: DeviceConnectionState?)

@MainActor @Observable
final class PadPairedHosts {
    static let shared = PadPairedHosts()
    private let defaults: UserDefaults
    private let key = "corptie.mobile.pairedLANHosts"
    private let iconKey = "corptie.mobile.pairedHostIcons"
    private(set) var addresses: [String: String]
    private var deviceIcons: [String: DeviceIcon] = [:]

    func icon(for id: String) -> DeviceIcon? { deviceIcons[PadWorkspaceDevice.key(id)] }

    func updateIcon(_ icon: DeviceIcon?, for id: String) {
        guard let icon, icon != .computer, !id.isEmpty else { return }
        let key = PadWorkspaceDevice.key(id)
        guard DeviceIcon.preferred(icon, over: deviceIcons[key]) == icon, deviceIcons[key] != icon else { return }
        deviceIcons[key] = icon
        saveIcons(including: key)
    }

    private func saveIcons(including hostKey: String) {
        var saved: [String: String] = [:]
        for id in addresses.keys {
            let host = PadWorkspaceDevice.key(id)
            saved[host] = deviceIcons[host]?.rawValue
        }
        if saved[hostKey] != nil { defaults.set(saved, forKey: iconKey) }
    }

    @ObservationIgnored private var sessions: [String: PadConnection] = [:]

    func isUnreachable(id: String, address: String) -> Bool {
        guard let session = sessions[id], session.address == address else { return false }
        return session.lanRouteUnreachable
    }

    func session(id: String, address: String) -> PadConnection {
        if let existing = sessions[id], existing.address == address { return existing }
        let connection = PadConnection(additionalHost: true, defaults: defaults)
        connection.serverID = id
        connection.address = address
        sessions[id] = connection
        return connection
    }

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        var hosts = defaults.dictionary(forKey: key) as? [String: String] ?? [:]
        if let id = defaults.string(forKey: "serverID"), !id.isEmpty,
           let address = defaults.string(forKey: "serverAddress"), !address.isEmpty, hosts[id] == nil {
            hosts[id] = address
        }
        addresses = hosts
        if let saved = defaults.dictionary(forKey: iconKey) as? [String: String] {
            for id in hosts.keys {
                let host = PadWorkspaceDevice.key(id)
                deviceIcons[host] = saved[host].flatMap(DeviceIcon.init(rawValue:))
            }
        }
    }

    func remember(id: String, address: String) {
        guard addresses[id] != address else { return }
        addresses[id] = address
        defaults.set(addresses, forKey: key)
        if icon(for: id) != nil { saveIcons(including: PadWorkspaceDevice.key(id)) }
    }
}

@MainActor @Observable
final class PadConnection {
    let messageImageRepository = ConversationImageRepository()
    private(set) var messageImageOwnerID = UUID().uuidString
    let detailBusinessRepository = ClientDetailBusinessRepository()
    private var detailBusinessOwnerID = UUID().uuidString
    private func retireDetailBusinessOwner() {
        pageBinding.retire()
        detailBusinessRepository.invalidateAll(); detailBusinessOwnerID = UUID().uuidString
        messageImageRepository.invalidate(); messageImageOwnerID = UUID().uuidString
    }
    // A Cloud-issued LAN grant retains the same account, server and peer as
    // the relay. An independently paired device keeps its own principal.
    private var cloudPrincipalMacID: UUID? {
        cloudTargetMacID ?? (credentials?.cloudValidatedAt != nil ? savedLinkID : nil)
    }
    // A saved credential can identify local read-only data before a network
    // handshake. It never makes the connection ready or authorizes a request.
    private var restoredInventory: (server: String, scope: String)?
    var inventoryScope: String? {
        guard recoveryBlockedMessage == nil, !serverID.isEmpty else { return nil }
        if !connected {
            guard restoredInventory?.server == serverID else { return nil }
            return restoredInventory?.scope
        }
        if let host = relayHost {
            guard host.canOperate, let gateway = relayGateway, gateway.connected,
                  gateway.automationNotificationScope == relayScope,
                  gateway.sharedHosts.contains(where: host.sameRoute) else { return nil }
            return gateway.sharedInventoryScope(host)
        }
        if let mac = cloudPrincipalMacID, let owner = cloudCurrentDeviceID {
            return Self.cloudScope(owner, mac)
        }
        guard let credentials, credentials.serverId == serverID, credentials.cloudValidatedAt == nil else { return nil }
        return Self.lanScope(credentials)
    }

    private static func lanScope(_ saved: DeviceCredentials) -> String? {
        guard !saved.deviceId.isEmpty, !saved.serverId.isEmpty else { return nil }
        return "lan|\(saved.serverId.utf8.count)|\(saved.serverId)|\(saved.deviceId)"
    }

    private static func cloudScope(_ owner: UUID, _ host: UUID) -> String {
        "cloud|\(owner.uuidString)|\(host.uuidString)"
    }

    private func sharedInventoryScope(_ host: ClientSharedHost) -> String? {
        guard let parent = inventoryScope, let principal = host.principalId else { return nil }
        return "\(parent)|relay|\(host.id.uuidString)|\(principal.uuidString)"
    }

    nonisolated private static let cacheKeys = ReliableMessageOutbox()
    nonisolated private static func messageCache(_ scope: String) async -> SessionSyncCache? {
        do {
            let key = try await cacheKeys.timelinePersistenceKey()
            return try SessionSyncCache(scope: scope, key: key)
        }
        catch {
            ClientFailureDiagnostics.log(error, operation: "sessionCache.key")
            return nil
        }
    }

    func offlinePage(id: String) async -> SessionViewUpdate? {
        guard let scope = inventoryScope, let cache = await Self.messageCache(scope) else { return nil }
        let page = await SessionSyncClient.cachedPage(cache, id: id)
        return inventoryScope == scope ? page : nil
    }

    func discardMessages(_ ids: Set<String>, scope: String) async {
        if inventoryScope == scope { await pageBinding.removeSessions(ids) }
        if let cache = await Self.messageCache(scope) { await SessionSyncClient.discard(cache, ids: ids) }
    }

    private func purgeInventory(_ scope: String) {
        let active = inventoryScope == scope || restoredInventory?.scope == scope
        if restoredInventory?.scope == scope { restoredInventory = nil }
        let shutdown = active ? pageBinding.retire() : nil
        Task {
            await shutdown?.value
            let store = ClientInventoryStore.shared
            let children = (try? await store.scopes(withPrefix: scope + "|relay|")) ?? []
            for key in [scope] + children {
                try? await store.remove(scope: key)
                if let cache = await Self.messageCache(key) { await SessionSyncClient.discard(cache) }
            }
        }
    }

    private func purgeCloudInventories() {
        guard let owner = cloudCurrentDeviceID else { return }
        let prefix = "cloud|\(owner.uuidString)|"
        let current = inventoryScope
        if let current, current.hasPrefix(prefix) { purgeInventory(current) }
        Task {
            for scope in (try? await ClientInventoryStore.shared.scopes(withPrefix: prefix)) ?? []
                where scope != current && !scope.contains("|relay|") {
                purgeInventory(scope)
            }
        }
    }

    var automationNotificationScope: String {
        let principal = cloudPrincipalMacID != nil ? cloudCredential?.identity.id.uuidString : deviceID
        let server = cloudPrincipalMacID.map { "cloud-mac:\($0.uuidString)" } ?? serverID
        return "\(server)|\(principal ?? "unavailable")"
    }
    func businessDisplayScope(sessionID: String, workerSessionID: String?, projectID: String?) -> ClientDetailBusinessScope {
        let principal = cloudPrincipalMacID != nil ? cloudCredential?.identity.id.uuidString : deviceID
        let server = cloudPrincipalMacID.map { "cloud-mac:\($0.uuidString)" } ?? "\(serverID):\(address)"
        return .init(serverID: server, ownerID: detailBusinessOwnerID, principalID: principal ?? "unavailable",
            sessionID: sessionID, workerSessionID: workerSessionID, projectID: projectID)
    }
    enum CloudAccountState: Equatable {
        case signedOut, restoring, credentialAvailable, authenticated, temporarilyUnavailable
        case storageUnavailable, reauthenticationRequired
        var hasSavedCredential: Bool {
            self == .restoring || self == .credentialAvailable || self == .authenticated || self == .temporarilyUnavailable
        }
    }
    struct CloudAuthDependencies {
        var load: @MainActor (CloudOAuthConfiguration) async throws -> CloudCredential?
        var save: @MainActor (CloudCredential, CloudOAuthConfiguration) async throws -> Void
        var refresh: @MainActor (CloudOAuthTokens, CloudOAuthConfiguration) async throws -> CloudOAuthTokens
        var deviceClient: CloudDeviceClient? = nil
    }
    struct LANAuthDependencies {
        var load: @MainActor (BackendEndpoint, String) async throws -> DeviceCredentials?
        var save: @MainActor (DeviceCredentials, BackendEndpoint, String) async throws -> Void
        var refresh: @MainActor (DeviceCredentials, BackendEndpoint) async throws -> DeviceCredentials
        var transport: @MainActor (DeviceCredentials, BackendEndpoint) throws -> BackendTransport
        var bindingProof: @MainActor (String, String) async throws -> [String: String]
    }
    struct NetworkPath: Equatable, Sendable {
        let available: Bool
        let interfaces: String
        var isLocalCandidate: Bool { interfaces.contains("wifi") || interfaces.contains("wiredEthernet") }
    }
    typealias RelayFactory = @MainActor @Sendable (UUID) async throws -> CloudRelayHTTPClient
    var networkAvailable = true
    var recoveryRevision = 0
    var recoveryBlockedMessage: String?
    @ObservationIgnored var lastRealtimePulseAt: ContinuousClock.Instant?
    @ObservationIgnored private var lastNetworkPath: NetworkPath?
    @ObservationIgnored private(set) var networkRecoveryTask: Task<Void, Never>?
    @ObservationIgnored private var cloudRecoveryTask: Task<BackendTransport, Error>?
    @ObservationIgnored private var switchingRoute: (generation: UUID, target: UUID, task: Task<Bool, Never>)?
    private var startupRetry: Task<Void, Never>?
    private let defaults: UserDefaults
    private let pairedHosts: PadPairedHosts
    private let routePreferences: DeviceRoutePreferences
    private(set) var manuallyDisconnected = false
    private(set) var alternateRouteIssue: String?
    var usesAccountGrant: Bool { cloudPrincipalMacID != nil }
    private var savedLinkID: UUID? { pairedMacIDs[PadWorkspaceDevice.key(serverID)] }
    var linkedCloudMacID: UUID? { cloudTargetMacID ?? savedLinkID }
    var usesCloudRoute: Bool { cloudTargetMacID != nil }
    var automaticallyRecovering: Bool { startupRetry != nil }

    private func setConnectionIntent(_ value: DeviceRoutePreferences.Intent) {
        manuallyDisconnected = value == .disconnected
        if !serverID.isEmpty { routePreferences.set(value, for: "lan." + PadWorkspaceDevice.key(serverID)) }
        if let owner = cloudCurrentDeviceID, let mac = linkedCloudMacID {
            routePreferences.set(value, for: owner.uuidString + "." + mac.uuidString)
        }
    }

    private func paused(_ mac: UUID? = nil) -> Bool {
        if let owner = cloudCurrentDeviceID, let mac = mac ?? savedLinkID {
            let choice = routePreferences.intent(for: owner.uuidString + "." + mac.uuidString)
            if choice == .disconnected { return true }
        }
        return routePreferences.intent(for: "lan." + PadWorkspaceDevice.key(serverID)) == .disconnected
    }
    @ObservationIgnored private var connectionGeneration = UUID() {
        didSet { lastRealtimePulseAt = nil }
    }
    @ObservationIgnored private let relayFactory: RelayFactory?
    private var cloudTargetMacID: UUID? {
        didSet { if cloudTargetMacID == nil { directCloudScope = nil } }
    }
    private var directCloudScope: ClientWorkspaceScope?
    var usesDirectCloudWorkspace: Bool { directCloudScope != nil }
    private static let recoveryLog = Logger(subsystem: "com.corptie.mobile", category: "ConnectionRecovery")
    var address = "" {
        didSet { if oldValue != address { retireDetailBusinessOwner() } }
    }
    var serverID = "" {
        didSet { if oldValue != serverID { retireDetailBusinessOwner() } }
    }
    private(set) var sharedHosts: [ClientSharedHost] = []
    @ObservationIgnored private var sharedHostsOwner: String?
    private(set) var discoveringSharedHosts = true

    // Additional hosts share the account's refresh owner, never its workspace credentials.
    @ObservationIgnored private weak var cloudOwner: PadConnection?
    @ObservationIgnored private var hostDiscovery: [UUID: Task<Void, Never>] = [:]
    private(set) var cloudHosts: [UUID: PadConnection] = [:]

    private func connectAccountHosts() async {
        guard !additionalHost, !manuallyDisconnected, disconnectedHost == nil, canSelectCloudHost else { return }
        if connected { reconcileCloudHosts(); return }
        let auth = cloudAuthGeneration
        let preferred = defaults.string(forKey: "cloudHostID").flatMap(UUID.init(uuidString:))
        var hosts = availableCloudHosts.filter(\.isReachableHost)
        if let index = hosts.firstIndex(where: { $0.id == preferred }) {
            hosts.insert(hosts.remove(at: index), at: 0)
        }
        for host in hosts {
            guard !Task.isCancelled, !connected, auth == cloudAuthGeneration, !manuallyDisconnected,
                  canSelectCloudHost else { return }
            if await connectTarget(to: host) { return }
        }
    }

    func observeAccountHosts() async {
        while !Task.isCancelled {
            do { try await Task.sleep(for: .seconds(20)) } catch { return }
            guard networkAvailable, !busy, !restoringConnection, !signingOutCloud else { continue }
            if accountDirectory == .unavailable && cloudUpdate == nil {
                await refreshCloudDevices(reportSuccess: false)
                continue
            }
            guard canSelectCloudHost else { continue }
            let auth = cloudAuthGeneration
            do {
                let config = try Self.cloudConfiguration()
                let login = try await validCloudCredential(config)
                let list = try await cloudAPI(config, login.tokens.accessToken).list()
                guard !Task.isCancelled, auth == cloudAuthGeneration, !busy, canSelectCloudHost else { continue }
                let latest = list.filter { !removedCloudDeviceIDs.contains($0.id) }
                if let current = cloudPrincipalMacID, !latest.contains(where: { $0.id == current && $0.revokedAt == nil }) {
                    retireCloudMac(current)
                }
                if latest != cloudDevices { cloudDevices = latest }
                else if connected { reconcileCloudHosts() }
                if !connected && !manuallyDisconnected && startupRetry == nil && targetUpdate == nil && availableCloudHosts.contains(where: \.isReachableHost) {
                    busy = true
                    await connectAccountHosts()
                    busy = false
                }
            } catch {
                if auth == cloudAuthGeneration && CloudDeviceManagement.loginExpired(error) {
                    recordCloudAuthFailure(error)
                }
            }
        }
    }

    private func clearCloudHosts(except active: Set<UUID> = []) {
        for id in Set(hostDiscovery.keys).union(cloudHosts.keys).subtracting(active) {
            hostDiscovery.removeValue(forKey: id)?.cancel()
            if let host = cloudHosts.removeValue(forKey: id) {
                host.connected = false
                host.invalidateRealtimeTransport()
                host.pageBinding.retire()
                host.cloudCredential = nil
                host.cloudTargetMacID = nil
            }
        }
    }

    private func reconcileCloudHosts() {
        guard !additionalHost else { return }
        guard connected, let cloudCredential, accountDirectory == .ready, cloudAccountState == .authenticated,
              !signingOutCloud else { clearCloudHosts(); return }
        let candidates = availableCloudHosts.filter {
            $0.isReachableHost && $0.id != linkedCloudMacID
        }
        clearCloudHosts(except: Set(candidates.map(\.id)))
        for host in candidates {
            if let session = cloudHosts[host.id], session.connected {
                session.address = host.displayName
                session.connectedCloudMacName = host.displayName
                continue
            }
            guard hostDiscovery[host.id] == nil else { continue }
            let generation = cloudAuthGeneration
            hostDiscovery[host.id] = Task { [weak self] in
                guard let self, !Task.isCancelled else { return }
                defer { if !Task.isCancelled { self.hostDiscovery[host.id] = nil } }
                let other = PadConnection(additionalHost: true, relayFactory: self.relayFactory, defaults: self.defaults)
                other.cloudOwner = self
                other.cloudCredential = cloudCredential
                other.cloudAccountState = .authenticated
                other.accountDirectory = .ready
                do {
                    try await other.connectCloudImpl(to: host)
                    guard !Task.isCancelled, generation == self.cloudAuthGeneration,
                          self.connected, self.linkedCloudMacID != host.id,
                          self.availableCloudHosts.contains(where: { $0.id == host.id && $0.isReachableHost && $0.publicKey == host.publicKey && $0.authEpoch == host.authEpoch })
                    else { other.invalidateRealtimeTransport(); return }
                    other.restoringConnection = false
                    self.cloudHosts[host.id] = other
                } catch {
                    other.invalidateRealtimeTransport()
                }
            }
        }
    }

    var workspaceDevices: [PadWorkspaceDevice] {
        let direct = cloudHosts.compactMap { registration, host -> PadWorkspaceDevice? in
            guard host.connected, host.serverID != PadWorkspaceDevice.key(serverID) else { return nil }
            return .init(id: host.serverID, name: host.address, route: .cloud(registration))
        }.sorted { $0.id < $1.id }
        return PadWorkspaceDevice.directory(serverID: serverID, name: connectedCloudMacName ?? address,
            paired: additionalHost ? [:] : pairedHosts.addresses,
            shared: additionalHost ? [] : sharedHosts, cloud: direct)
    }

    var projectTitleDevice: ProjectTitleDevice {
        let icon = currentHostIcon
        return ProjectTitleDevice(id: PadWorkspaceDevice.key(serverID), icon: icon,
            name: PadManagedDevice.displayName(relayHost?.name ?? connectedCloudMacName ?? address, icon: icon))
    }

    var currentHostIcon: DeviceIcon {
        relayHost?.deviceIcon ?? pairedHosts.icon(for: serverID) ?? (connectedCloudMacID == nil ? .computer : .mac)
    }

    func icon(for device: PadWorkspaceDevice) -> DeviceIcon {
        switch device.route {
        case .current: currentHostIcon
        case .cloud(let id): availableCloudHosts.first { $0.id == id }?.displayIcon ?? .computer
        case .paired(_, let fallback): pairedHosts.icon(for: device.id) ?? fallback?.deviceIcon ?? .computer
        case .relay(let host): host.deviceIcon ?? .computer
        }
    }

    // An authenticated LAN hint or Cloud grant associates a registration with a host.
    private var pairedMacIDs: [String: UUID] = [:]

    func managedDevices(includeCloud: Bool, relayStatus: (PadWorkspaceDevice) -> PadDeviceStatus?) -> [PadManagedDevice] {
        let hosts = connected ? workspaceDevices : PadWorkspaceDevice.directory(
            serverID: "", name: "", paired: additionalHost ? [:] : pairedHosts.addresses, shared: [])
        return PadManagedDevice.directory(hosts: hosts, registrations: includeCloud && cloudSignedIn ? cloudDevices : [],
            localID: cloudCurrentDeviceID, connectedMacID: connectedCloudMacID,
            pairedMacIDs: pairedMacIDs, relayStatus: relayStatus, iconForHost: icon(for:))
    }

    var visibleWorkspaceDevices: [PadWorkspaceDevice] {
        let devices = workspaceDevices
        guard let selection = deviceScope?.selection, selection.ids != nil else { return devices }
        return devices.filter { selection.includes($0.id) }
    }

    func hasOtherPairedHosts(excluding primaryServerID: String) -> Bool {
        let primary = PadWorkspaceDevice.key(primaryServerID)
        return pairedHosts.addresses.keys.contains { PadWorkspaceDevice.key($0) != primary }
    }

    // Before authentication only the scoped cache and independent pairings
    // are available. Shared routes require a connected gateway.
    func offlineWorkspaceDevices(primaryServerID: String) -> [PadWorkspaceDevice] {
        let primary = PadWorkspaceDevice.key(primaryServerID)
        return PadWorkspaceDevice.directory(serverID: inventoryScope == nil ? "" : serverID, name: address,
                                             paired: pairedHosts.addresses, shared: []).filter {
            ($0.route == .current || $0.id != primary) && includesDevice($0.id)
        }
    }

    var showsCurrentDevice: Bool { includesDevice(serverID) }

    func includesDevice(_ id: String) -> Bool {
        guard let selection = deviceScope?.selection, selection.ids != nil else { return true }
        return selection.includes(PadWorkspaceDevice.key(id))
    }

    func selectWorkspaceDevices(_ ids: Set<String>?) {
        guard let deviceScope else { return }
        let available = Set(workspaceDevices.map(\.id))
        deviceScope.select(ids, available: available.union(deviceScope.selection.ids ?? []),
                          gateway: automationNotificationScope)
    }

    /// Session inventory may use a workspace grant if a paired LAN route is
    /// unreachable. An authentication failure never selects a different route.
    func sessionPage(for device: PadWorkspaceDevice, source: PadConnection?, cursor: String?,
                     archived: Bool) async throws -> (PadConnection, ClientInventoryPage<ClientSession>) {
        func read(_ target: PadConnection) async throws -> (PadConnection, ClientInventoryPage<ClientSession>) {
            let api = ClientInventory(transport: try await target.transport())
            return (target, try await api.sessions(cursor: cursor, archived: archived))
        }
        // Never submit a continuation cursor on another path.
        if let cursor {
            guard let source, !cursor.isEmpty, PadWorkspaceDevice.key(source.serverID) == device.id else {
                throw ClientConnectionError.invalidResponse
            }
            return try await read(source)
        }
        switch device.route {
        case .current:
            guard device.id == PadWorkspaceDevice.key(serverID) else { throw CancellationError() }
            return try await read(self)
        case .cloud(let registration):
            guard let direct = cloudHosts[registration], direct.serverID == device.id, direct.connected else { throw CancellationError() }
            return try await read(direct)
        case .paired(let id, let fallback):
            let direct = pairedHosts.session(id: id, address: device.name)
            await direct.connectIfNeeded()
            try Task.checkCancellation()
            if direct.connected {
                do { return try await read(direct) }
                catch {
                    guard Self.isRouteUnavailable(error), fallback?.canOperate == true else { throw error }
                }
            } else if !direct.lanRouteUnreachable {
                throw ClientConnectionError.invalidCredential
            }
            try Task.checkCancellation()
            guard let fallback, fallback.canOperate, sharedHosts.contains(where: fallback.sameRoute) else {
                throw ClientConnectionError.invalidCredential
            }
            return try await read(PadConnection(gateway: self, host: fallback))
        case .relay(let host):
            guard host.canOperate, sharedHosts.contains(where: host.sameRoute) else { throw ClientConnectionError.invalidCredential }
            return try await read(PadConnection(gateway: self, host: host))
        }
    }

    func observeSharedHosts() async {
        let scope = automationNotificationScope
        if sharedHostsOwner != scope { sharedHosts = [] }
        sharedHostsOwner = scope
        discoveringSharedHosts = true
        guard connected else { return }
        var receivedDirectory = false
        while !Task.isCancelled {
            do {
                let directory = try await transport().hostDirectory()
                let hosts = directory.hosts
                try Task.checkCancellation()
                guard connected, automationNotificationScope == scope else { return }
                pairedHosts.updateIcon(directory.deviceIcon, for: serverID)
                if discoveringSharedHosts { discoveringSharedHosts = false }
                if !receivedDirectory || hosts != sharedHosts {
                    receivedDirectory = true
                    for old in sharedHosts where old.canOperate && !hosts.contains(where: { $0.canOperate && $0.id == old.id && $0.principalId == old.principalId }) {
                        if let scope = sharedInventoryScope(old) { purgeInventory(scope) }
                    }
                    if hosts != sharedHosts { sharedHosts = hosts }
                    if let deviceScope, deviceScope.selection.ids != nil {
                        deviceScope.reconcile(available: Set(workspaceDevices.map(\.id)), gateway: scope)
                    }
                }
            } catch {
                guard !Task.isCancelled, automationNotificationScope == scope else { return }
                discoveringSharedHosts = false
                receivedDirectory = false
                if Self.isAuthorizationFailure(error) { sharedHosts = [] }
                if let failure = error as? ClientServiceFailure,
                   failure.statusCode == 404 || failure.statusCode == 405 { return }
            }
            do { try await Task.sleep(for: .seconds(15)) } catch { return }
        }
    }

    var pairingID = ""
    var secret = ""
    var claim: DevicePairingClaim?
    @ObservationIgnored private var pairingOrigin: (address: String, server: String, saved: Bool)?
    private(set) var disconnectedHost: PadPairingTarget?
    var streamInterrupted = false
    private var routeAvailable: Bool { connected && networkAvailable && recoveryBlockedMessage == nil }
    var canWriteWorkspace: Bool {
        guard routeAvailable, !streamInterrupted, canOperate else { return false }
        // The gateway's own project stream is independent of the target's stream.
        guard let host = relayHost else { return true }
        return relayGateway?.hasRoute(to: host, scope: relayScope) == true
    }

    private func hasRoute(to host: ClientSharedHost, scope: String?) -> Bool {
        routeAvailable && automationNotificationScope == scope && sharedHosts.contains(where: host.sameRoute)
    }

    func directoryTransport(to host: ClientSharedHost) async throws -> BackendTransport {
        let scope = automationNotificationScope
        guard hasRoute(to: host, scope: scope) else { throw ClientConnectionError.invalidCredential }
        let base = try await transport()
        guard hasRoute(to: host, scope: scope) else { throw ClientConnectionError.invalidCredential }
        return host.canOperate ? try base.workspaceTransport(to: host) : base.readOnlyTransport(to: host)
    }
    var connected = false {
        didSet {
            if oldValue != connected && (!connected || cloudTargetMacID == nil) { reconcileCloudHosts() }
            if connected {
                if !oldValue { streamInterrupted = false }
                disconnectedHost = nil
                restoredInventory = nil
                pairingOrigin = nil
            }
        }
    }
    var hasSavedPairing = false
    var restoringConnection = true
    private var attemptedStartupConnection = false
    var busy = false
    var notice = ""
    var lanConnecting = false
    var lanConnectionNotice = ""
    private(set) var lanRouteUnreachable = false

    static func isRouteUnavailable(_ error: Error) -> Bool {
        guard let networkError = error as? URLError else { return false }
        switch networkError.code {
        case .timedOut, .cannotFindHost, .cannotConnectToHost, .networkConnectionLost,
             .dnsLookupFailed, .notConnectedToInternet: return true
        default: return false
        }
    }
    var cloudNotice = ""
    var cloudDevices: [CloudDevice] = [] {
        didSet {
            let current = cloudCurrentDeviceID
            if !cloudHosts.isEmpty || !hostDiscovery.isEmpty {
                let unchanged = cloudDevices.filter { device in
                    device.isReachableHost && oldValue.contains {
                        $0.id == device.id && $0.publicKey == device.publicKey && $0.authEpoch == device.authEpoch
                    }
                }
                clearCloudHosts(except: Set(unchanged.map(\.id)))
            }
            availableCloudHosts = cloudDevices.filter { $0.isDesktopHost && $0.revokedAt == nil && $0.id != current }
            if let current, accountDirectory == .ready {
                let authorized = Set(availableCloudHosts.map(\.id))
                let links = routePreferences.links(for: current)
                pairedMacIDs = links.mapValues(\.registration).filter { authorized.contains($0.value) }
                if let credentials, !usesCloudRoute {
                    let key = PadWorkspaceDevice.key(credentials.serverId)
                    if links[key]?.certificate != credentials.certificate { pairedMacIDs[key] = nil }
                    if let pending = pairedMacIDs[key] { rememberLink(pending, credentials: credentials) }
                }
            }
            if let failedCloudTarget {
                self.failedCloudTarget = availableCloudHosts.first { $0.id == failedCloudTarget.id }
            }
            if let hostLink, !availableCloudHosts.contains(where: { $0.id == hostLink.registrationID }) {
                self.hostLink = nil
            }
            prepareAccountDirectory()
            reconcileCloudHosts()
        }
    }
    private(set) var accountDirectory: AccountDirectoryState = .pending
    private(set) var accountDeviceDirectory = AccountDeviceDirectory.empty
    private(set) var availableCloudHosts: [CloudDevice] = []
    private(set) var cloudUpdate: ClientUpdateRequired?
    private(set) var targetUpdate: ClientUpdateRequired?
    private(set) var failedCloudTarget: CloudDevice? {
        didSet { if failedCloudTarget?.id != oldValue?.id { targetUpdate = nil } }
    }

    // A display association can only come from the authenticated target and its grant.
    // A saved address or the phone's device ID cannot identify a Mac registration.
    struct CloudHostLink {
        let registrationID: UUID
        let serverID: String
        let certificate: String
        let generation: UUID

        func matches(_ credentials: DeviceCredentials, generation: UUID) -> Bool {
            self.generation == generation && !certificate.isEmpty && certificate == credentials.certificate
                && PadWorkspaceDevice.key(serverID) == PadWorkspaceDevice.key(credentials.serverId)
        }
    }
    @ObservationIgnored private var hostLink: CloudHostLink?
    private func rememberLink(_ mac: UUID, credentials saved: DeviceCredentials) {
        guard let owner = cloudCurrentDeviceID, let pin = saved.certificate, !pin.isEmpty,
              accountDirectory == .ready, availableCloudHosts.contains(where: { $0.id == mac }),
              !removedCloudDeviceIDs.contains(mac) else { return }
        let key = PadWorkspaceDevice.key(saved.serverId)
        routePreferences.remember(server: key, registration: mac, certificate: pin, owner: owner)
        if pairedMacIDs[key] != mac {
            alternateRouteIssue = nil
            pairedMacIDs = pairedMacIDs.filter { $0.value != mac }
            pairedMacIDs[key] = mac
        }
        hostLink = CloudHostLink(registrationID: mac, serverID: saved.serverId, certificate: pin, generation: cloudAuthGeneration)
        preferredRegistrationID = mac
    }

    /// Registration hints must arrive over the pinned, paired LAN channel.
    private func discoverCloudRoute() async {
        guard connected, !usesCloudRoute, canSelectCloudHost, let saved = credentials,
              let pin = saved.certificate, !pin.isEmpty else { return }
        let generation = connectionGeneration, auth = cloudAuthGeneration
        do {
            let api = ClientDeviceConnectionAPI(transport: try await transport())
            let identity = try await api.routeIdentity()
            guard connected, !Task.isCancelled, generation == connectionGeneration, auth == cloudAuthGeneration,
                  identity.serverId == saved.serverId, identity.deviceId == saved.deviceId,
                  identity.hostCertificate == pin, let mac = identity.cloudHostID else { return }
            rememberLink(mac, credentials: saved)
        } catch { /* The LAN session remains usable with legacy hosts. */ }
    }
    private var preferredRegistrationID: UUID? {
        didSet {
            if oldValue != preferredRegistrationID { prepareAccountDirectory() }
        }
    }

    private func prepareAccountDirectory() {
        accountDeviceDirectory = .prepare(cloudDevices, current: cloudCurrentDeviceID,
                                          preferred: hostLink == nil ? nil : preferredRegistrationID)
    }

    func accountHostPresentation(realtimeConnected: Bool, hasInterrupted: Bool) -> AccountHostPresentation? {
        guard connected else { return nil }
        let viaCloud = cloudTargetMacID != nil
        let route: DeviceConnectionRoute?
        if relayHost != nil { route = .relay }
        else if viaCloud { route = connectedThroughCloud ? .cloud : nil }
        else if credentials?.serverId == serverID { route = .lan }
        else { return nil }

        let status = PadServerConnectionStatus.resolve(hasPairing: connected,
            realtimeConnected: realtimeConnected && route != nil, hasInterrupted: hasInterrupted)
        let state: DeviceConnectionState = status == .connected ? .online : (status == .connecting ? .connecting : .offline)
        let registered = cloudSignedIn ? (connectedCloudMacID ?? accountDeviceDirectory.preferred) : nil
        return AccountHostPresentation(name: relayHost?.name ?? connectedCloudMacName ?? address,
            registrationID: registered, route: route, state: state)
    }

    var targetNotice: String? {
        guard let host = failedCloudTarget else { return nil }
        if let targetUpdate { return "「\(host.displayName)」" + targetUpdate.message }
        return "暂时无法连接「\(host.displayName)」。"
    }

    var canSelectCloudHost: Bool {
        cloudAccountState == .authenticated && accountDirectory == .ready && !AccountProfileStore.shared.requiresProfileLogin
    }
    private(set) var cloudAccountState: CloudAccountState = .signedOut
    var cloudSignedIn: Bool { cloudAccountState.hasSavedCredential }
    var cloudNeedsLogin: Bool { cloudAccountState == .reauthenticationRequired }
    var accountNotice: String? {
        if let cloudUpdate { return cloudUpdate.message }
        if cloudSignInPreparing { return "正在检查登录服务…" }
        if cloudAccountNeedsRecovery || cloudNeedsLogin { return cloudAccountStatus }
        return cloudSignedIn || cloudNotice.isEmpty ? nil : cloudNotice
    }
    var hasIndependentLANPairing: Bool {
        connected && cloudTargetMacID == nil && credentials != nil && credentials?.cloudValidatedAt == nil
    }
    var cloudAccountNeedsRecovery: Bool {
        [.temporarilyUnavailable, .storageUnavailable, .restoring].contains(cloudAccountState)
    }
    var cloudAccountStatus: String {
        if let cloudUpdate { return cloudUpdate.message }
        switch cloudAccountState {
        case .signedOut: return "尚未登录 Corptie Cloud"
        case .restoring: return "正在恢复登录…"
        case .credentialAvailable: return "登录信息已保留"
        case .authenticated: return "已登录 Corptie Cloud"
        case .temporarilyUnavailable: return "暂时无法验证登录状态"
        case .storageUnavailable: return cloudCredentialNeedsSave ? "暂时无法保存登录信息" : "暂时无法读取登录信息"
        case .reauthenticationRequired: return "登录已失效，请重新登录"
        }
    }
    var cloudSignInPreparing = false
    var cloudCurrentDeviceID: UUID? { cloudCredential?.identity.id }
    var connectedThroughCloud: Bool { connected && cloudClient != nil }
    /// Sending identity is scoped to a concrete transport, not just a network
    /// recovery request. A dead socket can be replaced without changing that request.
    var deliveryTransportGeneration: UUID { connectionGeneration }
    private(set) var connectedCloudMacID: UUID?
    private(set) var connectedCloudMacName: String?
    private var endpoint: BackendEndpoint?
    private var credentials: DeviceCredentials? {
        didSet {
            if oldValue?.deviceId != credentials?.deviceId {
                retireDetailBusinessOwner()
                if oldValue != nil { hostControls = nil }
            }
        }
    }
    @ObservationIgnored private weak var relayGateway: PadConnection?
    private var relayHost: ClientSharedHost?
    var isRelayed: Bool { relayHost != nil }
    var canOperate: Bool { relayHost?.canOperate ?? true }
    private var relayScope: String?
    private var relayParentTransport: BackendTransport?
    var deviceID: String? { relayHost?.principalId?.uuidString.lowercased() ?? directCloudScope?.principalID.uuidString.lowercased() ?? credentials?.deviceId }

    convenience init(gateway: PadConnection, host: ClientSharedHost) {
        self.init(additionalHost: true)
        relayGateway = gateway
        relayHost = host
        relayScope = gateway.automationNotificationScope
        serverID = host.id.uuidString.lowercased()
        address = host.name
        connected = host.canOperate
        restoringConnection = false
    }
    /// Opaque credential-owner bindings for local recovery encryption only.
    /// They are never sent as server authority or decoded from a JWT by the UI.
    func detailActionScope(sessionID: String, negotiation: ClientDetailV2Negotiation) throws -> ClientDetailActionScope {
        guard connected else { throw ClientServiceFailure(statusCode: 401, code: "DETAIL_SCOPE_REVOKED") }
        if let host = relayHost {
            guard let gateway = relayGateway, gateway.automationNotificationScope == relayScope,
                  gateway.sharedHosts.contains(where: host.sameRoute), let deviceID else {
                throw ClientServiceFailure(statusCode: 401, code: "DETAIL_SCOPE_REVOKED")
            }
            let parent = try gateway.detailActionScope(sessionID: sessionID, negotiation: negotiation)
            return .init(serverID: serverID, principalID: deviceID, sessionID: sessionID, accountID: parent.accountID,
                credentialBindingID: parent.credentialBindingID, catalog: negotiation.catalog, capabilityDigest: negotiation.capabilityDigest)
        }
        if let mac = cloudPrincipalMacID {
            guard let credential = cloudCredential else {
                throw ClientServiceFailure(statusCode: 401, code: "DETAIL_SCOPE_REVOKED")
            }
            let binding = try ClientDetailV2Canonical.hash(.string(credential.identity.privateKey.base64EncodedString()))
            return .init(serverID: "cloud-mac:\(mac.uuidString)", principalID: credential.identity.id.uuidString,
                sessionID: sessionID, accountID: "cloud-credential-owner:\(credential.identity.id.uuidString)",
                credentialBindingID: binding, catalog: negotiation.catalog, capabilityDigest: negotiation.capabilityDigest)
        }
        guard let credentials, let endpoint else { throw ClientServiceFailure(statusCode: 401, code: "DETAIL_SCOPE_REVOKED") }
        let binding = try ClientDetailV2Canonical.hash(.string("\(credentials.deviceId):\(pairingCertificate ?? endpoint.baseURL.absoluteString)"))
        return .init(serverID: serverID, principalID: credentials.deviceId, sessionID: sessionID,
            accountID: "paired-credential-owner:\(credentials.deviceId)", credentialBindingID: binding,
            catalog: negotiation.catalog, capabilityDigest: negotiation.capabilityDigest)
    }
    private var pairingCertificate: String? { didSet { if oldValue != pairingCertificate { retireDetailBusinessOwner() } } }
    private let vault = DeviceCredentialVault()
    // Do not overwrite a separately approved pairing when issuing an offline grant.
    private func grantVault(_ owner: UUID) -> DeviceCredentialVault {
        DeviceCredentialVault(service: "com.corptie.client.cloud-lan." + owner.uuidString)
    }
    @ObservationIgnored private let lanAuthDependencies: LANAuthDependencies?
    @ObservationIgnored private var lanRefreshTasks: [String: (id: UUID, task: Task<DeviceCredentials, Error>)] = [:]
    private var cachedTransport: BackendTransport?
    private var cachedToken: String?
    private let transportOverride: BackendTransport?
    private let cloudVault = CloudCredentialVault()
    private var cloudCredential: CloudCredential? { didSet { if oldValue?.identity.id != cloudCredential?.identity.id { retireDetailBusinessOwner() } } }
    @ObservationIgnored private let cloudAuthDependencies: CloudAuthDependencies?
    @ObservationIgnored private var cloudAuthGeneration = UUID()
    // In-memory tombstones prevent an older directory response from restoring a removed row.
    @ObservationIgnored private var removedCloudDeviceIDs: Set<UUID> = []
    @ObservationIgnored private var cloudTokenRefreshTask: (id: UUID, task: Task<CloudCredential, Error>)?
    @ObservationIgnored private var cloudCredentialNeedsSave = false
    private var cloudClient: CloudRelayHTTPClient?
    @ObservationIgnored private var profileDeviceID: UUID?
    @ObservationIgnored private var signingOutCloud = false

    let additionalHost: Bool
    let deviceScope: PadWorkspaceDeviceScope?

    init(additionalHost: Bool = false, transportOverride: BackendTransport? = nil, cloudTargetMacID: UUID? = nil,
         relayFactory: RelayFactory? = nil, credentials: DeviceCredentials? = nil,
         cloudAuthDependencies: CloudAuthDependencies? = nil,
         lanAuthDependencies: LANAuthDependencies? = nil, deviceScope: PadWorkspaceDeviceScope? = nil,
         defaults: UserDefaults = .standard) {
        if let previous = defaults.string(forKey: "cloudMacID") {
            if defaults.string(forKey: "cloudHostID") == nil { defaults.set(previous, forKey: "cloudHostID") }
            defaults.removeObject(forKey: "cloudMacID")
        }
        self.defaults = defaults
        self.routePreferences = DeviceRoutePreferences(defaults: defaults)
        self.pairedHosts = defaults === UserDefaults.standard ? .shared : PadPairedHosts(defaults: defaults)
        self.additionalHost = additionalHost
        self.deviceScope = additionalHost ? nil : deviceScope
        self.transportOverride = transportOverride
        self.cloudTargetMacID = cloudTargetMacID
        self.relayFactory = relayFactory
        self.cloudAuthDependencies = cloudAuthDependencies
        self.lanAuthDependencies = lanAuthDependencies
        // Injectable identity only accompanies the explicit test transport seam.
        if transportOverride != nil { self.credentials = credentials }
        if !additionalHost {
            address = defaults.string(forKey: "serverAddress") ?? ""
            serverID = defaults.string(forKey: "serverID") ?? ""
        }
    }

    #if DEBUG && os(iOS)
    /// Give the in-process UI fixture its own Detail scope, without pairing or opening a socket.
    convenience init(fixtureData: @escaping BackendTransport.DataHandler,
                     fixtureBytes: @escaping BackendTransport.ByteHandler, fixtureServerID: String = UUID().uuidString,
                     fixtureWorkbench: Bool = false, fixtureRestoring: Bool = false) {
        let endpoint = try! BackendEndpoint(URL(string: "http://127.0.0.1")!)
        let transport = BackendTransport(endpoint: endpoint, data: fixtureData, bytes: fixtureBytes)
        let identity = DeviceCredentials(serverId: fixtureServerID, deviceId: "composer-fixture",
            accessToken: "", refreshToken: "", accessExpiresAt: 0, refreshExpiresAt: 0)
        let defaults = UserDefaults(suiteName: identity.serverId)!
        self.init(additionalHost: !fixtureWorkbench, transportOverride: transport, credentials: identity,
                  deviceScope: fixtureWorkbench ? PadWorkspaceDeviceScope(defaults: defaults) : nil, defaults: defaults)
        self.endpoint = endpoint
        serverID = identity.serverId
        restoringConnection = fixtureRestoring
        if fixtureRestoring, let scope = Self.lanScope(identity) {
            restoredInventory = (serverID, scope)
        } else {
            connected = true
        }
    }
    #endif

    /// One monitor for the shell lifetime. No timer, inventory polling, or message observation.
    func monitorNetwork() async {
        let monitor = NWPathMonitor()
        let paths = AsyncStream<NetworkPath>(bufferingPolicy: .bufferingNewest(1)) { continuation in
            monitor.pathUpdateHandler = { path in
                let interfaces = [NWInterface.InterfaceType.wifi, .cellular, .wiredEthernet, .other]
                    .filter { path.usesInterfaceType($0) }.map { String(describing: $0) }.joined(separator: ",")
                continuation.yield(NetworkPath(available: path.status == .satisfied, interfaces: interfaces))
            }
            continuation.onTermination = { _ in monitor.cancel() }
            monitor.start(queue: DispatchQueue(label: "com.corptie.mobile.network-path"))
        }
        defer { monitor.cancel(); networkRecoveryTask?.cancel(); networkRecoveryTask = nil }
        for await path in paths {
            if Task.isCancelled { return }
            applyNetworkPath(path)
        }
    }

    func applyNetworkPath(_ path: NetworkPath) {
        let previous = lastNetworkPath
        guard path != previous else { return }
        Self.recoveryLog.info("Network path changed: available=\(path.available) interfaces=\(path.interfaces, privacy: .public)")
        lastNetworkPath = path
        networkAvailable = path.available
        if previous?.available == false && path.available { renewCloudOnUse() }
        guard connected, recoveryBlockedMessage == nil else { return }
        if previous == nil && path.available && usesCloudRoute != path.isLocalCandidate { return }
        // Additional interfaces can change without changing the route we are testing.
        if previous?.available == path.available, previous?.isLocalCandidate == path.isLocalCandidate,
           networkRecoveryTask != nil { return }
        networkRecoveryTask?.cancel(); networkRecoveryTask = nil
        if !path.available {
            guard previous?.available != false else { return }
            // Pause the subscription and writes. A brief gap need not destroy a live relay.
            streamInterrupted = true
            lastRealtimePulseAt = nil
            recoveryRevision += 1
            return
        }
        // A transient offline report doesn't tell us which route will come back.
        if (previous?.available == false || previous?.isLocalCandidate != path.isLocalCandidate),
           usesCloudRoute != path.isLocalCandidate {
            switchingRoute?.task.cancel(); switchingRoute = nil
        }
        schedulePathRecovery(path, debounce: previous?.available != false)
    }

    // Two missed 10 s heartbeats warrant checking the subscription on resume.
    private var hasRecentRealtimePulse: Bool {
        guard !streamInterrupted, let lastRealtimePulseAt else { return false }
        return lastRealtimePulseAt.duration(to: .now) < .seconds(20)
    }

    @ObservationIgnored private var nextCloudRenewalAttempt = ContinuousClock.now

    // A foreground transition or real use of an already open tunnel may not
    // issue any Cloud HTTP requests. Heartbeats never enter this path.
    private func renewCloudOnUse() {
        guard !additionalHost, !signingOutCloud, !cloudNeedsLogin, networkAvailable,
              let saved = cloudCredential, saved.tokens.isNearExpiry || cloudCredentialNeedsSave,
              cloudTokenRefreshTask == nil, nextCloudRenewalAttempt <= .now else { return }
        nextCloudRenewalAttempt = .now.advanced(by: .seconds(30))
        let generation = cloudAuthGeneration
        Task { [weak self] in
            guard let self, self.cloudAuthGeneration == generation,
                  (try? await self.validCloudCredential(Self.cloudConfiguration())) != nil,
                  self.cloudAuthGeneration == generation else { return }
            if self.cloudAccountNeedsRecovery && self.accountDirectory == .ready {
                self.cloudAccountState = .authenticated
            }
        }
    }

    func recoverOnForeground() {
        renewCloudOnUse()
        guard connected, networkAvailable, recoveryBlockedMessage == nil, cloudRecoveryTask == nil,
              networkRecoveryTask == nil, !hasRecentRealtimePulse else { return }
        schedulePathRecovery(nil, debounce: false)
    }

    private func schedulePathRecovery(_ path: NetworkPath?, debounce: Bool) {
        let generation = connectionGeneration, started = ContinuousClock.now
        networkRecoveryTask = Task { [weak self] in
            if debounce {
                do { try await Task.sleep(for: .milliseconds(250)) } catch { return }
            }
            guard let self else { return }
            defer { if !Task.isCancelled { self.networkRecoveryTask = nil } }
            @MainActor func current() -> Bool {
                !Task.isCancelled && self.connected && self.networkAvailable && self.recoveryBlockedMessage == nil
                    && generation == self.connectionGeneration
            }
            guard current() else { return }
            if let path, self.usesCloudRoute == path.isLocalCandidate, await self.tryAlternateRoute() { return }
            guard current() else { return }
            if let pulse = self.lastRealtimePulseAt, pulse >= started, self.hasRecentRealtimePulse { return }

            if let target = self.cloudTargetMacID, let client = self.cloudClient, let transport = self.cachedTransport {
                do {
                    // Use this exact relay. transport() could silently open a replacement.
                    try await self.verifyRelay(transport, target: target, timeout: 2)
                    guard current(), self.cloudClient === client else { return }
                    if self.hasRecentRealtimePulse { return }
                } catch {
                    guard current(), self.cloudClient === client else { return }
                    if self.stopRecoveryForUpdate(error) || self.stopRecoveryIfUnauthorized(error) {
                        self.invalidateRealtimeTransport()
                        self.recoveryRevision += 1
                        return
                    }
                    if let pulse = self.lastRealtimePulseAt, pulse >= started, self.hasRecentRealtimePulse { return }
                    self.streamInterrupted = true
                    self.requestRealtimeRecovery()
                    return
                }
            }
            // Reopen only the subscription. transport() joins any existing channel recovery.
            self.recoveryRevision += 1
        }
    }

    private func storedTarget(for saved: DeviceCredentials) -> CloudDevice? {
        guard canSelectCloudHost, let owner = cloudCurrentDeviceID,
              let entry = routePreferences.links(for: owner)[PadWorkspaceDevice.key(saved.serverId)],
              entry.certificate == saved.certificate, !entry.certificate.isEmpty,
              !removedCloudDeviceIDs.contains(entry.registration) else { return nil }
        return availableCloudHosts.first { $0.id == entry.registration }
    }

    private func handleRouteFailure(_ error: Error) {
        // A rejected candidate cannot revoke the original pairing.
        if let update = error as? ClientUpdateRequired {
            if update.feature == nil { alternateRouteIssue = update.message }
        } else if case CredentialVaultError.invalidIdentity = error {
            alternateRouteIssue = PadL10n("主机身份不匹配，请在设备管理中核对连接。")
        } else if (error as? ClientServiceFailure)?.code == "DEVICE_IDENTITY_CONFLICT" {
            alternateRouteIssue = PadL10n("当前配对和 Cloud 登记不匹配，请在设备管理中核对。")
        } else if Self.isAuthorizationFailure(error) {
            alternateRouteIssue = PadL10n("请重新登录 Cloud 后重试。")
        }
    }

    /// One candidate per target. The existing transport stays live until the
    /// identity probe succeeds. Subscriptions restart only after committing.
    func tryAlternateRoute() async -> Bool {
        guard !Task.isCancelled, !additionalHost, connected, !busy, !manuallyDisconnected, networkAvailable,
              recoveryBlockedMessage == nil, alternateRouteIssue == nil, let saved = credentials,
              let target = storedTarget(for: saved) else { return false }
        let generation = connectionGeneration, auth = cloudAuthGeneration
        // A committed route can still be closing the previous relay. Only share
        // a probe that started from the same connection.
        if let switchingRoute, switchingRoute.generation == generation {
            if switchingRoute.target == target.id { return await switchingRoute.task.value }
            switchingRoute.task.cancel()
        }
        let toLAN = usesCloudRoute
        if toLAN, let path = lastNetworkPath, path.interfaces == "cellular" { return false }
        let task = Task { @MainActor in
            do {
                try Task.checkCancellation()
                if toLAN {
                    try await self.resumeLocalRoute(saved, target: target.id, generation: generation, auth: auth)
                } else {
                    try await self.connectCloudImpl(to: target, continuing: saved)
                }
                return true
            } catch {
                // A rejected local probe must not invalidate a healthy cloud session.
                if !Task.isCancelled, self.connectionGeneration == generation, auth == self.cloudAuthGeneration {
                    if toLAN { self.lanRouteUnreachable = Self.isRouteUnavailable(error) }
                    else { self.handleRouteFailure(error) }
                }
                return false
            }
        }
        switchingRoute = (generation, target.id, task)
        let result = await task.value
        if switchingRoute?.task == task { switchingRoute = nil }
        return result
    }

    private static func validateCloudGrant(_ initial: DeviceCredentials) throws {
        guard let validated = initial.cloudValidatedAt, let uptime = initial.cloudValidationUptime else {
            throw CloudOfflineLANDenial.invalidWindow
        }
        let issued = Date(timeIntervalSince1970: validated / 1000)
        let expiry = Date(timeIntervalSince1970: initial.refreshExpiresAt / 1000)
        let policy = try CloudOfflineLANPolicy(validatedAt: issued, validationUptime: uptime, validUntil: expiry)
        try policy.authorize(now: Date(), systemUptime: ProcessInfo.processInfo.systemUptime,
                             grantIssuedAt: issued, grantExpiresAt: expiry, isKnownRevoked: false)
    }

    private func resumeLocalRoute(_ initial: DeviceCredentials, target: UUID, generation: UUID, auth: UUID) async throws {
        guard cloudTargetMacID == target, let endpoint else { throw CancellationError() }
        try Self.validateCloudGrant(initial)
        var saved = initial
        if saved.accessExpiresAt <= Date().timeIntervalSince1970 * 1000 + 30_000 {
            saved = try await refreshLANCredentials(saved, endpoint: endpoint)
        }
        let candidate = try makeLANTransport(saved, endpoint: endpoint)
        let identity = try await verifyLANIdentity(candidate, credentials: saved, attempt: UUID())
        try Task.checkCancellation()
        guard connectionGeneration == generation, cloudAuthGeneration == auth,
              identity.cloudHostID == nil || identity.cloudHostID == target,
              connected, networkAvailable, recoveryBlockedMessage == nil,
              storedTarget(for: saved)?.id == target else { throw CancellationError() }
        let previous = cloudClient
        connectionGeneration = UUID()
        cloudRecoveryTask?.cancel(); cloudRecoveryTask = nil
        cloudClient = nil; cloudTargetMacID = nil
        connectedCloudMacID = nil; connectedCloudMacName = nil
        credentials = saved
        cachedTransport = candidate; cachedToken = saved.accessToken
        lanRouteUnreachable = false
        remember(endpoint)
        recoveryRevision += 1
        if let previous { await previous.close() }
    }

    func requestRealtimeRecovery() {
        guard connected else { return }
        // A revoked/expired credential must not be retried on every network event.
        guard recoveryBlockedMessage == nil else { return }
        invalidateRealtimeTransport()
        recoveryRevision += 1
        Self.recoveryLog.info("Recovery requested: revision=\(self.recoveryRevision, privacy: .public)")
    }

    func retryRealtimeRecovery() {
        recoveryBlockedMessage = nil
        alternateRouteIssue = nil
        requestRealtimeRecovery()
    }

    func invalidateRealtimeTransport() {
        Self.recoveryLog.info("Transport invalidated: generation=\(self.connectionGeneration, privacy: .public) hadCloudClient=\(self.cloudClient != nil) recovering=\(self.cloudRecoveryTask != nil)")
        connectionGeneration = UUID()
        networkRecoveryTask?.cancel(); networkRecoveryTask = nil
        switchingRoute?.task.cancel(); switchingRoute = nil
        cloudRecoveryTask?.cancel(); cloudRecoveryTask = nil
        let previous = cloudClient
        cloudClient = nil
        cachedTransport = nil; cachedToken = nil
        if let previous { Task { await previous.close() } }
    }

    /// An SSE endpoint can fail independently of the shared encrypted channel.
    /// Preserve healthy channels; repeated transport stalls may force replacement.
    func invalidateFailedRealtimeTransport(force: Bool = false) async -> Bool {
        guard let client = cloudClient else { return false }
        let generation = connectionGeneration
        let usable = await client.isUsable()
        guard (force || !usable), generation == connectionGeneration else { return false }
        invalidateRealtimeTransport()
        return true
    }

    private static func isAuthorizationFailure(_ error: Error) -> Bool {
        let denied: Bool
        if let failure = error as? ClientServiceFailure {
            denied = failure.statusCode == 401 || failure.statusCode == 403
        } else if let failure = error as? ClientConnectionError {
            denied = failure == .httpStatus(401) || failure == .httpStatus(403) || failure == .invalidCredential
        } else if let failure = error as? DevicePairingFailure {
            denied = ["INVALID_CREDENTIAL", "DEVICE_REVOKED"].contains(failure.code)
        } else if error as? CloudOAuthRefreshError == .invalidGrant {
            denied = true
        } else { denied = false }
        return denied
    }

    func stopRecoveryForUpdate(_ error: Error) -> Bool {
        guard let update = error as? ClientUpdateRequired, update.feature == nil else { return false }
        recoveryBlockedMessage = update.message
        return true
    }

    func stopRecoveryIfUnauthorized(_ error: Error) -> Bool {
        let denied = Self.isAuthorizationFailure(error)
        if denied {
            if let scope = inventoryScope { purgeInventory(scope) }
            recoveryBlockedMessage = "连接授权已失效，请在设置中重新登录或配对。"
        }
        let code = ConnectionDiagnostic.failure(error)
        Self.recoveryLog.info("Recovery failure: category=\(code, privacy: .public), authorization=\(denied, privacy: .public)")
        return denied
    }

    func connectionStatusNotice(reconnectFailed: Bool) -> String? {
        if !connected && !additionalHost {
            if targetUpdate != nil { return targetNotice }
            if let cloudUpdate { return cloudUpdate.message }
        }
        // A focused project can have its own .current route on a secondary host.
        guard connected, !additionalHost else { return nil }
        if !networkAvailable { return "网络不可用" }
        if let recoveryBlockedMessage { return recoveryBlockedMessage }
        guard reconnectFailed else { return nil }
        if let alternateRouteIssue { return alternateRouteIssue }
        return "主机连接失败，正在自动重试。"
    }

    // The directory lists available routes. Only the selected workspace has a live subscription.
    func relayStatus(for device: PadWorkspaceDevice, via gateway: PadConnection,
                     workspace: PadWorkspace) -> PadDeviceStatus? {
        guard let host = relayHost, host.canOperate, let grant = device.relayGrant,
              host.sameRoute(as: grant), relayGateway === gateway,
              relayScope == gateway.automationNotificationScope else { return nil }
        guard gateway.connected, gateway.networkAvailable, networkAvailable else {
            return (PadL10n("已离线"), .offline)
        }
        if gateway.recoveryBlockedMessage != nil || recoveryBlockedMessage != nil {
            return (PadL10n("授权已失效"), .offline)
        }
        if workspace.realtimeReconnectFailed {
            return (PadL10n("暂时无法连接"), .offline)
        }
        return deviceStatus(in: workspace)
    }

    func deviceStatus(in workspace: PadWorkspace) -> PadDeviceStatus {
        let status = PadServerConnectionStatus.resolve(hasPairing: connected,
            realtimeConnected: workspace.realtimeConnected, hasInterrupted: workspace.realtimePausedAt != nil,
            reconnectFailed: workspace.realtimeReconnectFailed)
        switch status {
        case .connected: return (PadL10n("已连接"), .online)
        case .connecting: return (PadL10n("正在连接"), .connecting)
        case .streamInterrupted:
            return networkAvailable ? (PadL10n("正在重连"), .connecting) : (PadL10n("已离线"), .offline)
        case .disconnected: return (PadL10n("已断开"), nil)
        }
    }

    func remoteDeviceIssue(reconnectFailed: Bool, loading: Bool, directoryOnly: Bool, failure: String?) -> String? {
        guard additionalHost, !loading, networkAvailable else { return nil }
        // A directory grant intentionally has no realtime connection.
        if directoryOnly || !connected {
            guard let failure else { return nil }
            return failure.isEmpty ? PadL10n("暂时无法连接") : PadL10n(failure)
        }
        if let recoveryBlockedMessage { return PadL10n(recoveryBlockedMessage) }
        guard reconnectFailed else { return nil }
        return alternateRouteIssue ?? PadL10n("设备连接失败，正在自动重试。")
    }

    nonisolated static func recoveryDelay(failures: Int, jitter: Double = 1) -> Duration {
        .seconds(min(15, Double(1 << min(max(0, failures - 1), 4)) * jitter))
    }

    static func cloudConfiguration() throws -> CloudOAuthConfiguration {
        #if DEBUG
        let override = ProcessInfo.processInfo.environment["CORPTIE_CLOUD_BASE_URL"]
        #else
        let override: String? = nil
        #endif
        return try CorptieCloudService.nativeOAuth(clientID: "corptie-ios", developmentBaseURL: override)
    }

    func perform(independent: Bool = false, _ operation: () async throws -> Void) async {
        guard independent || !busy else { return }
        if !independent { busy = true }
        notice = ""
        defer { if !independent { busy = false } }
        do { try await operation() }
        catch is CancellationError { }
        catch { notice = Self.explain(error) }
    }

    static func explain(_ error: Error) -> String {
        if let update = error as? ClientUpdateRequired { return update.message }
        ClientFailureDiagnostics.log(error, operation: "PadConnection.explain")
        if let error = error as? DevicePairingFailure {
            switch error.code {
            case "PAIRING_DENIED": return "Mac 已拒绝此设备。请核对设备后重新扫码。"
            case "PAIRING_EXPIRED": return "配对已过期，请重新扫描 Mac 上的二维码。"
            case "PAIRING_NOT_APPROVED": return "等待主机批准设备…"
            case "INVALID_CREDENTIAL": return "设备凭据无效或已被撤销，请重新扫码配对。"
            case "DEVICE_REVOKED": return "此设备已被 Mac 撤销，请重新扫码配对。"
            default: return "配对信息已失效，请重新扫码。"
            }
        }
        if let error = error as? ClientServiceFailure {
            switch error.code {
            case "INVALID_MESSAGE": return "消息未发送：内容不符合后端要求；当前后端可能尚未支持此斜杠命令。"
            case "INVALID_COMMAND": return "请求格式不正确，未执行。"
            case "INVALID_COMMAND_ARGUMENTS": return "命令参数不正确，未执行。请查看该命令的用法。"
            case "INVALID_ENTITY_NAME": return EntityTitlePolicy.guidance + "草稿已保留。"
            case "TASK_OUTSIDE_PROJECT", "TASK_OUTSIDE_WORK", "SOURCE_SESSION_CHANGED": return "来源会话与项目不匹配，请关闭表单后重新打开。草稿已保留。"
            case "AGENT_NOT_ASSIGNABLE", "AGENT_NOT_FOUND": return "此 BOT 已不可用，请重新选择。"
            case "SOURCE_SESSION_NOT_FOUND": return "来源会话尚未就绪，请先在 Mac 上恢复该会话。草稿已保留。"
            case "PROVIDER_CAPABILITY_UNAVAILABLE": return "所选 Provider 不支持创建此工作会话，请选择其他可用 Provider。"
            case "PROVIDER_COMMAND_UNSUPPORTED": return "当前会话不支持此命令。请使用 /help 查看可用命令。"
            case "COMMAND_CONFIRMATION_REQUIRED": return "此命令需要确认后才能执行，草稿已保留。"
            case "INVALID_IMAGES": return "图片格式或大小不符合要求，消息未发送。"
            case "INVALID_MENTIONS": return "引用信息不符合要求，消息未发送。"
            case "INVALID_SCHEDULE": return "定时发送参数无效，请检查时间和重复设置。"
            case "CAPABILITY_UNSUPPORTED": return "当前会话暂不支持此操作，未执行。"
            case "COMMAND_JOURNAL_FULL": return "后端请求记录已满，暂时无法接受新请求。"
            case "SESSION_NOT_AVAILABLE": return "无法打开这个会话。列表可能已过期，请刷新后重试。"
            case "ROUTE_NOT_AVAILABLE": return "Mac 端暂不支持这项功能，请更新并重启 Corptie。"
            case "INVALID_CREDENTIAL": return "设备凭据无效或已被撤销，请重新连接。"
            default: return "操作未完成（\(error.code)），请刷新后重试。"
            }
        }
        if let error = error as? ClientConnectionError {
            switch error {
            case .httpStatus(401): return "凭据无效或已过期，请重新连接；不要重复发送消息。"
            case .httpStatus(403): return "Mac 拒绝了这项操作，请刷新状态后重试。"
            case .httpStatus(404): return "请求的内容暂时不可用，请刷新后重试。"
            case .httpStatus(409): return "会话状态或请求发生冲突。请刷新并核对命令回执。"
            default: break
            }
        }
        if error is CloudOfflineLANDenial {
            return "离线局域网授权已过期或设备时间不可信；请恢复联网后重新连接 Corptie Cloud。"
        }
        return "操作未完成。请检查 HTTPS 地址、证书信任、局域网权限和 Mac 后端状态。"
    }

    static func explainCloudSignIn(_ error: Error) -> String {
        if let update = error as? ClientUpdateRequired { return update.message }
        ClientFailureDiagnostics.log(error, operation: "PadConnection.explainCloudSignIn")
        if CloudDeviceManagement.loginExpired(error) {
            return "登录已失效，请重新登录。"
        }
        if error is CredentialVaultError || error is DecodingError {
            return "账号凭据暂时无法读取或保存。请解锁设备后重试；不会自动清除凭据。"
        }
        if error is URLError { return "Cloud 暂时无法连接，请检查网络后重试；保存的账号凭据不会被清除。" }
        if let error = error as? CloudOAuthError {
            switch error {
            case .invalidConfiguration: return "Cloud 登录配置无效，请更新应用后重试。"
            case .invalidCallback: return "Cloud 没有返回有效的授权结果，请重新登录。"
            case .stateMismatch: return "登录状态校验失败，请重新登录。"
            case .authorizationDenied: return "Cloud 授权未完成，请确认账号已验证后重试。"
            case .invalidTokenResponse: return "Cloud 返回的凭据格式无效，已保留本机登录信息。"
            case .signingUnavailable: return "暂时无法访问设备密钥，请解锁设备后重试。"
            }
        }
        if let error = error as? ClientConnectionError,
           case .httpStatus(let status) = error {
            if status == 401 || status == 403 { return "Cloud 暂时无法确认授权（\(status)），已保留本机登录信息。" }
            return "Cloud 请求失败（HTTP \(status)），请稍后重试。"
        }
        return "Cloud 登录后续步骤失败。请检查网络后重试；若仍失败，请联系开发者。"
    }

    private func configuredEndpoint() throws -> BackendEndpoint {
        guard let url = URL(string: address.trimmingCharacters(in: .whitespacesAndNewlines)),
              url.scheme == "https", !serverID.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw ClientConnectionError.invalidResponse
        }
        return try BackendEndpoint(url)
    }

    private func bindDeviceKey(_ transport: BackendTransport, server: String, device: String,
                               matching previous: String? = nil) async throws {
        let proof: [String: String]
        if let lanAuthDependencies {
            proof = try await lanAuthDependencies.bindingProof(server, device)
        } else {
            proof = try await vault.deviceProof(serverId: server, purpose: "bind", challenge: device)
        }
        let icon = try await ClientDeviceConnectionAPI(transport: transport).bindDeviceKey(proof: proof, matching: previous)
        pairedHosts.updateIcon(icon, for: server)
    }

    #if canImport(UIKit)
    func requestPairing() async {
        if additionalHost, pairedHosts.addresses[serverID] != nil {
            notice = "这台主机已配对。"
            return
        }
        await perform {
            let endpoint = try configuredEndpoint()
            if let saved = try await loadLANCredentials(endpoint, serverID: serverID),
               let pin = saved.certificate, pin == pairingCertificate {
                let transport = try makeLANTransport(saved, endpoint: endpoint)
                do {
                    try await bindDeviceKey(transport, server: saved.serverId, device: saved.deviceId)
                } catch where Self.lanCredentialRejected(error) {
                    // A revoked LAN credential must not prevent a fresh pairing claim.
                }
            }
            let proof = try await vault.deviceProof(serverId: serverID, purpose: "pair", challenge: pairingID)
            claim = try await DevicePairingClient(endpoint: endpoint, certificate: pairingCertificate).claim(pairingId: pairingID, pairingSecret: secret, name: String(UIDevice.current.name.prefix(80)), deviceProof: proof)
            self.endpoint = endpoint
            secret = ""
            notice = ""
        }
    }
    #endif

    /// Validate atomically before replacing any manual pairing state or networking.
    func applyPairingCode(_ payload: String) throws {
        guard !busy, !connected, claim == nil else { throw ClientConnectionError.invalidResponse }
        let code = try DevicePairingCode.decode(payload)
        beginPairing()
        address = code.address; serverID = code.serverId
        pairingID = code.pairingId; secret = code.pairingSecret
        pairingCertificate = code.certificate
        notice = "已识别主机，正在申请配对。"
    }

    private func beginPairing() {
        if pairingOrigin == nil { pairingOrigin = (address, serverID, hasSavedPairing) }
        hasSavedPairing = false
    }

    func applyManualPairing(_ form: PadManualPairing) throws {
        let address = form.address.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !busy, !connected, claim == nil, form.isComplete,
              let url = URL(string: address), url.scheme == "https" else {
            throw ClientConnectionError.invalidResponse
        }
        let endpoint = try BackendEndpoint(url)
        beginPairing()
        self.address = endpoint.baseURL.absoluteString
        serverID = form.serverID.trimmingCharacters(in: .whitespacesAndNewlines)
        pairingID = form.pairingID.trimmingCharacters(in: .whitespacesAndNewlines)
        secret = form.secret.trimmingCharacters(in: .whitespacesAndNewlines)
        pairingCertificate = nil
    }

    func cancelPairing() {
        guard !connected, !busy, let origin = pairingOrigin else { return }
        address = origin.address
        serverID = origin.server
        hasSavedPairing = origin.saved
        pairingOrigin = nil
        claim = nil
        endpoint = nil
        pairingID = ""
        secret = ""
        pairingCertificate = nil
        notice = ""
    }

    func waitForApproval() async {
        guard let pending = claim, let endpoint else { return }
        while !Task.isCancelled && claim?.pairingId == pending.pairingId && !connected {
            do {
                try await Task.sleep(for: .seconds(2))
                guard !Task.isCancelled, claim?.pairingId == pending.pairingId, !connected else { return }
                guard !busy else { continue }
                guard pending.expiresAt > Date().timeIntervalSince1970 * 1000 else {
                    notice = "配对已过期，请重新扫码。"; claim = nil; return
                }
                busy = true
                defer { busy = false }
                let generation = connectionGeneration
                let issued = try await vault.exchangeAndStore(claim: pending, endpoint: endpoint,
                    expectedServerId: serverID, certificate: pairingCertificate)
                guard generation == connectionGeneration, claim?.pairingId == pending.pairingId, !Task.isCancelled else { return }
                credentials = issued
                hasSavedPairing = true
                remember(endpoint)
                claim = nil; connected = true
                setConnectionIntent(.automatic)
                await discoverCloudRoute()
                return
            } catch is CancellationError { return }
            catch let error as DevicePairingFailure where error.code == "PAIRING_NOT_APPROVED" {
                continue
            } catch {
                notice = Self.explain(error)
                if let error = error as? DevicePairingFailure,
                   ["PAIRING_DENIED", "PAIRING_EXPIRED", "PAIRING_INVALID"].contains(error.code) { claim = nil }
                return
            }
        }
    }

    /// Run once per app launch, so an explicit disconnect stays disconnected.
    func restoreLastConnection() async {
        guard !attemptedStartupConnection else { return }
        attemptedStartupConnection = true
        defer { restoringConnection = false }
        await restoreCloudConnection()
        if connected { return }
        if !connected, failedCloudTarget?.usesWorkspaceRelay == true { scheduleStartupRetry(); return }
        guard !connected, !address.isEmpty, !serverID.isEmpty else { return }
        if paused() { await connectAccountHosts(); return }
        if defaults.string(forKey: "connectionMode") != "cloud" {
            await reconnect(automatic: true)
            if !connected { await connectAccountHosts() }
        } else if cloudAccountNeedsRecovery, let owner = cloudCurrentDeviceID,
                  let id = defaults.string(forKey: "cloudHostID").flatMap(UUID.init(uuidString:)),
                  routePreferences.links(for: owner)[PadWorkspaceDevice.key(serverID)]?.registration == id {
            await reconnect(automatic: true, localOnly: true)
        }
        if !connected && canSelectCloudHost && failedCloudTarget == nil { await connectAccountHosts() }
        scheduleStartupRetry()
    }

    private func scheduleStartupRetry() {
        guard !connected, !manuallyDisconnected, startupRetry == nil, targetUpdate == nil, recoveryBlockedMessage == nil, alternateRouteIssue == nil,
              lanRouteUnreachable || failedCloudTarget != nil else { return }
        let expected = serverID
        startupRetry = Task { [weak self] in
            defer { if !Task.isCancelled { self?.startupRetry = nil } }
            var failures = 0
            while !Task.isCancelled {
                failures += 1
                do { try await Task.sleep(for: Self.recoveryDelay(failures: failures)) } catch { return }
                guard let self, self.serverID == expected, !self.connected, !self.paused(),
                      !self.signingOutCloud, self.targetUpdate == nil, self.recoveryBlockedMessage == nil, self.alternateRouteIssue == nil else { return }
                guard !self.busy, self.networkAvailable else { continue }
                if let mac = self.failedCloudTarget, self.canSelectCloudHost, (self.savedLinkID == mac.id || mac.usesWorkspaceRelay) {
                    _ = await self.connectTarget(to: mac)
                } else if self.lanRouteUnreachable {
                    await self.reconnect(automatic: true)
                } else { return }
            }
        }
    }

    /// Bound reachability failures before requesting an authorization or sending credentials.
    func prepareCloudSignIn(session: URLSession? = nil) async throws -> CloudOAuthConfiguration {
        guard !cloudSignInPreparing else { throw CancellationError() }
        cloudSignInPreparing = true
        let started = ContinuousClock.now
        defer {
            cloudSignInPreparing = false
            let elapsed = String(describing: started.duration(to: .now))
            Self.recoveryLog.info("Cloud login probe completed: duration=\(elapsed, privacy: .public)")
        }
        let configuration = try Self.cloudConfiguration()
        try await configuration.probeHealth(session: session)
        Self.recoveryLog.info("Cloud login probe succeeded")
        return configuration
    }

    func signInCloud(email: String, password: String, deviceName: String) async throws {
        guard !busy, !cloudSignInPreparing, cloudAccountState != .restoring else { throw CloudEmailError.busy }
        busy = true
        cloudNotice = ""
        defer { busy = false }
        let generation = cloudAuthGeneration
        let configuration = try await prepareCloudSignIn()
        try Task.checkCancellation()
        guard generation == cloudAuthGeneration else { throw CancellationError() }
        let tokens = try await CloudOAuthTokenClient(configuration: configuration)
            .signIn(email: email, password: password)
        try Task.checkCancellation()
        let saved = cloudCredential == nil ? try await loadCloudCredential(configuration) : cloudCredential
        guard generation == cloudAuthGeneration else { throw CancellationError() }
        let client = try CloudDeviceClient(endpoint: configuration.endpoint, accessToken: tokens.accessToken)
        let subject = try await client.accountProfile().id
        let remembered = try await cloudVault.identity(configuration: configuration, subject: subject)
        guard generation == cloudAuthGeneration else { throw CancellationError() }
        let identity = try await CloudDeviceIdentity.forSignIn(
            kind: .mobile, displayName: deviceName, previous: saved?.identity,
            remembered: remembered, client: client
        )
        let credential = CloudCredential(tokens: tokens, identity: identity)
        guard generation == cloudAuthGeneration else { throw CancellationError() }
        resetCloudAuthGeneration()
        try await cloudVault.remember(identity, configuration: configuration, subject: subject)
        try await cloudVault.save(credential, configuration: configuration)
        let priorTarget = cloudTargetMacID
        disconnectProfile()
        // An authenticated relay channel belongs to its previous identity.
        if priorTarget != nil { invalidateRealtimeTransport() }
        cloudCredential = credential
        cloudCredentialNeedsSave = false
        cloudAccountState = .authenticated
        if !connected { defaults.set("cloud", forKey: "connectionMode") }
        // Once installed, a directory/host failure belongs to the account or device UI.
        do {
            guard try await registerCloudDeviceAndRefresh(credential, configuration: configuration) else { return }
            if let priorTarget {
                guard let mac = availableCloudHosts.first(where: { $0.id == priorTarget }) else {
                    retireCloudMac(priorTarget)
                    await connectAccountHosts()
                    return
                }
                _ = await connectTarget(to: mac)
                return
            }
            if connected { await discoverCloudRoute() }
            else { await connectAccountHosts() }
        } catch {
            if !cloudAccountNeedsRecovery && !cloudNeedsLogin { cloudNotice = Self.explainCloudSignIn(error) }
        }
    }

    @discardableResult
    func connectCloud(to mac: CloudDevice) async -> Bool {
        guard canSelectCloudHost, availableCloudHosts.contains(where: { $0.id == mac.id }) else { return false }
        return await performCloud {
            guard await connectTarget(to: mac) else { return false }
            cloudNotice = String(format: PadL10n("已连接 %@。"), mac.displayName)
            return true
        }
    }

    /// Verify the explicitly chosen directory entry without switching the workspace
    /// or asking the Mac to rotate any LAN credentials.
    func associateCloudMac(_ mac: CloudDevice) async -> Bool {
        guard mac.isAccountHost, canSelectCloudHost, connected, !usesCloudRoute, let saved = credentials,
              availableCloudHosts.contains(where: { $0.id == mac.id }) else { return false }
        return await performCloud {
            do {
                try await connectCloudImpl(to: mac, continuing: saved, linkOnly: true)
                return true
            } catch is CancellationError { return false }
            catch {
                cloudNotice = PadL10n("无法确认是同一台主机。请核对设备和登录账号。")
                return false
            }
        }
    }

    private func connectTarget(to mac: CloudDevice) async -> Bool {
        if targetUpdate != nil { targetUpdate = nil; alternateRouteIssue = nil }
        let auth = cloudAuthGeneration
        let transport = connectionGeneration
        do {
            let current = connected && linkedCloudMacID == mac.id ? credentials : nil
            try await connectCloudImpl(to: mac, continuing: current)
            guard auth == cloudAuthGeneration, connectedThroughCloud, connectedCloudMacID == mac.id else { return false }
            failedCloudTarget = nil
            return true
        } catch {
            guard transport == connectionGeneration, cloudAccountState == .authenticated else { return false }
            if !connected { handleRouteFailure(error) }
            handleCloudFailure(error, stage: .target(mac), generation: auth)
            return false
        }
    }

    func reconnectCloudTransportIfNeeded() async {
        guard connectedThroughCloud, !busy, let macID = connectedCloudMacID,
              let mac = cloudDevices.first(where: { $0.id == macID && $0.revokedAt == nil }) else { return }
        busy = true
        defer { busy = false }
        // Realtime recovery owns transient interruption feedback in the Work column.
        do {
            try await connectCloudImpl(to: mac)
            failedCloudTarget = nil
        } catch { return }
    }

    func refreshCloudDevices(reportSuccess: Bool = true) async {
        await performCloud {
            let configuration = try Self.cloudConfiguration()
            let credential = try await validCloudCredential(configuration)
            guard try await registerCloudDeviceAndRefresh(credential, configuration: configuration) else { return false }
            if connected && !usesCloudRoute { await discoverCloudRoute() }
            else if !connected { await connectAccountHosts() }
            if reportSuccess {
                cloudNotice = availableCloudHosts.isEmpty ? PadL10n("还没有可连接的主机。") : PadL10n("设备列表已更新。")
            }
            return true
        }
    }

    @discardableResult
    private func performCloud(_ operation: () async throws -> Bool) async -> Bool {
        guard !busy else { return false }
        busy = true
        cloudNotice = ""
        defer { busy = false }
        do {
            return try await operation()
        } catch is CancellationError {
            return false
        } catch {
            // Directory and transport failures have already been handled at their source.
            if !cloudAccountNeedsRecovery && !cloudNeedsLogin { cloudNotice = Self.explainCloudSignIn(error) }
            return false
        }
    }

    func revokeCloudDevice(_ device: CloudDevice) async {
        guard !busy else { cloudNotice = "连接操作正在进行，请稍后再次移除设备。"; return }
        guard !AccountProfileStore.shared.requiresProfileLogin, device.revokedAt == nil,
              cloudDevices.contains(where: { $0.id == device.id && $0.revokedAt == nil }),
              device.id != cloudCurrentDeviceID else { return }
        let generation = cloudAuthGeneration
        busy = true
        cloudNotice = ""
        defer { busy = false }
        do {
            let configuration = try Self.cloudConfiguration()
            let credential = try await validCloudCredential(configuration)
            guard generation == cloudAuthGeneration else { return }
            let client = try cloudAPI(configuration, credential.tokens.accessToken)
            let receipt = try await client.revoke(device.id)
            guard generation == cloudAuthGeneration else { return }
            try CloudDeviceManagement.validateRevocation(receipt, requestedID: device.id)
            removedCloudDeviceIDs.insert(device.id)
            retireCloudMac(device.id)
            cloudDevices.removeAll { $0.id == device.id }
            cloudNotice = "已移除 \(device.displayName) 的 Cloud 访问。"
            guard accountDirectory != .registrationRequiresLogin else { return }
            // A failed refresh must not turn a confirmed revocation into a failure.
            do {
                let refreshed = try await client.list()
                guard generation == cloudAuthGeneration else { return }
                accountDirectory = .ready
                cloudDevices = refreshed.filter { !removedCloudDeviceIDs.contains($0.id) }
            } catch {
                guard generation == cloudAuthGeneration else { return }
                accountDirectory = .unavailable
                cloudNotice = "设备已移除；设备列表暂未刷新，请稍后刷新核对。"
            }
        } catch is CancellationError {
        } catch {
            guard generation == cloudAuthGeneration else { return }
            if CloudDeviceManagement.loginExpired(error) {
                recordCloudAuthFailure(ClientConnectionError.invalidCredential)
            }
            cloudNotice = CloudDeviceManagement.failureMessage(error)
        }
    }

    private func retireCloudMac(_ macID: UUID) {
        if let owner = cloudCurrentDeviceID { purgeInventory(Self.cloudScope(owner, macID)) }
        let active = cloudPrincipalMacID == macID || connectedCloudMacID == macID
        if let owner = cloudCurrentDeviceID { routePreferences.forget(registration: macID, owner: owner) }
        if hostLink?.registrationID == macID { hostLink = nil }
        if preferredRegistrationID == macID { preferredRegistrationID = nil }
        if failedCloudTarget?.id == macID { failedCloudTarget = nil }
        pairedMacIDs = pairedMacIDs.filter { $0.value != macID }
        if defaults.string(forKey: "cloudHostID").flatMap(UUID.init(uuidString:)) == macID {
            defaults.removeObject(forKey: "cloudHostID")
        }
        guard active else { return }
        defaults.removeObject(forKey: "connectionMode")
        connected = false
        sharedHosts = []
        pageBinding.retire()
        invalidateRealtimeTransport()
        cloudTargetMacID = nil
        connectedCloudMacID = nil
        connectedCloudMacName = nil
        recoveryBlockedMessage = nil
        for entry in lanRefreshTasks.values { entry.task.cancel() }
        lanRefreshTasks.removeAll()
        credentials = nil
        endpoint = nil
        claim = nil
        recoveryRevision += 1
    }

    private func connectCloudImpl(to mac: CloudDevice, continuing saved: DeviceCredentials? = nil,
                                  linkOnly: Bool = false) async throws {
        guard accountDirectory != .registrationRequiresLogin else {
            cloudNotice = "请在“我的账号”中重新登录以登记本机。"
            throw CancellationError()
        }
        guard mac.isDesktopHost, mac.revokedAt == nil, !removedCloudDeviceIDs.contains(mac.id) else {
            throw ClientConnectionError.invalidResponse
        }
        let authGeneration = cloudAuthGeneration
        let expectedConnectionGeneration = connectionGeneration
        let configuration = try Self.cloudConfiguration()
        let credential = try await validCloudCredential(configuration)
        guard authGeneration == cloudAuthGeneration, expectedConnectionGeneration == connectionGeneration else {
            throw CancellationError()
        }
        let relay: CloudRelayHTTPClient
        if let relayFactory {
            relay = try await relayFactory(mac.id)
        } else {
            relay = try await CloudRelayHTTPClient.connect(to: mac, endpoint: configuration.endpoint, credential: credential)
        }
        do {
            let transport = relay.transport()
            let remoteServerID: String
            let pairing: (BackendEndpoint, DeviceCredentials)?
            let direct: ClientWorkspaceScope?
            if additionalHost || mac.usesWorkspaceRelay || (mac.hostOnline == true && !linkOnly && saved == nil && !hasSavedPairing) {
                guard !linkOnly, saved == nil else { throw CredentialVaultError.invalidIdentity }
                let scope = try await relay.workspaceIdentity(for: mac)
                remoteServerID = scope.hostID.uuidString.lowercased()
                direct = scope
                pairing = nil
            } else {
                direct = nil
                let api = ClientDeviceConnectionAPI(transport: transport)
                let peer = try await api.routeIdentity(timeout: 10)
                try Task.checkCancellation()
                guard expectedConnectionGeneration == connectionGeneration, authGeneration == cloudAuthGeneration,
                      !removedCloudDeviceIDs.contains(mac.id) else { throw CancellationError() }
                guard peer.cloudHostID == nil || peer.cloudHostID == mac.id else { throw CredentialVaultError.invalidIdentity }
                if let saved {
                    guard !saved.serverId.isEmpty, peer.serverId == saved.serverId,
                          let pin = saved.certificate, !pin.isEmpty, peer.hostCertificate == pin,
                          peer.cloudHostID == mac.id else { throw CredentialVaultError.invalidIdentity }
                    if peer.deviceId != saved.deviceId {
                        guard saved.cloudValidatedAt == nil else {
                            throw ClientServiceFailure(statusCode: 403, code: "DEVICE_IDENTITY_CONFLICT")
                        }
                        try await bindDeviceKey(transport, server: peer.serverId, device: peer.deviceId, matching: saved.deviceId)
                    }
                } else if let known = routePreferences.links(for: credential.identity.id).first(where: { $0.value.registration == mac.id }) {
                    guard known.key == PadWorkspaceDevice.key(peer.serverId),
                          peer.hostCertificate == nil || known.value.certificate == peer.hostCertificate else {
                        throw CredentialVaultError.invalidIdentity
                    }
                }
                try Task.checkCancellation()
                guard authGeneration == cloudAuthGeneration, expectedConnectionGeneration == connectionGeneration,
                      !removedCloudDeviceIDs.contains(mac.id) else { throw CancellationError() }
                if linkOnly {
                    guard let saved, connected, canSelectCloudHost, availableCloudHosts.contains(where: { $0.id == mac.id }) else {
                        throw CancellationError()
                    }
                    rememberLink(mac.id, credentials: saved)
                    alternateRouteIssue = nil
                    setConnectionIntent(.automatic)
                    await relay.close()
                    return
                }
                let lan: BackendEndpoint
                let value: DeviceCredentials
                if let saved, saved.cloudValidatedAt != nil, let current = endpoint,
                   saved.accessExpiresAt > Date().timeIntervalSince1970 * 1000 + 30_000,
                   (try? Self.validateCloudGrant(saved)) != nil {
                    // Returning to the same relay must not rotate a live LAN grant.
                    lan = current
                    value = saved
                } else {
                    let grant = try await api.offlineLANGrant()
                    try Task.checkCancellation()
                    guard authGeneration == cloudAuthGeneration, expectedConnectionGeneration == connectionGeneration,
                          !removedCloudDeviceIDs.contains(mac.id) else { throw CancellationError() }
                    guard let url = URL(string: grant.address), url.scheme == "https",
                          peer.serverId == grant.serverId, peer.deviceId == grant.deviceId,
                          !grant.certificate.isEmpty, saved == nil || saved?.certificate == grant.certificate,
                          peer.hostCertificate == nil || peer.hostCertificate == grant.certificate else {
                        throw CredentialVaultError.invalidIdentity
                    }
                    lan = try BackendEndpoint(url)
                    if saved == nil { try await bindDeviceKey(transport, server: grant.serverId, device: grant.deviceId) }
                    try Task.checkCancellation()
                    guard authGeneration == cloudAuthGeneration, expectedConnectionGeneration == connectionGeneration else { throw CancellationError() }
                    value = try await saveOfflineGrant(grant, at: lan, owner: credential.identity.id)
                }
                remoteServerID = value.serverId
                pairing = (lan, value)
            }
            try Task.checkCancellation()
            guard authGeneration == cloudAuthGeneration, expectedConnectionGeneration == connectionGeneration,
                  networkAvailable, !removedCloudDeviceIDs.contains(mac.id) else { throw CancellationError() }
            let previous = cloudClient
            connectionGeneration = UUID()
            cloudRecoveryTask?.cancel(); cloudRecoveryTask = nil
            endpoint = pairing?.0
            credentials = pairing?.1
            address = endpoint?.baseURL.absoluteString ?? mac.displayName
            serverID = remoteServerID
            directCloudScope = direct
            hasSavedPairing = pairing != nil
            if let (lan, value) = pairing {
                remember(lan)
                rememberLink(mac.id, credentials: value)
            } else {
                hostLink = nil
                preferredRegistrationID = mac.id
            }
            cloudClient = relay
            cloudTargetMacID = mac.id
            cachedTransport = transport
            cachedToken = nil
            connected = true
            connectedCloudMacID = mac.id
            connectedCloudMacName = mac.displayName
            pairedHosts.updateIcon(mac.displayIcon, for: serverID)
            alternateRouteIssue = nil
            failedCloudTarget = nil
            notice = ""
            recoveryBlockedMessage = nil
            recoveryRevision += 1
            if !additionalHost {
                setConnectionIntent(.automatic)
                defaults.set("cloud", forKey: "connectionMode")
                defaults.set(mac.id.uuidString, forKey: "cloudHostID")
                reconcileCloudHosts()
            }
            if let previous { await previous.close() }
        } catch {
            await relay.close()
            throw error
        }
    }

    func signOutCloud() async {
        guard !busy else { return }
        busy = true
        signingOutCloud = true
        defer { busy = false; signingOutCloud = false }
        // Only a separately paired LAN session can outlive a Cloud sign-out.
        let keepLAN = hasIndependentLANPairing
        let signingOutID = cloudCurrentDeviceID
        purgeCloudInventories()
        resetCloudAuthGeneration()
        if !keepLAN {
            invalidateRealtimeTransport()
            cloudTargetMacID = nil
        }
        var serverRevoked = false
        if let configuration = try? Self.cloudConfiguration(),
           let current = try? await validCloudCredential(configuration),
           let client = try? CloudDeviceClient(endpoint: configuration.endpoint, accessToken: current.tokens.accessToken) {
            serverRevoked = (try? await client.signOut()) != nil
        }
        do { try await cloudVault.remove(configuration: Self.cloudConfiguration()) }
        catch {
            if !additionalHost && serverRevoked {
                disconnectProfile()
                cloudAccountState = .reauthenticationRequired
            }
            notice = Self.explain(error)
            cloudNotice = notice
            return
        }
        disconnectProfile()
        cloudClient = nil
        connectedCloudMacID = nil
        connectedCloudMacName = nil
        cloudCredential = nil
        cloudCredentialNeedsSave = false
        cloudDevices = []
        cloudAccountState = .signedOut
        if !keepLAN {
            connected = false
            cachedTransport = nil
            if let endpoint, !serverID.isEmpty, let signingOutID {
                try? await grantVault(signingOutID).remove(endpoint: endpoint, serverId: serverID)
            }
            credentials = nil
            defaults.removeObject(forKey: "connectionMode")
        }
        if let signingOutID { routePreferences.clear(owner: signingOutID) }
        defaults.removeObject(forKey: "cloudHostID")
        let result = serverRevoked
            ? "已退出 Corptie Cloud，并撤销此设备的登录。"
            : "已退出本机 Cloud 登录；离线时无法确认服务端撤销状态。"
        if keepLAN { cloudNotice = result } else { notice = result }
    }

    func restoreCloudConnection() async {
        let generation = cloudAuthGeneration
        let previous = cloudAccountState
        defer {
            if generation == cloudAuthGeneration, cloudAccountState == .restoring {
                cloudAccountState = previous
            }
        }
        do {
            let configuration = try Self.cloudConfiguration()
            let loaded = cloudCredential == nil ? try await loadCloudCredential(configuration) : cloudCredential
            guard let saved = cloudCredential ?? loaded else {
                guard generation == cloudAuthGeneration else { return }
                disconnectProfile()
                cloudAccountState = .signedOut
                Self.recoveryLog.info("Cloud credential restore: result=absent")
                return
            }
            guard generation == cloudAuthGeneration else { return }
            cloudCredential = saved
            if !connected, !serverID.isEmpty, defaults.string(forKey: "connectionMode") == "cloud",
               let mac = defaults.string(forKey: "cloudHostID").flatMap(UUID.init(uuidString:)),
               !paused(mac), !removedCloudDeviceIDs.contains(mac),
               let savedEndpoint = try? configuredEndpoint(),
               let grant = try? await grantVault(saved.identity.id).load(endpoint: savedEndpoint, serverId: serverID),
               grant.serverId == serverID, generation == cloudAuthGeneration, !connected,
               let link = routePreferences.links(for: saved.identity.id)[PadWorkspaceDevice.key(serverID)],
               link.registration == mac, link.certificate == grant.certificate,
               (try? Self.validateCloudGrant(grant)) != nil {
                restoredInventory = (serverID, Self.cloudScope(saved.identity.id, mac))
            }
            cloudAccountState = .restoring
            Self.recoveryLog.info("Cloud credential restore: result=present")
            let credential = try await validCloudCredential(configuration)
            try Task.checkCancellation()
            guard generation == cloudAuthGeneration else { return }
            guard try await registerCloudDeviceAndRefresh(credential, configuration: configuration) else {
                if previous == .authenticated, cloudAccountState == .credentialAvailable {
                    cloudAccountState = .authenticated
                }
                return
            }
            cloudNotice = ""
            if !connected, disconnectedHost == nil {
                let mode = defaults.string(forKey: "connectionMode")
                let remembered = defaults.string(forKey: "cloudHostID").flatMap(UUID.init(uuidString:))
                if mode == "cloud", let remembered, savedLinkID == remembered, !busy, !paused(remembered) {
                    await reconnect(automatic: true)
                    guard !connected, !Task.isCancelled, !manuallyDisconnected, generation == cloudAuthGeneration else { return }
                }
                if mode == "cloud" || serverID.isEmpty || address.isEmpty { await connectAccountHosts() }
            } else if connected && !usesCloudRoute {
                await discoverCloudRoute()
            }
        } catch {
            guard !cloudNeedsLogin, ![.temporarilyUnavailable, .storageUnavailable].contains(cloudAccountState) else { return }
            handleCloudFailure(error, stage: cloudCredential == nil ? .credentialStorage : .authentication, generation: generation)
        }
    }

    private func loadCloudCredential(_ configuration: CloudOAuthConfiguration) async throws -> CloudCredential? {
        if let cloudAuthDependencies { return try await cloudAuthDependencies.load(configuration) }
        return try await cloudVault.load(configuration: configuration)
    }

    private func resetCloudAuthGeneration() {
        clearCloudHosts()
        switchingRoute?.task.cancel(); switchingRoute = nil
        alternateRouteIssue = nil
        if case .cloud = disconnectedHost { disconnectedHost = nil }
        cloudAuthGeneration = UUID()
        cloudUpdate = nil
        nextCloudRenewalAttempt = .now
        hostLink = nil
        preferredRegistrationID = nil
        failedCloudTarget = nil
        pairedMacIDs.removeAll()
        removedCloudDeviceIDs.removeAll()
        cloudTokenRefreshTask?.task.cancel()
        cloudTokenRefreshTask = nil
    }

    private enum CloudFailureStage {
        case credentialStorage, authentication, directory, target(CloudDevice)
    }

    private func handleCloudFailure(_ error: Error, stage: CloudFailureStage, generation: UUID) {
        guard generation == cloudAuthGeneration, !Task.isCancelled, !(error is CancellationError),
              (error as? URLError)?.code != .cancelled else { return }
        switch stage {
        case .credentialStorage:
            cloudAccountState = .storageUnavailable
            Self.recoveryLog.error("Cloud credential storage: \(ConnectionDiagnostic.failure(error), privacy: .public)")
        case .authentication:
            recordCloudAuthFailure(error)
        case .directory:
            cloudUpdate = error as? ClientUpdateRequired
            if !additionalHost, CloudDeviceManagement.loginExpired(error) {
                recordCloudAuthFailure(error)
                return
            }
            accountDirectory = .unavailable
            if cloudAccountState == .restoring { cloudAccountState = .credentialAvailable }
            Self.recoveryLog.error("Cloud directory: \(ConnectionDiagnostic.failure(error), privacy: .public)")
        case .target(let mac):
            guard !removedCloudDeviceIDs.contains(mac.id) else { return }
            failedCloudTarget = mac
            targetUpdate = error as? ClientUpdateRequired
            Self.recoveryLog.error("Cloud target: \(ConnectionDiagnostic.failure(error), privacy: .public)")
        }
    }

    private func recordCloudAuthFailure(_ error: Error) {
        cloudUpdate = error as? ClientUpdateRequired
        if CloudDeviceManagement.loginExpired(error) {
            purgeCloudInventories()
            disconnectProfile()
            cloudAccountState = .reauthenticationRequired
        } else if cloudCredential == nil {
            cloudAccountState = .storageUnavailable
        } else if cloudAccountState != .reauthenticationRequired {
            cloudAccountState = .temporarilyUnavailable
        }
        Self.recoveryLog.error("Cloud auth deferred: state=\(String(describing: self.cloudAccountState), privacy: .public) reason=\(ConnectionDiagnostic.failure(error), privacy: .public)")
    }

    func retryCloudRestore() async {
        guard !busy, !connected || (!additionalHost && cloudAccountNeedsRecovery) else { return }
        busy = true
        defer { busy = false }
        await restoreCloudConnection()
    }

    /// Bounded backoff while the recovery screen is visible; cancellation stops it.
    func runCloudAccountRecovery() async {
        var failures = 0
        while !Task.isCancelled && !connected {
            guard cloudAccountNeedsRecovery, cloudUpdate == nil else { return }
            failures += 1
            do { try await Task.sleep(for: Self.recoveryDelay(failures: failures)) }
            catch { return }
            await retryCloudRestore()
        }
    }

    private func cloudAPI(_ configuration: CloudOAuthConfiguration, _ access: String) throws -> CloudDeviceClient {
        if let client = cloudAuthDependencies?.deviceClient { return client }
        let generation = cloudAuthGeneration
        return try CloudDeviceClient(endpoint: configuration.endpoint, accessToken: access) { @MainActor [weak self] in
            guard let self, self.cloudAuthGeneration == generation, !self.signingOutCloud,
                  !self.cloudNeedsLogin else { throw CancellationError() }
            return try await self.validCloudCredential(configuration, rejected: access).tokens.accessToken
        }
    }

    func validCloudCredential(_ configuration: CloudOAuthConfiguration, rejected: String? = nil) async throws -> CloudCredential {
        if additionalHost, let cloudOwner {
            guard let id = cloudCurrentDeviceID, cloudOwner.cloudCurrentDeviceID == id,
                  cloudOwner.connected else { throw CancellationError() }
            return try await cloudOwner.validCloudCredential(configuration, rejected: rejected)
        }
        let generation = cloudAuthGeneration
        if let pending = cloudTokenRefreshTask { return try await pending.task.value }
        let loaded: CloudCredential?
        if let cloudCredential { loaded = cloudCredential }
        else { loaded = try await loadCloudCredential(configuration) }
        try Task.checkCancellation()
        guard generation == cloudAuthGeneration else { throw CancellationError() }
        guard let credential = cloudCredential ?? loaded else {
            throw ClientConnectionError.invalidCredential
        }
        cloudCredential = credential
        guard credential.tokens.accessToken == rejected || credential.tokens.isNearExpiry || credential.tokens.requiresUpgrade || cloudCredentialNeedsSave else { return credential }
        if let pending = cloudTokenRefreshTask { return try await pending.task.value }
        let id = UUID()
        let task = Task { @MainActor in
            let started = ContinuousClock.now
            defer {
                let elapsed = String(describing: started.duration(to: .now))
                Self.recoveryLog.info("Cloud token refresh completed: duration=\(elapsed, privacy: .public)")
            }
            let tokens: CloudOAuthTokens
            if cloudCredentialNeedsSave && !credential.tokens.isNearExpiry && credential.tokens.accessToken != rejected {
                tokens = credential.tokens
            } else if let cloudAuthDependencies {
                tokens = try await cloudAuthDependencies.refresh(credential.tokens, configuration)
            } else {
                tokens = try await credential.refreshedTokens(configuration: configuration)
            }
            try Task.checkCancellation()
            guard generation == cloudAuthGeneration else { throw CancellationError() }
            let refreshed = CloudCredential(tokens: tokens, identity: credential.identity)
            cloudCredential = refreshed
            cloudCredentialNeedsSave = true
            if let cloudAuthDependencies { try await cloudAuthDependencies.save(refreshed, configuration) }
            else { try await cloudVault.save(refreshed, configuration: configuration) }
            try Task.checkCancellation()
            guard generation == cloudAuthGeneration else { throw CancellationError() }
            cloudCredentialNeedsSave = false
            if profileDeviceID != nil, !additionalHost, !signingOutCloud,
               let client = try? cloudAPI(configuration, tokens.accessToken) {
                connectProfile(client, deviceID: refreshed.identity.id)
            }
            Self.recoveryLog.info("Cloud token refresh: result=saved")
            return refreshed
        }
        cloudTokenRefreshTask = (id, task)
        defer { if cloudTokenRefreshTask?.id == id { cloudTokenRefreshTask = nil } }
        do { return try await task.value }
        catch {
            handleCloudFailure(error, stage: cloudCredentialNeedsSave ? .credentialStorage : .authentication,
                               generation: generation)
            throw error
        }
    }

    private func disconnectProfile() {
        guard !additionalHost else { return }
        accountDirectory = .pending
        profileDeviceID = nil
        hostLink = nil
        failedCloudTarget = nil
        cloudDevices = []
        preferredRegistrationID = nil
        AccountProfileStore.shared.disconnect()
    }

    func connectProfile(_ client: CloudDeviceClient, deviceID: UUID) {
        guard !additionalHost, !signingOutCloud else { return }
        if let profileDeviceID, profileDeviceID != deviceID { disconnectProfile() }
        profileDeviceID = deviceID
        AccountProfileStore.shared.connect(client: client, deviceID: deviceID, authorizationID: cloudAuthGeneration) { [weak self] in
            guard let self, !self.signingOutCloud else { throw CancellationError() }
            _ = try await self.validCloudCredential(Self.cloudConfiguration())
        }
    }

    func refreshAccountProfile() async {
        let store = AccountProfileStore.shared
        guard !additionalHost, !busy, !cloudSignInPreparing, cloudSignedIn,
              !cloudAccountNeedsRecovery, !store.requiresProfileLogin else { return }
        let generation = cloudAuthGeneration
        do {
            let config = try Self.cloudConfiguration()
            let credential = try await validCloudCredential(config)
            guard generation == cloudAuthGeneration, !Task.isCancelled else { return }
            if profileDeviceID != credential.identity.id {
                let client = try cloudAPI(config, credential.tokens.accessToken)
                connectProfile(client, deviceID: credential.identity.id)
            }
            // Joining the in-flight read also covers the one started by connectProfile.
            await store.refresh()?.value
        } catch is CancellationError {
            return
        } catch {
            if !cloudAccountNeedsRecovery && !cloudNeedsLogin {
                handleCloudFailure(error, stage: .authentication, generation: generation)
            }
        }
    }

    private var accountFormFactor: String? {
        #if canImport(UIKit)
        switch UIDevice.current.userInterfaceIdiom {
        case .pad: "tablet"
        case .phone: "phone"
        default: nil
        }
        #else
        nil
        #endif
    }

    private func registerCloudDeviceAndRefresh(_ credential: CloudCredential, configuration: CloudOAuthConfiguration) async throws -> Bool {
        let generation = cloudAuthGeneration
        let key = try CloudRelayDeviceKey(rawRepresentation: credential.identity.privateKey)
        let client = try cloudAPI(configuration, credential.tokens.accessToken)
        if profileDeviceID != credential.identity.id {
            connectProfile(client, deviceID: credential.identity.id)
        }
        let result: CloudDeviceClient.Directory
        do {
            if accountDirectory == .registrationRequiresLogin {
                result = .registrationRequiresLogin(try? await client.list())
            } else {
                result = try await client.registerAndList(.init(
                    id: credential.identity.id,
                    kind: .mobile,
                    displayName: credential.identity.displayName,
                    publicKey: key.publicKeyBase64, formFactor: accountFormFactor
                ))
            }
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            guard generation == cloudAuthGeneration else { throw CancellationError() }
            handleCloudFailure(error, stage: .directory, generation: generation)
            return false
        }
        try Task.checkCancellation()
        guard generation == cloudAuthGeneration, cloudCredential?.identity.id == credential.identity.id else {
            throw CancellationError()
        }
        switch result {
        case .registrationRequiresLogin(let list):
            if let list { cloudDevices = list.filter { !removedCloudDeviceIDs.contains($0.id) } }
            accountDirectory = .registrationRequiresLogin
            cloudAccountState = .authenticated
            cloudNotice = ""
            return false
        case .registered(let list):
            cloudAccountState = .authenticated
            cloudUpdate = nil
            accountDirectory = .ready
            if let current = cloudPrincipalMacID, !list.contains(where: { $0.id == current && $0.revokedAt == nil }) {
                retireCloudMac(current)
            }
            cloudDevices = list.filter { !removedCloudDeviceIDs.contains($0.id) }
            return true
        }
    }

    // A secondary Worktree view must never replace the primary notification ledger.
    @ObservationIgnored lazy var operationNotifications: PadOperationNotifications = additionalHost
        ? PadOperationNotifications(defaults: defaults) : .shared
    @ObservationIgnored private var hostCommands: PadDeviceCommands?
    @ObservationIgnored private var hostControls: PadControlStore?
    func pairedControls() -> PadControlStore {
        if let hostControls { return hostControls }
        let store = PadControlStore(worktrees: PadWorktreeStore(notifications: operationNotifications))
        hostControls = store
        return store
    }

    func deviceCommands() -> PadDeviceCommands {
        if let hostCommands, hostCommands.matches(self) { return hostCommands }
        let state = PadDeviceCommands(connection: self, defaults: defaults)
        hostCommands = state
        return state
    }

    func projectCommands() -> PadEntityCommandState { deviceCommands().management }

    @ObservationIgnored private var pairingRecovery: Task<Void, Never>?

    func connectIfNeeded() async {
        guard !connected, !paused() else { return }
        if let pairingRecovery { await pairingRecovery.value; return }
        let task = Task { await reconnect(automatic: true) }
        pairingRecovery = task
        await task.value
        pairingRecovery = nil
    }

    func reconnect(automatic: Bool = false, localOnly: Bool = false) async {
        guard !lanConnecting else { return }
        guard !busy else { lanConnectionNotice = "正在处理其他连接操作，请稍后重试。"; return }
        if automatic && paused() { return }
        if !automatic {
            startupRetry?.cancel(); startupRetry = nil
            alternateRouteIssue = nil
            setConnectionIntent(.automatic)
        }
        lanRouteUnreachable = false
        lanConnecting = true; busy = true
        let attempt = UUID(), generation = connectionGeneration
        let expectedServer = serverID, expectedAddress = address
        var fallbackCredential: DeviceCredentials?
        let started = ContinuousClock.now
        var phase = "load"
        lanConnectionNotice = "正在读取已保存的配对…"
        defer {
            lanConnecting = false; busy = false
            if !automatic && !additionalHost && lanRouteUnreachable { scheduleStartupRetry() }
        }
        Self.recoveryLog.info("LAN connect started: attempt=\(attempt, privacy: .public)")
        do {
            let candidateEndpoint = try configuredEndpoint()
            guard var saved = try await loadLANCredentials(candidateEndpoint, serverID: expectedServer) else {
                hasSavedPairing = false
                lanConnectionNotice = "此 Mac 没有已保存的配对，请先配对。"
                return
            }
            hasSavedPairing = true
            guard saved.serverId == expectedServer else { throw CredentialVaultError.invalidIdentity }
            fallbackCredential = saved
            if saved.cloudValidatedAt != nil { try Self.validateCloudGrant(saved) }
            if !connected, generation == connectionGeneration, expectedServer == serverID,
               saved.refreshExpiresAt > Date().timeIntervalSince1970 * 1000 {
                if saved.cloudValidatedAt == nil, let scope = Self.lanScope(saved) {
                    restoredInventory = (serverID, scope)
                } else if let owner = cloudCurrentDeviceID, let mac = savedLinkID {
                    restoredInventory = (serverID, Self.cloudScope(owner, mac))
                }
            }
            var refreshed = false
            if saved.accessExpiresAt <= Date().timeIntervalSince1970 * 1000 + 30_000 {
                phase = "refresh"; lanConnectionNotice = "正在刷新设备授权…"
                saved = try await refreshLANCredentials(saved, endpoint: candidateEndpoint)
                refreshed = true
            }
            var candidate = try makeLANTransport(saved, endpoint: candidateEndpoint)
            phase = "verify"; lanConnectionNotice = "正在验证 Mac…"
            let identity: ClientDeviceIdentity
            do { identity = try await verifyLANIdentity(candidate, credentials: saved, attempt: attempt) }
            catch {
                let code = (error as? DevicePairingFailure)?.code ?? (error as? ClientServiceFailure)?.code
                guard !refreshed, Self.lanCredentialRejected(error), code != "DEVICE_REVOKED" else { throw error }
                phase = "refresh"; lanConnectionNotice = "正在刷新设备授权…"
                saved = try await refreshLANCredentials(saved, endpoint: candidateEndpoint)
                candidate = try makeLANTransport(saved, endpoint: candidateEndpoint)
                phase = "verify"; lanConnectionNotice = "正在验证 Mac…"
                identity = try await verifyLANIdentity(candidate, credentials: saved, attempt: attempt)
            }
            try await bindDeviceKey(candidate, server: saved.serverId, device: saved.deviceId)
            try Task.checkCancellation()
            guard connectionGeneration == generation, serverID == expectedServer, address == expectedAddress else {
                throw CancellationError()
            }
            // No await in the commit: old requests cannot see a half-switched
            // LAN identity. Candidate failure leaves the existing channel intact.
            let previous = cloudClient
            connectionGeneration = UUID()
            cloudRecoveryTask?.cancel(); cloudRecoveryTask = nil
            networkRecoveryTask?.cancel(); networkRecoveryTask = nil
            cloudClient = nil; cloudTargetMacID = nil
            connectedCloudMacID = nil; connectedCloudMacName = nil
            endpoint = candidateEndpoint; credentials = saved
            if let mac = identity.cloudHostID, let pin = saved.certificate, pin == identity.hostCertificate {
                rememberLink(mac, credentials: saved)
            } else if let mac = storedTarget(for: saved) {
                rememberLink(mac.id, credentials: saved)
            }
            if let hostLink, hostLink.matches(saved, generation: cloudAuthGeneration) {
                preferredRegistrationID = hostLink.registrationID
            } else {
                hostLink = nil
                preferredRegistrationID = nil
            }
            failedCloudTarget = nil
            cachedTransport = candidate; cachedToken = saved.accessToken
            recoveryBlockedMessage = nil
            remember(candidateEndpoint)
            connected = true; recoveryRevision += 1
            setConnectionIntent(.automatic)
            lanConnectionNotice = "局域网连接成功。"
            Self.recoveryLog.info("LAN connect accepted: attempt=\(attempt, privacy: .public) elapsed=\(String(describing: started.duration(to: .now)), privacy: .public)")
            if let previous { await previous.close() }
        } catch is CancellationError {
            guard generation == connectionGeneration else { return }
            lanConnectionNotice = "连接操作已取消，请重新连接。"
        } catch {
            guard generation == connectionGeneration, !Task.isCancelled else { return }
            if let update = error as? ClientUpdateRequired {
                lanConnectionNotice = update.message
                return
            }
            lanRouteUnreachable = Self.isRouteUnavailable(error)
            let needsOnlineValidation = (error as? CloudOfflineLANDenial) == .onlineValidationExpired
                || (error as? CloudOfflineLANDenial) == .grantExpired
            if !localOnly, lanRouteUnreachable || needsOnlineValidation, let saved = fallbackCredential,
               let target = storedTarget(for: saved) {
                do {
                    try await connectCloudImpl(to: target, continuing: saved)
                    lanConnectionNotice = ""
                    return
                } catch is CancellationError { return }
                catch {
                    guard generation == connectionGeneration, !Task.isCancelled else { return }
                    handleRouteFailure(error)
                    lanConnectionNotice = alternateRouteIssue ?? PadL10n("局域网和 Cloud 暂时都无法连接。")
                    return
                }
            }
            if Self.lanCredentialRejected(error) {
                if !connected, let scope = inventoryScope { purgeInventory(scope) }
                lanConnectionNotice = "设备授权无法恢复或已被撤销，请重新扫码配对。原配对记录已保留。"
            } else if (error as? ClientServiceFailure)?.code == "LAN_IDENTITY_MISMATCH" {
                lanConnectionNotice = "Mac 或设备身份与保存的配对不一致，未切换连接。请核对配对地址。"
            } else if error is CredentialVaultError {
                lanConnectionNotice = "无法读取或保存配对凭据，请解锁设备后重试。原配对记录已保留。"
            } else { lanConnectionNotice = Self.explain(error) }
            Self.recoveryLog.info("LAN connect failed: attempt=\(attempt, privacy: .public) phase=\(phase, privacy: .public) reason=\(ConnectionDiagnostic.failure(error), privacy: .public)")
        }
    }

    private func loadLANCredentials(_ endpoint: BackendEndpoint, serverID: String) async throws -> DeviceCredentials? {
        if let dependencies = lanAuthDependencies { return try await dependencies.load(endpoint, serverID) }
        let existing = try await vault.load(endpoint: endpoint, serverId: serverID)
        let independent = existing?.cloudValidatedAt == nil ? existing : nil
        guard let owner = cloudCurrentDeviceID else { return independent }
        let scoped = grantVault(owner)
        let link = routePreferences.links(for: owner)[PadWorkspaceDevice.key(serverID)]
        if let link, !removedCloudDeviceIDs.contains(link.registration),
           let saved = try await scoped.load(endpoint: endpoint, serverId: serverID),
           link.certificate == saved.certificate, saved.cloudValidatedAt != nil,
           independent == nil || (saved.refreshExpiresAt > Date().timeIntervalSince1970 * 1000
                           && saved.certificate == independent?.certificate),
           cloudAccountNeedsRecovery || storedTarget(for: saved) != nil { return saved }
        if let independent { return independent }
        // Legacy grants used the pairing slot. Only migrate after an exact
        // account/host match. Never treat a legacy grant as a local pairing.
        if let existing, storedTarget(for: existing) != nil {
            try await scoped.save(existing, endpoint: endpoint, expectedServerId: serverID)
            return existing
        }
        return nil
    }

    private func makeLANTransport(_ credentials: DeviceCredentials, endpoint: BackendEndpoint) throws -> BackendTransport {
        if let dependencies = lanAuthDependencies { return try dependencies.transport(credentials, endpoint) }
        return try BackendTransport(endpoint: endpoint, bearerToken: credentials.accessToken, certificate: credentials.certificate)
    }

    private func refreshLANCredentials(_ saved: DeviceCredentials, endpoint: BackendEndpoint) async throws -> DeviceCredentials {
        let scope = "\(endpoint.baseURL.absoluteString)|\(saved.serverId)|\(saved.deviceId)"
        if lanRefreshTasks[scope] == nil {
            let id = UUID(), dependencies = lanAuthDependencies
            let destination: DeviceCredentialVault
            if saved.cloudValidatedAt == nil { destination = vault }
            else if let owner = cloudCurrentDeviceID { destination = grantVault(owner) }
            else { throw ClientConnectionError.invalidCredential }
            let task = Task { @MainActor in
                var updated: DeviceCredentials
                if let dependencies { updated = try await dependencies.refresh(saved, endpoint) }
                else { updated = try await DevicePairingClient(endpoint: endpoint, certificate: saved.certificate).refresh(saved) }
                guard updated.serverId == saved.serverId, updated.deviceId == saved.deviceId else {
                    throw ClientServiceFailure(statusCode: 409, code: "LAN_IDENTITY_MISMATCH")
                }
                updated.certificate = saved.certificate
                updated.cloudValidatedAt = saved.cloudValidatedAt
                updated.cloudValidationUptime = saved.cloudValidationUptime
                if let dependencies { try await dependencies.save(updated, endpoint, saved.serverId) }
                else { try await destination.save(updated, endpoint: endpoint, expectedServerId: saved.serverId) }
                return updated
            }
            lanRefreshTasks[scope] = (id, task)
        }
        let entry = lanRefreshTasks[scope]!
        defer { if lanRefreshTasks[scope]?.id == entry.id { lanRefreshTasks.removeValue(forKey: scope) } }
        return try await entry.task.value
    }

    private func verifyLANIdentity(_ transport: BackendTransport, credentials: DeviceCredentials, attempt: UUID) async throws -> ClientDeviceIdentity {
        let identity = try await ClientDeviceConnectionAPI(transport: transport).routeIdentity(connectionID: attempt)
        guard identity.serverId == credentials.serverId, identity.deviceId == credentials.deviceId,
              identity.hostCertificate == nil || identity.hostCertificate == credentials.certificate else {
            throw ClientServiceFailure(statusCode: 409, code: "LAN_IDENTITY_MISMATCH")
        }
        return identity
    }

    private static func lanCredentialRejected(_ error: Error) -> Bool {
        let code = (error as? DevicePairingFailure)?.code ?? (error as? ClientServiceFailure)?.code
        if ["INVALID_CREDENTIAL", "DEVICE_REVOKED"].contains(code ?? "") { return true }
        if let failure = error as? ClientConnectionError, case .httpStatus(401) = failure { return true }
        return false
    }

    private func remember(_ endpoint: BackendEndpoint) {
        address = endpoint.baseURL.absoluteString
        pairedHosts.remember(id: serverID, address: address)
        guard !additionalHost else { return }
        defaults.set(address, forKey: "serverAddress")
        defaults.set(serverID, forKey: "serverID")
        defaults.set("lan", forKey: "connectionMode")
    }

    private func saveOfflineGrant(_ grant: CloudOfflineLANGrant, at lanEndpoint: BackendEndpoint,
                                  owner: UUID) async throws -> DeviceCredentials {
        let value = DeviceCredentials(
            certificate: grant.certificate, serverId: grant.serverId, deviceId: grant.deviceId,
            accessToken: grant.accessToken, refreshToken: grant.refreshToken,
            accessExpiresAt: grant.accessExpiresAt, refreshExpiresAt: grant.refreshExpiresAt,
            cloudValidatedAt: grant.cloudValidatedAt,
            cloudValidationUptime: ProcessInfo.processInfo.systemUptime
        )
        if let lanAuthDependencies {
            try await lanAuthDependencies.save(value, lanEndpoint, grant.serverId)
        } else {
            try await grantVault(owner).save(value, endpoint: lanEndpoint, expectedServerId: grant.serverId)
        }
        return value
    }

    // Background reads and the event stream share one token rotation, never parallel refreshes.
    func transport() async throws -> BackendTransport {
        if let host = relayHost {
            guard let gateway = relayGateway, gateway.hasRoute(to: host, scope: relayScope) else { throw ClientConnectionError.invalidCredential }
            let base = try await gateway.transport()
            guard gateway.hasRoute(to: host, scope: relayScope) else { throw ClientConnectionError.invalidCredential }
            if relayParentTransport === base, let cachedTransport { return cachedTransport }
            let routed = try base.workspaceTransport(to: host)
            cachedTransport = routed
            relayParentTransport = base
            return routed
        }
        if let transportOverride, cloudClient == nil { return transportOverride }
        guard networkAvailable else { throw URLError(.notConnectedToInternet) }
        guard recoveryBlockedMessage == nil else { throw ClientConnectionError.invalidCredential }
        if let target = cloudTargetMacID {
            let generation = connectionGeneration
            if let cloudClient, let cachedTransport, await cloudClient.isUsable() {
                guard generation == connectionGeneration else { throw CancellationError() }
                renewCloudOnUse()
                return cachedTransport
            }
            guard generation == connectionGeneration else { throw CancellationError() }
            if cloudRecoveryTask == nil && cloudClient != nil {
                // A concurrent read can discover the dead channel while path
                // recovery still owns the wake-up of a paused subscription.
                let resumeSubscription = networkRecoveryTask != nil && streamInterrupted
                invalidateRealtimeTransport()
                if resumeSubscription { recoveryRevision += 1 }
            }
            return try await recoverCloudTransport(to: target)
        }
        guard let endpoint, var credentials else { throw ClientConnectionError.invalidCredential }
        let generation = connectionGeneration
        if credentials.accessExpiresAt <= Date().timeIntervalSince1970 * 1000 + 30_000 {
            credentials = try await refreshLANCredentials(credentials, endpoint: endpoint)
            guard generation == connectionGeneration, self.endpoint?.baseURL == endpoint.baseURL,
                  self.credentials?.deviceId == credentials.deviceId else { throw CancellationError() }
            self.credentials = credentials
        }
        if cachedTransport == nil || cachedToken != credentials.accessToken {
            cachedTransport = try makeLANTransport(credentials, endpoint: endpoint)
            cachedToken = credentials.accessToken
        }
        return cachedTransport!
    }

    private func verifyRelay(_ transport: BackendTransport, target: UUID, timeout: TimeInterval) async throws {
        let api = ClientDeviceConnectionAPI(transport: transport)
        if let directCloudScope {
            let identity = try await api.routeIdentity(timeout: timeout)
            guard identity.cloudHostID == target, UUID(uuidString: identity.deviceId) == directCloudScope.principalID,
                  UUID(uuidString: identity.serverId) == directCloudScope.hostID else { throw CredentialVaultError.invalidIdentity }
            return
        }
        guard let credentials else {
            try await api.probeIdentity(timeout: timeout)
            return
        }
        let identity = try await api.routeIdentity(timeout: timeout)
        guard identity.deviceId == credentials.deviceId, identity.serverId == credentials.serverId,
              identity.hostCertificate == nil || identity.hostCertificate == credentials.certificate,
              identity.cloudHostID == nil || identity.cloudHostID == target else {
            throw ClientServiceFailure(statusCode: 403, code: "DEVICE_IDENTITY_CONFLICT")
        }
    }

    private func recoverCloudTransport(to target: UUID) async throws -> BackendTransport {
        guard connected, networkAvailable, recoveryBlockedMessage == nil else { throw URLError(.notConnectedToInternet) }
        let generation = connectionGeneration
        if cloudRecoveryTask == nil {
            cloudRecoveryTask = Task { @MainActor in
                let started = ContinuousClock.now
                Self.recoveryLog.info("Cloud channel recovery started")
                let relay: CloudRelayHTTPClient
                if let relayFactory { relay = try await relayFactory(target) }
                else {
                    let configuration = try Self.cloudConfiguration()
                    let credential = try await validCloudCredential(configuration)
                    guard let host = (cloudOwner ?? self).availableCloudHosts.first(where: { $0.id == target }) else {
                        throw CredentialVaultError.invalidIdentity
                    }
                    relay = try await CloudRelayHTTPClient.connect(to: host, endpoint: configuration.endpoint, credential: credential)
                }
                do {
                    let transport = relay.transport()
                    try await verifyRelay(transport, target: target, timeout: 10)
                    try Task.checkCancellation()
                    guard connectionGeneration == generation, connected, cloudTargetMacID == target else { throw CancellationError() }
                    cloudClient = relay
                    cachedTransport = transport
                    Self.recoveryLog.info("Cloud channel recovered in \(String(describing: started.duration(to: .now)), privacy: .public)")
                    return transport
                } catch { await relay.close(); throw error }
            }
        }
        let task = cloudRecoveryTask!
        defer { if connectionGeneration == generation { cloudRecoveryTask = nil } }
        let transport = try await task.value
        try Task.checkCancellation()
        guard connectionGeneration == generation, connected else { throw CancellationError() }
        return transport
    }

    @ObservationIgnored private let pageBinding = SessionSyncBinding()
    var sessionStopGate: SessionStopGate { pageBinding.stopGate }

    private func pageTransport(scope: String) async throws -> BackendTransport {
        guard canWriteWorkspace, automationNotificationScope + "|" + address == scope else { throw CancellationError() }
        let value = try await transport()
        guard canWriteWorkspace, automationNotificationScope + "|" + address == scope else { throw CancellationError() }
        return value
    }

    func sessionSyncClient() async -> SessionSyncClient {
        let scope = automationNotificationScope + "|" + address
        let inventory = inventoryScope
        return await pageBinding.client(scope: scope, cache: {
            guard let inventory else { return nil }
            return await Self.messageCache(inventory)
        }, transport: { [weak self] in
            guard let self else { throw CancellationError() }
            return try await self.pageTransport(scope: scope)
        })
    }

    func disconnect() {
        guard !busy else { return }
        if connected {
            if let mac = cloudTargetMacID {
                disconnectedHost = .cloud(mac)
            } else if !serverID.isEmpty {
                disconnectedHost = .lan(serverID)
            }
        }
        setConnectionIntent(.disconnected)
        restoredInventory = nil
        alternateRouteIssue = nil
        lanRouteUnreachable = false
        startupRetry?.cancel(); startupRetry = nil
        pairingRecovery?.cancel(); pairingRecovery = nil
        connected = false
        sharedHosts = []
        pageBinding.retire()
        invalidateRealtimeTransport()
        cloudTargetMacID = nil
        recoveryBlockedMessage = nil
        credentials = nil
        for entry in lanRefreshTasks.values { entry.task.cancel() }
        lanRefreshTasks.removeAll()
        cachedTransport = nil
        cachedToken = nil
        if let cloudClient { Task { await cloudClient.close() } }
        cloudClient = nil
        connectedCloudMacID = nil
        connectedCloudMacName = nil
        preferredRegistrationID = nil
        failedCloudTarget = nil
        endpoint = nil
        claim = nil
        notice = ""
        cloudNotice = ""
        lanConnectionNotice = ""
    }
}
