import Testing
import Foundation
import CorptieClientCore
#if os(macOS)
import AppKit
import SwiftUI
#endif
@testable import CorptieConversation

@Suite("Shared composer input height")
struct ComposerShellMetricsTests {
    @Test @MainActor func attachmentMenusKeepScreenshotIndependentFromPhotoSelection() {
        var actions: [String] = []
        let desktop = ComposerAttachmentMenuItems(chooseFiles: { actions.append("files") },
            takeScreenshot: { actions.append("screenshot") })
        let mobile = ComposerAttachmentMenuItems(choosePhotos: { actions.append("photos") },
            chooseFiles: { actions.append("files") })
        #expect(desktop.choosePhotos == nil)
        #expect(mobile.takeScreenshot == nil)
        desktop.takeScreenshot?()
        mobile.choosePhotos?()
        mobile.chooseFiles()
        #expect(actions == ["screenshot", "photos", "files"])
    }

    @Test func primaryActionAlwaysPrefersContentThenQueueThenInterrupt() {
        for paused in [false, true] {
            for interruptible in [false, true] {
                #expect(ComposerPrimaryAction.resolve(draftIsEmpty: false, queuePaused: paused,
                    canStop: interruptible) == .send)
                let expected: ComposerPrimaryAction = paused ? .resume : interruptible ? .stop : .disabled
                #expect(ComposerPrimaryAction.resolve(draftIsEmpty: true, queuePaused: paused,
                    canStop: interruptible) == expected)
            }
        }
    }

    @Test func recommendationsDecodeTheSharedVersionedContract() throws {
        let data = Data(#"{"schemaVersion":1,"workerSessionId":"task:a","items":[{"id":"a","text":"继续","scope":"task","count":3}]}"#.utf8)
        let value = try JSONDecoder().decode(ClientQuickMessageRecommendations.self, from: data)
        #expect(value.workerSessionId == "task:a")
        #expect(value.items.first?.text == "继续")
        #expect(value.items.first?.count == 3)
    }

    #if os(macOS)
    @Test(arguments: [ColorScheme.light, .dark])
    @MainActor func shortcutShadowsFadeOutsideTheRowWithoutExposingOffscreenButtons(scheme: ColorScheme) throws {
        _ = NSApplication.shared
        let bar = ConversationShortcutBar(checklistBadge: "1/4", childCount: 3, runningChildren: false,
            noticeCount: 2, showsQuickMessages: true, quickMessages: { _ in EmptyView() },
            panel: { _, _ in EmptyView() })
        for width: CGFloat in [240, 760] {
            // The 26 pt buttons start 4 pt inside the bar. Gray reveals shadows and white overflow.
            let host = NSHostingView(rootView: bar.frame(width: width).padding(16)
                .background(Color(white: 0.8)).environment(\.colorScheme, scheme)
                .environment(\.layoutDirection, .leftToRight))
            let window = NSWindow(contentRect: .init(origin: .zero, size: host.fittingSize),
                                  styleMask: .borderless, backing: .buffered, defer: false)
            window.isReleasedWhenClosed = false
            window.contentView = host
            defer { window.contentView = nil; window.close() }
            host.layoutSubtreeIfNeeded()
            host.displayIfNeeded()
            let image = try #require(host.bitmapImageRepForCachingDisplay(in: host.bounds))
            host.cacheDisplay(in: host.bounds, to: image)
            let scale = CGFloat(image.pixelsWide) / host.bounds.width
            func intensity(_ x: CGFloat, _ y: CGFloat) throws -> CGFloat {
                let pixel = image.colorAt(x: Int(x * scale), y: Int(y * scale))
                return try #require(pixel?.usingColorSpace(.deviceRGB)).redComponent
            }
            let canvas = try intensity(4, 4)
            #expect(try intensity(22, 33) > canvas)
            #expect(try intensity(15, 33) < canvas)
            #expect(try intensity(40, 19) < canvas)
            #expect(try intensity(40, 46) < canvas)
            #expect(try intensity(host.bounds.width - 4, 33) == canvas)
            if width == 760 { #expect(try intensity(host.bounds.width - 32, 33) == canvas) }
        }
    }

    @Test @MainActor func emptyShortcutsReserveNoSpace() {
        let bar = ConversationShortcutBar(checklistBadge: nil, childCount: 0, runningChildren: false,
            noticeCount: 0, showsQuickMessages: false, quickMessages: { _ in EmptyView() },
            panel: { _, _ in EmptyView() })
        #expect(NSHostingView(rootView: bar.frame(width: 320)).fittingSize.height == 0)
    }

    @Test @MainActor func collapsedQueueAndAllShortcutsFitNarrowWidthsWithoutFetchingRows() throws {
        let state = ClientMessageQueueState(sessionID: "s")
        let json = #"{"schemaVersion":1,"count":123,"paused":true,"generation":1,"revision":125}"#
        state.accept(try JSONDecoder().decode(ClientMessageQueueSummary.self, from: Data(json.utf8)))
        let bar = ConversationShortcutBar(checklistBadge: "123/200", childCount: 300, runningChildren: false,
            noticeCount: 99, showsQuickMessages: true, scheduledTaskCount: 123,
            messageQueue: ConversationMessageQueue(state: state) {
                Issue.record("Collapsed queue performed a request")
                throw CancellationError()
            }, errors: ConversationErrorList(records: [.init(localMessage: "error")], host: "fixture", sessionID: "s"),
            quickMessages: { _ in EmptyView() }, panel: { _, _ in
                ConversationScheduledTasks(logicalSessionID: "logical:s", count: 123, connected: true, api: {
                    Issue.record("Collapsed schedules performed a request")
                    throw CancellationError()
                }, open: { _ in })
            })
        for language in ["en", "zh-Hans"] {
            for width: CGFloat in [240, 320, 820] {
                let host = NSHostingView(rootView: bar.environment(\.locale, Locale(identifier: language)).frame(width: width))
                host.layoutSubtreeIfNeeded()
                #expect(host.fittingSize.width == width)
                #expect(host.fittingSize.height == 34)
            }
        }
    }

    @Test @MainActor func toolbarKeepsConfigurationMicrophoneAndOnePrimaryActionInOneRow() {
        func height(at width: CGFloat) -> CGFloat {
            let toolbar = SessionComposerToolbar {
                Color.clear.frame(width: 165, height: 28)
            } usage: {
                EmptyView()
            } voice: {
                Image(systemName: "mic.fill").frame(width: 28, height: 28)
            } action: {
                ComposerActionSurface(canStop: true) {
                    ComposerStopControl(disabled: false, stopping: false) {}
                } send: {
                    ComposerSendControl(disabled: false, busy: false, draftIsEmpty: true) {}
                }
            }
            return NSHostingView(rootView: toolbar.frame(width: width)).fittingSize.height
        }
        #expect(height(at: 320) == 28)
        #expect(height(at: 600) == 28)
    }

    @Test @MainActor func closedShortcutBarKeepsRecommendationsUnmountedWhenViewportIsTall() {
        let host = NSHostingView(rootView: ConversationShortcutBar(checklistBadge: nil, childCount: 0, runningChildren: false, noticeCount: 0, showsQuickMessages: true) { panel in
            Issue.record("Closed bar mounted its recommendations")
            return panel.messages(items: ClientQuickMessage.defaults, enabled: true) { _ in }
        } panel: { _, _ in EmptyView() })
        host.frame = NSRect(x: 0, y: 0, width: 320, height: 600)
        host.layoutSubtreeIfNeeded()
        #expect(host.fittingSize.height == 34)
        for width in [240.0, 480.0, 320.0] {
            host.setFrameSize(NSSize(width: width, height: 600))
            host.layoutSubtreeIfNeeded()
            #expect(host.fittingSize.height == 34)
        }
    }
    #endif
    #if os(macOS)
    @Test @MainActor func regularModelMenuHugsShortLabelsAndCapsLongLabels() {
        func size(_ model: String, limit: CGFloat) -> CGSize {
            let host = NSHostingView(rootView: ComposerModelMenuLabel(
                modelLabel: model, reasoningShortLabel: "中等", isBusy: false,
                maxWidth: limit, showsSurface: false, presentation: .regular))
            return host.fittingSize
        }
        let short = size("GPT-6", limit: 240)
        #expect(short.width < 120)
        #expect(abs(short.width - size("GPT-6", limit: 176).width) < 1)
        for limit: CGFloat in [176, 200, 240] {
            let long = size(String(repeating: "Long model name ", count: 8), limit: limit)
            #expect(long.width <= limit + 1)
            #expect(long.height == short.height)
        }
    }

    @MainActor private final class Mounts { var count = 0 }
    private struct EditorProbe: NSViewRepresentable {
        let mounts: Mounts
        var identifier = "test.resident-editor"
        func makeNSView(context: Context) -> NSView {
            mounts.count += 1
            let view = NSView()
            view.identifier = .init(identifier)
            return view
        }
        func updateNSView(_ nsView: NSView, context: Context) {}
    }

    @Test @MainActor func compactCreationPermissionStaysIconOnlyEvenWithRoomForTheCaption() {
        func size(_ selection: ComposerPermissionChoice?, compact: Bool, unavailable: String? = nil) -> CGSize {
            let menu = ComposerPermissionMenu(selection: selection, disabled: false, unavailableReason: unavailable) { _ in }
                .environment(\.compactCreationControls, compact)
                .environment(\.locale, Locale(identifier: "zh-Hans"))
            return NSHostingView(rootView: menu).fittingSize
        }
        let hitSize = CGSize(width: 44, height: 44)
        for permission in ComposerPermissionChoice.choices {
            #expect(size(permission, compact: true) == hitSize)
        }
        #expect(size(nil, compact: true, unavailable: "权限不可用") == hitSize)
        let workspace = ComposerPermissionChoice(sandbox: "workspace-write", approval: "on-request")
        #expect(size(workspace, compact: false).width > hitSize.width)
    }

    @Test(arguments: [ColorScheme.light, .dark])
    @MainActor func compactCreationFitsPhoneWidthsWithoutRemountingTheEditor(scheme: ColorScheme) {
        let mounts = Mounts()
        let provider = ClientCatalogProvider(workspaceProvider: "engine", name: "Engine", available: true,
            models: true, reasoning: true, serviceTier: true, permissions: true)
        let longName = String(repeating: "Long model ", count: 10)
        let catalog = ClientProviderModels(currentModel: "m", currentReasoningLevel: "low", catalog: [
            .init(id: "m", name: longName, description: nil, defaultReasoningLevel: "low",
                  reasoningLevels: ["low", "medium", "high", "xhigh"], serviceTiers: nil)
        ])
        func composer(width: CGFloat, compact: Bool, quotaWidth: CGFloat, level: String? = nil) -> some View {
            ConversationCreationComposer(destinationID: 0, providers: [provider],
                selection: .init(providerId: provider.id, model: level == nil ? longName : "m",
                                 reasoningLevel: level ?? "xhigh", serviceTier: "fast"),
                catalog: level == nil ? nil : catalog, permission: .init(sandbox: "workspace-write", approval: "on-request"),
                selectPermission: { _ in }, load: { _, _ in throw CancellationError() }, select: { _, _ in },
                attachments: .init(choosePhotos: {}, chooseFiles: {}), canSend: true, busy: false, submit: {}) {
                    ConversationCreationEditor { EditorProbe(mounts: mounts) } attachments: { EmptyView() }
                } usage: {
                    // Reserve the difference between the Mac and iOS add/send targets.
                    Color.clear.frame(width: quotaWidth + 2 * (44 - ComposerShellMetrics.actionHitEdge), height: 44)
                }
                .environment(\.compactCreationControls, compact)
                .environment(\.colorScheme, scheme)
                .environment(\.locale, Locale(identifier: "zh-Hans"))
                .padding(.horizontal, 16)
                .frame(width: width)
        }
        let host = NSHostingView(rootView: composer(width: 390, compact: true, quotaWidth: 44))
        func height(_ width: CGFloat, compact: Bool = true, quotaWidth: CGFloat = 44, level: String? = nil) -> CGFloat {
            host.rootView = composer(width: width, compact: compact, quotaWidth: quotaWidth, level: level)
            let size = host.fittingSize
            host.setFrameSize(size)
            host.layoutSubtreeIfNeeded()
            #expect(abs(size.width - width) < 1)
            return size.height
        }
        let oneRow = height(736, compact: false)
        for width: CGFloat in [430, 390, 375, 350] {
            #expect(height(width) == oneRow)
        }
        #expect(height(390, quotaWidth: 80) == oneRow)
        #expect(height(320, quotaWidth: 80) > oneRow)
        #expect(height(375, compact: false) > oneRow)
        #expect(height(390) == oneRow)
        for level in ["low", "xhigh", "medium"] {
            #expect(height(350, level: level) == oneRow)
            #expect(height(390, quotaWidth: 80, level: level) == oneRow)
        }
        #expect(mounts.count == 1)
    }

    @Test @MainActor func compactCreationDestinationKeepsTouchHeightForEmptyAndLongRoles() {
        let name = String(repeating: "很长的角色名称", count: 10)
        let expectedHeight: CGFloat = 100 + 44 + 4
        let devices = [
            CreationHostOption(id: "A", device: .init(id: "a", icon: .mac, name: name)),
            CreationHostOption(id: "B", device: .init(id: "b", icon: .windows, name: name))
        ]
        for roles in [[], [name], [name, "Reviewer"]] {
            let surface = ConversationCreationSurface { EmptyView() } composer: {
                Color.clear.frame(height: 100)
            } destination: {
                ConversationCreationDestination(roles: roles, id: \.self, name: \.self, selected: roles.first,
                    hosts: roles.count > 1 ? devices : [], hostID: roles.count > 1 ? "A" : nil,
                    selectHost: { _ in }, select: { _ in }) { _, size in
                        Color.clear.frame(width: size, height: size)
                    } project: {
                        CreationProjectButton(ClientProjectTitle(String(repeating: "Host / Project ", count: 12),
                            maintenanceBranch: "release/long-term-maintenance/2026.12"), presented: .constant(false))
                    }
            } notice: { EmptyView() }
            let host = NSHostingView(rootView: surface.environment(\.compactCreationControls, true).frame(width: 288))
            #expect(host.fittingSize.height == expectedHeight)
        }
    }

    @Test @MainActor func composerUsageSharesToolbarWhileStatusStaysAboveEditor() throws {
        let mounts = Mounts()
        let queue = ClientMessageQueueState(sessionID: "s")
        let json = #"{"schemaVersion":1,"count":1,"paused":true,"generation":1,"revision":1}"#
        queue.accept(try JSONDecoder().decode(ClientMessageQueueSummary.self, from: Data(json.utf8)))
        func surface(action: ComposerPrimaryAction, compact: Bool) -> some View {
            VStack(spacing: 8) {
                ConversationHeaderStatusRow(isReady: true, readinessTitle: "", readinessMessage: "",
                    readinessCode: nil, executionState: .running, activity: nil, queuePaused: action == .resume)
                    .background(EditorProbe(mounts: mounts, identifier: "status"))
                Color.clear.frame(height: 30)
                SessionComposerToolbar(compact: compact) {
                    ComposerModelMenuLabel(modelLabel: "GPT-6.1", reasoningShortLabel: "中",
                        isBusy: false, maxWidth: 176, showsSurface: false, presentation: .regular)
                        .background(EditorProbe(mounts: mounts, identifier: "model"))
                } usage: {
                    Image(systemName: "plus").frame(width: 28, height: 28)
                        .background(EditorProbe(mounts: mounts, identifier: "add"))
                    HStack(spacing: compact ? 3 : 6) {
                        ConversationComposerUsageSlot(compact: compact) {
                            SessionUsageItem.context(used: 70_700, percent: 70.7)
                        }
                        ConversationComposerUsageSlot(compact: compact) {
                            SessionUsageItem.quota(remainingPercent: 96.5, scheme: .light)
                        }
                    }
                    .background(EditorProbe(mounts: mounts, identifier: "usage"))
                } voice: {
                    Image(systemName: "mic.fill").frame(width: 28, height: 28)
                        .background(EditorProbe(mounts: mounts, identifier: "voice"))
                } action: {
                    ComposerActionSurface(canStop: true) {
                        ComposerStopControl(disabled: false, stopping: false) {}
                    } send: {
                        ComposerSendControl(disabled: false, busy: false, draftIsEmpty: action != .send,
                            queue: action == .resume ? queue : nil,
                            queueAPI: { throw CancellationError() }) {}
                    }.background(EditorProbe(mounts: mounts, identifier: "primary"))
                }.background(EditorProbe(mounts: mounts, identifier: "controls"))
            }
        }
        func find(_ id: String, _ view: NSView) -> NSView? {
            if view.identifier?.rawValue == id { return view }
            return view.subviews.lazy.compactMap { find(id, $0) }.first
        }
        for action in [ComposerPrimaryAction.send, .stop, .resume] {
            let host = NSHostingView(rootView: surface(action: action, compact: true))
            func rect(_ id: String) throws -> CGRect {
                let view = try #require(find(id, host))
                return view.convert(view.bounds, to: host)
            }
            for width: CGFloat in [264, 320, 390, 560, 740] {
                host.rootView = surface(action: action, compact: width < ComposerToolbarDensity.collapseBelow)
                host.frame = CGRect(x: 0, y: 0, width: width, height: 120)
                host.layoutSubtreeIfNeeded()
                let usage = try rect("usage"), controls = try rect("controls"), add = try rect("add")
                let mic = try rect("voice"), primary = try rect("primary")
                let status = try rect("status"), model = try rect("model")
                for frame in [status, model, usage, controls, add, mic, primary] {
                    #expect(frame.minX >= -1 && frame.maxX <= width + 1)
                    #expect(!frame.isEmpty)
                }
                #expect(status.intersection(controls).isEmpty)
                #expect(status.intersection(add).isEmpty)
                #expect(abs(add.minX - controls.minX) < 1)
                #expect(abs(add.midY - controls.midY) < 1)
                #expect(abs(usage.midY - controls.midY) < 1)
                #expect(add.maxX <= usage.minX)
                #expect(usage.maxX <= model.minX)
                #expect(abs(model.midY - controls.midY) < 1)
                #expect(abs(mic.minX - model.maxX - (width < ComposerToolbarDensity.collapseBelow ? 0 : 4)) < 1)
                #expect(mic.maxX <= primary.minX)
                #expect(abs(primary.maxX - controls.maxX) < 1)
                #expect(abs(mic.midY - primary.midY) < 1)
                #expect(abs(primary.midY - add.midY) < 1)
                #expect(primary.width == ComposerShellMetrics.actionHitEdge)
            }
        }
    }

    @Test @MainActor func unifiedComposerKeepsEditorAboveFooterAcrossNarrowWidths() throws {
        let editorMounts = Mounts(), footerMounts = Mounts()
        let host = NSHostingView(rootView: ConversationComposerChrome(verticalPadding: 10, contentSpacing: 8, headerAtBottom: true) {
            ComposerEditorRowLayout(minimumEditorWidth: 100) {
                EditorProbe(mounts: footerMounts, identifier: "test.footer.status").frame(height: 30)
                Text("Model and send").frame(width: 180, height: 30)
            }
        } content: {
            EditorProbe(mounts: editorMounts).frame(height: 72)
        })
        func find(_ identifier: String, in view: NSView) -> NSView? {
            if view.identifier?.rawValue == identifier { return view }
            return view.subviews.lazy.compactMap { find(identifier, in: $0) }.first
        }
        var original: NSView?
        for width: CGFloat in [640, 264, 640] {
            host.frame = NSRect(x: 0, y: 0, width: width, height: 200)
            host.layoutSubtreeIfNeeded()
            let editor = try #require(find("test.resident-editor", in: host))
            let footer = try #require(find("test.footer.status", in: host))
            if let original { #expect(editor === original) } else { original = editor }
            let editorRect = editor.convert(editor.bounds, to: host)
            let footerRect = footer.convert(footer.bounds, to: host)
            #expect(editorRect.height == 72)
            #expect(editorRect.minX >= 0 && editorRect.maxX <= width + 1)
            #expect(footerRect.minX >= 0 && footerRect.maxX <= width + 1)
            #expect(host.isFlipped ? editorRect.maxY <= footerRect.minY : footerRect.maxY <= editorRect.minY)
        }
        #expect(editorMounts.count == 1)
        #expect(footerMounts.count == 1)
    }

    @Test @MainActor func modelWrapKeepsTheSameNativeEditorAcrossTheBreakpoint() throws {
        let mounts = Mounts()
        let host = NSHostingView(rootView: ConversationComposerEditorRow(showsAttachments: false, showsModel: true) {
            EmptyView()
        } editor: {
            EditorProbe(mounts: mounts).frame(height: 30)
        } send: { EmptyView() } more: { EmptyView() } model: {
            ComposerModelMenuLabel(modelLabel: "A provider-neutral model with a long name", reasoningShortLabel: "Medium",
                isBusy: false, maxWidth: 200, showsSurface: false, presentation: .regular)
        }.frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading))
        func editor(_ view: NSView) -> NSView? {
            if view.identifier?.rawValue == "test.resident-editor" { return view }
            return view.subviews.lazy.compactMap { editor($0) }.first
        }
        var original: NSView?
        for width: CGFloat in [640, 300, 640] {
            host.frame = NSRect(x: 0, y: 0, width: width, height: 180)
            host.layoutSubtreeIfNeeded()
            let native = try #require(editor(host))
            if let original { #expect(native === original) } else { original = native }
            let frame = native.convert(native.bounds, to: host)
            #expect(frame.maxX <= width + 1)
            #expect(frame.width >= 176)
        }
        #expect(mounts.count == 1)
    }
    #endif

    @Test func regularMenusCapLongNamesWithoutChangingCompactCallers() {
        for width: CGFloat in [0, 220, 360, 600, 1200] {
            let regular = ComposerShellMetrics.modelMenuMaxWidth(composerWidth: width, presentation: .regular)
            let compact = ComposerShellMetrics.modelMenuMaxWidth(composerWidth: width)
            #expect(regular >= 176 && regular <= 240)
            #expect(compact >= 54 && compact <= 74)
        }
        #expect(ComposerShellMetrics.modelMenuMaxWidth(composerWidth: .infinity, presentation: .regular).isFinite)
    }

    @Test("An empty or single-line input uses one row")
    func singleLineMinimum() {
        #expect(ComposerShellMetrics.minimumInputHeight == 30)
        #expect(ComposerShellMetrics.resolvedInputHeight(for: 0) == 30)
        #expect(ComposerShellMetrics.resolvedInputHeight(for: 28) == 30)
    }

    @Test("Wrapped content grows without exceeding the shared cap")
    func growsWithContent() {
        #expect(ComposerShellMetrics.resolvedInputHeight(for: 30.2) == 31)
        #expect(ComposerShellMetrics.resolvedInputHeight(for: 63.2) == 64)
        #expect(ComposerShellMetrics.resolvedInputHeight(for: 140) == 96)
    }
}
