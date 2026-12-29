import Foundation
import Observation
import CorptieClientCore

// SwiftUI resolves literal labels from the app bundle. Native controls and
// String-valued menu options need the same lookup before presentation.
func PadL10n(_ key: String) -> String {
    #if SWIFT_PACKAGE
    Bundle.module.localizedString(forKey: key, value: key, table: nil)
    #else
    Bundle.main.localizedString(forKey: key, value: key, table: nil)
    #endif
}

enum PadControlPresentation {
    // Use the language supported and selected for this app, even when the
    // device's regional locale uses a different language.
    static func appLocale(preferred: String?, current: Locale) -> Locale {
        guard let preferred else { return current }
        let selected = Locale(identifier: preferred)
        return selected.language.languageCode == current.language.languageCode ? current : selected
    }

    static func status(_ value: String) -> String {
        let labels = ["active": "等待触发", "paused": "已暂停", "cancelled": "已取消", "expired": "已过期",
         "completed": "已完成", "failed": "失败", "error": "错误", "running": "执行中", "queued": "已触发",
         "claimed": "正在启动", "succeeded": "成功", "available": "可用", "missing": "不可用",
         "once": "单次", "interval": "周期", "condition": "条件", "processExit": "进程退出"]
        return labels[value].map(PadL10n) ?? value
    }
    static func date(_ value: String, timeZone: TimeZone = .autoupdatingCurrent,
                     locale: Locale = .autoupdatingCurrent) -> String {
        guard let date = ConversationTimestampText.date(from: value) else { return PadL10n("时间不可用") }
        return date.formatted(Date.FormatStyle(date: .abbreviated, time: .standard,
            locale: locale, timeZone: timeZone))
    }
    static func automationID(_ value: ClientInspectorValue) -> String? {
        guard let id = value["automationId"].text, !id.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        return id
    }
}

/// Only index actual next occurrences returned by the host. A recurring plan
/// must not appear on days for which the host hasn't supplied a run.
struct PhoneAutomationAgenda {
    struct Entry: Identifiable {
        let item: ClientControlItem
        let time: Date?
        var id: String { item.id }
        var lastRunFailed: Bool { item.lastRunStatus == "failed" || item.lastRunStatus == "error" }
    }

    private(set) var dates: [Date] = []
    private(set) var scheduled: [Date: [Entry]] = [:]
    private(set) var waiting: [Entry] = []
    private(set) var paused: [Entry] = []
    private(set) var other: [Entry] = []

    init(_ items: [ClientControlItem], calendar: Calendar = .autoupdatingCurrent) {
        for item in items {
            let entry = Entry(item: item, time: item.nextRunAt.flatMap { ConversationTimestampText.date(from: $0) })
            switch item.status {
            case "paused":
                paused.append(entry)
            case "active":
                if item.scheduleType == "condition" || item.scheduleType == "processExit" {
                    waiting.append(entry)
                } else if let time = entry.time {
                    scheduled[calendar.startOfDay(for: time), default: []].append(entry)
                } else {
                    waiting.append(entry)
                }
            default:
                other.append(entry)
            }
        }
        dates = scheduled.keys.sorted()
        for day in dates {
            scheduled[day]?.sort { ($0.time ?? .distantFuture) < ($1.time ?? .distantFuture) }
        }
    }
}
struct PadControlSelection: Hashable {
    let kind: ClientControlKind
    let id: String
    var hostID: String? = nil
}

struct PadPhoneControlSource: Identifiable, Sendable {
    let device: PadWorkspaceDevice
    let connection: PadConnection
    let store: PadControlStore
    var principal: String? = nil
    var id: String { principal ?? device.id }
    var hostID: String? { device.route == .current ? nil : id }

    @MainActor func refresh(_ kind: ClientControlKind, more: Bool = false) async {
        if hostID != nil {
            await connection.connectIfNeeded()
            guard !Task.isCancelled else { return }
            guard connection.connected else {
                store.errors[kind] = connection.lanConnectionNotice
                return
            }
        }
        await store.refresh(kind, connection: connection, more: more)
    }
}

@MainActor
struct PadPhoneControlScope {
    let sources: [PadPhoneControlSource]
    let restricted: [PadWorkspaceDevice]

