import SwiftUI
import XCTest
import CorptieClientCore
import CorptieConversation
@testable import CorptieMac

@MainActor
final class MessageTextCardMigrationTests: XCTestCase {
    func testIdentityAndActionHoverRetainCachedProseAndSelection() async throws {
        _ = NSApplication.shared
        func descendants(_ view: NSView) -> [NSView] {
            [view] + view.subviews.flatMap { descendants($0) }
        }
        for skin in ConversationSkin.allCases {
            var model = row("A **cached** reply with a link https://example.com", revision: 1)
            model.showsReplyActions = true
            model.replyIdentity = .init(roleID: "role", name: "Original", avatarPath: nil)
            let initial = LegacyTimelineLayoutReference.shared.layout(for: model, columnWidth: 480,
                typography: skin.typography(for: .assistant), skin: skin)
            let cell = AppKitSharedMessageTextCell(identifier: .init("identity-isolation"))
            cell.frame = .init(x: 0, y: 0, width: 480, height: initial.rowHeight)
            let window = NSWindow(contentRect: cell.frame, styleMask: [.borderless], backing: .buffered, defer: false)
            window.isReleasedWhenClosed = false; window.contentView = cell
            defer { window.contentView = nil }
            cell.updateAppearance(skin: skin)
            cell.setContent(model, availableWidth: 480, onToggleExpansion: { _ in })
            cell.layoutSubtreeIfNeeded()
            try await Task.sleep(for: .milliseconds(40))
            let text = try XCTUnwrap(descendants(cell).compactMap { $0 as? NativeTimelineTextView }.first)
            text.setSelectedRange(.init(location: 2, length: 3))
            let button = try XCTUnwrap(descendants(cell).compactMap { $0 as? ReplyActionIconButton }.first)
            let updates = cell.hostUpdateCount
            for _ in 0..<30 { button.mouseEntered(with: NSEvent()); button.mouseExited(with: NSEvent()) }
            XCTAssertEqual(cell.hostUpdateCount, updates, "Native hover must not reconstruct SwiftUI content")
            for index in 0..<3 {
                model.replyIdentity = .init(roleID: "role", name: "Renamed \(index)", avatarPath: "/tmp/missing-avatar-\(index).png")
                let updated = LegacyTimelineLayoutReference.shared.layout(for: model, columnWidth: 480,
                    typography: skin.typography(for: .assistant), skin: skin)
                XCTAssertTrue(initial.attributedText === updated.attributedText)
                XCTAssertEqual(initial.textHeight, updated.textHeight)
                cell.setContent(model, availableWidth: 480, onToggleExpansion: { _ in })
                cell.layoutSubtreeIfNeeded()
                try await Task.sleep(for: .milliseconds(40))
                XCTAssertTrue(descendants(cell).contains { $0 === text })
                XCTAssertEqual(text.selectedRange(), NSRange(location: 2, length: 3))
            }
        }
    }

    private func row(_ text: String, revision: Int = 0, header: Bool = false, id: String = "shared-text") -> AppKitChatTimelineRow {
        AppKitChatTimelineRow(id: id, contentRevision: revision, nativeText: text,
            copyText: text, nativeStyle: .agent, title: "Corptie", metadata: "",
            expandableTurnId: nil, isExpanded: false,
            showsHeader: header, contextTimestamp: "12:34")
    }

    func testPreparedAndIntrinsicLayoutsOnlyClipStandaloneTables() async throws {
        let cache = NativeTimelineLayoutCache.shared
        let renderer = ConversationMessageRenderer()
        let table = "| A | B |\n| --- | --- |\n| 1 | 2 |"
        let plain = row(table)
        var marked = plain
        marked.memoryMarkers = [.init(itemID: marked.id, count: 1)]
        var scheduled = row(table, id: "scheduled-table")
        scheduled.scheduledTrigger = .init(text: "Scheduled summary", isExpanded: true, expansionID: "trigger")
        let mixed = row("Summary\n\n" + table, id: "mixed")
        for (model, canClip) in [(plain, true), (marked, false), (scheduled, false), (mixed, false)] {
            let intrinsic = cache.intrinsicContent(for: model, columnWidth: 480, skin: .codexFlat)
            let content = try await renderer.prepare(.init(sessionID: "tables", messageID: model.id,
                text: model.nativeText, style: .agent, typography: intrinsic.typography))
            let snapshot = try await renderer.layout(content, width: intrinsic.cardWidth - ChatBubbleWidthPolicy.horizontalPadding)
            // Scheduled cards fill the lane and skip intrinsic width measurement.
            // Prepared layouts get their width metrics from the renderer.
            let metrics = ChatBubbleWidthPolicy.NaturalWidthMetrics(fullWidth: content.fullWidth,
                bodyWidth: content.naturalWidth, title: "", metadata: "")
            XCTAssertEqual(intrinsic.naturalWidthMetrics == nil, model.scheduledTrigger != nil)
            let prepared = cache.preparedBody(for: model, skin: .codexFlat, typography: intrinsic.typography,
                width: intrinsic.cardWidth, metrics: metrics, snapshot: snapshot)
            XCTAssertEqual(intrinsic.canClipTableToLane, canClip)
            XCTAssertEqual(prepared.canClipTableToLane, canClip)
        }
    }

