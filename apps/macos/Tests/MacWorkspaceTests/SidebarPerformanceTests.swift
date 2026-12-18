import AppKit
import SwiftUI
import Testing
@preconcurrency import ScreenCaptureKit
@testable import CorptieMac

// Opt-in only. No desktop-wide input or display capture. Keep only the previous
// greyscale crop and the timestamps at which its pixels actually changed.
private final class SidebarFrames: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
    private let lock = NSLock()
    private var previous = [UInt8]()
    private var changes = [UInt64]()
    private var frames = 0
    private var scrolling = false

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        print("SIDEPERF stream stopped", error.localizedDescription)
    }

    func reset() {
        lock.withLock {
            previous = []
            changes = []
            frames = 0
            scrolling = true
        }
    }

    var times: [UInt64] { lock.withLock { changes } }
    var count: Int { lock.withLock { frames } }

    func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of type: SCStreamOutputType) {
        guard let info = (CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false)
                          as? [[SCStreamFrameInfo: Any]])?.first,
              let status = info[.status] as? Int, status == SCFrameStatus.complete.rawValue,
              let time = info[.displayTime] as? UInt64, time > 0,
              let buffer = sample.imageBuffer else { return }
        CVPixelBufferLockBaseAddress(buffer, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(buffer, .readOnly) }
        guard let base = CVPixelBufferGetBaseAddress(buffer) else { return }
        let stride = CVPixelBufferGetBytesPerRow(buffer)
        lock.withLock {
            let region = scrolling ? CGRect(x: 36, y: 152, width: 150, height: 72)
                                   : CGRect(x: 104, y: 0, width: 110, height: 32)
            guard CVPixelBufferGetWidth(buffer) >= Int(region.maxX),
                  CVPixelBufferGetHeight(buffer) >= Int(region.maxY) else { return }
            var pixels = [UInt8]()
            pixels.reserveCapacity(Int(region.width * region.height))
            for y in Int(region.minY)..<Int(region.maxY) {
                let row = base.advanced(by: y * stride).assumingMemoryBound(to: UInt8.self)
                for x in Int(region.minX)..<Int(region.maxX) { pixels.append(row[4*x+1]) }
            }
            record(pixels, time: time)
        }
    }

    private func record(_ pixels: [UInt8], time: UInt64) {
        frames += 1
        if previous.count == pixels.count {
            var changed = 0
            for i in pixels.indices where abs(Int(pixels[i]) - Int(previous[i])) > 15 {
                changed += 1
                if changed >= 20 { changes.append(time); break }
            }
        }
        previous = pixels
    }
}

private final class SidebarProfilePanel: NSWindow {
    override var canBecomeKey: Bool { !styleMask.contains(.nonactivatingPanel) }
}

