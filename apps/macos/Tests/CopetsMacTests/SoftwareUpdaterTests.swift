import AppKit
import Combine
import CryptoKit
import Sparkle
import SwiftUI
import Testing
@testable import CorptieMac

@MainActor
struct SoftwareUpdaterTests {
    private let info = [
        "CFBundleIdentifier": "com.corptie.mac",
        "CFBundleShortVersionString": "1.2.3",
        "CFBundleVersion": "42",
        "SUFeedURL": "https://updates.example.invalid/appcast.xml",
        "SUPublicEDKey": Curve25519.Signing.PrivateKey().publicKey.rawRepresentation.base64EncodedString()
    ]

    @Test func developmentAndUnknownVersionsCannotCheckForUpdates() {
        var development = info
        development["CFBundleIdentifier"] = "com.corptie.mac.development"
        let unknown = ["CFBundleIdentifier": "com.corptie.mac"]
        let malformed = ["CFBundleIdentifier": "com.corptie.mac", "CFBundleShortVersionString": "0.5.337-beta"]
        for (metadata, isDev, expected) in [
            (info, true, SoftwareUpdater.State.development),
            (development, false, .development),
            (unknown, false, .unknownVersion),
            (malformed, false, .unknownVersion)
        ] {
            let updater = SoftwareUpdater(info: metadata, isDevelopment: isDev)
            updater.start { _ in Issue.record("Must not create an updater"); throw URLError(.badURL) }
            #expect(updater.state == expected)
            #expect(!updater.canCheckForUpdates && !updater.isAvailable)
            #expect(updater.menuEnabled) // opens General with the reason and official download link
            updater.setAutomaticChecks(true)
            #expect(!updater.automaticallyChecksForUpdates)
        }
        #expect(SoftwareUpdater.releasesURL.absoluteString == "https://github.com/soapjk/corptie/releases/latest")
    }

    @Test func invalidOrPartialConfigurationAndStartFailureStayUnavailable() {
        let invalid: [(String, String?)] = [
            ("SUFeedURL", nil), ("SUPublicEDKey", nil),
            ("SUFeedURL", "http://example.com/feed"), ("SUFeedURL", "https:///feed"),
            ("SUFeedURL", "https://user:pass@example.com/feed"), ("SUFeedURL", "https://example.com/feed#x"),
            ("SUPublicEDKey", "not a key"), ("SUPublicEDKey", Data(repeating: 0, count: 32).base64EncodedString())
        ]
        for (name, value) in invalid {
            var metadata = info
            metadata[name] = value
            let updater = SoftwareUpdater(info: metadata, isDevelopment: false)
            updater.start { _ in Issue.record("Invalid inputs reached Sparkle"); throw URLError(.badURL) }
            #expect(updater.state == .invalidConfiguration)
            #expect(!updater.canCheckForUpdates && !updater.canChangeAutomaticChecks)
            updater.setAutomaticChecks(true)
            #expect(!updater.automaticallyChecksForUpdates)
        }

        let updater = SoftwareUpdater(info: info, isDevelopment: false)
        updater.start { _ in throw URLError(.badURL) }
        #expect(updater.state == .startFailed)
        #expect(!updater.isAvailable && updater.menuEnabled)
        #expect(!updater.canChangeAutomaticChecks && !updater.canCheckForUpdates)
        #expect(updater.statusMessage == L10n("The software updater could not start."))
    }

    @Test func unavailableSectionFitsLongVersionsAndKeepsTheMenuFallback() {
        var metadata = info
        metadata["CFBundleShortVersionString"] = String(repeating: "2026.12.", count: 8) + "1"
        metadata["SUPublicEDKey"] = nil
        let updater = SoftwareUpdater(info: metadata, isDevelopment: false)
        let host = NSHostingController(rootView: SoftwareUpdateSettingsSection(updater: updater))
        for width: CGFloat in [300, 519, 720] {
            let size = host.sizeThatFits(in: NSSize(width: width, height: 800))
            #expect(size.width <= width + 1)
            #expect(size.height > 0 && size.height < 800)
        }
        #expect(updater.state == .invalidConfiguration)
        #expect(updater.menuEnabled && !updater.canCheckForUpdates && !updater.canChangeAutomaticChecks)
    }

