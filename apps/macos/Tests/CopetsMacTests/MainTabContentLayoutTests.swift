import SwiftUI
import Testing
@testable import CorptieMac

struct MainTabContentLayoutTests {
    @Test
    func selectedIndexTracksTheStableTabOrder() {
        #expect(AppTab.allCases == [.console, .automations, .worktrees, .resources, .settings])
        #expect(AppTab.console.index == 0)
        #expect(AppTab.automations.index == 1)
        #expect(AppTab.worktrees.index == 2)
        #expect(AppTab.resources.index == 3)
        #expect(AppTab.settings.index == 4)
        #expect(AppTab.console.systemImage == "circle.hexagongrid.fill")
    }

    @Test
    func sceneCreationActionIsRenderedInsideTheSidebar() throws {
        let source = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/CopetsMac/ScenesView.swift")
        let contents = try String(contentsOf: source, encoding: .utf8)

        #expect(contents.contains("sidebarHeader\n                Divider()\n                List(client.scenes"))
        #expect(contents.contains("private var sidebarHeader: some View"))
        #expect(contents.contains(".accessibilityIdentifier(\"scenes.create\")"))
    }

    @Test
    func consoleDirectlyHostsTheUnifiedConversationSurface() throws {
        let source = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/CopetsMac/MainTabView.swift")
        let contents = try String(contentsOf: source, encoding: .utf8)

        #expect(contents.contains("root = AnyView(UnifiedConsoleView())"))
        #expect(contents.contains("case .console: L10n(\"Workbench\")"))
        #expect(contents.contains("case .console: \"circle.hexagongrid.fill\""))
        #expect(!contents.contains("case .console: \"square.grid.2x2\""))
        #expect(!contents.contains("case sessions"))
        #expect(!contents.contains("root = AnyView(WarRoomView())"))
        #expect(contents.contains("selectTab(.console)"))
    }