    #if os(iOS)
    init(devices: [PadOutlineDevice], kind: ClientControlKind) {
        var limited: [PadWorkspaceDevice] = []
        var seen = Set<String>()
        sources = devices.compactMap { source in
            let connection = source.connection
            let supported = kind == .automations ? connection.supportsAutomationList : connection.supportsHostManagement
            guard supported && source.directoryOnly == nil else {
                limited.append(source.device)
                return nil
            }
            let key = connection.inventoryScope ?? source.id.uuidString
            guard seen.insert(key).inserted else { return nil }
            return PadPhoneControlSource(device: source.device, connection: connection,
                                         store: source.controls, principal: key)
        }
        restricted = limited
    }

    #endif

    init(connection: PadConnection, store: PadControlStore) {
        let devices = connection.visibleWorkspaceDevices
        restricted = devices.filter { !$0.supportsManagement }
        sources = devices.compactMap { device in
            switch device.route {
            case .current: return PadPhoneControlSource(device: device, connection: connection, store: store)
            case .paired(let serverID, _):
                let paired = PadPairedHosts.shared.session(id: serverID, address: device.name)
                return PadPhoneControlSource(device: device, connection: paired, store: paired.pairedControls())
            case .relay, .cloud: return nil
            }
        }
    }

    func refresh(_ kind: ClientControlKind, automatically: Bool) async {
        await withTaskGroup(of: Void.self) { group in
            for source in sources {
                if automatically {
                    // The current host already has a resident push subscription.
                    guard source.hostID != nil, source.store.needsPairedRefresh(kind) else { continue }
                }
                group.addTask { await source.refresh(kind) }
            }
        }
    }
}

enum PadTab: Int, CaseIterable, Identifiable {
    case workspace, automations, worktrees, resources = 4, settings
    var id: Int { rawValue }
    var title: String { PadL10n(titleKey) }
    var titleKey: String {
        switch self { case .workspace: "工作台"; case .automations: "自动化任务"; case .worktrees: "Worktree"; case .resources: "资源管理"; case .settings: "设置" }
    }
    var symbol: String {
        switch self { case .workspace: "circle.hexagongrid.fill"; case .automations: "bolt.badge.clock";
        case .worktrees: "arrow.triangle.branch"; case .resources: "folder"; case .settings: "gearshape" }
    }
    var resources: [ClientControlKind] {
        switch self { case .workspace, .resources, .settings: []; case .automations: [.automations];
        case .worktrees: [.repositories] }
    }

    static let optionalTabs: [Self] = [.automations, .worktrees, .resources]
    var isRequired: Bool { self == .workspace || self == .settings }
    var preferenceID: String {
        switch self {
        case .workspace: "workspace"
        case .automations: "automations"
        case .worktrees: "worktrees"
        case .resources: "resources"
        case .settings: "settings"
        }
    }
}

enum PadSettingsGroup: String, CaseIterable, Identifiable {
    case preferences = "偏好", connections = "连接", management = "管理"
    var id: String { rawValue }
    var phoneTabs: [PadSettingsTab] {
        switch self {
        case .preferences: [.general, .appearance, .notifications]
        case .connections: tabs
        case .management: [.roles, .provider, .tokenUsage, .memory, .archivedSessions]
        }
    }
    var tabs: [PadSettingsTab] {
        switch self {
        case .preferences: [.general, .provider, .tokenUsage, .appearance, .notifications]
        case .connections: [.devices, .proxy, .gateway]
        case .management: [.roles, .memory, .archivedSessions]
        }
    }
}

enum PadSettingsTab: String, CaseIterable, Hashable, Identifiable {
    case general, provider, tokenUsage, appearance, notifications, devices, proxy, gateway, roles, memory, archivedSessions
    var id: String { rawValue }
    var title: String { PadL10n(titleKey) }
    var titleKey: String {
        switch self {
        case .general: "通用"
        case .provider: "执行引擎"
        case .tokenUsage: "用量统计"
        case .appearance: "外观"
        case .notifications: "通知"
        case .devices: "设备管理"
        case .proxy: "代理"
        case .gateway: "网关"
        case .roles: "BOT"
        case .memory: "记忆"
        case .archivedSessions: "已归档会话"
        }
    }
    var symbol: String {
        switch self {
        case .general: "gearshape"
        case .provider: "cpu"
        case .tokenUsage: "chart.bar"
        case .appearance: "paintpalette"
        case .notifications: "bell"
        case .devices: "ipad.and.iphone"
        case .proxy: "network"
        case .gateway: "message.badge"
        case .roles: "person.2"
        case .memory: "brain.head.profile"
        case .archivedSessions: "archivebox"
        }
    }
}

