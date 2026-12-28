import AppKit
import CorptieClientCore
import SwiftUI
import XCTest
import CorptieConversation
@testable import CorptieMac

@MainActor
final class ComposerToolbarLayoutTests: XCTestCase {
    func testCreationLayoutReflowsWithoutLosingModelOrPermissionCaptions() throws {
        let provider = ClientCatalogProvider(workspaceProvider: "engine", name: "Engine", available: true,
            models: true, serviceTier: true, permissions: true)
        for scheme in [ColorScheme.light, .dark] {
            func size(_ width: CGFloat, short: Bool = false, locked: Bool = false) -> CGSize {
                let composer = ConversationCreationComposer(destinationID: 0, locked: locked, providers: [provider],
                    selection: .init(providerId: provider.id, model: short ? "A" : String(repeating: "Long model ", count: 10),
                                     reasoningLevel: short ? nil : "xhigh", serviceTier: short ? nil : "fast"),
                    catalog: nil, permission: .init(sandbox: "workspace-write", approval: "on-request"),
                    selectPermission: { _ in }, load: { _, _ in throw CancellationError() }, select: { _, _ in },
                    attachments: .init(chooseFiles: {}, takeScreenshot: {}), canSend: true, busy: false, submit: {}) {
                        ConversationCreationEditor { Color.clear } attachments: { EmptyView() }
                    } usage: {
                        if short { ProgressView().controlSize(.small) }
                        else { ConversationComposerUsageSlot { SessionUsageItem.quota(remainingPercent: 96.5, scheme: scheme) } }
                    }
                return NSHostingView(rootView: composer.frame(width: width).environment(\.colorScheme, scheme)).fittingSize
            }
            let narrow = size(300), wide = size(704)
            XCTAssertEqual(narrow.width, 300, accuracy: 1)
            XCTAssertEqual(wide.width, 704, accuracy: 1)
            XCTAssertGreaterThan(narrow.height, wide.height + 20)
            XCTAssertLessThan(narrow.height, 240)
            // Only resizing the window may wrap the model/send group.
            for width: CGFloat in [300, 360, 400, 440, 704] {
                XCTAssertEqual(size(width, short: true), size(width), "Creation width \(width)")
                let pending = size(width, locked: true)
                XCTAssertEqual(pending.height, wide.height, accuracy: 0.5, "Pending width \(width)")
                XCTAssertEqual(size(width, short: true, locked: true), pending)
            }
        }
    }

    private func resources() throws -> Bundle {
        try XCTUnwrap(Bundle(url: Bundle(for: Self.self).bundleURL.deletingLastPathComponent()
            .appendingPathComponent("CorptieMac_CorptieMac.bundle")))
    }

    func testNativeMenuImagesHaveSmallPointAndRasterRepresentationsWithoutMutatingSources() throws {
        let bundle = try resources()
        for provider in ["codex", "claude-sdk", "openclacky"] {
            let source = try XCTUnwrap(ProviderBrandIcon.image(for: provider, providers: [], resourceBundle: bundle))
            let originalSize = source.size
            let icon = try XCTUnwrap(ProviderBrandIcon.menuImage(for: provider, providers: [], resourceBundle: bundle))
            XCTAssertEqual(icon.size, NSSize(width: 14, height: 14))
            let bitmaps = icon.representations.compactMap { $0 as? NSBitmapImageRep }
            XCTAssertEqual(bitmaps.map(\.pixelsWide), [14, 28])
            XCTAssertTrue(bitmaps.allSatisfy { $0.size == NSSize(width: 14, height: 14) && $0.pixelsHigh == $0.pixelsWide })
            XCTAssertEqual(source.size, originalSize)
            XCTAssertFalse(icon === source)
        }
    }

