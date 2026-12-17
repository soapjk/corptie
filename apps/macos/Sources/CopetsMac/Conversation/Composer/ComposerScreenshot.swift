import AppKit
@preconcurrency import ScreenCaptureKit

/// A single, user-initiated capture. Nothing is written until a crop is accepted.
@MainActor
final class ComposerScreenshot: NSObject {
    private static weak var active: ComposerScreenshot?
    private let requestAccess: () -> Bool
    private weak var sourceWindow: NSWindow?
    private var task: Task<Void, Never>?
    private(set) var panels: [ScreenshotPanel] = []

    /// An opaque selection panel hides its own composer from the window server.
    /// Only this window still owns an active interaction while fully covered.
    static func isCovering(_ window: NSWindow) -> Bool {
        guard let active, active.sourceWindow === window else { return false }
        return !active.panels.isEmpty
    }

    init(requestAccess: @escaping () -> Bool = { CGPreflightScreenCaptureAccess() || CGRequestScreenCaptureAccess() }) {
        self.requestAccess = requestAccess
        super.init()
    }

    func start(onCapture: @escaping (ComposerImagePasteboard.Snapshot) -> Void,
               onFailure: @escaping (String) -> Void) {
        guard Self.active == nil else { return }
        Self.active = self
        let origin = NSApp.keyWindow ?? NSApp.mainWindow
        // Leave menu tracking before asking for access or sampling any display.
        task = Task {
            guard !Task.isCancelled else { return }
            let allowed = requestAccess()
            guard !Task.isCancelled else { return }
            guard allowed else {
                cancel()
                onFailure(L10n("请在系统设置的「隐私与安全性」中允许 Corptie 录制屏幕，然后重试。"))
                return
            }
            let center = NotificationCenter.default
            for name in [NSApplication.didChangeScreenParametersNotification, NSApplication.didResignActiveNotification] {
                center.addObserver(self, selector: #selector(interrupted), name: name, object: nil)
            }
            NSWorkspace.shared.notificationCenter.addObserver(self, selector: #selector(interrupted),
                name: NSWorkspace.activeSpaceDidChangeNotification, object: nil)
            do {
                let frames = try await Self.captureScreens()
                guard !Task.isCancelled else { return }
                guard let origin, NSApp.isActive, (NSApp.keyWindow ?? NSApp.mainWindow) === origin else {
                    cancel()
                    return
                }
                task = nil
                present(frames, over: origin, onCapture: onCapture, onFailure: onFailure)
            } catch {
                guard !Task.isCancelled else { return }
                cancel()
                onFailure(L10n("无法截取屏幕，请检查屏幕录制权限后重试。"))
            }
        }
    }

    struct Frame {
        let bounds: CGRect
        let visibleFrame: CGRect
        let image: CGImage
    }

    private static func captureScreens() async throws -> [Frame] {
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
        var frames: [Frame] = []
        let menus = content.windows.filter {
            $0.owningApplication?.processID == ProcessInfo.processInfo.processIdentifier &&
                $0.windowLayer == Int(CGWindowLevelForKey(.popUpMenuWindow))
        }
        // Finish all snapshots before ordering any overlay onto the desktop.
        for screen in NSScreen.screens {
            try Task.checkCancellation()
            guard let number = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber,
                  let display = content.displays.first(where: { $0.displayID == number.uint32Value })
            else { throw CocoaError(.fileReadUnknown) }
            let filter = SCContentFilter(display: display, excludingWindows: menus)
            let config = SCStreamConfiguration()
            config.showsCursor = false
            config.width = Int((screen.frame.width * screen.backingScaleFactor).rounded())
            config.height = Int((screen.frame.height * screen.backingScaleFactor).rounded())
            let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
            frames.append(Frame(bounds: screen.frame, visibleFrame: screen.visibleFrame, image: image))
        }
        guard !frames.isEmpty else { throw CocoaError(.fileReadUnknown) }
        return frames
    }

    func present(_ frames: [Frame], over window: NSWindow,
                 onCapture: @escaping (ComposerImagePasteboard.Snapshot) -> Void,
                 onFailure: @escaping (String) -> Void) {
        guard Self.active == nil || Self.active === self, panels.isEmpty, !frames.isEmpty else { return }
        Self.active = self
        sourceWindow = window
        for name in [NSWindow.willCloseNotification, NSWindow.didMiniaturizeNotification] {
            NotificationCenter.default.addObserver(self, selector: #selector(interrupted), name: name, object: window)
        }
        for frame in frames {
            let visible = frame.visibleFrame.offsetBy(dx: -frame.bounds.minX, dy: -frame.bounds.minY)
            let overlay = ScreenshotOverlay(size: frame.bounds.size, visibleArea: visible, image: frame.image)
            overlay.onBegin = { [weak self] sender in
                for panel in self?.panels ?? [] where panel.contentView !== sender {
                    panel.overlay?.clearSelection()
                }
            }
            overlay.onCancel = { [weak self] in self?.cancel() }
            overlay.onConfirm = { [weak self] crop in
                guard let self, Self.active === self else { return }
                cancel()
                guard let crop else {
                    onFailure(L10n("无法截取选区，请重新截图。"))
                    return
                }
                onCapture(.init(items: [[.screenshot(crop)]]))
            }
            let panel = ScreenshotPanel(contentRect: frame.bounds, styleMask: .borderless, backing: .buffered, defer: false)
            panel.isReleasedWhenClosed = false
            panel.hasShadow = false
            panel.animationBehavior = .none
            panel.level = .screenSaver
            panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
            panel.contentView = overlay
            panel.setFrame(frame.bounds, display: false)
            panels.append(panel)
        }
        for panel in panels { panel.orderFront(nil) }
        let current = panels.first { $0.frame.contains(NSEvent.mouseLocation) } ?? panels.first
        current?.makeKey()
    }

    @objc private func interrupted(_ notification: Notification) { dismiss(restoreFocus: false) }

    func cancel() { dismiss(restoreFocus: true) }

    private func dismiss(restoreFocus: Bool) {
        guard Self.active === self else { return }
        Self.active = nil
        task?.cancel()
        task = nil
        NotificationCenter.default.removeObserver(self)
        NSWorkspace.shared.notificationCenter.removeObserver(self)
        let shouldRestore = restoreFocus && NSApp.isActive && panels.contains(where: \.isKeyWindow)
        for panel in panels {
            panel.orderOut(nil)
            panel.contentView = nil
            panel.close()
        }
        panels.removeAll()
        if shouldRestore, sourceWindow?.isVisible == true, sourceWindow?.isOnActiveSpace == true { sourceWindow?.makeKey() }
        sourceWindow = nil
    }
}

final class ScreenshotPanel: NSPanel {
    override var canBecomeKey: Bool { true }
    var overlay: ScreenshotOverlay? { contentView as? ScreenshotOverlay }

    override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect { frameRect }

    override func sendEvent(_ event: NSEvent) {
        if event.type == .keyDown {
            switch event.keyCode {
            case 53: overlay?.onCancel(); return
            case 36, 76: overlay?.confirm(); return
            default: break
            }
        }
        super.sendEvent(event)
    }
}
