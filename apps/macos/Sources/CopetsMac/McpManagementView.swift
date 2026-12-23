import CorptieClientCore
import Foundation
import CryptoKit
import SwiftUI
import CorptieConversation

struct ManagedMcpServer: Decodable, Identifiable {
    let serverId: String
    let name: String
    let url: String
    let transport: String
    let command: String?
    let args: [String]
    let cwd: String?
    let enabled: Bool
    let builtin: Bool?
    let defaultEnabled: Bool?
    let toolCount: Int
    let assignmentCount: Int
    let verifiedAt: String
    let lastCheckedAt: String?
    let lastCheckStatus: String
    let lastErrorCode: String?
    let observedToolNames: [String]
    let sourceKind: String?
    let sourceLocator: String?
    let sourceRevision: String?
    let packageHash: String?
    let configRevision: Int
    let hasCredentials: Bool
    let credentialNames: [String]
    var id: String { serverId }
    var toolCountLabel: String {
        if lastCheckStatus == "authentication_required" { return "待填写凭证，工具尚未验证" }
        if lastCheckStatus == "not_checked" { return "工具数量待检测" }
        if lastCheckStatus != "available" {
            return observedToolNames.isEmpty ? "工具数量尚未确认" : "上次检测：\(toolCount) 个工具"
        }
        return "\(toolCount) 个工具"
    }
    var toolCheckLabel: String {
        if lastCheckStatus == "authentication_required" { return "待填写凭证，尚未验证工具列表" }
        if lastCheckStatus == "not_checked" { return "尚未检测工具列表" }
        return lastCheckStatus == "available" ? "工具列表检测成功" : "工具列表检测失败"
    }
}

private struct McpCredentialInput: Identifiable {
    let id = UUID()
    var name = ""
    var value = ""

    init(name: String = "", value: String = "") {
        self.name = name
        self.value = value
    }
}

private struct McpCredentialFields: View {
    let kind: String
    @Binding var rows: [McpCredentialInput]

    var body: some View {
        Section(kind == "stdio" ? L10n("环境变量（存入 macOS Keychain）") : L10n("请求 Header（存入 macOS Keychain）")) {
            ForEach($rows) { $row in
                HStack {
                    TextField(kind == "stdio" ? L10n("变量名") : L10n("Header 名称"), text: $row.name)
                        .accessibilityLabel(kind == "stdio" ? L10n("环境变量名") : L10n("请求 Header 名称"))
                    SecureField(L10n("凭证值"), text: $row.value)
                        .accessibilityLabel(L10nFormat("凭证值：%@", row.name.isEmpty ? L10n("未命名") : row.name))
                    Button {
                        rows.removeAll(where: { $0.id == row.id })
                    } label: {
                        Image(systemName: "minus.circle")
                    }
                    .buttonStyle(.corptieInline)
                    .accessibilityLabel(L10nFormat("删除 %@ 凭证", row.name.isEmpty ? L10n("未命名") : row.name))
                }
            }
            Button(L10n(kind == "stdio" ? "添加环境变量" : "添加请求 Header")) {
                rows.append(McpCredentialInput())
            }
            .buttonStyle(.corptieActionRow)
            .disabled(rows.count >= 16)
            Text(L10n("凭证值不会显示在 Server 列表或配置编辑页。"))
                .font(.caption).foregroundStyle(.secondary)
        }
    }
}

private func mcpCredentialConfig(_ rows: [McpCredentialInput], transport: String) -> [String: Any] {
    guard !rows.isEmpty else { return [:] }
    return [transport == "stdio" ? "env" : "headers":
        Dictionary(rows.map { ($0.name.trimmingCharacters(in: .whitespaces), $0.value) },
                   uniquingKeysWith: { first, _ in first })]
}

private func validMcpCredentials(_ rows: [McpCredentialInput], transport: String) -> Bool {
    guard rows.count <= 16 else { return false }
    let names = rows.map { $0.name.trimmingCharacters(in: .whitespaces) }
    let normalized = transport == "stdio" ? names : names.map { $0.lowercased() }
    return Set(normalized).count == rows.count
        && rows.allSatisfy { !$0.name.trimmingCharacters(in: .whitespaces).isEmpty && !$0.value.isEmpty }
}

private struct McpServerListEnvelope: Decodable { let servers: [ManagedMcpServer] }
private struct McpServerEnvelope: Decodable { let server: ManagedMcpServer }
private struct McpDeletionImpactEnvelope: Decodable {
    struct Impact: Decodable {
        struct AssignedRole: Decodable { let roleId: String; let name: String     // Legacy transport names remain stable; business code uses Role.
    enum CodingKeys: String, CodingKey {
        case roleId = "agentId"
        case name
    }
}
        let serverId: String
        let canRemove: Bool
        let assignedAgents: [AssignedRole]
        let managedPackageCopies: Int
        let credentialReferences: Int
        let originalSourceWillBeDeleted: Bool
    }
    let impact: Impact
}
private struct McpRuntimeEventsEnvelope: Decodable {
    struct Event: Decodable, Identifiable {
        let eventId: String
        let logicalSessionId: String?
        let bindingId: String?
        let stage: String
        let status: String
        let errorCode: String?
        let toolName: String?
        let toolCount: Int?
        let createdAt: String
        var id: String { eventId }
    }
    let events: [Event]
}
private struct McpAssignmentListEnvelope: Decodable {
    struct Detail: Decodable {
        let serverId: String
        let hasOwnCredentials: Bool
        let credentialNames: [String]
        let toolAllowlist: [String]?
    }
    let serverIds: [String]
    let assignments: [Detail]
}
private struct McpAssignmentCredentialTarget: Identifiable {
    let server: ManagedMcpServer
    let roleId: String
    let agentName: String
    let detail: McpAssignmentListEnvelope.Detail?
    var id: String { "\(roleId):\(server.serverId)" }
}
private struct McpAssignmentToolTarget: Identifiable {
    let server: ManagedMcpServer
    let roleId: String
    let agentName: String
    let toolAllowlist: [String]?
    var id: String { "\(roleId):\(server.serverId)" }
}
private struct McpAssignmentEnvelope: Decodable {
    struct Assignment: Decodable { let serverId: String; let assigned: Bool }
    let assignment: Assignment
}
private struct McpVerificationEnvelope: Decodable {
    struct Verification: Decodable { let toolCount: Int; let toolNames: [String] }
    let verification: Verification
}

// Runtime readiness comes from this endpoint, never from registry verification or tools/list.
struct ComputerUsePresetEnvelope: Decodable {
    struct Runtime: Decodable {
        let status: String
        let engine: String?
        let message: String?
        let permissions: Permissions?
        let surfaces: Surfaces?

        struct Surfaces: Decodable {
            let computer: Surface?
            let browser: Surface?
        }
        struct Surface: Decodable {
            let supported: Bool?
            let configured: Bool?
            let connected: Bool?
            let ready: Bool?
            let status: String?
            let reasonCode: String?
            let permissionStatus: String?

            var label: String {
                switch status {
                case "unsupported": return "当前引擎不支持浏览器专用通道"
                case "missing_component": return "缺少浏览器组件"
                case "protocol_incompatible": return "浏览器组件版本尚不兼容"
                case "not_checked": return "浏览器接口已配置，连接与授权需在 Session 中检测"
                case "permissions_unknown": return "桌面接口已配置，系统权限待确认"
                case "connected": return "已连接；网站操作仍需相应授权"
                case "disconnected": return "未连接浏览器，请检查扩展"
                case "check_failed": return "浏览器连接检测失败"
                default: return status ?? "尚未检测"
                }
            }
        }

        enum Permissions: Decodable {
            case state(String)
            case granted(Bool)
            case details([String: Permissions])

            init(from decoder: Decoder) throws {
                let container = try decoder.singleValueContainer()
                if let state = try? container.decode(String.self) { self = .state(state) }
                else if let granted = try? container.decode(Bool.self) { self = .granted(granted) }
                else if let details = try? container.decode([String: Permissions].self) { self = .details(details) }
                else { self = .state("unknown") }
            }

            var label: String {
                switch self {
                case .state("unknown"): return "尚未确认"
                case .state("granted"), .granted(true): return "已授权"
                case .state("denied"), .granted(false): return "未授权"
                case .state("required"): return "待授权"
                case .state(let value): return value
                case .details(let values):
                    return values.isEmpty ? "尚未确认" : values.sorted { $0.key < $1.key }.map {
                        "\($0.key == "accessibility" ? "辅助功能" : ["screenCapture", "screenRecording"].contains($0.key) ? "屏幕录制" : $0.key)：\($0.value.label)"
                    }.joined(separator: "；")
                }
            }
        }

        var engineLabel: String {
            switch engine {
            case "official": return "官方引擎"
            case "independent": return "独立引擎"
            default: return "尚未确定"
            }
        }

        var statusLabel: String {
            switch status {
            case "dependencies_available": return "已找到依赖，操作能力待确认"
            case "ready", "available": return "运行环境就绪，实际操作以权限及调用结果为准"
            case "permission_required", "permissions_required", "unauthorized": return "需要授权"
            case "missing_components": return "缺少组件"
            case "startup_failed": return "启动失败"
            default: return status
            }
        }

