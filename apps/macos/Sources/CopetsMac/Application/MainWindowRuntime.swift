import AppKit
import Combine
import ObjectiveC
import os
import QuartzCore
import SwiftUI
import UserNotifications

enum MainWindowTitlebarZoomPolicy {
    static let topEdgeHeight: CGFloat = 12

    static func shouldToggleZoom(
        clickCount: Int,
        locationY: CGFloat,
        contentHeight: CGFloat
    ) -> Bool {
        guard clickCount == 2, contentHeight > 0 else { return false }
        return locationY >= contentHeight - topEdgeHeight
            && locationY <= contentHeight
    }
}

enum MainWindowLevelPolicy {
    static func level(isPinned: Bool) -> NSWindow.Level {
        isPinned ? .floating : .normal
    }
}

enum MainWindowActivationPolicy {
    static func shouldPresentMainWindow(detachedChatWindowIsKey: Bool) -> Bool {
        !detachedChatWindowIsKey
    }
}

@MainActor
enum MainWindowForegrounding {
    /// An explicit menu/Dock request must also order the window while another
    /// application is active. Activation is asynchronous; ordinary ordering
    /// alone can leave the window behind the previously active application.
    static func present(_ window: NSWindow, activate: () -> Void) {
        if window.isMiniaturized { window.deminiaturize(nil) }
        window.makeKeyAndOrderFront(nil)
        window.orderFrontRegardless()
        activate()
    }
}

enum MainWindowInitialLayout {
    static let idealContentSize = NSSize(width: 1_480, height: 900)
    static let firstRunContentSize = NSSize(width: 952, height: 695)
    /// Only a floor for the *initial* window size. The resizable minimum is
    /// derived from the visible columns by `MainWindowMinimumSizePolicy`, so
    /// collapsing a sidebar can make the window smaller than this.
    static let minimumContentSize = NSSize(width: 900, height: 560)
    static let maximumVisibleFraction: CGFloat = 0.92

    static func contentSize(for visibleFrame: NSRect, firstRun: Bool = false) -> NSSize {
        let ideal = firstRun ? firstRunContentSize : idealContentSize
        return NSSize(
            width: max(
                minimumContentSize.width,
                min(ideal.width, floor(visibleFrame.width * maximumVisibleFraction))
            ),
            height: max(
                minimumContentSize.height,
                min(ideal.height, floor(visibleFrame.height * maximumVisibleFraction))
            )
        )
    }
}

/// The window minimum is the sum of the minimum thicknesses of the parts that
/// are currently visible, not a fixed size for the whole window. AppKit's
/// `NSSplitViewItem.minimumThickness` only constrains panes *inside* the split
/// view; on its own it lets the window shrink further and clip the transcript.
/// Keep one derived window floor and refresh it whenever a column collapses.
enum MainWindowMinimumSizePolicy {
    /// Work/Task outline column. Also used as the split item's minimumThickness.
    static let workColumnMinimumWidth: CGFloat = 189
    static let workColumnDefaultWidth: CGFloat = 284
    /// Conversation transcript plus composer. The optional 324pt detail rail
    /// is an overlay that hides itself in narrow viewports, so it is not part
    /// of the floor.
    ///
    /// Below `ComposerToolbarDensity.restoreAbove` the toolbar drops its
    /// captions: usage percentage loses its ring caption, and permission /
    /// model collapse to icon-only (both driven by `toolbarCompact`). That
    /// compact form is what keeps the composer inside the glass shell at this
    /// 360pt floor, so the window can shrink without clipping the `+` or the
    /// editor placeholder.
    static let transcriptMinimumWidth: CGFloat = 360
    static let minimumContentHeight: CGFloat = 480
    /// Keep in sync with `MainWindowContentView`'s labelled rail width.
    static let labelledNavigationRailWidth: CGFloat = 168

    static func contentMinSize(workColumnCollapsed: Bool, navigationShowsLabels: Bool) -> NSSize {
        let navigationWidth = navigationShowsLabels
            ? labelledNavigationRailWidth
            : MainNavigationRailLayout.width
        let columns = (workColumnCollapsed ? 0 : workColumnMinimumWidth) + transcriptMinimumWidth
        return NSSize(
            width: navigationWidth + columns + MainWindowPageLayoutMetrics.outerPadding * 2,
            height: minimumContentHeight
        )
    }

