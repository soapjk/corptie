import Foundation
import AppKit
import Testing
@testable import CorptieMac

@MainActor
struct MainTabNotificationIsolationTests {
    @Test
    func notificationRendererUsesAnIndependentSurfaceWithLeafOwnedState() throws {
        let source = try mainTabSource()
        let contentSurface = try sourceSlice(
            source,
            from: "struct MainWindowContentView: View {",
            through: "struct MainWindowFixedChromeView: View {"
        )
        let taskSurface = try sourceSlice(
            source,
            from: "struct MainWindowTaskSurfaceView: View {",
            through: "private struct MainWindowChromeControls: View {"
        )
        let notification = try sourceSlice(
            source,
            from: "private struct MainWindowBackgroundTaskOverlay: View {",
            through: "// 跨 Tab 导航路由器"
        )

        #expect(!contentSurface.contains("MainWindowBackgroundTaskOverlay()"))
        #expect(taskSurface.contains("MainWindowBackgroundTaskOverlay()"))
        #expect(!contentSurface.contains("@StateObject private var backgroundTasks"))
        #expect(!contentSurface.contains("@StateObject private var backendClient"))
        #expect(!contentSurface.contains("@StateObject private var entityClient"))
        #expect(notification.contains("@StateObject private var backgroundTasks"))
        #expect(notification.contains("@StateObject private var backendClient"))
        #expect(notification.contains("@StateObject private var entityClient"))
    }

    @Test
    func tabHeaderContainerDoesNotContainNotificationRendering() throws {
        let source = try mainTabSource()
        let tabSurface = try sourceSlice(
            source,
            from: "struct MainWindowContentView: View {",
            through: "struct MainWindowFixedChromeView: View {"
        )

        #expect(tabSurface.contains("MainWindowNavigationRail(selection:"))
        #expect(!tabSurface.contains("BackgroundTaskStatusBar"))
        #expect(!tabSurface.contains("backgroundTasks.records"))
        #expect(!tabSurface.contains("Connecting to the server…"))
    }

    @Test
    func navigationUsesOneSplitAndOneIconFooter() throws {
        let source = try mainTabSource()
        #expect(source.contains("MainSidebarSlot(tab: selectionState.selectedTab)"))
        #expect(source.contains("sharedSidebar: MainSidebar.shared"))
        #expect(!source.contains(".padding(.leading, navigationWidth)"))
        let railURL = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/CopetsMac/MainWindowNavigationRail.swift")
        let rail = try String(contentsOf: railURL, encoding: .utf8)
        #expect(rail.contains("main-window.tab-menu"))
        #expect(rail.contains("MainWindowSidebarToggleButton(sidebar: sidebar)"))
        #expect(!rail.contains("CompactWindowControls()"))
        #expect(!rail.contains("ui.navigation.showLabels"))
    }

    @Test
    func restoresSelectionAndSharedCollapseWithoutChangingTheSavedWidth() throws {
        let suite = "MainSidebarTests." + UUID().uuidString
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        defaults.set(345.0, forKey: "console.nativeSidebar.listWidth.v2")
        let router = AppTabRouter(defaults: defaults)
        let sidebar = MainSidebar(defaults: defaults)
        #expect(!sidebar.collapsed)
        sidebar.synchronize(true)
        router.selectTab(.resources)
        router.selectTab(.settings)
        let restored = AppTabRouter(defaults: defaults)
        #expect(restored.selectedTab == .settings)
        #expect(restored.sidebarState(for: .settings).isSelected)
        #expect(!restored.sidebarState(for: .console).isSelected)
        let restoredSidebar = MainSidebar(defaults: defaults)
        #expect(restoredSidebar.collapsed)
        #expect(restoredSidebar.width == 345)
        restoredSidebar.synchronize(false)
        #expect(!MainSidebar(defaults: defaults).collapsed)
    }

    @Test
    func onlySelectedContentIsAttachedToTheSharedSlot() {
        let sidebar = MainSidebar(defaults: .standard)
        let slot = NSView(frame: NSRect(x: 0, y: 0, width: 300, height: 540))
        let console = NSView(), settings = NSView()
        sidebar.slot = slot
        sidebar.register(console, for: .console)
        sidebar.register(settings, for: .settings)
        #expect(console.superview === slot)
        #expect(settings.superview == nil)
        sidebar.display(.settings)
        #expect(console.superview == nil)
        #expect(settings.superview === slot)
        #expect(settings.frame == slot.bounds)
        sidebar.display(.console)
        #expect(slot.subviews.count == 1)
        #expect(console.superview === slot)
    }

    @Test
    func tabSelectionPublishesOnlyThroughSelectionAndPerTabActivationState() {
        let router = AppTabRouter()

        #expect(router.selectedTab == .console)
        #expect(router.sidebarState(for: .console).isSelected)
        router.selectTab(.resources)
        #expect(router.selectedTab == .resources)
        #expect(!router.sidebarState(for: .console).isSelected)
        #expect(router.sidebarState(for: .resources).isSelected)

        router.selectTab(.automations)
        #expect(router.selectedTab == .automations)
        #expect(!router.sidebarState(for: .resources).isSelected)
        #expect(router.sidebarState(for: .automations).isSelected)

        router.selectTab(.automations)
        #expect(router.selectedTab == .automations)
        #expect(router.sidebarState(for: .automations).isSelected)
        for tab in AppTab.allCases where tab != .automations {
            #expect(!router.sidebarState(for: tab).isSelected)
        }
    }

    private func mainTabSource() throws -> String {
        let source = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/CopetsMac/MainTabView.swift")
        return try String(contentsOf: source, encoding: .utf8)
    }

    private func sourceSlice(
        _ source: String,
        from startMarker: String,
        through endMarker: String
    ) throws -> Substring {
        let start = try #require(source.range(of: startMarker)?.lowerBound)
        let end = try #require(source.range(of: endMarker, range: start..<source.endIndex)?.lowerBound)
        return source[start..<end]
    }
}