        var permissionGuidance: String {
            switch engine {
            case "official":
                return "请按官方 App 的提示，为其实际申请权限的 App 或进程授予屏幕录制、辅助功能权限。"
            case "independent":
                return "请按独立引擎的提示，为 macOS 实际列出的权限申请进程授权；不要将授权主体默认为官方 App。"
            default:
                return "确认所用引擎后，再按 macOS 显示的实际申请主体授权。"
            }
        }
    }
    // Preserve the legacy config shape for older backends; it is not an installation action.
    struct Configuration: Decodable {
        let name: String
        let transport: String
        let command: String
        let args: [String]
        let cwd: String?
        let env: [String: String]
        let runtimeProfile: String?
    }
    let runtime: Runtime
    let config: Configuration?
}
private struct McpPackageDiscoveryEnvelope: Decodable {
    struct Discovery: Decodable {
        struct Candidate: Decodable, Identifiable {
            let serverName: String
            let transport: String
            let requiresConfiguration: Bool
            let credentialNames: [String]
            let command: String?
            let args: [String]
            let url: String?
            var id: String { serverName }
        }
        let sourceType: String
        let source: String
        let sourceRevision: String?
        let descriptorPath: String
        let contentHash: String
        let candidates: [Candidate]
    }
    let discovery: Discovery
}

private struct McpPackageVersionsEnvelope: Decodable {
    struct Version: Decodable, Identifiable {
        let revision: Int
        let current: Bool
        let transport: String
        let sourceKind: String
        let sourceLocator: String?
        let sourceRevision: String?
        let packageHash: String?
        let credentialNames: [String]
        let credentialsAvailable: Bool
        let retainedAt: String
        var id: Int { revision }
    }
    let versions: [Version]
}

private struct McpSessionAvailabilityEnvelope: Decodable {
    struct Availability: Decodable {
        struct Server: Decodable, Identifiable {
            let serverName: String
            let serverLabel: String
            let domainId: String
            let available: Bool
            let errorCode: String?
            let toolNames: [String]
            var id: String { domainId }
        }
        struct DeclaredSkill: Decodable { let skillId: String; let name: String }
        struct Receipt: Decodable {
            let status: String
            let errorCode: String?
            let toolName: String?
            let createdAt: String
        }
        struct StandaloneAssignment: Decodable, Identifiable {
            let serverId: String
            let name: String
            let lastToolsList: Receipt?
            let lastSessionCall: Receipt?
            var id: String { serverId }
        }
        let sessionName: String
        let roleId: String?
        let bindingId: String?
        let status: String
        let errorCode: String?
        let logicalSessionId: String
        let canRetryTools: Bool?
        let toolError: String?
        let toolHostStatus: String
        let servers: [Server]
        let declaredSkills: [DeclaredSkill]?
        let standaloneAssignments: [StandaloneAssignment]?
        // Legacy transport names remain stable; business code uses Role.
    enum CodingKeys: String, CodingKey {
        case sessionName
        case roleId = "agentId"
        case bindingId
        case status
        case errorCode
        case logicalSessionId, canRetryTools, toolError
        case toolHostStatus
        case servers
        case declaredSkills
        case standaloneAssignments
    }
}
    let availability: Availability
}

@MainActor
private final class McpManagementModel: ObservableObject {
    @Published private(set) var servers: [ManagedMcpServer] = []
    @Published private(set) var assignedIDs: Set<String> = []
    @Published private(set) var assignmentDetails: [String: McpAssignmentListEnvelope.Detail] = [:]
    @Published private(set) var isLoading = false
    @Published private(set) var isWorking = false
    @Published private(set) var isDiagnosing = false
    @Published var errorMessage: String?

    private let baseURL = CorptieAppEnvironment.backendBaseURL
    private let decoder = JSONDecoder()
    private var loadGeneration = UUID()