    func testWorkerRejectsReusedCellAndAppliesLatestWidthWithSelectableLinks() async throws {
        _ = NSApplication.shared
        let cell = AppKitSharedMessageTextCell(identifier: .init("async-message"))
        cell.messageRenderer = ConversationMessageRenderer()
        cell.frame = NSRect(x: 0, y: 0, width: 480, height: 200)
        let window = NSWindow(contentRect: cell.frame, styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = cell
        defer { window.contentView = nil }
        var commits = 0
        cell.scheduleBodyCommit = { commits += 1 }
        let current = row("新的 **正文** [链接](https://example.com)", revision: 1, id: "current")
        cell.setContent(row("旧消息"), availableWidth: 480, onToggleExpansion: { _ in })
        cell.setContent(current, availableWidth: 460, onToggleExpansion: { _ in })
        for width: CGFloat in [420, 340, 290] {
            XCTAssertTrue(cell.updateLayoutIfContentUnchanged(current, availableWidth: width))
        }
        for _ in 0..<200 where commits == 0 {
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTAssertEqual(commits, 1)
        XCTAssertEqual(cell.measuredWidth, 290)
        XCTAssertTrue(cell.commitPreparedBody())
        XCTAssertFalse(cell.commitPreparedBody(), "Only one host update per ready revision")
        cell.layoutSubtreeIfNeeded()
        func firstText(in view: NSView) -> NativeTimelineTextView? {
            (view as? NativeTimelineTextView) ?? view.subviews.lazy.compactMap { firstText(in: $0) }.first
        }
        let view = try XCTUnwrap(firstText(in: cell))
        XCTAssertEqual(view.string, "新的 正文 链接")
        let link = (view.string as NSString).range(of: "链接")
        guard link.location != NSNotFound else { return XCTFail("Link text missing") }
        XCTAssertNotNil(view.textStorage?.attribute(.link, at: link.location, effectiveRange: nil))
        view.setSelectedRange(link)
        cell.setContent(current, availableWidth: 290, onToggleExpansion: { _ in })
        cell.layoutSubtreeIfNeeded()
        XCTAssertEqual(view.selectedRange(), link)
        XCTAssertEqual(commits, 1)
    }

    func testLiveResizeKeepsHostedWidthStableBetweenNativeReflowBudgetsAndUserEdgeExact() throws {
        _ = NSApplication.shared
        let text = String(repeating: "Long document 中文 Mixed English words for resizing.\n\n", count: 50)
            + "| 项目 | 内容 |\n| --- | --- |\n"
            + (0..<20).map { "| \($0) | 需要重新换行的表格内容 |\n" }.joined()
        for skin in ConversationSkin.allCases {
            for style in [AppKitChatTimelineRow.NativeStyle.agent, .user] {
                let model = AppKitChatTimelineRow(id: "resize-host-\(skin)-\(style)", contentRevision: 0,
                    nativeText: text, copyText: text, nativeStyle: style, title: "", metadata: "",
                    expandableTurnId: nil, isExpanded: false, showsHeader: false)
                let cell = AppKitSharedMessageTextCell(identifier: .init("resize-host"))
                cell.frame = NSRect(x: 0, y: 0, width: 400, height: 300)
                let window = NSWindow(contentRect: cell.frame, styleMask: [.borderless], backing: .buffered, defer: false)
                window.isReleasedWhenClosed = false
                window.contentView = cell
                defer { window.contentView = nil }
                cell.updateAppearance(skin: skin)
                cell.setContent(model, availableWidth: 400, onToggleExpansion: { _ in })
                cell.layoutSubtreeIfNeeded()
                let host = try XCTUnwrap(cell.subviews.compactMap { $0 as? NSHostingView<MacSharedMessageTextCard> }.first)
                let configurations = cell.contentConfigurationCount, hostUpdates = cell.hostUpdateCount
                func firstText(in view: NSView) -> NativeTimelineTextView? {
                    (view as? NativeTimelineTextView) ?? view.subviews.lazy.compactMap { firstText(in: $0) }.first
                }
                let body = try XCTUnwrap(firstText(in: host))
                let bodyWidth = body.bounds.width
                var frameChanges = 0
                var lastWidth = host.frame.width
                let start = ProcessInfo.processInfo.systemUptime
                for step in 0..<120 {
                    let width: CGFloat = 400 + CGFloat(step % 4)
                    cell.setFrameSize(NSSize(width: width, height: 300))
                    XCTAssertTrue(cell.updateLayoutIfContentUnchanged(model, availableWidth: 400))
                    cell.layoutSubtreeIfNeeded()
                    if host.frame.width != lastWidth { frameChanges += 1; lastWidth = host.frame.width }
                    XCTAssertEqual(host.frame.width, cell.bounds.width)
                    XCTAssertEqual(body.bounds.width, bodyWidth, accuracy: 0.5,
                        "Only the SDK viewport changes between native text reflow budgets")
                    XCTAssertEqual(style == .user ? host.frame.maxX : host.frame.minX, style == .user ? width : 0)
                }
                XCTAssertGreaterThan(frameChanges, 0, "The SDK host follows its containing row")
                XCTAssertEqual(cell.contentConfigurationCount, configurations)
                XCTAssertEqual(cell.hostUpdateCount, hostUpdates)
                print("Hosted resize \(skin)/\(style): 120 native frame changes, \(frameChanges) SwiftUI width changes, CPU \((ProcessInfo.processInfo.systemUptime - start) * 1000)ms; not screen frame timing")
                XCTAssertTrue(cell.updateLayoutIfContentUnchanged(model, availableWidth: 408))
                cell.layoutSubtreeIfNeeded()
                XCTAssertEqual(host.frame.width, cell.bounds.width)
                XCTAssertGreaterThan(body.bounds.width, bodyWidth)
                XCTAssertEqual(cell.hostUpdateCount, hostUpdates, "Width changes update the retained layout state without assigning a new root")
                // End-of-drag exact width reaches the same retained host.
                XCTAssertTrue(cell.updateLayoutIfContentUnchanged(model, availableWidth: 403))
                cell.layoutSubtreeIfNeeded()
                XCTAssertEqual(host.frame.width, 403)
                XCTAssertEqual(cell.contentConfigurationCount, configurations)
            }
        }
    }

    func testLongUserCardRetainsWidthCeilingAndScrollableBodyWithoutTruncation() throws {
        _ = NSApplication.shared
        let text = (0..<120).map { "Line \($0): " + String(repeating: "Full message content ", count: 8) }.joined(separator: "\n")
        let user = AppKitChatTimelineRow(id: "long-user", contentRevision: 1,
            nativeText: text, copyText: text, nativeStyle: .user, title: "", metadata: "",
            expandableTurnId: nil, isExpanded: false, showsHeader: false)
        let reply = row(text, id: "long-reply")
        for width: CGFloat in [320, 800] {
            let measured = LegacyTimelineLayoutReference.shared.layout(for: user, columnWidth: width)
            let agent = LegacyTimelineLayoutReference.shared.layout(for: reply, columnWidth: width)
            XCTAssertEqual(ReplyLeadingLayout.cardLeading(for: reply, skin: .codexFlat) + agent.cardWidth, width - 2)
            let lane = width - ReplyLeadingLayout.additionalCardInset(for: user, skin: .codexFlat)
            XCTAssertEqual(measured.cardWidth, MessageBubbleWidthPolicy.fullAvailableWidth(laneWidth: lane * (2.0 / 3.0)))
            XCTAssertEqual(measured.cardHeight, MessageCardMetrics.maximumUserCardHeight)
            XCTAssertEqual(measured.rowHeight, measured.cardHeight + 2)
            XCTAssertTrue(measured.scrollsUserContent)
            XCTAssertFalse(agent.scrollsUserContent)
            XCTAssertGreaterThan(agent.cardHeight, measured.cardHeight)
        }
        let measured = LegacyTimelineLayoutReference.shared.layout(for: user, columnWidth: 800)
        let cell = AppKitSharedMessageTextCell(identifier: .init("scrolling-user"))
        cell.frame = NSRect(x: 0, y: 0, width: 800, height: measured.rowHeight)
        let window = NSWindow(contentRect: cell.frame, styleMask: [.borderless], backing: .buffered, defer: false)
        window.contentView = cell
        defer { window.contentView = nil }
        cell.setContent(user, availableWidth: 800, onToggleExpansion: { _ in })
        cell.layoutSubtreeIfNeeded()
        func scrollViews(_ view: NSView) -> [NSScrollView] {
            (view as? NSScrollView).map { [$0] } ?? view.subviews.flatMap(scrollViews)
        }
        let scroll = try XCTUnwrap(scrollViews(cell).first)
        XCTAssertTrue(scroll.verticalScroller is ConsoleThinScroller)
        XCTAssertEqual(scroll.scrollerStyle, .overlay)
        XCTAssertTrue(scroll.autohidesScrollers)
        XCTAssertGreaterThan(try XCTUnwrap(scroll.documentView).bounds.height, scroll.contentView.bounds.height)
        scroll.contentView.scroll(to: NSPoint(x: 0, y: 100))
        XCTAssertGreaterThan(scroll.contentView.bounds.minY, 0)
        XCTAssertEqual(cell.frame.height, measured.rowHeight)
        cell.copyRepresentedMessage()
        XCTAssertEqual(NSPasteboard.general.string(forType: .string), text)
        let short = AppKitChatTimelineRow(id: "short-user", contentRevision: 1,
            nativeText: "Hi", copyText: "Hi", nativeStyle: .user, title: "", metadata: "",
            expandableTurnId: nil, isExpanded: false, showsHeader: false)
        XCTAssertFalse(LegacyTimelineLayoutReference.shared.layout(for: short, columnWidth: 800).scrollsUserContent)
    }

    func testFlatSkinKeepsSourceLabelledEventsFramedAndOrdinaryRepliesPlain() throws {
        _ = NSApplication.shared
        let ordinary = row("Ordinary reply")
        let event = row("Automation or system event", header: true, id: "event")
        var scheduled = row("Scheduled message", header: true, id: "scheduled")
        scheduled.scheduledMessageSource = "计划任务"
        XCTAssertEqual(ordinary.contentSurfaceRole, .assistant)
        XCTAssertEqual(event.contentSurfaceRole, .interaction)
        XCTAssertEqual(scheduled.contentSurfaceRole, .interaction)
        XCTAssertFalse(MacSharedMessageTextCard.supports(event))
        XCTAssertTrue(MacSharedMessageTextCard.supports(scheduled))
        XCTAssertEqual(ConversationSkin.codexFlat.surface(for: ordinary.contentSurfaceRole), .plain)
        XCTAssertEqual(ConversationSkin.codexFlat.surface(for: scheduled.contentSurfaceRole), .legacy)

        let cell = AppKitChatNativeTextCell(identifier: .init("special-event-surface"))
        cell.updateAppearance(skin: .codexFlat)
        let surface = try XCTUnwrap(cell.subviews.compactMap { $0 as? NativeContentCardSurface }.first)
        for model in [event, ordinary, event] {
            cell.setContent(model, availableWidth: 400, onToggleExpansion: { _ in })
            XCTAssertEqual(surface.layer?.backgroundColor?.alpha == 0, !model.showsHeader)
            XCTAssertEqual(surface.layer?.borderWidth, 0)
        }
    }

    func testBothSkinsHideGapSeparatorButKeepReplyTimestampAcrossSkinSwitches() throws {
        _ = NSApplication.shared
        var model = row("Reply with a timestamp", revision: 1)
        model.timeSeparatorText = "今天 12:34"
        model.showsReplyActions = true
        func descendant(_ view: NSView, id: String) -> NSView? {
            if view.identifier?.rawValue == id { return view }
            return view.subviews.lazy.compactMap { descendant($0, id: id) }.first
        }
        for shared in [false, true] {
            let cell: NSTableCellView & AppKitChatRowRendering = shared
                ? AppKitSharedMessageTextCell(identifier: .init("separator-shared"))
                : AppKitChatNativeTextCell(identifier: .init("separator-native"))
            let window = NSWindow(contentRect: .init(x: 0, y: 0, width: 480, height: 240),
                styleMask: [.borderless], backing: .buffered, defer: false)
            window.contentView = cell
            cell.setContent(model, availableWidth: 480, baseDirectory: nil,
                onToggleExpansion: { _ in }, onAction: { _ in })
            for skin in ConversationSkin.allCases {
                cell.updateAppearance(skin: skin)
                cell.layoutSubtreeIfNeeded()
                RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.01))
                let typography = skin.typography(for: .assistant)
                let layout = LegacyTimelineLayoutReference.shared.layout(for: model, columnWidth: 480,
                    typography: typography, skin: skin)
                var withoutSeparator = model
                withoutSeparator.timeSeparatorText = nil
                let plain = LegacyTimelineLayoutReference.shared.layout(for: withoutSeparator, columnWidth: 480,
                    typography: typography, skin: skin)
                let expected: CGFloat = 0
                XCTAssertEqual(layout.timeSeparatorHeight, expected)
                XCTAssertEqual(layout.rowHeight - plain.rowHeight, expected)
                if let label = descendant(cell, id: "chat.timeline.time-separator") {
                    XCTAssertTrue(label.isHidden)
                }
                if let host = cell.subviews.compactMap({ $0 as? NSHostingView<MacSharedMessageTextCard> }).first {
                    XCTAssertEqual(host.rootView.layout.timeSeparatorHeight, expected)
                }
                let timestamp = try XCTUnwrap(descendant(cell, id: "chat.timeline.reply-actions.timestamp") as? NSButton)
                XCTAssertFalse(timestamp.isHidden)
                XCTAssertEqual(timestamp.title, "12:34")
            }
            window.contentView = nil
        }
        XCTAssertEqual(model.timeSeparatorText, "今天 12:34", "Presentation must not mutate the original row")
    }