    func testStyledMenusKeepIconSizeAndPermissionGap() async throws {
        _ = NSApplication.shared
        let icon = try XCTUnwrap(ProviderBrandIcon.menuImage(for: "codex", providers: [], resourceBundle: resources()))
        // Custom Menu labels need not create NSButtons. Measure the actual label
        // and both controls inside a live hosting view, including the provider image.
        let permission = NSView(), menu = NSView(), image = NSView()
        let host = NSHostingView(rootView: HStack(spacing: 8) {
            ComposerPermissionMenu(selection: .init(sandbox: "danger-full-access", approval: "never"), disabled: false) { _ in }
                .background(BoundsProbe(view: permission))
            Menu {
                Button("Model") {}
            } label: {
                HStack(spacing: 4) {
                    Image(nsImage: icon).resizable().scaledToFit().frame(width: 14, height: 14)
                        .background(BoundsProbe(view: image))
                    Text("gpt-6-astra").lineLimit(1)
                }
            }.corptieIconMenuStyle().fixedSize().background(BoundsProbe(view: menu))
        })
        let window = NSWindow(contentRect: .init(x: 0, y: 0, width: 200, height: 40),
            styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        defer { window.contentView = nil; window.close() }
        window.orderBack(nil)
        try await Task.sleep(for: .milliseconds(60))
        host.layoutSubtreeIfNeeded()
        for view in [permission, menu, image] {
            XCTAssertTrue(view.isDescendant(of: host))
            XCTAssertGreaterThan(view.bounds.width, 0)
            XCTAssertGreaterThan(view.bounds.height, 0)
        }
        let permissionFrame = permission.convert(permission.bounds, to: host)
        let menuFrame = menu.convert(menu.bounds, to: host)
        XCTAssertEqual(menuFrame.minX - permissionFrame.maxX, 8, accuracy: 1)
        XCTAssertLessThanOrEqual(menuFrame.height, 32)
        XCTAssertLessThanOrEqual(host.fittingSize.height, 32)
        XCTAssertEqual(image.bounds.size, NSSize(width: 14, height: 14))
    }

    func testModelTriggerKeepsLogoNameAndReasoningTogetherInBothAppearances() throws {
        let model = ComposerModelPickerButton(currentProvider: "codex", providers: [],
            currentModelLabel: "6.3 Astra", reasoning: "max", serviceTier: nil,
            maxWidth: ComposerModelWidthPolicy.toolbarWidth) { EmptyView() }
        let nameWidth = NSHostingView(rootView: Text("6.3 Astra")
            .font(.system(size: 13.5, weight: .semibold, design: .rounded))).fittingSize.width
        for scheme in [ColorScheme.light, .dark] {
            func render(_ highlighted: Bool) throws -> NSBitmapImageRep {
                let renderer = ImageRenderer(content: model.trigger(highlighted: highlighted)
                    .environment(\.colorScheme, scheme))
                renderer.scale = 2
                return NSBitmapImageRep(cgImage: try XCTUnwrap(renderer.cgImage))
            }
            let idle = try render(false), active = try render(true)
            XCTAssertEqual(idle.pixelsHigh, 60)
            XCTAssertEqual(idle.pixelsWide, active.pixelsWide)
            XCTAssertEqual(idle.pixelsHigh, active.pixelsHigh)
            // At 2x the logo ends at x=42 and the name starts at x=48.
            let split = 48 + Int((nameWidth * 2).rounded()) + 4
            guard idle.pixelsWide > split else { return XCTFail("Missing space for the reasoning label") }
            func hasInk(_ x: Int) -> Bool {
                let threshold: CGFloat = x < split ? 0.5 : 0.2 // The reasoning label uses secondary ink.
                return (0..<idle.pixelsHigh).contains { (idle.colorAt(x: x, y: $0)?.alphaComponent ?? 0) > threshold }
            }
            let logoEdge = try XCTUnwrap((0..<42).last(where: hasInk))
            let firstLetter = try XCTUnwrap((42..<split).first(where: hasInk))
            let gap = CGFloat(firstLetter - logoEdge - 1) / 2
            XCTAssertGreaterThanOrEqual(gap, 2)
            XCTAssertLessThanOrEqual(gap, 6)
            // The width belongs to the button. The two labels still use a 4 pt gap.
            let lastLetter = try XCTUnwrap((firstLetter..<split).last(where: hasInk))
            let levelStart = try XCTUnwrap((split..<idle.pixelsWide).first(where: hasInk))
            let levelGap = CGFloat(levelStart - lastLetter - 1) / 2
            XCTAssertGreaterThanOrEqual(levelGap, 3)
            XCTAssertLessThanOrEqual(levelGap, 8)
            XCTAssertEqual(idle.pixelsWide, Int(2 * ComposerModelWidthPolicy.toolbarWidth))
            print("6.3 Astra / max \(scheme) width=\(CGFloat(idle.pixelsWide) / 2)pt inkGap=\(levelGap)pt")
            for x in [3, 45, idle.pixelsWide - 4] {
                let mid = idle.pixelsHigh / 2
                XCTAssertEqual(try XCTUnwrap(idle.colorAt(x: x, y: mid)).alphaComponent, 0)
                XCTAssertGreaterThan(try XCTUnwrap(active.colorAt(x: x, y: mid)).alphaComponent, 0)
            }

            if let path = ProcessInfo.processInfo.environment["CORPTIE_CONTROL_PREVIEW_DIR"] {
                func row(_ title: String, highlighted: Bool) -> some View {
                    HStack(spacing: 6) {
                        Text(title).font(.system(size: 12)).foregroundStyle(.secondary)
                        Spacer()
                        model.trigger(highlighted: highlighted)
                        Image(systemName: "mic.fill").frame(width: 28, height: 28)
                        ComposerSendControl(disabled: true, busy: false) {}
                    }
                }
                let sample = VStack(spacing: 14) {
                    row("常态", highlighted: false)
                    row("悬停", highlighted: true)
                }
                .padding(20).frame(width: 316)
                .background(scheme == .dark ? Color(white: 0.1) : .white)
                .environment(\.colorScheme, scheme)
                let renderer = ImageRenderer(content: sample)
                renderer.scale = 2
                let bitmap = NSBitmapImageRep(cgImage: try XCTUnwrap(renderer.cgImage))
                let bytes = try XCTUnwrap(bitmap.representation(using: .png, properties: [:]))
                try bytes.write(to: URL(fileURLWithPath: path)
                    .appendingPathComponent(scheme == .light ? "model-light.png" : "model-dark.png"))
            }
        }
    }

    func testModelTriggerKeepsItsToolbarWidthAcrossSelectionAndProgress() {
        func size(_ name: String, provider: String = "codex", fast: Bool = false, busy: Bool = false,
                  compact: Bool = false, limit: CGFloat = ComposerModelWidthPolicy.toolbarWidth) -> CGSize {
            NSHostingView(rootView: ComposerModelPickerButton(currentProvider: provider, providers: [],
                currentModelLabel: name, reasoning: fast ? "Extra High" : "", serviceTier: fast ? "fast" : nil,
                busy: busy, maxWidth: limit, compact: compact) { EmptyView() }).fittingSize
        }
        let long = String(repeating: "Long model ", count: 8)
        for provider in ["codex", "claude-sdk", "openclacky", "unknown"] {
            for limit: CGFloat in [128, 144, ComposerModelWidthPolicy.toolbarWidth, 176, 194, 240] {
                let expected = CGSize(width: limit, height: 30)
                for name in ["A", "6.3 Astra", long] {
                    XCTAssertEqual(size(name, provider: provider, limit: limit), expected)
                    XCTAssertEqual(size(name, provider: provider, fast: true, limit: limit), expected)
                    XCTAssertEqual(size(name, provider: provider, fast: true, busy: true, limit: limit), expected)
                }
            }
            let compact = size(long, provider: provider, compact: true)
            XCTAssertEqual(compact.width, ComposerShellMetrics.actionGlyphEdge, accuracy: 1)
            XCTAssertEqual(compact.height, 30)
            XCTAssertEqual(compact, size("A", provider: provider, fast: true, compact: true))
        }
    }

    func testModelHighlightKeepsTheSameLayout() {
        let model = ComposerModelPickerButton(currentProvider: "codex", providers: [],
            currentModelLabel: "6.3 Astra", reasoning: "max", serviceTier: nil,
            maxWidth: ComposerModelWidthPolicy.toolbarWidth) { EmptyView() }
        let host = NSHostingView(rootView: model.trigger(highlighted: false))
        let size = host.fittingSize
        host.setFrameSize(size)
        var samples: [Double] = []
        for index in 0..<60 {
            let start = DispatchTime.now().uptimeNanoseconds
            host.rootView = model.trigger(highlighted: index.isMultiple(of: 2))
            host.layoutSubtreeIfNeeded()
            XCTAssertEqual(host.fittingSize, size)
            samples.append(Double(DispatchTime.now().uptimeNanoseconds - start) / 1_000_000)
        }
        print("[perf] model trigger layout p95_ms=\(samples.sorted()[56]) samples=\(samples.count)")
    }

    func testInlineUsageFitsComposerForDataMissingAndFailure() throws {
        let data = try JSONDecoder().decode(SessionUsageResponse.self, from: Data(
            #"{"account":{"available":true,"provider":"fixture","rateLimits":{"primary":{"usedPercent":25}}},"context":{"usedTokens":80,"contextWindow":100}}"#.utf8))
        for width in [240.0, 420.0, 700.0] {
            for state in [UsageLoadState.ready, .loading, .failed] {
                for snapshot in [data, nil] as [SessionUsageResponse?] {
                    let usage = ChatUsageBar(sessionID: "fixture", usage: snapshot, loadState: state,
                        inline: true, compact: width < ComposerToolbarDensity.collapseBelow)
                    // "No data" hides the element entirely; loading / failure /
                    // unsupported keep their caption but still fit one row.
                    let showsNoData = snapshot == nil && state == .ready
                    if showsNoData {
                        XCTAssertNil(ImageRenderer(content: usage.frame(width: width)).nsImage,
                            "No-data usage must not render a placeholder element")
                    } else if let image = ImageRenderer(content: usage.frame(width: width)).nsImage {
                        XCTAssertLessThanOrEqual(image.size.height, 32, "Usage must fit the existing toolbar interaction height")
                    }
                }
            }
        }
    }

    func testUsageLeadsComposerWhileConfigurationStaysBesideVoiceAndSend() async throws {
        _ = NSApplication.shared
        let data = try JSONDecoder().decode(SessionUsageResponse.self, from: Data(
            #"{"account":{"available":true,"provider":"fixture","rateLimits":{"primary":{"usedPercent":18}}},"context":{"usedTokens":368,"contextWindow":1000}}"#.utf8))
        let fractional = try JSONDecoder().decode(SessionUsageResponse.self, from: Data(
            #"{"account":{"available":true,"provider":"fixture","rateLimits":{"primary":{"usedPercent":17.5}}},"context":{"usedTokens":368,"contextWindow":1000}}"#.utf8))
        let cases: [(CGFloat, SessionUsageResponse, Bool)] = [
            (240, data, false), (240, fractional, false), (340, data, false), (420, data, false),
            (520, fractional, false), (520, fractional, true), (600, data, false), (700, data, false)
        ]
        var baseline: [CGFloat: NSRect] = [:]
        for (width, sample, long) in cases {
            let compact = width < ComposerToolbarDensity.collapseBelow
            let usage = NSView(), mode = NSView(), permission = NSView(), model = NSView()
            let add = NSView(), mic = NSView(), send = NSView()
            let toolbar = SessionComposerToolbar(compact: compact) {
                ComposerSuperModeControl(ownerID: nil, enabled: false, compact: compact,
                    available: true, isActive: true) { _, _ in nil }
                    .background(BoundsProbe(view: mode))
                ComposerPermissionMenu(selection: .init(sandbox: "workspace-write", approval: "on-request"),
                    disabled: false, compact: compact) { _ in }
                    .background(BoundsProbe(view: permission))
                ComposerModelPickerButton(currentProvider: "codex", providers: [],
                    currentModelLabel: long ? String(repeating: "Model ", count: 8) : "GPT-6",
                    reasoning: long ? "Extra High" : "高", serviceTier: nil,
                    maxWidth: ComposerModelWidthPolicy.toolbarWidth, compact: compact) { EmptyView() }
                    .background(BoundsProbe(view: model))
            } usage: {
                ComposerActionGlyph(systemName: "plus", tint: .secondary, weight: .semibold, showsSurface: false)
                    .background(BoundsProbe(view: add))
                ChatUsageBar(sessionID: "fixture", usage: sample, inline: true, compact: compact)
                    .background(BoundsProbe(view: usage))
            } voice: {
                ComposerVoiceControl(draft: ComposerVoiceDraft(), available: true, model: { nil })
                    .background(BoundsProbe(view: mic))
            } action: {
                ComposerSendControl(disabled: false, busy: false) {}
                    .background(BoundsProbe(view: send))
            }
            let host = NSHostingView(rootView: toolbar.padding(.horizontal, 14).padding(.vertical, 8)
                .background(Color.white).environment(\.colorScheme, .light))
            let window = NSWindow(contentRect: NSRect(x: -10000, y: -10000, width: width + 28, height: 48),
                styleMask: .borderless, backing: .buffered, defer: false)
            window.isReleasedWhenClosed = false
            window.contentView = host
            defer { window.contentView = nil; window.close() }
            window.orderBack(nil)
            try await Task.sleep(for: .milliseconds(60))
            host.layoutSubtreeIfNeeded()
            XCTAssertLessThanOrEqual(host.fittingSize.width, width + 28)
            XCTAssertLessThanOrEqual(host.fittingSize.height, 48)
            let usageFrame = usage.convert(usage.bounds, to: host)
            XCTAssertFalse(usageFrame.isEmpty)
            let addFrame = add.convert(add.bounds, to: host)
            XCTAssertFalse(addFrame.isEmpty)
            XCTAssertEqual(addFrame.minX, 14, accuracy: 1)
            XCTAssertEqual(addFrame.midY, usageFrame.midY, accuracy: 1)
            XCTAssertLessThanOrEqual(addFrame.maxX, usageFrame.minX)
            var rightEdge = usageFrame.maxX
            for control in [mode, permission, model, mic, send] {
                let frame = control.convert(control.bounds, to: host)
                XCTAssertFalse(frame.isEmpty)
                XCTAssertEqual(frame.midY, usageFrame.midY, accuracy: 1)
                if control === mode { XCTAssertGreaterThanOrEqual(frame.minX, rightEdge) }
                else { XCTAssertEqual(frame.minX - rightEdge, compact ? 0 : 4, accuracy: 1) }
                rightEdge = frame.maxX
            }
            XCTAssertEqual(rightEdge, width + 14, accuracy: 1)
            let modelFrame = model.convert(model.bounds, to: host)
            XCTAssertEqual(modelFrame.width, compact ? ComposerShellMetrics.actionGlyphEdge : ComposerModelWidthPolicy.toolbarWidth,
                           accuracy: 0.5)
            if let previous = baseline[width] { XCTAssertEqual(modelFrame, previous) }
            baseline[width] = modelFrame
            if let path = ProcessInfo.processInfo.environment["CORPTIE_CONTROL_PREVIEW_DIR"] {
                let bitmap = try XCTUnwrap(host.bitmapImageRepForCachingDisplay(in: host.bounds))
                host.cacheDisplay(in: host.bounds, to: bitmap)
                let bytes = try XCTUnwrap(bitmap.representation(using: .png, properties: [:]))
                try bytes.write(to: URL(fileURLWithPath: path).appendingPathComponent("toolbar-\(Int(width)).png"))
            }
            let status = ConversationHeaderStatusRow(isReady: true, readinessTitle: "", readinessMessage: "",
                readinessCode: nil, executionState: .complete, activity: nil)
            let statusImage = try XCTUnwrap(ImageRenderer(content: status.frame(width: width)).nsImage)
            XCTAssertLessThanOrEqual(statusImage.size.height, 18)
        }
    }

    func testToolbarDensityHysteresisBand() {
        // Collapse only below 520, restore only above 600; the 80pt gap keeps
        // a live resize from flapping the composer between two densities.
        XCTAssertLessThan(ComposerToolbarDensity.collapseBelow, ComposerToolbarDensity.restoreAbove)
        XCTAssertEqual(ComposerToolbarDensity.restoreAbove - ComposerToolbarDensity.collapseBelow, 80)
        XCTAssertNil(ComposerToolbarDensity.compactPreference(for: .infinity))
        XCTAssertNil(ComposerToolbarDensity.compactPreference(for: 0))
        XCTAssertEqual(ComposerToolbarDensity.compactPreference(for: 519.5), true)
        for width: CGFloat in [520, 560, 600] {
            XCTAssertNil(ComposerToolbarDensity.compactPreference(for: width))
        }
        XCTAssertEqual(ComposerToolbarDensity.compactPreference(for: 600.5), false)
    }

    func testComposerAndSettingsControlsInBothAppearances() async throws {
        _ = NSApplication.shared
        let panel = NSWindow(contentRect: NSRect(x: -10000, y: -10000, width: 520, height: 344),
                             styleMask: .borderless, backing: .buffered, defer: false)
        panel.isReleasedWhenClosed = false
        defer { panel.contentView = nil; panel.close() }
        for scheme in [ColorScheme.light, .dark] {
            let permission = NSView(), model = NSView(), send = NSView()
            let controls = HStack(spacing: 8) {
                ComposerSuperModeControl(ownerID: nil, enabled: false, compact: false,
                    available: true, isActive: true) { _, _ in nil }
                ComposerPermissionMenu(selection: .init(sandbox: "danger-full-access", approval: "never"),
                                       disabled: false) { _ in }
                    .background(BoundsProbe(view: permission))
                ComposerModelPickerButton(currentProvider: "codex", providers: [],
                    currentModelLabel: "6.3 Astra", reasoning: "max", serviceTier: nil,
                    maxWidth: ComposerModelWidthPolicy.toolbarWidth) {
                    EmptyView()
                }.background(BoundsProbe(view: model))
                Image(systemName: "mic.fill").frame(width: 28, height: 28)
                ComposerActionSurface(canStop: true) {
                    ComposerStopControl(disabled: false, stopping: false) {}
                } send: {
                    ComposerSendControl(disabled: false, busy: false) {}
                }
                .background(BoundsProbe(view: send))
            }
            let sample = VStack(alignment: .leading, spacing: 18) {
                HStack {
                    ConversationShortcutBar(checklistBadge: "2/5", childCount: 3, runningChildren: false,
                        noticeCount: 1, showsQuickMessages: true, quickMessages: { _ in EmptyView() },
                        panel: { _, _ in EmptyView() })
                    ConversationJumpToLatestButton(label: "跳转最新消息", unread: false) {}
                }
                .environment(\.solidConversationChrome, true)
                controls.frame(maxWidth: .infinity, alignment: .trailing)
                ConversationModelRow("6.3 Astra", selected: true) {}
                WorktreeManagementView.mergeButton("一键合并至目标分支") {}
                VStack(spacing: 16) {
                    HStack {
                        Text("设置").font(.headline)
                        Spacer()
                        ProviderSelectionDropdown(title: "执行引擎", value: "Codex", compact: true,
                            isPresented: .constant(false)) { EmptyView() }
                        CorptiePicker("模型", selection: .constant("astra")) {
                            Text("6.3 Astra").tag("astra")
                        }.labelsHidden()
                    }
                    HStack {
                        Button("后台模型设置") {}.buttonStyle(.corptieLink)
                        Spacer()
                        Button("放弃更改") {}.buttonStyle(.corptieAction)
                        Button("保存设置") {}.buttonStyle(.corptiePrimary)
                    }
                }
                .padding(16).corptieFormPanel()
            }
            .padding(24).frame(width: 520, height: 344)
            .background(scheme == .dark ? Color(white: 0.1) : .white)
            .environment(\.colorScheme, scheme)
            let host = NSHostingView(rootView: sample)
            panel.appearance = NSAppearance(named: scheme == .dark ? .darkAqua : .aqua)
            panel.contentView = host
            panel.orderBack(nil)
            try await Task.sleep(for: .milliseconds(60))
            host.layoutSubtreeIfNeeded()
            let left = permission.convert(permission.bounds, to: host)
            let right = model.convert(model.bounds, to: host)
            XCTAssertGreaterThan(left.width, 0)
            XCTAssertGreaterThan(right.width, 0)
            XCTAssertEqual(right.minX - left.maxX, 8, accuracy: 1)
            XCTAssertLessThanOrEqual(right.height, 32)
            XCTAssertEqual(send.bounds.size, NSSize(width: 28, height: 28))
            if let path = ProcessInfo.processInfo.environment["CORPTIE_CONTROL_PREVIEW_DIR"] {
                let bitmap = try XCTUnwrap(host.bitmapImageRepForCachingDisplay(in: host.bounds))
                host.cacheDisplay(in: host.bounds, to: bitmap)
                let bytes = try XCTUnwrap(bitmap.representation(using: .png, properties: [:]))
                try bytes.write(to: URL(fileURLWithPath: path)
                    .appendingPathComponent(scheme == .light ? "controls-light.png" : "controls-dark.png"))
            }
            panel.contentView = nil
        }
    }

    private struct BoundsProbe: NSViewRepresentable {
        let view: NSView
        func makeNSView(context: Context) -> NSView { view }
        func updateNSView(_ nsView: NSView, context: Context) {}
    }
}
