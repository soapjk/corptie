#if os(macOS)
import AppKit
import CorptieClientCore
import SwiftUI
import Testing
@testable import CorptieConversation

// The window tests share AppKit's event loop and first responder handling.
@Suite(.serialized)
@MainActor
struct CorptieControlStyleTests {
    @Test func deletionExplainsHowToHandleQueuedMessagesWithoutOfferingToStopARun() {
        let code = "MESSAGE_QUEUE_PENDING"
        let reason = taskSessionCleanupReason(code)
        #expect(reason.contains("消息队列") || reason.contains("Message queue"))
        #expect(reason.contains("取消") || reason.contains("cancel"))
        #expect(reason != taskSessionCleanupReason("SESSION_BUSY"))
        #expect(!TaskDeletionOptionVisibility(blockerCodes: [code], childCount: 0).hasContent)
        #expect(!TaskDeletionConfirmationPolicy.isCodeRisk(code))
    }

    @Test func failedDeletionPointsToReviewInsteadOfWaitingForBusyResources() {
        let reason = taskSessionCleanupReason("DELETE_FAILED")
        #expect(reason.contains("会话列表") || reason.contains("session list"))
        #expect(reason != taskSessionCleanupReason("RESOURCE_BUSY"))
    }

    @Test func deletionOptionsOnlyAppearForVisibleControlsOrCascadeNotice() {
        for codes in [[], ["TASK_DELETE_SCOPE_INVALID"], ["WORKTREE_LOCKED", "MAIN_WORKTREE"]] {
            #expect(!TaskDeletionOptionVisibility(blockerCodes: codes, childCount: 0).hasContent)
        }
        let children = TaskDeletionOptionVisibility(blockerCodes: [], childCount: 2)
        #expect(children.hasContent && children.childCount == 2)
        #expect(!children.stopRunning)

        let running = TaskDeletionOptionVisibility(blockerCodes: ["SESSION_BUSY"], childCount: 0)
        #expect(running.hasContent && running.stopRunning)
        #expect(!TaskDeletionOptionVisibility(blockerCodes: ["SHARED_WITH_ACTIVE_TASK"], childCount: 0).hasContent)
        for code in ["START_IN_PROGRESS", "ACTIVE_WORKTREE_INTEGRATION_JOB"] {
            let options = TaskDeletionOptionVisibility(blockerCodes: [code], childCount: 0)
            #expect(options.hasContent && !options.stopRunning)
            #expect(options.cancelStartup == (code == "START_IN_PROGRESS"))
            #expect(options.cancelIntegration == (code == "ACTIVE_WORKTREE_INTEGRATION_JOB"))
        }
    }

