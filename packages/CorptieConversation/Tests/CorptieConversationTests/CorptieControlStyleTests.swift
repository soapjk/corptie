#if os(macOS)
import AppKit
import SwiftUI
import Testing
@testable import CorptieConversation

@MainActor
struct CorptieControlStyleTests {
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
                let event = try #require(NSEvent.mouseEvent(with: type, location: point, modifierFlags: [],
                    timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                    context: nil, eventNumber: 0, clickCount: 1, pressure: type == .leftMouseDown ? 1 : 0))
                window.sendEvent(event)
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