    func load(roleId: String?) async {
        let generation = UUID()
        loadGeneration = generation
        isLoading = true
        defer { if loadGeneration == generation { isLoading = false } }
        do {
            let loadedServers = try await request("mcp-servers", as: McpServerListEnvelope.self).servers
            let loadedAssignments: Set<String>
            let loadedDetails: [String: McpAssignmentListEnvelope.Detail]
            if let roleId {
                let response = try await request(
                    "agents/\(roleId)/mcp-servers", as: McpAssignmentListEnvelope.self
                )
                loadedAssignments = Set(response.serverIds)
                loadedDetails = Dictionary(uniqueKeysWithValues: response.assignments.map { ($0.serverId, $0) })
            } else {
                loadedAssignments = []
                loadedDetails = [:]
            }
            guard loadGeneration == generation, !Task.isCancelled else { return }
            servers = loadedServers
            assignedIDs = loadedAssignments
            assignmentDetails = loadedDetails
            errorMessage = nil
        } catch {
            ClientFailureDiagnostics.log(error, operation: "McpManagementView." + #function)
            if loadGeneration == generation, !Task.isCancelled { errorMessage = error.localizedDescription }
        }
    }

    func check(_ server: ManagedMcpServer, roleId: String?) async {
        isWorking = true
        defer { isWorking = false }
        do {
            _ = try await request("mcp-servers/\(server.serverId)/verify", method: "POST",
                                  as: McpServerEnvelope.self)
            await load(roleId: roleId)
        } catch {
            ClientFailureDiagnostics.log(error, operation: "McpManagementView." + #function)
            errorMessage = error.localizedDescription
        }
    }

    func install(config: [String: Any], roleId: String?, installRequestId: String) async -> Bool {
        isWorking = true
        defer { isWorking = false }
        do {
            var body = config
            body["installRequestId"] = installRequestId
            let result = try await request("mcp-servers", method: "POST", body: body,
                                           as: McpServerEnvelope.self)
            await load(roleId: roleId)
            if result.server.lastCheckStatus != "authentication_required" {
                OperationNotificationManager.shared.complete(.init(category: .mcp, outcome: .succeeded, name: "MCP installation"))
            }
            return true
        } catch {
            OperationNotificationManager.shared.complete(.init(category: .mcp, outcome: OperationNotificationOutcome.errorOutcome(error), name: "MCP installation"))
            errorMessage = error.localizedDescription
            return false
        }
    }

    func verify(config: [String: Any]) async -> McpVerificationEnvelope.Verification? {
        isWorking = true
        defer { isWorking = false }
        do {
            let result = try await request("mcp-servers/verify", method: "POST", body: config,
                                           as: McpVerificationEnvelope.self)
            errorMessage = nil
            return result.verification
        } catch {
            ClientFailureDiagnostics.log(error, operation: "McpManagementView." + #function)
            errorMessage = error.localizedDescription
            return nil
        }
    }

    @Published private(set) var isDetectingComputerUse = false
    @Published private(set) var computerUseError: String?

    func detectComputerUse() async -> ComputerUsePresetEnvelope? {
        guard !isDetectingComputerUse else { return nil }
        isDetectingComputerUse = true
        defer { isDetectingComputerUse = false }
        do {
            let result = try await request("mcp-servers/computer-use", as: ComputerUsePresetEnvelope.self)
            guard !Task.isCancelled else { return nil }
            computerUseError = nil
            return result
        } catch {
            ClientFailureDiagnostics.log(error, operation: "McpManagementView." + #function)
            if !Task.isCancelled { computerUseError = error.localizedDescription }
            return nil
        }
    }

    func discoverPackage(sourceType: String, source: String) async -> McpPackageDiscoveryEnvelope.Discovery? {
        isWorking = true
        defer { isWorking = false }
        do {
            let result = try await request("mcp-servers/discover", method: "POST",
                                           body: ["sourceType": sourceType, "source": source],
                                           as: McpPackageDiscoveryEnvelope.self)
            errorMessage = nil
            return result.discovery
        } catch {
            ClientFailureDiagnostics.log(error, operation: "McpManagementView." + #function)
            errorMessage = error.localizedDescription
            return nil
        }
    }

    func installPackage(sourceType: String, source: String, serverName: String, contentHash: String,
                        sourceRevision: String?,
                        roleId: String?,
                        credentials: [String: Any], installRequestId: String) async -> Bool {
        isWorking = true
        defer { isWorking = false }
        do {
            var body: [String: Any] = [
                "sourceType": sourceType, "source": source, "serverName": serverName,
                "expectedContentHash": contentHash
            ]
            if let sourceRevision { body["expectedSourceRevision"] = sourceRevision }
            body.merge(credentials) { _, new in new }
            body["installRequestId"] = installRequestId
            _ = try await request("mcp-servers/package", method: "POST", body: body,
                                           as: McpServerEnvelope.self)
            await load(roleId: nil)
            OperationNotificationManager.shared.complete(.init(category: .mcp, outcome: .succeeded, name: "MCP installation"))
            return true
        } catch {
            OperationNotificationManager.shared.complete(.init(category: .mcp, outcome: OperationNotificationOutcome.errorOutcome(error), name: "MCP installation"))
            errorMessage = error.localizedDescription
            return false
        }
    }

    func packageVersions(_ server: ManagedMcpServer) async -> [McpPackageVersionsEnvelope.Version]? {
        do {
            return try await request("mcp-servers/\(server.serverId)/versions",
                                     as: McpPackageVersionsEnvelope.self).versions
        } catch {
            ClientFailureDiagnostics.log(error, operation: "McpManagementView." + #function)
            errorMessage = error.localizedDescription
            return nil
        }
    }

    func reconnectTools(_ id: String) async -> Bool {
        guard !isWorking else { return false }
        isWorking = true
        defer { isWorking = false }
        do {
            struct ResumeResponse: Decodable {}
            _ = try await request("sessions/\(id)/actions/resume", method: "POST", as: ResumeResponse.self)
            return true
        } catch {
            ClientFailureDiagnostics.log(error, operation: "McpManagementView." + #function)
            errorMessage = error.localizedDescription
            return false
        }
    }

    func diagnoseSession(_ reference: String) async -> McpSessionAvailabilityEnvelope.Availability? {
        isDiagnosing = true
        defer { isDiagnosing = false }
        do {
            var components = URLComponents(url: baseURL.appending(path: "mcp-availability"),
                                           resolvingAgainstBaseURL: false)
            components?.queryItems = [URLQueryItem(name: "session", value: reference)]
            guard let url = components?.url else {
                throw EntityLaunchError(message: "无法构造 Session 诊断请求。", code: "INVALID_INPUT")
            }
            let (data, response) = try await URLSession.shared.data(from: url)
            guard let http = response as? HTTPURLResponse else {
                throw EntityLaunchError(message: "Session 诊断未返回 HTTP 响应。", code: "INVALID_RESPONSE")
            }
            guard (200..<300).contains(http.statusCode) else {
                let envelope = try? decoder.decode(EntityErrorEnvelope.self, from: data)
                throw EntityLaunchError(message: envelope?.displayMessage ?? "Session 诊断失败。",
                                        code: envelope?.code)
            }
            guard !Task.isCancelled else { return nil }
            errorMessage = nil
            return try decoder.decode(McpSessionAvailabilityEnvelope.self, from: data).availability
        } catch {
            guard !Task.isCancelled else { return nil }
            errorMessage = error.localizedDescription
            return nil
        }
    }

    func updatePackage(_ server: ManagedMcpServer,
                       discovery: McpPackageDiscoveryEnvelope.Discovery,
                       serverName: String, credentials: [String: Any],
                       roleId: String?) async -> Bool {
        isWorking = true
        defer { isWorking = false }
        do {
            var body: [String: Any] = [
                "sourceType": discovery.sourceType, "source": discovery.source,
                "serverName": serverName, "expectedContentHash": discovery.contentHash,
                "expectedConfigRevision": server.configRevision
            ]
            if let revision = discovery.sourceRevision { body["expectedSourceRevision"] = revision }
            body.merge(credentials) { _, new in new }
            _ = try await request("mcp-servers/\(server.serverId)/package", method: "POST",
                                  body: body, as: McpServerEnvelope.self)
            await load(roleId: roleId)
            OperationNotificationManager.shared.complete(.init(category: .mcp, outcome: .succeeded, name: "MCP update"))
            return true
        } catch {
            OperationNotificationManager.shared.complete(.init(category: .mcp, outcome: OperationNotificationOutcome.errorOutcome(error), name: "MCP update"))
            errorMessage = error.localizedDescription
            return false
        }
    }

    func rollbackPackage(_ server: ManagedMcpServer, targetRevision: Int,
                         credentials: [String: Any], roleId: String?) async -> Bool {
        isWorking = true
        defer { isWorking = false }
        do {
            var body: [String: Any] = ["expectedConfigRevision": server.configRevision,
                                       "targetRevision": targetRevision]
            body.merge(credentials) { _, new in new }
            _ = try await request("mcp-servers/\(server.serverId)/rollback", method: "POST",
                                  body: body, as: McpServerEnvelope.self)
            await load(roleId: roleId)
            OperationNotificationManager.shared.complete(.init(category: .mcp, outcome: .succeeded, name: "MCP rollback"))
            return true
        } catch {
            OperationNotificationManager.shared.complete(.init(category: .mcp, outcome: OperationNotificationOutcome.errorOutcome(error), name: "MCP rollback"))
            errorMessage = error.localizedDescription
            return false
        }
    }

    func assign(_ server: ManagedMcpServer, to roleId: String, enabled: Bool) async {
        isWorking = true
        defer { isWorking = false }
        do {
            _ = try await request("agents/\(roleId)/mcp-servers/\(server.serverId)",
                                  method: enabled ? "PUT" : "DELETE", as: McpAssignmentEnvelope.self)
            await load(roleId: roleId)
        } catch {
            ClientFailureDiagnostics.log(error, operation: "McpManagementView." + #function)
            errorMessage = error.localizedDescription
        }
    }

    func setAssignmentCredentials(_ server: ManagedMcpServer, roleId: String,
                                  credentials: [String: Any]?, clear: Bool) async -> Bool {
        isWorking = true
        defer { isWorking = false }
        do {
            let body = clear ? ["clearCredentials": true] : (credentials ?? [:])
            _ = try await request("agents/\(roleId)/mcp-servers/\(server.serverId)",
                                  method: "PUT", body: body, as: McpAssignmentEnvelope.self)
            await load(roleId: roleId)
            return true
        } catch {
            ClientFailureDiagnostics.log(error, operation: "McpManagementView." + #function)
            errorMessage = error.localizedDescription
            return false
        }
    }

    func setAssignmentToolAllowlist(_ server: ManagedMcpServer, roleId: String,
                                    toolAllowlist: [String]?) async -> Bool {
        isWorking = true
        defer { isWorking = false }
        do {
            let value: Any = toolAllowlist.map { $0 as Any } ?? NSNull()
            _ = try await request("agents/\(roleId)/mcp-servers/\(server.serverId)",
                                  method: "PUT", body: ["toolAllowlist": value],
                                  as: McpAssignmentEnvelope.self)
            await load(roleId: roleId)
            return true
        } catch {
            ClientFailureDiagnostics.log(error, operation: "McpManagementView." + #function)
            errorMessage = error.localizedDescription
            return false
        }
    }

    func setEnabled(_ server: ManagedMcpServer, enabled: Bool, roleId: String?) async {
        isWorking = true
        defer { isWorking = false }
        do {
            _ = try await request("mcp-servers/\(server.serverId)", method: "PATCH",
                                  body: ["enabled": enabled], as: McpServerEnvelope.self)
            await load(roleId: roleId)
        } catch {
            ClientFailureDiagnostics.log(error, operation: "McpManagementView." + #function)
            errorMessage = error.localizedDescription
        }
    }

    func update(_ server: ManagedMcpServer, config: [String: Any], roleId: String?) async -> Bool {
        isWorking = true
        defer { isWorking = false }
        do {
            var body = config
            body["expectedConfigRevision"] = server.configRevision
            _ = try await request("mcp-servers/\(server.serverId)", method: "PATCH", body: body,
                                  as: McpServerEnvelope.self)
            await load(roleId: roleId)
            return true
        } catch {
            ClientFailureDiagnostics.log(error, operation: "McpManagementView." + #function)
            errorMessage = error.localizedDescription
            return false
        }
    }

    func remove(_ server: ManagedMcpServer, roleId: String?) async -> Bool {
        isWorking = true
        defer { isWorking = false }
        do {
            _ = try await request("mcp-servers/\(server.serverId)", method: "DELETE",
                                  as: McpRemovalEnvelope.self)
            await load(roleId: roleId)
            return true
        } catch {
            ClientFailureDiagnostics.log(error, operation: "McpManagementView." + #function)
            errorMessage = error.localizedDescription
            return false
        }
    }

    func deletionImpact(_ server: ManagedMcpServer) async -> McpDeletionImpactEnvelope.Impact? {
        isWorking = true
        defer { isWorking = false }
        do {
            return try await request("mcp-servers/\(server.serverId)/deletion-impact",
                                     as: McpDeletionImpactEnvelope.self).impact
        } catch {
            ClientFailureDiagnostics.log(error, operation: "McpManagementView." + #function)
            errorMessage = error.localizedDescription
            return nil
        }
    }

    func runtimeEvents(_ server: ManagedMcpServer) async -> [McpRuntimeEventsEnvelope.Event]? {
        do {
            let events = try await request("mcp-servers/\(server.serverId)/runtime-events?limit=50",
                                           as: McpRuntimeEventsEnvelope.self).events
            errorMessage = nil
            return events
        } catch {
            ClientFailureDiagnostics.log(error, operation: "McpManagementView." + #function)
            errorMessage = error.localizedDescription
            return nil
        }
    }

    private struct McpRemovalEnvelope: Decodable { let removed: Bool }

    private func request<T: Decodable>(_ path: String, method: String = "GET",
                                        body: [String: Any]? = nil, as type: T.Type) async throws -> T {
        var request = URLRequest(url: baseURL.appending(path: path))
        request.httpMethod = method
        if path == "mcp-servers/discover" || path == "mcp-servers/package"
            || (path.hasPrefix("mcp-servers/") && path.hasSuffix("/package")) {
            request.timeoutInterval = 150
        }
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONSerialization.data(withJSONObject: body)
        }
        let (data, response) = try await URLSession.shared.data(for: request)
        guard let http = response as? HTTPURLResponse else {
            throw EntityLaunchError(message: "MCP 请求未返回 HTTP 响应。", code: "INVALID_RESPONSE")
        }
        guard (200..<300).contains(http.statusCode) else {
            let envelope = try? decoder.decode(EntityErrorEnvelope.self, from: data)
            throw EntityLaunchError(message: envelope?.displayMessage ?? "MCP 操作失败（HTTP \(http.statusCode)）",
                                    code: envelope?.code)
        }
        return try decoder.decode(type, from: data)
    }
}

struct McpManagementView: View {
    let roles: [Role]
    @Environment(\.dismiss) private var dismiss
    @StateObject private var model = McpManagementModel()
    @State private var selectedRoleId = ""
    @State private var isAdding = false
    @State private var editingServer: ManagedMcpServer?
    @State private var versionedServer: ManagedMcpServer?
    @State private var eventServer: ManagedMcpServer?
    @State private var credentialTarget: McpAssignmentCredentialTarget?
    @State private var toolTarget: McpAssignmentToolTarget?
    @State private var removingServer: ManagedMcpServer?
    @State private var diagnosticSessionName = ""
    @State private var sessionAvailability: McpSessionAvailabilityEnvelope.Availability?

    private var selectedAgent: Role? { nil }

    var preferredSize = CGSize(width: 760, height: 620)
    @State private var showsDiagnostics = false
    @State private var diagnosticTask: Task<Void, Never>?
    init(roles: [Role], preferredSize: CGSize = CGSize(width: 760, height: 620),
         initialRoleId: String = "") {
        self.roles = roles
        self.preferredSize = preferredSize
        _selectedRoleId = State(initialValue: "")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 12) {
                Text("MCP Servers").font(
                    WorkbenchTypography.font(for: .pageTitle))
                Spacer(minLength: 0)
                Button(L10n("Add MCP"), systemImage: "plus") { isAdding = true }
                    .buttonStyle(.corptiePrimary).accessibilityIdentifier("mcp-add")
                Button(L10n("Close")) { dismiss() }.buttonStyle(.corptieInline).keyboardShortcut(.cancelAction)
                    .accessibilityIdentifier("mcp-close")
            }.padding(16)
            Divider()
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    ComputerUseStatusView(model: model)
                    Text(L10n("自带 MCP 随 App 提供并默认启用；其他 MCP 可安装后在 Session 能力面板中开启。"))
                        .font(.caption).foregroundStyle(.secondary)
                    loadingIndicator
                    DisclosureGroup(L10n("Check Session tools"), isExpanded: $showsDiagnostics) {
                        diagnostics.padding(.top, 8)
                    }
                    if let error = model.errorMessage {
                        Text(error).font(WorkbenchTypography.font(for: .help)).foregroundStyle(.red)
                            .textSelection(.enabled).accessibilityLabel(
                                L10nFormat("Error: %@", error))
                    }
                    if model.servers.isEmpty {
                        if model.isLoading {
                            ProgressView(L10n("Loading MCP Servers")).frame(maxWidth: .infinity)
                                .padding(24)
                        } else if model.errorMessage != nil {
                            Button(L10n("Retry")) {
                                Task { await model.load(roleId: selectedAgent?.roleId) }
                            }
                            .buttonStyle(.corptieAction)
                        } else {
                            ContentUnavailableView(
                                L10n("No MCP Servers"),
                                systemImage: "point.3.connected.trianglepath.dotted",
                                description: Text(
                                    "可添加其他 MCP；自带 Computer Use 状态见上方。"))
                        }
                    } else {
                        LazyVStack(alignment: .leading, spacing: 12) {
                            ForEach(model.servers) { server in serverRow(server) }
                        }
                    }
                }.padding(16)
            }.accessibilityIdentifier("mcp-server-list")
        }
        .frame(width: preferredSize.width, height: preferredSize.height)
        .background(Color(nsColor: .textBackgroundColor))
        .task(id: selectedRoleId) { await model.load(roleId: selectedAgent?.roleId) }
        .onChange(of: diagnosticSessionName) { _, _ in
            diagnosticTask?.cancel()
            sessionAvailability = nil
        }
        .onChange(of: showsDiagnostics) { _, expanded in
            if !expanded { diagnosticTask?.cancel() }
        }
        .onDisappear { diagnosticTask?.cancel() }
        .sheet(isPresented: $isAdding) {
            McpInstallView(model: model, roleId: selectedAgent?.roleId)
        }
        .sheet(item: $editingServer) { server in
            McpEditView(model: model, server: server, roleId: selectedAgent?.roleId)
        }
        .sheet(item: $versionedServer) { server in
            McpPackageVersionsView(model: model, server: server, roleId: selectedAgent?.roleId)
        }
        .sheet(item: $eventServer) { server in
            McpRuntimeEventsView(model: model, server: server)
        }
        .sheet(item: $credentialTarget) { target in
            McpAssignmentCredentialView(model: model, target: target)
        }
        .sheet(item: $toolTarget) { target in
            McpAssignmentToolView(model: model, target: target)
        }
        .sheet(item: $removingServer) { server in
            McpRemovalView(model: model, server: server, roleId: selectedAgent?.roleId)
        }
    }

    @ViewBuilder private var loadingIndicator: some View {
        if model.isLoading {
            ProgressView().controlSize(.small).accessibilityLabel(L10n("Loading MCP Servers"))
        }
    }

    private var diagnostics: some View {
        VStack(alignment: .leading, spacing: 8) {
            TextField(L10n("Session name or logical ID"), text: $diagnosticSessionName)
                .corptieTextField().accessibilityLabel(
                    L10n("Session name or logical ID"))
            HStack {
                Button(L10n("Check Session tools")) {
                    let requested = diagnosticSessionName.trimmingCharacters(
                        in: .whitespacesAndNewlines)
                    diagnosticTask?.cancel()
                    diagnosticTask = Task {
                        let result = await model.diagnoseSession(requested)
                        guard !Task.isCancelled,
                            diagnosticSessionName.trimmingCharacters(in: .whitespacesAndNewlines)
                                == requested
                        else { return }
                        sessionAvailability = result
                    }
                }
                .buttonStyle(.corptieAction)
                .disabled(
                    model.isDiagnosing
                        || diagnosticSessionName.trimmingCharacters(in: .whitespacesAndNewlines)
                            .isEmpty
                )
                if model.isDiagnosing { ProgressView().controlSize(.small) }
            }
            if let availability = sessionAvailability {
                VStack(alignment: .leading, spacing: 4) {
                    Text("\(availability.sessionName)：\(mcpAvailabilityLabel(availability.status))")
                        .font(WorkbenchTypography.font(for: .cardTitle))
                    Text("Tool Host：\(availability.toolHostStatus)")
                    Text(
                        "BOT：\(availability.roleId ?? "—") · Binding：\(availability.bindingId ?? "—")"
                    )
                    .textSelection(.enabled)
                    if let reason = availability.toolError { Text(reason).foregroundStyle(.red) }
                    if availability.canRetryTools == true && availability.toolHostStatus != "applied" {
                        Button(L10n("重试工具连接")) {
                            let id = availability.logicalSessionId
                            Task {
                                if await model.reconnectTools(id), sessionAvailability?.logicalSessionId == id {
                                    let result = await model.diagnoseSession(id)
                                    if sessionAvailability?.logicalSessionId == id { sessionAvailability = result }
                                }
                            }
                        }
                        .buttonStyle(.corptieAction)
                        .disabled(model.isWorking || model.isDiagnosing)
                    }
                    if let code = availability.errorCode { Text(code).foregroundStyle(.red) }
                    if availability.status == "assigned_mcp_unresolved" {
                        Text(
                            "已开启 Skill：\((availability.declaredSkills ?? []).map(\.name).joined(separator: "、"))"
                        )
                    }
                    ForEach(Array(availability.servers.prefix(4))) { server in
                        Text(
                            "\(server.serverLabel)：\(mcpServerAvailabilityLabel(server)) · \(server.toolNames.count) 个工具"
                        )
                    }
                    ForEach(Array((availability.standaloneAssignments ?? []).prefix(4))) {
                        assignment in
                        Text(
                            "\(assignment.name)：tools/list \(assignment.lastToolsList?.status ?? "无回执")；本会话调用 \(assignment.lastSessionCall?.status ?? "无回执")\(assignment.lastSessionCall.map { "（\($0.createdAt)）" } ?? "")"
                        )
                    }
                }
                .font(WorkbenchTypography.font(for: .metadata)).foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true).accessibilityElement(
                    children: .combine)
            }
        }
    }

    private func serverRow(_ server: ManagedMcpServer) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(server.name).font(WorkbenchTypography.font(for: .cardTitle)).lineLimit(2)
                .textSelection(
                    .enabled)
            Text(
                server.transport == "stdio"
                    ? "\(server.command ?? "") \(server.args.joined(separator: " "))" : server.url
            )
            .font(WorkbenchTypography.font(for: .metadata)).foregroundStyle(.secondary)
            .lineLimit(1).truncationMode(.middle)
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 12) {
                    serverStatus(server)
                }
                VStack(alignment: .leading, spacing: 8) {
                    serverStatus(server)
                }
            }
            if !server.observedToolNames.isEmpty {
                Text("已观察工具：\(server.observedToolNames.prefix(3).joined(separator: "、"))")
                    .font(WorkbenchTypography.font(for: .metadata)).foregroundStyle(.secondary)
                    .lineLimit(2)
            }
            HStack(spacing: 8) {
                if server.lastCheckStatus == "authentication_required" {
                    Button(L10n("填写凭证")) { editingServer = server }.buttonStyle(.corptieAction)
                        .disabled(model.isWorking)
                }
                Text(server.toolCountLabel)
                    .font(WorkbenchTypography.font(for: .metadata)).foregroundStyle(.secondary)
                Spacer(minLength: 0)
                Button(server.lastCheckStatus == "not_checked" ? L10n("检测工具列表") : L10n("重新检测")) {
                    Task { await model.check(server, roleId: selectedAgent?.roleId) }
                }
                .buttonStyle(.corptieAction)
                .disabled(model.isWorking || model.isLoading)
                Menu {
                    Button(L10n("运行记录")) { eventServer = server }
                    if server.builtin != true {
                        if server.sourceKind == nil || server.sourceKind == "direct" {
                            Button(L10n("编辑配置")) { editingServer = server }
                        } else {
                            Button(L10n("版本管理")) { versionedServer = server }
                        }
                        Divider()
                        Button(L10n("删除"), role: .destructive) {
                            removingServer = server
                        }
                    }
                    Button(server.enabled ? L10n("禁用") : L10n("启用")) {
                        Task {
                            await model.setEnabled(
                                server, enabled: !server.enabled, roleId: selectedAgent?.roleId)
                        }
                    }
                } label: {
                    Image(systemName: "ellipsis")
                }
                .corptieIconMenuStyle().fixedSize().frame(minWidth: 28, minHeight: 28)
                .disabled(model.isWorking || model.isLoading)
                .accessibilityLabel(L10nFormat("Actions for %@", server.name))
            }
        }
        .padding(16).frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.primary.opacity(0.05), in: RoundedRectangle(cornerRadius: 12))
    }

    private func serverStatus(_ server: ManagedMcpServer) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            if server.builtin == true {
                Text(server.defaultEnabled == true ? L10n("App 自带 · 默认启用") : L10n("App 自带"))
                Text(L10n("可在 Session 能力面板中关闭；工具列表不代表已获系统操作权限。"))
            }
            Text(server.enabled ? L10n("已启用") : L10n("已禁用"))
            Text(
                server.builtin == true ? server.toolCheckLabel
                    : server.lastCheckedAt == nil
                        ? "安装时已验证" : server.lastCheckStatus == "available" ? "最近检测成功" : "最近检测失败"
            )
            .help(server.lastCheckedAt ?? server.verifiedAt)
            if let code = server.lastErrorCode { Text(code).foregroundStyle(.red) }
            if server.sourceKind == "git_package" || server.sourceKind == "local_package" {
                Text(server.sourceKind == "git_package" ? L10n("Git 包") : L10n("本地包"))
            }
        }.font(WorkbenchTypography.font(for: .metadata)).foregroundStyle(.secondary)
    }


}

private struct ComputerUseStatusView: View {
    @ObservedObject var model: McpManagementModel
    @State private var expanded = false
    @State private var preset: ComputerUsePresetEnvelope?

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(L10n("Computer Use · App 自带 · 默认启用"))
                .font(WorkbenchTypography.font(for: .cardTitle))
            Text(L10n("无需安装、@ 或 BOT 分配。可在 Session 能力面板中关闭；普通聊天不受影响。"))
            Text(L10n("优先使用兼容的官方 App 引擎；只有未安装兼容官方 App 时才使用独立引擎。官方引擎缺少组件、未授权或启动失败时会显示原因，不自动切换。"))
            DisclosureGroup(L10n("运行状态与系统权限"), isExpanded: $expanded) {
                VStack(alignment: .leading, spacing: 8) {
                    Button(preset == nil ? L10n("检测运行状态") : L10n("重新检测")) {
                        Task { await refresh() }
                    }
                    .buttonStyle(.corptieAction)
                    .disabled(model.isDetectingComputerUse)
                    .accessibilityIdentifier("computer-use-refresh")
                    if model.isDetectingComputerUse {
                        ProgressView(L10n("正在检测运行状态")).controlSize(.small)
                    }
                    if let error = model.computerUseError {
                        Text(error).foregroundStyle(.red).textSelection(.enabled)
                        if preset != nil { Text(L10n("以下为上次检测结果，当前状态尚未确认。")) }
                    }
                    if let runtime = preset?.runtime {
                        Text("引擎：\(runtime.engineLabel)")
                        Text("状态：\(runtime.statusLabel)").textSelection(.enabled)
                        if let message = runtime.message, !message.isEmpty {
                            Text(message).textSelection(.enabled)
                        }
                        Text("系统权限：\(runtime.permissions?.label ?? "尚未确认")")
                        Text(runtime.permissionGuidance)
                        if let surfaces = runtime.surfaces {
                            Text("桌面操作：\(surfaces.computer?.label ?? "尚未检测")")
                            Text("浏览器操作：\(surfaces.browser?.label ?? "尚未检测")")
                            if surfaces.browser?.supported == true {
                                Text(L10n("在已启用工具的 Session 中请求检测浏览器连接；该检测沿用会话授权，不会打开网页。连接 Chrome 需要在所用 Profile 安装官方扩展并完成授权。"))
                                Link(L10n("查看官方浏览器连接说明"), destination: URL(string: "https://learn.chatgpt.com/docs/chrome-extension")!)
                            }
                        }
                    } else if !model.isDetectingComputerUse {
                        Text(L10n("尚未检测运行环境和系统权限。"))
                    }
                    Text(L10n("此处检测本机组件；不会连接浏览器或授予权限。工具列表可见不代表浏览器已连接。"))
                }.padding(.top, 8)
            }
            .task(id: expanded) {
                if expanded && preset == nil { await refresh() }
            }
        }
        .font(WorkbenchTypography.font(for: .metadata))
        .foregroundStyle(.secondary)
        .fixedSize(horizontal: false, vertical: true)
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(.background, in: RoundedRectangle(cornerRadius: 12))
        .accessibilityIdentifier("computer-use-builtin-status")
    }

