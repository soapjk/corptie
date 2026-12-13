import Foundation

/// This is the configuration sealed into the app, independent of Sparkle's
/// current check progress and of the user's automatic-check preference.
enum SoftwareUpdateConfiguration: Equatable {
    case configured
    case development
    case unsupportedBundle
    case notConfigured
    case missingFeedURL
    case invalidFeedURL
    case missingPublicKey
    case invalidPublicKey

    var isConfigured: Bool { self == .configured }

    @MainActor static var current: Self { SoftwareUpdater.shared.configurationStatus }

    static func resolve(
        isDevelopment: Bool, bundleIdentifier: String?, feedURL: Any?, publicKey: Any?
    ) -> Self {
        guard !isDevelopment else { return .development }
        guard bundleIdentifier == "com.corptie.mac" else { return .unsupportedBundle }

        let missingKey = publicKey == nil || (publicKey as? String) == ""
        if feedURL == nil || (feedURL as? String) == "" {
            return missingKey ? .notConfigured : .missingFeedURL
        }
        guard let feed = feedURL as? String,
              let components = URLComponents(string: feed, encodingInvalidCharacters: false),
              components.scheme?.lowercased() == "https",
              let host = components.host, !host.isEmpty,
              components.user == nil, components.password == nil, components.fragment == nil,
              (1...65535).contains(components.port ?? 443),
              components.url != nil else { return .invalidFeedURL }

        guard !missingKey else { return .missingPublicKey }
        guard let key = publicKey as? String, key.utf8.count == 44,
              var bytes = Data(base64Encoded: key), bytes.count == 32,
              bytes.base64EncodedString() == key else { return .invalidPublicKey }
        // As in the packager, ignore the sign of x and reject noncanonical y and 0, ±1.
        bytes[31] &= 0x7f
        if bytes[0] <= 1 && bytes.dropFirst().allSatisfy({ $0 == 0 }) { return .invalidPublicKey }
        if bytes[31] == 0x7f && bytes[0] >= 0xec && bytes[1..<31].allSatisfy({ $0 == 0xff }) {
            return .invalidPublicKey
        }
        return .configured
    }
}
