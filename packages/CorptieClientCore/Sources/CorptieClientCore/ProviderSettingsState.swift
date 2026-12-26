import Foundation
import Observation

public struct ProviderSettingsHost: Identifiable, Sendable {
    public let id: String
    public let name: String
    public let isLocal: Bool
    public let principalID: UUID?
    let expectedServer: String?
    let connect: @MainActor @Sendable () async throws -> BackendTransport

    public init(id: String, name: String, isLocal: Bool = false, expectedServer: String? = nil, principalID: UUID? = nil,
                connect: @escaping @MainActor @Sendable () async throws -> BackendTransport) {
        self.id = id.lowercased()
        self.name = name
        self.isLocal = isLocal
        self.expectedServer = expectedServer
        self.principalID = principalID
        self.connect = connect
    }
}

public struct ProviderQuotaDestination: Equatable, Sendable {
    public let id = UUID()
    public let hostID: String?
    public let providerID: String?
    public init(hostID: String? = nil, providerID: String?) {
        self.hostID = hostID?.lowercased()
        self.providerID = providerID == "codex" ? "codex-app-server" : providerID
    }
}

@Observable @MainActor
public final class ProviderSettingsState {
    public enum Section: Hashable, Sendable { case engines, quotas }

    public private(set) var hosts: [ProviderSettingsHost] = []
    public private(set) var host: ProviderSettingsHost?
    public private(set) var pendingHost: ProviderSettingsHost?
    public private(set) var section = Section.engines
    public private(set) var catalog: ProviderEngineCatalog?
    public private(set) var groups: [ProviderQuotaGroup] = []
    public private(set) var drafts: [String: ProviderEngineSelection] = [:]
    public private(set) var loading = false
    public private(set) var common: ProviderCommonSettings?
    public var hasChanges: Bool { !drafts.isEmpty || common?.dirty == true }
    public var saving: Bool { savingEngine || common?.saving != nil }
    private var savingEngine = false
    public private(set) var offline = false
    public private(set) var needsReview = false
    public private(set) var requestID = 0
    public var filter: String?
    public var showsShortWindow: Bool { groups.contains { (filter == nil || $0.id == filter) && $0.hasShortWindow } }
    public var focusEngine: String?
    public var message: String?
    private var disconnectedID: String?
    private var serverID: String?
    private var pendingDestination: ProviderQuotaDestination?
    private var refreshRequested = false
    private var retryAccount: (String, String)?
    public private(set) var uncertainSave = false
    public func chooseProgram(engineID: String, path: String) async {
        guard let host, let catalog, !saving, !loading, !offline else { return }
        let ticket = requestID
        loading = true
        defer { if ticket == requestID { loading = false } }
        do {
            let api = ClientProviderSettingsAPI(transport: try await host.connect(), expectedHost: catalog.serverId)
            guard ticket == requestID else { return }
            let result = try await api.addProgram(serverId: catalog.serverId, providerId: engineID, path: path)
            guard ticket == requestID, let reference = result.pickedProgramId,
                  let engine = result.engines.first(where: { $0.id == engineID }) else { return }
            accept(result)
            var selected = selection(engine)
            selected.programId = reference
            drafts[engineID] = selected == engine.selection ? nil : selected
            message = nil
        } catch {
            guard ticket == requestID else { return }
            if let failure = error as? ClientServiceFailure, failure.statusCode == 400 {
                message = failure.message ?? "未能识别所选程序"
            } else { fail(error, saving: false) }
        }
    }

    public init() {}

    public func install(_ devices: [ProviderSettingsHost]) {
        var seen = Set<String>()
        hosts = devices.filter { seen.insert($0.id).inserted }
        if let next = pendingHost {
            if let updated = hosts.first(where: { $0.id == next.id }) { pendingHost = updated }
            else { cancelSwitch() }
        }
        if let current = host {
            if let updated = hosts.first(where: { $0.id == current.id }) {
                if updated.principalID != current.principalID || updated.expectedServer != current.expectedServer {
                    activate(updated)
                    message = "设备授权已更换，已清除原授权下的编辑内容"
                } else { host = updated }
            } else {
                // Revoking a route must never silently retarget a draft or a late reply.
                disconnectedID = current.id
                activate(nil)
                message = "所选设备已断开，请重新选择设备"
            }
        } else if let disconnectedID {
            if let restored = hosts.first(where: { $0.id == disconnectedID }) { activate(restored) }
        } else if let first = hosts.first {
            activate(first)
        }
    }