@MainActor
struct SidebarPerformanceTests {
    @Test(.enabled(if: ProcessInfo.processInfo.environment["CORPTIE_SIDEBAR_PERF"] == "1"))
    func isolatedSidebarPresentationProfile() async throws {
        guard #available(macOS 14.4, *) else { return }
        let env = ProcessInfo.processInfo.environment
        let suite = try #require(env["CORPTIE_USER_DEFAULTS_SUITE"])
        try #require(suite.hasPrefix("com.corptie.development.sidebarperf."))
        defer { UserDefaults.standard.removePersistentDomain(forName: suite) }
        _ = NSApplication.shared
        let foreground = env["CORPTIE_PERF_FOREGROUND"] == "1"
        let previous = NSWorkspace.shared.frontmostApplication
        if foreground {
            let session = CGSessionCopyCurrentDictionary() as? [String: Any]
            let locked = session?["CGSSessionScreenIsLocked"] as? Bool ?? false
            print("SIDEPERF locked", locked, "console", session?["kCGSessionOnConsoleKey"] as? Bool ?? false)
            try #require(!locked)
            print("SIDEPERF policy", NSApp.setActivationPolicy(.regular))
            if !NSApp.isRunning { NSApp.finishLaunching() }
        }
        let window = SidebarProfilePanel(contentRect: CGRect(x: 10, y: 10, width: 1100, height: 650),
                             styleMask: foreground ? [.titled, .fullSizeContentView] : [.borderless], backing: .buffered, defer: false)
        window.hidesOnDeactivate = false
        window.isReleasedWhenClosed = false
        window.ignoresMouseEvents = true
        window.titlebarAppearsTransparent = true
        window.titleVisibility = .hidden
        if foreground { window.collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary] }
        window.level = foreground ? .floating : .normal
        let activity = ProcessInfo.processInfo.beginActivity(options: [.userInitiated, .latencyCritical], reason: "Sidebar compositor profiling")
        defer { ProcessInfo.processInfo.endActivity(activity) }
        print("SIDEPERF display", CGDisplayIsActive(CGMainDisplayID()), CGDisplayIsAsleep(CGMainDisplayID()))
        let state = MainWindowResizeState()
        let root = MainWindowSurfaceContainer(rootView: MainWindowContentView().environmentObject(state),
                                              resizeState: state)
        root.frame = try #require(window.contentView).bounds
        window.contentView = root
        window.center()
        window.setFrame(NSRect(origin: window.frame.origin, size: NSSize(width: 1100, height: 650)), display: false)
        if foreground {
            NSApp.activate(ignoringOtherApps: true)
            window.makeKeyAndOrderFront(nil)
            window.orderFrontRegardless()
        } else {
            window.orderBack(nil)
        }
        func restore() {
            window.orderOut(nil)
            if foreground, NSRunningApplication.current.isActive { _ = previous?.activate(options: []) }
        }
        defer {
            if window.isVisible { restore() }
            window.contentView = nil
            window.close()
        }
        func activeWindow() -> Bool {
            let id = CGWindowID(window.windowNumber)
            let items = CGWindowListCopyWindowInfo([.optionIncludingWindow, .optionOnScreenOnly], id) as? [[String: Any]]
            return NSRunningApplication.current.isActive && items?.first?[kCGWindowIsOnscreen as String] as? Bool == true
        }
        func ready() -> Bool {
            !foreground || activeWindow()
        }
        @MainActor func wait(_ ms: Int) async throws { try await Task.sleep(for: .milliseconds(ms)) }
        try await wait(650)
        func find<T: NSView>(_ type: T.Type, in view: NSView) -> T? {
            if let hit = view as? T { return hit }
            for child in view.subviews {
                if let hit = find(type, in: child) { return hit }
            }
            return nil
        }
        let split = try #require(find(ConsoleNativeSplitView.self, in: root))
        let sidebar = try #require(split.arrangedSubviews.first)
        let pages = try #require(find(MainTabPageContainer.self, in: root))
        var info = mach_timebase_info_data_t()
        mach_timebase_info(&info)
        let msPerTick = Double(info.numer) / Double(info.denom) / 1e6
        let frames = SidebarFrames()
        var capture: SCStream?
        func startStream() async throws {
            let available = try await SCShareableContent.currentProcess
            guard let target = available.windows.first(where: { $0.windowID == CGWindowID(window.windowNumber) }) else { throw CocoaError(.fileNoSuchFile) }
            let config = SCStreamConfiguration()
            config.queueDepth = 6
            config.width = 1100
            config.height = 650
            config.ignoreShadowsSingleWindow = true
            config.showsCursor = false
            config.pixelFormat = kCVPixelFormatType_32BGRA
            config.minimumFrameInterval = CMTime(value: 1, timescale: 144)
            let stream = SCStream(filter: SCContentFilter(desktopIndependentWindow: target),
                                  configuration: config, delegate: frames)
            try stream.addStreamOutput(frames, type: .screen, sampleHandlerQueue: DispatchQueue(label: "sidebar.frame"))
            try await stream.startCapture()
            capture = stream
        }
        try await startStream()
        defer { capture?.stopCapture(completionHandler: nil) }

