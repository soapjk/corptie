#!/usr/bin/env swift

// Run from the integrated checkout against a dedicated development preview:
// swift scripts/check-macos-management-layout.swift --isolated-pid <CorptieMac PID>
// Start on the seeded preview in Workbench, with the compact navigation rail,
// Work column visible, Settings on General and no resource detail selected.
// Only targeted AX actions are used. Never activate the app or read screen pixels.
import AppKit
import ApplicationServices

private struct Failure: Error, CustomStringConvertible {
    let description: String
    init(_ message: String) { description = message }
}

private func require(_ condition: Bool, _ message: String) throws {
    if !condition { throw Failure(message) }
}

private func attribute(_ key: String, _ element: AXUIElement) -> AnyObject? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, key as CFString, &value) == .success else { return nil }
    return value
}

private func frame(_ element: AXUIElement) throws -> CGRect {
    var point = CGPoint.zero
    var size = CGSize.zero
    guard let position = attribute(kAXPositionAttribute, element),
          let dimensions = attribute(kAXSizeAttribute, element),
          CFGetTypeID(position) == AXValueGetTypeID(), CFGetTypeID(dimensions) == AXValueGetTypeID(),
          AXValueGetValue(unsafeDowncast(position, to: AXValue.self), .cgPoint, &point),
          AXValueGetValue(unsafeDowncast(dimensions, to: AXValue.self), .cgSize, &size),
          size.width > 0, size.height > 0 else { throw Failure("Missing or empty AX frame") }
    return CGRect(origin: point, size: size)
}

// Look up the current SwiftUI nodes after each transition. Do not walk the
// contents of a transcript, text editor or repository inventory.
private func controls(_ ids: [String], in window: AXUIElement,
                      oneOf: Set<String> = []) throws -> [String: AXUIElement] {
    var wanted = Set(ids)
    var needsAlternative = !oneOf.isEmpty
    var result: [String: AXUIElement] = [:]
    var queue = [window]
    var i = 0
    while i < queue.count, i < 2_000, !wanted.isEmpty || needsAlternative {
        let element = queue[i]
        i += 1
        if let id = attribute(kAXIdentifierAttribute, element) as? String {
            if wanted.remove(id) != nil { result[id] = element }
            if oneOf.contains(id) {
                needsAlternative = false
                result[id] = element
            }
        }
        if let role = attribute(kAXRoleAttribute, element) as? String,
           [kAXTextAreaRole, kAXTableRole, kAXOutlineRole, kAXRowRole].contains(role) { continue }
        if let children = attribute(kAXChildrenAttribute, element) as? [AXUIElement] {
            queue.append(contentsOf: children)
        }
    }
    try require(wanted.isEmpty, "Missing controls \(wanted.sorted())")
    try require(!needsAlternative, "Expected one of \(oneOf.sorted())")
    return result
}

private func settled<T>(_ label: String, _ sample: () throws -> T) throws -> T {
    let deadline = ProcessInfo.processInfo.systemUptime + 4
    while true {
        do { return try sample() }
        catch {
            if ProcessInfo.processInfo.systemUptime >= deadline { throw Failure("\(label): \(error)") }
            Thread.sleep(forTimeInterval: 0.08)
        }
    }
}

private struct Preview {
    let process: NSRunningApplication
    let window: AXUIElement
    let original: CGRect
    let session: String