    @Test func settingsUseOneLiveSessionWithoutChecksOnLayoutOrPreferenceWrites() {
        let updater = SoftwareUpdater(info: info, isDevelopment: false)
        let canCheck = CurrentValueSubject<Bool, Never>(true)
        let automatic = CurrentValueSubject<Bool, Never>(false)
        var starts = 0
        var checks = 0
        var changes: [Bool] = []
        for _ in 0..<2 {
            updater.start { _ in
                starts += 1
                return SoftwareUpdater.Session(
                    canCheck: canCheck.eraseToAnyPublisher(),
                    inProgress: Just(false).eraseToAnyPublisher(),
                    automaticChecks: automatic.eraseToAnyPublisher(),
                    setAutomaticChecks: { changes.append($0); automatic.send($0) },
                    check: { checks += 1; canCheck.send(false) }
                )
            }
        }
        #expect(starts == 1 && updater.isAvailable)
        #expect(updater.versionLabel.contains("1.2.3") && updater.versionLabel.contains("42"))
        #expect(updater.state == .ready)
        let host = NSHostingController(rootView: SoftwareUpdateSettingsSection(updater: updater))
        let start = ContinuousClock.now
        for _ in 0..<3 {
            for width: CGFloat in [720, 519, 390, 300] {
                let size = host.sizeThatFits(in: NSSize(width: width, height: 800))
                #expect(size.width <= width + 1)
                #expect(size.height > 0 && size.height < 800)
            }
        }
        print("Software Update section, 12 layout measurements including first render: \(start.duration(to: .now))")
        updater.setAutomaticChecks(true)
        updater.setAutomaticChecks(true)
        #expect(changes == [true] && updater.automaticallyChecksForUpdates)
        automatic.send(false)
        #expect(!updater.automaticallyChecksForUpdates)
        #expect(checks == 0)
        updater.checkForUpdates()
        updater.checkForUpdates()
        #expect(checks == 1 && !updater.canCheckForUpdates && !updater.menuEnabled)
        canCheck.send(true)
        #expect(updater.menuEnabled)
    }

    @Test func automaticCheckPreferenceDependsOnUpdaterAvailability() {
        let updater = SoftwareUpdater(info: info, isDevelopment: false)
        let canCheck = CurrentValueSubject<Bool, Never>(false)
        let progress = CurrentValueSubject<Bool, Never>(false)
        var changes: [Bool] = []
        var checks = 0
        updater.start { _ in
            SoftwareUpdater.Session(
                canCheck: canCheck.eraseToAnyPublisher(),
                inProgress: progress.eraseToAnyPublisher(),
                automaticChecks: Just(false).eraseToAnyPublisher(),
                setAutomaticChecks: { changes.append($0) },
                check: { checks += 1 }
            )
        }
        #expect(!updater.canChangeAutomaticChecks && !updater.menuEnabled)
        #expect(updater.statusMessage == L10n("The updater is unavailable."))
        updater.setAutomaticChecks(true)
        #expect(changes.isEmpty)

        progress.send(true)
        #expect(updater.canChangeAutomaticChecks && !updater.menuEnabled)
        #expect(updater.statusMessage == L10n("Update in progress…"))
        updater.setAutomaticChecks(true)
        #expect(changes == [true])
        updater.checkForUpdates()
        #expect(checks == 0)

        // Sparkle now permits bringing the existing prompt to the front.
        canCheck.send(true)
        #expect(updater.menuEnabled && updater.canChangeAutomaticChecks)
        #expect(updater.statusMessage == L10n("Update in progress…"))
        updater.checkForUpdates()
        #expect(checks == 1)
        progress.send(false)
        #expect(updater.canChangeAutomaticChecks && updater.statusMessage == L10n("Ready to check for updates."))
    }