    @MainActor
    @Test
    func fadeImmediatelyHidesOldPageAndPreservesFixedSizeHosts() throws {
        let container = makeContainer(animationDuration: 10)
        container.frame = NSRect(x: 0, y: 0, width: 1_200, height: 700)
        container.select(.automations, animated: false)
        let layoutCount = container.activePageLayoutCount

        container.select(.worktrees)

        #expect(container.transition == MainTabTransition(
            from: .automations,
            to: .worktrees
        ))
        #expect(container.attachedTabs == [.automations, .worktrees])
        #expect(container.visibleTabs == [.worktrees])
        #expect(container.attachedPageCount == 2)
        #expect(container.cachedPage(for: .automations)?.frame == container.bounds)
        #expect(container.cachedPage(for: .worktrees)?.frame == container.bounds)
        #expect(container.activePageLayoutCount == layoutCount + 1)

        container.finishActiveTransition()
        #expect(container.transition == nil)
        #expect(container.attachedTabs == [.automations, .worktrees])
        #expect(container.visibleTabs == [.worktrees])
        #expect(container.cachedPage(for: .automations)?.isHidden == true)
    }

    @MainActor
    @Test
    func rapidClicksImmediatelySelectTheLatestPageWithoutWaitingForTheFade() {
        let container = makeContainer(animationDuration: 10)
        container.frame = NSRect(x: 0, y: 0, width: 980, height: 620)
        container.select(.resources, animated: false)
        container.select(.automations)
        #expect(container.visibleTabs == [.automations])
        container.select(.automations)
        #expect(container.transition != nil, "A normal update of the same page must preserve its fade")

        container.select(.worktrees)
        #expect(container.selectedTab == .worktrees)
        #expect(container.transition == MainTabTransition(from: .automations, to: .worktrees))
        #expect(container.visibleTabs == [.worktrees])
        #expect(container.cachedPage(for: .automations)?.layer?.animation(forKey: "main-tab-opacity") == nil)

        container.select(.console)
        #expect(container.selectedTab == .console)
        #expect(container.transition == MainTabTransition(from: .worktrees, to: .console))
        #expect(container.visibleTabs == [.console])
        #expect(container.cachedPage(for: .worktrees)?.layer?.animation(forKey: "main-tab-opacity") == nil)
        #expect(container.cachedPageCount == 4)

        container.finishActiveTransition()
        #expect(container.transition == nil)
        #expect(container.visibleTabs == [.console])
        #expect(container.cachedPage(for: .resources)?.isHidden == true)
        container.select(.resources)
        container.select(.resources, animated: false)
        #expect(container.transition == nil, "Reduced motion or live resize must finish the fade immediately")
        #expect(container.visibleTabs == [.resources])
        #expect(container.cachedPage(for: .resources)?.layer?.animation(forKey: "main-tab-opacity") == nil)
    }

    @MainActor
    @Test
    func compositeAnimationDoesNotMutatePageLayoutFrames() throws {
        let container = makeContainer(animationDuration: 10)
        container.frame = NSRect(x: 0, y: 0, width: 1_111, height: 777)
        container.select(.console, animated: false)
        let console = try #require(container.cachedPage(for: .console))
        let fixedFrame = console.frame
        let layoutCount = container.activePageLayoutCount

        container.select(.resources)
        let resources = try #require(container.cachedPage(for: .resources))

        #expect(console.frame == fixedFrame)
        #expect(resources.frame == fixedFrame)
        #expect(container.activePageLayoutCount == layoutCount + 1)
        #expect(console.isHidden)
        #expect(!resources.isHidden)
        #expect(console.layer?.animation(forKey: "main-tab-translation") == nil)
        #expect(resources.layer?.animation(forKey: "main-tab-translation") == nil)
        #expect(console.layer?.animation(forKey: "main-tab-opacity") == nil)
        let incomingOpacity = try #require(resources.layer?.animation(forKey: "main-tab-opacity") as? CABasicAnimation)
        #expect((incomingOpacity.fromValue as? Float) == 0)
        #expect((incomingOpacity.toValue as? Float) == 1)
        #expect(resources.layer.map { CATransform3DIsIdentity($0.transform) } == true)
        #expect(MainTabPageContainer.defaultAnimationDuration == 0.09)
    }

    @MainActor
    @Test
    func cachedPageIdentityAndLocalStateSurviveSwitches() throws {
        final class StatefulPage: NSView {
            var marker = "initial"
        }
        var created: [AppTab: StatefulPage] = [:]
        let container = MainTabPageContainer(animationDuration: 0) { tab in
            let page = StatefulPage()
            created[tab] = page
            return page
        }
        container.frame = NSRect(x: 0, y: 0, width: 980, height: 620)
        container.select(.console, animated: false)
        let console = try #require(created[.console])
        console.marker = "scroll-and-selection-state"

        container.select(.worktrees, animated: false)
        container.select(.console, animated: false)

        #expect(created[.console] === console)
        #expect(created[.console]?.marker == "scroll-and-selection-state")
        #expect(container.cachedPageCount == 2)
        #expect(container.attachedTabs == [.console, .worktrees])
        #expect(container.visibleTabs == [.console])
    }

    @MainActor
    @Test
    func warmSwiftUIPageKeepsWindowBindingAndStateAcrossSwitchAndResize() async throws {
        _ = NSApplication.shared
        let probe = TabWindowBindingProbe()
        // Drive only the native host. Keep data activation off for the four
        // management views, even when their page is visible in this window.
        let offline = AppTabRouter()
        let resizeState = MainWindowResizeState()
        let container = MainTabPageContainer(animationDuration: 0) { tab in
            let root: AnyView
            switch tab {
            case .console: root = AnyView(TabStateProbe(probe: probe))
            case .automations: root = AnyView(AutomationsView())
            case .worktrees: root = AnyView(WorktreeManagementView(router: offline, directory: DesktopProjectDirectory(), client: WorktreeManagementClient()))
            case .resources: root = AnyView(MacResourcePage(router: offline))
            case .settings: root = AnyView(SettingsView(loadsSettings: false))
            }
            let host = MainTabHostingView(rootView: root
                .ignoresSafeArea(.container, edges: tab.extendsUnderTransparentTitlebar ? .top : [])
                .environmentObject(offline)
                .environmentObject(resizeState)
                .environmentObject(offline.sidebarState(for: tab)))
            host.sizingOptions = []
            return host
        }
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1000, height: 700),
                              styleMask: [.borderless, .resizable], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = container
        defer { window.contentView = nil; window.close() }
        container.select(.console, animated: false)
        window.layoutIfNeeded()
        try await Task.sleep(for: .milliseconds(50))
        probe.increment?()
        try await Task.sleep(for: .milliseconds(50))
        #expect(probe.value == 1)
        let attachments = probe.attachments
        let original = try #require(container.cachedPage(for: .console))
        let originalFrame = original.frame
        let tabs: [AppTab] = [.automations, .worktrees, .resources, .settings]
        // Page widths exclude the rail. Leave each hidden host at a different
        // size from the one it must adopt when selected again.
        let sizes = [NSSize(width: 1200, height: 760), NSSize(width: 860, height: 620),
                     NSSize(width: 657, height: 480)]
        var pages: [AppTab: NSView] = [:]
        for (index, tab) in (tabs + tabs).enumerated() {
            container.select(tab, animated: false)
            let page = try #require(container.cachedPage(for: tab))
            if let previous = pages[tab] { #expect(page === previous) }
            pages[tab] = page
            #expect(page.frame == container.bounds)
            let frozen = pages.filter { $0.key != tab }.mapValues { $0.frame }
            let steps = index.isMultiple(of: 2) ? sizes : Array(sizes.reversed())
            for size in steps {
                window.setContentSize(size)
                window.layoutIfNeeded()
                container.layoutSubtreeIfNeeded()
                #expect(container.bounds.size == size)
                #expect(container.visibleTabs == [tab])
                #expect(page.frame == container.bounds)
                #expect(page.window === window)
                for (hidden, frame) in frozen {
                    #expect(pages[hidden]?.frame == frame, "Inactive pages must not reflow on resize")
                }
            }
        }
        #expect(container.cachedPageCount == 5)
        #expect(original.frame == originalFrame)
        #expect(original.window === window)
        container.select(.console, animated: false)
        window.layoutIfNeeded()
        try await Task.sleep(for: .milliseconds(50))
        #expect(container.visibleTabs == [.console])
        #expect(container.cachedPage(for: .console) === original)
        #expect(!window.isVisible)
        #expect(probe.value == 1)
        #expect(probe.attachments == attachments)
        #expect(probe.detachments == 0)
        #expect(original.frame == container.bounds)
    }

    @MainActor
    @Test
    func managementHeaderKeepsItsActionAndBodyClearOfWindowChrome() throws {
        _ = NSApplication.shared
        let action = NSView(), content = NSView()
        let host = NSHostingView(rootView: LayoutMarker(view: content)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .mainWindowPageHeader {
                MainWindowPageHeader(title: AppTab.automations.title, systemImage: AppTab.automations.systemImage) {
                    LayoutMarker(view: action).frame(width: 28, height: 28)
                }
            })
        host.sizingOptions = []
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1200, height: 720),
                              styleMask: [.titled, .resizable, .fullSizeContentView], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.titlebarAppearsTransparent = true
        window.titleVisibility = .hidden
        window.contentView = host
        defer { window.contentView = nil; window.close() }

        for width: CGFloat in [1200, 860, 657, 1200] {
            window.setContentSize(NSSize(width: width, height: 600))
            window.layoutIfNeeded()
            host.layoutSubtreeIfNeeded()
            let button = action.convert(action.bounds, to: host)
            let body = content.convert(content.bounds, to: host)
            let center = host.isFlipped ? button.midY : host.bounds.maxY - button.midY
            let top = host.isFlipped ? body.minY : host.bounds.maxY - body.maxY
            let row = MainSidebar.height
            #expect(action.window === window && content.window === window)
            #expect(abs(center - MainWindowLayoutMetrics.titlebarHeight / 2) <= 1)
            #expect(abs(top - row) <= 1)
            #expect(abs(body.width - width) <= 1)
            #expect(abs(body.height + top - host.bounds.height) <= 1)
            #expect(button.size == NSSize(width: 28, height: 28))
            #expect(abs(width - button.maxX - MainWindowLayoutMetrics.titlebarTrailingInset) <= 1)
            #expect(!button.intersects(body.insetBy(dx: 1, dy: 1)))
        }
    }

    @MainActor
    private func makeContainer(animationDuration: TimeInterval) -> MainTabPageContainer {
        MainTabPageContainer(animationDuration: animationDuration) { _ in
            NSView(frame: .zero)
        }
    }

    @Test
    func mainWindowUsesNativeLiveResizeAndEnforcesContentMinimum() throws {
        let source = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/CopetsMac")
        let contents = try String(contentsOf: source.appendingPathComponent("Application/AppDelegate.swift"), encoding: .utf8)
            + String(contentsOf: source.appendingPathComponent("Application/MainWindowRuntime.swift"), encoding: .utf8)

        #expect(contents.contains("let hostingView = MainWindowSurfaceContainer("))
        #expect(contents.contains("rootView: FirstRunSetupRoot(onSetupRequired:"))
        #expect(contents.contains("}) { MainWindowContentView() }"))
        #expect(contents.contains(".environmentObject(resizeState)"))
        #expect(!contents.contains("window.addTitlebarAccessoryViewController("))
        #expect(contents.contains("window.titlebarAppearsTransparent = true"))
        #expect(!contents.contains("chromeSurfaces: MainWindowChromeSurfaces("))
        #expect(contents.contains("override func viewWillStartLiveResize()"))
        #expect(contents.contains("override func viewDidEndLiveResize()"))
        #expect(contents.contains("NSWindow.willEnterFullScreenNotification"))
        #expect(!contents.contains("scheduleExactLayoutAfterStability()"))
        #expect(!contents.contains("displayLink("))
        #expect(contents.contains("hostingView.autoresizingMask = [.width, .height]"))
        #expect(!contents.contains("private var layoutTimer"))
        #expect(!contents.contains("scaleAxesIndependently"))
        #expect(!contents.contains("contentContainer.layer?.setAffineTransform"))
        #expect(!contents.contains("applyPresentationTransform"))
        #expect(contents.contains("layer?.backgroundColor = NSColor.windowBackgroundColor.cgColor"))
        #expect(!contents.contains("pendingContentSize"))
        #expect(!contents.contains("bitmapImageRepForCachingDisplay"))
        #expect(contents.contains("window.preservesContentDuringLiveResize = true"))
        #expect(contents.contains("window.contentMinSize = MainWindowMinimumSizePolicy.defaultContentMinSize"))
    }

    @Test
    func navigationDestinationsKeepTheirAutomationContractAfterRestyling() {
        #expect(AppTab.allCases.map(\.navigationAccessibilityIdentifier) == [
            "main-tab.console", "main-tab.automations", "main-tab.worktrees",
            "main-tab.resources", "main-window.settings"
        ])
    }

    @Test
    func contentDoesNotReserveASecondRowBelowTheNativeTitlebar() throws {
        let source = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/CopetsMac/MainTabView.swift")
        let contents = try String(contentsOf: source, encoding: .utf8)
        let start = try #require(contents.range(of: "struct MainWindowContentView: View"))
        let end = try #require(contents.range(
            of: "struct MainWindowFixedChromeView: View",
            range: start.upperBound..<contents.endIndex
        ))
        let contentView = contents[start.lowerBound..<end.lowerBound]

        #expect(contentView.contains("MainTabPageHost("))
        #expect(!contentView.contains("Color.clear"))
        #expect(!contentView.contains("contentTopInset"))
        #expect(!contentView.contains("LinearGradient("))
    }
}

