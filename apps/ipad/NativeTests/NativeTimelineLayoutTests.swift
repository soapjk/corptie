import XCTest
import SwiftUI
import UIKit
import WebKit
import CorptieClientCore
import CorptieConversation
@testable import CorptieMobile

#if DEBUG
@MainActor final class ProjectOutlineScrollTests: XCTestCase {
    func testPhoneReturnToScrolledWorkbenchKeepsRowsOnScreen() async throws {
        guard UIDevice.current.userInterfaceIdiom == .phone else { throw XCTSkip("iPhone navigation") }
        let suite = "workbench-return-\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let connection = PadConnection(fixtureData: { _ in throw CancellationError() },
            fixtureBytes: { _ in throw CancellationError() }, fixtureServerID: suite)
        let workspace = PadWorkspace(defaults: defaults)
        let workbench = PadWorkbench()
        let project = try JSONDecoder().decode(ClientProject.self, from: Data("""
            {"id":"project","name":"Project","status":"active","updatedAt":"now"}
            """.utf8))
        workspace.projects = [project]
        workspace.sessions = try (0..<60).map { index in
            try JSONDecoder().decode(ClientSession.self, from: Data("""
                {"id":"s\(index)","sessionKind":"worker","workerSessionId":"logical:\(index)","projectId":"project",
                 "title":"Workbench conversation \(index)","executionStatus":"idle","updatedAt":"now"}
                """.utf8))
        }
        workspace.rebuildGroups()
        let host = UIHostingController(rootView: WorkspaceView(connection: connection, workspace: workspace,
            workbench: workbench, compactOpenSessionRequest: 0, onOpenWorktrees: {}, openAutomation: { _, _ in },
            focusedProject: project).environment(PadControlStore()).defaultAppStorage(defaults))
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer { window.isHidden = true; window.rootViewController = nil }
        func waitUntil(_ condition: () -> Bool) async throws {
            for _ in 0..<200 {
                if condition() { return }
                try await Task.sleep(for: .milliseconds(20))
            }
            XCTFail("Timed out waiting for the workbench navigation transition")
            throw URLError(.timedOut)
        }
        func navigation(in root: UIViewController) -> UINavigationController? {
            if let nav = root as? UINavigationController { return nav }
            for child in root.children {
                if let nav = navigation(in: child) { return nav }
            }
            return nil
        }
        func scrollView(in root: UIView, conversation: Bool) -> UIScrollView? {
            if let list = root as? UIScrollView, list.window != nil, list.bounds.height > 100,
               conversation ? list.accessibilityIdentifier == "conversation-timeline"
                            : list.contentSize.height > list.bounds.height + 500 { return list }
            for subview in root.subviews {
                if let list = scrollView(in: subview, conversation: conversation) { return list }
            }
            return nil
        }
        try await waitUntil { !workbench.devices.isEmpty }
        try await waitUntil { scrollView(in: host.view, conversation: false) != nil }
        let outline = try XCTUnwrap(scrollView(in: host.view, conversation: false))
        let nav = try XCTUnwrap(navigation(in: host))
        outline.setContentOffset(CGPoint(x: 0, y: 480), animated: false)
        try await Task.sleep(for: .milliseconds(150))
        let y = outline.contentOffset.y
        XCTAssertGreaterThan(y, 200)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let sample = UIGraphicsImageRenderer(size: CGSize(width: 240, height: 180), format: format)
        for cycle in 1...100 {
            workspace.selection = "s\(cycle % 2)"
            try await waitUntil { nav.viewControllers.count == 2 && nav.transitionCoordinator == nil &&
                scrollView(in: host.view, conversation: true) != nil }
            workspace.selection = nil
            try await waitUntil { nav.viewControllers.count == 1 && nav.transitionCoordinator == nil &&
                scrollView(in: host.view, conversation: false) != nil }
            let list = try XCTUnwrap(scrollView(in: host.view, conversation: false))
            XCTAssertEqual(list.contentOffset.y, y, accuracy: 1, "Return \(cycle)")
            // Read the middle of the visible list before any scrolling or forced layout.
            let image = sample.image { _ in
                window.drawHierarchy(in: window.bounds.offsetBy(dx: -36, dy: -window.bounds.midY + 90),
                                     afterScreenUpdates: false)
            }
            var gray = [UInt8](repeating: 0, count: 120 * 90)
            let pixels = try XCTUnwrap(image.cgImage)
            try gray.withUnsafeMutableBytes { buffer in
                let context = try XCTUnwrap(CGContext(data: buffer.baseAddress, width: 120, height: 90,
                    bitsPerComponent: 8, bytesPerRow: 120, space: CGColorSpaceCreateDeviceGray(), bitmapInfo: 0))
                context.draw(pixels, in: CGRect(x: 0, y: 0, width: 120, height: 90))
            }
            XCTAssertGreaterThan(Int(gray.max()!) - Int(gray.min()!), 20, "Blank workbench after return \(cycle)")
        }
        print("workbench scrolled return cycles=100 offset=\(y)")
    }

    func testFormalMessagesReorderProjectsWithoutChangingTopOrMiddleOffset() async throws {
        let defaults = try XCTUnwrap(UserDefaults(suiteName: UUID().uuidString))
        let connection = PadConnection(fixtureData: { _ in throw ClientConnectionError.invalidResponse },
                                       fixtureBytes: { _ in throw ClientConnectionError.invalidResponse })
        let workspace = PadWorkspace(defaults: defaults)
        let workbench = PadWorkbench()
        let decoder = JSONDecoder()
        workspace.projects = try (0..<60).map { index in
            try decoder.decode(ClientProject.self, from: Data("""
            {"id":"p\(index)","name":"Project \(index)","status":"active","updatedAt":"now"}
            """.utf8))
        }
        workspace.sessions = try decoder.decode([ClientSession].self, from: Data("""
        [{"id":"s","sessionKind":"worker","projectId":"p59","workerSessionId":"logical:fixture",
          "title":"Session","executionStatus":"idle","updatedAt":"now"},
         {"id":"t","sessionKind":"worker","projectId":"p0","workerSessionId":"logical:another",
          "title":"Another","executionStatus":"idle","updatedAt":"now","sortAt":"2026"}]
        """.utf8))
        workspace.rebuildGroups()
        let source = PadOutlineDevice(device: .init(id: connection.serverID, name: "Fixture", route: .current),
            gateway: connection, primary: workspace, controls: PadControlStore(), avatars: PadProjectAvatarStore())
        workbench.devices = [source]
        let outline = PadProjectOutline(connection: connection, workspace: workspace, workbench: workbench,
            isActive: true, expandedProjectIDs: .constant([source.key("p59")]), isChatExpanded: .constant(false),
            showsPersistentSelection: false, openSession: { _, _ in }, openCreation: { _, _, _ in },
            entity: { _, _ in }, review: { _, _, _ in false }, openAccount: {})
        let host = UIHostingController(rootView: outline.defaultAppStorage(defaults))
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer { window.isHidden = true }
        func settle() async throws {
            for _ in 0..<10 {
                window.layoutIfNeeded()
                try await Task.sleep(for: .milliseconds(25))
            }
        }
        func findList(_ view: UIView) -> UIScrollView? {
            if let scroll = view as? UIScrollView, scroll.contentSize.height > scroll.bounds.height + 400 { return scroll }
            for child in view.subviews {
                if let list = findList(child) { return list }
            }
            return nil
        }
        func firstProject() -> String? {
            let rows = source.rows
            return workbench.order.ordered(rows.orderedProjects, by: .updated, project: { $0 },
                activity: { rows.projectActivity[$0.id] }).first?.id
        }
        try await settle()
        let scroll = try XCTUnwrap(findList(host.view))
        let top = -scroll.adjustedContentInset.top
        XCTAssertEqual(firstProject(), "p0")
        scroll.setContentOffset(CGPoint(x: 0, y: top + 340), animated: false)
        try await settle()
        let resting = scroll.contentOffset.y
        let initialHeight = scroll.contentSize.height
        XCTAssertGreaterThan(resting, top + 100)
        workspace.recordFormalMessageActivity(sessionID: "s", timestamp: "2027")
        try await settle()
        XCTAssertEqual(firstProject(), "p59")
        XCTAssertEqual(scroll.contentOffset.y, resting, accuracy: 1)
        let reorderedHeight = scroll.contentSize.height
        scroll.setContentOffset(CGPoint(x: 0, y: top), animated: false)
        try await settle()
        let beforeReorder = scroll.contentOffset.y
        XCTAssertEqual(beforeReorder, top, accuracy: 1, "The list must reach the top before reordering")
        workspace.recordFormalMessageActivity(sessionID: "t", timestamp: "2028")
        try await settle()
        XCTAssertEqual(firstProject(), "p0")
        XCTAssertEqual(-scroll.adjustedContentInset.top, top, accuracy: 1)
        XCTAssertEqual(scroll.contentOffset.y, top, accuracy: 1)
        print("workbench reorder middle=\(resting) top=\(top) before=\(beforeReorder) after=\(scroll.contentOffset.y) " +
              "heights=\(initialHeight),\(reorderedHeight),\(scroll.contentSize.height)")
    }
}
#endif

@MainActor final class RunningRingLayoutTests: XCTestCase {
    func testCommandListCapsTwelveActionsAtNineRowsOrAvailableHalfScreen() {
        func height(_ count: Int, width: CGFloat, limit: CGFloat) -> CGFloat {
            let steps = (0..<count).map {
                ConversationExecutionStep(id: "c\($0)", kind: .action, state: .completed,
                    title: "Command", detail: "$ git status --short", sourceType: "commandExecution")
            }
            let host = UIHostingController(rootView: ExecutionPhaseList(
                steps: steps, phases: ExecutionPhase.project(steps), layout: .tools, live: false, phaseState: nil,
                languageCode: "zh", failureDetail: nil, changePhases: { _ in }, listHeight: limit,
                inspect: { _ in }) { _ in Color.clear.frame(height: 800) }.dynamicTypeSize(.large))
            return host.sizeThatFits(in: CGSize(width: width, height: 1_000)).height
        }
        for width: CGFloat in [300, 480] {
            XCTAssertEqual(height(3, width: width, limit: 288), 96, accuracy: 1)
            XCTAssertEqual(height(12, width: width, limit: 288), 288, accuracy: 1)
            XCTAssertEqual(height(12, width: width, limit: 164), 164, accuracy: 1)
        }
    }

    func testInlineActivityUsesAvailableWidthAndOnlyMountsDetailsOnDemand() {
        let steps = (1...15).map { index in
            ConversationExecutionStep(id: "cmd-\(index)", kind: .action, state: index == 15 ? .running : .completed,
                                      title: "Command", detail: nil, sourceType: "commandExecution")
        }
        func measure(_ width: CGFloat, state: ConversationProcessState, expanded: Bool,
                     typeSize: DynamicTypeSize = .large) -> CGSize {
            let host = UIHostingController(rootView: ProcessCardLayout(expanded: expanded, laneWidth: width) {
                ProcessCard(presentation: .init(state: state, count: 15, duration: "1m 11s",
                    currentStepTitle: "正在核对同步任务的远端回执和本地记录"),
                    phases: ExecutionPhase.project(steps), languageCode: "zh",
                    layout: state == .running ? .tools : .turn, steps: steps, compact: true,
                    isActive: false, expanded: expanded, toggle: {}) {
                        Color.clear.frame(height: 180)
                    }
            }.environment(\.dynamicTypeSize, typeSize))
            return host.sizeThatFits(in: CGSize(width: width, height: 1_000))
        }
        for width: CGFloat in [300, 740] {
            let done = measure(width, state: .completed, expanded: false)
            let live = measure(width, state: .running, expanded: false)
            let open = measure(width, state: .running, expanded: true)
            XCTAssertGreaterThanOrEqual(done.height, 44)
            XCTAssertGreaterThanOrEqual(live.height, 44)
            XCTAssertLessThanOrEqual(live.height, done.height + 2)
            XCTAssertGreaterThanOrEqual(open.height, 180)
            XCTAssertLessThan(live.height, 180)
            XCTAssertLessThanOrEqual(live.width, width)
        }
        let large = measure(300, state: .running, expanded: false, typeSize: .accessibility2)
        XCTAssertLessThanOrEqual(large.width, 300)
        XCTAssertGreaterThan(large.height, measure(300, state: .running, expanded: false).height)
    }

    func testLayoutAndUpdatesKeepOneRotationWithoutPositionAnimation() throws {
        let host = UIHostingController(rootView: TaskActivityIndicator(activity: .processing)
            .environment(\.scenePhase, .active))
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 320, height: 640))
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer { window.isHidden = true; window.rootViewController = nil }
        host.view.layoutIfNeeded()
        func find(_ layer: CALayer) -> CAShapeLayer? {
            if let ring = layer as? CAShapeLayer, ring.strokeEnd == 0.75 { return ring }
            return layer.sublayers?.lazy.compactMap { find($0) }.first
        }
        let ring = try XCTUnwrap(find(host.view.layer))
        let owner = try XCTUnwrap(ring.superlayer)
        // onAppear may not have run yet; verify after the hosting update settles.
        let settled = expectation(description: "hosting update")
        DispatchQueue.main.async { settled.fulfill() }
        wait(for: [settled], timeout: 2)
        let animation = try XCTUnwrap(ring.animation(forKey: "runningRotation") as? CABasicAnimation)
        XCTAssertEqual(animation.keyPath, "transform.rotation.z")
        XCTAssertEqual(animation.toValue as? Double, 2 * Double.pi)
        XCTAssertTrue(animation.repeatCount.isInfinite)
        let beginTime = animation.beginTime
        owner.position.y += 100
        host.view.setNeedsLayout()
        host.view.layoutIfNeeded()
        XCTAssertEqual(ring.animation(forKey: "runningRotation")?.beginTime, beginTime)
        XCTAssertEqual(ring.animationKeys(), ["runningRotation"])
        XCTAssertEqual(ring.position, CGPoint(x: ring.bounds.midX, y: ring.bounds.midY))
        window.rootViewController = nil
        XCTAssertNil(ring.animation(forKey: "runningRotation"))
    }
}

