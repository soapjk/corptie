import AppKit
import SwiftUI
import Testing
@testable import CorptieMac

@MainActor
struct MainWindowAndSidebarStateTests {
    @Test
    func everyTabOwnsAnIndependentSidebarState() {
        let router = AppTabRouter()

        for tab in AppTab.allCases {
            router.sidebarState(for: tab).visibility = .all
            #expect(router.sidebarState(for: tab).isVisible)
        }

        router.sidebarState(for: .console).toggle()
        #expect(!router.sidebarState(for: .console).isVisible)
        for tab in AppTab.allCases where tab != .console {
            #expect(router.sidebarState(for: tab).isVisible)
        }

        router.selectTab(.worktrees)
        router.sidebarState(for: .worktrees).toggle()
        #expect(!router.sidebarState(for: .worktrees).isVisible)
        router.selectTab(.console)
        #expect(!router.sidebarState(for: .console).isVisible)
        #expect(router.sidebarState(for: .automations).isVisible)
    }

    @Test
    func everyTabSidebarCanToggleWithoutChangingSelection() {
        let router = AppTabRouter()
        #expect(router.selectedTab == .console)

        for tab in AppTab.allCases {
            let state = router.sidebarState(for: tab)
            state.visibility = .all
            state.toggle()
            #expect(!state.isVisible)
            state.toggle()
            #expect(state.isVisible)
            #expect(router.selectedTab == .console)
        }
    }

    @Test
    func sessionSidebarNativeButtonRemainsOperableAcrossRepeatedCloseOpenCycles() {
        _ = NSApplication.shared
        let state = TabSidebarState(tab: .console)
        state.visibility = .all
        let button = MainWindowSidebarNSButton(sidebarState: state)

        #expect(!button.isHidden)
        #expect(button.isEnabled)
        #expect(!button.isBordered)
        #expect(button.contentTintColor == WorkbenchStyle.sidebarControlTint)
        #expect(button.accessibilityIdentifier() == "main-window.sidebar")
        #expect(button.accessibilityValue() as? String == L10n("Expanded"))

        for _ in 0..<3 {
            button.performClick(nil)
            #expect(!state.isVisible)
            #expect(!button.isHidden)
            #expect(button.isEnabled)
            #expect(!button.isBordered)
            #expect(button.contentTintColor == WorkbenchStyle.sidebarControlTint)
            #expect(button.accessibilityValue() as? String == L10n("Collapsed"))

            button.performClick(nil)
            #expect(state.isVisible)
            #expect(!button.isHidden)
            #expect(button.isEnabled)
            #expect(!button.isBordered)
            #expect(button.contentTintColor == WorkbenchStyle.sidebarControlTint)
            #expect(button.accessibilityValue() as? String == L10n("Expanded"))
        }
    }

    @Test
    func sidebarControlTintAdaptsToTheWindowAppearance() throws {
        // High-contrast names are match keys, not independently constructible appearances.
        let highContrast = NSWorkspace.shared.accessibilityDisplayShouldIncreaseContrast
        let cases: [(NSAppearance.Name, CGFloat)] = [
            (.aqua, highContrast ? 0 : 119 / 255),
            (.darkAqua, highContrast ? 1 : 174 / 255)
        ]
        for (name, white) in cases {
            let appearance = try #require(NSAppearance(named: name))
            var color: NSColor?
            appearance.performAsCurrentDrawingAppearance {
                color = WorkbenchStyle.sidebarControlTint.usingColorSpace(.sRGB)
            }
            let rgb = try #require(color)
            #expect(abs(rgb.redComponent - white) < 0.001)
            #expect(rgb.redComponent == rgb.greenComponent && rgb.greenComponent == rgb.blueComponent)
            #expect(rgb.alphaComponent == 1)
        }
    }

    @Test
    func sidebarButtonKeepsItsSymbolAndBouncesOnlyOnActivation() throws {
        _ = NSApplication.shared
        let state = TabSidebarState(tab: .console)
        state.visibility = .all
        let button = MainWindowSidebarNSButton(sidebarState: state)
        let icon = try #require(button.image)
        let layer = try #require(button.layer)
        #expect(icon.isTemplate)
        #expect(layer.animation(forKey: "sidebarBounce") == nil)

        for _ in 0..<2 {
            button.performClick(nil)
            #expect(button.image === icon)
            let bounce = layer.animation(forKey: "sidebarBounce") as? CAKeyframeAnimation
            #expect((bounce != nil) == !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion)
            layer.removeAnimation(forKey: "sidebarBounce")
            button.refreshAppearance()
            #expect(layer.animation(forKey: "sidebarBounce") == nil)
        }
    }

    @Test
    func nativeSidebarButtonRebindsWithoutOverwritingAnotherTabsState() {
        _ = NSApplication.shared
        let sessions = TabSidebarState(tab: .automations)
        let console = TabSidebarState(tab: .console)
        sessions.visibility = .all
        console.visibility = .all
        let button = MainWindowSidebarNSButton(sidebarState: sessions)

        button.performClick(nil)
        #expect(!sessions.isVisible)
        #expect(console.isVisible)

        button.bind(to: console)
        button.performClick(nil)
        #expect(!sessions.isVisible)
        #expect(!console.isVisible)

        button.bind(to: sessions)
        button.performClick(nil)
        #expect(sessions.isVisible)
        #expect(!console.isVisible)
    }

