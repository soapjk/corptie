import AppKit
import Foundation
import Testing
@testable import CorptieMac

struct DetachedChatWindowTests {
    @Test
    func chatHeaderExposesAnIndependentFloatingWindowAction() throws {
        let source = try contents(of: "Conversation/ConversationHeader.swift")

        #expect(source.contains("DetachedChatWindowManager.shared.show(session: session)"))
        #expect(source.contains("accessibilityIdentifier(\"session.detail.detach\")"))
        #expect(source.contains("Image(systemName: \"macwindow.on.rectangle\")"))
    }

    @Test
    func managerKeepsOneControllerPerSessionAndAllowsDifferentSessions() throws {
        let source = try contents(of: "DetachedChatWindowManager.swift")

        #expect(source.contains("private var controllers: [String: DetachedChatWindowController] = [:]"))
        #expect(source.contains("if let controller = controllers[session.id]"))
        #expect(source.contains("controllers[session.id] = controller"))
        #expect(source.contains("panel.level = .floating"))
        #expect(source.contains("DetachedChatWindowManager.shared.close(sessionID: sessionID)"))
        #expect(source.contains("PersistentRedWindowCloseButton(action: close)"))
        #expect(source.contains("Color(red: 1, green: 0.373, blue: 0.341)"))
        #expect(source.contains(".frame(width: 14, height: 14)"))
        #expect(source.contains(".frame(width: 20, height: 22)"))
        #expect(source.contains("systemImage: \"arrow.uturn.backward\""))
        #expect(source.contains("func returnToMain(sessionID: String)"))
        #expect(source.contains("close(sessionID: sessionID)"))
        #expect(source.contains("AppDelegate.shared?.openSessionInMainWindow(sessionID: sessionID)"))
        let page = try contents(of: "Console/SessionPageHostSwitcher.swift")
        #expect(page.contains("DetachedChatWindowDragArea()"))
        #expect(source.contains("override func mouseDragged(with event: NSEvent)"))
        #expect(source.contains("window?.performDrag(with: event)"))
        #expect(source.contains("func windowDidEndLiveResize(_ notification: Notification)"))
        #expect(source.contains("panel.setFrame(frame, display: true, animate: false)"))
        #expect(!source.contains("animate: true"))
        #expect(source.contains(".conversationCard(isPresented: $showsWindowPresets"))
        #expect(source.contains("DetachedWindowTrafficLightButton("))
        #expect(source.contains("panel.setFrameUsingName(frameName)"))
        #expect(source.contains("panel.setFrameAutosaveName(frameName)"))
        #expect(source.contains("panel.saveFrame(usingName:"))
    }

    @Test
    func taskAndChatMenusOfferTheSameSessionScopedWindowToggle() throws {
        let taskList = try contents(of: "Console/UnifiedConsoleWorkTaskList.swift")
        let chatMenu = try contents(of: "Console/SessionContextMenuContent.swift")
        let manager = try contents(of: "DetachedChatWindowManager.swift")

        #expect(taskList.contains("Menu(L10n(\"This Session\"))"))
        #expect(taskList.contains("SessionContextMenuContent(session: session"))
        #expect(chatMenu.contains("DetachedChatWindowMenuButton(session: session)"))
        #expect(manager.contains("func isOpen(sessionID: String) -> Bool"))
        #expect(manager.contains("manager.toggle(session: session)"))
        #expect(manager.contains("Close Floating Window"))
        #expect(manager.contains("Open Floating Window"))
    }