    /// Startup state: the Work column is visible and the rail is compact.
    static var defaultContentMinSize: NSSize {
        contentMinSize(workColumnCollapsed: false, navigationShowsLabels: false)
    }
}

@MainActor
final class MainWindowPresentationState: ObservableObject {
    static let shared = MainWindowPresentationState()

    @Published private(set) var isPinned = false

    func setPinned(_ isPinned: Bool) {
        guard self.isPinned != isPinned else { return }
        self.isPinned = isPinned
    }
}

/// Holds SwiftUI's FocusBridge key-view-loop walk during window gestures.
///
/// Runtime facts measured on this machine (macOS 27 SDK), not assumptions:
/// - `NSView._recursiveSetDefaultKeyViewLoop` has type encoding `@16@0:8`:
///   it RETURNS an object. Replacing it with a Void-returning IMP is ABI-wrong.
/// - `NSClassFromString("NSHostingView")` is nil. Real classes are mangled
///   generics (`_TtGC7SwiftUI13NSHostingViewVS_4Text_`) plus their KVO
///   subclasses, and each has its OWN override of the selector.
/// - A standalone probe showed one root recursion enters the base IMP once
///   and hosting IMPs 21 times, so patching only NSView misses ~95% of the
///   walk. A 90s interaction sample recorded 404 base / 205 hosting entries.
///
/// The gate patches the base Method and every loaded hosting class Method,
/// then patches newly minted hosting classes on first use. Inside a
/// `MainWindow` it drops every walk except inside a short rebuild window
/// opened by an explicit `recalculateKeyViewLoop()` (gesture end, activation,
/// Tab). The idle SwiftUI preference flood therefore costs one ObjectIdentifier
/// lookup and one lock, not an O(views) Tab-chain walk every 100ms. Class-name
/// checks are cached per Class, so the hot path never re-runs `class_getName`
/// or substring matching. Other windows and off-main-thread calls keep the
/// original IMP.
private final class FocusBridgeKeyViewLoopGate: @unchecked Sendable {
    static let shared = FocusBridgeKeyViewLoopGate()

    private typealias RecursiveIMP =
        @convention(c) (AnyObject, Selector) -> UnsafeMutableRawPointer?

    /// An ObjC object cannot be captured by a MainActor isolation probe
    /// directly; this box keeps the probe free of non-Sendable captures.
    private final class Target: @unchecked Sendable {
        let object: AnyObject
        init(_ object: AnyObject) { self.object = object }
    }

    private let lock = NSLock()
    private let selector = NSSelectorFromString("_recursiveSetDefaultKeyViewLoop")
    private var isInstalled = false
    private var suppressUntil: TimeInterval = 0
    private var rebuildWindowUntil: TimeInterval = 0
    private var baseMethod: Method?
    private var installedMethods: Set<OpaquePointer> = []
    // An inherited method may be overridden after SwiftUI realizes the class.
    // Only those hosting classes need another method lookup on a later walk.
    private enum Discovery { case settled, inheritedHostingMethod(Method?) }
    @MainActor private var discoveryByClass: [ObjectIdentifier: Discovery] = [:]
    /// objc_getClassList grows monotonically as SwiftUI realizes generic
    /// hosting classes. Skip the full sweep when the class count is unchanged;
    /// newly gained overrides on an existing class are still picked up by
    /// `discoverIfNeeded` on the next walk.
    @MainActor private var lastScannedClassCount = 0

    private var seen = 0
    private var seenBase = 0
    private var seenHosting = 0
    private var suppressed = 0

    private static let logger = Logger(subsystem: "com.corptie.mac", category: "key-view-loop")
    private static let traceQueue = DispatchQueue(label: "com.corptie.key-view-loop.trace", qos: .utility)
    private let diagnostics = DispatchSource.makeUserDataAddSource(queue: FocusBridgeKeyViewLoopGate.traceQueue)
    private let discoveryRequests = DispatchSource.makeUserDataAddSource(queue: .main)

    private init() {
        diagnostics.setEventHandler { [weak self] in self?.writeCounters() }
        discoveryRequests.setEventHandler { [weak self] in
            MainActor.assumeIsolated { self?.patchLoadedHostingClasses() }
        }
        diagnostics.resume()
        discoveryRequests.resume()
    }

