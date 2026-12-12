import CorptieClientCore
import AppKit
import Combine
import os
import QuartzCore
import SwiftUI
import UserNotifications

@main
enum CorptieMacLauncher {
    @MainActor
    static func main() {
        if CorptieAppEnvironment.canManageProductionBackend {
            let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            do {
                guard try ProductionInstanceLock.acquire(in: support.appendingPathComponent("Corptie", isDirectory: true))
                else { return }
            } catch {
                ClientFailureDiagnostics.log(error, operation: "CopetsMacApp." + #function)
                NSLog("Corptie could not acquire its production application lock: %@", error.localizedDescription)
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
    @ObservedObject private var updater = SoftwareUpdater.shared

    var body: some Commands {
        CommandGroup(after: .appInfo) {
            Button(L10n("Check for Updates…")) { AppDelegate.shared?.checkForUpdates() }
                .disabled(!updater.menuEnabled)
        }
        CommandGroup(replacing: .appSettings) {
            Button(L10n("Settings...")) { AppDelegate.shared?.openSettings() }
                .keyboardShortcut(",", modifiers: .command)
        }
    }
}
