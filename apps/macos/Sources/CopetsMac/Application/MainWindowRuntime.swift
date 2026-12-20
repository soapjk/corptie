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
    /// Leave room for the native lights, avatar, compact selector and three
    /// 28pt actions on one line, even after the username has collapsed.
    static let projectColumnMinimumWidth: CGFloat = 312
    static let projectColumnDefaultWidth: CGFloat = 352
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

    static func contentMinSize(projectColumnCollapsed: Bool, navigationShowsLabels: Bool,
                               projectWidth: CGFloat = projectColumnDefaultWidth,
                               dividerThickness: CGFloat = 1) -> NSSize {
        let project = projectColumnCollapsed ? 0 : max(projectColumnMinimumWidth, projectWidth) + dividerThickness
        let columns = project + transcriptMinimumWidth
        return NSSize(
            width: columns + MainWindowPageLayoutMetrics.outerPadding * 2,
            height: minimumContentHeight
        )
    }

    /// Startup state: the Project column is visible and the rail is compact.
    static var defaultContentMinSize: NSSize {
        contentMinSize(projectColumnCollapsed: false, navigationShowsLabels: false)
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
/// Discover hosting overrides on the window's mounted view classes. SwiftUI may
/// introduce a new specialization when another page opens. Refresh at gesture
/// and focus boundaries, and discover inherited overrides on first use.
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
    private init() {}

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

        install(original: method_getImplementation(base), on: base)
    }

    @MainActor func discoverHostingViews(in window: NSWindow) {
        guard isInstalled, let content = window.contentView else { return }
        var views = [content.superview ?? content]
        var classes = Set<ObjectIdentifier>()
        while let view = views.popLast() {
            var cls: AnyClass? = object_getClass(view)
            while let current = cls, current !== NSView.self,
                  classes.insert(ObjectIdentifier(current)).inserted {
                discoverIfNeeded(current)
                cls = class_getSuperclass(current)
            }
            views.append(contentsOf: view.subviews)
        }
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

        install(original: method_getImplementation(method), on: method)
    }

    private func install(original: IMP, on method: Method) {
        let selector = self.selector
        let originalFn = unsafeBitCast(original, to: RecursiveIMP.self)
        let block: @convention(block) (AnyObject) -> UnsafeMutableRawPointer? = { object in
            let gate = FocusBridgeKeyViewLoopGate.shared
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
            // The walk is dropped for this frame. Returning a valid object
            // keeps the `@16@0:8` contract intact for any caller that reads it.
            return Unmanaged.passUnretained(object).toOpaque()
        }
        method_setImplementation(method, imp_implementationWithBlock(block))
    }
}

