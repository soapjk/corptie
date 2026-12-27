import Foundation
import Observation

public struct CreationSettingsDraft: Encodable, Equatable, Sendable {
    let serverId: String
    let revision: String
    public var value: TaskCreationDefaults
    public var permissions: ComposerPermissionChoice
    public var permissionOverrides: [String: ComposerPermissionChoice]

    public init(_ settings: TaskCreationSettings) {
        serverId = settings.serverId
        revision = settings.revision
        value = settings.value
        permissions = settings.permissions
        permissionOverrides = settings.permissionOverrides
    }
}

public struct BudgetSettingsDraft: Encodable, Equatable, Sendable {
    public var enabled: Bool
    public var limit: Int

    init(_ settings: BudgetSettings) {
        enabled = settings.enabled
        limit = settings.limit
    }
}

/// One verified connection. A reply can only update the draft belonging to that connection.
@Observable @MainActor
public final class ProviderCommonSettings {
    public enum Section: CaseIterable, Sendable { case creation, budget, foundation }

    public let serverID: String
    public private(set) var name: String
    public private(set) var generation = 0
    public private(set) var catalog: TaskCreationSettings?
    public var creation: CreationSettingsDraft?
    public var budget: BudgetSettingsDraft?
    public var model = FoundationModelConfiguration()
    public var apiKey = "" { didSet { if !apiKey.isEmpty { clearKey = false } } }
    public var clearKey = false { didSet { if clearKey { apiKey = "" } } }
    public private(set) var saving: Section?
    public private(set) var notices: [Section: String] = [:]
    private var savedBudget: BudgetSettings?
    private var savedModel: FoundationSettings?
    private var pending = Set<Section>()
    private var loadedSections = Set<Section>()
    private var transport: BackendTransport
    private var revoked = false
    private let invalidateAccess: (Error) -> Void

    init(transport: BackendTransport, serverID: String, name: String, invalidateAccess: @escaping (Error) -> Void) {
        self.transport = transport
        self.serverID = serverID
        self.name = name
        self.invalidateAccess = invalidateAccess
    }

    func reconnect(_ next: BackendTransport, name: String) {
        self.name = name
        transport = next
        pending.removeAll()
        loadedSections.removeAll()
        generation += 1
    }

    func revoke() {
        revoked = true
        generation += 1
        apiKey = ""
        clearKey = false
    }

    public var dirty: Bool { Section.allCases.contains(where: { changed($0) }) }
    public var savedAddress: String? { savedModel?.value.baseURL }
    public var canEditAPI: Bool { savedModel?.canEditAPI == true }

    public func changed(_ section: Section) -> Bool {
        switch section {
        case .creation: creation != catalog.map(CreationSettingsDraft.init)
        case .budget: budget != savedBudget.map(BudgetSettingsDraft.init)
        case .foundation: savedModel.map { $0.value != model || !apiKey.isEmpty || clearKey } ?? false
        }
    }

    public func loaded(_ section: Section) -> Bool {
        switch section {
        case .creation: catalog != nil
        case .budget: savedBudget != nil
        case .foundation: savedModel != nil
        }
    }

    public func readOnly(_ section: Section) -> Bool {
        switch section {
        case .creation: catalog?.readOnly != false
        case .budget: savedBudget?.readOnly != false
        case .foundation: savedModel?.readOnly != false
        }
    }

    public func busy(_ section: Section) -> Bool { pending.contains(section) || saving == section }

    public var validationError: String? {
        if model.mode == "provider" && model.providerId.isEmpty { return "请选择 Provider" }
        guard model.mode == "api" else { return nil }
        guard canEditAPI else { return "当前设备授权不允许配置第三方 API" }
        guard let url = URLComponents(string: model.baseURL.trimmingCharacters(in: .whitespacesAndNewlines)),
              let host = url.host, !host.isEmpty,
              url.user == nil, url.password == nil, url.query == nil, url.fragment == nil,
              url.scheme == "https" || (url.scheme == "http" && ["localhost", "127.0.0.1", "[::1]", "::1"].contains(host)) else {
            return "请使用不含凭据或查询参数的 HTTPS 地址，仅本机允许 HTTP"
        }
        return model.model.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "请输入 API 模型 ID" : nil
    }

    private func check(_ server: String, _ ticket: Int) throws {
        guard !revoked, generation == ticket else { throw CancellationError() }
        guard serverID == server else { throw ClientConnectionError.outsideEndpoint }
    }

