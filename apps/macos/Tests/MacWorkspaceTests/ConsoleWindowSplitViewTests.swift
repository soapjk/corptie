import AppKit
import CorptieConversation
import QuartzCore
import SwiftUI
import Testing
@testable import CorptieMac

@MainActor
struct ConsoleWindowSplitViewTests {
    @Test
    func hiddenHostsKeepStateAndReceiveLatestContentOnReactivation() {
        let controller = ConsoleSplitController(mode: .projectOutline, sidebar: Text("One"), detail: Text("One"))
        controller.loadViewIfNeeded()
        controller.update(mode: .projectOutline, isActive: false, sidebar: Text("Inactive"), detail: Text("Inactive"))
        let before = controller.contentUpdateCount
        for _ in 0..<100 {
            controller.update(mode: .projectOutline, isActive: false, sidebar: Text("Hidden"), detail: Text("Hidden"))
        }
        #expect(controller.contentUpdateCount == before)
        controller.update(mode: .projectOutline, isActive: true, sidebar: Text("Latest"), detail: Text("Latest"))
        #expect(controller.contentUpdateCount == before + 1)
    }

    @Test
    func sidebarHeaderFitsMinimumAndDefaultWidths() throws {
        _ = NSApplication.shared
        let window = NSWindow(contentRect: NSRect(x: -10000, y: 0, width: 284, height: 96),
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        let host = NSHostingView(rootView: MainSidebarHeader(tab: .console,
            configuration: UnifiedConsoleView().sidebarConfiguration, search: NSTextField())
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
            .overlay(alignment: .topLeading) { MainSidebarHeading(selection: .constant(.console)) }
            .background(WorkbenchStyle.sidebarColor)
            .ignoresSafeArea(.container, edges: .top))
        host.sizingOptions = []
        window.contentView = host
        window.orderBack(nil)
        defer { window.contentView = nil; window.close() }
        for width in [MainWindowMinimumSizePolicy.projectColumnMinimumWidth, MainWindowMinimumSizePolicy.projectColumnDefaultWidth] {
            window.appearance = NSAppearance(named: width == MainWindowMinimumSizePolicy.projectColumnMinimumWidth ? .darkAqua : .aqua)
            window.setContentSize(NSSize(width: width, height: 96))
            window.layoutIfNeeded()
            host.layoutSubtreeIfNeeded()
            RunLoop.main.run(until: Date().addingTimeInterval(0.05))
            #expect(abs(host.bounds.width - width) < 1)
            guard ProcessInfo.processInfo.environment["CORPTIE_HEADER_PREVIEW"] == "1",
                  let frame = host.superview,
                  let bitmap = frame.bitmapImageRepForCachingDisplay(in: frame.bounds) else { continue }
            frame.cacheDisplay(in: frame.bounds, to: bitmap)
            if let bytes = bitmap.representation(using: .png, properties: [:]) {
                print("WINDOW_PREVIEW_\(Int(width))=" + bytes.base64EncodedString())
            }
        }
    }

    @Test
    func sidebarKeepsAllTabsAndDeviceButtonInOneBottomRow() async throws {
        _ = NSApplication.shared
        let slot = NSView()
        let search = NSTextField()
        func sidebar(_ page: AppTab) -> some View {
            MainSidebarFrame(tab: page, configuration: nil, search: search, slot: slot)
                .environment(\.accessibilityEnabled, true)
        }
        let host = NSHostingView(rootView: sidebar(.console))
        host.sizingOptions = []
        let window = NSWindow(contentRect: NSRect(x: -10_000, y: 0, width: 352, height: 480),
                              styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        window.orderBack(nil)
        defer { window.contentView = nil; window.close() }

        func frame(_ id: String) throws -> NSRect {
            let item = try #require(element(id, in: host), "Missing \(id)")
            let rect: NSRect? = (item as AnyObject).accessibilityFrame?()
            return try #require(rect)
        }

        for width in [MainWindowMinimumSizePolicy.projectColumnMinimumWidth,
                      MainWindowMinimumSizePolicy.projectColumnDefaultWidth, 540] {
            window.setContentSize(.init(width: width, height: 480))
            var initialFrames: [NSRect]?
            let pages = AppTab.allCases + [.console] + AppTab.allCases.reversed()
            for page in pages {
                host.rootView = sidebar(page)
                host.layoutSubtreeIfNeeded()
                _ = host.accessibilityChildrenInNavigationOrder()
                try await Task.sleep(for: .milliseconds(250))
                #expect(abs(slot.bounds.width - width) < 1)
                let device = try frame("project-outline-devices")
                #expect(abs(device.width - MainWindowNavigationRail.height) <= 1)
                #expect(abs(device.height - device.width) <= 1)
                #expect(abs(device.minY - window.frame.minY - MainWindowNavigationRail.bottomInset) <= 1)
                #expect(device.maxX <= window.frame.maxX)
                var trailing = window.frame.minX
                var frames = [device]
                for tab in AppTab.allCases {
                    let button = try frame(tab.navigationAccessibilityIdentifier)
                    frames.append(button)
                    #expect(button.minX >= trailing - 1)
                    #expect(button.width >= 32)
                    #expect(abs(button.midY - device.midY) <= 1)
                    trailing = button.maxX
                }
                #expect(trailing < device.minX)
                if let initialFrames { #expect(frames == initialFrames) }
                else { initialFrames = frames }
            }
        }
    }

    @Test
    func sidebarKeepsSearchAndScrollContentUnderNavigation() throws {
        struct Row: Identifiable { let id: String }
        _ = NSApplication.shared
        let controller = MainSidebarController()
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 284, height: 400),
                              styleMask: [.titled, .fullSizeContentView], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.titlebarAppearsTransparent = true
        window.titleVisibility = .hidden
        let surface = NSHostingView(rootView: MainSidebarSlot(controller: controller)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(WorkbenchStyle.sidebarColor)
            .ignoresSafeArea(.container, edges: .top))
        surface.sizingOptions = []
        window.contentView = surface
        defer { window.contentView = nil; window.close() }
        let rows = (1...1000).map { Row(id: String($0)) }
        let group = ConsoleNativeOutlineGroup(id: "work", header: AnyView(Text("项目")), rows: rows, isExpanded: true)
        let outline = ConsoleNativeOutline(groups: { [group] }) { row in
            Text("工作台任务 " + row.id).frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 10).frame(height: 26)
                .background(Color.primary.opacity(0.07), in: RoundedRectangle(cornerRadius: 6))
        }
        let page = SidebarPage(tab: .console, configuration: MainSidebarConfiguration(
            placeholder: "搜索", identifier: "query", text: .constant("Work")))
        let other = SidebarPage(tab: .settings, configuration: MainSidebarConfiguration(
            placeholder: "搜索设置", identifier: "settings", text: .constant("设置")))
        controller.register(page, content: AnyView(outline.environment(\.sidebarScrollInset, MainWindowNavigationRail.clearance)))
        controller.register(other, content: AnyView(Text("Settings")))
        window.orderBack(nil)
        func settle() {
            window.layoutIfNeeded()
            RunLoop.main.run(until: Date().addingTimeInterval(0.08))
        }
        settle()
        func findOutline(_ view: NSView) -> NSOutlineView? {
            if let outline = view as? NSOutlineView { return outline }
            for child in view.subviews {
                if let found = findOutline(child) { return found }
            }
            return nil
        }
        let list = try #require(findOutline(controller.slot))
        let scroll = try #require(list.enclosingScrollView)
        #expect(abs(controller.slot.bounds.width - surface.bounds.width) < 1)
        #expect(list.numberOfRows == 1001)
        #expect(!scroll.drawsBackground)
        #expect(scroll.contentInsets.bottom == MainWindowNavigationRail.clearance)
        #expect(abs(scroll.convert(scroll.bounds, to: nil).minY) < 1)
        let editor = controller.search
        #expect(editor.window === window)
        #expect(editor.stringValue == "Work")
        list.scrollRowToVisible(500)
        settle()
        func capture(_ key: String) {
            guard ProcessInfo.processInfo.environment["CORPTIE_HEADER_PREVIEW"] == "1" else { return }
            let view = surface
            let area = NSRect(x: 0, y: view.isFlipped ? view.bounds.height - 122 : 0, width: 284, height: 122)
            guard let bitmap = view.bitmapImageRepForCachingDisplay(in: area) else { return }
            view.cacheDisplay(in: area, to: bitmap)
            if let bytes = bitmap.representation(using: .png, properties: [:]) {
                print("WINDOW_PREVIEW_" + key + "=" + bytes.base64EncodedString())
            }
        }
        capture("scroll")
        let origin = scroll.contentView.bounds.origin
        controller.select(.settings)
        settle()
        #expect(editor.window === window)
        #expect(editor.stringValue == "设置")
        controller.select(.console)
        settle()
        #expect(editor.stringValue == "Work")
        #expect(scroll.contentView.bounds.origin == origin)
        list.scroll(NSPoint(x: 0, y: list.bounds.maxY))
        settle()
        let last = list.convert(list.rect(ofRow: 1000), to: nil)
        #expect(last.minY >= MainWindowNavigationRail.clearance - 1)
        #expect(last.maxY <= scroll.convert(scroll.bounds, to: nil).maxY)
        capture("end")
    }

    @Test
    func conversationActionsReachWindowEdge() throws {
        _ = NSApplication.shared
        let session = TaskSession(id: "preview", title: "Corptie_Chat", agent: "Agent", roleId: "agent:one",
            sessionKind: .worker, projectId: "project", workerSessionId: "task", status: .complete, progress: 1,
            summary: "", suggestedOptions: nil, suggestedPrompt: nil, activityStatus: nil,
            updatedAt: "2026-09-04T00:00:00Z", accent: .cyan, archived: false, pinned: false,
            sortOrder: nil, capabilities: nil, external: nil, actions: nil)
        let header = SessionConversationHeaderSurface(session: session, backendClient: .shared,
            repositoryStatus: nil, showsHistoricalThread: false, hasPendingScheduledWake: false)
            .modifier(MainHeaderInset(outerInset: MainWindowPageLayoutMetrics.outerPadding))
            .padding(.horizontal, MainWindowPageLayoutMetrics.outerPadding)
            .padding(.top, 2)
            .environment(\.detailColumnVisibility, .constant(false))
            .environment(\.sessionMailboxVisibility, .constant(false))
            .environment(\.isLiquidGlass, false)
            .environment(\.accessibilityEnabled, true)
            .background(WorkbenchStyle.canvas)
        let host = NSHostingView(rootView: header)
        host.sizingOptions = []
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 940, height: 54),
                              styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        window.orderBack(nil)
        defer { window.contentView = nil; window.close() }
        host.layoutSubtreeIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(0.1))
        if ProcessInfo.processInfo.environment["CORPTIE_HEADER_PREVIEW"] == "1",
           let bitmap = host.bitmapImageRepForCachingDisplay(in: host.bounds) {
            host.cacheDisplay(in: host.bounds, to: bitmap)
            if let bytes = bitmap.representation(using: .png, properties: [:]) {
                print("WINDOW_PREVIEW_actions=" + bytes.base64EncodedString())
            }
        }
        let actions = try #require(element("session.detail.actions", in: host))
        let actionRect: NSRect? = (actions as AnyObject).accessibilityFrame?()
        let action = try #require(actionRect)
        let gap = window.frame.maxX - action.maxX
        // Accessibility exposes the ellipsis glyph, centered inside the 28 pt menu.
        let buttonGap = window.frame.maxX - action.midX - 14
        #expect(abs(buttonGap - MainWindowLayoutMetrics.titlebarTrailingInset) <= 1)
        #expect(gap >= 0 && gap <= 24)
    }

    private func element(_ identifier: String, in node: NSObject) -> NSObject? {
        if node.responds(to: #selector(NSAccessibilityProtocol.accessibilityIdentifier)),
           node.value(forKey: "accessibilityIdentifier") as? String == identifier { return node }
        guard node.responds(to: #selector(NSAccessibilityProtocol.accessibilityChildren)) else { return nil }
        for child in node.value(forKey: "accessibilityChildren") as? [NSObject] ?? [] {
            if let match = element(identifier, in: child) { return match }
        }
        return nil
    }

    @Test
    func embeddedConsoleLeavesNativeWindowButtonsReachableDuringCollapse() async throws {
        _ = NSApplication.shared
        // Both hosted panes must be visible for the initial full-height assertions.
        let savedCollapse = MainSidebar.shared.collapsed
        MainSidebar.shared.synchronize(false)
        defer { MainSidebar.shared.synchronize(savedCollapse) }
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1200, height: 800),
                              styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.titlebarAppearsTransparent = true
        window.titleVisibility = .hidden
        let state = MainWindowResizeState()
        let surface = MainWindowSurfaceContainer(rootView: MainWindowContentView().environmentObject(state)
            .environment(\.accessibilityEnabled, true), resizeState: state)
        surface.frame = try #require(window.contentView).bounds
        window.contentView = surface
        defer { window.close() }
        window.orderBack(nil)
        window.contentView?.layoutSubtreeIfNeeded()
        func descendants(_ view: NSView) -> [NSView] { [view] + view.subviews.flatMap(descendants) }
        // Yield to AppKit and SwiftUI between frames, including the first hosted layout.
        func waitForLayout(_ ready: () -> Bool) async throws {
            let deadline = ContinuousClock.now + .seconds(2)
            while !ready(), ContinuousClock.now < deadline {
                try await Task.sleep(for: .milliseconds(16))
            }
        }
        let contentIDs = ["console.sidebar.content", "console.detail.content"]
        try await waitForLayout {
            guard let split = descendants(surface).compactMap({ $0 as? ConsoleNativeSplitView }).first else { return false }
            let views = descendants(split)
            return contentIDs.allSatisfy { id in
                guard let content = views.first(where: { $0.identifier?.rawValue == id }) else { return false }
                return content.bounds.height >= window.contentLayoutRect.height - 1
            }
        }
        let split = try #require(descendants(surface).compactMap { $0 as? ConsoleNativeSplitView }.first)
        let rect = split.convert(split.bounds, to: surface)
        for identifier in contentIDs {
            let content = try #require(descendants(split).first { $0.identifier?.rawValue == identifier })
            let contentFrame = content.convert(content.bounds, to: surface)
            #expect(contentFrame.height >= window.contentLayoutRect.height - 1)
            #expect(abs(contentFrame.maxY - surface.bounds.maxY) < 1)
        }
        let sidebar = try #require(split.arrangedSubviews.first)
        #expect(abs(sidebar.convert(sidebar.bounds, to: surface).maxY - surface.bounds.maxY) < 1)
        #expect(abs(rect.maxY - surface.bounds.maxY) < 1)
        let frameView = try #require(surface.superview)
        let lights = try [NSWindow.ButtonType.closeButton, .miniaturizeButton, .zoomButton].map {
            try #require(window.standardWindowButton($0))
        }
        for button in lights {
            #expect(!button.isHiddenOrHasHiddenAncestor)
            let point = NSPoint(x: button.bounds.midX, y: button.bounds.midY)
            let hit = frameView.hitTest(button.convert(point, to: frameView.superview))
            #expect(hit === button || hit?.isDescendant(of: button) == true)
        }
        let detail = try #require(split.arrangedSubviews.last)
        func checkColumns() {
            window.layoutIfNeeded()
            split.layoutSubtreeIfNeeded()
            if MainSidebar.shared.collapsed {
                #expect(detail.frame.width >= split.bounds.width - split.dividerThickness - 1)
            } else {
                #expect(sidebar.frame.width >= MainWindowMinimumSizePolicy.projectColumnMinimumWidth)
                #expect(detail.frame.minX >= sidebar.frame.maxX)
            }
        }
        checkColumns()
        #expect(!MainSidebar.shared.collapsed)
        let initial = lights.map { $0.convert($0.bounds, to: surface) }
        func capture(_ state: String) {
            guard ProcessInfo.processInfo.environment["CORPTIE_HEADER_PREVIEW"] == "1",
                  let bitmap = frameView.bitmapImageRepForCachingDisplay(in: frameView.bounds) else { return }
            frameView.cacheDisplay(in: frameView.bounds, to: bitmap)
            let scale = CGFloat(bitmap.pixelsWide) / frameView.bounds.width
            let region = CGRect(x: 0, y: 0, width: (state == "closed" ? 280 : sidebar.frame.width) * scale,
                                height: (state == "closed" ? 58 : 132) * scale)
            if let header = bitmap.cgImage?.cropping(to: region),
               let bytes = NSBitmapImageRep(cgImage: header).representation(using: .png, properties: [:]) {
                print("WINDOW_PREVIEW_" + state + "=" + bytes.base64EncodedString())
            }
            if state == "open",
               let footer = bitmap.cgImage?.cropping(to: CGRect(x: 0, y: CGFloat(bitmap.pixelsHigh) - 86 * scale,
                                                                width: sidebar.frame.width * scale, height: 86 * scale)),
               let bytes = NSBitmapImageRep(cgImage: footer).representation(using: .png, properties: [:]) {
                print("WINDOW_PREVIEW_tabs=" + bytes.base64EncodedString())
            }
        }
        capture("open")
        func pressToggle(expectingCollapsed collapsed: Bool) async throws {
            let button = try #require(element("main-window.sidebar", in: surface.hostingView))
            let pressed = (button as AnyObject).accessibilityPerformPress?()
            try #require(pressed == true)
            try await waitForLayout {
                MainSidebar.shared.collapsed == collapsed && MainSidebar.shared.animationTarget == nil &&
                    (collapsed ? detail.frame.width >= split.bounds.width - split.dividerThickness - 1
                               : sidebar.frame.width >= MainWindowMinimumSizePolicy.projectColumnMinimumWidth)
            }
        }
        try await pressToggle(expectingCollapsed: true)
        checkColumns()
        #expect(MainSidebar.shared.collapsed)
        #expect(lights.map { $0.convert($0.bounds, to: surface) } == initial)
        capture("closed")
        try await pressToggle(expectingCollapsed: false)
        checkColumns()
        #expect(!MainSidebar.shared.collapsed)
        #expect(window.titlebarAppearsTransparent)
        #expect(window.toolbar == nil)
        #expect(window.titlebarAccessoryViewControllers.isEmpty)
    }
    @Test
    func collapsedProjectIndicatorsSeparateOnlyWhenBothArePresent() {
        _ = NSApplication.shared
        func width(_ processing: Bool, _ unread: Bool, expanded: Bool = false) -> CGFloat {
            NSHostingView(rootView: ConsoleGroupStatusIndicators(isExpanded: expanded,
                isProcessing: processing, hasUnread: unread).fixedSize()).fittingSize.width
        }
        let ring = width(true, false), dot = width(false, true)
        #expect(ring == TaskActivityIndicator.size)
        #expect(dot == ProjectOutlineMetrics.unreadDotDiameter)
        #expect(width(true, true) == ring + dot + 6)
        #expect(width(false, false) == 0)
        #expect(width(true, true, expanded: true) == 0)
    }

    @Test(arguments: [false, true])
    func fullHeightSidebarOnlyResizesFromTheDivider(shared: Bool) throws {
        _ = NSApplication.shared
        let suite = "ConsoleWindowSplitViewTests.divider.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let controller = ConsoleSplitController(mode: .projectOutline, sidebar: Text("Project"),
            detail: Text("Messages"), defaults: defaults)
        let state = MainSidebar(defaults: defaults)
        defer { withExtendedLifetime(state) {} }
        if shared {
            controller.sharedSidebar = state
            state.controller = controller
        }
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1200, height: 800),
                              styleMask: [.titled, .resizable, .fullSizeContentView], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.contentViewController = controller
        controller.view.layoutSubtreeIfNeeded()
        controller.update(mode: .projectOutline, isActive: true, sidebar: Text("Project"), detail: Text("Messages"))
        controller.view.layoutSubtreeIfNeeded()

        let sidebar = try #require(controller.splitViewItems.first)
        #expect(sidebar.behavior == .default)
        #expect(sidebar.allowsFullHeightLayout)
        let frame = sidebar.viewController.view.convert(sidebar.viewController.view.bounds, to: window.contentView)
        #expect(abs(frame.height - controller.splitView.bounds.height) < 1)
        #expect(frame.maxY > window.contentLayoutRect.maxY)
        #expect(window.toolbar == nil)
        #expect(!sidebar.canCollapse)
        #expect(!sidebar.canCollapseFromWindowResize)
        #expect(!sidebar.isSpringLoaded)
        #expect(!controller.splitView(controller.splitView, canCollapseSubview: sidebar.viewController.view))
        #expect(sidebar.minimumThickness == MainWindowMinimumSizePolicy.projectColumnMinimumWidth)
        controller.splitView.setPosition(0, ofDividerAt: 0)
        controller.view.layoutSubtreeIfNeeded()
        #expect(!sidebar.isCollapsed)
        #expect(sidebar.viewController.view.frame.width >= sidebar.minimumThickness)
        controller.setProjectColumnCollapsed(true)
        controller.view.layoutSubtreeIfNeeded()
        #expect(sidebar.isCollapsed)
        #expect(controller.splitView(controller.splitView, shouldHideDividerAt: 0))
        #expect(controller.splitView(controller.splitView, additionalEffectiveRectOfDividerAt: 0).isEmpty)
        controller.setProjectColumnCollapsed(false)
        controller.view.layoutSubtreeIfNeeded()
        #expect(!sidebar.isCollapsed)
        window.close()
    }

    @Test
    func worktreeSidebarRespondsToWindowSizeWithoutChangingTheUserPreference() async throws {
        _ = NSApplication.shared
        let suite = "ConsoleWindowSplitViewTests.worktree.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let state = MainSidebar(defaults: defaults)
        let controller = ConsoleSplitController(mode: .sessionList, sidebar: Text("Projects"),
                                                detail: Text("Worktrees"), defaults: defaults)
        controller.sharedSidebar = state
        controller.reduceMotionOverride = true
        controller.preferredDetailWidth = WorktreeLayoutMode.sideBySideWidth
        let window = NSWindow(contentRect: .init(x: -3000, y: -3000, width: 1240, height: 800),
                              styleMask: [.borderless, .resizable], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentViewController = controller
        defer { window.contentViewController = nil; window.close() }
        let item = try #require(controller.splitViewItems.first)
        let original = item.viewController
        func resize(_ width: CGFloat) async {
            window.setContentSize(.init(width: width, height: 800))
            controller.view.layoutSubtreeIfNeeded()
            await withCheckedContinuation { continuation in
                DispatchQueue.main.async { continuation.resume() }
            }
            controller.view.layoutSubtreeIfNeeded()
        }

        await resize(1240)
        #expect(!state.collapsed)
        await resize(960)
        #expect(item.isCollapsed && state.showsTabMenu)
        #expect(!defaults.bool(forKey: MainSidebar.collapsedKey))
        controller.preferredDetailWidth = nil
        await resize(960)
        #expect(!item.isCollapsed)
        controller.preferredDetailWidth = WorktreeLayoutMode.sideBySideWidth
        await resize(960)
        #expect(item.isCollapsed)
        await resize(560)
        #expect(item.isCollapsed)
        await resize(1240)
        #expect(!item.isCollapsed)
        #expect(abs(original.view.frame.width - state.width) < 1)
        controller.setProjectColumnCollapsed(true)
        await resize(960)
        await resize(1240)
        #expect(item.isCollapsed && defaults.bool(forKey: MainSidebar.collapsedKey))
        #expect(controller.splitViewItems.first?.viewController === original)
    }

    @Test
    func switchingModesRetainsBothContentControllers() {
        _ = NSApplication.shared
        let controller = ConsoleSplitController(mode: .projectOutline, sidebar: Text("Project"), detail: Text("Draft"))
        _ = controller.view
        let original = controller.splitViewItems.map(\.viewController)
        controller.update(mode: .taskCards, isActive: true, sidebar: Text("Cards"), detail: Text("Draft"))
        controller.update(mode: .projectOutline, isActive: true, sidebar: Text("Groups"), detail: Text("Draft"))
        #expect(controller.splitViewItems.count == 2)
        #expect(controller.splitViewItems[0].viewController === original[0])
        #expect(controller.splitViewItems[1].viewController === original[1])
    }

    @Test
    func projectOutlineDefaultsToCompactColumnWidth() throws {
        #expect(MainWindowMinimumSizePolicy.projectColumnDefaultWidth == 352)
        let source = try String(contentsOf: URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/CopetsMac/ConsoleWindowSplitView.swift"),
            encoding: .utf8)
        #expect(source.contains("mode == .taskCards ? 540 : MainWindowMinimumSizePolicy.projectColumnDefaultWidth"))
        #expect(source.contains("console.nativeSidebar.listWidth.v2"))
    }

    @Test
    func sidebarButtonCollapseAndRestoreRetainWidthAndHostedContent() throws {
        _ = NSApplication.shared
        let suite = "ConsoleWindowSplitViewTests.collapse.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let controller = ConsoleSplitController(mode: .projectOutline, sidebar: Text("Project"),
            detail: Text("Current conversation"), defaults: defaults)
        let window = NSWindow(contentRect: .init(x: 0, y: 0, width: 1400, height: 800),
            styleMask: [.titled, .resizable], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentViewController = controller
        defer { window.contentViewController = nil; window.close() }
        controller.view.layoutSubtreeIfNeeded()
        let children = controller.splitViewItems.map(\.viewController)
        NotificationCenter.default.post(name: ConsoleNativeSplitView.willBeginDividerTracking, object: controller.splitView)
        controller.splitView.setPosition(400, ofDividerAt: 0)
        controller.view.layoutSubtreeIfNeeded()
        NotificationCenter.default.post(name: ConsoleNativeSplitView.didEndDividerTracking, object: window)
        #expect(window.contentMinSize.width == 372 + children[0].view.frame.width + controller.splitView.dividerThickness)
        let before = children[1].view.frame.width
        let commits = controller.contentUpdateCount
        controller.setProjectColumnCollapsed(true)
        controller.view.layoutSubtreeIfNeeded()
        #expect(controller.splitViewItems[0].isCollapsed)
        #expect(window.contentMinSize.width == 372)
        #expect(children[1].view.frame.width >= before + 399)
        #expect(controller.splitView(controller.splitView, shouldHideDividerAt: 0))
        for width in [1800.0, 1100.0, 1400.0] {
            window.setContentSize(.init(width: width, height: 800))
            controller.view.layoutSubtreeIfNeeded()
            #expect(controller.splitViewItems[0].isCollapsed)
            let edge = controller.splitView(controller.splitView, additionalEffectiveRectOfDividerAt: 0)
            #expect(edge.isEmpty)
        }
        controller.setProjectColumnCollapsed(false)
        controller.view.layoutSubtreeIfNeeded()
        #expect(!controller.splitViewItems[0].isCollapsed)
        #expect(abs(children[0].view.frame.width - 400) < 1)
        #expect(abs(defaults.double(forKey: "console.nativeSidebar.listWidth.v2") - 400) < 1)
        #expect(controller.contentUpdateCount == commits)
        #expect(controller.splitViewItems[0].viewController === children[0])
        #expect(controller.splitViewItems[1].viewController === children[1])
    }

    @Test(arguments: [false, true])
    func projectColumnAnimatesBothWaysAndRapidReversalKeepsSavedWidth(shared: Bool) async throws {
        _ = NSApplication.shared
        let suite = "ConsoleWindowSplitViewTests.motion.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        defaults.set(400, forKey: "console.nativeSidebar.listWidth.v2")
        let controller = ConsoleSplitController(mode: .projectOutline,
            sidebar: Text("Project"), detail: Text("Messages"), defaults: defaults)
        let state = MainSidebar(defaults: defaults)
        if shared {
            controller.sharedSidebar = state
            state.controller = controller
        }
        controller.reduceMotionOverride = false
        let window = NSWindow(contentRect: .init(x: -10000, y: -10000, width: 1400, height: 800),
            styleMask: [.titled, .resizable], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentViewController = controller
        window.orderBack(nil)
        window.setContentSize(.init(width: 1400, height: 800))
        defer { window.orderOut(nil); window.contentViewController = nil; window.close() }
        controller.view.layoutSubtreeIfNeeded()
        try await Task.sleep(for: .milliseconds(80))
        let sidebar = controller.splitViewItems[0].viewController
        let detail = controller.splitViewItems[1].viewController
        let detailRegion = try #require(controller.splitView.arrangedSubviews.last)
        let commits = controller.detailRootCommitCount
        let updates = controller.contentUpdateCount
        let expandedX = detailRegion.frame.minX
        let collapsedX: CGFloat = 0
        let screen = window.screen?.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber
        let activeDisplay = CGDisplayIsActive(screen?.uint32Value ?? CGMainDisplayID()) != 0
        print("WORK_COLUMN_DISPLAY active=\(activeDisplay)")
        #expect(expandedX > 399)
        func request(_ collapsed: Bool) {
            if shared {
                #expect(state.requestedCollapse != collapsed)
                state.controller?.setProjectColumnCollapsed(collapsed)
                #expect(state.requestedCollapse == collapsed)
                if activeDisplay && controller.reduceMotionOverride == false {
                    #expect(state.animationTarget == collapsed)
                    #expect(!state.showsTabMenu)
                } else {
                    #expect(state.animationTarget == nil)
                    #expect(state.showsTabMenu == collapsed)
                }
            } else {
                controller.setProjectColumnCollapsed(collapsed)
            }
        }
        func presentedX() -> CGFloat {
            detailRegion.layer?.presentation()?.frame.minX ?? detailRegion.frame.minX
        }
        for collapsed in [true, false] {
            request(collapsed)
            if !activeDisplay {
                #expect(controller.projectColumnAnimationTarget == nil)
                controller.view.layoutSubtreeIfNeeded()
            }
            var positions: [CGFloat] = []
            for _ in 0..<30 {
                try await Task.sleep(for: .milliseconds(10))
                positions.append(activeDisplay ? presentedX() : detailRegion.frame.minX)
            }
            if activeDisplay {
                #expect(positions.contains { $0 > 2 && $0 < expandedX - 2 },
                    "Both directions must present an intermediate position, not just change the boolean")
            } else {
                #expect(positions.allSatisfy { abs($0 - (collapsed ? collapsedX : expandedX)) < 1 },
                    "A sleeping display must settle immediately without waiting for a frame")
            }
            if shared {
                #expect(state.animationTarget == nil)
                #expect(state.showsTabMenu == collapsed)
            }
            #expect(controller.splitViewItems[0].isCollapsed == collapsed)
            #expect(controller.projectColumnAnimationTarget == nil)
            #expect(abs(detailRegion.frame.minX - (collapsed ? collapsedX : expandedX)) < 1)
        }
        for collapsed in [true, false, true, false] {
            request(collapsed)
            try await Task.sleep(for: .milliseconds(35))
        }
        try await Task.sleep(for: .milliseconds(300))
        #expect(!controller.splitViewItems[0].isCollapsed)
        #expect(controller.projectColumnAnimationTarget == nil)
        #expect(state.animationTarget == nil)
        #expect(!state.collapsed)
        #expect(abs(sidebar.view.frame.width - 400) < 1)
        #expect(abs(defaults.double(forKey: "console.nativeSidebar.listWidth.v2") - 400) < 1)
        #expect(controller.detailRootCommitCount == commits)
        #expect(controller.contentUpdateCount == updates)
        #expect(controller.splitViewItems[0].viewController === sidebar)
        #expect(controller.splitViewItems[1].viewController === detail)

        // Reduced motion follows the same controls and geometry without a transition.
        controller.reduceMotionOverride = true
        for collapsed in [true, false] {
            request(collapsed)
            controller.view.layoutSubtreeIfNeeded()
            #expect(controller.projectColumnAnimationTarget == nil)
            #expect(controller.splitViewItems[0].isCollapsed == collapsed)
            #expect(abs(detailRegion.frame.minX - (collapsed ? collapsedX : expandedX)) < 1)
        }
    }

    @Test
    func windowResizeKeepsDefaultAndUserSidebarWidths() throws {
        _ = NSApplication.shared
        let suite = "ConsoleWindowSplitViewTests.fixedWidth.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let controller = ConsoleSplitController(mode: .projectOutline, sidebar: Text("Project"),
            detail: Text("Messages"), defaults: defaults)
        let window = NSWindow(contentRect: .init(x: 0, y: 0, width: 1200, height: 800),
            styleMask: [.titled, .resizable], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentViewController = controller
        defer { window.contentViewController = nil; window.close() }
        controller.view.layoutSubtreeIfNeeded()
        let sidebar = try #require(controller.splitView.arrangedSubviews.first)
        let messages = try #require(controller.splitView.arrangedSubviews.last)
        #expect(abs(sidebar.frame.width - MainWindowMinimumSizePolicy.projectColumnDefaultWidth) < 1)
        let updates = controller.contentUpdateCount
        func resize(_ widths: [CGFloat], expected: CGFloat) {
            for width in widths {
                let previousCanvas = controller.splitView.bounds.width
                let previousMessages = messages.frame.width
                window.setContentSize(.init(width: width, height: 800))
                controller.view.layoutSubtreeIfNeeded()
                #expect(abs(sidebar.frame.width - expected) < 1)
                #expect(abs((messages.frame.width - previousMessages)
                    - (controller.splitView.bounds.width - previousCanvas)) < 1)
            }
        }
        resize([1600, 1080, 1800, 1200], expected: MainWindowMinimumSizePolicy.projectColumnDefaultWidth)
        NotificationCenter.default.post(name: ConsoleNativeSplitView.willBeginDividerTracking, object: controller.splitView)
        controller.splitView.setPosition(MainWindowMinimumSizePolicy.projectColumnMinimumWidth, ofDividerAt: 0)
        controller.view.layoutSubtreeIfNeeded()
        let adjusted = sidebar.frame.width
        #expect(abs(adjusted - MainWindowMinimumSizePolicy.projectColumnMinimumWidth) < 1)
        NotificationCenter.default.post(name: ConsoleNativeSplitView.didEndDividerTracking, object: window)
        resize([1800, 1080, 1400, 1200], expected: adjusted)
        #expect(controller.contentUpdateCount == updates, "Window resizing must not replace the hosted roots")
        #expect(abs(defaults.double(forKey: "console.nativeSidebar.listWidth.v2") - adjusted) < 1)

        let restored = ConsoleSplitController(mode: .projectOutline, sidebar: Text("Project"),
            detail: Text("Messages"), defaults: defaults)
        window.contentViewController = restored
        restored.view.layoutSubtreeIfNeeded()
        #expect(abs(try #require(restored.splitView.arrangedSubviews.first).frame.width - adjusted) < 1)
    }

    @Test
    func sidebarPaneAnchorsAtTheTopAndCollapsesFromTheBottom() {
        let pane = ConsolePaneController(root: Text("Project"), isSidebar: true)
        pane.view.frame = NSRect(x: 0, y: 0, width: 284, height: 700)
        pane.view.layoutSubtreeIfNeeded()
        let heldSize = pane.host.view.frame.size
        #expect(heldSize.width > 1)
        #expect(heldSize.height > 1)

        pane.freezeForLiveResize()
        #expect(pane.isFrozenForLiveResize)
        // The sidebar stays visible and interactive. No snapshot, no overlay,
        // no hidden host: AppKit composites the existing layer itself.
        #expect(!pane.host.view.isHidden)
        #expect(pane.view.subviews.count == 1)
        #expect(pane.view.subviews.first === pane.host.view)

        // The top edge stays pinned, so the size proposal never changes and
        // SwiftUI does no work. In AppKit's bottom-left origin it is minY
        // (the bottom) that absorbs the window's height change — never maxY.
        for paneHeight in [CGFloat(820), 760, 640] {
            pane.view.frame = NSRect(x: 0, y: 0, width: 284, height: paneHeight)
            pane.view.layoutSubtreeIfNeeded()
            #expect(abs(pane.host.view.frame.width - heldSize.width) < 1)
            #expect(abs(pane.host.view.frame.height - heldSize.height) < 1)
            #expect(abs(pane.host.view.frame.maxY - pane.view.bounds.maxY) < 1,
                    "The sidebar must stay pinned to the top")
            if paneHeight > heldSize.height {
                #expect(pane.host.view.frame.minY > 0, "Taller window opens the gap at the bottom")
            } else {
                #expect(pane.host.view.frame.minY < 0, "Shorter window crops from the bottom up")
            }
            #expect(!pane.host.view.isHidden)
        }
        // A repeated start notification must not stack held constraints.
        pane.freezeForLiveResize()
        #expect(pane.view.subviews.count == 1)

        pane.unfreezeAfterLiveResize()
        #expect(!pane.isFrozenForLiveResize)
        #expect(!pane.host.view.isHidden)
        #expect(pane.host.view.frame == pane.view.bounds)
        pane.unfreezeAfterLiveResize()
        #expect(pane.host.view.frame == pane.view.bounds)
    }

    @Test
    func transcriptDetailPaneNeverHoldsGeometry() {
        let pane = ConsolePaneController(root: Text("Messages"), isSidebar: false)
        pane.view.frame = NSRect(x: 0, y: 0, width: 900, height: 700)
        pane.view.layoutSubtreeIfNeeded()
        pane.freezeForLiveResize()
        #expect(!pane.isFrozenForLiveResize)
        #expect(!pane.host.view.isHidden)
        pane.view.frame = NSRect(x: 0, y: 0, width: 1200, height: 700)
        pane.view.layoutSubtreeIfNeeded()
        #expect(pane.host.view.frame.width == 1200)
    }

    @Test
    func zeroSizedSidebarPaneSkipsFreezeWithoutHidingContent() {
        let pane = ConsolePaneController(root: Text("Project"), isSidebar: true)
        pane.view.frame = .zero
        pane.view.layoutSubtreeIfNeeded()
        pane.freezeForLiveResize()
        #expect(!pane.isFrozenForLiveResize)
        #expect(!pane.host.view.isHidden)
        #expect(pane.view.subviews.count == 1)
        // Constraints remain live, so a later real layout still reaches it.
        pane.view.frame = NSRect(x: 0, y: 0, width: 284, height: 700)
        pane.view.layoutSubtreeIfNeeded()
        #expect(pane.host.view.frame == pane.view.bounds)
    }

    @Test
    func liveResizeHoldsOnlySidebarGeometryWhileTranscriptKeepsEveryWidth() throws {
        _ = NSApplication.shared
        let controller = ConsoleSplitController(mode: .projectOutline, sidebar: Text("Project"), detail: Text("Messages"))
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1200, height: 800),
            styleMask: [.titled, .resizable], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentViewController = controller
        defer { window.contentViewController = nil; window.close() }
        window.makeKeyAndOrderFront(nil)
        controller.view.layoutSubtreeIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(0.2))
        controller.view.layoutSubtreeIfNeeded()

        let sidebarPane = try #require(controller.splitViewItems[0].viewController as? ConsolePaneController<Text>)
        let detailPane = try #require(controller.splitViewItems[1].viewController as? ConsolePaneController<Text>)
        let sidebar = try #require(controller.splitView.arrangedSubviews.first)
        let messages = try #require(controller.splitView.arrangedSubviews.last)

        #expect(sidebarPane.view.window === window)
        #expect(sidebarPane.view.bounds.width > 1)
        // An offscreen unit-test window never gives the split pane a real
        // height, and NSSplitView resets any frame injected into its arranged
        // subview on layout. Set the hosting view's frame directly so the hold
        // path is exercised instead of taking its "no usable geometry" fallback.
        let heldSidebarFrame = NSRect(x: 0, y: 0, width: sidebarPane.view.bounds.width, height: 700)
        sidebarPane.host.view.frame = heldSidebarFrame

        NotificationCenter.default.post(name: NSWindow.willStartLiveResizeNotification, object: window)
        #expect(sidebarPane.isFrozenForLiveResize)
        #expect(!sidebarPane.host.view.isHidden)
        #expect(sidebarPane.view.subviews.count == 1)
        #expect(!detailPane.isFrozenForLiveResize)
        #expect(!detailPane.host.view.isHidden)

        for width in [CGFloat(1500), 1080, 1800] {
            let beforeSplit = controller.splitView.bounds.width
            let beforeMessages = messages.frame.width
            let beforeDetailHost = detailPane.host.view.frame.width
            window.setContentSize(NSSize(width: width, height: 800))
            controller.view.layoutSubtreeIfNeeded()
            let canvasDelta = controller.splitView.bounds.width - beforeSplit
            #expect(abs((messages.frame.width - beforeMessages) - canvasDelta) < 1)
            #expect(abs((detailPane.host.view.frame.width - beforeDetailHost) - canvasDelta) < 1)
            #expect(abs(sidebar.frame.width - heldSidebarFrame.width) < 1)
            #expect(!detailPane.host.view.isHidden, "The transcript must stay live on every resize frame")
            #expect(abs(sidebarPane.host.view.frame.width - heldSidebarFrame.width) < 1)
            #expect(abs(sidebarPane.host.view.frame.height - heldSidebarFrame.height) < 1,
                    "The sidebar receives no new size proposal")
            #expect(abs(sidebarPane.host.view.frame.maxY - sidebarPane.view.bounds.maxY) < 1,
                    "The sidebar stays pinned to the top; the bottom absorbs the height change")
            #expect(!sidebarPane.host.view.isHidden)
        }

        NotificationCenter.default.post(name: NSWindow.didEndLiveResizeNotification, object: window)
        #expect(!sidebarPane.isFrozenForLiveResize)
        #expect(!sidebarPane.host.view.isHidden)
        #expect(sidebarPane.view.subviews.count == 1)
        #expect(sidebarPane.host.view.frame == sidebarPane.view.bounds)
    }

    @Test
    func liveResizeHoldsDetailRootAndCommitsLatestOnce() throws {
        _ = NSApplication.shared
        let controller = ConsoleSplitController(mode: .projectOutline, sidebar: Text("Project"), detail: Text("v0"))
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1200, height: 800),
            styleMask: [.titled, .resizable], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentViewController = controller
        defer { window.contentViewController = nil; window.close() }
        controller.view.layoutSubtreeIfNeeded()
        controller.update(mode: .projectOutline, isActive: true, sidebar: Text("Project"), detail: Text("v0"))
        #expect(controller.detailRootCommitCount == 1)

        controller.liveResizeOverride = true
        for frame in 1...12 {
            controller.update(mode: .projectOutline, isActive: true,
                sidebar: Text("Project \(frame)"), detail: Text("v\(frame)"))
        }
        #expect(controller.detailRootCommitCount == 1,
            "The transcript tree must not be rebuilt on live-resize frames")
        #expect(controller.contentUpdateCount == 13)

        // The hosted view still receives every width proposal, so message text
        // and the composer keep re-wrapping during the drag.
        let detailPane = try #require(controller.splitViewItems[1].viewController as? ConsolePaneController<Text>)
        let before = detailPane.host.view.frame.width
        window.setContentSize(NSSize(width: 1500, height: 800))
        controller.view.layoutSubtreeIfNeeded()
        #expect(detailPane.host.view.frame.width > before)

        NotificationCenter.default.post(name: NSWindow.didEndLiveResizeNotification, object: window)
        #expect(controller.detailRootCommitCount == 2, "Exactly one commit at gesture end")
    }

    @Test
    func noUnconditionalRootReplacementRemainsInConversationRegionStack() throws {
        let source = try String(contentsOf: URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/CopetsMac/Conversation/ConversationRegionStack.swift"),
            encoding: .utf8)
        #expect(source.contains("func updateNSView(_ view: ConversationRegionContainer<AnyView, AnyView>, context: Context)"))
        #expect(source.contains("view.applyRoots(content:"))
        #expect(!source.contains("view.content.rootView = AnyView("),
            "updateNSView must never assign a type-erased root directly")
        #expect(!source.contains("view.accessory.rootView = accessoryRoot()"))
        #expect(source.contains("static func dismantleNSView"))
    }

    @Test
    func detailRailSlideReportsItsOwnSizeWithoutMeasuringTheNestedHost() throws {
        let source = try String(contentsOf: URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/CopetsMac/ConsoleWindowSplitView.swift"),
            encoding: .utf8)
        let slide = try #require(source.components(separatedBy: "private final class DetailRailSlideView").last)
        #expect(slide.contains("host.sizingOptions = []"))
        #expect(!source.contains("nsView: DetailRailSlideView<Content>, context: Context) -> CGSize?"))
        #expect(!source.contains("nsView.sizeThatFits("),
            "Measuring the nested NSHostingView re-enters SwiftUI geometry")
        #expect(!source.contains("nsView.intrinsicContentSize"),
            "The nested host's intrinsic size must not be requested from layout")
    }
}
