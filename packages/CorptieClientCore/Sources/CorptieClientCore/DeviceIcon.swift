import Foundation
#if canImport(Darwin)
import Darwin
#endif

/// Presentation metadata, independent of a device's connection and permissions.
public enum DeviceIcon: String, CaseIterable, Codable, Sendable {
    case computer, mac, imac, macbook, iphone, ipad, mobile, windows
    case macMini = "mac-mini", macStudio = "mac-studio", macPro = "mac-pro"
    case macBookAir = "macbook-air", macBookPro = "macbook-pro", macBookNeo = "macbook-neo"
    case linux, ubuntu, centos, debian, fedora, arch, rhel, rocky, almalinux, opensuse, linuxmint

    public init(from decoder: Decoder) throws {
        let value = try? decoder.singleValueContainer().decode(String.self)
        self = value.flatMap(Self.init(rawValue:)) ?? .computer
    }

    private var isMac: Bool {
        switch self {
        case .mac, .imac, .macbook, .macMini, .macStudio, .macPro, .macBookAir, .macBookPro, .macBookNeo: true
        default: false
        }
    }

    /// Prefer the confirmed device over a directory entry. A generic decoding
    /// placeholder carries no hardware information about a paired client.
    public static func preferred(_ primary: Self?, over alternative: Self?) -> Self? {
        guard let primary, primary != .computer else { return alternative == .computer ? nil : alternative }
        guard let alternative else { return primary }
        if primary == .mobile && (alternative == .iphone || alternative == .ipad) { return alternative }
        if primary == .mac && alternative.isMac { return alternative }
        return primary
    }

    static func accountIcon(kind: CloudDevice.Kind, reported: Self?, formFactor: String?) -> Self {
        switch kind {
        case .unknown: return .computer
        case .windows: return .windows
        case .mac:
            if let reported, reported.isMac { return reported }
            return .mac
        case .mobile:
            if let reported, reported == .iphone || reported == .ipad { return reported }
            switch formFactor {
            case "phone": return .iphone
            case "tablet": return .ipad
            default: return .mobile
            }
        }
    }

    public static let local: Self = {
        #if os(macOS)
        var size = 0
        guard sysctlbyname("hw.model", nil, &size, nil, 0) == 0, size > 0 else { return .mac }
        var bytes = [UInt8](repeating: 0, count: size)
        guard sysctlbyname("hw.model", &bytes, &size, nil, 0) == 0 else { return .mac }
        return appleModel(String(decoding: bytes.prefix { $0 != 0 }, as: UTF8.self))
        #elseif os(iOS)
        #if targetEnvironment(simulator)
        return appleModel(ProcessInfo.processInfo.environment["SIMULATOR_MODEL_IDENTIFIER"] ?? "")
        #else
        var system = utsname()
        guard uname(&system) == 0 else { return .mobile }
        let model = withUnsafeBytes(of: &system.machine) { String(decoding: $0.prefix { $0 != 0 }, as: UTF8.self) }
        return appleModel(model)
        #endif
        #elseif os(Windows)
        return .windows
        #elseif os(Linux)
        return .linux
        #else
        return .computer
        #endif
    }()

    public static func appleModel(_ model: String) -> Self {
        if model.hasPrefix("iPhone") { return .iphone }
        if model.hasPrefix("iPad") { return .ipad }
        if model.hasPrefix("iMac") { return .imac }
        if model.hasPrefix("Macmini") { return .macMini }
        if model.hasPrefix("MacPro") { return .macPro }
        if model.hasPrefix("MacBookAir") { return .macBookAir }
        if model.hasPrefix("MacBookPro") { return .macBookPro }
        if model.hasPrefix("MacBook") { return .macbook }
        switch model {
        case "Mac14,3", "Mac14,12", "Mac16,10", "Mac16,11", "Mac17,16", "Mac18,5": return .macMini
        case "Mac13,1", "Mac13,2", "Mac14,13", "Mac14,14", "Mac15,14", "Mac16,9", "Mac17,14", "Mac17,15": return .macStudio
        case "Mac14,8": return .macPro
        case "Mac17,5": return .macBookNeo
        case "Mac15,4", "Mac15,5", "Mac16,2", "Mac16,3", "Mac18,3", "Mac18,4": return .imac
        case "Mac14,2", "Mac14,15", "Mac15,12", "Mac15,13", "Mac16,12", "Mac16,13", "Mac17,3", "Mac17,4": return .macBookAir
        case "Mac14,5", "Mac14,6", "Mac14,7", "Mac14,9", "Mac14,10", "Mac15,3", "Mac15,6", "Mac15,7",
             "Mac15,8", "Mac15,9", "Mac15,10", "Mac15,11", "Mac16,1", "Mac16,5", "Mac16,6", "Mac16,7",
             "Mac16,8", "Mac17,2", "Mac17,6", "Mac17,7", "Mac17,8", "Mac17,9", "Mac17,10", "Mac17,11",
             "Mac17,12", "Mac17,13", "Mac18,1": return .macBookPro
        default: return model.hasPrefix("Mac") ? .mac : .mobile
        }
    }
}