    init() throws {
        let args = CommandLine.arguments
        guard args.count == 3, args[1] == "--isolated-pid", let pid = pid_t(args[2]), pid > 1,
              let app = NSRunningApplication(processIdentifier: pid),
              let binary = app.executableURL?.resolvingSymlinksInPath(),
              let launched = app.launchDate else { throw Failure("Expected --isolated-pid <running development PID>") }
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
        let build = root.appendingPathComponent("apps/macos/.build").resolvingSymlinksInPath()
        let info = try binary.resourceValues(forKeys: [.contentModificationDateKey])
        let expected = build.appendingPathComponent("debug/Corptie Development.app/Contents/MacOS/CorptieMac")
            .resolvingSymlinksInPath()
        try require(app.bundleIdentifier == "com.corptie.mac.development" && binary == expected
                    && binary.path.hasPrefix(build.path + "/")
                    && (info.contentModificationDate ?? .distantFuture) <= launched,
                    "PID is not the current checkout's running Debug build")
        try require(AXIsProcessTrusted(), "Accessibility access required for the runner")
        let application = AXUIElementCreateApplication(pid)
        guard let windows = attribute(kAXWindowsAttribute, application) as? [AXUIElement],
              windows.count == 1, let target = windows.first,
              !app.isHidden, attribute(kAXMinimizedAttribute, target) as? Bool == false,
              attribute("AXFullScreen", target) as? Bool != true else {
            throw Failure("Expected one unminimized, non-full-screen preview window")
        }
        let initial = try controls(["main-tab.console", "project-outline-search", "conversation-task-title"]
                                   + Page.pages.map(\.tab), in: target)
        guard let title = initial["conversation-task-title"],
              let value = attribute(kAXValueAttribute, title) as? String,
              ["结构化消息展示预览", "图表展示预览"].contains(value) else {
            throw Failure("Expected the seeded Workbench preview before changing the window")
        }
        process = app
        window = target
        original = try frame(target)
        session = value
        print("preview pid=\(pid) binary=\(binary.path) launch=\(launched)")
    }

    func select(_ id: String) throws {
        guard !process.isTerminated, let button = try controls([id], in: window)[id],
              AXUIElementPerformAction(button, kAXPressAction as CFString) == .success else {
            throw Failure("Cannot select \(id)")
        }
    }

    func resize(_ size: CGSize) throws {
        if try frame(window).size == size { return }
        var requested = size
        guard !process.isTerminated, let value = AXValueCreate(.cgSize, &requested),
              AXUIElementSetAttributeValue(window, kAXSizeAttribute as CFString, value) == .success else {
            throw Failure("Cannot resize preview")
        }
        try settled("resize") {
            let actual = try frame(window).size
            try require(abs(actual.width - size.width) <= 1 && abs(actual.height - size.height) <= 1,
                        "Requested \(size), got \(actual)")
        }
    }

    func measure(_ ids: [String], oneOf: Set<String> = []) throws -> [String: CGRect] {
        let bounds = try frame(window)
        let elements = try controls(ids, in: window, oneOf: oneOf)
        var frames: [String: CGRect] = [:]
        for (id, node) in elements {
            if id == "conversation-task-title" {
                try require(attribute(kAXValueAttribute, node) as? String == session, "Session changed")
            }
            let rect = try frame(node)
            try require(bounds.insetBy(dx: -1, dy: -1).contains(rect), "\(id) clipped: \(rect) in \(bounds)")
            frames[id] = rect.offsetBy(dx: -bounds.minX, dy: -bounds.minY)
        }
        return frames
    }
}

private struct Page {
    let tab: String
    let title: String
    let actions: [String]
    let body: @Sendable (CGFloat) -> [String]

    static let pages = [
        Page(tab: "main-tab.automations", title: "main-window.page-header.title",
             actions: ["automations.create", "automations.refresh"], body: { _ in ["automations.search"] }),
        Page(tab: "main-tab.worktrees", title: "main-window.page-header.title", actions: [], body: { width in
            if width < 740 { return [] } // Either list or detail can be active.
            return width >= 994 ? ["worktree.repository.refresh", "worktree.list.refresh"] : ["worktree.list.refresh"]
        }),
        Page(tab: "main-tab.resources", title: "resources.catalog.title",
             actions: ["resources.catalog.refresh"], body: { _ in ["resources.catalog.search"] }),
        Page(tab: "main-window.settings", title: "settings.page.title", actions: [],
             body: { [$0 >= 800 ? "settings.tab.general" : "settings.categoryMenu", "settings.save"] }),
    ]
}