    @Test
    func mainWindowLevelPolicyRestoresTheDefaultLevel() {
        #expect(MainWindowLevelPolicy.level(isPinned: true) == .floating)
        #expect(MainWindowLevelPolicy.level(isPinned: false) == .normal)

        let window = NSWindow()
        window.level = MainWindowLevelPolicy.level(isPinned: true)
        #expect(window.level == .floating)
        window.level = MainWindowLevelPolicy.level(isPinned: false)
        #expect(window.level == .normal)
    }

    @Test
    func repeatedTabSidebarAndWindowLevelChangesStayOnTheSynchronousFastPath() {
        let router = AppTabRouter()
        let window = NSWindow()
        let tabs = AppTab.allCases
        let iterations = 10_000
        let start = CFAbsoluteTimeGetCurrent()

        for index in 0..<iterations {
            let tab = tabs[index % tabs.count]
            router.selectTab(tab)
            let state = router.sidebarState(for: tab)
            state.toggle()
            state.toggle()
            window.level = MainWindowLevelPolicy.level(isPinned: index.isMultiple(of: 2))
        }

        let elapsed = CFAbsoluteTimeGetCurrent() - start
        print("[MainWindowInteractionPerformance] \(iterations) mixed cycles: \(elapsed) seconds")
        #expect(elapsed < 1.0)
        #expect(router.sidebarState(for: .console).isVisible)
    }

    @Test
    func chromeAndEveryTabDeclareTheirSidebarContracts() throws {
        let sourceRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/CopetsMac")

        let mainTab = try String(
            contentsOf: sourceRoot.appendingPathComponent("MainTabView.swift"),
            encoding: .utf8
        )
        #expect(mainTab.contains("systemName: windowState.isPinned ? \"pin.fill\" : \"pin\""))
        #expect(mainTab.contains("isActive: windowState.isPinned"))
        #expect(!mainTab.contains("MainWindowSidebarToggleButton(sidebarState: sidebarState)"))
        #expect(mainTab.contains("setAccessibilityValue(L10n(isVisible ? \"Expanded\" : \"Collapsed\"))"))
        #expect(mainTab.contains(".environmentObject(router.sidebarState(for: tab))"))

        #expect(mainTab.contains("sharedSidebar: MainSidebar.shared"))
        #expect(mainTab.contains("MainSidebarHeading(selection: selection)"))
        let warRoom = try String(contentsOf: sourceRoot.appendingPathComponent("WarRoomView.swift"), encoding: .utf8)
        #expect(warRoom.contains("NavigationSplitView(columnVisibility: $sidebarState.visibility)"))
        let worktrees = try String(contentsOf: sourceRoot.appendingPathComponent("WorktreeManagementView.swift"), encoding: .utf8)
        #expect(worktrees.contains(".mainSidebar(.worktrees, configuration:"))

        let unifiedConsole = try String(
            contentsOf: sourceRoot.appendingPathComponent("UnifiedConsoleView.swift"),
            encoding: .utf8
        )
        #expect(unifiedConsole.contains(".mainSidebar(.console, configuration: sidebarConfiguration)"))
        #expect(unifiedConsole.contains("unifiedProjectOutlineSidebar"))
        #expect(unifiedConsole.contains("cardWorkspaceSidebar"))

        let roles = try String(
            contentsOf: sourceRoot.appendingPathComponent("RoleManagementView.swift"),
            encoding: .utf8
        )
        #expect(roles.contains("sidebarVisible: sidebarState.isVisible"))
        let inlineCondition = roles.filter { !$0.isWhitespace }
        #expect(inlineCondition.contains("canInlineSkills:RolesSkillsLayoutMetrics.mode(for:geometry.size.width)==.split&&sidebarState.isVisible"))

        #expect(!mainTab.contains("sessionDSH"))
        #expect(!mainTab.contains("SessionDSHView"))
    }

    @Test
    func appUsesRegularActivationAndRestoresMainWindowOnActivation() throws {
        let source = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/CopetsMac/Application/AppDelegate.swift")
        let contents = try String(contentsOf: source, encoding: .utf8)

        #expect(contents.contains("NSApp.setActivationPolicy(.regular)"))
        #expect(!contents.contains("NSApp.setActivationPolicy(.accessory)"))
        #expect(contents.contains("func applicationDidBecomeActive"))
        #expect(contents.contains("presentMainWindowAfterActivation()"))
        #expect(contents.contains("window.deminiaturize(nil)"))
        #expect(contents.contains("window.makeKeyAndOrderFront(nil)"))
    }

    @Test
    func legacyGlassWindowCannotBeCreatedAndGenericActionsUseMainWindow() throws {
        let sourceRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/CopetsMac")
        for name in ["FloatingPanelController.swift", "FloatingRootView.swift",
                     "Floating/Chrome/FloatingChrome.swift", "Floating/Chrome/FloatingPanelMenus.swift"] {
            #expect(!FileManager.default.fileExists(atPath: sourceRoot.appendingPathComponent(name).path))
        }
        let app = try String(contentsOf: sourceRoot.appendingPathComponent("Application/AppDelegate.swift"), encoding: .utf8)
        #expect(!app.contains("FloatingPanelController"))
        #expect(!app.contains("openSessionInPanel"))
        #expect(app.contains("self?.openSessionInMainWindow(sessionID: sessionID)"))
        #expect(app.contains("self?.openSessionInMainWindow(sessionID: sessionId)"))
        #expect(app.contains("L10n(\"Show Corptie\"), action: #selector(openWarRoom)"))
    }
}