    public func models(_ providerID: String) async throws -> TaskCreationSettings {
        guard !revoked else { throw ClientConnectionError.invalidCredential }
        let ticket = generation
        let settings = try await ClientTaskDefaultsAPI(transport: transport).readTaskDefaults(providerId: providerID)
        try check(settings.serverId, ticket)
        guard settings.selectedProviderId == providerID, settings.modelError == nil else { throw ClientConnectionError.invalidResponse }
        return settings
    }

    public func load(_ section: Section, discarding: Bool = false) async {
        guard !revoked, !busy(section), discarding || (!changed(section) && !loadedSections.contains(section)) else { return }
        let ticket = generation
        pending.insert(section)
        defer { if ticket == generation { pending.remove(section) } }
        do {
            switch section {
            case .creation:
                let result = try await ClientTaskDefaultsAPI(transport: transport).readTaskDefaults()
                try check(result.serverId, ticket)
                catalog = result
                creation = CreationSettingsDraft(result)
            case .budget:
                let result = try await ClientVerificationBudgetAPI(transport: transport, paired: true).defaults()
                try check(result.serverId, ticket)
                savedBudget = result
                budget = BudgetSettingsDraft(result)
            case .foundation:
                let result = try await ClientFoundationModelAPI(transport: transport).configuration()
                try check(result.serverId, ticket)
                savedModel = result
                model = result.value
                apiKey = ""
                clearKey = false
            }
            loadedSections.insert(section)
            notices[section] = nil
        } catch {
            if generation == ticket && !Task.isCancelled { failed(section, error, writing: false) }
        }
    }

    public func save(_ section: Section) async {
        guard changed(section) else { return }
        _ = await persist(section, creation: creation)
    }

    /// A modal edits a private copy. Never submit a second, unsaved change or
    /// publish the proposal to the page before the device acknowledges it.
    public func saveCreation(_ proposal: CreationSettingsDraft) async -> Bool {
        guard let creation, !changed(.creation), proposal != creation,
              proposal.serverId == serverID, proposal.revision == creation.revision else { return false }
        return await persist(.creation, creation: proposal)
    }

    private func persist(_ section: Section, creation: CreationSettingsDraft?) async -> Bool {
        guard !revoked, saving == nil, !busy(section), !readOnly(section),
              section != .foundation || validationError == nil else { return false }
        let ticket = generation
        saving = section
        defer { saving = nil }
        do {
            switch section {
            case .creation:
                guard let creation else { return false }
                let result = try await ClientTaskDefaultsAPI(transport: transport).saveTaskDefaults(creation)
                try check(result.serverId, ticket)
                catalog = result
                self.creation = CreationSettingsDraft(result)
            case .budget:
                let result = try await ClientVerificationBudgetAPI(transport: transport, paired: true).defaults(budget, before: savedBudget)
                try check(result.serverId, ticket)
                savedBudget = result
                budget = BudgetSettingsDraft(result)
            case .foundation:
                guard let savedModel else { return false }
                let result = try await ClientFoundationModelAPI(transport: transport).save(model, before: savedModel,
                    apiKey: clearKey ? "" : (apiKey.isEmpty ? nil : apiKey))
                try check(result.serverId, ticket)
                self.savedModel = result
                model = result.value
                apiKey = ""
                clearKey = false
                if result.refreshFailed == true {
                    notices[section] = "已保存到 \(name)，部分后台任务未能刷新"
                    return true
                }
            }
            notices[section] = "已保存到 " + name
            return true
        } catch {
            if generation == ticket { failed(section, error, writing: true) }
            return false
        }
    }

    private func failed(_ section: Section, _ error: Error, writing: Bool) {
        if let failure = error as? ClientServiceFailure {
            // Only an inline draft survives dismissal of a scene editor.
            let noCreationDraft = section == .creation && !changed(section)
            switch failure.statusCode {
            case 401, 403: invalidateAccess(error)
            case 409:
                notices[section] = noCreationDraft ? "设备上的配置已变化，请重新载入。"
                    : "设备上的配置已变化，已保留修改。请核对后放弃修改并重新读取。"
            case 400: notices[section] = "设备拒绝了配置，请核对模型、权限或输入内容。"
            default:
                notices[section] = noCreationDraft ? "设备暂时无法处理请求，请稍后重试。"
                    : "设备暂时无法处理请求，已保留修改。"
            }
        } else if let reason = error as? ClientConnectionError {
            switch reason {
            case .outsideEndpoint, .invalidCredential: invalidateAccess(error)
            default: notices[section] = writing ? "未收到保存确认，请重新读取原设备核对。" : "设备配置读取失败。"
            }
        } else {
            notices[section] = writing ? "未收到保存确认，请重新读取原设备核对。" : "无法读取设备配置，请检查连接。"
        }
    }
}