    /// unified logging is not readable from an agent session on this machine,
    /// so mirror the counters into a plain file that can be inspected without
    /// elevated privileges. Writes run on the serial diagnostic queue.
    private static let tracePath: String = {
        let directory = NSHomeDirectory() + "/Library/Logs/Corptie"
        try? FileManager.default.createDirectory(atPath: directory,
                                                  withIntermediateDirectories: true)
        return directory + "/kvl-gate.log"
    }()

    // MARK: - Gesture window

    func extendSuppression(_ seconds: TimeInterval = 0.25) {
        let deadline = Date().timeIntervalSinceReferenceDate + seconds
        lock.lock()
        if deadline > suppressUntil { suppressUntil = deadline }
        lock.unlock()
    }

    func clearSuppression() {
        let deadline = Date().timeIntervalSinceReferenceDate + 0.25
        lock.lock()
        suppressUntil = 0
        // Open a short rebuild window instead of unblocking one arbitrary
        // walk: a real `recalculateKeyViewLoop()` fans out to every hosting
        // root, so all of those walks must pass together.
        if deadline > rebuildWindowUntil { rebuildWindowUntil = deadline }
        lock.unlock()
    }

    /// Gestures drop every walk. Outside a gesture SwiftUI still requests a
    /// full walk on every preferences change (thousands during startup), so
    /// only an explicit `recalculateKeyViewLoop()` opens a window in which
    /// walks pass. Idle time costs no O(views) Tab-chain rebuild at all.
    private func shouldSuppressWalk(now: TimeInterval, inLiveResize: Bool) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        if inLiveResize || now < suppressUntil { return true }
        return now > rebuildWindowUntil
    }

    // MARK: - Installation

    @MainActor func installOnce() {
        lock.lock()
        guard !isInstalled else { lock.unlock(); return }
        isInstalled = true
        lock.unlock()

        guard let base = class_getInstanceMethod(NSView.self, selector) else { return }
        lock.lock()
        baseMethod = base
        installedMethods.insert(base)
        lock.unlock()

        install(original: method_getImplementation(base), on: base, isHosting: false)
        patchLoadedHostingClasses()

        lock.lock()
        let count = installedMethods.count
        lock.unlock()
        Self.logger.notice("kvl installed patchedMethods=\(count)")
        Self.traceQueue.async { self.trace("installed patchedMethods=\(count)") }
    }

    @MainActor private func patchLoadedHostingClasses() {
        let estimated = Int(objc_getClassList(nil, 0))
        guard estimated > lastScannedClassCount else { return }
        let buffer = UnsafeMutablePointer<AnyClass>.allocate(capacity: estimated)
        buffer.initialize(repeating: NSObject.self, count: estimated)
        let list = AutoreleasingUnsafeMutablePointer<AnyClass>(buffer)
        let actual = Int(objc_getClassList(list, Int32(estimated)))
        // The runtime returns the total class count even if the buffer filled.
        // In that case it supplied an arbitrary subset. Retry on the main queue.
        lastScannedClassCount = min(actual, estimated)
        for i in 0..<lastScannedClassCount {
            discoverIfNeeded(buffer[i])
        }
        buffer.deinitialize(count: estimated)
        buffer.deallocate()
        if actual > estimated { discoveryRequests.add(data: 1) }
    }

    /// New generic hosting classes (and KVO-derived subclasses) appear after
    /// installation. Patch them on first use so a newly mounted SwiftUI root
    /// never escapes the gate.
    @MainActor private func discoverIfNeeded(_ cls: AnyClass) {
        let id = ObjectIdentifier(cls)
        let previous = discoveryByClass[id]
        switch previous {
        case .settled: return
        case .inheritedHostingMethod: break
        case nil:
            guard String(cString: class_getName(cls)).contains("NSHostingView") else {
                discoveryByClass[id] = .settled
                return
            }
        }
        // Deduplicate by Method, not by class: several SwiftUI hosting classes
        // (and their KVO subclasses) share one inherited Method, and a class
        // that had no own override during the startup sweep may gain one after
        // it is realized. Re-scanning must be able to pick those up.
        let current = class_getInstanceMethod(cls, selector)
        if case let .inheritedHostingMethod(known) = previous, known == current { return }
        guard let method = current else {
            discoveryByClass[id] = .inheritedHostingMethod(nil)
            return
        }
        if let parent = class_getSuperclass(cls), method != class_getInstanceMethod(parent, selector) {
            discoveryByClass[id] = .settled
        } else {
            discoveryByClass[id] = .inheritedHostingMethod(method)
        }
        lock.lock()
        let base = baseMethod
        let alreadyInstalled = installedMethods.contains(method)
        if method != base, !alreadyInstalled { installedMethods.insert(method) }
        lock.unlock()
        guard method != base, !alreadyInstalled else { return }

        install(original: method_getImplementation(method), on: method, isHosting: true)
    }

    private func install(original: IMP, on method: Method, isHosting: Bool) {
        let selector = self.selector
        let originalFn = unsafeBitCast(original, to: RecursiveIMP.self)
        let block: @convention(block) (AnyObject) -> UnsafeMutableRawPointer? = { object in
            let gate = FocusBridgeKeyViewLoopGate.shared
            gate.noteSeen(isHosting: isHosting)
            guard Thread.isMainThread else { return originalFn(object, selector) }

            let target = Target(object)
            let shouldSuppress: Bool = MainActor.assumeIsolated {
                if let cls: AnyClass = object_getClass(target.object) { gate.discoverIfNeeded(cls) }
                guard let view = target.object as? NSView,
                      let window = view.window,
                      window is MainWindow else { return false }
                return gate.shouldSuppressWalk(
                    now: Date().timeIntervalSinceReferenceDate,
                    inLiveResize: window.inLiveResize
                )
            }
            guard shouldSuppress else {
                return originalFn(object, selector)
            }
            gate.noteSuppressed()
            // The walk is dropped for this frame. Returning a valid object
            // keeps the `@16@0:8` contract intact for any caller that reads it.
            return Unmanaged.passUnretained(object).toOpaque()
        }
        method_setImplementation(method, imp_implementationWithBlock(block))
    }

    // MARK: - Observability

    private func trace(_ message: String) {
        let line = "\(Date().timeIntervalSince1970) pid=\(ProcessInfo.processInfo.processIdentifier) \(message)\n"
        guard let data = line.data(using: .utf8) else { return }
        if let handle = FileHandle(forWritingAtPath: Self.tracePath) {
            handle.seekToEndOfFile()
            try? handle.write(contentsOf: data)
            try? handle.close()
        } else {
            try? data.write(to: URL(fileURLWithPath: Self.tracePath))
        }
    }

    private func noteSeen(isHosting: Bool) {
        lock.lock()
        seen += 1
        if isHosting { seenHosting += 1 } else { seenBase += 1 }
        let shouldLog = seen % 2_000 == 0
        lock.unlock()
        if shouldLog {
            // Merge requests when a walk crosses several reporting intervals.
            diagnostics.add(data: 1)
            discoveryRequests.add(data: 1)
        }
    }

    private func writeCounters() {
        lock.lock()
        let snapshot = (seen, seenBase, seenHosting, suppressed, installedMethods.count)
        lock.unlock()
        Self.logger.notice(
            "kvl entries=\(snapshot.0) base=\(snapshot.1) hosting=\(snapshot.2) suppressed=\(snapshot.3) patchedMethods=\(snapshot.4)")
        trace("entries=\(snapshot.0) base=\(snapshot.1) hosting=\(snapshot.2) suppressed=\(snapshot.3) patchedMethods=\(snapshot.4)")
    }

    private func noteSuppressed() {
        lock.lock()
        suppressed += 1
        lock.unlock()
    }
}

