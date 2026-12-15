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
    func navigationRailFitsCompactTrafficLightsAndRetainsTheLabelToggle() throws {
        _ = NSApplication.shared
        #expect(MainNavigationRailLayout.width == 64)
        let source = try mainTabSource()
        #expect(!source.contains("navigationRailExpanded"))
        #expect(source.contains("let navigationWidth = showsNavigationLabels"))
        #expect(source.contains("MainWindowMinimumSizePolicy.labelledNavigationRailWidth"))
        #expect(source.contains(".padding(.leading, navigationWidth)"))
        #expect(source.contains(".frame(width: navigationWidth)"))
        let railURL = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/CopetsMac/MainWindowNavigationRail.swift")
        let rail = try String(contentsOf: railURL, encoding: .utf8)
        #expect(rail.contains("Toggle(L10n(\"显示导航文字\"), isOn: $showsLabels)"))
        #expect(!rail.contains("isExpanded"))
        #expect(!rail.contains("DragGesture"))
        #expect(!rail.contains("accessibilityAdjustableAction"))
        #expect(!rail.contains("navigation-rail-resizer"))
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
