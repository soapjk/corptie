import Foundation
import AppKit
import SwiftUI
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

        #expect(tabSurface.contains("@StateObject private var sidebar = MainSidebarController()"))
        #expect(!tabSurface.contains("BackgroundTaskStatusBar"))
        #expect(!tabSurface.contains("backgroundTasks.records"))
        #expect(!tabSurface.contains("Connecting to the server…"))
        #expect(tabSurface.components(separatedBy: "MainWindowTaskNotifications(center: .shared)").count == 2)
        #expect(!tabSurface.contains("taskSessionCleanup.notices"))
    }

    @Test
    func everyTabSharesOneBottomRailAndDeviceSelector() throws {
        let source = try mainTabSource()
        #expect(source.contains("MainSidebarSlot(controller: sidebar)"))
        #expect(source.contains("sharedSidebar: MainSidebar.shared"))
        #expect(!source.contains(".padding(.leading, navigationWidth)"))
        let railURL = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/CopetsMac/MainWindowNavigationRail.swift")
        let rail = try String(contentsOf: railURL, encoding: .utf8)
        let chrome = try String(contentsOf: railURL.deletingLastPathComponent()
            .appendingPathComponent("MainSidebarController.swift"), encoding: .utf8)
        let frame = try sourceSlice(chrome, from: "struct MainSidebarFrame: View {",
                                    through: "private struct DesktopAccountButton: View {")
        #expect(chrome.components(separatedBy: "MainWindowNavigationRail(selection:").count == 2)
        #expect(frame.contains(".overlay(alignment: .bottom)"))
        #expect(chrome.contains(#".environment(\.sidebarScrollInset, MainWindowNavigationRail.clearance)"#))
        #expect(!frame.contains("if tab != .console {"))
        #expect(!rail.contains("VStackLayout"))
        #expect(chrome.contains(".contentMargins(.bottom, MainWindowNavigationRail.clearance, for: .scrollContent)"))
        #expect(!rail.contains("var vertical"))
        #expect(rail.contains("main-window.tab-menu"))
        #expect(rail.components(separatedBy: "main-window.sidebar").count == 2)
        #expect(chrome.components(separatedBy: "ConsoleDeviceFilter(").count == 2)
        #expect(rail.contains("if let deviceFilter"))
        #expect(chrome.contains("DesktopAccountButton()"))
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
        let controller = MainSidebarController()
        let slot = controller.slot
        let editor = controller.search
        let root = controller.view
        let pages = AppTab.allCases.map { tab in
            SidebarPage(tab: tab, configuration: MainSidebarConfiguration(
                placeholder: tab.title, identifier: tab.rawValue, text: .constant(tab.title)))
        }
        for page in pages { controller.register(page, content: AnyView(Text(page.tab.title))) }
        for page in pages + Array(pages.reversed()) {
            controller.select(page.tab)
            #expect(controller.view === root)
            #expect(controller.slot === slot)
            #expect(controller.search === editor)
            #expect(slot.subviews.count == 1)
            #expect(slot.subviews.first === page.host)
            #expect(page.host.frame == slot.bounds)
        }
        let replacement = SidebarPage(tab: .console, configuration: pages[0].configuration)
        controller.register(replacement, content: AnyView(Text("new")))
        controller.unregister(pages[0])
        #expect(slot.subviews.first === replacement.host)
        controller.unregister(replacement)
        #expect(slot.subviews.isEmpty)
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