/// Restores the standard title-bar double-click maximize/restore interaction
/// for the full-size transparent title bar. SwiftUI owns the content under the
/// title bar, so NSWindow's default empty-title-bar handler never sees it.
@MainActor
class MainWindow: NSWindow {
    weak var compactWindowControls: CompactWindowControlsView?

    /// Every live-resize layout pass makes AppKit rebuild the whole window's
    /// key view loop (`NSView._layoutSubtreeWithOldSize` →
    /// `_recursiveSetDefaultKeyViewLoop` → SwiftUI
    /// `FocusBridge.updateDefaultKeyViewLoop`). That walk is O(views) and
    /// reaches every row of the AppKit timeline, so dragging gets slower as
    /// history grows.
    ///
    /// `autorecalculatesKeyViewLoop = false` only stops NSWindow's automatic
    /// rebuild. SwiftUI sends the NSView selector itself, starting at each
    /// `NSHostingView` root — a content-view override is never on that path
    /// (a 90s interaction sample recorded zero calls into it).
    /// `FocusBridgeKeyViewLoopGate` intercepts the real entry points instead;
    /// this window supplies the gesture state and the explicit rebuild
    /// moments (resize end, activation, Tab) that are the only times a
    /// Tab-chain walk is worth its O(views) cost.
    private var keyViewLoopResizeObserver: NSObjectProtocol?
    private var keyViewLoopMoveObserver: NSObjectProtocol?
    private var keyViewLoopActivationObserver: NSObjectProtocol?

