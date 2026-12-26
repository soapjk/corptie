import Foundation
import AppKit
import CorptieConversation
import CorptieClientCore
import SwiftUI
import Testing
@testable import CorptieMac

struct UnifiedConsoleControlSurfaceTests {
    @Test func appOwnedPresentationsUseCards() throws {
        var root = URL(fileURLWithPath: #filePath)
        for _ in 0..<5 { root.deleteLastPathComponent() }
        for directory in ["apps/macos/Sources", "apps/ipad/Sources", "packages/CorptieConversation/Sources"] {
            let files = try #require(FileManager.default.enumerator(at: root.appendingPathComponent(directory),
                includingPropertiesForKeys: nil))
            for case let file as URL in files where file.pathExtension == "swift" {
                let source = try String(contentsOf: file, encoding: .utf8)
                #expect(source.range(of: #"\.popover\b|\bNSPopover\b|popoverPresentationController"#,
                    options: .regularExpression) == nil, "Unexpected bubble in \(file.lastPathComponent)")
            }
        }
    }

    @MainActor @Test func cardHostsSearchAndDismissesOnEscape() async throws {
        _ = NSApplication.shared
        var shown = true
        var search = ""
        var refreshes = 0
        var selection: Int?
        let rows = Array(0..<1000)
        let host = NSHostingView(rootView: Text("Models")
            .frame(width: 90, height: 30)
            .conversationCard(isPresented: Binding(get: { shown }, set: { shown = $0 }), above: true, surface: .solidWhite) {
                ConversationModelPicker(search: Binding(get: { search }, set: { search = $0 }),
                    searchTitle: "Search", refreshTitle: "Reload", refresh: { refreshes += 1 }) {
                    Text("Provider")
                } models: {
                    ForEach(rows, id: \.self) { index in
                        ConversationModelRow("Model \(index)", selected: selection == index) { selection = index }
                    }
                } options: { EmptyView() }
                .frame(width: 363, height: 285)
            })
        let owner = NSWindow(contentRect: NSRect(x: 10, y: 10, width: 90, height: 30),
                             styleMask: [.titled], backing: .buffered, defer: false)
        owner.isReleasedWhenClosed = false
        owner.contentView = host
        owner.makeKeyAndOrderFront(nil)
        defer { owner.close() }
        host.layoutSubtreeIfNeeded()
        for _ in 0..<50 where owner.childWindows?.isEmpty != false {
            try await Task.sleep(for: .milliseconds(20))
        }
        let panel = try #require(owner.childWindows?.compactMap { $0 as? ConversationCardPanel }.first)
        #expect(panel.frame.size == CGSize(width: 363, height: 285))
        #expect(panel.frame.minY >= owner.frame.minY)
        #expect(panel.screen?.visibleFrame.contains(panel.frame) == true)
        let content = try #require(panel.contentView)
        func findField(_ view: NSView) -> NSTextField? {
            if let field = view as? NSTextField, field.isEditable { return field }
            return view.subviews.lazy.compactMap(findField).first
        }
        let field = try #require(findField(content))
        #expect(panel.makeFirstResponder(field))
        panel.fieldEditor(false, for: field)?.insertText("42")
        try await Task.sleep(for: .milliseconds(40))
        #expect(search == "42")
        let escape = try #require(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [],
            timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: panel.windowNumber,
            context: nil, characters: "\u{1b}", charactersIgnoringModifiers: "\u{1b}", isARepeat: false, keyCode: 53))
        NSApp.sendEvent(escape)
        #expect(!shown && panel.parent == nil)
        #expect(refreshes == 0 && selection == nil)
    }

    @MainActor @Test func modelButtonOpensWhiteBorderlessCard() async throws {
        _ = NSApplication.shared
        let owner = NSWindow(contentRect: NSRect(x: 200, y: 350, width: 180, height: 36),
                             styleMask: [.titled], backing: .buffered, defer: false)
        owner.isReleasedWhenClosed = false
        defer { owner.close() }
        for scheme in [ColorScheme.light, .dark] {
            let host = NSHostingView(rootView: ComposerModelPickerButton(currentProvider: "codex", providers: [],
                currentModelLabel: "6.3 Astra", reasoning: "max", serviceTier: nil, maxWidth: 176) {
                ConversationModelPicker(search: .constant(""), searchTitle: "Search", refreshTitle: "Reload", refresh: {}) {
                    Text("Codex")
                } models: {
                    ForEach(0..<500, id: \.self) { index in
                        ConversationModelRow("Model \(index)", selected: index == 0) {}
                    }
                } options: { EmptyView() }
                .frame(width: 363, height: 285)
            }.environment(\.colorScheme, scheme))
            owner.contentView = host
            owner.makeKeyAndOrderFront(nil)
            host.layoutSubtreeIfNeeded()
            let point = host.convert(CGPoint(x: host.bounds.midX, y: host.bounds.midY), to: nil)
            let start = ContinuousClock.now
            for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
                let event = try #require(NSEvent.mouseEvent(with: type, location: point, modifierFlags: [],
                    timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: owner.windowNumber,
                    context: nil, eventNumber: 0, clickCount: 1, pressure: type == .leftMouseDown ? 1 : 0))
                owner.sendEvent(event)
            }
            for _ in 0..<100 where owner.childWindows?.first?.isVisible != true {
                try await Task.sleep(for: .milliseconds(5))
            }
            let panel = try #require(owner.childWindows?.first as? ConversationCardPanel)
            defer { panel.close() }
            #expect(panel.hasShadow && !panel.styleMask.contains(.titled))
            let view = try #require(panel.contentView)
            view.layoutSubtreeIfNeeded()
            let image = try #require(view.bitmapImageRepForCachingDisplay(in: view.bounds))
            view.cacheDisplay(in: view.bounds, to: image)
            print("Model card \(scheme) mouse to rendered bitmap (includes readback): \(start.duration(to: .now))")
            // Sample empty space in the provider column and the outermost pixel at each straight edge.
            for x in [0, image.pixelsWide / 6, image.pixelsWide - 1] {
                let color = try #require(image.colorAt(x: x, y: image.pixelsHigh / 2)?.usingColorSpace(.sRGB))
                #expect(min(color.redComponent, color.greenComponent, color.blueComponent, color.alphaComponent) > 0.99)
            }
        }
    }

    @MainActor @Test func cardFitsScreenAndPreservesEditorFocusForMentions() throws {
        _ = NSApplication.shared
        let owner = NSWindow(contentRect: NSRect(x: 40, y: 40, width: 300, height: 200),
                             styleMask: [.titled], backing: .buffered, defer: false)
        owner.isReleasedWhenClosed = false
        defer { owner.close() }
        let anchor = try #require(owner.contentView)
        let panel = ConversationCardPanel()
        var closed = false
        panel.show(Text("Card").frame(width: 160, height: 80), at: anchor, point: .topLeading) { closed = true }
        #expect(panel.parent === owner)
        #expect(!panel.isKeyWindow)
        #expect(panel.frame.width == 160)
        #expect(panel.frame.height == 80)
        #expect(owner.screen?.visibleFrame.contains(panel.frame) == true)
        panel.close()
        #expect(closed && panel.parent == nil)
        panel.show(Text("Edge").frame(width: 180, height: 90), at: anchor, above: true)
        #expect(owner.screen?.visibleFrame.contains(panel.frame) == true)
        let outside = try #require(NSEvent.mouseEvent(with: .leftMouseDown, location: .zero, modifierFlags: [],
            timestamp: 0, windowNumber: owner.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1))
        NSApp.sendEvent(outside)
        #expect(panel.parent == nil)
        panel.close()
    }

    @MainActor @Test
    func quickSessionTitleClicksInsideNativeOutlineAreNotLost() throws {
        struct Row: Identifiable { let id: String }
        _ = NSApplication.shared
        var selections: [String] = []
        let host = NSHostingView(rootView: ConsoleNativeOutline(groups: {
            [ConsoleNativeOutlineGroup(id: "project", header: AnyView(Text("Project")),
                rows: (0..<1000).map { Row(id: String($0)) }, isExpanded: true)]
        }) { row in
            Button { selections.append(row.id) } label: {
                Text("Session \(row.id)").frame(maxWidth: .infinity, maxHeight: .infinity).contentShape(Rectangle())
            }.buttonStyle(SessionSelectionPressStyle(rowFeedback: true))
             .projectOutlineRowFeedback(selected: false)
             .contextMenu { Button("Action") {} }
        })
        let window = NSWindow(contentRect: .init(x: 0, y: 0, width: 300, height: 240),
            styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false; window.contentView = host; window.orderBack(nil)
        defer { window.orderOut(nil); window.contentView = nil }
        host.layoutSubtreeIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(0.05))
        func findOutline(_ view: NSView) -> NSOutlineView? {
            (view as? NSOutlineView) ?? view.subviews.lazy.compactMap(findOutline).first
        }
        let outline = try #require(findOutline(host))
        #expect(outline.acceptsFirstMouse(for: nil), "The first click must also select while activating the window")
        for rowIndex in [1, 501, 3, 1, 502] {
            outline.scrollRowToVisible(rowIndex)
            RunLoop.main.run(until: Date().addingTimeInterval(0.03))
            let row = try #require(outline.view(atColumn: 0, row: rowIndex, makeIfNecessary: true))
            #expect(row.acceptsFirstMouse(for: nil), "Hosted titles must retain first-click selection after row reuse")
            let point = row.convert(.init(x: 80, y: row.bounds.midY), to: nil)
            for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
                let event = try #require(NSEvent.mouseEvent(with: type, location: point,
                    modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                    windowNumber: window.windowNumber, context: nil, eventNumber: rowIndex,
                    clickCount: 1, pressure: type == .leftMouseDown ? 1 : 0))
                window.sendEvent(event)
            }
            RunLoop.main.run(until: Date().addingTimeInterval(0.02))
            #expect(selections.last == String(rowIndex - 1))
        }
        #expect(selections == ["0", "500", "2", "0", "501"])
    }

    @MainActor
    @Test(.serialized, arguments: [true, false], [true, false])
    func sessionSelectionRunsBeforeMouseUpAndDoesNotRunAgainOnRelease(enabled: Bool, rowFeedback: Bool) throws {
        _ = NSApplication.shared
        var selections = 0
        let host = NSHostingView(rootView: Button { selections += 1 } label: {
            Text("Session").frame(maxWidth: .infinity, maxHeight: .infinity).contentShape(Rectangle())
        }.buttonStyle(SessionSelectionPressStyle(rowFeedback: rowFeedback)).disabled(!enabled))
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 300, height: 40),
            styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        window.orderBack(nil)
        defer { window.orderOut(nil); window.contentView = nil }
        host.layoutSubtreeIfNeeded()
        for click in 1...2 {
            func event(_ type: NSEvent.EventType) throws -> NSEvent {
                try #require(NSEvent.mouseEvent(with: type, location: .init(x: 150, y: 20),
                    modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                    windowNumber: window.windowNumber, context: nil, eventNumber: click,
                    clickCount: 1, pressure: type == .leftMouseDown ? 1 : 0))
            }
            window.sendEvent(try event(.leftMouseDown))
            RunLoop.main.run(until: Date().addingTimeInterval(0.03))
            #expect(selections == (enabled ? click : 0), "Selection must happen while the mouse is still held down")
            window.sendEvent(try event(.leftMouseUp))
            RunLoop.main.run(until: Date().addingTimeInterval(0.03))
            #expect(selections == (enabled ? click : 0), "Release must not trigger a second selection")
        }
    }

    @Test
    func taskDisclosureTrailsContentWithoutAddingLeadingIndentOnBothClients() throws {
        let mobileURL = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("../ipad/Sources/PadProjectOutline.swift")
        let mobile = try String(contentsOf: mobileURL, encoding: .utf8)
        let desktop = try source(named: "Console/UnifiedConsoleWorkTaskList.swift")
        // Target disclosure itself, not the processing action or the pagination button.
        for (text, rowCall, disclosureCall, end, collapseLabel) in [
            (desktop, "taskRow(task, showsHoverFeedback: showsHoverFeedback, projectName: projectName)",
             "ConsoleRowDisclosureButton(isExpanded:", "func hierarchyTasks(", "收起子会话"),
            (mobile, "taskRow(task, session: session, layout: layout)", "if !source.expandedParents.insert(task.id).inserted",
             "func childrenFooter(", "的子会话")
        ] {
            let start = try #require(text.range(of: "func hierarchyTaskRow("))
            let tail = text[start.lowerBound...]
            let rowEnd = try #require(tail.range(of: end))
            let row = tail[..<rowEnd.lowerBound]
            let content = try #require(row.range(of: rowCall))
            let disclosure = try #require(row.range(of: disclosureCall))
            #expect(content.lowerBound < disclosure.lowerBound)
            #expect(!row.contains("Color.clear"))
            #expect(!row[..<disclosure.lowerBound].contains(".padding(.leading"))
            #expect(text.contains("加载更多子会话"))
            #expect(row.contains(collapseLabel))
            if disclosureCall.hasPrefix("ConsoleRowDisclosureButton") {
                let shared = try source(named: "Console/ConsoleSessionRows.swift")
                #expect(shared.contains("trailingDisclosure.environment(\\.consoleChildProgress"))
                #expect(shared.contains("hierarchy.disclosureSummary("))
            } else {
                #expect(row[disclosure.lowerBound...].contains("task.hierarchy?.disclosureSummary("))
            }
        }
        let native = try source(named: "Console/ConsoleNativeOutline.swift")
        #expect(native.contains("let leading = rect(ofColumn: column).minX + ConsoleSessionItemLayout.compactLeadingInset"))
        #expect(native.contains("frame.origin.x = leading"))
        #expect(mobile.contains("branch: source.rows.branches[session.id]"))
        let surface = try String(contentsOf: mobileURL.deletingLastPathComponent()
            .appendingPathComponent("PadGlassSurface.swift"), encoding: .utf8)
        #expect(surface.contains("var depth: Int { branch?.depth ?? 0 }"))
        #expect(surface.contains("PadBranchGuide(branch: branch, step:"))
        #expect(surface.contains("leadingInset(for: depth)"))
        #expect(mobile.contains(".frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())"))
        #expect(mobile.contains("childrenFooter(parentTask)"))
    }

    @Test
    func cardGroupsUpdateAutomaticallyWithoutManualRefreshAndUseNativeTaskGrid() throws {
        let console = try source(named: "UnifiedConsoleView.swift")
        let workspace = try source(named: "ConsoleCardWorkspace.swift")
        #expect(!console.contains("cardRefreshRevision"))
        #expect(!console.contains("刷新重点 Task"))
        #expect(!workspace.contains("refreshRevision"))
        #expect(!workspace.contains("rebuild(reset:"))
        #expect(workspace.contains(".task(id: canvasRequest)"))
        #expect(workspace.contains("guard isActive else { return nil }"))
        #expect(workspace.contains("let result = await planner.prepare(request,"))
        #expect(workspace.contains("!Task.isCancelled, let result, request == canvasRequest"))
        #expect(!workspace.contains("sessions.map(CardSessionKey.init)"))
        #expect(workspace.contains("ProjectTaskCardGrid(itemCount: hierarchy.roots.count, availableWidth: availableWidth)"))
        #expect(workspace.contains("ForEach(hierarchy.roots,"))
        #expect(workspace.contains("groupInteraction(for: project.id, availableWidth: availableWidth)"))
        #expect(!workspace.contains("ContentSizedTaskCardLayout { card(task) }"))
    }

    @MainActor
    @Test(arguments: [ColorScheme.light, .dark], [false, true])
    func groupHeaderClicksOnlyToggleDisclosureWithoutFillingBackground(_ scheme: ColorScheme, bot: Bool) throws {
        _ = NSApplication.shared
        var toggles = 0
        var creates = 0
        let state = AppStateStore()
        let roleID = "role:header"
        state.hydrate(roles: [Role(roleId: roleID, name: "BOT", description: "", status: "available",
            systemPrompt: "", capabilities: [], avatarPath: nil, createdAt: "", updatedAt: "")])
        let project = Project(maintenanceBranch: "release/2.x", maintenanceBranchIsMain: false,
            id: "project:hit-test", workspaceId: "workspace:test", name: "Project",
            description: "", status: "active", profile: "general", tags: [], contributorRoleIds: [],
            createdAt: "", updatedAt: "")
        @ViewBuilder func header() -> some View {
            if bot {
                ConsoleChatSection.header(state: state, key: .init(roleID: roleID), firstID: "chat", count: 1,
                    expanded: false, canCreate: true, toggle: { toggles += 1 }, create: { _ in creates += 1 })
            } else {
                ConsoleProjectOutlineHeader(project: project,
                    device: .init(id: "device", icon: .macMini, name: "工作室的 Mac mini"),
                    isExpanded: false, isSelected: false, isWorking: false, hasUnread: false,
                    toggleExpanded: { toggles += 1 }, createTask: { creates += 1 })
            }
        }
        let host = NSHostingView(rootView: header()
            .background(Color(white: 0.5))
            .environment(\.colorScheme, scheme)
            .environment(\.layoutDirection, .leftToRight))
        let height = ProjectOutlineMetrics.groupHeaderHeight
        let window = NSWindow(contentRect: NSRect(x: -10000, y: 0, width: 600, height: height),
            styleMask: [.borderless], backing: .buffered, defer: false)
        window.appearance = NSAppearance(named: scheme == .dark ? .darkAqua : .aqua)
        window.contentView = host
        window.orderBack(nil)
        defer { window.orderOut(nil) }
        host.layoutSubtreeIfNeeded()

        func backgroundSamples() throws -> [CGFloat] {
            let bitmap = try #require(host.bitmapImageRepForCachingDisplay(in: host.bounds))
            host.cacheDisplay(in: host.bounds, to: bitmap)
            let gap = ProjectOutlineMetrics.headerIconSize + ProjectOutlineMetrics.headerTitleSpacing / 2
            return try [gap, 400, 570].map { x in
                let pixel = Int(x * CGFloat(bitmap.pixelsWide) / host.bounds.width)
                let color = try #require(bitmap.colorAt(x: pixel, y: bitmap.pixelsHigh / 2)?.usingColorSpace(.sRGB))
                return color.redComponent
            }
        }

        // Press the title and empty space. Neither may add a narrower fill
        // between the icon and the independent count / create slot.
        let baseline = try backgroundSamples()
        let points = [NSPoint(x: 11, y: height / 2), NSPoint(x: 40, y: height / 2),
                      NSPoint(x: 400, y: 2), NSPoint(x: 400, y: height / 2), NSPoint(x: 400, y: height - 2)]
        for point in points {
            let up = try #require(NSEvent.mouseEvent(with: .leftMouseUp, location: point,
                modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                windowNumber: window.windowNumber, context: nil, eventNumber: 1, clickCount: 1, pressure: 0))
            let down = try #require(NSEvent.mouseEvent(with: .leftMouseDown, location: point,
                modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                windowNumber: window.windowNumber, context: nil, eventNumber: 1, clickCount: 1, pressure: 1))
            window.sendEvent(down)
            RunLoop.main.run(until: Date().addingTimeInterval(0.03))
            let pressed = try backgroundSamples()
            window.sendEvent(up)
            // SwiftUI completes the gesture after receiving the mouse up.
            RunLoop.main.run(until: Date().addingTimeInterval(0.03))
            let released = try backgroundSamples()
            for index in baseline.indices {
                #expect(abs(pressed[index] - baseline[index]) < 0.01)
                #expect(abs(released[index] - baseline[index]) < 0.01)
            }
        }
        #expect(toggles == points.count)
        #expect(creates == 0)
        for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
            let event = try #require(NSEvent.mouseEvent(with: type, location: .init(x: 585, y: height / 2),
                modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                windowNumber: window.windowNumber, context: nil, eventNumber: 1, clickCount: 1, pressure: 1))
            window.sendEvent(event)
            RunLoop.main.run(until: Date().addingTimeInterval(0.03))
        }
        #expect(toggles == points.count)
        #expect(creates == 1)
    }

    @MainActor @Test(arguments: [false, true], [ColorScheme.light, .dark])
    func runningProjectNameStaysVisibleWhenSidebarNarrows(remote: Bool, scheme: ColorScheme) throws {
        _ = NSApplication.shared
        let project = Project(maintenanceBranch: "main", maintenanceBranchIsMain: false,
            id: "project:resize", workspaceId: "workspace:test", name: "factory-process-recognition",
            description: "", status: "active", profile: "general", tags: [], contributorRoleIds: [],
            createdAt: "", updatedAt: "")
        func header(working: Bool, narrow: Bool = false, active: Bool = true) -> some View {
            ConsoleProjectOutlineHeader(project: project,
                device: remote ? .init(id: "device", icon: .mac, name: "Remote Mac") : nil,
                isExpanded: true, isSelected: false, isWorking: working, hasUnread: false,
                sessionCount: 12, branchBelowName: narrow, toggleExpanded: {}, createTask: {}, isActive: active)
                .background(scheme == .light ? Color.white : Color.black)
                .environment(\.colorScheme, scheme)
                .environment(\.layoutDirection, .leftToRight)
        }
        let host = NSHostingView(rootView: header(working: true))
        host.sizingOptions = []
        let window = NSWindow(contentRect: .init(x: -10000, y: 0, width: 460, height: 28),
            styleMask: [.borderless], backing: .buffered, defer: false)
        window.appearance = NSAppearance(named: scheme == .light ? .aqua : .darkAqua)
        window.contentView = host
        window.orderBack(nil)
        defer { window.orderOut(nil) }

        func textMask(in layer: CALayer) -> CALayer? {
            if layer.sublayers?.contains(where: { $0.animation(forKey: "corptie.project-title.flow") != nil }) == true {
                return layer.mask
            }
            return layer.sublayers?.lazy.compactMap(textMask).first
        }
        var fullWidth: CGFloat = 0
        var inlineMask: CALayer?
        // At 280–320 pt the branch and device are still beside the truncated name.
        // Below 280 pt they move to a second line, giving the name more room again.
        for (width, working, active) in [
            (CGFloat(460), true, true), (320, true, true), (300, true, true), (280, true, true),
            (276, true, true), (220, true, true), (300, true, false), (300, true, true),
            (460, true, true), (220, false, true)
        ] {
            let narrow = width < 280
            host.rootView = header(working: working, narrow: narrow, active: active)
            window.setContentSize(.init(width: width, height: narrow ? 49 : 35))
            host.layoutSubtreeIfNeeded()
            window.displayIfNeeded()
            #expect(host.bounds.width == width)
            let mask = host.layer.flatMap(textMask)
            if working && active && !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
                let mask = try #require(mask)
                #expect(mask.bounds.width > 50)
                if width == 460 { fullWidth = mask.bounds.width }
                if width == 320 { inlineMask = mask }
                if width == 280 {
                    #expect(mask === inlineMask)
                    #expect(mask.bounds.width < fullWidth)
                }
            } else {
                #expect(mask == nil)
            }

            // Sample only the name, excluding the folder, branch and device.
            let bitmap = try #require(host.bitmapImageRepForCachingDisplay(in: host.bounds))
            host.cacheDisplay(in: host.bounds, to: bitmap)
            let scale = CGFloat(bitmap.pixelsWide) / width
            func ink(in range: Range<CGFloat>) -> Int {
                let y = narrow ? Int(13 * scale) : bitmap.pixelsHigh / 2
                return (Int(range.lowerBound * scale)..<Int(range.upperBound * scale)).filter { x in
                    guard let color = bitmap.colorAt(x: x, y: y)?.usingColorSpace(.sRGB) else { return false }
                    let low = min(color.redComponent, color.greenComponent, color.blueComponent)
                    let high = max(color.redComponent, color.greenComponent, color.blueComponent)
                    guard color.alphaComponent > 0.5 else { return false }
                    if working { return high - low > 0.15 }
                    return scheme == .light ? low < 0.8 : high > 0.2
                }.count
            }
            let start = ProjectOutlineMetrics.headerIconSize + ProjectOutlineMetrics.headerTitleSpacing
            #expect(ink(in: (start + 2)..<(start + 46)) > 4, "Empty project name at \(width) pt")
            if let mask, !narrow {
                let end = start + mask.bounds.width
                #expect(ink(in: (end - 32)..<end) > 3, "Missing suffix at \(width) pt")
            }
            if remote, scheme == .light, width == 320, let path = ProcessInfo.processInfo.environment["CORPTIE_PROJECT_TITLE_PNG"] {
                try #require(bitmap.representation(using: .png, properties: [:])).write(to: URL(fileURLWithPath: path))
            }
        }
    }

    @Test
    func projectHeaderUsesSharedPriorityAndNonLayoutBlankHitAreaOnBothClients() throws {
        let desktop = try source(named: "Console/ConsoleNavigationPolicies.swift")
        let headerStart = try #require(desktop.range(of: "struct ConsoleProjectOutlineHeader: View"))
        let headerEnd = try #require(desktop.range(of: "enum ConsoleTaskSelectionPolicy", range: headerStart.upperBound..<desktop.endIndex))
        let header = String(desktop[headerStart.lowerBound..<headerEnd.lowerBound])
        let chat = try source(named: "Console/ConsoleChatSection.swift")
        #expect(header.contains("OutlineGroupHeader(count: sessionCount"))
        #expect(chat.contains("OutlineGroupHeader(botTitle: title"))
        #expect(chat.contains("ConsoleGroupStatusIndicators(isExpanded: expanded"))
        #expect(!chat.contains("disclosureChevronSize"))
        let titleStyle = ".buttonStyle(ProjectOutlineTitleButtonStyle())"
        #expect(header.contains("label: Text(verbatim: project.displayName)"))
        #expect(!header.contains("project-header-empty-"))
        #expect(header.contains("ConsoleGroupStatusIndicators(isExpanded: isExpanded"))
        #expect(header.contains("create: createTask)"))
        #expect(!header.contains(".onTapGesture"))
        #expect(!header.contains(".highPriorityGesture"))

        let mobileURL = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("ipad/Sources/PadProjectOutline.swift")
        let mobile = try String(contentsOf: mobileURL, encoding: .utf8)
        #expect(mobile.contains("PadGroupHeader(expanded: isExpanded"))
        #expect(mobile.contains("detail.font(.footnote).monospacedDigit()"))
        #expect(mobile.components(separatedBy: titleStyle).count == 2) // All devices use the same project header.
        #expect(mobile.contains("ProjectOutlineHeaderRow(minimumHeight: height"))
        #expect(mobile.contains("ProjectTitleDeviceBadge(device)"))
        #expect(!mobile.contains("onAvatar:"))
        #expect(mobile.contains(".accessibilityValue(expanded.map"))
        #expect(!mobile.contains("project-header-empty-"))
        #expect(mobile.contains("compact || typeSize.isAccessibilitySize"))
        #expect(mobile.contains("minimumHitHeight: 44"))
        #expect(mobile.contains(".lineLimit(typeSize.isAccessibilitySize ? 2 : 1)"))
        let shared = try sharedSource(named: "ProjectOutlineHeaderRow.swift")
        for implementation in [shared, header, chat, mobile] {
            #expect(!implementation.contains("ProjectOutlineDisclosureChevron"))
        }
        #expect(shared.contains("ProjectOutlineHeaderRow(minimumHeight: ProjectOutlineMetrics.groupHeaderHeight"))
        #expect(shared.contains("OutlineGroupAction(count: count"))
        #expect(shared.contains(".accessibilityLabel(label)"))
        #expect(shared.contains(".contentShape(Rectangle())"))
        #expect(shared.components(separatedBy: titleStyle).count == 3) // Title and blank area
        #expect(!shared.contains(".buttonStyle(.corptieRow)"))
        #expect(shared.components(separatedBy: ".onHover").count == 2)
        #expect(shared.contains("title.layoutPriority(1)"))
        #expect(shared.contains("Spacer(minLength: 4).layoutPriority(-1)"))
        #expect(shared.contains(".background {"))
        #expect(shared.contains(".focusable(false)"))
        #expect(shared.contains(".accessibilityHidden(true)"))
        #expect(!shared.contains("GeometryReader"))
        #expect(!shared.contains(".onTapGesture"))
    }

    @Test
    func quickMessagesRestoreTaskSnapshotsAndDiscardCancelledOrWrongTaskResponsesOnBothClients() throws {
        let desktop = try source(named: "Conversation/Composer/MacComposerQuickMessages.swift")
        let mobileURL = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("ipad/Sources/PadComposer.swift")
        let mobile = try String(contentsOf: mobileURL, encoding: .utf8)
        #expect(desktop.contains("items = cache.items(for: next.scope)"))
        #expect(desktop.contains("generation == requestGeneration, identity == next"))
        #expect(desktop.contains("next.workerSessionID == nil || result.workerSessionId == next.workerSessionID"))
        #expect(desktop.contains("cache.remember(result.items, for: resolved)"))
        #expect(desktop.contains("try Task.checkCancellation()"))
        #expect(desktop.contains("cache.readRefreshing(scope: next.scope"))
        #expect(mobile.contains(".readRefreshing(scope: scope)"))
        #expect(mobile.contains(".items(for: scope)"))
        #expect(mobile.contains(".remember(result.items, for: resolvedScope)"))
        #expect(mobile.contains("!Task.isCancelled, quickMessageScope == scope"))
        #expect(mobile.contains("workerSessionID == nil || result.workerSessionId == workerSessionID"))
        for contents in [desktop, mobile] {
            #expect(!contents.contains("quickMessages = result.items"))
            #expect(!contents.contains("\n                quickMessages = ClientQuickMessage.defaults\n"))
            #expect(contents.contains("try await Task.sleep(for: .milliseconds(600))"))
            #expect(contents.contains("ClientQuickMessageDiagnostics.failure(error)"))
        }
        let backend = try source(named: "Backend/BackendClientInteractions.swift")
        #expect(backend.contains(".quickMessages(sessionId: sessionID)"))
        #expect(mobile.contains(".quickMessages(sessionId: routedID)"))
        // Both callers delegate response validation to the same session API.
        let api = try source(named: "../../../../packages/CorptieClientCore/Sources/CorptieClientCore/ClientSessionAPI.swift")
        let start = try #require(api.range(of: "public func quickMessages(sessionId:"))
        let end = try #require(api.range(of: "\n    }", range: start.upperBound..<api.endIndex))
        let quickMessages = api[start.upperBound..<end.lowerBound]
        #expect(quickMessages.contains("return try result.validated()"))
        #expect(!quickMessages.contains("items.count <= 6"))
        #expect(!backend.contains("items.count <= 6"))
    }

    @Test
    func experimentalDetailsRemainOpenWithoutToggleState() throws {
        let source = try source(named: "UnifiedConsoleView.swift")
        #expect(!source.contains("showsCardTaskDetails"))
        #expect(!source.contains("显示或隐藏 Task Info"))
        let switcher = try self.source(named: "Console/SessionPageHostSwitcher.swift")
        #expect(switcher.contains("SessionDetailPanel(session: inputs.session, railWidth: ConversationDetailWidgetMetrics.railWidth,"))
        #expect(source.contains("SessionCorptieTaskDetailCard(workerSessionId: task.id)"))
        #expect(source.contains(".mainSidebar(.console, configuration: sidebarConfiguration)"))
    }

    @Test
    func backgroundRefreshCannotChooseAnotherTaskAsDefault() throws {
        #expect(ConsoleSelectionRefreshPolicy.permitsAutomaticDefaultSelection(
            selectedWorkerSessionID: nil,
            selectedSessionID: nil
        ))
        #expect(!ConsoleSelectionRefreshPolicy.permitsAutomaticDefaultSelection(
            selectedWorkerSessionID: "task:current",
            selectedSessionID: nil
        ))
        #expect(!ConsoleSelectionRefreshPolicy.permitsAutomaticDefaultSelection(
            selectedWorkerSessionID: nil,
            selectedSessionID: "session:current"
        ))

        let source = try source(named: "UnifiedConsoleView.swift")
        #expect(!source.contains("recoverSelectionIfNeeded"))
        #expect(source.contains("projectID: target.projectID), parentWorkerSessionID: target.parentWorkerSessionId)"))
        #expect(source.contains("selectedWorkerSessionId = task.id"))
    }

    @Test
    func workingProjectTitleUsesTimeDrivenSeamlessGradientMotion() throws {
        #expect(ConsoleProjectOutlineMetrics.workingGradientFrameInterval == 1.0 / 24.0)
        #expect(ConsoleProjectFlowingGradientPolicy.progress(
            at: Date(timeIntervalSinceReferenceDate: 0)
        ) == 0)
        #expect(ConsoleProjectFlowingGradientPolicy.progress(
            at: Date(timeIntervalSinceReferenceDate: ConsoleProjectOutlineMetrics.workingGradientDuration / 2)
        ) == 0.5)

        let source = try source(named: "../../../../packages/CorptieConversation/Sources/CorptieConversation/ProjectActivity.swift")
        #expect(source.contains("TimelineView(.animation("))
        #expect(source.contains("gradient.add(flow, forKey: Key.flow)"))
        #expect(source.contains("masked.mask = textMask"))
        #expect(source.contains("accessibilityReduceMotion"))
        #expect(!source.contains("hasAdvancedGradient"))
    }

    @Test
    func consoleUsesCompactConsistentOuterAndColumnSpacing() throws {
        #expect(MainWindowPageLayoutMetrics.outerPadding == 6)
        #expect(MainWindowPageLayoutMetrics.columnSpacing == 6)
        #expect(MainWindowPageLayoutMetrics.cardCornerRadius == 10)
        #expect(MainWindowPageLayoutMetrics.cardShadowOpacity == 0.09)
        #expect(MainWindowPageLayoutMetrics.cardShadowRadius == 4)

        let source = try source(named: "UnifiedConsoleView.swift")
        #expect(!source.contains(".padding(.leading, MainWindowPageLayoutMetrics.outerPadding)"))
        #expect(!source.contains(".padding(.vertical, MainWindowPageLayoutMetrics.outerPadding)"))
        #expect(source.components(
            separatedBy: "HStack(spacing: MainWindowPageLayoutMetrics.columnSpacing)"
        ).count - 1 == 1)
        #expect(source.components(
            separatedBy: ".padding(MainWindowPageLayoutMetrics.outerPadding)"
        ).count - 1 == 2)
    }

    @Test
    func navigationControlsKeepNativeTrafficLightGeometryAndAccountRow() throws {
        let source = try source(named: "UnifiedConsoleView.swift")
        #expect(AppTab.console.extendsUnderTransparentTitlebar)
        let controls = try self.source(named: "MainSidebarController.swift")
        #expect(!source.contains("WorkbenchStyle.projectColumnColor"))
        #expect(!source.contains("consoleSidebarHeader"))
        #expect(source.contains("primary: AnyView(outlineCreationMenu)"))
        #expect(controls.contains("SidebarEditor(field: search"))
        #expect(controls.contains("project-outline-search-toggle"))
        #expect(controls.contains(".keyboardShortcut(\"f\", modifiers: .command)"))
        #expect(controls.contains("project-outline-search-close"))
        #expect(controls.contains("configuration?.loadsDeviceProjects"))
        #expect(controls.contains("if showsSearch {"))
        #expect(controls.contains("DesktopNotificationButton()"))
        #expect(!controls.contains("WorkbenchActionRow(openSearch:"))
        #expect(source.contains("ConsoleToolbarGlyph.plus"))
        #expect(!source.contains("WorkbenchCreateLabel("))
        #expect(controls.contains("configuration?.primary"))
        #expect(!controls.contains("configuration?.primary?.padding"))
        #expect(controls.contains("sidebar.controls.inset"))
        #expect(controls.contains("sidebar.controls.centerY"))
        #expect(controls.contains("style: .desktopWorkbench"))
        #expect(controls.contains("if let cancel"))
        #expect(!source.contains("var taskArchiveToggle:"))
        #expect(controls.contains("ConsoleToolbarGlyph.search"))
        #expect(controls.contains(".onTapGesture { search.window?.makeFirstResponder(search) }"))
        #expect(controls.contains(".frame(height: MainWindowLayoutMetrics.titlebarHeight)"))
        #expect(controls.contains("MainWindowPageLayoutMetrics.sidebarActionHeight"))
        #expect(controls.contains("SidebarMotion.search, value: showsSearch"))
        #expect(!controls.contains("isSearching"))
        #expect(MainWindowPageLayoutMetrics.headerRowHeight == 52)
        #expect(source.contains("Picker(L10n(\"排序方式\"), selection:"))
        #expect(source.contains("setWorkerArchiveVisible(!isShowingWorkerArchive)"))
        #expect(source.contains(".modifier(ConsoleTopEdgeEffectModifier())"))
        #expect(controls.contains(".platformProjectOutlineToolbarDensity(.titlebar)"))
        #expect(!controls.contains(".padding(.top, 2)"))
        #expect(!controls.contains("MainWindowLayoutMetrics.titlebarHeight + 10"))
        #expect(!controls.contains(".padding(.top, 3)"))
        #expect(PlatformProjectOutlineLayout.controlSize == 44)
        #expect(PlatformProjectOutlineLayout.controlSurfaceDiameter == 36)
        #expect(PlatformProjectOutlineLayout.symbolSize == 16)
        #expect(PlatformProjectOutlineLayout.toolbarHeight == 56)
        #expect(PlatformProjectOutlineLayout.minimumToolbarWidth == 276)
        #expect(PlatformProjectOutlineLayout.columnWidth == 312)
        #expect(PlatformProjectOutlineToolbarDensity.compact.controlSize == 36)
        #expect(PlatformProjectOutlineToolbarDensity.compact.controlSurfaceDiameter == 30)
        #expect(PlatformProjectOutlineToolbarDensity.compact.symbolSize == 14)
        #expect(!source.contains("ConsoleSidebarTitlebarControls("))
        let mobile = try self.source(named: "../../../../apps/ipad/Sources/PadProjectOutline.swift")
        #expect(mobile.contains("WorkbenchActionRow(openSearch:"))
        #expect(mobile.contains(".corptieIconMenuStyle()"))
        #expect(source.contains(".corptieIconMenuStyle()"))
    }

    @Test @MainActor
    func searchGlyphPreservesTheTitlebarTargetAndOpenLens() throws {
        let edge = PlatformProjectOutlineToolbarDensity.titlebar.controlSurfaceDiameter
        for scheme in [ColorScheme.light, .dark] {
            let renderer = ImageRenderer(content: ConsoleToolbarGlyph.search
                .environment(\.colorScheme, scheme))
            renderer.scale = 4
            let bitmap = NSBitmapImageRep(cgImage: try #require(renderer.cgImage))
            #expect(bitmap.pixelsWide == Int(edge * renderer.scale))
            #expect(bitmap.pixelsHigh == bitmap.pixelsWide)
            func alpha(_ x: CGFloat, _ y: CGFloat) throws -> CGFloat {
                let center = edge / 2
                let color = bitmap.colorAt(x: Int((center + x) * renderer.scale),
                                           y: Int((center + y) * renderer.scale))
                return try #require(color).alphaComponent
            }
            // Lens centre, left stroke and handle in the 20-point canvas.
            #expect(try alpha(-1, -1) == 0)
            #expect(try alpha(-6, 0) > 0.9)
            let handle = try max(alpha(4, 4), alpha(4, -4))
            #expect(handle > 0.9)
        }
    }

    @Test @MainActor
    func consoleHeaderKeepsIdentityAndActionsInPlaceDuringSearch() async throws {
        _ = NSApplication.shared
        let console = UnifiedConsoleView().sidebarConfiguration
        var query = ""
        var submissions = 0
        let configuration = MainSidebarConfiguration(
            placeholder: console.placeholder, identifier: console.identifier,
            text: Binding(get: { query }, set: { query = $0 }), submit: { submissions += 1 },
            primary: console.primary, tools: console.tools, searchLabel: console.searchLabel)
        let slot = NSView()
        let host = NSHostingView(rootView: MainSidebarFrame(tab: .console,
            configuration: configuration, search: NSTextField(), slot: slot)
            .environment(\.accessibilityEnabled, true))
        host.sizingOptions = []
        let height: CGFloat = 520
        let window = NSWindow(contentRect: .init(x: -10000, y: -10000, width: 540, height: height),
                              styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        window.orderBack(nil)
        defer { window.contentView = nil; window.close() }

        func descendants(_ view: NSView) -> [NSView] { [view] + view.subviews.flatMap(descendants) }
        var searchButton: NSObject?
        var cancelButton: NSObject?
        let tabIDs = AppTab.allCases.map(\.navigationAccessibilityIdentifier)
        func collectSwiftUIFrames(_ node: NSObject, into frames: inout [String: NSRect]) {
            if node.responds(to: #selector(NSAccessibilityProtocol.accessibilityIdentifier)),
               let id = node.value(forKey: "accessibilityIdentifier") as? String,
               id.hasPrefix("project-outline-") || id == "outline-notifications" || tabIDs.contains(id),
               let frame = (node as AnyObject).accessibilityFrame?() {
                if id == "project-outline-search-toggle" { searchButton = node }
                if id == "project-outline-search-close" { cancelButton = node }
                if id == "project-outline-devices" { #expect(frames[id] == nil) }
                frames[id] = frame
                return
            }
            guard node.responds(to: #selector(NSAccessibilityProtocol.accessibilityChildren)) else { return }
            for child in node.value(forKey: "accessibilityChildren") as? [NSObject] ?? [] {
                collectSwiftUIFrames(child, into: &frames)
            }
        }

        let cases: [(CGFloat, NSAppearance.Name)] = [
            (MainWindowMinimumSizePolicy.projectColumnMinimumWidth, .aqua),
            (MainWindowMinimumSizePolicy.projectColumnDefaultWidth, .darkAqua),
            (540, .aqua)
        ]
        var restingFrames: [String: NSRect] = [:]
        for (width, appearance) in cases {
            window.appearance = NSAppearance(named: appearance)
            window.setContentSize(.init(width: width, height: height))
            host.layoutSubtreeIfNeeded()
            _ = host.accessibilityChildrenInNavigationOrder()
            try await Task.sleep(for: .milliseconds(60))
            let views = descendants(host)
            // The toggle belongs to the fixed window heading, not the moving sidebar.
            #expect(!views.compactMap { $0 as? NSButton }.contains {
                $0.accessibilityIdentifier() == "project-outline-collapse"
                    || $0.accessibilityIdentifier() == "main-window.sidebar"
            })
            var frames: [String: NSRect] = [:]
            collectSwiftUIFrames(host, into: &frames)
            #expect(frames["project-outline-collapse"] == nil)
            let editor = views.compactMap { $0 as? NSTextField }.first(where: \.isEditable)
            #expect(editor == nil)
            let row = window.convertToScreen(host.convert(host.bounds, to: nil))
            let account = try #require(frames["project-outline-account"])
            let devices = try #require(frames["project-outline-devices"])
            let bell = try #require(frames["outline-notifications"])
            let search = try #require(frames["project-outline-search-toggle"])
            let options = try #require(frames["project-outline-view"])
            let create = try #require(frames["project-outline-create"])
            #expect(abs(slot.bounds.width - width) < 1)
            #expect(abs(height - slot.bounds.height - 90) < 1)
            #expect(abs(account.minX - row.minX - 14) < 1)
            #expect(account.width >= 32 && account.maxX <= bell.minX)
            #expect(abs(row.maxY - account.midY - 59) < 1)
            #expect(abs(devices.minY - row.minY - MainWindowNavigationRail.bottomInset) < 1)
            #expect(abs(devices.width - 46) < 1 && abs(devices.height - 46) < 1)
            #expect(devices.maxX <= row.maxX - 13)
            var trailing = row.minX
            for id in tabIDs {
                let tab = try #require(frames[id])
                #expect(tab.minX >= trailing && tab.width >= 32)
                #expect(abs(tab.midY - devices.midY) < 1)
                trailing = tab.maxX
            }
            #expect(devices.minX - trailing >= 10)
            restingFrames = frames
            #expect(search.maxX <= options.minX && bell.maxX <= create.minX)
            #expect(abs(search.midX - bell.midX) < 1)
            #expect(abs(options.midX - create.midX) < 1)
            #expect(abs(row.maxX - create.midX - 32) < 1)
            for action in [search, options] {
                #expect(abs(row.maxY - action.midY - MainSidebar.shared.controls.centerY) < 1)
                #expect(action.minY >= account.maxY && action.height <= 28)
            }
            for action in [bell, create] {
                #expect(abs(action.midY - account.midY) < 1)
                #expect(action.width >= 40 && action.height >= 44)
            }
        }

        let listHeight = slot.bounds.height
        let button = try #require(searchButton)
        let pressed = (button as AnyObject).accessibilityPerformPress?()
        #expect(pressed == true)
        try await Task.sleep(for: .milliseconds(220))
        host.layoutSubtreeIfNeeded()
        let fields = descendants(host).compactMap { $0 as? NSTextField }
        let editor = try #require(fields.first { $0.isEditable })
        #expect(abs(listHeight - slot.bounds.height - 40) < 1)
        var expandedFrames: [String: NSRect] = [:]
        collectSwiftUIFrames(host, into: &expandedFrames)
        for (id, frame) in restingFrames {
            #expect(expandedFrames[id] == frame, "Control moved or disappeared during search: \(id)")
        }
        #expect(expandedFrames["project-outline-search-close"] != nil)
        editor.stringValue = "侧栏"
        editor.delegate?.controlTextDidChange?(Notification(name: NSControl.textDidChangeNotification, object: editor))
        #expect(query == "侧栏")
        let submitted = editor.delegate?.control?(editor, textView: NSTextView(),
                                                  doCommandBy: #selector(NSResponder.insertNewline(_:)))
        #expect(submitted == true && submissions == 1)
        let handled = editor.delegate?.control?(editor, textView: NSTextView(),
                                                 doCommandBy: #selector(NSResponder.cancelOperation(_:)))
        #expect(handled == true)
        #expect(query.isEmpty)
        try await Task.sleep(for: .milliseconds(220))
        #expect(!descendants(host).contains { $0 === editor })
        #expect(slot.bounds.height == listHeight)

        var restoredFrames: [String: NSRect] = [:]
        collectSwiftUIFrames(host, into: &restoredFrames)
        #expect(restoredFrames == restingFrames)
        let toggle = try #require(searchButton)
        let reopened = (toggle as AnyObject).accessibilityPerformPress?()
        #expect(reopened == true)
        try await Task.sleep(for: .milliseconds(220))
        #expect(descendants(host).contains { $0 === editor })
        var reopenedFrames: [String: NSRect] = [:]
        collectSwiftUIFrames(host, into: &reopenedFrames)
        let cancel = try #require(cancelButton)
        let cancelled = (cancel as AnyObject).accessibilityPerformPress?()
        #expect(cancelled == true)
        try await Task.sleep(for: .milliseconds(220))
        #expect(!descendants(host).contains { $0 === editor })
        #expect(slot.bounds.height == listHeight)
    }

    @Test
    func conversationHeaderAccessorySharesTheTopRowHeight() throws {
        let split = try source(named: "ConsoleWindowSplitView.swift")
        #expect(split.contains("Header.self == EmptyView.self ? 0 : MainWindowPageLayoutMetrics.headerRowHeight"))
        #expect(split.contains("accessoryHeight: headerHeight"))
        // 72pt pinned a ~45pt header, leaving ~27pt of dead space below it.
        #expect(!split.contains("EmptyView.self ? 0 : 72"))
        #expect(MainWindowPageLayoutMetrics.headerRowHeight < 56)
    }

    @Test @MainActor
    func projectToolbarFitsNarrowSidebarWithoutShrinkingButtons() {
        let host = NSHostingView(rootView: PlatformProjectOutlineToolbar {
            ForEach(["arrow.up.arrow.down", "rectangle.3.group", "magnifyingglass", "archivebox"], id: \.self) { symbol in
                Button {} label: { PlatformProjectOutlineToolbarGlyph(symbol: symbol) }
                    .platformProjectOutlineToolbarControl()
            }
        } trailing: {
            Menu {} label: { PlatformProjectOutlineToolbarGlyph(symbol: "plus") }
                .platformProjectOutlineToolbarControl()
                .menuIndicator(.hidden)
        })
        for width in [276.0, 312.0, 420.0] {
            host.frame = NSRect(x: 0, y: 0, width: width, height: PlatformProjectOutlineLayout.toolbarHeight)
            host.layoutSubtreeIfNeeded()
            #expect(host.fittingSize.height == PlatformProjectOutlineLayout.toolbarHeight)
            #expect(host.fittingSize.width <= width)
        }
    }

    @Test @MainActor
    func flatProjectToolbarAlignsWithNativeTrafficLightsAtEverySidebarWidth() throws {
        let marker = NSView()
        let host = NSHostingView(rootView: VStack(spacing: 0) {
            PlatformProjectOutlineToolbar(density: .titlebar) {
                ForEach(["arrow.up.arrow.down", "rectangle.3.group", "magnifyingglass", "archivebox"], id: \.self) { symbol in
                    Button {} label: { PlatformProjectOutlineToolbarGlyph(symbol: symbol) }
                        .platformProjectOutlineToolbarControl()
                }
            } trailing: {
                Menu {} label: { PlatformProjectOutlineToolbarGlyph(symbol: "plus") }
                    .platformProjectOutlineToolbarControl()
                    .menuIndicator(.hidden)
            }
            .background(ProjectToolbarFrameProbe(view: marker))
            Spacer(minLength: 0)
        }.ignoresSafeArea(.container, edges: .top))
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 420, height: 300),
                              styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
                              backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.contentView = host
        defer { window.close() }
        let close = try #require(window.standardWindowButton(.closeButton))
        for width in [220.0, 312.0, 420.0] {
            window.setContentSize(NSSize(width: width, height: 300))
            host.layoutSubtreeIfNeeded()
            RunLoop.main.run(until: Date().addingTimeInterval(0.02))
            let toolbarFrame = marker.convert(marker.bounds, to: nil)
            let closeFrame = close.convert(close.bounds, to: nil)
            #expect(abs(toolbarFrame.midY - closeFrame.midY) < 0.5)
            #expect(toolbarFrame.height == 32)
            #expect(toolbarFrame.width <= width)
            func hasBackdrop(_ layer: CALayer) -> Bool {
                String(describing: type(of: layer)).contains("BackdropLayer")
                    || (layer.sublayers ?? []).contains(where: hasBackdrop)
            }
            if let layer = host.layer { #expect(!hasBackdrop(layer)) }
        }
    }

    @Test @MainActor
    func compactMacProjectToolbarFitsFiveControlsWithoutChangingIPadSizing() {
        let density = PlatformProjectOutlineToolbarDensity.compact
        let host = NSHostingView(rootView: PlatformProjectOutlineToolbar(density: density) {
            ForEach(["arrow.up.arrow.down", "rectangle.3.group", "magnifyingglass", "archivebox"], id: \.self) { symbol in
                Button {} label: { PlatformProjectOutlineToolbarGlyph(symbol: symbol) }
                    .platformProjectOutlineToolbarControl()
            }
        } trailing: {
            Menu {} label: { PlatformProjectOutlineToolbarGlyph(symbol: "plus") }
                .platformProjectOutlineToolbarControl()
                .menuIndicator(.hidden)
        })
        let expectedHeight = density.controlSize + density.verticalInset * 2
        for width in [220.0, 312.0, 420.0] {
            host.frame = NSRect(x: 0, y: 0, width: width, height: expectedHeight)
            host.layoutSubtreeIfNeeded()
            #expect(host.fittingSize.height == expectedHeight)
            #expect(host.fittingSize.width <= width)
        }
        #expect(PlatformProjectOutlineToolbarDensity.regular.controlSize == 44)
    }

    @Test
    func projectOutlineUsesNativeSidebarScrollerPlacement() throws {
        let source = try source(named: "Console/UnifiedConsoleOutline.swift")
        #expect(source.contains("ConsoleNativeOutline(groups:"))
        #expect(!source.contains(".background(ConsoleOverlayScroller())"))
        #expect(!source.contains("ConsoleOverlayScroller(placeOnLeadingEdge: true)"))
        #expect(!source.contains(".contentMargins(.leading"))
    }

    @Test
    func taskRowShowsAnAccessibleAlarmOnlyForPendingScheduledWakeProjection() throws {
        let host = try source(named: "Console/UnifiedConsoleWorkTaskList.swift")
        let taskRow = try source(named: "Console/ConsoleSessionRows.swift")

        #expect(host.contains("ConsoleTaskRowContent("))
        #expect(taskRow.contains("if session?.hasPendingScheduledWake == true || task?.hasPendingScheduledWake == true"))
        #expect(taskRow.contains("ConsoleScheduledWakeIcon(isActive: isActive)"))
        let icon = try source(named: "Console/ConsoleNavigationPolicies.swift")
        // The Mac wrapper keeps localization + tooltip; the animated body is shared with iPad.
        #expect(icon.contains("ScheduledWakeIcon(isActive: isActive, label: L10n(\"存在等待执行的计划任务\"))"))
        #expect(icon.contains(".help(L10n(\"存在等待执行的计划任务\"))"))
        let shared = try sharedSource(named: "ProjectOutlineParts.swift")
        let sharedStart = try #require(shared.range(of: "public struct ScheduledWakeIcon: View"))
        let sharedIcon = shared[sharedStart.lowerBound...]
        #expect(sharedIcon.contains("Image(systemName: \"alarm\")"))
        #expect(sharedIcon.contains("AngularGradient("))
        #expect(sharedIcon.contains("paused: !isVisible || !isActive"))
        #expect(sharedIcon.contains("if reduceMotion"))
        let cards = try self.source(named: "ConsoleCardWorkspace.swift")
        let cardLabel = try self.source(named: "ConsoleConversationCardLabel.swift")
        #expect(cards.contains("hasScheduledWake: task.hasPendingScheduledWake == true"))
        #expect(cardLabel.contains("if hasScheduledWake { ConsoleScheduledWakeIcon(isActive: isActive) }"))
    }

    @Test
    func messageComposerStaysVisuallyStableWhileSubmissionIsGuarded() throws {
        let source = try source(named: "Conversation/SessionConversationContent.swift")
            + source(named: "Conversation/Composer/MessageComposer.swift")
        let sessionComposerStart = try #require(source.range(of: "private var sessionComposer: some View"))
        let sessionComposerEnd = try #require(source.range(
            of: "    var body: some View",
            range: sessionComposerStart.upperBound..<source.endIndex
        ))
        let sessionComposer = source[sessionComposerStart.lowerBound..<sessionComposerEnd.lowerBound]
        let start = try #require(source.range(of: "struct MessageComposer: View"))
        let end = try #require(source.range(
            of: "enum ComposerInputLayout",
            range: start.upperBound..<source.endIndex
        ))
        let composer = source[start.lowerBound..<end.lowerBound]

        #expect(sessionComposer.contains("MessageComposer("))
        #expect(!sessionComposer.contains("else if !sessionIsReady"))
        #expect(!sessionComposer.contains("ReadOnlyComposer(\n                reason: composerUnavailableReason"))
        let layout = try self.source(named: "../../../../packages/CorptieConversation/Sources/CorptieConversation/SessionComposerLayout.swift")
        #expect(composer.contains("SessionComposerLayout {"))
        #expect(layout.contains("ConversationComposerChrome("))
        #expect(composer.contains("ComposerEditorSurface(sessionId: sessionId"))
        #expect(!composer.contains("ComposerStatusSurface("))
        #expect(composer.contains("ComposerUsageSurface(sessionID: sessionId"))
        let header = try self.source(named: "Conversation/ConversationHeader.swift")
        #expect(header.contains("ComposerStatusSurface(sessionID: selectedSession.id"))
        #expect(!header.contains("ComposerUsageSurface("))
        #expect(composer.contains("ComposerSendControl(disabled: !canSend, busy: sendingMessage || isImportingImages"))
        #expect(layout.contains("let disabled = self.disabled || busy"))
        #expect(composer.contains("!sendingMessage else"))
        #expect(!composer.contains(".opacity(!backendClient.selectedCanSendNow"))
        #expect(!composer.contains(".disabled(!isReady)"))
    }

    @Test
    func jumpToLatestFloatsAboveChecklistWithConditionalSpacingInBaseLiquidGlass() throws {
        let conversation = try source(named: "Conversation/SessionConversationContent.swift")
        let page = try source(named: "../../../../packages/CorptieConversation/Sources/CorptieConversation/SessionConversationPage.swift")
        #expect(page.contains(".overlay(alignment: jumpAlignment) { jump.padding(.bottom, actionsHeight) }"))
        #expect(page.contains(".platformGlassSurface(in: Circle(), interactive: true, variant: .regular)"))
        #expect(conversation.contains(".padding(.bottom, floatingJumpGap)"))
        #expect(conversation.contains("action: jumpToLatest"))
        #expect(conversation.contains("appKitScrollToBottomRevision &+= 1"))
    }

    @Test
    func bothClientsMountOnePageWithStableEditorAcrossSessionKinds() throws {
        let mac = try source(named: "Conversation/SessionConversationContent.swift")
        let mobile = try source(named: "../../../ipad/Sources/CorptieMobileApp.swift")
        let shared = try source(named: "../../../../packages/CorptieConversation/Sources/CorptieConversation/SessionConversationPage.swift")
        for entry in [mac, mobile] {
            #expect(entry.components(separatedBy: "SessionConversationPage").count == 2)
            #expect(entry.contains("} timeline: {"))
            #expect(entry.contains("} actions: {"))
            #expect(entry.contains("} editor: {"))
        }
        #expect(shared.contains("timeline(actionsHeight)"))
        #expect(shared.contains(".overlay(alignment: .bottom)"))
        #expect(shared.contains("            editor\n"))
        #expect(!shared.contains("sessionKind"))
        #expect(!mac.contains("centersAssistantComposer"))
        let console = try source(named: "UnifiedConsoleView.swift")
        #expect(!console.contains("legacySessionConversation"))
    }

    @Test
    func unavailableSessionShowsOneReasonWithNoInteractiveRecovery() throws {
        let source = try source(named: "Conversation/SessionConversationContent.swift")
            + source(named: "Conversation/ConversationEmptyStates.swift")
        let noticeStart = try #require(source.range(of: "struct SessionNotReadyComposerNotice: View"))
        let noticeEnd = try #require(source.range(
            of: "struct ReadOnlyComposer: View",
            range: noticeStart.upperBound..<source.endIndex
        ))
        let notice = source[noticeStart.lowerBound..<noticeEnd.lowerBound]

        #expect(source.contains("sessionReadinessNotice"))
        #expect(source.contains("session.readiness == .notReady"))
        #expect(source.contains("let reason = session.notReadyReason"))
        #expect(notice.contains("SessionPreparationNotice"))
        #expect(notice.contains("fallbackReason"))
        #expect(notice.contains("reason.presentationMessage"))
        #expect(!notice.contains("Button("))
        #expect(!notice.contains("Restart Session"))
        #expect(!notice.contains("shouldOfferRestartRecovery"))
        #expect(!notice.contains("commandState"))
    }

    @Test
    func messageComposerOffersKeyboardAccessibleOneTurnMentions() throws {
        #expect(ComposerMentionMenuMetrics.width == 360)
        #expect(ComposerMentionMenuMetrics.height(candidateCount: 0) == 180)
        #expect(ComposerMentionMenuMetrics.height(candidateCount: 1) == 180)
        #expect(ComposerMentionMenuMetrics.height(candidateCount: 10) == 326)

        let source = try source(named: "Conversation/Composer/MessageComposer.swift")
            + source(named: "Conversation/Composer/ComposerMenus.swift")
            + source(named: "Conversation/Composer/ComposerNativeInput.swift")
        let start = try #require(source.range(of: "struct MessageComposer: View"))
        let end = try #require(source.range(
            of: "enum ComposerInputLayout",
            range: start.upperBound..<source.endIndex
        ))
        let composer = source[start.lowerBound..<end.lowerBound]

        #expect(source.contains("Mention a Project or Session"))
        let search = try self.source(named: "Conversation/Composer/ComposerMentionSearch.swift")
        let editor = try self.source(named: "Conversation/Composer/ComposerEditorSurface.swift")
        #expect(search.contains("ComposerMentionCatalog.Project("))
        #expect(search.contains("ComposerMentionCatalog.Session("))
        #expect(composer.contains("mentions: submittedMentions"))
        #expect(!composer.contains("Button(action: beginMention)"))
        #expect(source.contains("onMentionCommand?(.move(1))"))
        #expect(source.contains("onMentionCommand?(.select)"))
        #expect(source.contains("onMentionCommand?(.dismiss)"))
        #expect(source.contains("LazyVStack(spacing: 2)"))
        #expect(composer.contains(".conversationCard("))
        #expect(editor.contains("anchor: mentions.anchorPoint"))
        #expect(editor.contains("mentions.anchorPoint = $0"))
        #expect(source.contains("layoutManager.boundingRect("))
        #expect(editor.contains("above: true"))
        #expect(editor.contains(".conversationCard(isPresented: $presentation.isPresented"))
        #expect(source.contains("ScrollViewReader { proxy in"))
        #expect(source.contains("proxy.scrollTo(search.matches[index].id, anchor: .center)"))
        #expect(source.contains(".accessibilityAddTraits(isSelected ? .isSelected : [])"))
        #expect(!composer.contains(".offset(x: 8, y:"))
    }

    @Test
    func projectRailAndTaskToolbarExposeTheCorrectCreationFlows() throws {
        let unifiedSource = try source(named: "UnifiedConsoleView.swift")

        #expect(unifiedSource.contains("outlineCreationMenu"))
        #expect(unifiedSource.contains("Button(action: createFromOutline)"))
        #expect(unifiedSource.contains("switch creationFocus"))
        #expect(unifiedSource.contains("beginBotChat(roleID)"))
        #expect(unifiedSource.contains("chatSpace: selectedCategory == .assistant"))
        #expect(unifiedSource.contains("deviceProjects.allowsCreation(in: id)"))
        #expect(unifiedSource.contains("UnifiedConversationCreateView(draft: draft)"))
        #expect(unifiedSource.contains("ProjectCreateView()"))
        #expect(unifiedSource.contains("presentTaskCreation(for: project.id)"))
        #expect(unifiedSource.contains("struct HoverRevealHeaderAction<Header: View>: View"))
        #expect(unifiedSource.contains(".opacity(isHovering || isFocused ? 1 : 0)"))
        #expect(unifiedSource.contains(".focused($isFocused)"))
        #expect(unifiedSource.contains(".onHover { isHovering = $0 }"))
        #expect(unifiedSource.contains(".accessibilityLabel(L10n(\"新建会话\"))"))
        #expect(unifiedSource.contains("createChat: { beginCreation(.resolve(session: backendClient.selectedSession, projectID: nil, chatSpace: true)) }"))
        #expect(unifiedSource.contains("Create Task in %@"))
        #expect(!unifiedSource.contains(".overlay(alignment: .bottomTrailing)"))
        #expect(unifiedSource.contains("FloatingCreationButtonGlassModifier"))
        #expect(!unifiedSource.contains("Completed Tasks remain available until archived."))

        let createSource = try source(named: "CorptieTaskCreateView.swift")
        #expect(createSource.contains("Text(L10n(\"新建会话\"))"))
        // Creation derives the initial title from the request or the generated fields.
        #expect(createSource.contains("generatedTitle = fields[\"title\"]"))
        #expect(createSource.contains("generatedTitle.isEmpty ? \"新任务_\" + creationId.prefix(6) : generatedTitle"))
        #expect(createSource.contains("title: requestTitle"))
        let composer = try source(named: "UnifiedConversationCreateView.swift")
        #expect(composer.contains("initialTitle: draftState.submission?.initialTitle"))
        #expect(composer.contains("DesktopProjectPicker(draft: draftState, projectTitle:"))
        #expect(createSource.contains("Picker(L10n(\"Project\"), selection: $selectedProjectId)"))
        #expect(createSource.contains("initialProjectId: String? = nil"))
        #expect(!createSource.contains("新建工作项"))
        #expect(!createSource.contains("工作项标题"))
        #expect(!unifiedSource.contains("outlineGroupEmptyRow(L10n(\"No Tasks\"))"))
    }

    @Test func projectRoleSummaryCountsOnlyAdditionalContributors() {
        #expect(projectRoleSummary(first: "分配 BOT", count: 0) == "分配 BOT")
        #expect(projectRoleSummary(first: "长者", count: 1) == "长者")
        #expect(projectRoleSummary(first: "长者", count: 3) == "长者 +2")
    }

    @Test
    func projectCreationRequiresAnAgentAndDoesNotOfferATargetDate() throws {
        let createSource = try source(named: "WorkCreateView.swift")

        #expect(createSource.contains("ProjectGitCreationFields(source: gitSource, state: $gitState, compact: true)"))
        #expect(createSource.contains("DirectoryPathLabel(path)"))
        #expect(createSource.contains("if directory.includesLocal && remoteHost == nil && showAdvanced"))
        #expect(createSource.contains(".disabled(!canCreate)"))
        #expect(createSource.contains("!isCreating && (usesDefaultName || EntityNamePolicy.isValid(name)) && !contributorRoleIds.isEmpty"))
        #expect(createSource.contains("&& workspaceSupportsExecution && gitState.isReady(for: gitSource)"))
        #expect(createSource.contains("guard canCreate, let route, let remotePath else { return }"))
        #expect(createSource.contains("guard canCreate else { return }"))
        #expect(createSource.contains("guard canCreate else { return false }"))
        #expect(createSource.contains("contributorAgentIds: contributorRoleIds.sorted()"))
        #expect(createSource.contains("请至少选择一个 Contributor BOT"))
        #expect(createSource.contains("Button(L10n(\"选择头像\"))"))
        #expect(createSource.contains("avatarPath: avatarSourcePath"))
        #expect(!createSource.contains("targetDate"))
        #expect(!createSource.contains("DatePicker("))
        #expect(!createSource.contains("工作类型"))
        #expect(!createSource.contains("requestProfile"))

        let resourcesSource = try source(named: "WorkResourcesEditor.swift")
        #expect(resourcesSource.contains("case .success(let registration) where registration.gitCapability == \"ready\":"))
        #expect(resourcesSource.contains("if let owner = client.projects.first(where:"))
        #expect(resourcesSource.contains("$0.workspaceId == registration.workspace.workspaceId && $0.id != editingProjectId"))
        #expect(resourcesSource.contains("该普通文件夹已属于项目"))

        let detailSource = try source(named: "WorkDetailView.swift")
        #expect(detailSource.contains("client.setProjectAvatar"))
        #expect(detailSource.contains("client.clearProjectAvatar"))
        #expect(!detailSource.contains("hasTargetDate"))
        #expect(!detailSource.contains("targetDate:"))
        #expect(!detailSource.contains("DatePicker("))
        #expect(!detailSource.contains("设置目标日期"))
        #expect(!detailSource.contains("工作类型"))
        #expect(!detailSource.contains("profile: profile"))

        let consoleSource = try source(named: "Console/ConsoleWorkRail.swift")
        #expect(consoleSource.contains("avatarPath: project.avatarPath"))
        #expect(consoleSource.contains("ObjectiveAvatarView("))
        #expect(consoleSource.contains("objectiveID: project.id"))
    }

    @Test
    func combinedSessionAndTaskDetailUsesOneOuterScrollContainer() throws {
        let source = try source(named: "Console/SessionDetailPanel.swift")
        let cardStart = try #require(source.range(of: "private var sessionCard: some View"))
        let detailStart = try #require(source.range(of: "private var sessionDetailContent:", range: cardStart.upperBound..<source.endIndex))
        let combined = source[cardStart.lowerBound..<detailStart.lowerBound]

        #expect(combined.contains("ConversationDetailDashboard {"))
        #expect(!combined.contains("link.badge.plus"))
        #expect(!combined.contains("ScrollView {"))
        #expect(!source.contains("Text(session.title)"))
        #expect(source.contains("embedsInParentScroll: true"))
        #expect(source.contains("if detailKind == .taskDetail, let workerSessionId = session.workerSessionId"))
        #expect(!source.contains("会话恢复边界"))
        #expect(!source.contains("Provider 会话恢复限制"))
    }

    @Test
    func taskInformationDoesNotRepeatSessionWorkspaceOrShowLegacyGoal() throws {
        let source = try source(named: "WorkTasks/CorptieTaskDetailView.swift")
        let detailStart = try #require(source.range(of: "private var detailContent: some View"))
        let detailEnd = try #require(source.range(
            of: "private var detailHeader: some View",
            range: detailStart.upperBound..<source.endIndex
        ))
        let detail = source[detailStart.lowerBound..<detailEnd.lowerBound]

        #expect(!detail.contains("title: L10n(\"Goal\")"))
        #expect(!detail.contains("text: task.goal"))
        #expect(!detail.contains("overviewSection"))
        #expect(!source.contains("private var workspaceName: String?"))

        let definitionPosition = try #require(detail.range(of: "ConversationTaskInformationCard("))
        let resourcesPosition = try #require(detail.range(of: "ArtifactSectionView(projectId: task.projectId, workerSessionId: task.id)"))
        #expect(definitionPosition.lowerBound < resourcesPosition.lowerBound)
        #expect(detail.contains("worktreeSection.modifier(ConversationDetailModuleSurface())"))
        #expect(detail.contains("memorySection.modifier(ConversationDetailModuleSurface())"))
        #expect(!detail.contains("Divider()"))
        #expect(detail.contains("ConversationTaskInformationCard(summary: task.conversationDetailSummary"))
        #expect(!detail.contains("ConversationDetailModuleCard(title: L10n(\"Task 定义\")"))
        #expect(!source.contains("private var taskDefinitionSection: some View"))
        #expect(source.contains("private var executionAndWorkspaceSection: some View"))
        #expect(source.contains("private var taskResourcesSection: some View"))
    }

    @Test
    func detailRailCompactsEmptySectionsAndSharesReferencePresentation() throws {
        let taskSource = try source(named: "WorkTasks/CorptieTaskDetailView.swift")
        let sessionSource = try source(named: "Console/SessionDetailPanel.swift")
        let artifactSource = try source(named: "ArtifactViews.swift")
        let styleSource = try source(named: "DetailRailStyles.swift")
        let warRoomSource = try source(named: "WarRoomView.swift")
        let conversationHeaderSource = try source(named: "Conversation/ConversationHeader.swift")

        #expect(taskSource.contains("ConversationTaskInformationCard(summary: task.conversationDetailSummary"))
        #expect(!taskSource.contains("verification: task.verificationCriteria"))
        #expect(!taskSource.contains("verificationTitle:"))
        #expect(!taskSource.contains("text.isEmpty ? L10n(\"No Content\")"))
        #expect(!taskSource.contains("Text(L10n(\"暂无记忆\"))"))

        #expect(sessionSource.contains("ConversationDetailModuleCard(title: L10n(\"引用内容\"), systemImage: \"link\", headerActions:"))
        #expect(!sessionSource.contains("detailSection(title: \"执行状态\""))
        #expect(sessionSource.contains("context: ClientDetailContext(sessionKind: session.resolvedSessionKind.rawValue"))
        #expect(artifactSource.contains("workerSessionId == nil ? L10n(\"Artifacts\") : L10n(\"Artifact 引用\")"))
        #expect(!sessionSource.contains("添加文件、网页或 Corptie 对象，作为这个会话的持续上下文。"))
        #expect(!artifactSource.contains("Text(L10n(\"No private Artifacts are referenced.\"))"))

        #expect(sessionSource.contains("ConversationDetailHeaderIcon(systemName: \"plus\")"))
        #expect(sessionSource.contains(".detailRailReferenceRowStyle()"))
        #expect(artifactSource.contains("ConversationInspectorSection(title: workerSessionId == nil"))
        #expect(artifactSource.contains("ConversationDetailHeaderIcon(systemName: \"plus\")"))
        #expect(artifactSource.contains(".detailRailReferenceRowStyle()"))
        #expect(styleSource.contains("cornerRadius: 8, style: .continuous"))

        let detailCardStart = try #require(warRoomSource.range(of: "private var taskDetailCard: some View"))
        let detailCardEnd = try #require(warRoomSource.range(
            of: "// MARK: - Sidebar",
            range: detailCardStart.upperBound..<warRoomSource.endIndex
        ))
        let detailCard = warRoomSource[detailCardStart.lowerBound..<detailCardEnd.lowerBound]
        #expect(conversationHeaderSource.contains("GlassEffectContainer(spacing: 6) { headerControlRow }"))
        #expect(detailCard.contains(".modifier(ConversationDetailCardSurface())"))
        #expect(!detailCard.contains(".shadow("))
        #expect(!detailCard.contains("Material"))
        #expect(!detailCard.contains(".overlay"))
    }

    @Test
    func memoryHitUsesTheSharedFullRowDisclosure() throws {
        let source = try source(named: "MemoryManagementView.swift")
        #expect(source.contains("ConversationDetailDisclosure(isExpanded: $isExpanded"))
        #expect(source.contains("Label(L10n(\"Memory Hit\")"))
    }

    @Test
    func providerSwitchLivesInComposerPicker() throws {
        let detail = try source(named: "Console/SessionDetailPanel.swift")
        let composer = try source(named: "Conversation/Composer/ComposerMenus.swift")
        let picker = try source(named: "Conversation/Composer/ComposerProviderModelPicker.swift")
        #expect(!detail.contains("ConversationDetailProviderCard("))
        #expect(!detail.contains("switchProvider(session:"))
        let creation = try source(named: "UnifiedConversationCreateView.swift")
        #expect(composer.contains("ComposerProviderModelPicker(context: .session"))
        let mobileCreation = try source(named: "../../../ipad/Sources/PadConversationCreationPage.swift")
        for entrance in [creation, mobileCreation] {
            #expect(entrance.contains("ConversationCreationComposer("))
            #expect(entrance.contains("ConversationCreationEditor {"))
            #expect(entrance.contains("ConversationCreationDestination("))
        }
        #expect(picker.contains("backend.switchComposerProvider(session:"))
        let mobile = try source(named: "../../../ipad/Sources/PadComposer.swift")
        #expect(picker.contains("ConversationModelPicker(search:"))
        #expect(mobile.contains("ConversationModelPicker(search:"))
        #expect(mobile.contains("adapter.select(.provider, provider)"))
        for name in ["PadConversationInspector", "PadInspectorResources"] {
            let inspector = try source(named: "../../../ipad/Sources/\(name).swift")
            #expect(!inspector.contains("ConversationDetailProviderCard("))
            #expect(!inspector.contains("PadDetailConfigurationAdapter("))
            #expect(!inspector.contains("providerManagementID"))
        }
    }

    @Test
    func navigationRemovesClassicAndMigratesItsSavedPreference() throws {
        #expect(ConsoleNavigationMode.allCases == [.projectOutline, .sessionList, .taskCards])
        #expect(ConsoleNavigationMode.resolved("projectRail") == .projectOutline)
        #expect(ConsoleNavigationMode.resolved("projectOutline") == .projectOutline)
        #expect(ConsoleNavigationMode.resolved("unknown") == .projectOutline)

        let source = try source(named: "UnifiedConsoleView.swift")
        #expect(source.contains("console.navigationCard.navigationMode"))
        #expect(!source.contains("if navigationMode == .projectRail"))
        #expect(source.contains("unifiedProjectOutlineSidebar"))
        #expect(source.contains("projectOutlineList"))
        #expect(source.contains("outlineChatHeader"))
        #expect(source.contains("ForEach(assistantSessionRows)"))
        #expect(source.contains("ConsoleOutlineExpansionPreferences"))
        #expect(source.contains("outlineExpansionPreferences.isProjectExpanded"))
        #expect(source.contains("projectChatRow(row)"))
        #expect(source.contains("hierarchyTaskRow(task"))
        #expect(!source.contains("navigationModeOption(.projectRail"))
        #expect(source.contains("navigationModeOption(.projectOutline, title: \"分组\")"))
        #expect(source.contains("navigationModeOption(.taskCards, title: \"卡片 · 实验\")"))
        #expect(source.contains(".corptieIconMenuStyle()"))
        #expect(!source.contains(".overlay(alignment: .bottomLeading)"))
        #expect(source.contains(".accessibilityValue(navigationMode.accessibilityValue +"))
    }

    @Test @MainActor
    func groupedOutlineExpansionSurvivesViewRecreation() throws {
        let suite = "UnifiedConsoleControlSurfaceTests.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }

        let preferences = ConsoleOutlineExpansionPreferences(defaults: defaults)
        #expect(preferences.expandedProjectIDs.isEmpty)
        #expect(preferences.isAssistantCollapsed)
        preferences.setProjectExpanded(true, projectID: "project:a")
        preferences.setProjectExpanded(true, projectID: "project:b")
        preferences.setAssistantExpanded(true)
        let bot = BotChatKey(roleID: "review").outlineID
        preferences.saveCollapsedBots([bot, "other-category"])

        let restored = ConsoleOutlineExpansionPreferences(defaults: defaults)
        #expect(restored.loadCollapsedBots() == [bot])
        restored.saveCollapsedBots([])
        #expect(restored.expandedProjectIDs == ["project:a", "project:b"])
        #expect(!restored.isAssistantCollapsed)
        #expect(!restored.expandedProjectIDs.contains("project:new"))

        restored.toggleProject(projectID: "project:a")
        restored.removeProject("project:b")
        restored.toggleAssistant()

        let updated = ConsoleOutlineExpansionPreferences(defaults: defaults)
        #expect(updated.expandedProjectIDs.isEmpty)
        #expect(updated.isAssistantCollapsed)
        #expect(updated.loadCollapsedBots().isEmpty)
    }

    @Test
    func projectOutlineUsesNativeSidebarDisclosureWithoutCustomAnimationLayout() throws {
        let source = try source(named: "UnifiedConsoleView.swift")
        let surface = try self.source(named: "../../../../packages/CorptieConversation/Sources/CorptieConversation/ProjectDiscussionButton.swift")
        #expect(!surface.contains("Color.primary.opacity(0.065)"))
        #expect(surface.contains(".modifier(ConversationContentSurface(cornerRadius: 8, isPanel: true, role: .project))"))
        #expect(source.contains("outlineGroupEmptyRow"))
        #expect(source.contains(".consoleOutlineRowSurface(isSelected:"))
        #expect(source.contains("leadingInset: 8"))
        let rowSurface = try self.source(named: "Console/ConsoleNavigationPolicies.swift")
        #expect(rowSurface.contains(".padding(.trailing, cardHandlesFeedback ? 0 : 4)"))
        #expect(source.contains("hierarchyTaskRow(task, showsHoverFeedback: false, nativeDisclosure: !isShowingWorkerArchive, projectName:"))
        #expect(!source.contains("outlineChildSelectionBackground"))
        #expect(source.contains("ConsoleNativeOutline(groups: { navigationOutlineGroups }, presentation:"))
        #expect(source.contains("let groups = nativeOutlineGroups"))
        #expect(source.contains("guard navigationMode == .sessionList else { return groups }"))
        #expect(source.contains("outline.animator()"))
        #expect(source.contains("target.expandItem(node)"))
        #expect(source.contains("target.collapseItem(node)"))
        #expect(!source.contains("ConsoleProjectOutlineDisclosureStyle"))
        #expect(!source.contains("ConsoleDisclosureRevealLayout"))
        #expect(!source.contains("ConsoleProjectOutlineRows"))
        #expect(!source.contains("consoleProjectOutlineGroupCard"))
        #expect(source.contains("outlineFullyExpandedProjectIDs.remove(projectID)"))
    }

    @Test
    func flatSessionListSharesTheOutlineRowSurfaceInsteadOfPaintingItsOwnHighlight() throws {
        let flat = try source(named: "Console/ConsoleFlatSessionList.swift")
        let outline = try source(named: "Console/UnifiedConsoleOutline.swift")
        #expect(flat.contains("projectOutlineList"))
        #expect(!flat.contains(".consoleOutlineRowSurface("))
        #expect(outline.contains("ConsoleSidebarSessionRow(row: row,"))
        #expect(outline.contains("ConsoleNativeOutline(groups:"))
        #expect(outline.contains("ConsoleChatSection.group("))
        #expect(outline.contains(".modifier(ConsoleSessionCardSurface(isSelected: selected))"))
        #expect(!flat.contains(".consoleHoverFeedback(isSelected:"))
        #expect(!flat.contains("horizontalInset: 0"))

        let policies = try source(named: "Console/ConsoleNavigationPolicies.swift")
        #expect(policies.contains("leadingInset: 8"))
        #expect(policies.contains("var fixesHeightToNativeRow = true"))
    }

    @Test
    func workingProjectTitleFlowsThroughCALayerWithoutASwiftUIAnimation() throws {
        #expect(ConsoleProjectOutlineMetrics.workingGradientDuration == 2.6)

        let host = try source(named: "UnifiedConsoleView.swift")
        let source = try source(named: "../../../../packages/CorptieConversation/Sources/CorptieConversation/ProjectActivity.swift")
        #expect(source.contains("public struct ConsoleProjectTitle: View"))
        #expect(source.contains("@Environment(\\.accessibilityReduceMotion)"))
        #expect(source.contains("private struct ConsoleFlowingGradientProjectTitle: View"))
        #expect(source.contains("animates: !accessibilityReduceMotion"))
        // The flow must be compositor-side. A SwiftUI repeating animation never
        // stops and re-layouts the whole window on every display cycle.
        #expect(!source.contains("repeatForever"))
        #expect(!source.contains("flowingTitle(progress:"))
        #expect(!source.contains("Timer.publish"))
        #expect(!source.contains("hasAdvancedGradient"))
        #expect(!source.contains("ConsoleBreathingProjectTitle"))
        #expect(!source.contains("workingPulseMinimumOpacity"))
        #expect(source.contains(".cyan, .blue, .purple, .pink, .orange"))
        #expect(source.contains(".accessibilityLabel(title)"))
        // Reduce Motion / inactive pages keep the calm colour-only treatment.
        #expect(source.contains(".foregroundStyle(staticGradient)"))
        #expect(source.contains("ProjectTitleFlowLayer(title: title, fontSize: fontSize, weight: weight)"))
        #expect(source.contains("CABasicAnimation(keyPath: \"transform.translation.x\")"))
        #expect(source.contains("flow.repeatCount = .infinity"))
        #expect(source.contains("gradient.removeAnimation(forKey: Key.flow)"))
        #expect(source.contains("masked.speed = 0"))
        #expect(host.contains("isWorking: processingProjectIDs.contains(project.id)"))
        #expect(host.contains("typealias ConsoleProjectTitle = CorptieConversation.ConsoleProjectTitle"))
    }

    @Test
    func projectOutlineKeepsContextMenusOnTheirNativeListRows() throws {
        let source = try source(named: "UnifiedConsoleView.swift")
        let outlineStart = try #require(source.range(of: "var projectOutlineList: some View"))
        let outlineEnd = try #require(source.range(
            of: "func outlineChatHeader",
            range: outlineStart.lowerBound..<source.endIndex
        ))
        let outline = source[outlineStart.lowerBound..<outlineEnd.lowerBound]

        #expect(outline.contains("hierarchyTaskRow(task, showsHoverFeedback: false, nativeDisclosure: !isShowingWorkerArchive, projectName: navigationMode == .sessionList"))
        let taskRows = try self.source(named: "Console/UnifiedConsoleWorkTaskList.swift")
        #expect(taskRows.contains("taskRow(task, showsHoverFeedback: showsHoverFeedback, projectName: projectName)"))
        #expect(taskRows.contains("rowView.contextMenu {"))
        #expect(taskRows.contains("taskContextMenuContent(for: task, session: session)"))
        #expect(!outline.contains("projectChatRow(row)"))
        #expect(!outline.contains("Start Project Chat"))
        #expect(outline.contains("ConsoleSidebarSessionRow(row: row"))
        #expect(outline.contains("sessionContextMenuContent(for: session, isRenaming: isRenaming)"))
        #expect(outline.contains("projectContextMenuContent(for: project)"))
        #expect(!source.contains("projectOutlineContextMenu(for project: Project)"))
        #expect(!source.contains("ConsoleProjectOutlineContextTarget"))
        #expect(!source.contains("ConsoleRightClickMenuHitTarget"))
        #expect(outline.contains("ConsoleNativeOutline(groups:"))
        #expect(outline.contains("nativeOutlineGroups"))
        #expect(outline.contains("expansionChanged:"))
        #expect(!outline.contains("Section(isExpanded:"))
    }

    @Test
    func chatCardCreatesOnlyAssistantChat() throws {
        let console = try source(named: "UnifiedConsoleView.swift")
        #expect(console.contains("createChat: { beginCreation(.resolve(session: backendClient.selectedSession, projectID: nil, chatSpace: true)) }"))
        let creation = try source(named: "UnifiedConversationCreateView.swift")
        #expect(creation.contains("let targetProject = chatSpace ? nil : (projectID ?? session?.projectId)"))
        #expect(!console.contains("NewSessionCreationSheet()"))

        let sheet = try source(named: "NewChatPickerSheet.swift")
        #expect(sheet.contains("let fixedKind: NewSessionKind?"))
        #expect(sheet.contains("fixedKind: NewSessionKind? = nil"))
        #expect(sheet.contains("if fixedKind == nil, fixedAgent == nil, fixedProject == nil"))
        #expect(sheet.contains("fixedKind ?? .assistantChat"))
    }

    @Test
    func projectChatHasAnIndependentSelectableOutlineRow() throws {
        let outline = try source(named: "Console/UnifiedConsoleOutline.swift")
        #expect(outline.contains("rows.insert(.projectChat(project), at: 0)"))
        #expect(outline.contains("ConsoleProjectChatRowContent(isActive: sidebarState.isSelected"))
        #expect(outline.contains("isSelected: selectionController.presentationSessionID == session.id"))
        #expect(outline.contains("guard let current = projectChatSession(for: project.id) else { return }"))
        #expect(outline.contains("openProjectChat(for: project, session: current)"))
        #expect(outline.contains(".accessibilityValue(L10n(\"Session Not Ready\"))"))
    }


    @Test
    func selectedProjectUsesADiscordStyleEdgePill() throws {
        let source = try source(named: "Console/ConsoleWorkRail.swift")
        let iconStart = try #require(source.range(of: "private func consoleRailIcon("))
        let iconEnd = try #require(source.range(
            of: "private func projectInitials",
            range: iconStart.lowerBound..<source.endIndex
        ))
        let icon = source[iconStart.lowerBound..<iconEnd.lowerBound]

        #expect(icon.contains(".overlay(alignment: .leading)"))
        #expect(icon.contains("Capsule()"))
        #expect(icon.contains("isSelected || hasUnread"))
        #expect(icon.contains("isSelected ? Color.accentColor.opacity(0.78) : Color.green"))
        #expect(icon.contains("width: isSelected ? 4 : 8"))
        #expect(icon.contains("height: isSelected ? 24 : 8"))
        #expect(icon.contains(".padding(.leading, 2)"))
        #expect(!source.contains("CurvedSidebarLinkHighlight"))
        #expect(!source.contains("ConnectedProjectBodyShape"))
    }

    @Test
    func projectRailAggregatesUnreadSessionsByOwner() throws {
        let source = try source(named: "Console/ConsoleSessionRows.swift")
        let rail = try self.source(named: "Console/ConsoleWorkRail.swift")
        let host = try self.source(named: "UnifiedConsoleView.swift")

        #expect(source.contains("struct ProjectRailUnreadSummary: Equatable"))
        #expect(source.contains("session.resolvedSessionKind == .assistantChat"))
        #expect(source.contains("projectIDs.insert(projectID)"))
        #expect(source.contains("session.archived != true"))
        #expect(rail.contains("unreadSummary.hasUnreadAssistantSessions"))
        #expect(rail.contains("unreadSummary.projectIDs.contains(project.id)"))
        #expect(!host.contains("ConsoleProjectRail("))
        #expect(host.contains("unifiedProjectOutlineSidebar"))
        #expect(host.contains("let unreadSummary = sessionIndexStore.projectUnreadSummary"))
    }

    @Test
    func expandedProjectHidesItsAggregateUnreadIndicator() throws {
        let source = try source(named: "Console/ConsoleNavigationPolicies.swift")
        let headerStart = try #require(source.range(of: "struct ConsoleProjectOutlineHeader: View"))
        let headerEnd = try #require(source.range(
            of: "enum ConsoleTaskSelectionPolicy",
            range: headerStart.upperBound..<source.endIndex
        ))
        let header = source[headerStart.lowerBound..<headerEnd.lowerBound]

        #expect(header.contains("ConsoleGroupStatusIndicators(isExpanded: isExpanded, isProcessing: isWorking,"))
        #expect(source.contains("if !isExpanded && (isProcessing || hasUnread) {"))
        #expect(source.contains("UnreadSessionDot(label: L10n(\"Unread Session\"), color: .blue)"))
    }

    @Test
    func selectedProjectDoesNotRestyleItsAvatar() throws {
        let source = try source(named: "Console/ConsoleWorkRail.swift")
        let iconStart = try #require(source.range(of: "private func consoleRailIcon("))
        let iconEnd = try #require(source.range(
            of: "private func projectInitials",
            range: iconStart.lowerBound..<source.endIndex
        ))
        let icon = source[iconStart.lowerBound..<iconEnd.lowerBound]
        let avatarEnd = try #require(icon.range(of: ".foregroundStyle(Color.primary)"))
        let avatar = icon[icon.startIndex..<avatarEnd.lowerBound]

        #expect(avatar.contains("Circle()"))
        #expect(avatar.contains(".fill(Color(nsColor: .controlBackgroundColor))"))
        #expect(!avatar.contains("isSelected ? Color.clear"))
        #expect(!avatar.contains("Color.accentColor"))
    }

    @Test
    func projectRailScrollsWithoutIndicatorsAndKeepsSelectionVisible() throws {
        let source = try source(named: "Console/ConsoleWorkRail.swift")

        #expect(source.contains("ScrollView(.vertical)"))
        #expect(source.contains(".background(ConsoleOverlayScroller(placeOnLeadingEdge: true))"))
        #expect(source.contains("private var projectRailScrollMask: some View"))
        #expect(source.contains("proxy.scrollTo(selectedProjectId, anchor: .center)"))
        #expect(source.contains(".padding(.vertical, 10)"))
        #expect(!source.contains("ProjectRailItemFramePreferenceKey"))
    }

    @Test
    func selectedTaskUsesACompactInsetLowRadiusBackground() throws {
        let row = try source(named: "Console/ConsoleSessionRows.swift")
        let host = try source(named: "Console/UnifiedConsoleWorkTaskList.swift")

        #expect(host.contains("ConsoleTaskRowContent("))
        #expect(row.contains(".consoleHoverFeedback(enabled: showsHoverFeedback, isSelected: isSelected)"))
        let surface = try source(named: "Console/ConsoleNavigationPolicies.swift")
        #expect(surface.contains("RoundedRectangle(cornerRadius: 5, style: .continuous)"))
        #expect(surface.contains("(isSelected || (isEnabled && isHovering)) ? 0.055 : 0"))
        #expect(!row.contains(".controlBackgroundColor"))
        #expect(!row.contains(".listRowBackground("))
        #expect(!row.contains("RoundedRectangle(cornerRadius: 10"))
    }

    @Test
    func taskRowsSeparateLastMessageTimeFromActivityAndKeepStartupOutOfTaskState() throws {
        let row = try source(named: "Console/ConsoleSessionRows.swift")

        #expect(row.contains("ConsoleSessionListItem(showsHoverFeedback: showsHoverFeedback, title: task.title"))
        let start = try #require(row.range(of: "struct ConsoleSessionListItem:"))
        let end = try #require(row.range(of: "private struct ConsoleSessionTime:"))
        let item = row[start.lowerBound..<end.lowerBound]
        #expect(item.contains("Text(title)"))
        #expect(item.contains(".truncationMode(.tail)"))
        #expect(item.contains("session?.lastMessageAt"))
        #expect(!item.contains("updatedAt"))
        #expect(item.contains("TaskActivityIndicator.sessionList(activity: activity"))
        #expect(item.contains(".accessibilityValue(Text(status))"))
        #expect(!item.contains("Text(status)\n"))
        #expect(item.contains("Text(verbatim: preview)"))
        #expect(item.contains("if !hasProjectHeader, let id"))
        #expect(item.contains("SessionRoleAvatar(identity: identity"))
        #expect(!item.contains("SessionTitleIdentityIcons("))
        #expect(!item.contains("SessionProviderIcon("))
        #expect(!item.contains("CorptieBrandAssets.appIcon"))
        #expect(!row.contains("ViewThatFits(in: .horizontal)"))
        #expect(!row.contains("L10n(\"Not started\")"))
        #expect(!row.contains("Text(session == nil"))
        #expect(!row.contains("Text(task.lifecycleState)"))
    }

    @Test
    func projectChatUsesTheSameTwoLineVisualContractAsTaskRows() throws {
        let host = try source(named: "Console/UnifiedConsoleWorkTaskList.swift")
        let row = try source(named: "Console/ConsoleSessionRows.swift")

        #expect(host.contains("ConsoleProjectChatRowContent("))
        #expect(!host.contains("sessionRow(row, subtitle: L10n(\"Project discussion\"))"))
        #expect(row.contains("ConsoleObservedSessionItem(row: row, title: row.session.title"))
        #expect(row.contains("inProjectOutline: inProjectOutline, title: title ?? row.listTitle"))
        #expect(row.contains("ConsoleSessionListItem(showsHoverFeedback: showsHoverFeedback,"))
        #expect(row.contains("if let projectName"))
        #expect(ConsoleSessionItemLayout.projectDiscussion.height == ConsoleSessionItemLayout.groupedTask.height)
        #expect(row.contains(".lineLimit(1)"))
        #expect(row.contains(".consoleHoverFeedback(enabled: showsHoverFeedback, isSelected: isSelected)"))
        #expect(row.contains("menuContent(session, $isRenaming)"))
    }

    @Test
    func chatSessionRowsUseTheSameCompactMetricsAsTaskRows() throws {
        let source = try source(named: "Console/ConsoleSessionRows.swift")
        let host = try self.source(named: "UnifiedConsoleView.swift")
        let rowStart = try #require(source.range(of: "struct ConsoleSessionRow<MenuContent: View>: View"))
        let rowEnd = try #require(source.range(
            of: "func sessionMatchingPendingSelection(",
            range: rowStart.lowerBound..<source.endIndex
        ))
        let row = source[rowStart.lowerBound..<rowEnd.lowerBound]

        #expect(host.contains("return ConsoleSessionRow("))
        let chatEnd = try #require(row.range(of: "struct ConsoleProjectChatRowContent:"))
        let chat = row[..<chatEnd.lowerBound]
        #expect(chat.contains("ConsoleObservedSessionItem(row: row,"))
        #expect(chat.contains("title: session.title"))
        let observed = try #require(row.range(of: "struct ConsoleObservedSessionItem:"))
        #expect(row[observed.upperBound...].contains("ConsoleSessionListItem(showsHoverFeedback: showsHoverFeedback,"))
        #expect(row.contains("if let projectName"))
        #expect(row.contains(".frame(height: inCard ? nil : layout.height)"))
        #expect(ConsoleSessionItemLayout.chat.height == ConsoleSessionItemLayout.compact.height)
        #expect(row.contains("if isUnread { UnreadSessionDot(label: L10n(\"Unread Session\"), color: .blue)"))
        let shared = try sharedSource(named: "ProjectOutlineParts.swift")
        #expect(shared.contains("UnreadSessionDot(label: unreadLabel)"))
        #expect(shared.contains(".frame(width: ProjectOutlineMetrics.unreadDotDiameter, height: ProjectOutlineMetrics.unreadDotDiameter)"))
        #expect(ProjectOutlineMetrics.unreadDotDiameter == 8)
        #expect(!row.contains("SessionBranchLabel(path:"))
        #expect(row.contains("case .idle: L10n(\"已完成\")"))
        #expect(ConsoleSessionItemLayout.chat.height == 44)
        #expect(ConsoleSessionItemLayout.listedTask.height == ConsoleSessionItemLayout.chat.height)
        #expect(!row.contains("CompactSessionRow("))
    }

    @Test
    func taskRowsExposeUnreadStateFromTheirBoundSession() throws {
        let host = try source(named: "Console/UnifiedConsoleWorkTaskList.swift")
        let row = try source(named: "Console/ConsoleSessionRows.swift")

        #expect(host.contains("isUnread: session.map(isSessionUnread) ?? false"))
        #expect(row.contains("if isUnread { UnreadSessionDot(label: L10n(\"Unread Session\"), color: .blue)"))
        let shared = try sharedSource(named: "ProjectOutlineParts.swift")
        #expect(shared.contains("if isUnread"))
        #expect(shared.contains("UnreadSessionDot(label: unreadLabel)"))
        #expect(shared.contains(".accessibilityLabel(label)"))
    }

    @Test
    func pendingSessionMessageAreaDoesNotAddAnEmptyStateCard() throws {
        let source = try source(named: "UnifiedConsoleView.swift")
        let pendingStart = try #require(source.range(of: "private var unselectedConversation: some View"))
        let pendingEnd = try #require(source.range(
            of: "} else {\n            ContentUnavailableView(",
            range: pendingStart.lowerBound..<source.endIndex
        ))
        let pendingState = source[pendingStart.lowerBound..<pendingEnd.lowerBound]

        #expect(pendingState.contains("Session is not ready. Try again shortly."))
        #expect(!pendingState.contains(".background(.regularMaterial"))
        #expect(!pendingState.contains("RoundedRectangle(cornerRadius: 12"))
    }

    private func source(named name: String) throws -> String {
        let testsURL = URL(fileURLWithPath: #filePath)
        let packageRoot = testsURL
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let sourceRoot = packageRoot.appendingPathComponent("Sources/CopetsMac")
        let primary = try String(contentsOf: sourceRoot.appendingPathComponent(name), encoding: .utf8)
        guard name == "UnifiedConsoleView.swift" else { return primary }
        let consoleRoot = sourceRoot.appendingPathComponent("Console")
        let companions = try FileManager.default.contentsOfDirectory(atPath: consoleRoot.path)
            .filter { $0.hasSuffix(".swift") }
            .sorted()
            .map { try String(contentsOf: consoleRoot.appendingPathComponent($0), encoding: .utf8) }
        return ([primary] + companions).joined(separator: "\n")
    }

    private func sharedSource(named name: String) throws -> String {
        let packageRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        return try String(
            contentsOf: packageRoot.appendingPathComponent(
                "../../packages/CorptieConversation/Sources/CorptieConversation/\(name)"),
            encoding: .utf8
        )
    }
}

private struct ProjectToolbarFrameProbe: NSViewRepresentable {
    let view: NSView
    func makeNSView(context: Context) -> NSView { view }
    func updateNSView(_ nsView: NSView, context: Context) {}
}