private struct LayoutMarker: NSViewRepresentable {
    let view: NSView
    func makeNSView(context: Context) -> NSView { view }
    func updateNSView(_ nsView: NSView, context: Context) {}
    func sizeThatFits(_ proposal: ProposedViewSize, nsView: NSView, context: Context) -> CGSize? {
        proposal.replacingUnspecifiedDimensions(by: .zero)
    }
}

@MainActor private final class TabWindowBindingProbe {
    var attachments = 0
    var detachments = 0
    var value = 0
    var increment: (() -> Void)?
}

private struct TabStateProbe: View {
    let probe: TabWindowBindingProbe
    @State private var value = 0
    var body: some View {
        let _ = { probe.value = value; probe.increment = { value += 1 } }()
        TabBindingMarker(probe: probe).overlay(Text("State \(value)"))
    }
}
private struct TabBindingMarker: NSViewRepresentable {
    let probe: TabWindowBindingProbe
    func makeNSView(context: Context) -> Marker { Marker(probe) }
    func updateNSView(_ view: Marker, context: Context) {}
    final class Marker: NSView {
        let probe: TabWindowBindingProbe
        init(_ probe: TabWindowBindingProbe) { self.probe = probe; super.init(frame: .zero) }
        required init?(coder: NSCoder) { fatalError() }
        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            if window == nil { probe.detachments += 1 } else { probe.attachments += 1 }
        }
    }
}