    @Test func destructiveRowUsesRedInkWithoutAnInnerButtonSurface() throws {
        for scheme in [ColorScheme.light, .dark] {
            let row = Button(role: .destructive, action: {}) {
                Rectangle().frame(width: 12, height: 12)
            }
            .corptieFormRow()
            .frame(width: 240)
            .environment(\.colorScheme, scheme)
            let renderer = ImageRenderer(content: row)
            renderer.scale = 1
            let image = NSBitmapImageRep(cgImage: try #require(renderer.cgImage))
            let y = image.pixelsHigh / 2
            let ink = try #require(image.colorAt(x: 6, y: y)?.usingColorSpace(.sRGB))
            #expect(ink.redComponent > ink.greenComponent && ink.redComponent > ink.blueComponent)
            for x in [14, 120, 236] {
                let pixel = try #require(image.colorAt(x: x, y: y))
                #expect(pixel.alphaComponent == 0)
            }
        }
    }

    @Test func actionRowsOwnBlankSpaceWithoutActivatingNeighboursOrDisabledActions() throws {
        _ = NSApplication.shared
        var actions: [String] = []
        let rows = VStack(spacing: 12) {
            Button("Retry") { actions.append("retry") }.buttonStyle(.corptieActionRow)
            Button("Delete", role: .destructive) { actions.append("delete") }.corptieFormRow()
            Button("Disabled") { actions.append("disabled") }.corptieFormRow().disabled(true)
        }.frame(width: 320)
        let host = NSHostingView(rootView: rows)
        let size = host.fittingSize
        let window = NSWindow(contentRect: NSRect(origin: NSPoint(x: -10000, y: -10000), size: size),
                              styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        window.orderBack(nil)
        defer { window.contentView = nil; window.close() }
        host.layoutSubtreeIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(0.03))

        let rowHeight = (size.height - 24) / 3
        func click(_ x: CGFloat, _ y: CGFloat) throws {
            let point = NSPoint(x: x, y: y)
            try sendMouse(.leftMouseDown, to: window, at: point)
            try sendMouse(.leftMouseUp, to: window, at: point)
            RunLoop.main.run(until: Date().addingTimeInterval(0.01))
        }
        try click(316, size.height - rowHeight / 2)
        try click(5, size.height / 2)
        try click(316, size.height / 2)
        try click(316, rowHeight + 6)
        try click(316, rowHeight / 2)
        #expect(actions == ["retry", "delete", "delete"])
    }

    @Test func clearAllHasACircularSurfaceAndVisibleBroomInBothAppearances() throws {
        for scheme in [ColorScheme.light, .dark] {
            let renderer = ImageRenderer(content: ClearAllButton {}.environment(\.colorScheme, scheme))
            renderer.scale = 2
            let bitmap = NSBitmapImageRep(cgImage: try #require(renderer.cgImage))
            try #require(bitmap.pixelsWide == 56 && bitmap.pixelsHigh == 56)
            #expect(bitmap.colorAt(x: 4, y: 4)?.alphaComponent == 0)
            let surface = try #require(bitmap.colorAt(x: 4, y: 28))
            #expect(surface.alphaComponent > 0 && surface.alphaComponent < 0.3)
            // The diagonal handle is above the centre, to the right.
            let handle = try #require(bitmap.colorAt(x: 36, y: 19)?.usingColorSpace(.sRGB))
            #expect(handle.alphaComponent > 0.75)
            #expect(scheme == .light ? handle.redComponent < 0.3 : handle.redComponent > 0.7)
        }
    }

    @Test func smallAttributeKeepsItsFillInsideTheLargerTouchTarget() throws {
        let button = Button {} label: { Color.clear.frame(width: 60, height: 24) }
            .buttonStyle(.corptieAttribute(minimumHitSize: 44))
            .controlSize(.small)
        let renderer = ImageRenderer(content: button)
        renderer.scale = 1
        let bitmap = NSBitmapImageRep(cgImage: try #require(renderer.cgImage))
        #expect(bitmap.pixelsHigh == 44)
        for y in [2, 41] {
            let edge = try #require(bitmap.colorAt(x: bitmap.pixelsWide / 2, y: y))
            #expect(edge.alphaComponent < 0.05)
        }
        for y in [9, 34] {
            let fill = try #require(bitmap.colorAt(x: bitmap.pixelsWide / 2, y: y))
            #expect(fill.alphaComponent > 0.99)
        }
    }

    @Test func embeddedAndInlineStylesKeepExistingHitFrames() throws {
        for side: CGFloat in [22, 28, 44] {
            let button = Button {} label: {
                Image(systemName: "plus").frame(width: side, height: side).contentShape(Rectangle())
            }
            for scheme in [ColorScheme.light, .dark] {
                for disabled in [false, true] {
                    let expected = CGSize(width: side, height: side)
                    let embedded = button.buttonStyle(.corptieEmbedded)
                        .disabled(disabled).environment(\.colorScheme, scheme)
                    let inline = button.buttonStyle(.corptieInline)
                        .disabled(disabled).environment(\.colorScheme, scheme)
                    let project = button.buttonStyle(ProjectPickerButtonStyle(active: true))
                        .disabled(disabled).environment(\.colorScheme, scheme)
                    let embeddedImage = try #require(ImageRenderer(content: embedded).nsImage)
                    let inlineImage = try #require(ImageRenderer(content: inline).nsImage)
                    let projectImage = try #require(ImageRenderer(content: project).nsImage)
                    #expect(embeddedImage.size == expected)
                    #expect(inlineImage.size == expected)
                    #expect(projectImage.size == expected)
                }
            }
        }
    }

    @Test func projectPickerAndListRowsShareSelectionFeedbackWithoutSharingLayout() throws {
        let button = Button {} label: { Color.clear.frame(width: 40, height: 28) }
        func background(_ style: some ButtonStyle) throws -> NSBitmapImageRep {
            let renderer = ImageRenderer(content: button.buttonStyle(style).frame(width: 120, alignment: .leading))
            renderer.scale = 1
            return NSBitmapImageRep(cgImage: try #require(renderer.cgImage))
        }
        func opacity(_ image: NSBitmapImageRep, at x: Int) throws -> CGFloat {
            try #require(image.colorAt(x: x, y: 14)).alphaComponent
        }

        let row = try background(CorptieInlineButtonStyle.corptieRow(selected: true))
        let picker = try background(ProjectPickerButtonStyle(active: true))
        let idle = try background(CorptieInlineButtonStyle.corptieRow)
        let fill = try opacity(row, at: 20)
        #expect(fill > 0)
        #expect(try opacity(picker, at: 20) == fill)
        #expect(try opacity(idle, at: 20) == 0)
        // Only the list row should extend the selection across the available width.
        #expect(try opacity(row, at: 100) == fill)
        #expect(try opacity(picker, at: 100) == 0)
    }

    @Test func raisedButtonsHaveAnEvenFillAllTheWayToTheEdge() throws {
        for scheme in [ColorScheme.light, .dark] {
            for style in [CorptieButtonStyle.corptieAction, .corptiePrimary, .corptieAttribute,
                          .corptieEmbedded, .corptieDestructive] {
                let button = Button {} label: { Color.clear.frame(width: 48, height: 24) }
                    .buttonStyle(style)
                    .environment(\.colorScheme, scheme)
                let renderer = ImageRenderer(content: button)
                renderer.scale = 2
                let bitmap = NSBitmapImageRep(cgImage: try #require(renderer.cgImage))
                let y = bitmap.pixelsHigh / 2
                func sample(_ x: Int) throws -> NSColor {
                    try #require(bitmap.colorAt(x: x, y: y)?.usingColorSpace(.sRGB))
                }
                let center = try sample(bitmap.pixelsWide / 2)
                #expect(center.alphaComponent > 0.99)
                for x in [0, bitmap.pixelsWide - 1] {
                    let edge = try sample(x)
                    #expect(abs(edge.redComponent - center.redComponent) < 0.02)
                    #expect(abs(edge.greenComponent - center.greenComponent) < 0.02)
                    #expect(abs(edge.blueComponent - center.blueComponent) < 0.02)
                }
            }
        }
    }

    @Test func emphasisAndDisabledFeedbackChangePixelsWithoutMovingTheLabel() throws {
        for scheme in [ColorScheme.light, .dark] {
            func render(_ style: CorptieButtonStyle, disabled: Bool = false) throws -> NSImage {
                let view = Button("保存") {}.buttonStyle(style).disabled(disabled)
                    .environment(\.colorScheme, scheme)
                return try #require(ImageRenderer(content: view).nsImage)
            }
            let main = try render(.corptiePrimary)
            let primaryPixels = try #require(main.tiffRepresentation)
            let secondary = try render(.corptieAction)
            let disabled = try render(.corptiePrimary, disabled: true)
            let destructive = try render(.corptieDestructive)
            for image in [secondary, disabled, destructive] {
                #expect(image.size == main.size)
                let pixels = try #require(image.tiffRepresentation)
                #expect(pixels != primaryPixels)
            }
        }
    }

    @Test func jumpToLatestFeedbackStaysInsideItsCircle() throws {
        let appearances: [(CGFloat, ColorScheme)] = [
            (ConversationJumpToLatestButton.standardDiameter, .light), (36, .dark)
        ]
        for (diameter, scheme) in appearances {
            var jumps = 0
            let button = ConversationJumpToLatestButton(diameter: diameter, label: "Jump", unread: true) { jumps += 1 }
                // Isolate the button's own feedback from system glass reflections.
                .environment(\.solidConversationChrome, true)
            try checkFeedback(button, size: NSSize(width: diameter, height: diameter), scheme: scheme)
            #expect(jumps == 1)
        }
    }

    @Test func composerFeedbackPreservesFilledCirclesAndCapsules() throws {
        let edge = ComposerShellMetrics.actionHitEdge
        let size = NSSize(width: edge, height: edge)
        var sent = 0, stopped = 0, opened = 0
        let send = ComposerSendControl(disabled: false, busy: false, expandedHitArea: true) { sent += 1 }
        let stop = ComposerStopControl(disabled: false, stopping: false) { stopped += 1 }
        let pill = Button { opened += 1 } label: {
            Text("清单").frame(width: 96, height: 26)
                .background(Color.primary.opacity(0.4), in: Capsule())
        }.buttonStyle(.corptieShaped)
        try checkFeedback(send, size: size, scheme: .light)
        try checkFeedback(stop, size: size, scheme: .dark)
        try checkFeedback(pill, size: NSSize(width: 96, height: 26), scheme: .light)
        #expect(sent == 1 && stopped == 1 && opened == 1)
    }

    @Test(arguments: [ColorScheme.light, .dark])
    func voiceChipKeepsOneBackgroundWhenEitherButtonIsPressed(_ scheme: ColorScheme) async throws {
        _ = NSApplication.shared
        let draft = ComposerVoiceDraft()
        let clip = try #require(ClientVoiceClip(pcm16: Data(count: 24_000), model: "fixture"))
        draft.restore([await ComposerVoiceDraft.Entry.prepare(clip)])
        let chip = HStack { ComposerVoiceChips(draft: draft) }
            .background(scheme == .light ? Color.white : Color.black)
            .environment(\.colorScheme, scheme)
        let host = NSHostingView(rootView: chip)
        let window = NSWindow(contentRect: NSRect(origin: NSPoint(x: -10000, y: -10000), size: host.fittingSize),
                              styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        window.orderBack(nil)
        defer { draft.cancel(); window.contentView = nil; window.close() }
        for x in [host.bounds.midX, host.bounds.maxX - 17] {
            try sendMouse(.leftMouseDown, to: window, at: CGPoint(x: x, y: host.bounds.midY))
            try await Task.sleep(for: .milliseconds(60))
            let bitmap = try #require(host.bitmapImageRepForCachingDisplay(in: host.bounds))
            host.cacheDisplay(in: host.bounds, to: bitmap)
            let scale = CGFloat(bitmap.pixelsWide) / host.bounds.width
            // Sample the empty band above the waveform and the remove glyph.
            let y = Int(9 * scale)
            let preview = try #require(bitmap.colorAt(x: bitmap.pixelsWide / 2, y: y))
            let remove = try #require(bitmap.colorAt(x: Int((host.bounds.maxX - 17) * scale), y: y))
            #expect(preview == remove)
            try sendMouse(.leftMouseUp, to: window, at: CGPoint(x: -10, y: -10))
        }
    }

    @Test func linksAndCardsChangeContentWithoutPaintingASecondBackground() throws {
        for style in [CorptieInlineButtonStyle.corptieLink, .corptieContainer] {
            let button = Button {} label: {
                Color.primary.frame(width: 12, height: 12)
                    .frame(width: 96, height: 28).contentShape(Rectangle())
            }.buttonStyle(style)
            try checkFeedback(button, size: NSSize(width: 96, height: 28), scheme: .light, contentOnly: true)
        }
    }

    private func checkFeedback(_ control: some View, size: NSSize, scheme: ColorScheme,
                               contentOnly: Bool = false) throws {
        _ = NSApplication.shared
        let button = control.background(scheme == .light ? Color.white : Color.black)
            .environment(\.colorScheme, scheme)
        let host = NSHostingView(rootView: button)
        #expect(host.fittingSize == size)
        let window = NSWindow(contentRect: NSRect(origin: NSPoint(x: -10000, y: -10000), size: size),
                              styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        window.orderBack(nil)
        defer { window.contentView = nil; window.close() }

        func samples() throws -> [CGFloat] {
            RunLoop.main.run(until: Date().addingTimeInterval(0.03))
            host.layoutSubtreeIfNeeded()
            let image = try #require(host.bitmapImageRepForCachingDisplay(in: host.bounds))
            host.cacheDisplay(in: host.bounds, to: image)
            let scale = CGFloat(image.pixelsWide) / size.width
            let edge = Int(2 * scale)
            let right = image.pixelsWide - 1 - edge, bottom = image.pixelsHigh - 1 - edge
            let midY = image.pixelsHigh / 2
            // The corners sit inside a generic 5pt rounded rect but outside the true surface.
            var points = [(edge, edge), (edge, bottom), (right, edge), (right, bottom), (Int(4 * scale), midY)]
            if contentOnly { points.append((image.pixelsWide / 2, midY)) }
            return try points.map { x, y in
                let pixel = try #require(image.colorAt(x: x, y: y)?.usingColorSpace(.sRGB))
                return pixel.redComponent + pixel.greenComponent + pixel.blueComponent
            }
        }

        let center = NSPoint(x: size.width / 2, y: size.height / 2)
        let idle = try samples()
        try sendMouse(.leftMouseDown, to: window, at: center)
        let pressed = try samples()
        try sendMouse(.leftMouseUp, to: window, at: center)
        let released = try samples()
        for index in idle.indices.dropLast() {
            #expect(abs(pressed[index] - idle[index]) < 0.01)
            #expect(abs(released[index] - idle[index]) < 0.01)
        }
        let interior = idle.count - 1
        #expect(abs(idle[interior] - idle[0]) > 0.03)
        #expect(abs(pressed[interior] - idle[interior]) > 0.03)
    }

    private func sendMouse(_ type: NSEvent.EventType, to window: NSWindow, at point: NSPoint) throws {
        let event = try #require(NSEvent.mouseEvent(with: type, location: point, modifierFlags: [],
            timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
            context: nil, eventNumber: 0, clickCount: 1, pressure: type == .leftMouseDown ? 1 : 0))
        window.sendEvent(event)
    }

    // Exercise the native editor without activating the test process over the user's window.
    private final class InputTestWindow: NSWindow {
        override var isKeyWindow: Bool { true }
    }

    private func inputWindow(_ content: some View, width: CGFloat) async throws -> NSWindow {
        _ = NSApplication.shared
        let host = NSHostingView(rootView: content.frame(width: width).padding(14))
        let window = InputTestWindow(contentRect: NSRect(origin: NSPoint(x: -10000, y: -10000), size: host.fittingSize),
                                     styleMask: .titled, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        window.orderBack(nil)
        host.layoutSubtreeIfNeeded()
        try await Task.sleep(for: .milliseconds(50))
        window.makeFirstResponder(nil)
        try await Task.sleep(for: .milliseconds(30))
        #expect(!(window.firstResponder is NSTextView))
        return window
    }

    private func clickInput(_ window: NSWindow, x: CGFloat, y: CGFloat) async throws {
        let location = NSPoint(x: 14 + x, y: 14 + y)
        try sendMouse(.leftMouseDown, to: window, at: location)
        try sendMouse(.leftMouseUp, to: window, at: location)
        try await Task.sleep(for: .milliseconds(60))
    }

    @Test func answerFieldPaddingFocusesTheRightQuestionWithoutChangingTheChoice() async throws {
        let json = """
        {"schemaVersion":1,"isBlocking":true,"questions":[
          {"id":"name","header":"","question":"Name?","isOther":false,"isSecret":false,"required":false},
          {"id":"route","header":"","question":"Route?","isOther":true,"isSecret":false,
           "selectionMode":"single","options":[{"label":"A","description":""}]}
        ]}
        """
        let request = try JSONDecoder().decode(ConversationUserInput.self, from: Data(json.utf8))
        // The bottom 80 points are one target, including the icon, title and blank corners.
        let cases = [(width: 240.0, point: NSPoint(x: 2, y: 15), chooseFirst: false),
                     (width: 240.0, point: NSPoint(x: 20, y: 52), chooseFirst: true),
                     (width: 320.0, point: NSPoint(x: 60, y: 54), chooseFirst: true),
                     (width: 480.0, point: NSPoint(x: 465, y: 75), chooseFirst: false),
                     (width: 480.0, point: NSPoint(x: 460, y: 2), chooseFirst: true)]
        for (width, point, chooseFirst) in cases {
            var selected: [String: Set<String>] = [:]
            var typed: [String: String] = [:]
            let fields = ConversationInputFields(request: request,
                selected: Binding(get: { selected }, set: { selected = $0 }),
                typed: Binding(get: { typed }, set: { typed = $0 }))
            let window = try await inputWindow(fields, width: width)
            defer { window.contentView = nil; window.close() }
            let host = try #require(window.contentView)
            let size = host.fittingSize
            if chooseFirst {
                try await clickInput(window, x: width - 12, y: 114)
                #expect(selected["route"] == ["A"])
            }
            let initialSelection = selected
            try await clickInput(window, x: point.x, y: point.y)
            let editor = try #require(window.firstResponder as? NSTextView,
                "Click at \(point) in \(host.bounds)")
            #expect(selected == initialSelection)
            #expect(typed["route", default: ""].isEmpty)
            #expect(host.fittingSize == size)
            editor.insertText("B", replacementRange: editor.selectedRange())
            try await Task.sleep(for: .milliseconds(30))
            #expect(typed == ["route": "B"])
            #expect(selected["route"] == [])
            #expect(request.answers(selected: selected, typed: typed) == ["name": [], "route": ["B"]])
        }
    }

    @Test func singleChoiceParksItsDraftAndOnlySubmitsTheActiveAnswer() async throws {
        let json = """
        {"schemaVersion":1,"isBlocking":false,"canCancel":true,"questions":[
          {"id":"route","header":"Route","question":"Which route?","isOther":true,"isSecret":false,
           "selectionMode":"single","options":[{"label":"A","description":""},{"label":"B","description":""}]}
        ]}
        """
        let request = try JSONDecoder().decode(ConversationUserInput.self, from: Data(json.utf8))
        for resumeAt: NSPoint? in [nil, NSPoint(x: 50, y: 102), NSPoint(x: 58, y: 74)] {
            var responses: [[String: [String]]] = []
            let card = ConversationInlineUserInput(request: request, status: "pending") { answers, action in
                #expect(action == "submit")
                responses.append(answers)
            }
            .environment(\.locale, Locale(identifier: "zh-Hans"))
            .environment(\.colorScheme, resumeAt != nil ? .dark : .light)
            let window = try await inputWindow(card, width: 420)
            defer { window.contentView = nil; window.close() }
            // Footer is 36pt tall, then the editor and the last option, with 12pt gaps.
            try await clickInput(window, x: 387, y: 18)
            #expect(responses.isEmpty)
            try await clickInput(window, x: 400, y: 108)
            let editor = try #require(window.firstResponder as? NSTextView)
            editor.insertText("My route", replacementRange: editor.selectedRange())
            try await Task.sleep(for: .milliseconds(40))
            try await clickInput(window, x: 400, y: 162)
            #expect(responses.isEmpty)
            if let resumeAt {
                try await clickInput(window, x: resumeAt.x, y: resumeAt.y)
                let restored = try #require(window.firstResponder as? NSTextView)
                #expect(restored.string == "My route")
            }
            try await clickInput(window, x: 387, y: 18)
            #expect(responses == [["route": [resumeAt != nil ? "My route" : "B"]]])
        }
    }

    @Test func failedSubmissionKeepsAnswerAndCancellationSendsNoText() async throws {
        let json = """
        {"schemaVersion":1,"isBlocking":true,"canCancel":true,"questions":[
          {"id":"route","header":"","question":"Which route?","isOther":true,"isSecret":false,
           "selectionMode":"single","options":[{"label":"A","description":""}]}
        ]}
        """
        let request = try JSONDecoder().decode(ConversationUserInput.self, from: Data(json.utf8))
        var actions: [String] = []
        var responses: [[String: [String]]] = []
        let card = ConversationInlineUserInput(request: request, status: "pending") { answers, action in
            actions.append(action)
            responses.append(answers)
            if action == "submit" { throw ClientConnectionError.invalidResponse }
        }
        .environment(\.locale, Locale(identifier: "zh-Hans"))
        let window = try await inputWindow(card, width: 420)
        defer { window.contentView = nil; window.close() }
        let host = try #require(window.contentView)
        let initialSize = host.fittingSize
        try await clickInput(window, x: 30, y: 100)
        let editor = try #require(window.firstResponder as? NSTextView)
        editor.insertText("Draft", replacementRange: editor.selectedRange())
        try await Task.sleep(for: .milliseconds(40))
        try await clickInput(window, x: 387, y: 18)
        let errorHeight = host.fittingSize.height - initialSize.height
        #expect(errorHeight > 0)
        window.setContentSize(host.fittingSize)
        host.layoutSubtreeIfNeeded()
        try await clickInput(window, x: 30, y: 100 + errorHeight)
        #expect((window.firstResponder as? NSTextView)?.string == "Draft")
        try await clickInput(window, x: 290, y: 18 + errorHeight)
        #expect(actions == ["submit", "cancel"])
        #expect(responses == [["route": ["Draft"]], [:]])
    }

    @Test func multipleChoiceKeepsTextWhenTogglingOptions() async throws {
        let json = """
        {"schemaVersion":1,"isBlocking":true,"questions":[
          {"id":"route","header":"","question":"Which routes?","isOther":true,"isSecret":false,
           "selectionMode":"multiple","options":[{"label":"A","description":""},{"label":"B","description":""}]}
        ]}
        """
        let request = try JSONDecoder().decode(ConversationUserInput.self, from: Data(json.utf8))
        var selected: [String: Set<String>] = [:]
        var typed: [String: String] = [:]
        let fields = ConversationInputFields(request: request,
            selected: Binding(get: { selected }, set: { selected = $0 }),
            typed: Binding(get: { typed }, set: { typed = $0 }))
        let window = try await inputWindow(fields, width: 320)
        defer { window.contentView = nil; window.close() }
        try await clickInput(window, x: 25, y: 58)
        let editor = try #require(window.firstResponder as? NSTextView)
        editor.insertText("C", replacementRange: editor.selectedRange())
        try await Task.sleep(for: .milliseconds(40))
        try await clickInput(window, x: 290, y: 114)
        try await clickInput(window, x: 290, y: 159)
        #expect(request.answers(selected: selected, typed: typed) == ["route": ["A", "B", "C"]])
    }

    @Test func answerEditorHeightStopsGrowingAfterFourLines() throws {
        _ = NSApplication.shared
        let json = """
        {"schemaVersion":1,"isBlocking":true,"questions":[
          {"id":"route","header":"","question":"Choose a route or enter your own answer.","isOther":true,
           "isSecret":false,"selectionMode":"single","options":[{"label":"A","description":"Fast route"}]}
        ]}
        """
        let request = try JSONDecoder().decode(ConversationUserInput.self, from: Data(json.utf8))
        for width: CGFloat in [240, 480] {
            func height(_ count: Int) -> CGFloat {
                let answer = Array(repeating: "Line", count: count).joined(separator: "\n")
                let view = ConversationInputFields(request: request, selected: .constant([:]),
                                                   typed: .constant(["route": answer]))
                return NSHostingView(rootView: view.frame(width: width)).fittingSize.height
            }
            let short = height(1)
            let four = height(4)
            #expect(four > short)
            #expect(abs(height(200) - four) < 1)
        }
    }

    @Test func styledButtonActivatesOnceAndRespectsDisabledState() throws {
        _ = NSApplication.shared
        var count = 0
        let button = Button("Create") { count += 1 }.buttonStyle(.corptiePrimary)
        let host = NSHostingView(rootView: button.disabled(false))
        let window = NSWindow(contentRect: CGRect(x: -10000, y: -10000, width: 160, height: 60),
                              styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        window.orderBack(nil)
        defer { window.contentView = nil; window.close() }
        for disabled in [false, true] {
            host.rootView = button.disabled(disabled)
            host.layoutSubtreeIfNeeded()
            RunLoop.main.run(until: Date().addingTimeInterval(0.03))
            for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
                let point = host.convert(CGPoint(x: host.bounds.midX, y: host.bounds.midY), to: nil)
                try sendMouse(type, to: window, at: point)
            }
            RunLoop.main.run(until: Date().addingTimeInterval(0.01))
            #expect(count == 1)
        }
    }

    @Test func nativePickerKeepsBindingAndHasDistinctTriggerInBothAppearances() throws {
        _ = NSApplication.shared
        var writes = 0
        let binding = Binding(get: { "a" }, set: { _ in writes += 1 })
        let options = Group {
            Text("Developer").tag("a")
            Text("Unavailable").tag("b").disabled(true)
        }
        let picker = Picker("Role", selection: binding) { options }.labelsHidden().pickerStyle(.menu)
        let styledPicker = CorptiePicker("Role", selection: binding) { options }.labelsHidden()
        let other = CorptiePicker("Role", selection: .constant("b")) { options }.labelsHidden()
        for scheme in [ColorScheme.light, .dark] {
            let original = try snapshot(picker, scheme: scheme)
            let styled = try snapshot(styledPicker, scheme: scheme)
            let unavailable = try snapshot(other, scheme: scheme)
            #expect(original != styled)
            #expect(styled != unavailable)
        }
        #expect(writes == 0)
    }

    @Test func optionalAndDynamicTagsDisplayTheSelection() throws {
        let names = ["Alpha", "Beta"]
        func field(_ value: String?) -> some View {
            CorptiePicker("Project", selection: .constant(value)) {
                Text("Select project").tag(String?.none)
                ForEach(names, id: \.self) { name in Text(name).tag(Optional(name)) }
            }.labelsHidden()
        }
        let empty = try snapshot(field(nil), scheme: .light)
        let alpha = try snapshot(field("Alpha"), scheme: .light)
        let beta = try snapshot(field("Beta"), scheme: .light)
        #expect(empty != alpha)
        #expect(empty != beta)
        #expect(alpha != beta)
    }

    @Test func conditionalSyncOptionDisplaysTheActualTargetWithoutChangingSelection() throws {
        var writes = 0
        let selection = Binding(get: { "sync" }, set: { _ in writes += 1 })
        func field(_ target: String?) -> some View {
            CorptiePicker("Action", selection: selection) {
                if let target {
                    Text("Sync from \(target)").tag("sync")
                } else {
                    Text("Sync from main").tag("sync")
                    Text("Merge into main").tag("merge").disabled(true)
                }
                Text("Restart").tag("restart")
            }.labelsHidden()
        }
        let main = try snapshot(field(nil), scheme: .light)
        let release = try snapshot(field("release"), scheme: .light)
        let parent = try snapshot(field("parent"), scheme: .light)
        #expect(main != release)
        #expect(release != parent)
        #expect(writes == 0)
    }

    private func snapshot(_ view: some View, scheme: ColorScheme) throws -> Data {
        let host = NSHostingView(rootView: view.frame(width: 180, height: 44).environment(\.colorScheme, scheme))
        let window = NSWindow(contentRect: CGRect(x: -10000, y: -10000, width: 180, height: 44),
                              styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        window.orderBack(nil)
        defer { window.contentView = nil; window.close() }
        host.layoutSubtreeIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(0.02))
        let image = try #require(host.bitmapImageRepForCachingDisplay(in: host.bounds))
        host.cacheDisplay(in: host.bounds, to: image)
        return try #require(image.representation(using: .png, properties: [:]))
    }
}
#endif