@MainActor final class MessageImageDecodeTests: XCTestCase {
    func testLargeImageIsDownsampledWithoutChangingAspectRatio() async throws {
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let image = UIGraphicsImageRenderer(size: CGSize(width: 4096, height: 256), format: format).image { context in
            UIColor.blue.setFill()
            context.fill(CGRect(x: 0, y: 0, width: 4096, height: 256))
        }
        let data = try XCTUnwrap(image.pngData())
        let decoded = await PadMessageImageStore.decode(data)
        let thumbnail = try XCTUnwrap(decoded)
        let bitmap = try XCTUnwrap(thumbnail.cgImage)
        XCTAssertLessThanOrEqual(bitmap.width, 1024)
        XCTAssertEqual(Double(bitmap.width) / Double(bitmap.height), 16, accuracy: 0.1)
        let invalid = await PadMessageImageStore.decode(Data("not an image".utf8))
        XCTAssertNil(invalid)
    }
}

@MainActor final class MessageMeasurementCacheTests: XCTestCase {
    func testCommentaryKeepsMarkdownAndSeparateDynamicTypeMeasurements() throws {
        let source = "进度 **核对** [链接](https://example.com)"
        let note = PadMessageLayout.entry(text: source, style: .agent, commentarySize: 14)
        XCTAssertTrue(note === PadMessageLayout.entry(text: source, style: .agent, commentarySize: 14))
        XCTAssertFalse(note === PadMessageLayout.entry(text: source, style: .agent))
        let scaled = PadMessageLayout.entry(text: source, style: .agent, commentarySize: 21)
        XCTAssertFalse(note === scaled)
        XCTAssertEqual(note.attributed.string, "进度 核对 链接")
        XCTAssertNotNil(note.attributed.attribute(.link, at: note.attributed.length - 1, effectiveRange: nil))
        for (entry, height) in [(note, CGFloat(20)), (scaled, 30)] {
            let paragraph = try XCTUnwrap(entry.attributed.attribute(.paragraphStyle, at: 0,
                effectiveRange: nil) as? NSParagraphStyle)
            XCTAssertEqual(paragraph.minimumLineHeight, height, accuracy: 0.1)
        }
    }

    func testMessageBoundaryIsPartOfTheAttributedMeasurementCacheKey() {
        let source = "\n# 标题\n\n"
        let exterior = PadMessageLayout.entry(text: source, style: .agent)
        let interior = PadMessageLayout.entry(text: source, style: .agent, boundary: [])
        XCTAssertFalse(exterior === interior)
        XCTAssertEqual(exterior.attributed.string, "标题")
        XCTAssertEqual(interior.attributed.string, "\n标题\n\n")
        XCTAssertTrue(exterior === PadMessageLayout.entry(text: source, style: .agent))
    }

    func testUserBubbleMeasuresDisplayedReadingText() {
        let text = "更新 iphone"
        let displayed = PadMessageLayout.entry(text: text, style: .user, skin: .codexFlat)
        XCTAssertEqual(PadMessageLayout.bodyWidth(text: text, style: .user), displayed.naturalWidth)
    }

    private func view(_ entry: PadMessageLayout.Entry) -> UITextView {
        let view = UITextView()
        view.isEditable = false
        view.isScrollEnabled = false
        view.textContainerInset = .zero
        view.textContainer.lineFragmentPadding = 0
        view.attributedText = entry.attributed
        return view
    }

    func testPreviewMatchesNativeLineGeometryAndLifecycle() async throws {
        typealias Measure = ConversationTextMeasurement
        let entry = PadMessageLayout.entry(text: "### 中英 Mixed\n\n" +
            String(repeating: "**粗体** with emphasis e\u{301} and emoji 👩🏽‍💻. اختبار العربية。\n", count: 72), style: .agent)
        let source = try XCTUnwrap(Measure.Source(entry.attributed))
        let storage = NSTextStorage(attributedString: entry.attributed)
        let manager = ConversationAppendLayoutManager()
        let container = NSTextContainer(size: .zero)
        storage.addLayoutManager(manager)
        manager.addTextContainer(container)
        let native = UITextView(frame: .zero, textContainer: container)
        native.isEditable = false
        native.isScrollEnabled = false
        native.textContainerInset = .zero
        container.lineFragmentPadding = 0
        container.widthTracksTextView = false
        let worker = Measure()
        let index = entry.attributed.length / 2
        for (width, scale): (CGFloat, CGFloat) in [(320.5, 2), (280, 3)] {
            container.size = CGSize(width: width, height: .greatestFiniteMagnitude)
            manager.ensureLayout(for: container)
            let line = manager.lineFragmentRect(forGlyphAt: manager.glyphIndexForCharacter(at: index), effectiveRange: nil)
            let request = Measure.PreviewRequest(index: 0,
                placement: .line(utf16Index: index, offsetFromVisibleTop: 0),
                viewportHeight: 245, scale: scale, traits: native.traitCollection)
            let batch = await worker.layoutBatch([.init(source, width: width)], preview: request)
            guard case .ready(let band) = batch?.preview else { return XCTFail("Missing UIKit text band") }
            XCTAssertEqual(band.size.height, ceil(manager.usedRect(for: container).height))
            XCTAssertEqual(try XCTUnwrap(band.lineTop), line.minY, accuracy: 0.5)
            XCTAssertEqual(band.image.width, Int(ceil(width * scale)))
            XCTAssertEqual(band.scale, scale)
            XCTAssertLessThan(band.rect.height, band.size.height)
            XCTAssertTrue(band.covers(CGRect(x: 0, y: line.minY, width: width, height: 245)))
            XCTAssertNil(entry.cachedSize(width: width, view: native))
        }
        XCTAssertNil(Measure.PreviewPolicy.allocation(width: 640, height: 1000, scale: 3))
        XCTAssertEqual(entry.measurementCount, 0)
    }

    func testSystemSizeIsReusedAcrossRecreatedTextViews() {
        let text = String(repeating: "Long **Markdown** with a [link](https://example.com).\n", count: 150)
        let entry = PadMessageLayout.entry(text: text, style: .agent)
        let firstView = view(entry)
        let width: CGFloat = 327.25
        let raw = firstView.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude))
        let expected = CGSize(width: min(width, ceil(raw.width)), height: ceil(raw.height))
        XCTAssertEqual(entry.size(width: width, view: firstView), expected)
        let count = entry.measurementCount
        let recreated = PadMessageLayout.entry(text: text, style: .agent)
        XCTAssertTrue(entry === recreated)
        for _ in 0..<100 {
            XCTAssertEqual(recreated.size(width: width, view: view(recreated)), expected)
        }
        XCTAssertEqual(entry.measurementCount, count)
    }

    func testFractionalWidthConfigurationAndBodyChangesInvalidate() {
        let text = "cache-input-\(UUID())\n" + String(repeating: "word ", count: 100)
        let entry = PadMessageLayout.entry(text: text, style: .agent)
        let textView = view(entry)
        _ = entry.size(width: 300.1, view: textView)
        _ = entry.size(width: 300.2, view: textView)
        XCTAssertEqual(entry.measurementCount, 2)
        textView.textContainerInset.bottom = 12
        let changed = entry.size(width: 300.2, view: textView)
        let raw = textView.sizeThatFits(CGSize(width: 300.2, height: .greatestFiniteMagnitude))
        XCTAssertEqual(changed.height, ceil(raw.height))
        XCTAssertEqual(entry.measurementCount, 3)
        textView.traitOverrides.preferredContentSizeCategory = .accessibilityExtraExtraExtraLarge
        _ = entry.size(width: 300.2, view: textView)
        XCTAssertEqual(entry.measurementCount, 4)
        textView.textContainer.lineFragmentPadding = 5
        _ = entry.size(width: 300.2, view: textView)
        XCTAssertEqual(entry.measurementCount, 5)
        XCTAssertFalse(entry === PadMessageLayout.entry(text: "different body", style: .agent))
        XCTAssertFalse(entry === PadMessageLayout.entry(text: text, style: .user))
        PadMessageLayout.removeAllCachedEntries()
        let reloaded = PadMessageLayout.entry(text: text, style: .agent)
        XCTAssertFalse(entry === reloaded)
        XCTAssertEqual(reloaded.size(width: 300.2, view: view(reloaded)),
                       entry.size(width: 300.2, view: view(entry)))
    }

    func testProposalStorageIsBoundedAndEvictedInputsRemeasureCorrectly() {
        let entry = PadMessageLayout.entry(text: "bounded \(UUID())", style: .agent)
        let textView = view(entry)
        for width in 200..<220 { _ = entry.size(width: CGFloat(width), view: textView) }
        let before = entry.measurementCount
        let result = entry.size(width: 200, view: textView)
        XCTAssertEqual(entry.measurementCount, before + 1)
        let raw = textView.sizeThatFits(CGSize(width: 200, height: CGFloat.greatestFiniteMagnitude))
        XCTAssertEqual(result, CGSize(width: min(200, ceil(raw.width)), height: ceil(raw.height)))
    }
}

enum LongReplySample {
    static let marker = "Complete final line"
    static func body(dividers: Int, table: Bool = false) -> String {
        let sections = (0..<24).map { index in
            let separator = index < dividers ? "---\n\n" : ""
            return "### 第 \(index) 节 **Reading**\n\n- 中文段落和 English\n- 第二项\n\n"
                + String(repeating: "混合文本检查自动换行以及标点。A paragraph with wrapped lines. ", count: 6)
                + "\n\n" + separator
        }
        let extra = table ? "\n\n| 表 | 值 |\n| --- | --- |\n| 一 | First |\n\n" : ""
        return sections.joined() + extra + "\n\n```swift\nlet end = true\n```\n\n" + marker
    }

    @MainActor static func find(_ parent: UIView) -> UITextView? {
        if let leaf = parent as? UITextView, leaf.text.hasSuffix(marker) { return leaf }
        for child in parent.subviews {
            if let match = find(child) { return match }
        }
        return nil
    }

    @MainActor static func assertVisible(in scroll: UIScrollView, overlay: CGFloat = 0,
                                         file: StaticString = #filePath, line: UInt = #line) throws {
        let view = try XCTUnwrap(find(scroll), "Latest rendered end marker missing", file: file, line: line)
        let manager = view.layoutManager
        let laidOut = manager.glyphRange(for: view.textContainer)
        let span = (view.text as NSString).range(of: marker, options: .backwards)
        let glyphs = manager.glyphRange(forCharacterRange: span, actualCharacterRange: nil)
        XCTAssertTrue(NSLocationInRange(glyphs.location, laidOut), file: file, line: line)
        XCTAssertEqual(NSMaxRange(laidOut), manager.numberOfGlyphs, file: file, line: line)
        guard glyphs.length > 0, NSMaxRange(glyphs) <= NSMaxRange(laidOut) else {
            return XCTFail("Final glyph is outside the text container", file: file, line: line)
        }
        let last = manager.lineFragmentUsedRect(forGlyphAt: NSMaxRange(glyphs) - 1, effectiveRange: nil)
        XCTAssertGreaterThan(last.height, 0, file: file, line: line)
        var ancestor: UIView? = view
        while let node = ancestor, node !== scroll {
            if node === view || node.clipsToBounds {
                XCTAssertLessThanOrEqual(view.convert(last, to: node).maxY, node.bounds.maxY + 0.5, file: file, line: line)
            }
            ancestor = node.superview
        }
        let visible = view.convert(last, to: scroll)
        XCTAssertGreaterThanOrEqual(visible.minY, scroll.bounds.minY + scroll.adjustedContentInset.top, file: file, line: line)
        XCTAssertLessThanOrEqual(visible.maxY, scroll.bounds.maxY - scroll.adjustedContentInset.bottom - overlay + 0.5,
                                 file: file, line: line)
    }
}

/// Actual UICollectionView + hosted SwiftUI cells, not source-string assertions.
@MainActor final class NativeTimelineLayoutTests: XCTestCase {
    private let imageStore = PadMessageImageStore()
    private var window: UIWindow!
    private var handle: PadNativeTimelineHandle!
    private var controller: PadNativeTimelineController<AnyView, AnyView>!
    private var scroll: UICollectionView!