    override init(contentRect: NSRect, styleMask style: NSWindow.StyleMask,
                  backing backingStoreType: NSWindow.BackingStoreType, defer flag: Bool) {
        super.init(contentRect: contentRect, styleMask: style,
                   backing: backingStoreType, defer: flag)
        autorecalculatesKeyViewLoop = false
        FocusBridgeKeyViewLoopGate.shared.installOnce()
        // Moving a window never enters inLiveResize, yet every move triggers a
        // fresh FocusBridge walk. Each didMove extends the gesture deadline;
        // it expires on its own once movement stops.
        keyViewLoopMoveObserver = NotificationCenter.default.addObserver(
            forName: NSWindow.didMoveNotification,
            object: self,
            queue: .main
        ) { _ in
            MainActor.assumeIsolated {
                FocusBridgeKeyViewLoopGate.shared.extendSuppression()
            }
        }
        // Activation is the moment a user is most likely to start Tab
        // navigation, and the hierarchy may have changed while we were
        // unfocused. Rebuild once here instead of on every idle preference
        // change.
        keyViewLoopActivationObserver = NotificationCenter.default.addObserver(
            forName: NSWindow.didBecomeKeyNotification,
            object: self,
            queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated { self?.recalculateKeyViewLoop() }
        }
        keyViewLoopResizeObserver = NotificationCenter.default.addObserver(
            forName: NSWindow.didEndLiveResizeNotification,
            object: self,
            queue: .main
        ) { [weak self] _ in
            // `inLiveResize` can still be true while the notification is
            // delivered; deferring one turn keeps the rebuild off the last
            // drag frame and restores Tab navigation after the gesture.
            DispatchQueue.main.async { [weak self] in
                MainActor.assumeIsolated { self?.recalculateKeyViewLoop() }
            }
        }
    }

    isolated deinit {
        if let keyViewLoopResizeObserver {
            NotificationCenter.default.removeObserver(keyViewLoopResizeObserver)
        }
        if let keyViewLoopMoveObserver {
            NotificationCenter.default.removeObserver(keyViewLoopMoveObserver)
        }
        if let keyViewLoopActivationObserver {
            NotificationCenter.default.removeObserver(keyViewLoopActivationObserver)
        }
    }

    override func recalculateKeyViewLoop() {
        guard !inLiveResize else { return }
        FocusBridgeKeyViewLoopGate.shared.clearSuppression()
        super.recalculateKeyViewLoop()
    }

    override func sendEvent(_ event: NSEvent) {
        // Tab is the one operation that actually consumes the key view loop.
        // Rebuild just before AppKit handles it so navigation reflects the
        // current hierarchy even without a resize or activation in between.
        if event.type == .keyDown, event.keyCode == 48 { // kVK_Tab
            recalculateKeyViewLoop()
        }
        if event.type == .leftMouseDown, !isOverStandardWindowButton(event),
           compactWindowControls?.button(at: event.locationInWindow) == nil {
            MainWindowMouseActivation.prepare(event, window: self,
                applicationIsActive: NSApp.isActive, modalWindow: NSApp.modalWindow) {
                NSApp.activate(ignoringOtherApps: true)
            }
        }
        if event.type == .leftMouseDown, attachedSheet == nil,
           let button = compactWindowControls?.button(at: event.locationInWindow) {
            button.mouseDown(with: event)
            return
        }
        if event.type == .leftMouseDown,
           let contentView,
           MainWindowTitlebarZoomPolicy.shouldToggleZoom(
               clickCount: event.clickCount,
               locationY: contentView.convert(event.locationInWindow, from: nil).y,
               contentHeight: contentView.bounds.height
           ),
           !isOverStandardWindowButton(event) {
            zoom(nil)
            return
        }
        if event.type == .leftMouseDown,
           event.clickCount == 1,
           attachedSheet == nil,
           event.modifierFlags.intersection([.command, .control, .option, .shift]).isEmpty,
           let contentView,
           !isOverStandardWindowButton(event),
           MainWindowBackgroundDragPolicy.canDrag(
               at: event.locationInWindow,
               in: contentView
           ) {
            performDrag(with: event)
            return
        }
        super.sendEvent(event)
    }