/// The only new persistence is the user-authorized, local Tab visibility choice.
/// Store native UserDefaults string arrays, not JSON or derived digests.
@MainActor @Observable
final class PadTabPreferences {
    static let storageKey = "corptie.mobile.visibleOptionalTabs.v1"
    private(set) var optionalTabs: [PadTab]
    @ObservationIgnored private let defaults: UserDefaults

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        optionalTabs = Self.normalized(defaults.stringArray(forKey: Self.storageKey))
    }

    static func normalized(_ identifiers: [String]?) -> [PadTab] {
        guard let identifiers else { return PadTab.optionalTabs }
        return PadTab.optionalTabs.filter { identifiers.contains($0.preferenceID) }
    }

    var visibleTabs: [PadTab] { [.workspace] + optionalTabs + [.settings] }
    func contains(_ tab: PadTab) -> Bool { tab.isRequired || optionalTabs.contains(tab) }
    func canEnable(_ tab: PadTab) -> Bool { contains(tab) || optionalTabs.count < 3 }

    func setEnabled(_ tab: PadTab, _ enabled: Bool) {
        guard !tab.isRequired, PadTab.optionalTabs.contains(tab) else { return }
        guard !enabled || canEnable(tab) else { return }
        let next = PadTab.optionalTabs.filter { $0 == tab ? enabled : optionalTabs.contains($0) }
        guard next != optionalTabs else { return }
        optionalTabs = next
        defaults.set(next.map(\.preferenceID), forKey: Self.storageKey)
    }

    func restoreDefaults() {
        guard optionalTabs != PadTab.optionalTabs else { return }
        optionalTabs = PadTab.optionalTabs
        defaults.set(optionalTabs.map(\.preferenceID), forKey: Self.storageKey)
    }
}

extension PadConnection {
    func settingsAPI() async throws -> ClientManagementSettingsAPI {
        let target = [serverID, address, deviceID ?? ""]
        let client = try await transport()
        try Task.checkCancellation()
        guard connected, [serverID, address, deviceID ?? ""] == target else {
            throw ClientConnectionError.invalidResponse
        }
        return ClientManagementSettingsAPI(transport: client)
    }
}

/// A sheet belongs to the selected host and principal, even if the outline changes underneath it.
@MainActor @Observable
final class PadRoleCreationTarget: Identifiable {
    let id = UUID()
    let connection: PadConnection
    let store: PadControlStore
    let name: String
    private let scope: String
    private let deviceID: String?
    private let available: () -> Bool
    private(set) var saving = false
    private(set) var unresolved: ClientRoleDraft?
    private(set) var completed = false

    init?(connection: PadConnection, store: PadControlStore, name: String, available: @escaping () -> Bool = { true }) {
        guard connection.canWriteWorkspace, connection.supportsHostManagement,
              let scope = connection.inventoryScope, available() else { return nil }
        self.scope = scope
        deviceID = connection.deviceID
        self.connection = connection
        self.store = store
        self.name = name
        self.available = available
    }

    var matchesConnection: Bool { connection.inventoryScope == scope && connection.deviceID == deviceID }
    var writable: Bool {
        matchesConnection && connection.supportsHostManagement && connection.canWriteWorkspace && available()
    }
    var showsConnectionIssue: Bool {
        // The workspace owns realtime retries. Keep a transient stream interruption silent.
        guard connection.networkAvailable, connection.recoveryBlockedMessage == nil, available() else { return true }
        if !connection.connected { return !connection.restoringConnection && !connection.lanConnecting }
        return !matchesConnection || !connection.supportsHostManagement
    }

    func create(_ draft: ClientRoleDraft) async throws -> String {
        let input = unresolved ?? draft
        guard !saving, !completed, writable, EntityTitlePolicy.isValid(input.name) else {
            throw ClientConnectionError.invalidResponse
        }
        saving = true
        defer { saving = false }
        let api = try await connection.settingsAPI()
        guard writable else { throw ClientConnectionError.invalidResponse }
        let id: String
        do {
            id = try await api.saveRole(input, id: nil)
        } catch {
            // An unconfirmed write can only be retried with the original body and request ID.
            let status: Int?
            if let failure = error as? ClientServiceFailure { status = failure.statusCode }
            else if case ClientConnectionError.httpStatus(let code) = error { status = code }
            else { status = nil }
            if let status, (400..<500).contains(status), status != 408 { throw error }
            unresolved = input
            throw error
        }
        completed = true
        unresolved = nil
        guard matchesConnection else { throw ClientConnectionError.invalidResponse }
        store.acceptCreatedRole(id, draft: input)
        return id
    }
}