    private func input(count: Int = 180, first: Int = 0, tailHeight: CGFloat = 120,
                       saved: PadTimelineReadingPosition? = nil, ready: Bool = true, composerHeight: CGFloat = 70,
                       heightAdjustment: CGFloat = 0, composer: AnyView? = nil) -> PadNativeTimeline<AnyView, AnyView> {
        let ids = (first..<count).map { "row:\($0)" }
        let versions = Dictionary(uniqueKeysWithValues: ids.map {
            ($0, PadNativeTimelineRowVersion(decoration: $0 == ids.last ? "\(tailHeight)" : "fixed:\(heightAdjustment)"))
        })
        return .init(ids: ids, versions: versions, ready: ready, savedPosition: saved,
            jumpRevision: 0, keyboard: .init(), handle: handle,
            imageStore: imageStore, dynamicTypeSize: .large,
            row: { id, width in
                let index = Int(id.split(separator: ":").last!)!
                return AnyView(Text(id).frame(width: width, height: index == count - 1 ? tailHeight : CGFloat(40 + index % 7 * 35) + heightAdjustment))
            }, composer: composer ?? AnyView(TextField("Native test input", text: .constant(""))
                .accessibilityIdentifier("native-layout-input").frame(height: composerHeight)),
            onScrollView: { self.scroll = $0 as? UICollectionView }, onNearTop: { _, _, _ in },
            onSave: { _ in }, onUserInteraction: {}, onVisibleFrames: { _, _ in })
    }
    private func start(count: Int = 180, saved: PadTimelineReadingPosition? = nil) async throws {
        handle = PadNativeTimelineHandle()
        controller = PadNativeTimelineController(input: input(count: count, saved: saved))
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: 393, height: 852)
        window.rootViewController = controller
        window.makeKeyAndVisible()
        await settle()
    }
    private func settle() async {
        for _ in 0..<8 {
            window.layoutIfNeeded()
            controller?.view.layoutIfNeeded()
            scroll?.layoutIfNeeded()
            try? await Task.sleep(for: .milliseconds(25))
        }
    }
    func testInitialHistoryLookupCommitsOnlyTheResolvedWindow() async throws {
        handle = PadNativeTimelineHandle()
        controller = PadNativeTimelineController(input: input(first: 160, ready: false))
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        window = UIWindow(windowScene: scene)
        window.rootViewController = controller
        window.makeKeyAndVisible()
        await settle()
        controller.update(input(ready: false))
        await settle()
        XCTAssertEqual(controller.snapshotCount, 0)
        let saved = PadTimelineReadingPosition(followsLatest: false, entryID: "row:73", minY: -16)
        controller.update(input(saved: saved))
        await settle()
        XCTAssertEqual(controller.snapshotCount, 1)
        let restored = try XCTUnwrap(handle.currentPosition?())
        XCTAssertEqual(restored.entryID, saved.entryID)
        XCTAssertEqual(restored.minY, saved.minY, accuracy: 1)
    }

    func testConversationBurstKeepsEditorAndLatestMessageDocked() async throws {
        let suite = "native-burst-\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!),
            data: { _ in throw CancellationError() }, bytes: { _ in throw CancellationError() },
            sessionSyncSocket: { throw CancellationError() })
        let connection = PadConnection(transportOverride: transport, defaults: defaults)
        connection.serverID = suite
        connection.connected = true
        let workspace = PadWorkspace(defaults: defaults)
        let decoder = JSONDecoder()
        workspace.sessions = [try decoder.decode(ClientSession.self, from: Data("""
            {"id":"burst","logicalSessionId":"burst","sessionKind":"worker","workerSessionId":"burst",
             "projectId":"project","title":"Burst","providerId":"local","executionStatus":"idle","updatedAt":"now"}
            """.utf8))]
        workspace.rebuildGroups()
        workspace.selection = "burst"
        let model = Data("""
            {"schemaVersion":1,"sessionId":"burst","modelCatalogScope":"test","readMessages":true,
             "send":{"available":false},"stop":{"available":false},"composer":true,
             "currentModel":"local","currentReasoningLevel":"high",
             "models":[{"id":"local","name":"Local model","reasoningLevels":["low","medium","high"]}],
             "switchModel":{"available":true},"switchReasoning":{"available":true}}
            """.utf8)
        let capabilities = try decoder.decode(ClientSessionCapabilities.self, from: model)
        let configuration = try decoder.decode(ClientComposerConfiguration.self, from: model)
        let usage = try decoder.decode(ClientSessionUsage.self, from: Data("""
            {"schemaVersion":1,"sessionId":"burst","accountFresh":true,
             "context":{"usedTokens":10000,"contextWindow":20000,"remainingTokens":10000,"usedPercent":50},
             "account":{"available":true,"provider":"local","model":"local","rateLimits":{"primary":{"usedPercent":37}}}}
            """.utf8))
        let rows = try (0..<200).map { index in
            let row = ["id": "row-\(index)", "type": "agentMessage", "turnId": "t-\(index)",
                       "presentationRole": "final_answer",
                       "text": "## Reply \(index)\n\n| A | B |\n| --- | --- |\n| **value** | \(index) |\n\n" +
                           String(repeating: "Markdown **body** with multiple lines. ", count: index % 7 + 1)]
            return try JSONDecoder().decode(ClientMessage.self, from: JSONSerialization.data(withJSONObject: row))
        }
        workspace.messages = Array(rows.prefix(20))
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        window = UIWindow(windowScene: scene)
        window.rootViewController = UIHostingController(rootView: NavigationStack {
            ConversationView(connection: connection, workspace: workspace, sessionID: "burst",
                messageImages: PadMessageImageStore(), onBack: {}, onOpenDetail: {}, onOpenWorktrees: {})
        })
        window.makeKeyAndVisible()
        func editor(in view: UIView) -> UITextView? {
            if let text = view as? PadComposerTextView.SubmitTextView { return text }
            for child in view.subviews { if let text = editor(in: child) { return text } }
            return nil
        }
        for _ in 0..<100 {
            window.layoutIfNeeded()
            if let list = findCollection(in: window), list.accessibilityIdentifier == "conversation-timeline",
               !list.visibleCells.isEmpty, editor(in: window) != nil { break }
            try await Task.sleep(for: .milliseconds(20))
        }
        scroll = try XCTUnwrap(findCollection(in: window))
        XCTAssertEqual(scroll.accessibilityIdentifier, "conversation-timeline")
        let field = try XCTUnwrap(editor(in: window))
        let start = field.convert(field.bounds, to: window)
        XCTAssertGreaterThan(start.height, 0)
        let startViewport = scroll.bounds.height
        var drift: CGFloat = 0, heightChange: CGFloat = 0, viewportChange: CGFloat = 0
        var blankFrames = 0
        for frame in 0..<90 {
            // Exercise the real mode, permission, model, voice, context and
            // quota controls. Their responses can arrive in different frames.
            if frame == 2 { workspace.capabilities = capabilities }
            if frame == 4 { workspace.messages = rows }
            if frame == 6 { workspace.composerConfiguration = configuration }
            if (8...68).contains(frame), frame.isMultiple(of: 3) {
                workspace.applyUsage(frame.isMultiple(of: 2) ? nil : usage, authoritative: true)
            }
            if (36...60).contains(frame) {
                workspace.messages[rows.count - 1].text += " stream \(frame)"
            }
            try await Task.sleep(for: .milliseconds(16))
            let rect = field.convert(field.bounds, to: window)
            drift = max(drift, abs(rect.minY - start.minY))
            heightChange = max(heightChange, abs(rect.height - start.height))
            viewportChange = max(viewportChange, abs(scroll.bounds.height - startViewport))
            if scroll.visibleCells.isEmpty { blankFrames += 1 }
        }
        XCTAssertTrue(editor(in: window) === field)
        XCTAssertEqual(workspace.displayEntries.last?.id, "message:row-199")
        XCTAssertLessThanOrEqual(drift, 1)
        XCTAssertLessThanOrEqual(heightChange, 1)
        XCTAssertLessThanOrEqual(viewportChange, 1)
        XCTAssertEqual(blankFrames, 0)
        XCTAssertEqual(scroll.contentOffset.y, maximum, accuracy: 1)
        let tail = IndexPath(item: scroll.numberOfItems(inSection: 0) - 1, section: 0)
        XCTAssertNotNil(scroll.cellForItem(at: tail))
        print("conversation-burst samples=90 rows=200 editorYDelta=\(drift) heightDelta=\(heightChange) viewportDelta=\(viewportChange) emptySamples=\(blankFrames)")
    }

    func testQueueSummaryKeepsPhoneAndTabletHistoryAnchorsDuringScroll() async throws {
        try await start()
        let queue = ClientMessageQueueState(sessionID: "fixture")
        let bar = ConversationShortcutBar(checklistBadge: nil, childCount: 0, runningChildren: false,
            noticeCount: 0, showsQuickMessages: true, messageQueue: ConversationMessageQueue(state: queue) {
                XCTFail("Collapsed queue fetched previews")
                throw CancellationError()
            }, quickMessages: { _ in EmptyView() }, panel: { _, _ in EmptyView() })
        let summaries = try (1...32).map { i in
            try JSONDecoder().decode(ClientMessageQueueSummary.self, from: Data(
                #"{"schemaVersion":1,"count":\#(i),"paused":\#(i.isMultiple(of: 2)),"generation":\#(i),"revision":\#(i)}"#.utf8))
        }
        queue.accept(summaries[0])
        controller.update(input(composer: AnyView(bar)))
        for (page, width) in [CGFloat(393), 820].enumerated() {
            window.frame.size.width = width
            await settle()
            handle.scrollToEntry?("row:80")
            await settle()
            let anchor = try XCTUnwrap(handle.currentPosition?())
            let start = page * 16
            queue.accept(summaries[start + 1])
            await settle()
            let after = try XCTUnwrap(handle.currentPosition?())
            XCTAssertEqual(after.entryID, anchor.entryID)
            XCTAssertEqual(after.minY, anchor.minY, accuracy: 2)
            controller.scrollViewWillBeginDragging(scroll)
            for step in 2..<16 {
                let offset = scroll.contentOffset.y + 20
                queue.accept(summaries[start + step])
                scroll.setContentOffset(CGPoint(x: 0, y: offset), animated: false)
                window.layoutIfNeeded()
                await Task.yield()
                XCTAssertEqual(scroll.contentOffset.y, offset, accuracy: 2)
            }
            controller.scrollViewDidEndDragging(scroll, willDecelerate: false)
            XCTAssertEqual(scroll.numberOfItems(inSection: 0), 180)
        }
    }

    func testImageGeometryPublicationWaitsForNativeScrollbarInteractionToEnd() async throws {
        try await start()
        var commits = 0
        XCTAssertNotNil(imageStore.commitGeometry)
        handle.scrollbarInteraction?(true)
        imageStore.commitGeometry? { commits += 1 }
        XCTAssertEqual(commits, 0)
        handle.scrollbarInteraction?(false)
        await settle()
        XCTAssertEqual(commits, 1)
    }

    func testLatePreviewsAndWrappedUserTextStayInsideAdjacentRows() async throws {
        // Deliver both previews only after ChatLayout has sized the placeholder row.
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let preview = UIGraphicsImageRenderer(size: CGSize(width: 420, height: 300), format: format)
            .pngData { $0.fill(CGRect(x: 0, y: 0, width: 420, height: 300)) }
        let gate = AsyncStream<Void>.makeStream()
        let ready = Task { for await _ in gate.stream {} }
        defer { gate.continuation.finish() }
        let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!),
            data: { _ in throw CancellationError() }, bytes: { request in
                await ready.value
                let bytes = BackendByteStream(chunks: AsyncThrowingStream { stream in
                    stream.yield(preview)
                    stream.finish()
                })
                return (bytes, HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil,
                    headerFields: ["Content-Type": "image/png", "Content-Length": String(preview.count),
                                   "X-Corptie-Image-Variant": "preview"])!)
            })
        let connection = PadConnection(transportOverride: transport)
        let images = imageStore
        let text = String(repeating: "请检查 iPad 和桌面端的导航位置，消息自动换行以后能否完整显示。", count: 6)
        let fields: [[String: Any]] = [
            ["id": "answer", "turnId": "a", "type": "agentMessage", "presentationRole": "final_answer",
             "text": "两张预览图", "images": [["managedPath": "one.png"], ["managedPath": "two.png"]]],
            ["id": "question", "turnId": "b", "type": "userMessage", "text": text]
        ]
        let messages = try JSONDecoder().decode([ClientMessage].self, from: JSONSerialization.data(withJSONObject: fields))
        handle = PadNativeTimelineHandle()
        let timeline = PadNativeTimeline<AnyView, AnyView>(ids: ["history", "answer", "question", "stopped"],
            versions: ["answer": .init(messages: [messages[0]]), "question": .init(messages: [messages[1]])],
            ready: true, savedPosition: nil, jumpRevision: 0, keyboard: .init(), handle: handle,
            imageStore: images, resizeMode: .geometry, renderSessionID: "test", dynamicTypeSize: .large,
            row: { id, width in
                if id == "history" { return AnyView(Text(id).frame(height: 900)) }
                if id == "stopped" {
                    return AnyView(ProcessCardLayout(expanded: false, laneWidth: width) {
                        ProcessCard(presentation: .init(state: .cancelled, count: 0), phases: [], languageCode: "zh",
                                    expanded: false, toggle: nil) { EmptyView() }
                    })
                }
                let message = messages[id == "answer" ? 0 : 1]
                return AnyView(MobileMessageBubble(message: message, openHandlerSession: { _ in },
                    timelineEntryID: id, canFork: false, laneWidth: width, connection: connection,
                    sessionID: "test", resourceSessionID: "test", images: images, openAttachment: { _ in },
                    canSendSuggestedReply: false, sendSuggestedReply: { _ in }).dynamicTypeSize(.large))
            }, composer: AnyView(Color.clear.frame(height: 30)),
            onScrollView: { [weak self] in self?.scroll = $0 as? UICollectionView },
            onNearTop: { _, _, _ in }, onSave: { _ in }, onUserInteraction: {}, onVisibleFrames: { _, _ in })
        controller = PadNativeTimelineController(input: timeline)
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: 390, height: 844)
        window.rootViewController = controller
        window.makeKeyAndVisible()
        await settle()

        func cell(_ index: Int) throws -> UICollectionViewCell {
            try XCTUnwrap(scroll.cellForItem(at: IndexPath(item: index, section: 0)))
        }
        func checkRows() throws -> CGFloat {
            let answer = try cell(1), user = try cell(2), status = try cell(3)
            let body = try XCTUnwrap(textView(in: user))
            XCTAssertEqual(body.text, text)
            let frame = body.convert(body.bounds, to: user)
            XCTAssertGreaterThanOrEqual(frame.minY, MessageCardMetrics.contentInset - 1)
            XCTAssertLessThanOrEqual(frame.maxY, user.bounds.height - MessageCardMetrics.contentInset + 1)
            XCTAssertLessThanOrEqual(body.caretRect(for: body.endOfDocument).maxY, body.bounds.maxY + 1)
            XCTAssertEqual(user.frame.minY - answer.frame.maxY, PadTimelineLayoutMetrics.rowSpacing, accuracy: 1)
            XCTAssertEqual(status.frame.minY - user.frame.maxY, PadTimelineLayoutMetrics.rowSpacing, accuracy: 1)
            assertBottom()
            return user.bounds.height
        }
        let snapshots = controller.snapshotCount
        let initialHeight = try checkRows()
        let placeholder = try cell(1).bounds.height
        gate.continuation.finish()
        for _ in 0..<100 {
            if messages[0].images.allSatisfy({ images.geometry(sessionID: "test", managedPath: $0.managedPath) != nil }) { break }
            try await Task.sleep(for: .milliseconds(10))
        }
        await settle()
        XCTAssertGreaterThan(try cell(1).bounds.height, placeholder + 20)
        XCTAssertEqual(try checkRows(), initialHeight, accuracy: 1)
        await resizeWindow(335, height: 844)
        XCTAssertGreaterThan(try checkRows(), initialHeight)
        await resizeWindow(200, height: 844)
        XCTAssertEqual(try cell(2).bounds.height, MessageCardMetrics.maximumUserCardHeight, accuracy: 1)
        await resizeWindow(390, height: 844)
        XCTAssertEqual(try checkRows(), initialHeight, accuracy: 1)
        XCTAssertEqual(controller.snapshotCount, snapshots)
    }

    private var maximum: CGFloat {
        max(-scroll.adjustedContentInset.top, scroll.contentSize.height - scroll.bounds.height + scroll.adjustedContentInset.bottom)
    }
    private func assertBottom(file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertEqual(scroll.contentOffset.y, maximum, accuracy: 1, file: file, line: line)
        XCTAssertFalse(handle.showsJump, file: file, line: line)
        let last = IndexPath(item: scroll.numberOfItems(inSection: 0) - 1, section: 0)
        XCTAssertNotNil(scroll.cellForItem(at: last), "Real final cell must be realized", file: file, line: line)
        if let attributes = scroll.collectionViewLayout.layoutAttributesForItem(at: last) {
            let bottom = attributes.frame.maxY - scroll.contentOffset.y
            XCTAssertEqual(bottom, scroll.bounds.height - scroll.adjustedContentInset.bottom - 8, accuracy: 2, file: file, line: line)
        }
        XCTAssertLessThan(scroll.visibleCells.count, 30, "Keep native cell virtualization", file: file, line: line)
    }
    func testOneJumpFromHistoryRealizesTailAndHidesButton() async throws {
        try await start()
        handle.scrollbarInteraction?(true)
        scroll.setContentOffset(CGPoint(x: 0, y: 300), animated: false)
        handle.scrollbarInteraction?(false)
        await settle()
        XCTAssertTrue(handle.showsJump)
        handle.jump?()
        await settle()
        assertBottom()
    }
    func testHistoryCardPresentationGapsStayFixedDuringScrollingAndSizing() async throws {
        try await start()
        controller.scrollViewWillBeginDragging(scroll)
        scroll.setContentOffset(CGPoint(x: 0, y: 500), animated: false)
        await settle()
        let probe = HistoricalGapProbe(collection: scroll)
        probe.start()
        // Exercise newly realized heterogeneous rows and sizing corrections
        // under an ambient animation without adding card-spacing animation.
        for step in 0..<12 {
            UIView.animate(withDuration: 0.25) {
                self.controller.update(self.input(heightAdjustment: CGFloat(step % 3 * 9)))
                self.scroll.setContentOffset(CGPoint(x: 0, y: 500 + step * 53), animated: false)
                self.scroll.layoutIfNeeded()
            }
            try? await Task.sleep(for: .milliseconds(40))
        }
        controller.scrollViewDidEndDragging(scroll, willDecelerate: true)
        scroll.setContentOffset(CGPoint(x: 0, y: 1500), animated: true)
        try? await Task.sleep(for: .milliseconds(500))
        controller.scrollViewDidEndDecelerating(scroll)
        await settle()
        probe.stop()
        XCTAssertGreaterThan(probe.pairCount, 20)
        XCTAssertLessThan(probe.maximumGapError, 2, "Adjacent presentation frames must not stretch independently")
        XCTAssertLessThan(scroll.visibleCells.count, 30)
        handle.jump?()
        await settle()
        assertBottom()
    }

    func testShortDragAndInertiaHoldHistoryUntilTheSameRowCanBeRestored() async throws {
        try await start()
        let initial = input(first: 100)
        controller.update(initial)
        await settle()
        handle.scrollToEntry?("row:120")
        await settle()
        controller.scrollViewWillBeginDragging(scroll)
        scroll.setContentOffset(CGPoint(x: 0, y: scroll.contentOffset.y + 18), animated: false)
        controller.scrollViewDidEndDragging(scroll, willDecelerate: true)
        let page = input()
        XCTAssertEqual(handle.motion.presentedIDs(page.ids), initial.ids)
        let before = try XCTUnwrap(handle.currentPosition?())
        XCTAssertEqual(before.entryID, "row:120")
        XCTAssertEqual(before.minY, -18, accuracy: 2)
        controller.scrollViewDidEndDecelerating(scroll)
        XCTAssertEqual(handle.motion.presentedIDs(page.ids), page.ids)
        controller.update(page)
        await settle()
        let after = try XCTUnwrap(handle.currentPosition?())
        XCTAssertEqual(after.entryID, before.entryID)
        XCTAssertEqual(after.minY, before.minY, accuracy: 2)
        handle.jump?()
        await settle()
        assertBottom()
    }

    func testSnapshotDuringUserScrollDoesNotRestoreOldReadingAnchor() async throws {
        try await start()
        controller.scrollViewWillBeginDragging(scroll)
        scroll.setContentOffset(CGPoint(x: 0, y: 800), animated: false)
        await settle()
        controller.update(input(first: -20))
        // The user's newer offset owns the viewport, not the snapshot anchor.
        scroll.setContentOffset(CGPoint(x: 0, y: 1250), animated: false)
        await settle()
        let offset = scroll.contentOffset.y
        scroll.setContentOffset(CGPoint(x: 0, y: offset + 100), animated: false)
        await settle()
        XCTAssertEqual(scroll.contentOffset.y, offset + 100, accuracy: 1)
        controller.scrollViewDidEndDragging(scroll, willDecelerate: false)
    }
    func testJumpInterruptsActiveThumbAndNativeAnimatedScrolling() async throws {
        try await start()
        handle.scrollbarInteraction?(true)
        scroll.setContentOffset(CGPoint(x: 0, y: 500), animated: true)
        try await Task.sleep(for: .milliseconds(40))
        handle.jump?()
        await settle()
        assertBottom()
    }
    func testBottomBounceDoesNotShowHistoryControl() async throws {
        try await start()
        handle.scrollbarInteraction?(true)
        scroll.setContentOffset(CGPoint(x: 0, y: maximum + 60), animated: false)
        await settle()
        XCTAssertFalse(handle.showsJump)
        handle.scrollbarInteraction?(false)
    }
    func testViewportResizeAndSameIDTailGrowthStayDocked() async throws {
        try await start()
        for height in [CGFloat(520), 852, 610, 852] {
            window.frame.size.height = height
            window.setNeedsLayout()
            await settle()
            assertBottom()
        }
        controller.update(input(tailHeight: 450))
        await settle()
        assertBottom()
    }
    func testDisplacedLastCellRecoversWithoutAnotherSnapshot() async throws {
        try await start()
        controller.update(input(tailHeight: 1800))
        await settle()
        assertBottom()
        let last = IndexPath(item: 179, section: 0)
        let count = controller.snapshotCount
        let cell = try XCTUnwrap(scroll.cellForItem(at: last))
        // Model an interrupted self-sizing pass: the offset is at the bottom
        // but the only cell covering the reading area was laid out above it.
        cell.frame.origin.y = scroll.bounds.minY - cell.bounds.height - 50
        XCTAssertFalse(cell.frame.intersects(scroll.bounds))
        controller.update(input(tailHeight: 1800))
        await settle()
        let restored = try XCTUnwrap(scroll.cellForItem(at: last))
        XCTAssertTrue(restored.frame.intersects(scroll.bounds.inset(by: scroll.adjustedContentInset)))
        XCTAssertEqual(controller.snapshotCount, count)
        assertBottom()
    }
    func testHistoryBookmarkSurvivesPrependAndResize() async throws {
        let bookmark = PadTimelineReadingPosition(followsLatest: false, entryID: "row:80", minY: -25)
        try await start(saved: bookmark)
        XCTAssertEqual(handle.currentPosition?()?.followsLatest, false)
        window.frame.size.height = 600
        window.setNeedsLayout()
        await settle()
        let restored = handle.currentPosition?()
        XCTAssertEqual(restored?.entryID, "row:80")
        XCTAssertEqual(restored?.minY ?? 999, -25, accuracy: 2)
    }
    func testPrependingHistoryPreservesActualVisibleMessageOffset() async throws {
        try await start()
        for _ in 0..<3 {
            controller.update(input(first: 50))
            await settle()
            handle.scrollToEntry?("row:90")
            await settle()
            let before = try XCTUnwrap(handle.currentPosition?())
            controller.update(input(first: 0))
            await settle()
            let after = try XCTUnwrap(handle.currentPosition?())
            XCTAssertEqual(after.entryID, before.entryID)
            XCTAssertEqual(after.minY, before.minY, accuracy: 2)
        }
    }
    func testJumpDuringSnapshotUpdateCannotRestoreOldHistoryAnchor() async throws {
        try await start()
        handle.scrollToEntry?("row:60")
        await settle()
        controller.update(input(count: 181, tailHeight: 380))
        handle.jump?()
        await settle()
        assertBottom()
    }
    func testDetachedOwnerDoesNotClearReplacementControllerCommands() async throws {
        try await start()
        let old = controller
        let replacement = PadNativeTimelineController(input: input())
        window.rootViewController = replacement
        controller = replacement
        await settle()
        old?.detach()
        XCTAssertNotNil(handle.jump)
        handle.jump?()
        await settle()
        assertBottom()
    }
    func testHostedCellsDoNotRetainTheDetachedController() async throws {
        try await start()
        weak var released = controller
        controller.detach()
        window.isHidden = true
        window.rootViewController = nil
        controller = nil
        scroll = nil
        // UIKit releases the old root after the run-loop transaction commits;
        // Task.yield alone does not guarantee a run-loop turn.
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertNil(released)
    }
    func testShortConversationIsBottomAligned() async throws {
        try await start(count: 1)
        assertBottom()
    }
    func testWidthChangesReconfigureHostedCardsWithoutStaleMargins() async throws {
        try await start()
        let initial = controller.snapshotCount
        for width in [CGFloat(768), 393, 430, 393] {
            window.frame.size.width = width
            window.setNeedsLayout()
            await settle()
            assertBottom()
            XCTAssertEqual(controller.snapshotCount, initial)
            for cell in scroll.visibleCells {
                XCTAssertEqual(cell.frame.minX, PadTimelineLayoutMetrics.horizontalMargin, accuracy: 1)
                XCTAssertEqual(cell.frame.width, scroll.bounds.width - 2 * PadTimelineLayoutMetrics.horizontalMargin, accuracy: 1)
            }
        }
    }
    private actor ResizeTransport {
        private(set) var requests = 0
        func attempted() { requests += 1 }
    }

    private var paginationEvents: [Bool] = []
    private var actionCount = 0
    private var saveCount = 0

    private func mountCompletedProse(mode: ConversationTextMeasurement.ResizeMode, transport: ResizeTransport,
                                     completed: Bool = true, source: String? = nil) async throws {
        let local = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!),
            data: { _ in await transport.attempted(); throw CancellationError() },
            bytes: { _ in await transport.attempted(); throw CancellationError() })
        let connection = PadConnection(transportOverride: local)
        PadMessageLayout.removeAllCachedEntries()
        let text = source ?? ("### 长回复\n\n" + String(repeating:
            "**Markdown** 与 English 文本在调整窗口大小时换行。A multi-line paragraph tests visible layout.\n\n", count: 52))
        let fields: [String: Any] = ["id": "resize:reply", "turnId": "t1", "type": "agentMessage",
            "text": text, "presentationRole": "final_answer", "turnStatus": completed ? "completed" : "running"]
        let message = try JSONDecoder().decode(ClientMessage.self, from: JSONSerialization.data(withJSONObject: fields))
        handle = PadNativeTimelineHandle()
        let images = imageStore
        let ids = (0..<159).map { "older:\($0)" } + [message.id]
        let timeline = PadNativeTimeline<AnyView, AnyView>(ids: ids, versions: [message.id: .init(messages: [message])],
            ready: true, savedPosition: nil, jumpRevision: 0, keyboard: .init(), handle: handle,
            imageStore: images, tracksVisibleFrames: false, resizeMode: mode, dynamicTypeSize: .large,
            row: { [weak self] id, width in
                guard id == message.id else { return AnyView(Text(id).frame(width: width, height: 50)) }
                return AnyView(MobileMessageBubble(message: message, openHandlerSession: { _ in self?.actionCount += 1 },
                    canFork: false, laneWidth: width, connection: connection, sessionID: "resize",
                    resourceSessionID: "resize", images: images, openAttachment: { _ in self?.actionCount += 1 },
                    canSendSuggestedReply: false, sendSuggestedReply: { _ in self?.actionCount += 1 }))
            }, composer: AnyView(Color.clear.frame(height: 30)),
            onScrollView: { [weak self] in self?.scroll = $0 as? UICollectionView },
            onNearTop: { [weak self] top, user, underfilled in
                if (user && top) || underfilled { self?.paginationEvents.append(underfilled) }
            }, onSave: { [weak self] _ in self?.saveCount += 1 },
            onUserInteraction: {}, onVisibleFrames: { _, _ in })
        controller = PadNativeTimelineController(input: timeline)
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: 393, height: 568)
        window.rootViewController = controller
        window.makeKeyAndVisible()
        await settle()
    }

    private func resizeWindow(_ width: CGFloat, height: CGFloat = 568) async {
        window.frame.size = CGSize(width: width, height: height)
        window.setNeedsLayout()
        await settle()
    }

    func testWidthOnlySkipsSnapshotAndRepairsPrefetchedCell() async throws {
        let transport = ResizeTransport()
        try await mountCompletedProse(mode: .geometry, transport: transport)
        let count = controller.snapshotCount
        for width: CGFloat in [432, 357, 530] {
            await resizeWindow(width)
            let body = try XCTUnwrap(textView(in: scroll))
            let lane = scroll.bounds.width - 2 * PadTimelineLayoutMetrics.horizontalMargin
            XCTAssertEqual(body.bounds.width, PadMessageLayout.fullLaneTextWidth(lane), accuracy: 1)
            XCTAssertEqual(controller.snapshotCount, count)
            assertBottom()
        }
        controller.scrollViewWillBeginDragging(scroll)
        scroll.setContentOffset(CGPoint(x: 0, y: 310), animated: false)
        controller.scrollViewDidEndDragging(scroll, willDecelerate: false)
        await resizeWindow(402)
        handle.jump?()
        await settle()
        let body = try XCTUnwrap(textView(in: scroll))
        let lane = scroll.bounds.width - 2 * PadTimelineLayoutMetrics.horizontalMargin
        XCTAssertEqual(body.bounds.width, PadMessageLayout.fullLaneTextWidth(lane), accuracy: 1)
        XCTAssertEqual(controller.snapshotCount, count)
        XCTAssertEqual(controller.previewCommits, 0)
        assertBottom()
    }

    func testGeometryOnlyFinishesWithoutPreviewHost() async throws {
        let transport = ResizeTransport()
        try await mountCompletedProse(mode: .geometry, transport: transport)
        let body = try XCTUnwrap(textView(in: scroll))
        let binding = try XCTUnwrap(body.delegate as? PadMessageText.Coordinator)
        let lane = try XCTUnwrap(binding.lane)
        let entry = try XCTUnwrap(binding.layoutEntry)
        XCTAssertNil(binding.host)
        let snapshots = controller.snapshotCount
        controller.setInteractiveResize(true)
        await resizeWindow(408)
        await resizeWindow(443)
        let width = PadMessageLayout.fullLaneTextWidth(lane.width)
        let size = try XCTUnwrap(binding.acceptedSize(for: entry, width: width))
        XCTAssertEqual(size.height, body.bounds.height, accuracy: 1)
        XCTAssertEqual(size.width, body.bounds.width, accuracy: 1)
        // End during the next sampling window. The native leaf must get the last lane.
        window.frame.size.width = 473
        window.layoutIfNeeded()
        controller.view.layoutIfNeeded()
        controller.setInteractiveResize(false)
        await settle()
        XCTAssertEqual(lane.width, scroll.bounds.width - 2 * PadTimelineLayoutMetrics.horizontalMargin, accuracy: 1)
        XCTAssertEqual(body.bounds.width, PadMessageLayout.fullLaneTextWidth(lane.width), accuracy: 1)
        XCTAssertTrue(body === textView(in: scroll))
        XCTAssertEqual(controller.previewCommits, 0)
        XCTAssertEqual(controller.snapshotCount, snapshots)
        let requests = await transport.requests
        XCTAssertEqual(requests, 0)
        assertBottom()
    }

    func testLongReplyFitsLastGlyphAtBottom() async throws {
        for dividers in [0, 1, 24] {
            try await mountCompletedProse(mode: .geometry, transport: ResizeTransport(),
                source: LongReplySample.body(dividers: dividers, table: dividers == 24))
            for width: CGFloat in [393, 393.5] {
                if width != 393 { await resizeWindow(width) }
                assertBottom()
                try LongReplySample.assertVisible(in: scroll)
            }
            controller.detach()
            window.isHidden = true
            window.rootViewController = nil
        }
    }

    func testResizeEndUsesNativeProseHeight() async throws {
        try await mountCompletedProse(mode: .geometry, transport: ResizeTransport(),
            source: LongReplySample.body(dividers: 1))
        controller.setInteractiveResize(true)
        await resizeWindow(408)
        await resizeWindow(462)
        controller.setInteractiveResize(false)
        await settle()
        let view = try XCTUnwrap(textView(in: scroll))
        let binding = try XCTUnwrap(view.delegate as? PadMessageText.Coordinator)
        let entry = try XCTUnwrap(binding.layoutEntry)
        XCTAssertNil(binding.acceptedSize(for: entry, width: view.bounds.width))
        let measured = try XCTUnwrap(entry.cachedSize(width: view.bounds.width, view: view))
        XCTAssertEqual(view.bounds.height, measured.height, accuracy: 0.5)
        assertBottom()
        try LongReplySample.assertVisible(in: scroll)
    }

    func testAcceptedSizeSkipsSecondSystemProbe() async throws {
        try await mountCompletedProse(mode: .geometry, transport: ResizeTransport())
        let native = try XCTUnwrap(textView(in: scroll))
        let binding = try XCTUnwrap(native.delegate as? PadMessageText.Coordinator)
        let entry = try XCTUnwrap(binding.layoutEntry)
        let lane = try XCTUnwrap(binding.lane)
        controller.setInteractiveResize(true)
        await resizeWindow(408)
        await resizeWindow(462)
        let target = PadMessageLayout.fullLaneTextWidth(lane.width)
        let accepted = try XCTUnwrap(binding.acceptedSize(for: entry, width: target))
        XCTAssertNil(entry.cachedSize(width: target, view: native), "Do not probe the same target through UIKit")
        controller.setInteractiveResize(false)
        let reference = entry.size(width: target, view: native)
        XCTAssertEqual(accepted.height, reference.height, accuracy: 0.5)
        XCTAssertEqual(accepted.width, reference.width, accuracy: 0.5)
    }

    func testImageFailureKeepsValidSizeOnly() async throws {
        typealias Measure = ConversationTextMeasurement
        try await mountCompletedProse(mode: .preview, transport: ResizeTransport())
        let native = try XCTUnwrap(textView(in: scroll))
        let binding = try XCTUnwrap(native.delegate as? PadMessageText.Coordinator)
        let entry = try XCTUnwrap(binding.layoutEntry)
        let key = PadMessageLayout.MeasurementKey(width: 303.5, view: native)
        let source = try XCTUnwrap(binding.prepareMeasurement(key: key))
        let ticket = Measure.PreviewRequest(index: 0, placement: .top, viewportHeight: 520,
                                            scale: 64, traits: native.traitCollection)
        let result = await Measure().layoutBatch([.init(source, width: key.width)], preview: ticket)
        guard case .native(.overBudget) = result?.preview else { return XCTFail("Oversized band accepted") }
        let size = CGSize(width: key.width, height: try XCTUnwrap(result?.heights.first))
        XCTAssertTrue(binding.acceptMeasuredSize(size, key: key))
        XCTAssertEqual(binding.acceptedSize(for: entry, width: key.width), size)
        XCTAssertNil(binding.host?.displayed)
        XCTAssertEqual(native.alpha, 1)
    }

    func testSizeHintExpiresWithEntryAndTraits() async throws {
        try await mountCompletedProse(mode: .geometry, transport: ResizeTransport())
        let native = try XCTUnwrap(textView(in: scroll))
        let binding = try XCTUnwrap(native.delegate as? PadMessageText.Coordinator)
        let entry = try XCTUnwrap(binding.layoutEntry)
        let key = PadMessageLayout.MeasurementKey(width: 317.25, view: native)
        let size = CGSize(width: key.width, height: 920)
        XCTAssertTrue(binding.acceptMeasuredSize(size, key: key))
        XCTAssertEqual(binding.acceptedSize(for: entry, width: key.width), size)
        XCTAssertNil(binding.acceptedSize(for: entry, width: 317.5))
        XCTAssertNil(binding.acceptedSize(for: PadMessageLayout.entry(text: "replacement", style: .agent), width: key.width))
        native.textContainer.maximumNumberOfLines = 1
        XCTAssertNil(binding.acceptedSize(for: entry, width: key.width))
        XCTAssertFalse(binding.acceptMeasuredSize(size, key: key))
        native.textContainer.maximumNumberOfLines = 0
        binding.unbind()
        XCTAssertNil(binding.acceptedSize(for: entry, width: key.width))
    }

    func testInputInterruptsPendingResizeOnce() async throws {
        try await mountCompletedProse(mode: .preview, transport: ResizeTransport())
        let native = try XCTUnwrap(textView(in: scroll))
        let host = try XCTUnwrap(native.superview as? PadProseResizeHost)
        controller.setInteractiveResize(true)
        await resizeWindow(411)
        await resizeWindow(448)
        XCTAssertTrue(host.isPresenting)
        let callback = try XCTUnwrap(host.onInput)
        var deliveries = 0
        host.onInput = { deliveries += 1; callback() }
        host.yieldToInput()
        host.yieldToInput()
        XCTAssertEqual(deliveries, 1)
        XCTAssertEqual(native.frame, host.bounds)
        XCTAssertEqual(native.alpha, 1)
        XCTAssertFalse(host.isPresenting)
        controller.setInteractiveResize(false)
    }

    func testNoPreviewOnRotationKeyboardOrFixedBody() async throws {
        let transport = ResizeTransport()
        try await mountCompletedProse(mode: .preview, transport: transport)
        let snapshots = controller.snapshotCount
        await resizeWindow(570, height: 392)
        await resizeWindow(750, height: 450)
        controller.setInteractiveResize(true)
        await resizeWindow(750, height: 390)
        await resizeWindow(780, height: 390)
        await resizeWindow(810, height: 390)
        controller.setInteractiveResize(false)
        XCTAssertEqual(controller.previewCommits, 0)
        XCTAssertEqual(controller.snapshotCount, snapshots)
        assertBottom()
    }

    func testInteractivePreviewYieldsToSelectionAndMemoryWarning() async throws {
        let transport = ResizeTransport()
        try await mountCompletedProse(mode: .preview, transport: transport)
        let native = try XCTUnwrap(textView(in: scroll))
        let host = try XCTUnwrap(native.superview as? PadProseResizeHost)
        controller.setInteractiveResize(true)
        await resizeWindow(406)
        let frozen = native.bounds.size
        XCTAssertEqual(controller.previewCommits, 0)
        await resizeWindow(435)
        let band = try XCTUnwrap(host.displayed)
        XCTAssertEqual(native.bounds.size, frozen)
        XCTAssertEqual(band.size.width, host.bounds.width, accuracy: 0.5)
        XCTAssertEqual(native.alpha, 0)
        host.yieldToInput()
        native.selectedRange = NSRange(location: 2, length: 4)
        XCTAssertFalse(host.isPresenting)
        XCTAssertEqual(native.alpha, 1)
        XCTAssertEqual(native.bounds.width, host.bounds.width, accuracy: 0.5)
        controller.setInteractiveResize(false)
        native.selectedRange = NSRange(location: 0, length: 0)
        controller.setInteractiveResize(true)
        await resizeWindow(448)
        await resizeWindow(461)
        XCTAssertTrue(host.isPresenting)
        controller.didReceiveMemoryWarning()
        XCTAssertFalse(host.isPresenting)
        XCTAssertTrue(native === textView(in: scroll))
        controller.setInteractiveResize(false)
    }

    func testLatePreviewCannotCrossOwnerOrRevision() async throws {
        try await mountCompletedProse(mode: .preview, transport: ResizeTransport())
        let native = try XCTUnwrap(textView(in: scroll))
        let host = try XCTUnwrap(native.superview as? PadProseResizeHost)
        controller.setInteractiveResize(true)
        await resizeWindow(411)
        window.frame.size.width = 443
        window.layoutIfNeeded()
        controller.view.layoutIfNeeded()
        controller.detach()
        await settle()
        XCTAssertFalse(host.isPresenting)
        XCTAssertEqual(native.alpha, 1)
        XCTAssertNil(handle.owner)
    }

    func testResizePauseRestoresCurrentLaneWithoutRebuildingRows() async throws {
        try await mountCompletedProse(mode: .preview, transport: ResizeTransport())
        let snapshots = controller.snapshotCount
        controller.setInteractiveResize(true)
        await resizeWindow(401)
        await resizeWindow(455)
        let host = try XCTUnwrap(textView(in: scroll)?.superview as? PadProseResizeHost)
        XCTAssertTrue(host.isPresenting)
        controller.beginAppearanceTransition(false, animated: false)
        controller.endAppearanceTransition()
        XCTAssertFalse(host.isPresenting)
        await resizeWindow(378)
        controller.beginAppearanceTransition(true, animated: false)
        controller.endAppearanceTransition()
        await settle()
        let body = try XCTUnwrap(textView(in: scroll))
        let width = scroll.bounds.width - 2 * PadTimelineLayoutMetrics.horizontalMargin
        XCTAssertEqual(body.bounds.width, PadMessageLayout.fullLaneTextWidth(width), accuracy: 1)
        XCTAssertEqual(controller.snapshotCount, snapshots)
    }

    func testStreamingMessageKeepsNativeEngine() async throws {
        try await mountCompletedProse(mode: .preview, transport: ResizeTransport(), completed: false)
        controller.setInteractiveResize(true)
        await resizeWindow(426)
        await resizeWindow(459)
        XCTAssertEqual(controller.previewCommits, 0)
        let native = try XCTUnwrap(textView(in: scroll))
        XCTAssertFalse(native.superview is PadProseResizeHost)
        controller.setInteractiveResize(false)
    }

    func testResizePreservesPaginationRequestsAndActions() async throws {
        let transport = ResizeTransport()
        for mode in [ConversationTextMeasurement.ResizeMode.baseline, .geometry, .preview] {
            try await mountCompletedProse(mode: mode, transport: transport)
            let snapshots = controller.snapshotCount
            let initial = (paginationEvents.count, saveCount, actionCount)
            controller.setInteractiveResize(true)
            var samples: [Double] = []
            // Same warm-up, data, turn and input trace in A, B and C. These
            // numbers measure simulator CPU, never display frame delivery.
            await resizeWindow(409)
            for step in 1...48 {
                let start = clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID)
                let offset = step <= 30 ? step : 60 - step
                window.frame.size.width = 409 + CGFloat(3 * offset)
                window.setNeedsLayout()
                window.layoutIfNeeded()
                try await Task.sleep(for: .milliseconds(16))
                samples.append(Double(clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID) - start) / 1e6)
            }
            let release = clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID)
            controller.setInteractiveResize(false)
            await settle()
            let settleCPU = Double(clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID) - release) / 1e6
            samples.sort()
            print("RESIZE UIKit mode=\(mode.rawValue) samples=\(samples.count) mainP95ms=\(samples[45]) "
                + "settleCPUms=\(settleCPU) previews=\(controller.previewCommits) snapshotDelta=\(controller.snapshotCount - snapshots)")
            XCTAssertEqual(paginationEvents.count, initial.0)
            XCTAssertEqual(saveCount, initial.1)
            XCTAssertEqual(actionCount, initial.2)
            let requests = await transport.requests
            XCTAssertEqual(requests, 0)
            if mode == .baseline { XCTAssertGreaterThan(controller.snapshotCount, snapshots) }
            else { XCTAssertEqual(controller.snapshotCount, snapshots) }
            if mode == .preview { XCTAssertGreaterThan(controller.previewCommits, 0) }
            else { XCTAssertEqual(controller.previewCommits, 0) }
            assertBottom()
            controller.detach()
            window.isHidden = true
            window.rootViewController = nil
        }
    }

    private func textField(in view: UIView) -> UITextField? {
        if let field = view as? UITextField { return field }
        for child in view.subviews {
            if let field = textField(in: child) { return field }
        }
        return nil
    }
    private func textView(in view: UIView) -> UITextView? {
        if let field = view as? UITextView { return field }
        for child in view.subviews {
            if let field = textView(in: child) { return field }
        }
        return nil
    }
    func testRealKeyboardCyclesAndStreamingKeepFinalCellVisibleAndDocked() async throws {
        try await start()
        let expandedHeight = scroll.bounds.height - scroll.adjustedContentInset.bottom
        for cycle in 0..<5 {
            let field = try XCTUnwrap(textField(in: controller.view))
            XCTAssertTrue(field.becomeFirstResponder())
            for _ in 0..<3 { await settle() }
            XCTAssertLessThan(scroll.bounds.height - scroll.adjustedContentInset.bottom, expandedHeight - 100,
                "The keyboard changes the readable inset, not the drawable viewport")
            XCTAssertEqual(scroll.frame.maxY, controller.view.bounds.maxY, accuracy: 1)
            XCTAssertEqual(controller.view.subviews.first(where: { $0 !== scroll })?.bounds.height ?? -1, 70, accuracy: 1,
                "The composer must not add a second keyboard safe area to its intrinsic height")
            assertBottom()
            controller.update(input(tailHeight: CGFloat(180 + cycle * 40)))
            await settle()
            assertBottom()
            window.endEditing(true)
            for _ in 0..<3 { await settle() }
            XCTAssertEqual(scroll.bounds.height - scroll.adjustedContentInset.bottom, expandedHeight, accuracy: 1)
            assertBottom()
        }
    }
    func testHistoryJumpControlIsHiddenWhileActualKeyboardIsOpen() async throws {
        try await start()
        handle.scrollToEntry?("row:60")
        await settle()
        XCTAssertTrue(handle.showsJump)
        let field = try XCTUnwrap(textField(in: controller.view))
        XCTAssertTrue(field.becomeFirstResponder())
        for _ in 0..<3 { await settle() }
        XCTAssertFalse(handle.showsJump)
        window.endEditing(true)
        for _ in 0..<3 { await settle() }
        XCTAssertTrue(handle.showsJump)
    }
    func testKeyboardAnimationDoesNotLeaveTailFloatingOrCellsMissing() async throws {
        try await start()
        let field = try XCTUnwrap(textField(in: controller.view))
        let probe = KeyboardFrameProbe(collection: scroll, root: controller.view)
        probe.start()
        XCTAssertTrue(field.becomeFirstResponder())
        for _ in 0..<4 { await settle() }
        window.endEditing(true)
        for _ in 0..<4 { await settle() }
        probe.stop()
        XCTAssertGreaterThan(probe.sampleCount, 15)
        XCTAssertEqual(probe.missingRows, 0, "No empty native cell viewport during keyboard animation")
        XCTAssertLessThan(probe.maximumDockingError, 8,
            "Presentation-layer tail and composer must travel together, not just align after the animation")
    }
    func testSwiftUINavigationAndGeometryReaderDoNotAvoidKeyboardTwice() async throws {
        handle = PadNativeTimelineHandle()
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        window = UIWindow(windowScene: scene)
        window.rootViewController = UIHostingController(rootView: NativeHostedParent(input: input()))
        window.makeKeyAndVisible()
        for _ in 0..<8 {
            window.layoutIfNeeded()
            try await Task.sleep(for: .milliseconds(25))
        }
        controller = try XCTUnwrap(findNativeController(in: window.rootViewController!))
        await settle()
        let fullHeight = controller.view.bounds.height
        let field = try XCTUnwrap(textField(in: controller.view))
        XCTAssertTrue(field.becomeFirstResponder())
        for _ in 0..<3 { await settle() }
        XCTAssertEqual(controller.view.bounds.height, fullHeight, accuracy: 1,
            "SwiftUI ancestors must not shrink the native root a second time")
        XCTAssertEqual(scroll.frame.maxY, controller.view.bounds.maxY, accuracy: 1)
        XCTAssertEqual(scroll.bounds.height - scroll.adjustedContentInset.bottom,
            controller.view.keyboardLayoutGuide.layoutFrame.minY - 70, accuracy: 1)
        assertBottom()
        window.endEditing(true)
        for _ in 0..<3 { await settle() }
        assertBottom()
    }
    func testConsumedSafeAreaDoesNotPermanentlyHideHistoryButton() async throws {
        handle = PadNativeTimelineHandle()
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        window = UIWindow(windowScene: scene)
        window.rootViewController = UIHostingController(rootView: NativeHostedParent(input: input(), consumeBottom: true))
        window.makeKeyAndVisible()
        try await Task.sleep(for: .milliseconds(250))
        controller = try XCTUnwrap(findNativeController(in: window.rootViewController!))
        await settle()
        let guideHeight = controller.view.keyboardLayoutGuide.layoutFrame.height
        XCTAssertGreaterThan(guideHeight, controller.view.safeAreaInsets.bottom + 1,
            "This fixture must reproduce the previous false keyboard-height predicate")
        controller.scrollViewWillBeginDragging(scroll)
        scroll.setContentOffset(CGPoint(x: 0, y: 400), animated: false)
        await settle()
        XCTAssertTrue(handle.showsJump, "Show during an active history drag, not only after stopping")
        handle.jump?()
        await settle()
        assertBottom()
    }
    func testCellsRemainRealizedUnderFloatingHeaderAndComposer() async throws {
        try await start()
        var next = input()
        next.topOverlayHeight = 60
        controller.update(next)
        await settle()
        XCTAssertEqual(scroll.frame.minY, 0)
        XCTAssertEqual(scroll.frame.width, controller.view.bounds.width)
        XCTAssertEqual(scroll.contentInset.top, 60, accuracy: 1)
        let composer = try XCTUnwrap(controller.view.subviews.first(where: { $0 !== scroll }))
        XCTAssertEqual(scroll.contentInset.bottom, scroll.frame.maxY - composer.frame.minY, accuracy: 1)
        assertBottom()
        handle.scrollbarInteraction?(true)
        scroll.setContentOffset(CGPoint(x: 0, y: 450), animated: false)
        await settle()
        let frames = scroll.visibleCells.map { $0.frame.offsetBy(dx: 0, dy: -scroll.contentOffset.y) }
        XCTAssertTrue(frames.contains { $0.minY < 60 && $0.maxY > 0 }, "Cells are realized underneath the floating title")
        XCTAssertTrue(frames.contains { $0.maxY > composer.frame.minY && $0.minY < scroll.bounds.height },
            "Cells are realized underneath the glass input, not clipped at its top")
        handle.scrollbarInteraction?(false)
    }
    func testProgressCardFooterClearsShortcutsAndSeparateEditor() async throws {
        let message = try JSONDecoder().decode(ClientMessage.self, from: Data("""
        {"id":"progress","turnId":"training","type":"agentMessage","presentationRole":"final_answer",
         "turnStatus":"completed","text":"今天的训练记录。请填写后两组的次数，一次提交。",
         "interaction":{"definitionKey":"test","spec":{"version":1,"type":"progress","presentation":"slider",
         "title":"今天的健腹轮剩余训练","unit":"次","target":48,"items":[
         {"id":"i0","name":"第2组","target":24},{"id":"i1","name":"第3组","target":24}],"extras":[]}}}
        """.utf8))
        let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!),
            data: { _ in throw CancellationError() }, bytes: { _ in throw CancellationError() })
        let connection = PadConnection(transportOverride: transport)
        let images = imageStore
        handle = PadNativeTimelineHandle()
        var actionsTop: CGFloat = 0
        var editorTop: CGFloat = 0
        func page(actions: CGFloat, editor: CGFloat) -> some View {
            SessionConversationPage {
                Text("训练").frame(height: 60)
            } timeline: { [self] overlay in
                PadNativeTimeline<AnyView, EmptyView>(ids: ["history", message.id],
                    versions: [message.id: .init(messages: [message])], ready: true, savedPosition: nil,
                    jumpRevision: 0, keyboard: .init(), handle: handle, bottomOverlayHeight: overlay,
                    imageStore: images, tracksVisibleFrames: false, dynamicTypeSize: .large,
                    row: { id, width in
                        if id == "history" { return AnyView(Text(id).frame(height: 1100)) }
                        return AnyView(MobileMessageBubble(message: message, openHandlerSession: { _ in },
                            timelineEntryID: id, canFork: false, laneWidth: width, connection: connection,
                            sessionID: "training", resourceSessionID: "training", images: images,
                            openAttachment: { _ in }, canSendSuggestedReply: false, sendSuggestedReply: { _ in }))
                    }, composer: EmptyView(), onScrollView: { [weak self] in self?.scroll = $0 as? UICollectionView },
                    onNearTop: { _, _, _ in }, onSave: { _ in }, onUserInteraction: {}, onVisibleFrames: { _, _ in })
            } jump: { EmptyView() } actions: {
                Text("快捷消息").frame(height: actions)
                    .onGeometryChange(for: CGFloat.self) { $0.frame(in: .global).minY } action: { actionsTop = $0 }
            } editor: {
                TextField("输入", text: .constant("")).frame(height: editor)
                    .onGeometryChange(for: CGFloat.self) { $0.frame(in: .global).minY } action: { editorTop = $0 }
            }
        }
        let host = UIHostingController(rootView: page(actions: 34, editor: 100))
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: 390, height: 844)
        window.rootViewController = host
        window.makeKeyAndVisible()
        await settle()
        func card(in parent: UIView) -> WKWebView? {
            if let web = parent as? WKWebView { return web }
            for child in parent.subviews { if let web = card(in: child) { return web } }
            return nil
        }
        let list = try XCTUnwrap(scroll)
        let web = try XCTUnwrap(card(in: list))
        func checkFooter(after change: (CGFloat) -> Bool) async throws -> CGFloat {
            for _ in 0..<200 {
                if change(web.bounds.height) { break }
                try await Task.sleep(for: .milliseconds(25))
            }
            await settle()
            let cell = try XCTUnwrap(list.cellForItem(at: IndexPath(item: 1, section: 0)))
            XCTAssertTrue(web.isDescendant(of: cell))
            XCTAssertTrue(change(web.bounds.height))
            let y = try await web.evaluateJavaScript(
                "document.querySelector('#card').shadowRoot.querySelector('footer .primary').getBoundingClientRect().bottom",
                contentWorld: .page)
            let footer = CGFloat(try XCTUnwrap(y as? NSNumber).doubleValue)
            XCTAssertGreaterThan(footer, 160)
            XCTAssertLessThanOrEqual(footer, web.bounds.height + 1)
            XCTAssertLessThanOrEqual(web.convert(web.bounds, to: cell).maxY, cell.bounds.maxY + 1)
            XCTAssertLessThanOrEqual(cell.convert(cell.bounds, to: host.view).maxY, actionsTop + 1)
            XCTAssertEqual(list.convert(list.bounds, to: host.view).maxY, editorTop, accuracy: 1)
            assertBottom()
            return web.bounds.height
        }
        let initial = try await checkFooter { $0 > 160 }
        let toggle = "document.querySelector('#card').shadowRoot.querySelector('.toolbar button').click()"
        _ = try await web.evaluateJavaScript(toggle, contentWorld: .page)
        let expanded = try await checkFooter { $0 > initial }
        host.rootView = page(actions: 132, editor: 158)
        _ = try await checkFooter { $0 == expanded }
        XCTAssertEqual(editorTop - actionsTop, 132, accuracy: 1)
        _ = try await web.evaluateJavaScript(toggle, contentWorld: .page)
        _ = try await checkFooter { $0 < expanded }

        handle.scrollbarInteraction?(true)
        list.setContentOffset(CGPoint(x: 0, y: maximum - 100), animated: false)
        handle.scrollbarInteraction?(false)
        await settle()
        let reading = list.contentOffset.y
        _ = try await web.evaluateJavaScript(toggle, contentWorld: .page)
        await settle()
        XCTAssertEqual(web.bounds.height, expanded, accuracy: 1)
        XCTAssertEqual(list.contentOffset.y, reading, accuracy: 1)
        XCTAssertFalse(try XCTUnwrap(handle.currentPosition?()).followsLatest)
        handle.jump?()
        _ = try await checkFooter { $0 == expanded }
    }

    func testFloatingShortcutsReserveOnlyTheirHeightAndKeepTheViewport() async throws {
        try await start()
        let viewport = scroll.frame
        let composer = try XCTUnwrap(controller.view.subviews.first(where: { $0 !== scroll }))
        for height: CGFloat in [34, 196, 34, 0] {
            var next = input()
            next.bottomOverlayHeight = height
            controller.update(next)
            await settle()
            assertBottom()
            XCTAssertEqual(scroll.frame, viewport)
            let last = IndexPath(item: scroll.numberOfItems(inSection: 0) - 1, section: 0)
            let cell = try XCTUnwrap(scroll.cellForItem(at: last))
            let tailBottom = cell.frame.maxY - scroll.contentOffset.y
            XCTAssertEqual(composer.frame.minY - tailBottom, max(8, height), accuracy: 2)
        }
    }

    func testComposerHeightChangesKeepAnEightPointTailGap() async throws {
        try await start()
        for height in [CGFloat(170), 95, 240, 70] {
            controller.update(input(composerHeight: height))
            await settle()
            assertBottom()
            let composer = try XCTUnwrap(controller.view.subviews.first(where: { $0 !== scroll }))
            let last = IndexPath(item: scroll.numberOfItems(inSection: 0) - 1, section: 0)
            let cell = try XCTUnwrap(scroll.cellForItem(at: last))
            XCTAssertEqual(composer.frame.minY - (cell.frame.maxY - scroll.contentOffset.y), 8, accuracy: 2)
        }
    }
    func testComposerStaysOnSystemBoundaryThroughoutKeyboardAnimation() async throws {
        try await start()
        await settle()
        assertBottom()
        XCTAssertEqual(scroll.contentInset.bottom, controller.view.bounds.maxY - controller.view.keyboardLayoutGuide.layoutFrame.minY + 70, accuracy: 1)
        let probe = KeyboardFrameProbe(collection: scroll, root: controller.view)
        probe.start()
        let field = try XCTUnwrap(textField(in: controller.view))
        XCTAssertTrue(field.becomeFirstResponder())
        for _ in 0..<3 { await settle() }
        XCTAssertEqual(scroll.contentInset.bottom, controller.view.bounds.maxY - controller.view.keyboardLayoutGuide.layoutFrame.minY + 70, accuracy: 1)
        assertBottom()
        window.endEditing(true)
        for _ in 0..<3 { await settle() }
        XCTAssertEqual(scroll.contentInset.bottom, controller.view.bounds.maxY - controller.view.keyboardLayoutGuide.layoutFrame.minY + 70, accuracy: 1)
        assertBottom()
        probe.stop()
        XCTAssertEqual(probe.missingRows, 0)
        XCTAssertLessThan(probe.maximumDockingError, 8)
    }
    func testFullScreenDrawingKeepsKeyboardTransactionAligned() async throws {
        try await verifyFullScreenKeyboard(topHeight: 110)
    }
    func testTopReadingInsetKeepsKeyboardTransactionAligned() async throws {
        try await verifyFullScreenKeyboard(topHeight: 150)
    }
    func testFullScreenDrawingWithoutHeaderKeepsKeyboardTransactionAligned() async throws {
        try await verifyFullScreenKeyboard(topHeight: 0)
    }
    func testFullScreenViewportRealizesAWholeCellStartingInHomeStrip() async throws {
        try await start()
        handle.scrollToEntry?("row:90")
        await settle()
        handle.scrollbarInteraction?(true)
        let path = IndexPath(item: 90, section: 0)
        // Place a whole row in the Home strip, below the readable rectangle.
        for _ in 0..<2 {
            let attributes = try XCTUnwrap(scroll.collectionViewLayout.layoutAttributesForItem(at: path))
            scroll.setContentOffset(CGPoint(x: 0, y: attributes.frame.minY - scroll.bounds.height + 20), animated: false)
            await settle()
        }
        let cell = try XCTUnwrap(scroll.cellForItem(at: path),
            "Full-screen layout must instantiate cells in the Home strip")
        let rect = cell.convert(cell.bounds, to: window)
        XCTAssertGreaterThan(rect.minY, window.bounds.maxY - window.safeAreaInsets.bottom)
        XCTAssertLessThan(rect.minY, window.bounds.maxY)
        XCTAssertLessThan(scroll.visibleCells.count, 30)
        handle.scrollbarInteraction?(false)
    }
    private func verifyFullScreenKeyboard(topHeight: CGFloat) async throws {
        try await start()
        var next = input()
        next.topOverlayHeight = topHeight
        controller.update(next)
        await settle()
        XCTAssertEqual(scroll.frame.maxY, controller.view.bounds.maxY, accuracy: 1)
        XCTAssertEqual(scroll.contentInset.bottom, controller.view.bounds.maxY - controller.view.keyboardLayoutGuide.layoutFrame.minY + 70, accuracy: 1)
        assertBottom()
        let probe = KeyboardFrameProbe(collection: scroll, root: controller.view)
        probe.start()
        let field = try XCTUnwrap(textField(in: controller.view))
        XCTAssertTrue(field.becomeFirstResponder())
        for _ in 0..<3 { await settle() }
        XCTAssertEqual(scroll.contentInset.bottom, controller.view.bounds.maxY - controller.view.keyboardLayoutGuide.layoutFrame.minY + 70, accuracy: 1)
        assertBottom()
        window.endEditing(true)
        for _ in 0..<3 { await settle() }
        XCTAssertEqual(scroll.frame.maxY, controller.view.bounds.maxY, accuracy: 1)
        assertBottom()
        probe.stop()
        XCTAssertEqual(probe.missingRows, 0)
        XCTAssertLessThan(probe.maximumDockingError, 8)
    }
    func testConversationUsesTightLiveRowsAndSeparatesTheFinalAnswer() async throws {
        let suite = "native-progress-\(UUID())"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!),
            data: { _ in throw CancellationError() }, bytes: { _ in throw CancellationError() })
        let connection = PadConnection(transportOverride: transport, defaults: defaults)
        connection.serverID = suite
        let workspace = PadWorkspace(defaults: defaults)
        workspace.selection = suite
        let items = try JSONDecoder().decode([ClientMessage].self, from: Data("""
            [{"id":"first","turnId":"t","type":"agentMessage","text":"核对赛事","presentationRole":"commentary","turnStatus":"running"},
             {"id":"a","turnId":"t","type":"webSearch","text":"赛事","turnStatus":"running"},
             {"id":"b","turnId":"t","type":"webSearch","text":"培训","turnStatus":"running"},
             {"id":"second","turnId":"t","type":"agentMessage","text":"核对培训","presentationRole":"commentary","turnStatus":"running"},
             {"id":"answer","turnId":"t","type":"agentMessage","text":"核对完成","presentationRole":"final_answer","turnStatus":"completed"}]
            """.utf8))
        workspace.messages = Array(items.prefix(3))
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: 393, height: 852)
        window.rootViewController = UIHostingController(rootView: NavigationStack {
            ConversationView(connection: connection, workspace: workspace, sessionID: suite,
                messageImages: imageStore, onBack: {}, onOpenDetail: {}, onOpenWorktrees: {})
        }.environment(\.dynamicTypeSize, .large))
        window.makeKeyAndVisible()
        await settle()
        scroll = try XCTUnwrap(findCollection(in: window))
        func cell(_ id: String) throws -> UICollectionViewCell {
            let index = try XCTUnwrap(workspace.displayEntries.firstIndex { $0.id == id })
            return try XCTUnwrap(scroll.cellForItem(at: IndexPath(item: index + 1, section: 0)))
        }
        workspace.messages.append(items[3])
        await settle()
        let first = try cell("message:first"), tools = try cell("process:run:a"), second = try cell("message:second")
        let note = try XCTUnwrap(textView(in: first))
        let frame = note.convert(note.bounds, to: first)
        XCTAssertEqual(frame.minX, 32, accuracy: 1)
        XCTAssertEqual(frame.width, PadTimelineLayoutMetrics.noteWidth(lane: first.bounds.width), accuracy: 1)
        XCTAssertEqual(frame.minY, 0, accuracy: 1)
        XCTAssertEqual(first.bounds.height, frame.height, accuracy: 1)
        XCTAssertEqual(tools.frame.minY - first.frame.maxY, 0, accuracy: 1)
        XCTAssertEqual(tools.bounds.height, 44, accuracy: 1)
        XCTAssertEqual(second.frame.minY - tools.frame.maxY, 0, accuracy: 1)

        workspace.messages.append(items[4])
        await settle()
        let archive = try cell("process:t"), answer = try cell("message:answer")
        let prose = try XCTUnwrap(textView(in: answer))
        XCTAssertEqual(archive.bounds.height, 44, accuracy: 1)
        XCTAssertEqual(answer.frame.minY - archive.frame.maxY, 0, accuracy: 1)
        XCTAssertEqual(prose.convert(prose.bounds, to: answer).minY, MessageCardMetrics.contentInset, accuracy: 1)

        let receipts = try JSONDecoder().decode([ClientMessage].self, from: Data("""
            [{"id":"created","turnId":"c","type":"automationEvent","text":"","automationId":"upgrade",
              "automationName":"Windows 构建结束后继续原位升级","automationEventType":"ScheduledSessionTaskCreated"},
             {"id":"done","turnId":"d","type":"automationEvent","text":"","automationId":"upgrade",
              "automationName":"Windows 构建结束后继续原位升级","automationEventType":"ScheduledSessionRunCompleted"}]
            """.utf8))
        workspace.messages.append(contentsOf: receipts)
        await settle()
        let groupID = "message:created"
        let closed = try cell(groupID)
        XCTAssertEqual(closed.frame.minY - (try cell("message:answer")).frame.maxY, 0, accuracy: 1)
        workspace.toggleAutomation(groupID)
        await settle()
        let header = try cell(groupID)
        let index = try XCTUnwrap(scroll.indexPath(for: header))
        let item = try XCTUnwrap(scroll.cellForItem(at: IndexPath(item: index.item + 1, section: 0)))
        XCTAssertEqual(header.frame.height, 44, accuracy: 1)
        XCTAssertEqual(item.frame.minY - header.frame.maxY, 0, accuracy: 1)
        XCTAssertGreaterThanOrEqual(item.frame.height, 44)
        workspace.toggleAutomation(groupID)
        await settle()
        XCTAssertEqual(scroll.numberOfItems(inSection: 0), index.item + 1)
    }

    func testActualConversationWithMarkdownShowsHistoryButtonAndDocksAboveQuickMessages() async throws {
        let suite = "native-conversation-\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        // Every product-side request is intercepted locally: no account, real
        // session, LAN backend, image upload or public relay is contacted.
        let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!),
            data: { _ in throw CancellationError() }, bytes: { _ in throw CancellationError() })
        let connection = PadConnection(transportOverride: transport)
        connection.serverID = suite
        let workspace = PadWorkspace(defaults: defaults)
        workspace.selection = "native-fixture"
        let rows: [[String: Any]] = (0..<80).map { index in
            ["id": "actual:\(index)", "turnId": "turn:\(index)",
             "type": index % 2 == 0 ? "userMessage" : "agentMessage",
             "text": index % 2 == 0 ? "测试用户消息 \(index)" : """
             ## 实际 Markdown 卡片 \(index)
             | 项目 | 数值 | 说明 |
             | --- | ---: | --- |
             | BTC | 12345 | 多行内容自适应宽度 |
             | ETH | 678 | 验证真实消息卡片 |

             ```swift
             let value = \(index)
             ```
             正文内容用于验证列表复用、玻璃下穿透和底部避让。
             """, "presentationRole": "final_answer"]
        }
        workspace.messages = try JSONDecoder().decode([ClientMessage].self,
            from: JSONSerialization.data(withJSONObject: rows))
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        window = UIWindow(windowScene: scene)
        window.rootViewController = UIHostingController(rootView:
            GeometryReader { _ in
                NavigationStack {
                    ConversationView(connection: connection, workspace: workspace,
                        sessionID: "native-fixture", messageImages: PadMessageImageStore(),
                        onBack: {}, onOpenDetail: {}, onOpenWorktrees: {})
                }
            })
        window.makeKeyAndVisible()
        for _ in 0..<12 {
            window.layoutIfNeeded()
            try await Task.sleep(for: .milliseconds(50))
        }
        let actual = try XCTUnwrap(findCollection(in: window))
        XCTAssertGreaterThan(actual.contentSize.height, actual.bounds.height)
        XCTAssertEqual(actual.frame.minY, 0, accuracy: 1)
        XCTAssertGreaterThan(actual.contentInset.top, 40)
        XCTAssertGreaterThan(actual.contentInset.bottom, 70)
        let windowRect = actual.convert(actual.bounds, to: window)
        XCTAssertEqual(windowRect.minY, window.bounds.minY, accuracy: 1,
            "Drawing must extend through the status-bar region, not start below it")
        let nativeRoot = try XCTUnwrap(actual.superview)
        XCTAssertEqual(nativeRoot.convert(nativeRoot.bounds, to: window).maxY, window.bounds.maxY, accuracy: 1)
        XCTAssertEqual(windowRect.maxY, window.bounds.maxY, accuracy: 1,
            "The native drawing viewport itself must reach the physical bottom")
        actual.delegate?.scrollViewWillBeginDragging?(actual)
        actual.setContentOffset(CGPoint(x: 0, y: actual.contentOffset.y - 450), animated: false)
        try await Task.sleep(for: .milliseconds(150))
        let presentation = try XCTUnwrap(actual.delegate as? PadNativeTimelinePresentationSource)
        XCTAssertTrue(presentation.presentationHandle.showsJump)
        let safe = try XCTUnwrap(window.rootViewController).view.safeAreaInsets
        let frames = actual.visibleCells.map { $0.convert($0.bounds, to: window) }
        XCTAssertGreaterThan(safe.top, 0)
        XCTAssertGreaterThan(safe.bottom, 0)
        XCTAssertTrue(frames.contains { $0.minY < safe.top && $0.maxY > window.bounds.minY },
            "A real message cell must be realized in the status-bar region")
        XCTAssertTrue(frames.contains { $0.maxY > window.bounds.maxY - safe.bottom && $0.minY < window.bounds.maxY },
            "A real message cell must be realized in the home-indicator region")
        // SwiftUI's accessibility tree is exported to XCTest UI automation,
        // not NSObject.accessibilityElementCount in this unit-test process.
        // Keep real rendered screenshots for visual verification of the arrow.
        attachConversationScreenshot(name: "actual-conversation-history")
        workspace.scrollRequest += 1
        for _ in 0..<6 {
            window.layoutIfNeeded()
            try await Task.sleep(for: .milliseconds(40))
        }
        XCTAssertFalse(presentation.presentationHandle.showsJump)
        let maxOffset = max(-actual.adjustedContentInset.top,
            actual.contentSize.height - actual.bounds.height + actual.adjustedContentInset.bottom)
        XCTAssertEqual(actual.contentOffset.y, maxOffset, accuracy: 1)
        let last = IndexPath(item: actual.numberOfItems(inSection: 0) - 1, section: 0)
        let cell = try XCTUnwrap(actual.cellForItem(at: last))
        XCTAssertEqual(cell.frame.maxY - actual.contentOffset.y,
            actual.bounds.height - actual.contentInset.bottom - 8, accuracy: 2)
        XCTAssertLessThan(actual.visibleCells.count, 30)
        let raster = conversationScreenshot()
        attachConversationScreenshot(name: "actual-conversation-latest", image: raster)
        for messageIndex in [77, 79] {
            let entryIndex = try XCTUnwrap(workspace.displayEntries.firstIndex {
                if case .message(let message) = $0.kind { return message.id == "actual:\(messageIndex)" }
                return false
            })
            let visible = try XCTUnwrap(actual.cellForItem(at: IndexPath(item: entryIndex + 1, section: 0)))
            let rect = visible.convert(visible.bounds, to: window)
            XCTAssertGreaterThan(try pixelBrightness(raster, at: CGPoint(x: rect.midX, y: rect.midY)), 20,
                "A realized agent card must actually draw its tinted surface, not remain a blank cell")
        }
        let composerView = try XCTUnwrap(nativeRoot.subviews.first(where: { $0 !== actual }))
        let editor = try XCTUnwrap(textView(in: composerView))
        let probe = KeyboardFrameProbe(collection: actual, root: nativeRoot)
        probe.start()
        XCTAssertTrue(editor.becomeFirstResponder())
        for _ in 0..<14 {
            window.layoutIfNeeded()
            try await Task.sleep(for: .milliseconds(50))
        }
        XCTAssertFalse(presentation.presentationHandle.showsJump)
        window.endEditing(true)
        for _ in 0..<14 {
            window.layoutIfNeeded()
            try await Task.sleep(for: .milliseconds(50))
        }
        probe.stop()
        XCTAssertGreaterThan(probe.sampleCount, 15)
        XCTAssertEqual(probe.missingRows, 0)
        XCTAssertLessThan(probe.maximumDockingError, 8,
            "Real Markdown cards and the product composer must stay aligned throughout both keyboard transitions")
    }
    private func attachConversationScreenshot(name: String, image: UIImage? = nil) {
        let image = image ?? conversationScreenshot()
        let attachment = XCTAttachment(image: image)
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }
    private func conversationScreenshot() -> UIImage {
        UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
            window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
        }
    }
    private func pixelBrightness(_ image: UIImage, at point: CGPoint) throws -> Int {
        let bitmap = try XCTUnwrap(image.cgImage)
        let pixel = try XCTUnwrap(bitmap.cropping(to: CGRect(x: point.x * image.scale,
            y: point.y * image.scale, width: 1, height: 1)))
        var rgba = [UInt8](repeating: 0, count: 4)
        rgba.withUnsafeMutableBytes { bytes in
            let context = CGContext(data: bytes.baseAddress, width: 1, height: 1,
                bitsPerComponent: 8, bytesPerRow: 4, space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
            context.draw(pixel, in: CGRect(x: 0, y: 0, width: 1, height: 1))
        }
        return rgba.prefix(3).reduce(0) { $0 + Int($1) }
    }
    private func findCollection(in view: UIView) -> UICollectionView? {
        if let collection = view as? UICollectionView { return collection }
        for child in view.subviews { if let found = findCollection(in: child) { return found } }
        return nil
    }
    private func findNativeController(in root: UIViewController) -> PadNativeTimelineController<AnyView, AnyView>? {
        if let native = root as? PadNativeTimelineController<AnyView, AnyView> { return native }
        for child in root.children {
            if let native = findNativeController(in: child) { return native }
        }
        return nil
    }
    override func tearDown() async throws {
        await MainActor.run {
            controller?.detach()
            window?.isHidden = true
            window?.rootViewController = nil
            window = nil
            controller = nil
            scroll = nil
        }
        try await super.tearDown()
    }
}