    @MainActor private func refresh() async {
        if let result = await model.detectComputerUse(), !Task.isCancelled { preset = result }
    }
}

private struct McpRemovalView: View {
    @ObservedObject var model: McpManagementModel
    let server: ManagedMcpServer
    let roleId: String?
    @Environment(\.dismiss) private var dismiss
    @State private var impact: McpDeletionImpactEnvelope.Impact?
    @State private var isRefreshing = true

    private var isBusy: Bool { isRefreshing || model.isWorking || model.isLoading }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text(L10nFormat("Remove %@?", server.name))
                .font(.title3.bold())
            if let impact {
                Text(L10nFormat("Remove the registration, %d managed package copies, and %d credential references. Original sources and external services are preserved.", impact.managedPackageCopies, impact.credentialReferences))
                    .font(.callout)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let error = model.errorMessage {
                Text(error)
                    .font(.caption)
                    .foregroundStyle(.red)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
            }
            HStack {
                if isBusy {
                    ProgressView().controlSize(.small)
                        .accessibilityLabel(L10n("Updating MCP removal status"))
                } else if impact == nil {
                    Button(L10n("Retry")) { Task { await refreshImpact() } }
                        .buttonStyle(.corptieAction)
                }
                Spacer()
                Button(L10n("Cancel"), role: .cancel) { dismiss() }.buttonStyle(.corptieInline)
                    .keyboardShortcut(.cancelAction)
                    .disabled(isBusy)
                Button(L10n("Remove MCP"), role: .destructive) {
                    Task {
                        if await model.remove(server, roleId: roleId) {
                            dismiss()
                        } else {
                            await refreshImpact()
                        }
                    }
                }
                .buttonStyle(.corptieAction)
                .disabled(isBusy || impact?.canRemove != true)
                .accessibilityIdentifier("mcp-confirm-removal")
            }
        }
        .padding(24)
        .frame(width: 520)
        .interactiveDismissDisabled(isBusy)
        .task { await refreshImpact() }
    }

    private func refreshImpact() async {
        isRefreshing = true
        defer { isRefreshing = false }
        impact = await model.deletionImpact(server)
    }
}