@MainActor @Observable
final class PadControlStore {
    let worktrees: PadWorktreeStore
    init(worktrees: PadWorktreeStore = PadWorktreeStore()) { self.worktrees = worktrees }
    var items: [ClientControlKind: [ClientControlItem]] = [:]
    private(set) var roleAvatars: [String: String] = [:]
    private(set) var roleNames: [String: String] = [:]
    private(set) var roleIDs: [String] = []

    private func replaceItems(_ values: [ClientControlItem], for kind: ClientControlKind) {
        guard items[kind] != values else { return }
        items[kind] = values
        if kind == .roles {
            let ids = values.compactMap { $0.status == "available" ? $0.id : nil }
            if ids != roleIDs { roleIDs = ids }
            let avatars = values.reduce(into: [String: String]()) { $0[$1.id] = $1.avatarReference }
            if avatars != roleAvatars { roleAvatars = avatars }
            let names = values.reduce(into: [String: String]()) { $0[$1.id] = $1.name }
            if names != roleNames { roleNames = names }
        }
    }
    // A completed create invalidates any role page that was requested before the receipt.
    private var roleRevision = 0

    func acceptCreatedRole(_ id: String, draft: ClientRoleDraft) {
        roleRevision &+= 1
        guard roleNames[id] == nil else { return }
        var roles = items[.roles] ?? []
        roles.append(.createdRole(id: id, draft: draft))
        replaceItems(roles, for: .roles)
    }

    var cursors: [ClientControlKind: String] = [:]
    var errors: [ClientControlKind: String] = [:]
    var selections: [ClientControlKind: String] = [:]
    var routes: [PadTab: PadControlSelection] = [:]
    private(set) var automationNavigationRevision = 0
    private var automationPreview: ClientControlItem?
    var repository: ClientRepositoryDetail?
    var repositoryError = ""
    var loading: Set<ClientControlKind> = []
    var visibleTab = PadTab.workspace
    private var showingRoles = false
    private var activeResources: [ClientControlKind] {
        visibleTab == .settings && showingRoles ? [.roles, .skills] : visibleTab.resources
    }

    func setRolesVisible(_ visible: Bool, connection: PadConnection) {
        showingRoles = visible
        if visible { schedule(connection) }
    }
    private(set) var dirty: Set<ClientControlKind> = []
    private var revision = 0
    private var repositoryRevision = 0
    private var worker: Task<Void, Never>?
    private var generation = UUID()
    private var active = false
    private var lastRefresh: [ClientControlKind: ContinuousClock.Instant] = [:]
    private var pushSynchronized = false

    func needsPairedRefresh(_ kind: ClientControlKind) -> Bool {
        guard !loading.contains(kind) else { return false }
        guard let last = lastRefresh[kind], items[kind] != nil, errors[kind] == nil else { return true }
        return last.duration(to: .now) >= .seconds(5)
    }

    /// A task selected from a session can be outside the global page. Keep
    /// that one row available without moving the global pagination cursor.
    func visibleItems(_ kind: ClientControlKind) -> [ClientControlItem] {
        let page = items[kind] ?? []
        guard kind == .automations, let preview = automationPreview,
              routes[.automations]?.id == preview.id,
              !page.contains(where: { $0.id == preview.id }) else { return page }
        return [preview] + page
    }

    @discardableResult
    func selectAutomation(id: String, preview: ClientControlItem? = nil) -> PadTab? {
        guard !id.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        automationPreview = preview?.id == id ? preview : nil
        selections[.automations] = id
        routes[.automations] = PadControlSelection(kind: .automations, id: id)
        automationNavigationRevision &+= 1
        return .automations
    }

    func apply(_ pages: [ClientControlKind: ClientControlUpdate]) {
        for (kind, page) in pages {
            if kind == .automations, page.nextCursor == nil { automationPreview = nil }
            if items[kind]?.prefix(page.items.count).elementsEqual(page.items) != true || page.nextCursor == nil {
                replaceItems(page.items, for: kind)
                cursors[kind] = page.nextCursor
            }
            dirty.remove(kind)
        }
        pushSynchronized = true
    }

    func apply(_ snapshot: ClientControlSnapshot) {
        guard snapshot.schemaVersion == 2 else { return }
        automationPreview = nil
        let next: [ClientControlKind: [ClientControlItem]] = [
            .automations: snapshot.automations,
            .repositories: snapshot.repositories,
            .roles: snapshot.roles,
            .skills: snapshot.skills
        ]
        for (kind, values) in next { replaceItems(values, for: kind) }
        cursors = [:]
        errors = [:]
        dirty.subtract(next.keys)
        pushSynchronized = true
    }

