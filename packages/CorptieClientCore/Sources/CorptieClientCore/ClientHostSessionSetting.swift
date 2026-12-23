import Foundation

public enum ClientHostSessionSetting: Sendable {
    case model(String)
    case reasoning(String)
    case permissions(sandbox: String, approvalPolicy: String)
    case serviceTier(String)
}
