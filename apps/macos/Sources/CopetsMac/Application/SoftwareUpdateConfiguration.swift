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

    @MainActor static let current = resolve(
        isDevelopment: CorptieAppEnvironment.isDevelopment,
        bundleIdentifier: Bundle.main.bundleIdentifier,
        feedURL: Bundle.main.object(forInfoDictionaryKey: "SUFeedURL"),
        publicKey: Bundle.main.object(forInfoDictionaryKey: "SUPublicEDKey")
    )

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
              let data = Data(base64Encoded: key), data.count == 32,
              data.base64EncodedString() == key else { return .invalidPublicKey }
        return .configured
    }
}

extension SoftwareUpdater {
    var configurationStatus: SoftwareUpdateConfiguration { .current }
}