        func click(_ tab: AppTab) throws -> UInt64 {
            try #require(ready())
            let rect = sidebar.convert(sidebar.bounds, to: nil)
            let width = min(320, rect.width - 28)
            let step = (width - 12 + 3) / 5
            let x = rect.midX - width/2 + 6 + step * (CGFloat(tab.index) + 0.5) - 1.5
            let point = NSPoint(x: x, y: rect.minY + 35)
            let events = try [NSEvent.EventType.leftMouseDown, .leftMouseUp].map {
                try #require(NSEvent.mouseEvent(with: $0, location: point, modifierFlags: [],
                    timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                    context: nil, eventNumber: 0, clickCount: 1, pressure: 1))
            }
            let start = mach_absolute_time()
            for event in events { window.sendEvent(event) }
            return start
        }
        try await wait(700)
        if foreground {
            if !window.isKeyWindow { window.makeKeyAndOrderFront(nil) }
            try await wait(300)
            print("SIDEPERF active", NSRunningApplication.current.isActive, activeWindow(), NSWorkspace.shared.frontmostApplication?.processIdentifier == ProcessInfo.processInfo.processIdentifier)
            print("SIDEPERF ordered", window.isVisible, window.canBecomeKey, NSApp.isRunning, NSApp.activationPolicy().rawValue)
            print("SIDEPERF status key/visible/active", window.isKeyWindow, window.occlusionState.contains(.visible), NSApp.isActive)
        }
        let sequence: [AppTab] = [.automations, .worktrees, .resources, .settings, .console]
        for tab in sequence {
            _ = try click(tab)
            try await wait(650)
            print("SIDEPERF warm", tab.rawValue, pages.selectedTab?.rawValue ?? "none", frames.count, frames.times.count)
            try #require(pages.selectedTab == tab)
        }
        try #require(pages.cachedPageCount == 5)
        print("SIDEPERF visible", window.occlusionState.contains(.visible), window.isKeyWindow)
        var delays = [Double]()
        for _ in 0..<10 {
            for tab in sequence {

                let start = try click(tab)
                for _ in 0..<160 {
                    try await wait(10)
                    if (frames.times.last ?? 0) > start { break }
                }
                try await wait(210)
                try #require(pages.selectedTab == tab)
                if let first = frames.times.first(where: { $0 > start && $0 <= mach_absolute_time() }) {
                    delays.append(Double(first - start) * msPerTick)
                }
            }
        }
        delays.sort()
        print("SIDEPERF tab", "samples", delays.count, "ms", delays)
        #expect(delays.count == 50)
        if delays.count == 50 { print("SIDEPERF P95_ms", delays[47]) }

        if env["CORPTIE_PERF_TABS_ONLY"] == "1" { return }
        struct Row: Identifiable { let id: String }
        let rows = (1...1000).map { Row(id: String($0)) }
        let group = ConsoleNativeOutlineGroup(id: "work", header: AnyView(Text("项目")), rows: rows, isExpanded: true)
        let outline = ConsoleNativeOutline(groups: { [group] }) { row in
            Text("工作台任务 " + row.id).frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 10).frame(height: 26)
                .background(Color.primary.opacity(0.07), in: RoundedRectangle(cornerRadius: 6))
        }
        let controller = MainSidebarController()
        let page = SidebarPage(tab: .console, configuration: MainSidebarConfiguration(
            placeholder: "搜索", identifier: "query", text: .constant("")))
        controller.register(page, content: AnyView(outline.environment(\.sidebarScrollInset, MainWindowNavigationRail.clearance)))
        let surface = NSHostingView(rootView: MainSidebarSlot(controller: controller)
            .frame(width: 284, height: 650).background(WorkbenchStyle.sidebarColor)
            .frame(width: 1100, height: 650, alignment: .leading))
        surface.sizingOptions = []
        window.contentView = surface
        try await wait(500)
        let list = try #require(find(NSOutlineView.self, in: controller.slot))
        try #require(list.numberOfRows == 1001)
        let scroll = try #require(list.enclosingScrollView)

        frames.reset()
        let start = mach_absolute_time()
        let rate = max(60, window.screen?.maximumFramesPerSecond ?? 60)
        var steps = 0
        var uninterrupted = true
        while true {
            let elapsed = Double(mach_absolute_time() - start) * msPerTick
            if elapsed >= 6000 { break }
            if elapsed >= Double(steps) * 1000 / Double(rate) {
                steps = Int(elapsed * Double(rate) / 1000) + 1
                if steps % 30 == 0 && !ready() { uninterrupted = false; break }
                list.scroll(NSPoint(x: 0, y: floor(elapsed * 1.1)))

            }
            try await wait(1)
        }
        let end = mach_absolute_time()
        try await wait(200)
        let changes = frames.times.filter { $0 >= start && $0 < end }
        let seconds = Double(end - start) * msPerTick / 1000
        print("SIDEPERF scroll proxy", false, "rate", rate, "duration", seconds, "frames", changes.count,
              "fps", Double(changes.count) / seconds, "offset", scroll.contentView.bounds.minY, "key", window.isKeyWindow)
        #expect(scroll.contentView.bounds.minY > 6000)
        #expect(!changes.isEmpty)
        #expect(uninterrupted)
        #expect(ready())
        restore()
        if foreground {
            try await wait(300)
            print("SIDEPERF restored", previous?.isActive == true, "hidden", !window.isVisible)
        }
        withExtendedLifetime(page) {}
    }
}
