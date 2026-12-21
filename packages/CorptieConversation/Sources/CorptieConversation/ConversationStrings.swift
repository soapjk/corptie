import SwiftUI

/// String-valued control titles must follow the view's language, including
/// a macOS language override. Resolve each package localization only once.
struct ConversationStrings {
    private static let english = bundle(for: "en")
    private static let chinese = bundle(for: "zh-Hans")
    private let bundle: Bundle

    init(locale: Locale) {
        bundle = locale.language.languageCode == "zh" ? Self.chinese : Self.english
    }

    private static func bundle(for language: String) -> Bundle {
        guard let url = Bundle.module.url(forResource: "Localizable", withExtension: "strings",
                                           subdirectory: nil, localization: language),
              let bundle = Bundle(url: url.deletingLastPathComponent()) else { return .module }
        return bundle
    }

    func callAsFunction(_ key: String) -> String {
        bundle.localizedString(forKey: key, value: key, table: nil)
    }

    func format(_ key: String, _ arguments: CVarArg...) -> String {
        String(format: self(key), arguments: arguments)
    }
}

extension EnvironmentValues {
    var conversationStrings: ConversationStrings { ConversationStrings(locale: locale) }
}
