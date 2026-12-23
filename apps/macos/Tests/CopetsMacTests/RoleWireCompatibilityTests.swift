import Foundation
import Testing
@testable import CorptieMac

struct RoleWireCompatibilityTests {
    @Test func roleDecodesLegacyAgentIdentityWithoutChangingListIdentity() throws {
        let data = Data(#"{"agentId":"agent:stable","agentKind":"platformAssistant","name":"Research","description":"Research role","status":"available","systemPrompt":"Be precise","capabilities":[],"createdAt":"2026-01-01","updatedAt":"2026-01-01"}"#.utf8)
        let role = try JSONDecoder().decode(Role.self, from: data)
        #expect(role.roleId == "agent:stable")
        #expect(role.id == "agent:stable")
        let encoded = try JSONSerialization.jsonObject(with: JSONEncoder().encode(role)) as! [String: Any]
        #expect(encoded["agentId"] as? String == role.roleId)
        #expect(encoded["roleId"] == nil)
        #expect(encoded["agentKind"] == nil)
    }

    @Test func legacySnapshotCollectionUsesOneRoleDictionary() throws {
        let data = Data(#"{"sessions":[],"workerSessions":[],"projects":[],"agents":[],"skills":[],"repositories":[],"integrationRuns":[]}"#.utf8)
        let payload = try JSONDecoder().decode(ControlPlaneStatePayload.self, from: data)
        #expect(payload.roles.isEmpty)
        #expect(NormalizedAppState().roles.isEmpty)
    }
}

// The MCP management UI must accept legacy payloads without inventing runtime readiness.
struct ComputerUseWireCompatibilityTests {
    @Test func unobservedCatalogIsNotReportedAsZeroTools() throws {
        func server(_ status: String, _ count: Int, _ names: [String]) throws -> ManagedMcpServer {
            let data = try JSONSerialization.data(withJSONObject: [
                "serverId": "mcp:test", "name": "Computer Use", "url": "", "transport": "stdio",
                "args": [], "enabled": true, "toolCount": count, "assignmentCount": 0,
                "verifiedAt": "", "lastCheckStatus": status, "observedToolNames": names,
                "configRevision": 1, "hasCredentials": false, "credentialNames": []
            ])
            return try JSONDecoder().decode(ManagedMcpServer.self, from: data)
        }
        #expect(try server("not_checked", 0, []).toolCountLabel == "工具数量待检测")
        #expect(try server("authentication_required", 0, []).toolCountLabel == "待填写凭证，工具尚未验证")
        #expect(try server("authentication_required", 0, []).toolCheckLabel == "待填写凭证，尚未验证工具列表")
        #expect(try server("not_checked", 0, []).toolCheckLabel == "尚未检测工具列表")
        #expect(try server("unavailable", 0, []).toolCountLabel == "工具数量尚未确认")
        #expect(try server("available", 3, ["js", "js_reset", "computer_use_status"]).toolCountLabel == "3 个工具")
        #expect(try server("unavailable", 3, ["js"]).toolCountLabel == "上次检测：3 个工具")
    }
    @Test func legacyPresetDoesNotImplySystemPermissionOrAnEngine() throws {
        let preset = try decode(#"{"runtime":{"status":"dependencies_available","message":"Dependencies found"},"config":{"name":"Computer Use","transport":"stdio","command":"/runtime/helper","args":[],"env":{}}}"#)
        #expect(preset.runtime.engine == nil)
        #expect(preset.runtime.permissions == nil)
        #expect(preset.runtime.engineLabel == "尚未确定")
        #expect(preset.runtime.statusLabel == "已找到依赖，操作能力待确认")
        #expect(preset.config?.command == "/runtime/helper")
    }

    @Test func officialFailureKeepsItsEngineAndReason() throws {
        let preset = try decode(#"{"runtime":{"status":"startup_failed","engine":"official","message":"Official helper failed","permissions":"unknown"},"config":null}"#)
        #expect(preset.runtime.engineLabel == "官方引擎")
        #expect(preset.runtime.statusLabel == "启动失败")
        #expect(preset.runtime.message == "Official helper failed")
        #expect(preset.runtime.permissions?.label == "尚未确认")
        #expect(preset.runtime.permissionGuidance.contains("官方 App"))
    }

    @Test func independentPermissionGuidanceUsesTheActualRequestingProcess() throws {
        let preset = try decode(#"{"runtime":{"status":"permissions_required","engine":"independent","permissions":{"screenRecording":"denied","accessibility":true}}}"#)
        #expect(preset.runtime.engineLabel == "独立引擎")
        #expect(preset.runtime.statusLabel == "需要授权")
        #expect(preset.runtime.permissions?.label == "辅助功能：已授权；屏幕录制：未授权")
        let native = try decode(#"{"runtime":{"status":"permissions_required","engine":"independent","permissions":{"screenCapture":"required","accessibility":"granted"}}}"#)
        #expect(native.runtime.permissions?.label == "辅助功能：已授权；屏幕录制：待授权")
        #expect(preset.runtime.permissionGuidance.contains("实际列出的权限申请进程"))
    }

    @Test func unknownRuntimeAndPermissionStatesRemainVisibleWithoutBreakingDecoding() throws {
        let preset = try decode(#"{"runtime":{"status":"future_failure","engine":null,"message":"Needs attention","permissions":{"screenRecording":"restricted","future":[]}}}"#)
        #expect(preset.runtime.statusLabel == "future_failure")
        #expect(preset.runtime.engineLabel == "尚未确定")
        #expect(preset.runtime.permissions?.label == "future：尚未确认；屏幕录制：restricted")
    }

    @Test func registryBuiltinFlagsAreOptionalForOldBackends() throws {
        let json = #"{"serverId":"mcp:computer-use","name":"Computer Use","url":"","transport":"stdio","args":[],"enabled":true,"toolCount":2,"assignmentCount":0,"verifiedAt":"2026-11-14","lastCheckStatus":"available","observedToolNames":[],"configRevision":1,"hasCredentials":false,"credentialNames":[]}"#
        let legacy = try JSONDecoder().decode(ManagedMcpServer.self, from: Data(json.utf8))
        #expect(legacy.builtin == nil)
        #expect(legacy.defaultEnabled == nil)
        let current = String(json.dropLast()) + #","builtin":true,"defaultEnabled":true}"#
        let builtin = try JSONDecoder().decode(ManagedMcpServer.self, from: Data(current.utf8))
        #expect(builtin.builtin == true)
        #expect(builtin.defaultEnabled == true)
        #expect(builtin.id == legacy.id)
    }

    @Test func configuredBrowserDoesNotClaimConnectionOrPermission() throws {
        let preset = try decode(#"{"runtime":{"status":"dependencies_available","engine":"official","surfaces":{"computer":{"configured":true,"status":"permissions_unknown"},"browser":{"supported":true,"configured":true,"connected":null,"ready":false,"status":"not_checked","permissionStatus":"unknown"}}}}"#)
        #expect(preset.runtime.surfaces?.browser?.configured == true)
        #expect(preset.runtime.surfaces?.browser?.connected == nil)
        #expect(preset.runtime.surfaces?.browser?.ready == false)
        #expect(preset.runtime.surfaces?.browser?.label.contains("Session 中检测") == true)
        #expect(preset.runtime.surfaces?.computer?.label.contains("权限待确认") == true)
    }

    @Test func independentAndIncompatibleBrowserReasonsRemainVisible() throws {
        let independent = try decode(#"{"runtime":{"status":"dependencies_available","engine":"independent","surfaces":{"browser":{"supported":false,"status":"unsupported"}}}}"#)
        #expect(independent.runtime.surfaces?.browser?.label.contains("不支持") == true)
        let incompatible = try decode(#"{"runtime":{"status":"dependencies_available","engine":"official","surfaces":{"browser":{"supported":true,"configured":false,"status":"protocol_incompatible"}}}}"#)
        #expect(incompatible.runtime.surfaces?.browser?.label.contains("不兼容") == true)
    }

    private func decode(_ json: String) throws -> ComputerUsePresetEnvelope {
        try JSONDecoder().decode(ComputerUsePresetEnvelope.self, from: Data(json.utf8))
    }
}