    public func open(_ destination: ProviderQuotaDestination) {
        guard !saving, let target = destination.hostID.flatMap({ id in hosts.first { $0.id == id } }) ?? hosts.first else { return }
        if let id = destination.hostID, target.id != id {
            message = "会话所属设备未连接"
            return
        }
        if host?.id != target.id && hasChanges {
            pendingDestination = destination
            pendingHost = target
            return
        }
        if host?.id != target.id { activate(target) }
        filter = destination.providerID
        show(.quotas)
    }

    public func select(_ next: ProviderSettingsHost) {
        guard !saving, next.id != host?.id, let next = hosts.first(where: { $0.id == next.id }) else { return }
        if !hasChanges { activate(next) }
        else { pendingHost = next }
    }

    public func cancelSwitch() {
        pendingDestination = nil
        pendingHost = nil
    }

    public func discard() {
        drafts.removeAll()
        needsReview = false
        message = nil
        if let next = pendingHost {
            let destination = pendingDestination
            activate(next)
            if let destination { open(destination) }
        }
    }

    private func activate(_ next: ProviderSettingsHost?) {
        cancelSwitch()
        common?.revoke()
        common = nil
        host = next
        if next != nil { disconnectedID = nil }
        filter = nil
        serverID = next?.expectedServer
        catalog = nil
        groups = []
        drafts = [:]
        focusEngine = nil
        message = nil
        offline = false
        needsReview = false
        uncertainSave = false
        if next == nil {
            requestID += 1
            loading = false
        } else { reload() }
    }

    public func show(_ section: Section, provider: String? = nil) {
        guard !saving else { return }
        self.section = section
        focusEngine = provider
        reload()
    }

    public func reload(refresh: Bool = false, account: (String, String)? = nil) {
        guard !saving else { return }
        refreshRequested = refresh
        retryAccount = account
        loading = host != nil
        requestID += 1
    }

    public func selection(_ engine: ProviderEngine) -> ProviderEngineSelection {
        drafts[engine.id] ?? engine.selection
    }

    public func stage(_ engine: ProviderEngine, _ edit: (inout ProviderEngineSelection) -> Void) {
        guard !saving, !offline, !needsReview, !loading else { return }
        var value = selection(engine)
        edit(&value)
        drafts[engine.id] = value == engine.selection ? nil : value
        message = nil
    }

    /// Management writes are already committed on the owning Mac. Only a newly
    /// added account becomes a draft selection, never a rename or reauthorization.
    public func localAccountsChanged(for engineID: String, addedAccountID: String?) {
        guard host?.isLocal == true, section == .engines, !saving,
              let engine = catalog?.engines.first(where: { $0.id == engineID }),
              engine.supportsAccountManagement == true else { return }
        if let id = addedAccountID, !engine.accounts.contains(where: { $0.id == id }) {
            stage(engine) { $0.accountId = id }
        }
        reload()
    }

    private func accept(_ result: ProviderEngineCatalog) {
        var remaining = drafts
        for engine in result.engines {
            guard let previous = catalog?.engines.first(where: { $0.id == engine.id }),
                  let value = remaining[engine.id] else { continue }
            let merged = value.rebased(from: previous.selection, onto: engine.selection)
            remaining[engine.id] = merged == engine.selection ? nil : merged
        }
        catalog = result
        serverID = result.serverId
        drafts = remaining
        needsReview = remaining.keys.contains { id in !result.engines.contains { $0.id == id } }
    }

    private func fail(_ error: Error, saving: Bool) {
        if let connection = error as? ClientConnectionError {
            switch connection {
            case .invalidCredential, .outsideEndpoint:
                groups = []
                catalog = nil
                common?.revoke()
                common = nil
                drafts.removeAll()
                cancelSwitch()
                offline = true
                message = "设备身份或连接已失效，请重新连接"
                return
            default: break
            }
        }
        if let failure = error as? ClientServiceFailure {
            if failure.statusCode == 401 || failure.statusCode == 403 {
                groups = []
                catalog = nil
                common?.revoke()
                common = nil
                drafts.removeAll()
                cancelSwitch()
                offline = true
                message = "设备连接已失效，请重新连接"
                return
            }
            if failure.statusCode == 409 || failure.statusCode == 400 {
                needsReview = true
                message = failure.message ?? "配置已更改，请重新载入后核对"
                return
            }
        }
        offline = true
        uncertainSave = saving || uncertainSave
        message = uncertainSave ? "尚未收到保存确认，请重新读取原设备核对" : "设备离线或读取失败，暂时无法更新"
    }

