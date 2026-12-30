import AppKit
import SwiftUI
import Testing
@testable import CorptieMac

@MainActor
struct SettingsWindowLayoutTests {
    @Test
    func categoriesUseTheSharedResizableColumn() throws {
        #expect(SettingsTab.allCases.count == 12)
        #expect(SettingsTab.allCases.prefix(4).last == .tokenUsage)
        #expect(SettingsTab.tokenUsage.isEmbeddedManagementPage)
        #expect(!SettingsTab.tokenUsage.hasSharedSettings)
        #expect(SettingsTab.allCases.first == .account)
        #expect(SettingsTab.account.isEmbeddedManagementPage)
        #expect(!SettingsTab.account.hasSharedSettings)
        let suite = "SettingsWindowLayoutTests.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let sidebarController = MainSidebarController()
        sidebarController.select(.settings)
        let controller = ConsoleSplitController(mode: .sessionList, sidebar: MainSidebarSlot(controller: sidebarController),
            detail: SettingsView(loadsSettings: false)
                .environment(\.mainSidebarController, SidebarReference(sidebarController)), defaults: defaults)
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 900, height: 700),
            styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentViewController = controller
        defer {
            window.contentViewController = nil
            window.close()
        }
        let splitView = controller.splitView
        let sidebar = try #require(splitView.arrangedSubviews.first)
        let detail = try #require(splitView.arrangedSubviews.last)
        for width: CGFloat in [900, 1280, 1920, 900] {
            window.setContentSize(NSSize(width: width, height: 700))
            splitView.layoutSubtreeIfNeeded()
            let slot = sidebarController.slot
            #expect(slot.isDescendant(of: sidebar))
            #expect(slot.subviews.count == 1)
            #expect(slot.subviews.first?.frame == slot.bounds)
            #expect(abs(slot.bounds.width - sidebar.frame.width) <= 1)
            #expect(abs(sidebar.frame.width - MainWindowMinimumSizePolicy.projectColumnDefaultWidth) <= 1)
            #expect(detail.frame.width > sidebar.frame.width)
            #expect(abs(splitView.bounds.width - width) <= 1)
            #expect(abs(splitView.bounds.height - 700) <= 1)
            for pane in [sidebar, detail] {
                #expect(abs(pane.frame.minY) <= 1)
                #expect(abs(pane.frame.height - splitView.bounds.height) <= 1)
            }
            #expect(abs(sidebar.frame.minX) <= 1)
            #expect(abs(detail.frame.maxX - splitView.bounds.width) <= 1)
            print("settings split: host=\(width) sidebar=\(sidebar.frame.width) detail=\(detail.frame.width)")
        }
    }

    @Test
    func settingsPageFitsMultipleMainWindowSizesWithoutFixedWindowDimensions() {
        let hostingView = NSHostingView(rootView: SettingsView())
        for size in [NSSize(width: 900, height: 650), NSSize(width: 1280, height: 900)] {
            hostingView.frame = NSRect(origin: .zero, size: size)
            hostingView.layoutSubtreeIfNeeded()
            #expect(hostingView.fittingSize.width <= size.width)
            #expect(hostingView.fittingSize.height <= size.height)
        }
    }

    @Test func loadedFormsFitCompactWidthsAndKeepDraftWhenSidebarCollapses() throws {
        let draft = SettingsDraftState()
        draft.receive(try JSONDecoder().decode(BackendSettings.self, from: Data(#"{"dataRoot":"/test/root"}"#.utf8)))
        draft.codeDiff.tool = "vscode"
        let host = NSHostingView(rootView: SettingsView(draft: draft, loadsSettings: false))
        for width: CGFloat in [900, 799, 600, 479, 900] {
            host.frame = NSRect(x: 0, y: 0, width: width, height: 560)
            host.layoutSubtreeIfNeeded()
            RunLoop.main.run(until: Date().addingTimeInterval(0.01))
            host.layoutSubtreeIfNeeded()
            #expect(host.fittingSize.width <= width)
            #expect(host.fittingSize.height <= 560)
            #expect(draft.codeDiff.tool == "vscode")
            #expect(draft.dirtyTabs == [.general])
        }
    }

    @Test
    func everyExistingSettingsRouteRemainsDeclared() throws {
        #expect(Set(SettingsTab.allCases) == [
            .account,
            .general,
            .provider,
            .tokenUsage,
            .appearance,
            .notifications,
            .proxy,
            .gateway,
            .devices,
            .roles,
            .memory,
            .archivedSessions,
        ])

        let source = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/CopetsMac/Settings/SettingsView.swift")
        let contents = try String(contentsOf: source, encoding: .utf8)

        for route in ["account", "general", "provider", "tokenUsage", "appearance", "notifications", "proxy", "gateway", "devices", "roles", "memory", "archivedSessions"] {
            #expect(contents.contains("case .\(route):"))
        }
        #expect(contents.contains("AccountIdentityLabel(signedIn: cloud.signedIn, style: .settings"))
        #expect(contents.contains("DesktopAccountPage { selectedTab = .devices }"))
        #expect(contents.contains("CorptieAccountView(signedIn: cloud.signedIn"))
        #expect(contents.contains("notice: cloud.accountNotice"))
        #expect(contents.contains("retry: retryRestore"))
        let mac = source.deletingLastPathComponent().deletingLastPathComponent()
        let devices = try String(contentsOf: mac.appendingPathComponent("ClientDevicesSettingsView.swift"), encoding: .utf8)
        #expect(devices.contains("AppTabRouter.shared.openAccount()"))
        #expect(!devices.contains("cloud.signIn()") && !devices.contains("cloud.signOut()"))
        #expect(devices.contains("cloud.refreshDeviceDirectory()"))
        #expect(devices.contains("cloudRevocation = device"))
        #expect(contents.contains("loadsDeviceProjects: usesDeviceSettings || [.archivedSessions, .roles, .provider, .tokenUsage].contains(selectedTab)"))
        #expect(contents.contains("[.memory, .proxy, .gateway].contains(selectedTab)"))
        #expect(contents.contains("DeviceMemorySettings(connection: source"))
        #expect(contents.contains("DeviceConnectionSettings(connection: source"))
        #expect(contents.contains("selectedSource?.key"))
        #expect(contents.contains("if source.route.local"))
        #expect(contents.contains("AppearanceSettingsView()"))
        let appearance = try String(contentsOf: source.deletingLastPathComponent().appendingPathComponent("AppearanceSettingsView.swift"), encoding: .utf8)
        #expect(appearance.contains("LocalWallpaperSettingsView()"))
        #expect(contents.contains("ForEach(SettingsTab.allCases"))
        #expect(contents.contains("selectedTab = tab"))
        #expect(!contents.contains(".tabItem"))
        #expect(contents.contains(".mainSidebar(.settings, configuration:"))
        #expect(!contents.contains("HSplitView {"))
        #expect(!contents.contains("onClose()"))
        #expect(!contents.contains("SettingsWindowLayout"))
        #expect(!contents.contains("sidebarToggle"))
        #expect(!contents.contains("@ObservedObject private var backendClient"))
        #expect(contents.contains("settingsState.settings"))
        #expect(contents.contains("settings.save"))
        #expect(contents.contains("await saveAllSettings()"))
        let formStart = try #require(contents.range(of: "private func settingsForm("))
        let form = contents[formStart.upperBound...]
        let firstPage = try #require(form.range(of: "selectedSettingsTab"))
        let header = form[..<firstPage.lowerBound]
        #expect(!header.contains("Text(") && !header.contains("Divider()"))
        #expect(form.contains("settingsFeedback") && form.contains("saveStatus"))
        let general = contents.components(separatedBy: "private var generalSettingsTab")[1]
            .components(separatedBy: "private var providerSettingsTab")[0]
        #expect(!general.contains("ProviderEnvironmentSettingsView()"))
        #expect(!general.contains("FoundationModelSettingsView("))
        #expect(!general.contains("终端选项解析"))
        #expect(contents.contains("ProviderCommonSettingsView(state: common"))
        #expect(contents.contains("common: common, backend: backendClient"))
        #expect(!contents.contains("Text(L10n(\"Codex Backend\"))"))
        #expect(!contents.contains("DisclosureGroup(\"终端选项解析"))
        #expect(!contents.contains("sessionCreationDefaults:"))
        let mobileSource = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("ipad/Sources/PadAppShell.swift")
        let mobile = try String(contentsOf: mobileSource, encoding: .utf8)
        #expect(mobile.contains("case .provider, .tokenUsage:"))
        #expect(mobile.contains("showsUsage: tab == .tokenUsage"))
        #expect(mobile.contains(".id(selectedTab == .tokenUsage ? PadSettingsTab.provider : selectedTab)"))
        #expect(contents.contains("case .provider, .tokenUsage:"))
        #expect(contents.contains("showsUsage: selectedTab == .tokenUsage"))
        #expect(mobile.contains("ProviderCommonSettingsView(state: common"))
        #expect(mobile.contains("load: common.models"))
    }

    @Test func everySettingsEntryRoutesToTheResidentMainWindowPage() throws {
        let sources = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("Sources/CopetsMac")
        let delegate = try String(contentsOf: sources.appendingPathComponent("Application/AppDelegate.swift"), encoding: .utf8)
        let route = delegate.components(separatedBy: "@objc func openSettings() {")[1]
            .components(separatedBy: "@objc private func openCollaboration")[0]
        #expect(route.contains("AppTabRouter.shared.selectTab(.settings)"))
        #expect(route.contains("openWarRoom()"))
        #expect(!route.contains("NSWindow("))
        #expect(!delegate.contains("settingsWindow"))
        let app = try String(contentsOf: sources.appendingPathComponent("CopetsMacApp.swift"), encoding: .utf8)
        #expect(app.contains("CommandGroup(replacing: .appSettings)"))
        #expect(app.contains(".keyboardShortcut(\",\", modifiers: .command)"))
        #expect(!app.contains("SettingsView()"))
        let router = AppTabRouter()
        router.selectTab(.settings)
        #expect(router.selectedTab == .settings)
        #expect(router.sidebarState(for: .settings).isSelected)
        router.selectTab(.console)
        #expect(!router.sidebarState(for: .settings).isSelected)
        var pages: [AppTab: NSView] = [:]
        let container = MainTabPageContainer(animationDuration: 0) { tab in
            let page = NSView()
            pages[tab] = page
            return page
        }
        container.frame = NSRect(x: 0, y: 0, width: 1000, height: 700)
        container.select(.settings, animated: false)
        let settingsPage = try #require(pages[.settings])
        settingsPage.identifier = .init("unsaved-draft")
        container.select(.console, animated: false)
        container.select(.settings, animated: false)
        #expect(pages[.settings] === settingsPage)
        #expect(pages[.settings]?.identifier?.rawValue == "unsaved-draft")
        #expect(container.cachedPageCount == 2)
    }

    @Test func providerSettingsSeparateSharedModelsFromProviderSpecificGroups() throws {
        let sources = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("Sources/CopetsMac")
        let settings = try String(contentsOf: sources.appendingPathComponent("Settings/SettingsView.swift"), encoding: .utf8)
        let page = settings.components(separatedBy: "private var providerSettingsTab: some View {")[1]
            .components(separatedBy: "private var archivedSessionsTab")[0]
        let providerGroups = try #require(page.range(of: "ProviderSettingsPanel("))
        let sharedModels = try #require(page.range(of: "ProviderCommonSettingsView(state: common"))
        #expect(providerGroups.lowerBound < sharedModels.lowerBound)
        #expect(!page.contains("GroupBox {"))
        #expect(page.contains("localAccountPicker:"))
        #expect(page.contains("ProviderAccountPicker(providerID: engine.id"))
        #expect(page.contains("if visible { installProviderDevices() }"))
        #expect(page.contains("providerPage.install((includesLocal ? [localProviderHost] : []) + remote)"))
        #expect(page.contains("deviceProjects.canUse(source)"))
        #expect(page.contains("expectedServer: id, principalID: scope.principalID"))
        #expect(page.contains("ProviderBrandLabel("))
        let shared = sources.deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("packages/CorptieConversation/Sources/CorptieConversation")
        let view = try String(contentsOf: shared.appendingPathComponent("TaskCreationDefaultsSettingsView.swift"), encoding: .utf8)
        let grid = try #require(view.range(of: "section(.creation,"))
        let budget = try #require(view.range(of: "section(.budget,"))
        let background = try #require(view.range(of: "section(.foundation,"))
        #expect(grid.lowerBound < budget.lowerBound && budget.lowerBound < background.lowerBound)
        #expect(view.components(separatedBy: "Divider()").count == 3)
        let panel = try String(contentsOf: shared.appendingPathComponent("ProviderSettingsPanel.swift"), encoding: .utf8)
        #expect(!panel.contains("host.id == model.hosts.first"))
        #expect(panel.contains("if let settings = model.common"))

        let firstRun = try String(contentsOf: sources.appendingPathComponent("FirstRunSetupView.swift"), encoding: .utf8)
        let groups = firstRun.components(separatedBy: "struct ProviderEnvironmentSettingsView: View {")[1]
        #expect(groups.contains("ProviderAccountsView(provider: provider"))
        #expect(groups.contains("ProviderRuntimeSettingsView(providerId: provider.id"))
        #expect(!groups.contains("FirstRunProviderCard(provider: provider"))
        #expect(!groups.contains("automaticallyChecksChanges: true"))
        #expect(!groups.contains("pathChanged"))
        #expect(firstRun.contains("guard automaticallyChecksChanges, autoCheckTrigger > 0 else { return }"))
        #expect(!firstRun.contains("Button(L10n(\"检测连接\")"))
        #expect(!groups.contains("TaskCreationDefaultsSettingsView"))
    }
}