    @Test
    func bothWindowsMountTheSameResidentChatPage() throws {
        let main = try contents(of: "UnifiedConsoleView.swift")
        let detached = try contents(of: "DetachedChatWindowManager.swift")
        let page = try contents(of: "Console/SessionPageHostSwitcher.swift")
        let header = try contents(of: "Conversation/ConversationHeader.swift")
        let composer = try contents(of: "Conversation/Composer/MessageComposer.swift")

        for window in [main, detached] {
            #expect(window.contains("ResidentSessionPageSwitcher("))
        }
        #expect(detached.contains("selectedSessionID: sessionID"))
        #expect(detached.contains("window: .detached"))
        #expect(detached.contains("cache: .shared, drafts: .shared"))
        #expect(!detached.contains("DetachedChatWindowTitle"))
        #expect(!detached.contains("loadSessionMessages("))
        #expect(page.contains("SessionConversationHeaderSurface(inputs: inputs"))
        #expect(page.contains("SessionConversationSurface(sessionId: inputs.scope.sessionID"))
        #expect(header.contains(".accessibilityValue(selectedTitle)"))
        #expect(!composer.contains("compactEditorRow"))
        #expect(composer.contains("SessionComposerLayout {"))
        #expect(composer.contains("ComposerModelSelectionSurface("))
    }

    @Test @MainActor
    func detachedHeaderReservesOnlyItsOwnWindowControls() throws {
        let suite = "DetachedChatWindowTests.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let sidebar = MainSidebar(defaults: defaults)
        for collapsed in [true, false] {
            sidebar.synchronize(collapsed)
            let narrow = MainHeaderMetrics(available: 308, sidebar: sidebar, window: .detached)
            let normal = MainHeaderMetrics(available: 548, sidebar: sidebar, window: .detached)
            #expect(narrow.leading == 60)
            #expect(normal.leading == narrow.leading)
            #expect(narrow.compact && !normal.compact)
            #expect((MainHeaderMetrics(available: 548, sidebar: sidebar).leading > 0) == collapsed)
        }
    }

    @Test
    func restoredSmallPanelFitsTheFullComposer() {
        let screen = NSRect(x: 0, y: 0, width: 1440, height: 900)
        let oldFrame = NSRect(x: 1220, y: 150, width: 220, height: 520)
        let restored = DetachedChatWindowGeometry.constrainedFrame(oldFrame, in: [screen], fallback: screen)
        #expect(restored.width == DetachedChatWindowGeometry.minimumSize.width)
        #expect(restored.maxX == screen.maxX)
        #expect(WorkbenchStyle.lane(viewportWidth: restored.width - 2 * MainWindowPageLayoutMetrics.outerPadding).width >= 268)
    }

    @Test
    func detachedWindowPresetsUseTheCurrentScreensVisibleFrame() {
        let screen = NSRect(x: 100, y: 50, width: 3_200, height: 1_800)
        let minimum = DetachedChatWindowGeometry.minimumSize
        let normal = NSSize(width: 560, height: 640)

        let right = DetachedChatWindowGeometry.frame(
            for: .narrowRight,
            visibleFrame: screen,
            normalSize: normal,
            minimumSize: minimum
        )
        #expect(right == NSRect(x: 2_500, y: 50, width: 800, height: 1_800))

        let left = DetachedChatWindowGeometry.frame(
            for: .narrowLeft,
            visibleFrame: screen,
            normalSize: normal,
            minimumSize: minimum
        )
        #expect(left == NSRect(x: 100, y: 50, width: 800, height: 1_800))

        let smallerScreen = NSRect(x: 0, y: 0, width: 1_440, height: 900)
        let narrowOnSmallerScreen = DetachedChatWindowGeometry.frame(
            for: .narrowRight,
            visibleFrame: smallerScreen,
            normalSize: normal,
            minimumSize: minimum
        )
        #expect(narrowOnSmallerScreen.width == 440)

        let maximized = DetachedChatWindowGeometry.frame(
            for: .maximized,
            visibleFrame: screen,
            normalSize: normal,
            minimumSize: minimum
        )
        #expect(maximized == screen)
    }