    public func load() async {
        guard let host, !saving else { return }
        let ticket = requestID
        let refresh = refreshRequested
        let retry = retryAccount
        let previous = offline || needsReview
        refreshRequested = false
        retryAccount = nil
        loading = true
        defer { if ticket == requestID { loading = false } }
        do {
            let transport = try await host.connect()
            guard ticket == requestID, !Task.isCancelled else { return }
            let api = ClientProviderSettingsAPI(transport: transport, expectedHost: serverID)
            switch section {
            case .engines:
                let result = try await api.readEngines()
                guard ticket == requestID, !Task.isCancelled else { return }
                if !previous, let original = catalog, !drafts.isEmpty,
                   original.engines.contains(where: { old in
                       guard let value = drafts[old.id] else { return false }
                       guard let latest = result.engines.first(where: { $0.id == old.id }) else { return true }
                       let changed = value.difference(from: old.selection)
                       return (changed.enabled != nil && old.enabled != latest.enabled && value.enabled != latest.enabled)
                           || (changed.programId != nil && old.programId != latest.programId && value.programId != latest.programId)
                           || (changed.accountId != nil && old.accountId != latest.accountId && value.accountId != latest.accountId)
                           || (changed.sourceId != nil && old.sourceId != latest.sourceId && value.sourceId != latest.sourceId)
                   }) {
                    needsReview = true
                    message = "目标设备上的设置已更改，请重新载入后核对"
                    return
                }
                if let common {
                    common.reconnect(transport, name: host.name)
                } else {
                    common = ProviderCommonSettings(transport: transport, serverID: result.serverId, name: host.name) { [weak self] error in
                        self?.fail(error, saving: false)
                    }
                }
                accept(result)
                message = previous && !drafts.isEmpty ? "已载入设备现值，请核对未保存的修改" : nil
                if uncertainSave && drafts.isEmpty { message = "当前设置与提交值一致" }
                uncertainSave = false
            case .quotas:
                let snapshot = try await api.readQuotaOverview()
                guard ticket == requestID, !Task.isCancelled else { return }
                serverID = snapshot.serverId
                if !uncertainSave && !needsReview { message = nil }
                await publish(snapshot, ticket: ticket)
                guard ticket == requestID, !Task.isCancelled else { return }
                if refresh || snapshot.groups.contains(where: { $0.accounts.contains { $0.state == "pending" || $0.state == "stale" } }) {
                    let updated = try await api.refreshQuota(serverId: snapshot.serverId, providerId: retry?.0 ?? (refresh ? filter : nil),
                                                             accountId: retry?.1)
                    await publish(updated, ticket: ticket)
                }
            }
            if ticket == requestID { offline = false }
        } catch {
            guard ticket == requestID, !Task.isCancelled else { return }
            fail(error, saving: false)
        }
    }

    private func publish(_ response: ProviderQuotaOverview, ticket: Int) async {
        let rows = await Self.project(response)
        guard ticket == requestID, !Task.isCancelled else { return }
        if let filter, !rows.contains(where: { $0.id == filter }) {
            self.filter = nil
            message = "该设备没有对应的引擎，已显示全部"
        }
        groups = rows
        offline = false
    }

    nonisolated private static func project(_ response: ProviderQuotaOverview) async -> [ProviderQuotaGroup] {
        ProviderQuotaGroup.project(response.groups)
    }

    public func save() async {
        guard let host, let catalog, !loading, !offline, !saving, !uncertainSave, !needsReview, !drafts.isEmpty else { return }
        let changes = catalog.engines.compactMap { engine in
            drafts[engine.id].map { ProviderEngineChange(engine: engine, selection: $0) }
        }
        guard changes.count == drafts.count else { return }
        let ticket = requestID
        savingEngine = true
        defer { savingEngine = false }
        message = nil
        do {
            let api = ClientProviderSettingsAPI(transport: try await host.connect(), expectedHost: catalog.serverId)
            guard ticket == requestID else { return }
            let result = try await api.saveChanges(serverId: catalog.serverId, changes: changes)
            guard ticket == requestID else { return }
            accept(result)
            let waiting = result.outcomes?.contains { $0.state == "waiting" } == true
            message = result.message ?? (!drafts.isEmpty ? "部分设置尚未生效，请核对后重试" :
                "已保存到 " + host.name + (waiting ? "，等待生效" : ""))
            savingEngine = false
            groups = []
            if !hasChanges && result.message == nil && pendingHost != nil { discard() }
            else if section == .quotas { reload() }
        } catch {
            guard ticket == requestID else { return }
            fail(error, saving: true)
        }
    }
}
