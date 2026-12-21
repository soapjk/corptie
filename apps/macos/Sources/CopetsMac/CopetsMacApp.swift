import CorptieClientCore
import AppKit
import Combine
import os
import QuartzCore
import SwiftUI
import UserNotifications

package enum CorptieMacLauncher {
    @MainActor
    package static func main() {
        if CorptieAppEnvironment.canManageProductionBackend {
            let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            do {
                guard try ProductionInstanceLock.acquire(in: support.appendingPathComponent("Corptie", isDirectory: true))
                else { return }
                let data = try MacStorageMigration.prepare(support: support, home: FileManager.default.homeDirectoryForCurrentUser)
                setenv("CORPTIE_MAC_DATA_DIR", data.path, 1)
            } catch {
                ClientFailureDiagnostics.log(error, operation: "CopetsMacApp." + #function)
                NSLog("Corptie could not prepare production storage: %@", error.localizedDescription)
                let alert = NSAlert(error: error)
                alert.messageText = L10n("Could not start Corptie.")
                alert.runModal()
                return
            }
        }
        if #available(macOS 15.0, *) {
            ExplicitWindowLaunchApp.main()
        } else {
            CorptieMacApp.main()
        }
    }
}

// SceneBuilder cannot branch on API availability on our macOS 14 baseline.
// Select the App at launch so newer systems use native scene launch policies.
@available(macOS 15.0, *)
struct ExplicitWindowLaunchApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate

    var body: some Scene {
        Settings { EmptyView() }
            .defaultLaunchBehavior(.suppressed)
            .restorationBehavior(.disabled)
            .commands { SettingsNavigationCommands() }
    }
}

struct CorptieMacApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate

    var body: some Scene {
        Settings {
            EmptyView()
        }
        .commands { SettingsNavigationCommands() }
    }
}

struct SettingsNavigationCommands: Commands {
    @ObservedObject private var appLanguage = AppLanguageController.shared
    @ObservedObject private var updater = SoftwareUpdater.shared

    var body: some Commands {
        CommandGroup(after: .appInfo) {
            CheckForUpdatesButton(
                title: L10n("Check for Updates…"), isEnabled: updater.menuEnabled, status: updater.statusMessage
            ) { AppDelegate.shared?.checkForUpdates() }
        }

        CommandGroup(replacing: .appSettings) {
            Button(L10n("Settings...")) { AppDelegate.shared?.openSettings() }
                .keyboardShortcut(",", modifiers: .command)
        }
    }
}