private struct McpRuntimeEventsView: View {
    @ObservedObject var model: McpManagementModel
    let server: ManagedMcpServer
    @Environment(\.dismiss) private var dismiss
    @State private var events: [McpRuntimeEventsEnvelope.Event] = []
    @State private var isLoading = true

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("\(server.name) · 运行记录").font(.title3.bold())
                Spacer()
                Button(L10n("关闭")) { dismiss() }.buttonStyle(.corptieInline).keyboardShortcut(.cancelAction)
            }
            Text(L10n("仅记录工具发现与调用状态，不保存参数、返回内容或凭据。"))
                .font(.caption).foregroundStyle(.secondary)
            if isLoading {
                ProgressView(L10n("正在加载运行记录"))
            } else if let error = model.errorMessage {
                Text("加载失败：\(error)").foregroundStyle(.red)
                    .accessibilityLabel(L10nFormat("运行记录加载失败：%@", error))
            } else if events.isEmpty {
                ContentUnavailableView(L10n("暂无运行记录"), systemImage: "list.bullet.rectangle")
            } else {
                List(events) { event in
                    VStack(alignment: .leading, spacing: 4) {
                        Text("\(event.stage == "tools-list" ? "工具发现" : "工具调用") · \(event.status == "success" ? "成功" : "失败")")
                            .font(.headline)
                        Text("\(event.createdAt)\(event.errorCode.map { " · \($0)" } ?? "")")
                            .font(.caption).foregroundStyle(.secondary)
                        if let toolName = event.toolName {
                            Text("工具：\(toolName)").font(.caption)
                        } else if let toolCount = event.toolCount {
                            Text("工具数：\(toolCount)").font(.caption)
                        }
                        if let session = event.logicalSessionId {
                            Text("Session：\(session)").font(.caption).foregroundStyle(.secondary)
                        }
                    }
                    .accessibilityElement(children: .combine)
                }
            }
        }
        .padding(20)
        .frame(width: 620, height: 460)
        .task {
            events = await model.runtimeEvents(server) ?? []
            isLoading = false
        }
    }
}

private struct McpAssignmentCredentialView: View {
    @ObservedObject var model: McpManagementModel
    let target: McpAssignmentCredentialTarget
    @Environment(\.dismiss) private var dismiss
    @State private var rows: [McpCredentialInput]

    init(model: McpManagementModel, target: McpAssignmentCredentialTarget) {
        self.model = model
        self.target = target
        _rows = State(initialValue: (target.detail?.credentialNames ?? []).map {
            McpCredentialInput(name: $0)
        })
    }