private struct NativeHostedParent: View {
    let input: PadNativeTimeline<AnyView, AnyView>
    var consumeBottom = false
    private var timeline: PadNativeTimeline<AnyView, AnyView> {
        var value = input
        value.topOverlayHeight = 60
        return value
    }
    var body: some View {
        GeometryReader { _ in
            HStack(spacing: 0) {
                NavigationStack {
                    timeline.ignoresSafeArea(.keyboard)
                        .padding(.bottom, consumeBottom ? 40 : 0)
                        .overlay(alignment: .top) { Text("Test title").frame(height: 60) }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }
}

@MainActor private final class HistoricalGapProbe: NSObject {
    private weak var collection: UICollectionView?
    private var link: CADisplayLink?
    private(set) var pairCount = 0
    private(set) var maximumGapError: CGFloat = 0
    init(collection: UICollectionView) { self.collection = collection }
    func start() {
        link = CADisplayLink(target: self, selector: #selector(sample))
        link?.add(to: .main, forMode: .common)
    }
    func stop() { link?.invalidate(); link = nil }
    @objc private func sample() {
        guard let collection else { return }
        let paths = collection.indexPathsForVisibleItems.sorted()
        for (first, second) in zip(paths, paths.dropFirst()) where second.item == first.item + 1 {
            guard let a = collection.cellForItem(at: first), let b = collection.cellForItem(at: second) else { continue }
            // Newly dequeued cells may not exist in the displayed tree yet.
            // Never mix their next-frame model coordinates with presentation
            // coordinates from the previous committed frame.
            guard let layerA = a.layer.presentation(), let layerB = b.layer.presentation() else { continue }
            let rectA = layerA.frame
            let rectB = layerB.frame
            if abs(rectB.minY - rectA.maxY - PadTimelineLayoutMetrics.rowSpacing) > 2,
               maximumGapError < 2 {
                print("gap-probe first=\(first) second=\(second) a=\(rectA) b=\(rectB) modelA=\(a.frame) modelB=\(b.frame) keysA=\(a.layer.animationKeys() ?? []) keysB=\(b.layer.animationKeys() ?? []) presentA=\(a.layer.presentation() != nil) presentB=\(b.layer.presentation() != nil) frameA=\(layerA.frame) frameB=\(layerB.frame)")
            }
            maximumGapError = max(maximumGapError,
                abs(rectB.minY - rectA.maxY - PadTimelineLayoutMetrics.rowSpacing))
            pairCount += 1
        }
    }
}

@MainActor private final class KeyboardFrameProbe: NSObject {
    private weak var collection: UICollectionView?
    private weak var root: UIView?
    private var link: CADisplayLink?
    private(set) var sampleCount = 0
    private(set) var missingRows = 0
    private(set) var maximumDockingError: CGFloat = 0
    private var diagnosticCount = 0
    init(collection: UICollectionView, root: UIView) {
        self.collection = collection
        self.root = root
    }
    func start() {
        link = CADisplayLink(target: self, selector: #selector(sample))
        link?.add(to: .main, forMode: .common)
    }
    func stop() { link?.invalidate(); link = nil }
    @objc private func sample() {
        guard let collection, let root, collection.numberOfSections > 0,
              let composer = root.subviews.first(where: { $0 !== collection }) else { return }
        sampleCount += 1
        let path = IndexPath(item: collection.numberOfItems(inSection: 0) - 1, section: 0)
        guard let cell = collection.cellForItem(at: path), !collection.visibleCells.isEmpty else {
            missingRows += 1
            return
        }
        let rowLayer = cell.layer.presentation() ?? cell.layer
        let composerLayer = composer.layer.presentation() ?? composer.layer
        let rootLayer = root.layer.presentation() ?? root.layer
        let rowRect = rowLayer.convert(rowLayer.bounds, to: rootLayer)
        let composerRect = composerLayer.convert(composerLayer.bounds, to: rootLayer)
        maximumDockingError = max(maximumDockingError,
            abs(composerRect.minY - rowRect.maxY - 8))
        if abs(composerRect.minY - rowRect.maxY - 8) > 50,
           diagnosticCount < 3 {
            diagnosticCount += 1
            print("keyboard-frame row=\(rowRect) composer=\(composerRect) modelOffset=\(collection.contentOffset) modelSize=\(collection.contentSize) cellFrame=\(cell.frame) cellPresentation=\(rowLayer.frame) cellKeys=\(cell.layer.animationKeys() ?? []) presentationBounds=\(collection.layer.presentation()?.bounds ?? .zero) collectionKeys=\(collection.layer.animationKeys() ?? []) composerKeys=\(composer.layer.animationKeys() ?? [])")
        }
    }
}

@MainActor final class HostedMessageStatusMotionTests: XCTestCase {
    func testForegroundCellUsesItsOwnSceneAndRestartsAfterDeactivation() throws {
        try XCTSkipIf(UIAccessibility.isReduceMotionEnabled, "This test exercises motion with Reduce Motion disabled.")
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
            .first { $0.activationState == .foregroundActive })
        let window = UIWindow(windowScene: scene)
        let controller = UIViewController()
        window.rootViewController = controller
        window.isHidden = false
        defer { window.isHidden = true; window.rootViewController = nil }
        let status = try XCTUnwrap(UserMessageStatusPresentation(authoritativeStatus: "queued", legacyStatus: nil))
        let content = UIHostingConfiguration {
            UserMessageStatusIcon(status: status)
                .environment(\.scenePhase, .inactive)
        }.makeContentView()
        content.frame = CGRect(x: 0, y: 0, width: 50, height: 50)
        controller.view.addSubview(content)
        content.layoutIfNeeded()
        func rotatingLayer(_ layer: CALayer) -> CALayer? {
            if layer.animation(forKey: "rotation") != nil { return layer }
            return layer.sublayers?.lazy.compactMap { rotatingLayer($0) }.first
        }
        let started = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            MainActor.assumeIsolated { rotatingLayer(content.layer) != nil }
        }, object: nil)
        wait(for: [started], timeout: 3)
        let layer = try XCTUnwrap(rotatingLayer(content.layer))
        NotificationCenter.default.post(name: UIScene.willDeactivateNotification, object: scene)
        XCTAssertNil(layer.animation(forKey: "rotation"))
        NotificationCenter.default.post(name: UIScene.didActivateNotification, object: scene)
        XCTAssertNotNil(layer.animation(forKey: "rotation"))
        content.removeFromSuperview()
        XCTAssertNil(layer.animation(forKey: "rotation"))
    }
}