private func checkWorkbench(_ preview: Preview, restoring before: [String: CGRect] = [:]) throws -> [String: CGRect] {
    var previous: [String: CGRect]?
    return try settled("workbench") {
        let frames = try preview.measure(["project-outline-search", "project-outline-create",
                                          "conversation-task-title", "session.detail.actions"])
        defer { previous = frames }
        try require(previous == frames, "Workbench has not settled: \(frames)")
        let work = frames["project-outline-search"]!
        let title = frames["conversation-task-title"]!
        try require(abs(work.midY - 20) <= 3 && abs(title.midY - work.midY) <= 6,
                    "Work and session title not on first row: \(frames)")
        try require(work.maxY <= frames["project-outline-create"]!.minY + 1
                    && work.maxX <= title.minX && title.maxX <= frames["session.detail.actions"]!.minX + 1,
                    "Workbench header overlap: \(frames)")
        for (id, rect) in before {
            let restored = frames[id]!
            try require(abs(rect.minX - restored.minX) <= 2 && abs(rect.midY - restored.midY) <= 2
                        && abs(rect.width - restored.width) <= 2 && abs(rect.height - restored.height) <= 2,
                        "Workbench moved after return: \(id) \(rect) -> \(restored)")
        }
        return frames
    }
}

private func checkPages(_ preview: Preview, center: CGFloat) throws {
    // The 64pt rail leaves 1116, 876 and 680pt respectively. Cross the
    // three/two/one-column Worktree and two/one-column Resource breakpoints.
    let wide = CGSize(width: 1180, height: 710)
    let sizes = [wide, CGSize(width: 940, height: 630), CGSize(width: 744, height: 540), wide]
    var sharedLeading: CGFloat?
    for page in Page.pages {
        try preview.select(page.tab)
        var baseline: [String: CGRect] = [:]
        for size in sizes {
            try preview.resize(size)
            let header = [page.title] + page.actions
            let body = page.body(size.width - 64)
            let compactControls: Set<String> = body.isEmpty ? ["worktree.show-list", "worktree.show-repositories"] : []
            var previous: [String: CGRect]?
            let frames = try settled("\(page.tab) \(size)") {
                let current = try preview.measure(header + body, oneOf: compactControls)
                // Do not accept geometry from the first layout pass of a transition.
                defer { previous = current }
                try require(previous == current, "Controls have not settled: \(current)")
                var left: CGFloat = 64
                for id in header {
                    let rect = current[id]!
                    try require(abs(rect.midY - center) <= 3 && rect.minY >= 0 && rect.maxY <= 35,
                                "\(id) not on the primary row: \(rect), center=\(center)")
                    try require(rect.minX >= left - 1 && rect.maxX <= size.width - 220 - 12 + 1,
                                "\(id) overlaps preceding control or notification area: \(current)")
                    if let prior = baseline[id] {
                        try require(abs(rect.width - prior.width) <= 2 && abs(rect.height - prior.height) <= 2,
                                    "\(id) compressed after resize: \(prior) -> \(rect)")
                    }
                    left = rect.maxX
                }
                let content = current.filter { !header.contains($0.key) }
                for (id, rect) in content {
                    try require(rect.minY >= 33 && rect.minX >= 63, "\(id) overlaps header or rail: \(current)")
                    for (other, adjacent) in content where id < other {
                        try require(!rect.intersects(adjacent.insetBy(dx: 1, dy: 1)), "Body controls overlap: \(content)")
                    }
                }
                let firstBodyY = content.values.map(\.minY).min() ?? .infinity
                try require(firstBodyY < 115, "Unexpected gap below title: \(current)")
                return current
            }
            if baseline.isEmpty { baseline = frames }
            let title = frames[page.title]!
            if page.title != "resources.catalog.title" {
                if sharedLeading == nil { sharedLeading = title.minX }
                try require(abs(title.minX - sharedLeading!) <= 2, "Inconsistent title origin: \(title)")
            }
            print("\(page.tab) \(size) frames=\(frames)")
        }
    }
}

private func run() throws {
    let preview = try Preview()
    let before = try checkWorkbench(preview)
    do {
        try checkPages(preview, center: before["project-outline-search"]!.midY)
        try preview.select("main-tab.console")
        try preview.resize(preview.original.size)
        let after = try checkWorkbench(preview, restoring: before)
        print("PASS four management pages, resize and Workbench return: \(after)")
    } catch {
        try? preview.select("main-tab.console")
        try? preview.resize(preview.original.size)
        throw error
    }
}

do { try run() }
catch {
    fputs("Management layout check failed: \(error)\n", stderr)
    exit(1)
}