    var body: some View {
        Form {
            Text("\(target.server.name) · \(target.agentName)").font(.title3.bold())
            Text(L10n("这里的凭据只供此 BOT 使用，会覆盖 Server 安装级凭据。已有秘密不会回填；保存时需填写全部字段的新值。"))
                .font(.caption).foregroundStyle(.secondary)
            McpCredentialFields(kind: target.server.transport, rows: $rows)
            if target.detail?.hasOwnCredentials == true {
                Text("当前已有 BOT 专属凭据：\(target.detail?.credentialNames.joined(separator: "、") ?? "")")
                    .font(.caption).foregroundStyle(.secondary)
            }
            if let error = model.errorMessage {
                Text("错误：\(error)").foregroundStyle(.red)
            }
            HStack {
                Button(L10n("取消")) { dismiss() }.buttonStyle(.corptieInline).keyboardShortcut(.cancelAction)
                Spacer()
                if target.detail?.hasOwnCredentials == true {
                    Button(L10n("清除 BOT 覆盖"), role: .destructive) {
                        Task {
                            if await model.setAssignmentCredentials(target.server, roleId: target.roleId,
                                                                    credentials: nil, clear: true) {
                                dismiss()
                            }
                        }
                    }
                    .buttonStyle(.corptieAction)
                    .disabled(model.isWorking)
                    .help(L10n("清除后回退到安装级凭据；若安装时未提供凭据，则该 BOT 不使用凭据"))
                }
                Button(L10n("保存 BOT 凭据")) {
                    Task {
                        let credentials = mcpCredentialConfig(rows, transport: target.server.transport)
                        if await model.setAssignmentCredentials(target.server, roleId: target.roleId,
                                                                credentials: credentials, clear: false) {
                            dismiss()
                        }
                    }
                }
                .buttonStyle(.corptieAction)
                .disabled(model.isWorking || rows.isEmpty
                          || !validMcpCredentials(rows, transport: target.server.transport))
            }
        }
        .padding(20)
        .frame(width: 560)
        .accessibilityLabel(L10nFormat("为 %@ 设置 %@ 的专属 MCP 凭据", target.agentName, target.server.name))
    }
}

private struct McpAssignmentToolView: View {
    @ObservedObject var model: McpManagementModel
    let target: McpAssignmentToolTarget
    @Environment(\.dismiss) private var dismiss
    @State private var mode: String
    @State private var selected: Set<String>

    init(model: McpManagementModel, target: McpAssignmentToolTarget) {
        self.model = model
        self.target = target
        let allowlist = target.toolAllowlist
        _mode = State(initialValue: allowlist == nil ? "all" : allowlist!.isEmpty ? "none" : "selected")
        _selected = State(initialValue: Set(allowlist ?? []).intersection(target.server.observedToolNames))
    }

    var body: some View {
        Form {
            Text("\(target.server.name) · \(target.agentName)").font(.title3.bold())
            Picker(L10n("可用工具范围"), selection: $mode) {
                Text(L10n("全部工具")).tag("all")
                Text(L10n("仅选中工具")).tag("selected")
                Text(L10n("暂不允许工具")).tag("none")
            }
            .pickerStyle(.segmented)
            Text(L10n("保存后立即影响该 BOT 的旧会话；先前目录里的未授权工具名不能继续调用。"))
                .font(.caption).foregroundStyle(.secondary)
            if mode == "selected" {
                if target.server.observedToolNames.isEmpty {
                    Text(L10n("尚无已观察工具，请先返回 Server 列表重新检测。"))
                        .foregroundStyle(.red)
                } else {
                    Text("已选 \(selected.count) / \(target.server.observedToolNames.count) 个工具")
                        .font(.caption).foregroundStyle(.secondary)
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 8) {
                            ForEach(target.server.observedToolNames, id: \.self) { name in
                                Toggle(name, isOn: Binding(
                                    get: { selected.contains(name) },
                                    set: { enabled in
                                        if enabled { selected.insert(name) }
                                        else { selected.remove(name) }
                                    }
                                ))
                                .toggleStyle(.checkbox)
                            }
                        }
                    }
                    .frame(maxHeight: 240)
                    .fixedSize(horizontal: false, vertical: true)
                }
            }
            if let error = model.errorMessage {
                Text("错误：\(error)").foregroundStyle(.red)
            }
            HStack {
                Button(L10n("取消")) { dismiss() }.buttonStyle(.corptieInline).keyboardShortcut(.cancelAction)
                Spacer()
                Button(L10n("保存工具权限")) {
                    let allowlist: [String]? = mode == "all" ? nil
                        : mode == "none" ? [] : selected.sorted()
                    Task {
                        if await model.setAssignmentToolAllowlist(target.server, roleId: target.roleId,
                                                                   toolAllowlist: allowlist) {
                            dismiss()
                        }
                    }
                }
                .buttonStyle(.corptieAction)
                .disabled(model.isWorking || (mode == "selected" && selected.isEmpty))
            }
        }
        .padding(20)
        .frame(width: 560)
        .accessibilityLabel(L10nFormat("为 %@ 设置 %@ 的 MCP 工具权限", target.agentName, target.server.name))
    }
}

private func mcpAvailabilityLabel(_ status: String) -> String {
    switch status {
    case "available": return "可用"
    case "degraded": return "部分 Server 不可用"
    case "no_mcp_assigned": return "未开启 MCP"
    case "no_tools_allowed": return "已开启 MCP，但未授权工具"
    case "assigned_mcp_unresolved": return "已开启但未解析出 MCP"
    case "gateway_available_host_unverified": return "网关可用，Tool Host 待验证"
    case "no_active_binding": return "无活跃会话绑定"
    case "agent_unavailable": return "BOT 不可用"
    default: return "诊断失败"
    }
}

private func mcpServerAvailabilityLabel(_ server: McpSessionAvailabilityEnvelope.Availability.Server) -> String {
    if !server.available { return server.errorCode ?? "不可用" }
    return server.toolNames.isEmpty ? "无授权工具" : "工具可见（实际操作以权限与调用结果为准）"
}

private struct McpInstallView: View {
    @ObservedObject var model: McpManagementModel
    let roleId: String?
    @Environment(\.dismiss) private var dismiss
    @State private var name = ""
    @State private var url = ""
    @State private var transport = "http"
    @State private var command = ""
    @State private var argumentsText = ""
    @State private var workingDirectory = ""
    @State private var verification: McpVerificationEnvelope.Verification?
    @State private var verificationFingerprint: String?
    @State private var installMode = "direct"
    @State private var packageSourceType = "local"
    @State private var packageSource = ""
    @State private var packageDiscovery: McpPackageDiscoveryEnvelope.Discovery?
    @State private var selectedServerName = ""
    @State private var credentialRows: [McpCredentialInput] = []
    @State private var packageCredentialRows: [McpCredentialInput] = []
    @State private var retryFingerprint: String?
    @State private var retryRequestId = UUID().uuidString