    private func isOverStandardWindowButton(_ event: NSEvent) -> Bool {
        let buttonTypes: [NSWindow.ButtonType] = [
            .closeButton,
            .miniaturizeButton,
            .zoomButton
        ]
        return buttonTypes.contains { buttonType in
            guard let button = standardWindowButton(buttonType), !button.isHidden else {
                return false
            }
            return button.bounds.contains(
                button.convert(event.locationInWindow, from: nil)
            )
        }
    }
}

/// Complete activation before a custom drag consumes the original mouse-down.
/// Command-click and modal/sheet routing retain AppKit's background behavior.
@MainActor
enum MainWindowMouseActivation {
    static func prepare(_ event: NSEvent, window: NSWindow, applicationIsActive: Bool,
                        modalWindow: NSWindow?, activate: () -> Void) {
        guard event.type == .leftMouseDown, !event.modifierFlags.contains(.command),
              window.attachedSheet == nil, window.canBecomeKey,
              modalWindow == nil || modalWindow === window else { return }
        if !applicationIsActive { activate() }
        if !window.isKeyWindow { window.makeKey() }
    }
}

/// Native scroll containers consume empty clicks before SwiftUI backgrounds.
/// Only their unoccupied canvas is draggable; descendants inside cells and all
/// native input controls keep their ordinary mouse handling.
@MainActor
enum MainWindowBackgroundDragPolicy {
    static func canDrag(at windowPoint: NSPoint, in contentView: NSView) -> Bool {
        guard contentView.window != nil,
              contentView.bounds.insetBy(dx: 4, dy: 4).contains(contentView.convert(windowPoint, from: nil)),
              let hit = contentView.hitTest(contentView.superview?.convert(windowPoint, from: nil) ?? windowPoint)
        else { return false }
        var ancestor: NSView? = hit
        var isScrollCanvas = false
        while let view = ancestor {
            if view is NSTextView || view is NSScroller { return false }
            if view is NSControl, !(view is NSTableView) { return false }
            if view is NSTableCellView, view !== hit { return false }
            if let scroll = view as? NSScrollView {
                isScrollCanvas = true
                if hit === scroll.documentView,
                   scroll.documentView?.subviews.first is IntrinsicHeightTableView {
                    return true
                }
            }
            if view === contentView { break }
            ancestor = view.superview
        }
        // SwiftUI owns gestures in its hosting leaves. Its background drag
        // surface handles empty regions without competing with foreground UI.
        return isScrollCanvas && (hit is NSClipView || hit is NSTableView
            || type(of: hit) == NSView.self || hit is NSTableCellView)
    }
}

/// Hosts the leading controls in AppKit's actual title-bar hierarchy. A content
/// view drawn beneath a full-size transparent title bar is still subject to the
/// window's drag-region event routing, even when its SwiftUI controls are
/// visible. A native accessory receives mouse events before that routing.
@MainActor
final class MainWindowLeadingChromeAccessoryController: NSTitlebarAccessoryViewController {
    let hostingView: NSHostingView<MainWindowFixedChromeView>

    init(rootView: MainWindowFixedChromeView = MainWindowFixedChromeView()) {
        hostingView = NSHostingView(rootView: rootView)
        super.init(nibName: nil, bundle: nil)

        layoutAttribute = .left
        hostingView.sizingOptions = []
        hostingView.frame = NSRect(x: 0, y: 0, width: 24, height: 22)
        hostingView.autoresizingMask = []
        hostingView.layerContentsRedrawPolicy = .onSetNeedsDisplay
        view = hostingView
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }
}

enum MainWindowResizeTrace {
    private static let log = OSLog(
        subsystem: "com.corptie.mac",
        category: "MainWindowResizePerformance"
    )

