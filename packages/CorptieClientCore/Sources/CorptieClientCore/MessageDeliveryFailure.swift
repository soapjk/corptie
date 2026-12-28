import Foundation

/// Opt in only for local descriptions that contain no paths, user input or response bodies.
package protocol SafeDeliveryError: LocalizedError {}
extension ClientConnectionError: SafeDeliveryError {}

/// Carry the stage through the transport adapter. Only the bounded, user-facing
/// detail goes in the encrypted outbox. Never log a response body or NSError userInfo.
public struct MessageDeliveryFailure: LocalizedError {
    public let cause: any Error
    public let detail: String
    public var errorDescription: String? { detail }

    public init(_ error: any Error, stage: String, requestID: String? = nil,
                file: StaticString = #fileID, line: UInt = #line) {
        if let failure = error as? Self { self = failure; return }
        cause = error
        let summary = Self.reason(error)
        let id = requestID.map { $0.hasPrefix("message:") ? String($0.dropFirst("message:".count)) : $0 }
        let request = id.flatMap { UUID(uuidString: $0) == nil ? nil : "\nID \($0)" } ?? ""
        detail = "\(String(summary.unicodeScalars.prefix(320)))\n\(stage) · 捕获于 \(String(describing: file)):\(line)\(request)"
    }

    static func reason(_ error: any Error) -> String {
        if let update = error as? ClientUpdateRequired { return update.message }
        if let service = error as? ClientServiceFailure {
            // The typed service message is user-facing. Keep URL credentials,
            // query strings and authorization values out of copyable diagnostics.
            let message = (service.message ?? "")
                .replacingOccurrences(of: #"(?i)\b(?:https?://|file://|bearer\s+|basic\s+)\S+"#,
                                      with: "[…]", options: .regularExpression)
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let code = service.code.trimmingCharacters(in: .whitespacesAndNewlines)
            return [String(message.unicodeScalars.prefix(180)), code, "状态码 \(service.statusCode)"]
                .filter { !$0.isEmpty }.joined(separator: " · ")
        }
        if let local = error as? any SafeDeliveryError, let reason = local.errorDescription, !reason.isEmpty { return reason }
        if error is CancellationError { return "发送操作已取消。" }
        if error is DecodingError { return "无法解析数据。\(ClientFailureDiagnostics.summary(error))" }
        let ns = error as NSError
        if ns.domain == NSURLErrorDomain || ns.domain == NSPOSIXErrorDomain || ns.domain == NSCocoaErrorDomain {
            let description = switch (ns.domain, ns.code) {
            case (NSURLErrorDomain, NSURLErrorTimedOut): "请求超时。"
            case (NSURLErrorDomain, NSURLErrorNetworkConnectionLost): "发送期间连接中断。"
            case (NSURLErrorDomain, NSURLErrorCannotConnectToHost): "无法连接到后端。"
            case (NSURLErrorDomain, NSURLErrorNotConnectedToInternet): "当前网络不可用。"
            default: NSError(domain: ns.domain, code: ns.code).localizedDescription
            }
            return "\(description) · \(ClientFailureDiagnostics.summary(error))"
        }
        return ClientFailureDiagnostics.summary(error)
    }
}
