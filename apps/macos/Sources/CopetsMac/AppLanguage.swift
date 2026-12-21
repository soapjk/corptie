import Combine
import Foundation
import Observation
import SwiftUI

enum AppLanguage: String, CaseIterable, Identifiable {
    case system
    case english
    case simplifiedChinese

    var id: String { rawValue }

    var locale: Locale {
        switch self {
        case .system:
            let preferred = Locale.preferredLanguages.first ?? "en"
            let current = Locale.autoupdatingCurrent
            return current.language.languageCode == Locale(identifier: preferred).language.languageCode
                ? current : Locale(identifier: preferred)
        case .english:
            return Locale(identifier: "en")
        case .simplifiedChinese:
            return Locale(identifier: "zh-Hans")
        }
    }

    @MainActor var displayName: String {
        switch self {
        case .system:
            L10n("System Default")
        case .english:
            "English"
        case .simplifiedChinese:
            "简体中文"
        }
    }
}

@MainActor
@Observable
final class AppLanguageController: ObservableObject {
    static let shared = AppLanguageController()

    // Keep the existing publisher for menus and language pickers. Views that
    // call L10n directly observe the resolved bundle, without subscribing to
    // unrelated settings or doing file lookups on each layout pass.
    @ObservationIgnored @Published var selection: AppLanguage {
        didSet {
            guard selection != oldValue else { return }
            localizationBundle = Self.bundle(for: selection)
            CorptieAppEnvironment.userDefaults.set(selection.rawValue, forKey: storageKey)
        }
    }

    private(set) var localizationBundle: Bundle
    var locale: Locale { selection.locale }

    var languageCode: String {
        switch selection {
        case .system: Locale.preferredLanguages.first ?? "en"
        case .english: "en"
        case .simplifiedChinese: "zh-Hans"
        }
    }

    private static let english = loadBundle("en")
    private static let chinese = loadBundle("zh-Hans")

    private static func bundle(for language: AppLanguage) -> Bundle {
        language.locale.language.languageCode == "zh" ? chinese : english
    }

    private static func loadBundle(_ localization: String) -> Bundle {
        guard let url = AppResourceBundle.bundle.url(forResource: "Localizable", withExtension: "strings",
                                                       subdirectory: nil, localization: localization),
              let bundle = Bundle(url: url.deletingLastPathComponent()) else { return AppResourceBundle.bundle }
        return bundle
    }

    private let storageKey = "corptie.appLanguage"

    private init() {
        let stored = CorptieAppEnvironment.userDefaults.string(forKey: storageKey)
        let initial = stored.flatMap(AppLanguage.init(rawValue:)) ?? .system
        selection = initial
        localizationBundle = Self.bundle(for: initial)
    }
}

struct AppLanguageEnvironment: ViewModifier {
    @ObservedObject private var language = AppLanguageController.shared

    func body(content: Content) -> some View {
        content.environment(\.locale, language.locale)
    }
}

@MainActor
func L10n(_ key: String) -> String {
    AppLanguageController.shared.localizationBundle.localizedString(
        forKey: key,
        value: key,
        table: nil
    )
}

@MainActor
func L10nFormat(_ key: String, _ arguments: CVarArg...) -> String {
    String(
        format: L10n(key),
        locale: AppLanguageController.shared.locale,
        arguments: arguments
    )
}