    private func installRequestId(for payload: [String: Any]) -> String {
        guard let data = try? JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys]) else {
            return UUID().uuidString
        }
        let fingerprint = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
        if retryFingerprint != fingerprint {
            retryFingerprint = fingerprint
            retryRequestId = UUID().uuidString
        }
        return retryRequestId
    }

    private var selectedCandidate: McpPackageDiscoveryEnvelope.Discovery.Candidate? {
        packageDiscovery?.candidates.first(where: { $0.serverName == selectedServerName })
    }

    private var packageCredentialsValid: Bool {
        guard let selectedCandidate,
              validMcpCredentials(packageCredentialRows, transport: selectedCandidate.transport) else { return false }
        let supplied = Set(packageCredentialRows.map { $0.name.trimmingCharacters(in: .whitespaces) })
        return selectedCandidate.credentialNames.allSatisfy { supplied.contains($0) }
    }

    private var config: [String: Any] {
        var result: [String: Any]
        if transport == "stdio" {
            result = ["name": name, "transport": transport, "command": command,
                      "args": argumentsText.split(separator: "\n").map(String.init), "cwd": workingDirectory]
        } else {
            result = ["name": name, "transport": transport, "url": url]
        }
        result.merge(mcpCredentialConfig(credentialRows, transport: transport)) { _, new in new }
        return result
    }

    private var configFingerprint: String? {
        guard let data = try? JSONSerialization.data(withJSONObject: config, options: [.sortedKeys]) else {
            return nil
        }
        return SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }

    private var isValid: Bool {
        guard !name.trimmingCharacters(in: .whitespaces).isEmpty,
              validMcpCredentials(credentialRows, transport: transport) else { return false }
        return transport == "stdio"
            ? !command.trimmingCharacters(in: .whitespaces).isEmpty
              && !workingDirectory.trimmingCharacters(in: .whitespaces).isEmpty
            : !url.trimmingCharacters(in: .whitespaces).isEmpty
    }

    var body: some View {
        Form {
            CorptiePicker(L10n("安装方式"), selection: $installMode) {
                Text(L10n("直接连接")).tag("direct")
                Text(L10n("MCP 包")).tag("package")
            }
            .disabled(model.isWorking)
            if installMode == "package" {
                CorptiePicker(L10n("包来源"), selection: Binding(
                    get: { packageSourceType },
                    set: { packageSourceType = $0; packageDiscovery = nil;
                           selectedServerName = ""; packageCredentialRows = [] }
                )) {
                    Text(L10n("本地目录")).tag("local")
                    Text(L10n("Git 仓库")).tag("git")
                }
                TextField(packageSourceType == "git" ? L10n("HTTPS Git URL 或本地 Git 目录") : L10n("本地包绝对路径"), text: Binding(
                    get: { packageSource },
                    set: { packageSource = $0; packageDiscovery = nil;
                           selectedServerName = ""; packageCredentialRows = [] }
                ))
                Text(L10n("包中可以只有 MCP 描述，不需要 SKILL.md。扫描会读取来源；安装时核对内容哈希及 Git 提交，再复制到受控目录并启动选中的 Server 验证工具列表。"))
                    .font(.caption).foregroundStyle(.secondary)
                Button(L10n("扫描包")) {
                    let source = packageSource
                    let sourceType = packageSourceType
                    Task {
                        let discovered = await model.discoverPackage(sourceType: sourceType, source: source)
                        guard packageSource == source && packageSourceType == sourceType else { return }
                        packageDiscovery = discovered
                        selectedServerName = discovered?.candidates.first?.serverName ?? ""
                        packageCredentialRows = discovered?.candidates.first?.credentialNames.map {
                            McpCredentialInput(name: $0)
                        } ?? []
                    }
                }
                .buttonStyle(.corptieActionRow)
                .disabled(model.isWorking || packageSource.isEmpty
                          || (packageSourceType == "local" && !packageSource.hasPrefix("/")))
                if let packageDiscovery {
                    Text("描述文件：\(packageDiscovery.descriptorPath)")
                        .font(.caption).foregroundStyle(.secondary)
                    if let revision = packageDiscovery.sourceRevision {
                        Text("Git 提交：\(revision.prefix(12))")
                            .font(.caption).foregroundStyle(.secondary)
                    }
                    CorptiePicker(L10n("要安装的 MCP Server"), selection: Binding(
                        get: { selectedServerName },
                        set: { newName in
                               selectedServerName = newName
                               packageCredentialRows = packageDiscovery.candidates
                                .first(where: { $0.serverName == newName })?.credentialNames.map { fieldName in
                                    McpCredentialInput(name: fieldName)
                                } ?? [] }
                    )) {
                        ForEach(packageDiscovery.candidates) { candidate in
                            Text("\(candidate.serverName) · \(candidate.transport)").tag(candidate.serverName)
                        }
                    }
                    if let selectedCandidate {
                        Text(selectedCandidate.transport == "stdio"
                             ? "启动命令：\(selectedCandidate.command ?? "") \(selectedCandidate.args.joined(separator: " "))"
                             : "连接地址：\(selectedCandidate.url ?? "")")
                            .font(.caption).foregroundStyle(.secondary)
                            .textSelection(.enabled)
                        McpCredentialFields(kind: selectedCandidate.transport, rows: $packageCredentialRows)
                        if selectedCandidate.requiresConfiguration && !packageCredentialsValid {
                            Text(L10n("请填写包声明的所有凭证字段后再安装。"))
                                .foregroundStyle(.red)
                        }
                    }
                }
            } else {
                TextField(L10n("名称"), text: $name)
                CorptiePicker(L10n("传输方式"), selection: $transport) {
                    Text("Streamable HTTP").tag("http")
                    Text("SSE").tag("sse")
                    Text(L10n("本地 stdio")).tag("stdio")
                }
                if transport == "stdio" {
                    TextField(L10n("可执行文件绝对路径"), text: $command)
                    TextField(L10n("工作目录绝对路径"), text: $workingDirectory)
                    VStack(alignment: .leading) {
                        Text(L10n("参数（每行一个，不经过 shell）"))
                        TextEditor(text: $argumentsText)
                            .frame(height: 72)
                            .accessibilityLabel(L10n("本地 MCP 启动参数，每行一个"))
                    }
                    Text(L10n("本地程序会在 Corptie 后端进程中启动，安装时只读取工具列表。"))
                        .font(.caption).foregroundStyle(.secondary)
                } else {
                    TextField("MCP URL", text: $url)
                }
                McpCredentialFields(kind: transport, rows: $credentialRows)
                if let verification, verificationFingerprint == configFingerprint {
                    Text("连接成功：\(verification.toolCount) 个工具")
                    Text(verification.toolNames.joined(separator: "、"))
                        .font(.caption).foregroundStyle(.secondary)
                }
            }
            if let error = model.errorMessage {
                Text(error).foregroundStyle(.red)
                    .accessibilityLabel(L10nFormat("错误：%@", error))
            }
            HStack {
                Button(L10n("取消")) { dismiss() }.buttonStyle(.corptieInline).keyboardShortcut(.cancelAction)
                Spacer()
                if installMode == "direct" {
                    Button(L10n("测试连接")) {
                        let requestedConfig = config
                        let requestedFingerprint = configFingerprint
                        Task {
                            let result = await model.verify(config: requestedConfig)
                            guard requestedFingerprint == configFingerprint else { return }
                            verification = result
                            verificationFingerprint = result == nil ? nil : requestedFingerprint
                        }
                    }
                    .buttonStyle(.corptieAction)
                    .disabled(model.isWorking || !isValid)
                }
                Button(L10n("安装")) {
                    Task {
                        let installed: Bool
                        if installMode == "package", let packageDiscovery {
                            let credentials = mcpCredentialConfig(packageCredentialRows,
                                transport: selectedCandidate?.transport ?? "stdio")
                            var fingerprintInput: [String: Any] = [
                                "sourceType": packageDiscovery.sourceType,
                                "source": packageDiscovery.source,
                                "serverName": selectedServerName,
                                "expectedContentHash": packageDiscovery.contentHash
                            ]
                            if let revision = packageDiscovery.sourceRevision {
                                fingerprintInput["expectedSourceRevision"] = revision
                            }
                            fingerprintInput.merge(credentials) { _, new in new }
                            let requestId = installRequestId(for: fingerprintInput)
                            installed = await model.installPackage(
                                sourceType: packageDiscovery.sourceType,
                                source: packageDiscovery.source, serverName: selectedServerName,
                                contentHash: packageDiscovery.contentHash,
                                sourceRevision: packageDiscovery.sourceRevision,
                                roleId: nil,
                                credentials: credentials, installRequestId: requestId
                            )
                        } else {
                            let currentConfig = config
                            installed = await model.install(config: currentConfig, roleId: roleId,
                                installRequestId: installRequestId(for: currentConfig))
                        }
                        if installed {
                            dismiss()
                        }
                    }
                }
                .buttonStyle(.corptiePrimary)
                .keyboardShortcut(.defaultAction)
                .disabled(model.isWorking || (installMode == "package"
                           ? packageDiscovery == nil || !packageCredentialsValid
                           : !isValid))
            }
        }
        .padding(20)
        .frame(width: 540)
        .accessibilityLabel(L10n("安装独立 MCP Server"))
    }

}

private struct McpEditView: View {
    @ObservedObject var model: McpManagementModel
    let server: ManagedMcpServer
    let roleId: String?
    @Environment(\.dismiss) private var dismiss
    @State private var name: String
    @State private var transport: String
    @State private var url: String
    @State private var command: String
    @State private var argumentsText: String
    @State private var workingDirectory: String
    @State private var credentialAction = "keep"
    @State private var credentialRows: [McpCredentialInput] = []

    init(model: McpManagementModel, server: ManagedMcpServer, roleId: String?) {
        self.model = model
        self.server = server
        self.roleId = roleId
        _name = State(initialValue: server.name)
        _transport = State(initialValue: server.transport)
        _url = State(initialValue: server.url)
        _command = State(initialValue: server.command ?? "")
        _argumentsText = State(initialValue: server.args.joined(separator: "\n"))
        _workingDirectory = State(initialValue: server.cwd ?? "")
        if server.lastCheckStatus == "authentication_required" {
            _credentialAction = State(initialValue: "replace")
            _credentialRows = State(initialValue: [McpCredentialInput(name: "Authorization")])
        }
    }

    private var config: [String: Any] {
        var result: [String: Any]
        if transport == "stdio" {
            result = ["name": name, "transport": transport, "command": command,
                      "args": argumentsText.split(separator: "\n").map(String.init), "cwd": workingDirectory]
        } else {
            result = ["name": name, "transport": transport, "url": url]
        }
        if credentialAction == "replace" {
            result.merge(mcpCredentialConfig(credentialRows, transport: transport)) { _, new in new }
        } else if credentialAction == "clear" {
            result["clearCredentials"] = true
        }
        return result
    }

    private var canSave: Bool {
        guard !name.trimmingCharacters(in: .whitespaces).isEmpty,
              !(server.hasCredentials && transport != server.transport && credentialAction == "keep"),
              credentialAction != "replace" || (!credentialRows.isEmpty
                  && validMcpCredentials(credentialRows, transport: transport)) else { return false }
        return transport == "stdio"
            ? command.hasPrefix("/") && workingDirectory.hasPrefix("/")
            : !url.trimmingCharacters(in: .whitespaces).isEmpty
    }

    var body: some View {
        Form {
            Text("编辑 \(server.name) 的连接配置").font(.headline)
            TextField(L10n("名称"), text: $name)
            CorptiePicker(L10n("传输方式"), selection: $transport) {
                Text("Streamable HTTP").tag("http")
                Text("SSE").tag("sse")
                Text(L10n("本地 stdio")).tag("stdio")
            }
            if transport == "stdio" {
                TextField(L10n("可执行文件绝对路径"), text: $command)
                TextField(L10n("工作目录绝对路径"), text: $workingDirectory)
                VStack(alignment: .leading) {
                    Text(L10n("参数（每行一个，不经过 shell）"))
                    TextEditor(text: $argumentsText)
                        .frame(height: 72)
                        .accessibilityLabel(L10n("本地 MCP 启动参数，每行一个"))
                }
            } else {
                TextField("MCP URL", text: $url)
            }
            if server.hasCredentials {
                Text("当前凭证字段：\(server.credentialNames.joined(separator: "、"))。现有值不会回显。")
                    .font(.caption).foregroundStyle(.secondary)
                CorptiePicker(L10n("凭证处理"), selection: $credentialAction) {
                    Text(L10n("保留现有凭证")).tag("keep")
                    Text(L10n("替换凭证")).tag("replace")
                    Text(L10n("清除凭证")).tag("clear")
                }
            } else {
                CorptiePicker(L10n("凭证处理"), selection: $credentialAction) {
                    Text(L10n("不使用凭证")).tag("keep")
                    Text(L10n("添加凭证")).tag("replace")
                }
            }
            if server.hasCredentials && transport != server.transport && credentialAction == "keep" {
                Text(L10n("更换传输方式时，请明确选择替换或清除原凭证。"))
                    .foregroundStyle(.red)
            }
            if credentialAction == "replace" {
                McpCredentialFields(kind: transport, rows: $credentialRows)
                if server.lastCheckStatus == "authentication_required" {
                    Text(L10n("端点已保存。若服务要求 Bearer，请在 Authorization 中填写 Bearer 加空格及 API Key。凭证不会进入聊天或回执。"))
                        .font(.caption).foregroundStyle(.secondary)
                }
            }
            Text(L10n("保存前只进行握手和工具列表验证；验证失败会保留原配置。成功后，已开启此 MCP 的会话可通过固定 Tool Host 看到更新。"))
                .font(.caption).foregroundStyle(.secondary)
            if let error = model.errorMessage {
                Text(error).foregroundStyle(.red)
                    .accessibilityLabel(L10nFormat("错误：%@", error))
            }
            HStack {
                Button(L10n("取消")) { dismiss() }.buttonStyle(.corptieInline).keyboardShortcut(.cancelAction)
                Spacer()
                Button(L10n("验证并保存")) {
                    Task {
                        if await model.update(server, config: config, roleId: roleId) {
                            dismiss()
                        }
                    }
                }
                .buttonStyle(.corptiePrimary)
                .keyboardShortcut(.defaultAction)
                .disabled(model.isWorking || !canSave)
            }
        }
        .padding(20)
        .frame(width: 540)
    }
}