    func testSkinSwitchPreservesHostedTextIdentitySelectionAndReflowsTypography() throws {
        _ = NSApplication.shared
        let model = row("Shared selectable text", revision: 1)
        let layout = LegacyTimelineLayoutReference.shared.layout(for: model, columnWidth: 480)
        let cell = AppKitSharedMessageTextCell(identifier: .init("skin-reuse"))
        cell.frame = NSRect(x: 0, y: 0, width: 480, height: layout.rowHeight)
        let window = NSWindow(contentRect: cell.frame, styleMask: [.borderless], backing: .buffered, defer: false)
        window.contentView = cell
        cell.setContent(model, availableWidth: 480, onToggleExpansion: { _ in })
        cell.layoutSubtreeIfNeeded()
        RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.01))
        func leaves(_ view: NSView) -> [NativeTimelineTextView] {
            (view as? NativeTimelineTextView).map { [$0] } ?? view.subviews.flatMap(leaves)
        }
        let text = try XCTUnwrap(leaves(cell).first)
        text.setSelectedRange(NSRange(location: 0, length: 6))
        let frame = cell.frame
        let configured = cell.contentConfigurationCount
        let widthUpdates = cell.widthLayoutUpdateCount
        for skin in ConversationSkin.allCases {
            cell.updateAppearance(skin: skin)
            cell.layoutSubtreeIfNeeded()
            RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.01))
            XCTAssertTrue(leaves(cell).first === text)
            XCTAssertEqual(text.selectedRange(), NSRange(location: 0, length: 6))
            XCTAssertEqual(cell.frame.width, frame.width)
            XCTAssertGreaterThan(cell.fittingSize.height, 0)
            XCTAssertEqual(cell.contentConfigurationCount, configured)
            XCTAssertEqual(cell.widthLayoutUpdateCount, widthUpdates)
            let expected: CGFloat = 14
            XCTAssertEqual((text.textStorage?.attribute(.font, at: 0, effectiveRange: nil) as? NSFont)?.pointSize, expected)
            let measured = LegacyTimelineLayoutReference.shared.layout(for: model, columnWidth: 480,
                typography: skin.typography(for: .assistant))
            XCTAssertGreaterThan(measured.rowHeight, layout.rowHeight)
        }
        window.contentView = nil
    }

    func testCoordinatorRefreshesVisibleAndRetainedCellsWithoutRebindingContent() throws {
        _ = NSApplication.shared
        let rows = (0..<100).map { row("Message \($0)", id: "skin-\($0)") }
        let table = AppKitChatTimelineView.makeTableView()
        let scroll = AppKitChatTimelineView.makeScrollView(tableView: table)
        let coordinator = AppKitChatTimelineView.Coordinator(followsLatest: .constant(false),
            useSharedTextCards: true, onToggleExpansion: { _ in })
        coordinator.attach(tableView: table, scrollView: scroll)
        let window = NSWindow(contentRect: .init(x: 0, y: 0, width: 480, height: 400),
            styleMask: [.borderless], backing: .buffered, defer: false)
        window.contentView = scroll
        window.layoutIfNeeded()
        coordinator.apply(rows: rows)
        scroll.layoutSubtreeIfNeeded()
        let retained = try XCTUnwrap(coordinator.tableView(table, viewFor: table.tableColumns.first, row: 90) as? AppKitSharedMessageTextCell)
        let configured = retained.contentConfigurationCount
        coordinator.updateSkin(.codexFlat)
        let rebound = try XCTUnwrap(coordinator.tableView(table, viewFor: table.tableColumns.first, row: 90) as? AppKitSharedMessageTextCell)
        XCTAssertTrue(retained === rebound)
        let host = try XCTUnwrap(rebound.subviews.first as? NSHostingView<MacSharedMessageTextCard>)
        XCTAssertEqual(host.rootView.skin, .codexFlat)
        XCTAssertEqual(rebound.contentConfigurationCount, configured)
        let fresh = try XCTUnwrap(coordinator.tableView(table, viewFor: table.tableColumns.first, row: 80) as? AppKitSharedMessageTextCell)
        XCTAssertEqual((fresh.subviews.first as? NSHostingView<MacSharedMessageTextCard>)?.rootView.skin, .codexFlat)
        XCTAssertEqual(fresh.hostUpdateCount, 1, "New rows should build only their final skin")
        coordinator.updateSkin(.codexFlat)
        let restored = try XCTUnwrap(coordinator.tableView(table, viewFor: table.tableColumns.first, row: 90) as? AppKitSharedMessageTextCell)
        XCTAssertTrue(restored === retained)
        XCTAssertEqual((restored.subviews.first as? NSHostingView<MacSharedMessageTextCard>)?.rootView.skin, .codexFlat)
        XCTAssertEqual(restored.contentConfigurationCount, configured)
        window.contentView = nil
    }

    func testEligibilityDoesNotDropUnmigratedContent() {
        XCTAssertTrue(MacSharedMessageTextCard.supports(row("hello")))
        XCTAssertFalse(MacSharedMessageTextCard.supports(row("hello", header: true)))
        let process = AppKitChatTimelineRow(id: "process", contentRevision: 0, nativeText: "tool",
            copyText: "tool", nativeStyle: .process, title: "", metadata: "",
            expandableTurnId: nil, isExpanded: false, showsHeader: false)
        XCTAssertFalse(MacSharedMessageTextCard.supports(process))
    }

    func testSharedCardHeightSeparatesBodyPaddingFromRowInsets() {
        for text in ["好", "\n正文\n\n", "# 标题\n\n两行正文\n第二行", "```swift\nlet x = 1\n```"] {
            let model = row(text)
            let layout = LegacyTimelineLayoutReference.shared.layout(for: model, columnWidth: 320)
            XCTAssertEqual(layout.cardHeight, layout.textHeight + 20, accuracy: 0.001)
            XCTAssertEqual(layout.rowHeight, layout.cardHeight + 2, accuracy: 0.001)
        }
    }

    func testSeparatorAndScheduledSourceHaveIndependentHeightAndCacheIdentity() {
        var model = row("来源与日期", id: "spacing-source")
        let plain = LegacyTimelineLayoutReference.shared.layout(for: model, columnWidth: 320)
        model.scheduledMessageSource = "计划任务"
        let scheduled = LegacyTimelineLayoutReference.shared.layout(for: model, columnWidth: 320)
        XCTAssertEqual(scheduled.cardHeight, plain.cardHeight + 19)
        model.timeSeparatorText = "今天"
        let dated = LegacyTimelineLayoutReference.shared.layout(for: model, columnWidth: 320)
        XCTAssertEqual(dated.cardHeight, scheduled.cardHeight)
        XCTAssertEqual(dated.rowHeight, scheduled.rowHeight) // Timeline date separators are suppressed in both skins.
    }

    func testRenderedSharedTextKeepsProseAndUserInsetsSeparateFromNotices() throws {
        _ = NSApplication.shared
        for style in [AppKitChatTimelineRow.NativeStyle.user, .agent] {
            for text in ["好", "# 标题\n正文", "正文\n\n最后一段"] {
                let model = AppKitChatTimelineRow(id: "insets", contentRevision: 1, nativeText: text, copyText: text,
                    nativeStyle: style, title: "", metadata: "", expandableTurnId: nil, isExpanded: false, showsHeader: false)
                let layout = NativeTimelineLayoutCache.shared.intrinsicContent(for: model, columnWidth: 320, skin: .codexFlat)
                let host = NSHostingView(rootView: MacSharedMessageTextCard(row: model, layout: layout)
                    .frame(width: 320).fixedSize(horizontal: false, vertical: true))
                let window = NSWindow(contentRect: .init(x: 0, y: 0, width: 320, height: host.fittingSize.height),
                    styleMask: [.borderless], backing: .buffered, defer: false)
                window.contentView = host
                host.layoutSubtreeIfNeeded()
                func leaves(_ view: NSView) -> [NativeTimelineTextView] {
                    (view as? NativeTimelineTextView).map { [$0] } ?? view.subviews.flatMap(leaves)
                }
                let body = try XCTUnwrap(leaves(host).first)
                let rect = body.convert(body.bounds, to: host)
                let top = host.isFlipped ? rect.minY : host.bounds.height - rect.maxY
                let bottom = host.isFlipped ? host.bounds.height - rect.maxY : rect.minY
                XCTAssertEqual(top, style == .user ? 11 : 3, accuracy: 0.6)
                XCTAssertEqual(bottom, style == .user ? 11 : 16, accuracy: 0.6)
                window.orderOut(nil)
            }
        }
    }

    func testStatusDecorationDoesNotWidenShortMessage() throws {
        _ = NSApplication.shared
        let status = try XCTUnwrap(UserMessageStatusPresentation(
            authoritativeStatus: "processing", legacyStatus: nil
        ))
        let card = MessageTextCard(messageID: "short-user", role: .user,
            timestamp: "", showsActions: true, actionsAlwaysVisible: true,
            cardWidth: 40, status: status, copy: {}) {
                Text("好")
            }
        let host = NSHostingView(rootView: card)
        XCTAssertEqual(host.fittingSize.width, 40,
            "Status is a paint-only halo, not an extra footer or layout slot")
    }

    func testRealCoordinatorUsesSharedRowsAndSwitchesRendererOnContentChanges() throws {
        _ = NSApplication.shared
        let table = AppKitChatTimelineView.makeTableView()
        let scroll = AppKitChatTimelineView.makeScrollView(tableView: table)
        let coordinator = AppKitChatTimelineView.Coordinator(followsLatest: .constant(false), useSharedTextCards: true, onToggleExpansion: { _ in })
        coordinator.attach(tableView: table, scrollView: scroll)
        let window = NSWindow(contentRect: .init(x: 0, y: 0, width: 480, height: 320),
            styleMask: [.borderless], backing: .buffered, defer: false)
        window.contentView = scroll
        window.layoutIfNeeded()
        coordinator.apply(rows: [row("First message")])
        window.contentView?.layoutSubtreeIfNeeded()
        let first = try XCTUnwrap(table.view(atColumn: 0, row: 0, makeIfNecessary: true) as? AppKitSharedMessageTextCell)
        let again = coordinator.tableView(table, viewFor: table.tableColumns[0], row: 0)
        XCTAssertTrue(first === again)
        let configurations = first.contentConfigurationCount
        XCTAssertTrue(first.updateLayoutIfContentUnchanged(row("First message"), availableWidth: 360))
        XCTAssertEqual(first.contentConfigurationCount, configurations)
        XCTAssertEqual(first.widthLayoutUpdateCount, 0, "Moving a short card must not republish its SwiftUI layout")
        first.copyRepresentedMessage()
        XCTAssertEqual(NSPasteboard.general.string(forType: .string), "First message")

        coordinator.apply(rows: [row("Header message", revision: 1, header: true)])
        window.contentView?.layoutSubtreeIfNeeded()
        XCTAssertTrue(table.view(atColumn: 0, row: 0, makeIfNecessary: true) is AppKitChatNativeTextCell)
        coordinator.apply(rows: [row("Final message", revision: 2)])
        window.contentView?.layoutSubtreeIfNeeded()
        let final = try XCTUnwrap(table.view(atColumn: 0, row: 0, makeIfNecessary: true) as? AppKitSharedMessageTextCell)
        final.copyRepresentedMessage()
        XCTAssertEqual(NSPasteboard.general.string(forType: .string), "Final message")
        XCTAssertEqual(table.numberOfRows, 1)
        window.orderOut(nil)
    }

    func testSharedCellOwnsOnlyOneHostingTreeAndReleasesIt() {
        _ = NSApplication.shared
        weak var weakCell: AppKitSharedMessageTextCell?
        autoreleasepool {
            let cell = AppKitSharedMessageTextCell(identifier: .init("reuse"))
            weakCell = cell
            cell.frame = .init(x: 0, y: 0, width: 480, height: 100)
            for revision in 0..<100 {
                cell.setContent(row("text \(revision)", revision: revision), availableWidth: 480, onToggleExpansion: { _ in })
                cell.layoutSubtreeIfNeeded()
            }
            XCTAssertEqual(cell.subviews.count, 1)
            XCTAssertEqual(cell.contentConfigurationCount, 100)
        }
        XCTAssertNil(weakCell, "Hosting copy callback must not retain its cell")
    }

    func testSharedBodyRetainsActualTextKitLeafAndLinkContext() {
        _ = NSApplication.shared
        let model = row("**Bold** and [local file](file:///tmp/example.swift)")
        let layout = LegacyTimelineLayoutReference.shared.layout(for: model, columnWidth: 480)
        let host = NSHostingView(rootView: MacSharedMessageTextCard(row: model, layout: layout, baseDirectory: "/tmp"))
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 480, height: layout.rowHeight),
            styleMask: [.borderless], backing: .buffered, defer: false)
        window.contentView = host
        host.layoutSubtreeIfNeeded()
        func leaves(_ view: NSView) -> [NativeTimelineTextView] {
            (view as? NativeTimelineTextView).map { [$0] } ?? view.subviews.flatMap(leaves)
        }
        let texts = leaves(host)
        XCTAssertEqual(texts.count, 1)
        XCTAssertEqual(texts.first?.string, layout.attributedText.string)
        XCTAssertEqual(texts.first?.linkBaseDirectory, "/tmp")
        XCTAssertEqual(texts.first?.isSelectable, true)
        XCTAssertEqual(texts.first?.bounds.width ?? 0, layout.cardWidth - 20, accuracy: 1)
        window.orderOut(nil)
    }

    func testSharedBodyAndCardUseOneMenuAndSelectionResetsOnReuse() throws {
        _ = NSApplication.shared
        let first = row("Shared selectable text", revision: 1)
        let layout = LegacyTimelineLayoutReference.shared.layout(for: first, columnWidth: 480)
        let cell = AppKitSharedMessageTextCell(identifier: .init("shared-context-menu"))
        cell.frame = NSRect(x: 0, y: 0, width: 480, height: layout.rowHeight)
        let window = NSWindow(contentRect: cell.frame, styleMask: [.borderless], backing: .buffered, defer: false)
        window.contentView = cell
        cell.setContent(first, availableWidth: 480, onToggleExpansion: { _ in })
        cell.layoutSubtreeIfNeeded()
        RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.01))

        func textViews(in view: NSView) -> [NativeTimelineTextView] {
            (view as? NativeTimelineTextView).map { [$0] } ?? view.subviews.flatMap(textViews)
        }
        let body = try XCTUnwrap(textViews(in: cell).first)
        let rightClick = try XCTUnwrap(NSEvent.mouseEvent(
            with: .rightMouseDown, location: .zero, modifierFlags: [], timestamp: 0,
            windowNumber: 0, context: nil, eventNumber: 1, clickCount: 1, pressure: 1
        ))
        XCTAssertTrue(body.cardContextMenu === cell.menu)
        XCTAssertTrue(body.menu(for: rightClick) === cell.menu)
        XCTAssertFalse(body.usesNativeTextMenu)
        XCTAssertNil(cell.menu?.items.first {
            $0.identifier?.rawValue == "chat.timeline.context.select-text"
        })
        body.setSelectedRange(NSRange(location: 0, length: 6))
        XCTAssertTrue(body.usesNativeTextMenu)
        let systemMenu = try XCTUnwrap(body.menu(for: rightClick))
        XCTAssertFalse(systemMenu === cell.menu)
        XCTAssertTrue(systemMenu.items.contains { $0.action == NSSelectorFromString("copy:") })
        body.copy(nil)
        XCTAssertEqual(NSPasteboard.general.string(forType: .string), "Shared")
        body.cancelOperation(nil)
        XCTAssertFalse(body.usesNativeTextMenu)
        XCTAssertTrue(body.menu(for: rightClick) === cell.menu)
        body.setSelectedRange(NSRange(location: 0, length: 6))
        XCTAssertTrue(body.usesNativeTextMenu)

        let second = row("Reused message", revision: 2)
        cell.setContent(second, availableWidth: 480, onToggleExpansion: { _ in })
        cell.layoutSubtreeIfNeeded()
        RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.01))
        let reusedBody = try XCTUnwrap(textViews(in: cell).first)
        XCTAssertFalse(reusedBody.usesNativeTextMenu)
        XCTAssertTrue(reusedBody.cardContextMenu === cell.menu)
        XCTAssertTrue(reusedBody.menu(for: rightClick) === cell.menu)
        window.orderOut(nil)
    }

    func testCachedRenderingPerformanceAgainstNativeCell() throws {
        guard ProcessInfo.processInfo.environment["CORPTIE_CARD_BENCHMARK"] == "1" else {
            throw XCTSkip("Opt-in local performance gate")
        }
        _ = NSApplication.shared
        let markdown = "## Heading 标题\n正文 **bold** [link](https://example.com)\n- one\n- two\n```swift\nlet x = 42\n```\n"
        for (name, text) in [("short", "Hello 你好"), ("rich-long", String(repeating: markdown, count: 70))] {
            let seed = row(text)
            let seedLayout = LegacyTimelineLayoutReference.shared.layout(for: seed, columnWidth: 480)
            let native = AppKitChatNativeTextCell(identifier: .init("migration-baseline"))
            let host = NSHostingView(rootView: MacSharedMessageTextCard(row: seed, layout: seedLayout))
            let nativeWindow = NSWindow(contentRect: .init(x: 0, y: 0, width: 480, height: 700),
                styleMask: [.borderless], backing: .buffered, defer: false)
            let sharedWindow = NSWindow(contentRect: nativeWindow.frame, styleMask: [.borderless], backing: .buffered, defer: false)
            let container = NSView(frame: nativeWindow.contentView!.bounds)
            container.addSubview(native); nativeWindow.contentView = container
            sharedWindow.contentView = host
            var baseline: [Double] = [], shared: [Double] = []
            for iteration in 0..<80 {
                let model = row(text + " \(iteration)", revision: iteration)
                // Compare rendering with the same already-parsed/measured text.
                let layout = LegacyTimelineLayoutReference.shared.layout(for: model, columnWidth: 480)
                func measure(_ work: () -> Void) -> Double {
                    autoreleasepool {
                        let start = ProcessInfo.processInfo.systemUptime
                        work()
                        return (ProcessInfo.processInfo.systemUptime - start) * 1_000
                    }
                }
                let nativeWork = {
                    native.setContent(model, availableWidth: 480, onToggleExpansion: { _ in })
                    native.frame = NSRect(x: 0, y: 0, width: 480, height: layout.rowHeight)
                    native.layoutSubtreeIfNeeded()
                }
                let sharedWork = {
                    host.rootView = MacSharedMessageTextCard(row: model, layout: layout)
                    host.frame = NSRect(x: 0, y: 0, width: 480, height: layout.rowHeight)
                    host.layoutSubtreeIfNeeded()
                }
                let a: Double, b: Double
                if iteration.isMultiple(of: 2) { a = measure(nativeWork); b = measure(sharedWork) }
                else { b = measure(sharedWork); a = measure(nativeWork) }
                if iteration >= 20 { baseline.append(a); shared.append(b) }
                RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.001))
            }
            baseline.sort(); shared.sort()
            let native95 = baseline[57], shared95 = shared[57]
            print("MESSAGE_TEXT_CARD \(name) n=60 native_p50=\(baseline[30]) native_p95=\(native95) shared_p50=\(shared[30]) shared_p95=\(shared95)")
            XCTAssertLessThanOrEqual(shared95, native95 * 1.5 + 0.5, "Rendering-only migration gate; not full app/frame-time acceptance")
            nativeWindow.orderOut(nil); sharedWindow.orderOut(nil)
        }
    }

    func testRealThousandRowListScrollPerformanceAndReuse() throws {
        try thousandRowListScrollPerformanceAndReuse(skin: .codexFlat)
    }

    func testReadingThousandRowListScrollPerformanceAndReuse() throws {
        try thousandRowListScrollPerformanceAndReuse(skin: .codexFlat)
    }

    private func thousandRowListScrollPerformanceAndReuse(skin: ConversationSkin) throws {
        guard ProcessInfo.processInfo.environment["CORPTIE_CARD_BENCHMARK"] == "1" else {
            throw XCTSkip("Opt-in real-list performance gate")
        }
        _ = NSApplication.shared
        let rows = (0..<1000).map { row("Message \($0) **bold** 中文 " + String(repeating: "wrapped text ", count: 12), id: "row-\($0)") }
        func harness(shared: Bool) -> (NSWindow, NSTableView, AppKitChatTimelineView.Coordinator) {
            let table = AppKitChatTimelineView.makeTableView()
            let scroll = AppKitChatTimelineView.makeScrollView(tableView: table)
            let coordinator = AppKitChatTimelineView.Coordinator(followsLatest: .constant(false),
                useSharedTextCards: shared, onToggleExpansion: { _ in })
            coordinator.updateSkin(skin)
            coordinator.attach(tableView: table, scrollView: scroll)
            let window = NSWindow(contentRect: .init(x: 0, y: 0, width: 480, height: 600),
                styleMask: [.borderless], backing: .buffered, defer: false)
            window.contentView = scroll
            window.layoutIfNeeded()
            coordinator.apply(rows: rows)
            window.contentView?.layoutSubtreeIfNeeded()
            return (window, table, coordinator)
        }
        let native = harness(shared: false), legacyShared = harness(shared: true)
        // Measure first reflow of all currently loaded rows separately from
        // cached scrolling. Both renderers see the same cold profile change.
        func coldReflow(_ target: (NSWindow, NSTableView, AppKitChatTimelineView.Coordinator)) -> Double {
            let opposite: ConversationSkin = .codexFlat
            for row in rows {
                _ = LegacyTimelineLayoutReference.shared.layout(for: row, columnWidth: 480,
                    typography: skin.typography(for: .assistant))
            }
            let start = ProcessInfo.processInfo.systemUptime
            target.2.updateSkin(opposite)
            target.0.contentView?.layoutSubtreeIfNeeded()
            let elapsed = (ProcessInfo.processInfo.systemUptime - start) * 1_000
            target.2.updateSkin(skin)
            target.0.contentView?.layoutSubtreeIfNeeded()
            return elapsed
        }
        let nativeCold = coldReflow(native), sharedCold = coldReflow(legacyShared)
        print("MESSAGE_TYPOGRAPHY_COLD from=\(skin) rows=1000 native_ms=\(nativeCold) shared_ms=\(sharedCold)")
        XCTAssertLessThanOrEqual(sharedCold, nativeCold * 1.5 + 1, "Same renderer overhead budget as scrolling")

        // LegacyTimelineHarness deliberately clears cell identifiers. Keep it
        // for the cold comparison but drive jumps through the production list.
        let page = AppKitChatTimelineView(sessionID: "scroll-benchmark", rows: rows,
            scrollToBottomRevision: 0, contentRevision: 1, followsLatest: .constant(false),
            onToggleExpansion: { _ in }, initialPosition: AppKitChatTimelinePosition(
                rowID: rows[0].id, offset: 0, absoluteScrollY: 0, followsLatest: false))
        let host = NSHostingView(rootView: TelegramTimeline(input: page).environment(\.conversationSkin, skin))
        host.sizingOptions = []
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 480, height: 600),
                              styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        defer { window.contentView = nil; window.close() }
        window.layoutIfNeeded()
        RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.2))
        func descendant<T: NSView>(_ type: T.Type, in root: NSView) -> T? {
            if let match = root as? T { return match }
            for child in root.subviews {
                if let match = descendant(type, in: child) { return match }
            }
            return nil
        }
        let timeline = try XCTUnwrap(descendant(TelegramTimelineTableView.self, in: host))
        let table = try XCTUnwrap(timeline.documentView as? NSTableView)
        XCTAssertEqual(table.numberOfRows, rows.count + 1)
        func measureShared(_ index: Int, centered: Bool = false) throws -> Double {
            // Production rows are reversed with a bottom spacer at 0. Do not
            // time just the placeholder. Wait for the correct text to appear.
            let target = rows.count - index
            let start = ProcessInfo.processInfo.systemUptime
            if centered {
                timeline.scroll(to: .center(id: rows[index].id, innerId: nil, animated: false,
                                            focus: .init(focus: false), inset: 0))
            } else {
                table.scrollRowToVisible(target)
            }
            repeat {
                host.layoutSubtreeIfNeeded()
                if let cell = table.view(atColumn: 0, row: target, makeIfNecessary: false),
                   let text = descendant(NativeTimelineTextView.self, in: cell),
                   text.string.hasPrefix("Message \(index) "),
                   NSLocationInRange(target, table.rows(in: table.visibleRect)) {
                    return (ProcessInfo.processInfo.systemUptime - start) * 1_000
                }
                RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.002))
            } while ProcessInfo.processInfo.systemUptime - start < 3
            let visible = table.rows(in: table.visibleRect)
            let actual = table.view(atColumn: 0, row: target, makeIfNecessary: false)
                .flatMap { descendant(NativeTimelineTextView.self, in: $0) }?.string.prefix(20)
            XCTFail("Message \(index) row \(target), visible \(visible), text \(actual ?? "absent")")
            throw CancellationError()
        }
        var nativeTimes: [Double] = [], sharedTimes: [Double] = []
        var sharedCells = Set<ObjectIdentifier>()
        for iteration in 0..<80 {
            let index = iteration * 37 % 1000
            func measure(_ target: (NSWindow, NSTableView, AppKitChatTimelineView.Coordinator)) -> Double {
                let start = ProcessInfo.processInfo.systemUptime
                target.1.scrollRowToVisible(index)
                target.0.contentView?.layoutSubtreeIfNeeded()
                return (ProcessInfo.processInfo.systemUptime - start) * 1_000
            }
            let a: Double, b: Double
            if iteration.isMultiple(of: 2) { a = measure(native); b = try measureShared(index) }
            else { b = try measureShared(index); a = measure(native) }
            if iteration >= 20 { nativeTimes.append(a); sharedTimes.append(b) }
            let visible = table.rows(in: table.visibleRect)
            XCTAssertNotEqual(visible.location, NSNotFound)
            for rowIndex in visible.location..<NSMaxRange(visible) where rowIndex > 0 {
                let container = try XCTUnwrap(table.view(atColumn: 0, row: rowIndex, makeIfNecessary: false))
                let cell = try XCTUnwrap(descendant(AppKitSharedMessageTextCell.self, in: container))
                XCTAssertNotNil(cell.messageRenderer)
                sharedCells.insert(ObjectIdentifier(cell))
            }
            RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.001))
        }
        // Search and turn navigation use the centered TGUIKit command.
        _ = try measureShared(36, centered: true)
        nativeTimes.sort(); sharedTimes.sort()
        print("MESSAGE_TEXT_LIST skin=\(skin) n=60 native_p50=\(nativeTimes[30]) native_p95=\(nativeTimes[57]) shared_p50=\(sharedTimes[30]) shared_p95=\(sharedTimes[57]) observed_shared_cells=\(sharedCells.count)")
        XCTAssertFalse(sharedCells.isEmpty)
        XCTAssertLessThan(sharedCells.count, 150, "Do not materialize all 1000 rows")
        XCTAssertLessThanOrEqual(sharedTimes[57], nativeTimes[57] * 1.5 + 1)
        native.0.orderOut(nil); legacyShared.0.orderOut(nil)
    }

    func testCaptureNativeAndSharedVisualEvidence() throws {
        guard ProcessInfo.processInfo.environment["CORPTIE_CARD_SNAPSHOTS"] == "1" else {
            throw XCTSkip("Opt-in local visual evidence")
        }
        _ = NSApplication.shared
        let model = row("## Heading 标题\n正文 **bold** 和 [link](https://example.com)\n- first item\n- second item\n```swift\nlet value = 42\n```")
        let layout = LegacyTimelineLayoutReference.shared.layout(for: model, columnWidth: 480)
        let native = AppKitChatNativeTextCell(identifier: .init("snapshot-native"))
        native.setContent(model, availableWidth: 480, onToggleExpansion: { _ in })
        let shared = AppKitSharedMessageTextCell(identifier: .init("snapshot-shared"))
        shared.setContent(model, availableWidth: 480, onToggleExpansion: { _ in })
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("corptie-card-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        for (name, cell) in [("native", native as NSTableCellView), ("shared", shared as NSTableCellView)] {
            let window = NSWindow(contentRect: .init(x: 0, y: 0, width: 480, height: layout.rowHeight),
                styleMask: [.borderless], backing: .buffered, defer: false)
            let container = NSView(frame: window.contentView!.bounds)
            cell.frame = container.bounds
            container.addSubview(cell)
            window.contentView = container
            container.layoutSubtreeIfNeeded()
            RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.01))
            let bitmap = try XCTUnwrap(container.bitmapImageRepForCachingDisplay(in: container.bounds))
            container.cacheDisplay(in: container.bounds, to: bitmap)
            let png = try XCTUnwrap(bitmap.representation(using: .png, properties: [:]))
            let path = directory.appendingPathComponent("\(name).png")
            try png.write(to: path)
            print("MESSAGE_TEXT_SNAPSHOT \(path.path)")
            window.orderOut(nil)
        }
    }
}