/// Restores the standard title-bar double-click maximize/restore interaction
/// for the full-size transparent title bar. SwiftUI owns the content under the
/// title bar, so NSWindow's default empty-title-bar handler never sees it.
@MainActor
class MainWindow: NSWindow {
    #if CORPTIE_RESIZE_PROFILE
    weak var resizeProfiler: (any WindowResizeProfiling)?
    #endif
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
    private var keyViewLoopResizeStartObserver: NSObjectProtocol?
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
        // Mouse activation can immediately turn into a window drag. The first
        // Tab already rebuilds the loop before dispatch, so avoid walking every
        // hosting view synchronously on this mouse-down.
        keyViewLoopActivationObserver = NotificationCenter.default.addObserver(
            forName: NSWindow.didBecomeKeyNotification,
            object: self,
            queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self else { return }
                if let event = NSApp.currentEvent, event.window === self, event.type == .leftMouseDown {
                    return
                }
                self.recalculateKeyViewLoop()
            }
        }
        keyViewLoopResizeStartObserver = NotificationCenter.default.addObserver(
            forName: NSWindow.willStartLiveResizeNotification, object: self, queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated {
                if let self { FocusBridgeKeyViewLoopGate.shared.discoverHostingViews(in: self) }
            }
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
        if let keyViewLoopResizeStartObserver {
            NotificationCenter.default.removeObserver(keyViewLoopResizeStartObserver)
        }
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
        FocusBridgeKeyViewLoopGate.shared.discoverHostingViews(in: self)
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
        let mouseDownStart = event.type == .leftMouseDown ? CACurrentMediaTime() : 0
        let needsActivation = event.type == .leftMouseDown && (!isKeyWindow || !NSApp.isActive)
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
            FocusBridgeKeyViewLoopGate.shared.extendSuppression()
            ChatPerformanceTrace.event(needsActivation ? "MainWindowDragActivationUS" : "MainWindowDragHandoffUS",
                value: Int((CACurrentMediaTime() - mouseDownStart) * 1_000_000))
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

#if CORPTIE_RESIZE_PROFILE
// Only the isolated benchmark window collects these synchronous scopes.
enum WindowResizePhase: Int, CaseIterable {
    case rootSize, rootLayout, splitSize, splitLayout, pageLayout, indicators
}

@MainActor
protocol WindowResizeProfiling: AnyObject {
    func measureWindowResize(_ phase: WindowResizePhase, _ work: () -> Void)
}

extension NSView {
    func profileResize(_ phase: WindowResizePhase, _ work: () -> Void) {
        guard let observer = (window as? MainWindow)?.resizeProfiler else { return work() }
        observer.measureWindowResize(phase, work)
    }
}

private final class ProfiledWindowHost<Content: View>: NSHostingView<Content> {
    override func setFrameSize(_ newSize: NSSize) {
        guard newSize != frame.size else { return super.setFrameSize(newSize) }
        profileResize(.rootSize) { super.setFrameSize(newSize) }
    }

    override func layout() {
        profileResize(.rootLayout) { super.layout() }
    }
}
#endif

@MainActor
final class MainWindowResizeState: ObservableObject {
    @Published fileprivate(set) var isLiveResize = false
}

/// AppKit moves and clips the viewport during a window drag. Keep the
/// mounted host, editor and responder chain intact between size updates.
/// The native split divider has a separate lifecycle and still reflows live.
@MainActor
class WindowResizeViewport: NSView {
    enum Edge { case top, bottom }

    let hostingView: NSView
    private let edge: Edge
    private(set) var holdsLayout = false
    var followsWindowSamples: Bool { true }

    init(hostedView: NSView, pinnedTo edge: Edge) {
        self.hostingView = hostedView
        self.edge = edge
        super.init(frame: .zero)
        wantsLayer = true
        clipsToBounds = true
        layer?.masksToBounds = true
        hostingView.frame = bounds
        hostingView.autoresizingMask = [.width, .height]
        addSubview(hostingView)
    }

    required init?(coder: NSCoder) { fatalError() }

    override func viewWillStartLiveResize() {
        super.viewWillStartLiveResize()
        // The window's outer viewport already limits size proposals. Nested
        // hosts must consume those samples, even if AppKit calls them first.
        if followsWindowSamples, let outer = window?.contentView as? WindowResizeViewport, outer !== self { return }
        guard !holdsLayout, !isHiddenOrHasHiddenAncestor,
              hostingView.frame.width > 0, hostingView.frame.height > 0 else { return }
        holdsLayout = true
        // This native parent has an unflipped coordinate system. Let the
        // opposite margin absorb the delta, including negative deltas.
        hostingView.autoresizingMask = edge == .top ? [.maxXMargin, .minYMargin] : [.maxXMargin, .maxYMargin]
    }

    override func viewDidEndLiveResize() {
        super.viewDidEndLiveResize()
        resumeLayout()
    }

    override func viewWillMove(toWindow newWindow: NSWindow?) {
        if window !== newWindow { resumeLayout() }
        super.viewWillMove(toWindow: newWindow)
    }

    func resumeLayout() {
        guard holdsLayout else { return }
        holdsLayout = false
        hostingView.autoresizingMask = [.width, .height]
        if hostingView.frame != bounds { hostingView.frame = bounds }
    }
}

/// The native window takes every requested frame. Feed the latest bounds to
/// the split and SwiftUI tree on a short pause or a bounded drag interval.
@MainActor
final class MainWindowSurfaceContainer<Content: View>: WindowResizeViewport {
    private enum ResizeReason: Hashable {
        case liveResize
        case fullScreenTransition
    }

    // Once pinned, the timer already owns the deadline. Later drag events
    // can return without consulting either the clock or the run loop.
    private var pendingResize: (timer: Timer, movableUntil: Date?)?
    #if DEBUG || CORPTIE_RESIZE_PROFILE
    var benchmarkFasterConversationResize = false
    var pendingResizeDates: (fire: Date, movableUntil: Date?)? {
        pendingResize.map { ($0.timer.fireDate, $0.movableUntil) }
    }
    #endif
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
        #if CORPTIE_RESIZE_PROFILE
        let host = ProfiledWindowHost(rootView: rootView)
        #else
        let host = NSHostingView(rootView: rootView)
        #endif
        host.sizingOptions = []
        self.resizeState = resizeState
        super.init(hostedView: host, pinnedTo: .top)
        layer?.backgroundColor = NSColor.windowBackgroundColor.cgColor
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        removeWindowObservers()
        guard let window else { return }
        let center = NotificationCenter.default
        // Watch actual window changes. Auto Layout need not call the
        // content view's resizeSubviews(withOldSize:) for every size.
        windowNotificationTokens.append(center.addObserver(
            forName: NSWindow.didResizeNotification, object: window, queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated { self?.scheduleContentResize() }
        })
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
        if resizeReasons.contains(.fullScreenTransition) { resumeLayout() }
        beginResize(for: .liveResize)
    }

    private func scheduleContentResize() {
        guard holdsLayout else { return }
        let pause: TimeInterval = 0.12
        if let pendingResize {
            guard let limit = pendingResize.movableUntil else { return }
            let afterPause = Date(timeIntervalSinceNow: pause)
            if afterPause < limit {
                pendingResize.timer.fireDate = afterPause
            } else {
                self.pendingResize?.movableUntil = nil
                pendingResize.timer.fireDate = limit
            }
            return
        }

        let applied = renderedContentSize
        let target = bounds.size
        guard applied != target else { return }
        let now = Date()
        let timer = Timer(fire: now.addingTimeInterval(pause), interval: 0, repeats: false) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self else { return }
                self.pendingResize = nil
                guard self.holdsLayout else { return }
                // Read the newest frame once. AppKit will propagate it in its
                // normal layout pass without a forced layout or a root swap.
                let frame = self.bounds
                if self.hostingView.frame != frame { self.hostingView.frame = frame }
            }
        }
        // Choose once per sample. A vertical drag keeps its original deadline
        // even if the pointer subsequently changes direction.
        #if DEBUG || CORPTIE_RESIZE_PROFILE
        let limit = benchmarkFasterConversationResize && applied.width != target.width ? 0.15 : 0.2
        #else
        let limit = 0.2
        #endif
        pendingResize = (timer, now.addingTimeInterval(limit))
        RunLoop.main.add(timer, forMode: .eventTracking)
        RunLoop.main.add(timer, forMode: .default)
    }

    override func resumeLayout() {
        pendingResize?.timer.invalidate()
        pendingResize = nil
        super.resumeLayout()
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
        if reason == .fullScreenTransition { resumeLayout() }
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
