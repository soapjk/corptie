import AppKit
import SwiftUI
import Testing
@testable import CorptieMac

@MainActor
struct SettingsWindowLayoutTests {
    @Test
    func categoriesUseCompactResizableColumnInsteadOfAnEightItemHorizontalBar() {
        #expect(SettingsTab.allCases.count == 10)
        #expect(SettingsPageLayout.sidebarMinimum == 180)
        #expect(SettingsPageLayout.sidebarIdeal == 200)
        #expect(SettingsPageLayout.sidebarMaximum == 240)
    }

    @Test
    func columnsFillTheViewportAndSidebarStaysBoundedWhenTheWindowGrows() throws {
        let host = NSHostingView(rootView: SettingsView(loadsSettings: false))
        host.sizingOptions = []
        func split(in view: NSView) -> NSSplitView? {
            if let view = view as? NSSplitView { return view }
            return view.subviews.lazy.compactMap { split(in: $0) }.first
        }
        for width: CGFloat in [900, 1280, 1920, 900] {
            host.frame = NSRect(x: 0, y: 0, width: width, height: 700)
            host.layoutSubtreeIfNeeded()
            let splitView = try #require(split(in: host))
            splitView.layoutSubtreeIfNeeded()
            let sidebar = try #require(splitView.arrangedSubviews.first)
            let detail = try #require(splitView.arrangedSubviews.last)
            #expect(sidebar.frame.width >= SettingsPageLayout.sidebarMinimum - 1)
            #expect(sidebar.frame.width <= SettingsPageLayout.sidebarMaximum + 1)
            #expect(detail.frame.width > sidebar.frame.width)
            // Reserve the shared header once. Both edges must meet the
            // remaining viewport even when the host flips its Y axis.
            let headerHeight = MainWindowPageLayoutMetrics.outerPadding
                + MainWindowPageLayoutMetrics.headerPrimaryRowHeight
            let content = host.bounds.divided(
                atDistance: headerHeight, from: host.isFlipped ? .minYEdge : .maxYEdge
            ).remainder
            let viewport = splitView.convert(splitView.bounds, to: host)
            #expect(abs(viewport.minX - content.minX) <= 1)
            #expect(abs(viewport.minY - content.minY) <= 1)
            #expect(abs(viewport.maxY - content.maxY) <= 1)
            #expect(abs(viewport.width - content.width) <= 1)
            #expect(abs(viewport.height - content.height) <= 1)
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
            .general,
            .provider,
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

        for route in ["general", "provider", "appearance", "notifications", "proxy", "gateway", "devices", "roles", "memory", "archivedSessions"] {
            #expect(contents.contains("case .\(route):"))
        }
        #expect(contents.contains("AppearanceSettingsView()"))
        let appearance = try String(contentsOf: source.deletingLastPathComponent().appendingPathComponent("AppearanceSettingsView.swift"), encoding: .utf8)
        #expect(appearance.contains("LocalWallpaperSettingsView()"))
        #expect(contents.contains("ForEach(SettingsTab.allCases"))
        #expect(contents.contains("selectedTab = tab"))
        #expect(!contents.contains(".tabItem"))
        #expect(contents.contains("HSplitView {"))
        #expect(!contents.contains("onClose()"))
        #expect(!contents.contains("SettingsWindowLayout"))
        #expect(!contents.contains("sidebarToggle"))
        #expect(!contents.contains("@ObservedObject private var backendClient"))
        #expect(contents.contains("settingsState.settings"))
        #expect(contents.contains("settings.save"))
        #expect(contents.contains("await saveAllSettings()"))
        let general = contents.components(separatedBy: "private var generalSettingsTab")[1]
            .components(separatedBy: "private var providerSettingsTab")[0]
        #expect(!general.contains("ProviderEnvironmentSettingsView()"))
        #expect(!general.contains("FoundationModelSettingsView("))
        #expect(!general.contains("终端选项解析"))
        #expect(contents.contains("TaskCreationDefaultsSettingsView("))
        #expect(contents.contains("draft: Binding("))
        #expect(!contents.contains("Text(L10n(\"Codex Backend\"))"))
        #expect(!contents.contains("DisclosureGroup(\"终端选项解析"))
        #expect(contents.contains("sessionCreationDefaults:"))
        let mobileSource = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("ipad/Sources/PadAppShell.swift")
        let mobile = try String(contentsOf: mobileSource, encoding: .utf8)
        #expect(mobile.contains("case .provider:"))
        #expect(mobile.contains("TaskCreationDefaultsSettingsView("))
        #expect(mobile.contains("api.saveTaskCreationSettings(value)"))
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
        let verificationBudget = try #require(page.range(of: "VerificationBudgetSettingsView {"))
        let sharedModels = try #require(page.range(of: "TaskCreationDefaultsSettingsView("))
        let backgroundModels = try #require(page.range(of: "FoundationModelSettingsView("))
        let providerGroups = try #require(page.range(of: "ProviderSettingsPanel("))
        #expect(page.contains("共用配置"))
        #expect(page.components(separatedBy: "GroupBox {").dropFirst().count == 3)
        #expect(verificationBudget.lowerBound < sharedModels.lowerBound)
        #expect(sharedModels.lowerBound < backgroundModels.lowerBound)
        #expect(providerGroups.lowerBound < verificationBudget.lowerBound)
        #expect(page.contains("loadProviderDevices()"))
        #expect(page.contains("ProviderBrandLabel("))
        #expect(page.contains("draft: Binding("))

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
