import Foundation

/// A service can identify the program that needs an update. Only stable fields
/// are consumed. Product versions, instructions and URLs never come from peers.
public struct ClientUpdateRequired: LocalizedError, Equatable, Sendable, Decodable {
    public enum Target: String, Codable, Sendable { case client, host, backend, gateway, cloud }
    public let target: Target
    public let feature: String?
    public let required: Int?
    public var errorDescription: String? { message }

    public init(target: Target, feature: String? = nil, required: Int? = nil) {
        self.target = target
        self.feature = feature
        self.required = required
    }

    public var message: String {
        let subject = switch feature {
        case "sessions.list": "会话列表"
        case "sessions.detail": "会话详情"
        case "sessions.events": "实时事件"
        case "sessions.send": "消息发送"
        case "sessions.cleanup": "清理已完成会话"
        case "sessions.sync": "消息同步"
        case nil: "连接"
        default: "此功能"
        }
        let action = switch target {
        case .client: "请更新本机 Corptie App 后重新检查。"
        case .host: "请在目标主机更新 Corptie 后重新检查。"
        case .backend: "请更新目标后端后重新检查。"
        case .gateway: "请更新负责转发的网关后重新检查。"
        case .cloud: "请联系管理员更新 Corptie Cloud 后重新检查。"
        }
        return subject + "协议版本不兼容。" + action
    }

    package static func decode(_ data: Data, status: Int) -> Self? {
        guard [400, 409, 426].contains(status), data.count <= 16384,
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              object["code"] as? String == "UPDATE_REQUIRED",
              let issue = try? JSONDecoder().decode(Self.self, from: data),
              (issue.required ?? 1) > 0 else { return nil }
        return issue
    }
}

public enum CloudRelayRouting {
    public static let version: UInt8 = 2

    public static func check(_ advertised: Int) throws {
        guard advertised > 0 else { throw ClientConnectionError.invalidResponse }
        if advertised < version { throw ClientUpdateRequired(target: .cloud, required: Int(version)) }
        if advertised > version { throw ClientUpdateRequired(target: .client, required: advertised) }
    }
}