private struct McpPackageVersionsView: View {
    @ObservedObject var model: McpManagementModel
    let server: ManagedMcpServer
    let roleId: String?
    @Environment(\.dismiss) private var dismiss
    @State private var versions: [McpPackageVersionsEnvelope.Version] = []
    @State private var sourceType: String
    @State private var source: String
    @State private var discovery: McpPackageDiscoveryEnvelope.Discovery?
    @State private var selectedServerName = ""
    @State private var credentialAction = "keep"
    @State private var credentialRows: [McpCredentialInput] = []
    @State private var rollbackRevision = 0
    @State private var rollbackCredentialAction = "keep"
    @State private var rollbackCredentialRows: [McpCredentialInput] = []
    @State private var showRollbackConfirmation = false

    init(model: McpManagementModel, server: ManagedMcpServer, roleId: String?) {
        self.model = model
        self.server = server
        self.roleId = roleId
        _sourceType = State(initialValue: server.sourceKind == "git_package" ? "git" : "local")
        _source = State(initialValue: server.sourceLocator ?? "")
    }

    private var selectedCandidate: McpPackageDiscoveryEnvelope.Discovery.Candidate? {
        discovery?.candidates.first(where: { $0.serverName == selectedServerName })
    }

    private var rollbackVersion: McpPackageVersionsEnvelope.Version? {
        versions.first(where: { $0.revision == rollbackRevision && !$0.current })
    }

    private var canUpdate: Bool {
        guard let selectedCandidate, discovery != nil else { return false }
        if credentialAction == "clear" && selectedCandidate.requiresConfiguration { return false }
        if credentialAction != "replace" { return true }
        let supplied = Set(credentialRows.map { $0.name.trimmingCharacters(in: .whitespaces) })
        return !credentialRows.isEmpty
            && validMcpCredentials(credentialRows, transport: selectedCandidate.transport)
            && selectedCandidate.credentialNames.allSatisfy { supplied.contains($0) }
    }

    private var canRollback: Bool {
        guard let rollbackVersion else { return false }
        return rollbackCredentialAction != "replace"
            || (!rollbackCredentialRows.isEmpty
                && validMcpCredentials(rollbackCredentialRows, transport: rollbackVersion.transport))
    }

    private var updateCredentials: [String: Any] {
        if credentialAction == "clear" { return ["clearCredentials": true] }
        return credentialAction == "replace"
            ? mcpCredentialConfig(credentialRows, transport: selectedCandidate?.transport ?? "stdio") : [:]
    }

    private var rollbackCredentials: [String: Any] {
        rollbackCredentialAction == "replace"
            ? mcpCredentialConfig(rollbackCredentialRows, transport: rollbackVersion?.transport ?? "stdio") : [:]
    }

    var body: some View {
        Form {
            Text("\(server.name) · 包版本管理").font(.headline)
            Text(L10n("更新与回滚会先验证工具列表，再切换同一个 Server；已有会话的开关保持不变。"))
                .font(.caption).foregroundStyle(.secondary)

            Section(L10n("安装新版本")) {
                CorptiePicker(L10n("来源"), selection: Binding(
                    get: { sourceType },
                    set: { sourceType = $0; discovery = nil; selectedServerName = "" }
                )) {
                    Text(L10n("本地目录")).tag("local")
                    Text(L10n("Git 仓库")).tag("git")
                }
                TextField(sourceType == "git" ? L10n("HTTPS Git URL 或本地 Git 目录") : L10n("本地包绝对路径"),
                          text: Binding(get: { source },
                                        set: { source = $0; discovery = nil; selectedServerName = "" }))
                Button(L10n("扫描新版本")) {
                    let requestedSource = source
                    let requestedType = sourceType
                    Task {
                        let result = await model.discoverPackage(sourceType: requestedType,
                                                                 source: requestedSource)
                        guard source == requestedSource && sourceType == requestedType else { return }
                        discovery = result
                        selectedServerName = result?.candidates.first?.serverName ?? ""
                        credentialRows = result?.candidates.first?.credentialNames.map {
                            McpCredentialInput(name: $0)
                        } ?? []
                    }
                }
                .buttonStyle(.corptieActionRow)
                .disabled(model.isWorking || source.isEmpty
                          || (sourceType == "local" && !source.hasPrefix("/")))
                if let discovery {
                    Text("已锁定内容哈希：\(discovery.contentHash.prefix(12))")
                        .font(.caption).foregroundStyle(.secondary)
                    if let revision = discovery.sourceRevision {
                        Text("Git 提交：\(revision.prefix(12))")
                            .font(.caption).foregroundStyle(.secondary)
                    }
                    CorptiePicker(L10n("包内 MCP Server"), selection: Binding(
                        get: { selectedServerName },
                        set: { newName in
                            selectedServerName = newName
                            credentialRows = discovery.candidates.first(where: { $0.serverName == newName })?
                                .credentialNames.map { McpCredentialInput(name: $0) } ?? []
                        }
                    )) {
                        ForEach(discovery.candidates) { candidate in
                            Text("\(candidate.serverName) · \(candidate.transport)").tag(candidate.serverName)
                        }
                    }
                    CorptiePicker(L10n("凭证处理"), selection: $credentialAction) {
                        Text(L10n("保留当前凭证")).tag("keep")
                        Text(L10n("替换凭证")).tag("replace")
                        Text(L10n("清除凭证")).tag("clear")
                    }
                    if credentialAction == "replace", let selectedCandidate {
                        McpCredentialFields(kind: selectedCandidate.transport, rows: $credentialRows)
                    }
                    if credentialAction == "clear" && selectedCandidate?.requiresConfiguration == true {
                        Text(L10n("这个版本声明了必需凭证，不能清除后安装。"))
                            .foregroundStyle(.red)
                    }
                    Button(L10n("验证并更新")) {
                        Task {
                            if await model.updatePackage(server, discovery: discovery,
                                                         serverName: selectedServerName,
                                                         credentials: updateCredentials,
                                                         roleId: roleId) { dismiss() }
                        }
                    }
                    .buttonStyle(.corptieActionRow)
                    .disabled(model.isWorking || !canUpdate)
                }
            }

            Section(L10n("回滚至保留版本")) {
                if versions.filter({ !$0.current }).isEmpty {
                    Text(L10n("暂无可回滚版本。"))
                        .foregroundStyle(.secondary)
                } else {
                    CorptiePicker(L10n("目标版本"), selection: Binding(
                        get: { rollbackRevision },
                        set: { newRevision in
                            rollbackRevision = newRevision
                            rollbackCredentialRows = versions.first(where: { $0.revision == newRevision })?
                                .credentialNames.map { McpCredentialInput(name: $0) } ?? []
                        }
                    )) {
                        Text(L10n("选择版本")).tag(0)
                        ForEach(versions.filter { !$0.current }) { version in
                            Text("v\(version.revision) · \(version.packageHash?.prefix(12) ?? "未知哈希")")
                                .tag(version.revision)
                        }
                    }
                    if let rollbackVersion {
                        Text("来源：\(rollbackVersion.sourceLocator ?? "未知")")
                            .font(.caption).foregroundStyle(.secondary).lineLimit(2)
                        CorptiePicker(L10n("凭证处理"), selection: $rollbackCredentialAction) {
                            Text(L10n("使用当前可用凭证")).tag("keep")
                            Text(L10n("提供新凭证")).tag("replace")
                        }
                        if rollbackCredentialAction == "replace" {
                            McpCredentialFields(kind: rollbackVersion.transport,
                                                rows: $rollbackCredentialRows)
                        }
                        Button(L10nFormat("回滚到 v%lld", rollbackVersion.revision), role: .destructive) {
                            showRollbackConfirmation = true
                        }
                        .buttonStyle(.corptieActionRow)
                        .disabled(model.isWorking || !canRollback)
                    }
                }
            }
            if let error = model.errorMessage {
                Text(error).foregroundStyle(.red)
                    .accessibilityLabel(L10nFormat("错误：%@", error))
            }
            Button(L10n("关闭")) { dismiss() }.buttonStyle(.corptieInline).keyboardShortcut(.cancelAction)
        }
        .padding(20)
        .frame(width: 620, height: 680)
        .task { versions = await model.packageVersions(server) ?? [] }
        .confirmationDialog(L10n("确认回滚 MCP Server？"), isPresented: $showRollbackConfirmation) {
            if let rollbackVersion {
                Button(L10nFormat("回滚到 v%lld", rollbackVersion.revision), role: .destructive) {
                    Task {
                        if await model.rollbackPackage(server, targetRevision: rollbackVersion.revision,
                                                       credentials: rollbackCredentials,
                                                       roleId: roleId) { dismiss() }
                    }
                }
            }
        } message: {
            Text(L10n("回滚会重新验证目标版本并切换工具目录，不改变 Server ID 或会话开关。"))
        }
    }
}