    func activate(_ tab: PadTab, connection: PadConnection) {
        visibleTab = tab
        active = true
        // Normal synchronization is server-pushed. A read is scheduled only
        // after a legacy invalidation has explicitly marked data dirty.
        schedule(connection)
    }
    func invalidate(_ connection: PadConnection) {
        guard !pushSynchronized else { return }
        revision += 1
        dirty.formUnion(ClientControlKind.allCases)
        schedule(connection)
    }
    func pause() {
        active = false; generation = UUID()
        worker?.cancel(); worker = nil
        loading = []
    }
    private func schedule(_ connection: PadConnection) {
        if (visibleTab == .automations || visibleTab == .worktrees) && !connection.showsCurrentDevice { return }
        guard active, worker == nil, activeResources.contains(where: { dirty.contains($0) }) else { return }
        let token = generation
        worker = Task { @MainActor in
            defer { if generation == token { worker = nil } }
            while !Task.isCancelled, connection.connected, active {
                guard let kind = activeResources.first(where: { dirty.contains($0) }) else { return }
                do {
                    try await Task.sleep(for: .milliseconds(500))
                    // Store invalidations can include unrelated Session updates.
                    // Bound background reads without delaying an explicit refresh.
                    if let last = lastRefresh[kind] {
                        let deadline = last.advanced(by: kind == .repositories ? .seconds(5) : .seconds(1))
                        try await Task.sleep(until: deadline, clock: .continuous)
                    }
                } catch { return }
                guard !Task.isCancelled, generation == token else { return }
                guard activeResources.contains(kind) else { continue }
                if (kind == .automations || kind == .repositories) && !connection.showsCurrentDevice { return }
                await refresh(kind, connection: connection)
                guard !Task.isCancelled, generation == token else { return }
                // Avoid retry storms; explicit refresh / next event retries failed reads.
                if errors[kind] != nil { dirty.remove(kind) }
            }
        }
    }
    func refresh(_ kind: ClientControlKind, connection: PadConnection, more: Bool = false) async {
        guard !loading.contains(kind), !more || cursors[kind] != nil else { return }
        let token = generation, version = revision
        let requestedRoleRevision = roleRevision
        lastRefresh[kind] = .now
        loading.insert(kind)
        defer { if generation == token { loading.remove(kind) } }
        do {
            let api = ClientControlAPI(transport: try await connection.transport())
            var next = more ? cursors[kind] : nil
            var result: [ClientControlItem] = more ? items[kind] ?? [] : []
            let target = more ? result.count + 1 : max(50, items[kind]?.count ?? 0)
            var budget = max(1, (target + 49) / 50) + 1
            repeat {
                guard budget > 0 else { throw ClientConnectionError.invalidResponse }
                budget -= 1
                let page = try await api.list(kind, cursor: next)
                result = PadWorkspace.merge(result, page.items)
                next = page.nextCursor
                try Task.checkCancellation()
            } while next != nil && result.count < target
            guard generation == token, kind != .roles || requestedRoleRevision == roleRevision else { return }
            if kind == .automations, next == nil { automationPreview = nil }
            replaceItems(result, for: kind)
            cursors[kind] = next; errors[kind] = nil
            if revision == version { dirty.remove(kind) }
            // An event never changes the selected resource or active Tab.
            if kind == .repositories, visibleTab == .worktrees, let id = selections[kind] {
                await loadRepository(id, connection: connection)
            }
        } catch {
            guard !Task.isCancelled, generation == token else { return }
            errors[kind] = Self.explain(error)
        }
    }
    func loadRepository(_ id: String, connection: PadConnection) async {
        repositoryRevision += 1
        let version = repositoryRevision, token = generation
        if repository?.repository.id != id { repository = nil }
        repositoryError = ""
        do {
            let api = ClientControlAPI(transport: try await connection.transport())
            let result = try await api.repository(id)
            guard !Task.isCancelled, generation == token, version == repositoryRevision,
                  selections[.repositories] == id else { return }
            if repository != result { repository = result }
        } catch {
            guard !Task.isCancelled, generation == token, version == repositoryRevision else { return }
            repositoryError = Self.explain(error)
        }
    }
    static func explain(_ error: Error) -> String {
        switch error {
        case ClientConnectionError.httpStatus(403): "Mac 拒绝了这项请求，请刷新后重试。"
        case ClientConnectionError.httpStatus(404): "此资源或接口不可用，请检查 Mac 后端版本。"
        case ClientConnectionError.httpStatus(401): "设备授权已失效，请重新连接。"
        default: "同步失败，已保留上次数据。请重试。"
        }
    }
}