    @Test
    func detachedWindowRestoredFrameStaysVisibleAndPreservesPosition() {
        let primary = NSRect(x: 0, y: 0, width: 1_440, height: 900)
        let secondary = NSRect(x: 1_440, y: 0, width: 1_920, height: 1_080)
        let requested = NSRect(x: 1_700, y: 180, width: 620, height: 740)

        #expect(DetachedChatWindowGeometry.constrainedFrame(
            requested,
            in: [primary, secondary],
            fallback: primary
        ) == requested)
        #expect(DetachedChatWindowGeometry.constrainedFrame(
            requested,
            in: [primary],
            fallback: primary
        ) == NSRect(x: 820, y: 160, width: 620, height: 740))
        #expect(DetachedChatWindowFrameStore.name(for: "session:one")
            != DetachedChatWindowFrameStore.name(for: "session:two"))
    }

    @Test @MainActor
    func detachedPanelResizesVerticallyWithinItsOwnLimits() throws {
        _ = NSApplication.shared
        let id = "test:\(UUID().uuidString)"
        let controller = DetachedChatWindowController(sessionID: id, cascadeIndex: 0, close: { _ in })
        defer {
            controller.close()
            NSWindow.removeFrame(usingName: DetachedChatWindowFrameStore.name(for: id))
        }
        let panel = controller.panel
        // AppKit finalizes the size limits when the window is ordered in.
        panel.alphaValue = 0
        panel.ignoresMouseEvents = true
        panel.orderBack(nil)
        panel.layoutIfNeeded()
        let content = try #require(panel.contentView)
        let host = try #require(content.subviews.first)
        let visibleFrame = try #require(panel.screen).visibleFrame
        #expect(panel.styleMask.contains(.resizable))
        let minimum = DetachedChatWindowGeometry.minimumSize
        #expect(panel.minSize == minimum)
        #expect(panel.maxSize.height >= 820)

        // Unlike setContentSize, an accessibility resize goes through AppKit's
        // user-facing size limits. Keep the width fixed across the 700 pt mark.
        let tallHeight = min(820, floor(visibleFrame.height))
        for size in [NSSize(width: 560, height: 520), NSSize(width: 560, height: tallHeight),
                     NSSize(width: 560, height: 450), NSSize(width: 720, height: 450),
                     NSSize(width: minimum.width - 20, height: minimum.height - 20)] {
            // AppKit limits downward growth to the space below the window's top edge.
            panel.setFrameTopLeftPoint(NSPoint(x: visibleFrame.minX, y: visibleFrame.maxY))
            panel.setAccessibilityFrame(NSRect(origin: panel.accessibilityFrame().origin, size: size))
            host.invalidateIntrinsicContentSize()
            panel.layoutIfNeeded()
            let expected = NSSize(width: max(size.width, minimum.width), height: max(size.height, minimum.height))
            #expect(panel.frame.size == expected)
            #expect(host.bounds.size == expected)
        }
    }

    @Test @MainActor
    func appKitPersistsDetachedWindowPositionAndSize() {
        let name = DetachedChatWindowFrameStore.name(for: "test:\(UUID().uuidString)")
        defer { NSWindow.removeFrame(usingName: name) }
        let initial = NSRect(x: 120, y: 130, width: 440, height: 520)
        let expected = NSRect(x: 230, y: 240, width: 600, height: 700)
        let panel = NSPanel(contentRect: initial, styleMask: [.resizable], backing: .buffered, defer: false)
        #expect(panel.setFrameAutosaveName(name))
        panel.setFrame(expected, display: false)
        panel.saveFrame(usingName: name)

        let reopened = NSPanel(contentRect: initial, styleMask: [.resizable], backing: .buffered, defer: false)
        #expect(reopened.setFrameUsingName(name))
        #expect(reopened.frame == expected)
    }

    @Test
    func detachedWindowSizeIsRememberedPerSession() throws {
        let suiteName = "DetachedChatWindowTests.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suiteName))
        defer { defaults.removePersistentDomain(forName: suiteName) }

        DetachedChatWindowSizeStore.save(
            NSSize(width: 612, height: 734),
            for: "session:one",
            defaults: defaults
        )

        #expect(DetachedChatWindowSizeStore.size(for: "session:one", defaults: defaults)
            == NSSize(width: 612, height: 734))
        #expect(DetachedChatWindowSizeStore.size(for: "session:two", defaults: defaults) == nil)
    }

    @Test
    func detachedChatPanelCanBecomeKeyAndAcceptKeyboardInput() throws {
        let source = try contents(of: "DetachedChatWindowManager.swift")

        #expect(source.contains("private final class DetachedChatPanel: NSPanel"))
        #expect(source.contains("override var canBecomeKey: Bool { true }"))
        #expect(source.contains("override var canBecomeMain: Bool { true }"))
        #expect(source.contains("panel.makeKeyAndOrderFront(nil)"))
        #expect(source.contains("override func acceptsFirstMouse(for event: NSEvent?) -> Bool"))
    }

    @Test
    func detachedChatKeyWindowSuppressesMainWindowActivation() throws {
        #expect(MainWindowActivationPolicy.shouldPresentMainWindow(detachedChatWindowIsKey: false))
        #expect(!MainWindowActivationPolicy.shouldPresentMainWindow(detachedChatWindowIsKey: true))

        let managerSource = try contents(of: "DetachedChatWindowManager.swift")
        #expect(managerSource.contains("var hasKeyWindow: Bool"))
        #expect(managerSource.contains("controllers.values.contains(where: \\.isKeyWindow)"))

        let appSource = try contents(of: "Application/AppDelegate.swift")
        #expect(appSource.contains("DispatchQueue.main.async { [weak self] in"))
        #expect(appSource.contains("detachedChatWindowIsKey: DetachedChatWindowManager.shared.hasKeyWindow"))
    }

    @Test
    func closingDetachedChatCancelsQueuedMainWindowRestoration() throws {
        let managerSource = try contents(of: "DetachedChatWindowManager.swift")
        let appSource = try contents(of: "Application/AppDelegate.swift")

        #expect(managerSource.contains("func close(sessionID: String) {\n        guard controllers[sessionID] != nil else { return }\n        AppDelegate.shared?.cancelPendingMainWindowActivationRestoration()"))
        #expect(managerSource.contains("func windowWillClose(_ notification: Notification) {\n        AppDelegate.shared?.cancelPendingMainWindowActivationRestoration()"))
        #expect(appSource.contains("let restorationGeneration = mainWindowActivationRestorationGeneration"))
        #expect(appSource.contains("restorationGeneration == self.mainWindowActivationRestorationGeneration"))
        #expect(managerSource.contains("func returnToMain(sessionID: String) {\n        close(sessionID: sessionID)\n        AppDelegate.shared?.openSessionInMainWindow(sessionID: sessionID)"))
    }

    @Test
    func returningFromDetachedChatOpensTheMatchingMainWindowSession() throws {
        let source = try contents(of: "Application/AppDelegate.swift")

        #expect(source.contains("func openSessionInMainWindow(sessionID: String)"))
        #expect(source.contains("openWarRoom()"))
        #expect(source.contains("AppTabRouter.shared.openSession(sessionID, source: .userSelection)"))
    }

    @Test
    func detachedComposerTargetsItsOwnSessionWithoutChangingGlobalSelection() throws {
        let source = try contents(of: "Conversation/Composer/MessageComposer.swift")
        let composerStart = try #require(source.range(of: "struct MessageComposer: View"))
        let composer = source[composerStart.lowerBound..<source.endIndex]

        #expect(composer.contains("backendClient.sendMessage(submission.text, to: session"))
        #expect(composer.contains("stopButton(compact: false)"))
        let stopButton = try contents(of: "SessionComposerStopButton.swift")
        #expect(stopButton.contains("backendClient.interrupt(session: session, surface: .sessionDetailComposerControl)"))
        #expect(!stopButton.contains("backendClient.selectedSession"))
        #expect(composer.contains("if let renderInputs { return renderInputs.session }"))
        #expect(composer.contains("backendClient.interrupt(session: target, surface: .sessionDetailComposerControl)"))
    }

    @Test
    func detachedWindowDoesNotInstallTheMainSidebarHeading() throws {
        let source = try contents(of: "DetachedChatWindowManager.swift")
        #expect(!source.contains("MainSidebarHeading("))
    }

    private func contents(of fileName: String) throws -> String {
        let sourceRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/CopetsMac")
        return try String(
            contentsOf: sourceRoot.appendingPathComponent(fileName),
            encoding: .utf8
        )
    }
}