    @Test func sparkleCallbacksSeparateNoUpdateCancellationAndFailure() throws {
        let model = SoftwareUpdater(info: info, isDevelopment: false)
        // Exercise the optional Objective-C delegate selectors with a dormant
        // controller. No network, scheduled checks or preference changes.
        let controller = SPUStandardUpdaterController(startingUpdater: false, updaterDelegate: model, userDriverDelegate: nil)
        let source = controller.updater
        for selector in [
            "feedURLStringForUpdater:", "updater:mayPerformUpdateCheck:error:", "updater:didFindValidUpdate:",
            "updaterDidNotFindUpdate:", "updater:didFinishUpdateCycleForUpdateCheck:error:", "userDidCancelDownload:"
        ] {
            #expect(model.responds(to: NSSelectorFromString(selector)))
        }
        #expect(model.feedURLString(for: source) == info["SUFeedURL"])
        try model.updater(source, mayPerform: .updates)
        #expect(model.state == .checking)
        model.updaterDidNotFindUpdate(source)
        #expect(model.state == .noUpdate)
        let noUpdate = NSError(domain: SUSparkleErrorDomain, code: Int(SUError.noUpdateError.rawValue))
        model.updater(source, didFinishUpdateCycleFor: .updates, error: noUpdate)
        #expect(model.state == .noUpdate)
        try model.updater(source, mayPerform: .updatesInBackground)
        model.updater(source, didFinishUpdateCycleFor: .updatesInBackground, error: URLError(.timedOut))
        #expect(model.state == .failed)
        try model.updater(source, mayPerform: .updates)
        model.updater(source, didFinishUpdateCycleFor: .updates, error: nil)
        #expect(model.state == .cancelled)
        #expect(SoftwareUpdater.State.updateAvailable.finishing(with: nil) == .updateAvailable)
        #expect(SoftwareUpdater.State.checking.finishing(with: URLError(.cancelled)) == .cancelled)
    }

    @Test func bothLaunchScenesAndStatusMenuUseTheSameActionAndSettingsSection() throws {
        let sources = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().appendingPathComponent("Sources/CopetsMac")
        func source(_ name: String) throws -> String {
            try String(contentsOf: sources.appendingPathComponent(name), encoding: .utf8)
        }
        let app = try source("CopetsMacApp.swift")
        #expect(app.components(separatedBy: ".commands { SettingsNavigationCommands() }").count == 3)
        #expect(app.contains("CommandGroup(after: .appInfo)"))
        #expect(app.contains("AppDelegate.shared?.checkForUpdates()"))
        let delegate = try source("Application/AppDelegate.swift")
        #expect(delegate.contains("action: #selector(checkForUpdates)"))
        #expect(delegate.contains("softwareUpdater = SoftwareUpdater.shared"))
        #expect(delegate.contains("pendingSettingsTab = .general"))
        #expect(delegate.contains("if !softwareUpdater.hasSparkleSession"))
        #expect(delegate.contains("softwareUpdater.checkForUpdates()"))
        let settings = try source("Settings/SettingsView.swift")
        #expect(settings.contains("SoftwareUpdateSettingsSection(updater: .shared)"))
        let section = try source("Settings/SoftwareUpdateSettingsSection.swift")
        #expect(section.contains("SettingsSectionHeading(") && section.contains("SettingsOptionRow("))
        #expect(!section.contains(".task") && !section.contains(".onAppear"))
        let implementation = try source("Application/SoftwareUpdater.swift")
        #expect(!implementation.contains("automaticallyDownloadsUpdates"))
        #expect(!implementation.contains("Timer") && !implementation.contains("runModal"))
        for locale in ["en", "zh-Hans"] {
            let strings = try source("Resources/\(locale).lproj/Localizable.strings")
            for key in ["Software Update", "Check for Updates…", "Check Now", "Automatically check for updates"] {
                #expect(strings.contains("\"\(key)\" = "))
            }
        }
    }

    @Test func menuAndSettingsFollowTheSelectedLanguage() {
        let language = AppLanguageController.shared
        let original = language.selection
        defer { language.selection = original }
        let updater = SoftwareUpdater(info: info, isDevelopment: true)
        language.selection = .simplifiedChinese
        #expect(L10n("Check for Updates…") == "检查更新…")
        #expect(updater.versionLabel == "版本 1.2.3（构建号 42）")
        #expect(updater.state.message == "开发版不检查正式版更新。")
        language.selection = .english
        #expect(L10n("Check for Updates…") == "Check for Updates…")
        #expect(updater.versionLabel == "Version 1.2.3 (build 42)")
    }
}