    static func beginSession(_ reason: String) -> OSSignpostID {
        let id = OSSignpostID(log: log)
        os_signpost(.begin, log: log, name: "ResizeSession", signpostID: id, "%{public}@", reason)
        return id
    }

    static func endSession(_ id: OSSignpostID) {
        os_signpost(.end, log: log, name: "ResizeSession", signpostID: id)
    }


}

@MainActor
final class MainWindowResizeState: ObservableObject {
    @Published fileprivate(set) var isLiveResize = false
}

/// The hosting view follows native autoresizing. Resize notifications only
/// suppress unrelated animations; they never schedule or delay geometry.
@MainActor
final class MainWindowSurfaceContainer<Content: View>: NSView {
    private enum ResizeReason: Hashable {
        case liveResize
        case fullScreenTransition
    }

    private let hostingView: NSHostingView<Content>
    private let resizeState: MainWindowResizeState
    private var resizeReasons = Set<ResizeReason>()
    private var windowNotificationTokens: [NSObjectProtocol] = []
    private var resizeTraceID: OSSignpostID?

    var renderedContentSize: NSSize { hostingView.frame.size }
    var presentedContentFrame: NSRect { hostingView.frame }
    var contentUsesIdentityTransform: Bool {
        (hostingView.layer?.affineTransform() ?? .identity) == .identity
    }

    init(rootView: Content, resizeState: MainWindowResizeState) {
        hostingView = NSHostingView(rootView: rootView)
        self.resizeState = resizeState
        super.init(frame: .zero)
        wantsLayer = true
        layer?.masksToBounds = true
        layer?.backgroundColor = NSColor.windowBackgroundColor.cgColor
        hostingView.sizingOptions = []
        hostingView.autoresizingMask = [.width, .height]
        addSubview(hostingView)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        removeWindowObservers()
        guard let window else { return }
        let center = NotificationCenter.default
        for (name, reason, begins) in [
            (NSWindow.willEnterFullScreenNotification, ResizeReason.fullScreenTransition, true),
            (NSWindow.didEnterFullScreenNotification, ResizeReason.fullScreenTransition, false),
            (NSWindow.willExitFullScreenNotification, ResizeReason.fullScreenTransition, true),
            (NSWindow.didExitFullScreenNotification, ResizeReason.fullScreenTransition, false)
        ] {
            windowNotificationTokens.append(center.addObserver(forName: name, object: window, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated {
                    if begins { self?.beginResize(for: reason) }
                    else { self?.endResize(for: reason) }
                }
            })
        }
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        layer?.backgroundColor = NSColor.windowBackgroundColor.cgColor
    }

    override func viewWillStartLiveResize() {
        super.viewWillStartLiveResize()
        beginResize(for: .liveResize)
    }

    override func viewDidEndLiveResize() {
        super.viewDidEndLiveResize()
        endResize(for: .liveResize)
    }

    /// A content-view override of `_recursiveSetDefaultKeyViewLoop` used to
    /// live here. A 90s interaction sample recorded zero calls into it:
    /// SwiftUI's FocusBridge starts the walk at each NSHostingView root, so it
    /// never passes through the content view. The interception now lives in
    /// `FocusBridgeKeyViewLoopGate`; keeping a second, Void-signature override
    /// here would also violate the selector's `@16@0:8` return contract.

    private func beginResize(for reason: ResizeReason) {
        let wasResizing = !resizeReasons.isEmpty
        resizeReasons.insert(reason)
        guard !wasResizing else { return }
        resizeState.isLiveResize = true
        resizeTraceID = MainWindowResizeTrace.beginSession(
            reason == .liveResize ? "liveResize" : "fullScreenTransition")
    }

    private func endResize(for reason: ResizeReason) {
        guard resizeReasons.remove(reason) != nil, resizeReasons.isEmpty else { return }
        resizeState.isLiveResize = false
        if let resizeTraceID { MainWindowResizeTrace.endSession(resizeTraceID) }
        resizeTraceID = nil
    }

    private func removeWindowObservers() {
        windowNotificationTokens.forEach(NotificationCenter.default.removeObserver)
        windowNotificationTokens.removeAll()
        for reason in resizeReasons { endResize(for: reason) }
    }
}

typealias LiveResizeHostingView<Content: View> = MainWindowSurfaceContainer<Content>
