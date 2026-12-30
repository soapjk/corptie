import AppKit
import SwiftUI
import Foundation
import XCTest
import CorptieClientCore
import CorptieConversation
@testable import CorptieMac

@MainActor
final class ConversationNativeRowBuilderTests: XCTestCase {
    func testAutomationGroupPreservesScrollAnchorsAndProjectsOnlyDisclosedReceipts() throws {
        let messages: [CodexThreadItem] = try (0..<6).map { n in
            var receipt: [String: Any] = ["schemaVersion": 1, "revision": "e\(n)",
                "plan": ["original": "private", "message": "read results \(n)"]]
            if n % 2 == 1 { receipt["execution"] = ["status": "running", "original": "private"] }
            let fields: [String: Any] = ["id": "a\(n)", "turnId": "a\(n)", "text": "", "type": "automationEvent",
                "automationId": "job\(n / 2)", "automationName": "验证结束", "automationReceipt": receipt]
            let mobile = try JSONDecoder().decode(ClientMessage.self, from: JSONSerialization.data(withJSONObject: fields))
            return CodexThreadItem(syncMessage: mobile)
        }
        XCTAssertEqual(messages.map(\.automationId), ["job0", "job0", "job1", "job1", "job2", "job2"])
        let body = try item(["id": "answer", "turnId": "real"])
        var snapshot = SessionTimelineSnapshot(id: "thread", title: "Session", source: nil, cwd: nil,
            createdAt: "now", updatedAt: "now", turnCount: 7, items: [body] + messages)
        let cache = makeDetailDisplayCache(for: snapshot, sessionId: "s", visibleMessageLimit: 2)
        XCTAssertEqual(cache.displayEntries.map(\.id), ["message:answer", "message:a0"])
        let entry = try XCTUnwrap(cache.displayEntries.last)
        let group = try XCTUnwrap(entry.automationGroup)
        XCTAssertEqual(group.items, messages)
        let restored = makeDetailDisplayCache(for: snapshot, sessionId: "s", visibleMessageLimit: 1,
                                              restorationAnchorRowID: "message:a5")
        XCTAssertEqual(restored.restorationAnchorRowID, entry.id)
        let collapsed = builder().nativeAppKitRow(entry, expandedTurnIds: [])
        XCTAssertTrue(MacSharedMessageTextCard.supports(collapsed))
        XCTAssertNil(collapsed.scheduledTrigger)
        XCTAssertEqual(collapsed.automationDisclosure?.children.count, 0)
        XCTAssertEqual(collapsed.nativeText, "")
        var expanded = Set<String>()
        group.toggle(group.key, in: &expanded)
        let open = builder().nativeAppKitRow(entry, expandedTurnIds: expanded)
        XCTAssertEqual(open.automationDisclosure?.children.count, 3)
        XCTAssertNotEqual(collapsed.contentRevision, open.contentRevision)
        let target = try XCTUnwrap(group.reveal("a5", in: &expanded))
        let focused = builder().nativeAppKitRow(entry, expandedTurnIds: expanded)
        XCTAssertNotEqual(focused.contentRevision, open.contentRevision)
        XCTAssertEqual(focused.contentRevision, builder().appKitContentRevision(entry,
            expandedTurnIds: expanded.union(["another-turn", "scheduled-trigger:other", "automation-group:other"])))
        let children = try XCTUnwrap(focused.automationDisclosure?.children)
        XCTAssertEqual(children.count, 5)
        let detail = try XCTUnwrap(children.first { $0.id == target })
        XCTAssertEqual(detail.scheduledTrigger?.isExpanded, true)
        XCTAssertEqual(detail.processParentID, entry.id)
        XCTAssertTrue(detail.copyText.contains("read results 5"))
        XCTAssertFalse(detail.copyText.contains("private"))

        snapshot.items.append(try item(["id": "reply", "turnId": "ending"]))
        let before = makeDetailDisplayCache(for: snapshot, sessionId: "s", visibleMessageLimit: 3)
        snapshot.items[2].automationRunError = "failed"
        XCTAssertNil(DetailIncrementalProjection(cache: before).project(for: snapshot,
            sessionId: "s", visibleMessageLimit: 3), "An earlier receipt change must not leave a stale summary")
        let after = makeDetailDisplayCache(for: snapshot, sessionId: "s", visibleMessageLimit: 3)
        let changed = builder().nativeAppKitRow(after.displayEntries[1], expandedTurnIds: [])
        XCTAssertNotEqual(changed.contentRevision, collapsed.contentRevision)
        XCTAssertEqual(changed.automationDisclosure?.control.alerts.count, 1)
    }

    func testVoiceRowPreservesMessageIdentityAndCannotReplayWithdrawnAudio() throws {
        let json = #"{"id":"clip:1","turnId":"t","type":"userMessage","text":"compare","audio":[{"sampleCount":24001},{"sampleCount":6000}]}"#
        let message = try JSONDecoder().decode(ClientMessage.self, from: Data(json.utf8))
        var stored = CodexThreadItem(syncMessage: message)
        var row = builder().nativeAppKitRow(.init(kind: .message(stored)), expandedTurnIds: [])
        row.sessionID = "s"
        XCTAssertEqual(row.voice?.itemID, "clip:1")
        XCTAssertEqual(row.voice?.attachments.map(\.seconds), [2, 1])
        XCTAssertTrue(MacSharedMessageTextCard.supports(row))
        for width in [240.0, 390.0, 1080.0] {
            let layout = NativeTimelineLayoutCache.shared.intrinsicContent(for: row, columnWidth: width, skin: .codexFlat)
            XCTAssertEqual(layout.attributedText.string, "compare")
            XCTAssertLessThanOrEqual(layout.cardWidth, width)
        }
        stored.syncWithdrawn = true
        let removed = builder().nativeAppKitRow(.init(kind: .message(stored)), expandedTurnIds: [])
        XCTAssertNil(removed.voice)
        XCTAssertNotEqual(row.contentRevision, removed.contentRevision)
    }
    func testCoordinationFailuresLeaveTheReadingWindowAndRetainEveryError() throws {
        let records = try (0..<8).map { index in
            let turn = "coordination:\(index)"
            return try item(["id": turn + ":failure", "turnId": turn, "type": "system", "turnStatus": "failed",
                "presentationRole": NSNull(), "status": "failed", "title": "协调执行未完成",
                "text": "汇总要求已变化。", "createdAt": "2026-12-13T08:00:0\(index)Z"])
        }
        let reply = try item(["id":"answer", "turnId":"real"])
        let snapshot = SessionTimelineSnapshot(id: "thread", title: "Session", source: nil, cwd: nil,
            createdAt: "now", updatedAt: "now", turnCount: 9, items: [reply] + records)
        let cache = makeDetailDisplayCache(for: snapshot, sessionId: "session", visibleMessageLimit: 1)
        XCTAssertEqual(cache.displayEntries.map(\.id), ["message:answer"])
        XCTAssertEqual(cache.totalDisplayEntryCount, 1)
        XCTAssertEqual(cache.errors.records.map(\.id), records.reversed().map(\.id))
        XCTAssertEqual(cache.projectingReplyProgress().errors, cache.errors)
        XCTAssertEqual(cache.displayItems, snapshot.items)
    }

    func testNativeEventHeaderKeepsTimestampSeparateFromTitle() throws {
        _ = NSApplication.shared
        let event = try item(["id": "event", "type": "system", "presentationRole": NSNull(), "text": "汇总要求已变化。",
                              "title": "协调执行未完成", "createdAt": "2026-12-13T08:16:13Z"])
        let row = builder().nativeAppKitRow(.init(kind: .message(event)), expandedTurnIds: [])
        XCTAssertTrue(row.isSystemNotice)
        XCTAssertFalse(row.metadata.isEmpty)
        let cell = AppKitChatNativeTextCell(identifier: .init("event-layout"))
        for width in [540.0, 180.0, 320.0] {
            cell.frame = .init(x: 0, y: 0, width: width, height: 120)
            cell.setContent(row, availableWidth: width, onToggleExpansion: { _ in })
            cell.frame.size.height = cell.fittingSize.height
            cell.layoutSubtreeIfNeeded()
            let card = try XCTUnwrap(cell.subviews.first { $0.identifier?.rawValue == "chat.timeline.card" })
            let title = try XCTUnwrap(card.subviews.first { $0.identifier?.rawValue == "chat.timeline.title" })
            let date = try XCTUnwrap(card.subviews.first { $0.identifier?.rawValue == "chat.timeline.metadata" })
            XCTAssertGreaterThanOrEqual(date.frame.minX - title.frame.maxX, 8)
            XCTAssertGreaterThanOrEqual(cell.frame.height - card.frame.height, 10)
        }
    }

    func testRunningCardStopsFromSessionTurnBeforeTimelineDeltaArrives() throws {
        let step = try item(["turnStatus": "inProgress", "type": "commandExecution", "status": "running"])
        let entry = ChatDisplayEntry(kind: .process(turnId: step.turnId, items: [step]), processReplyState: .running)
        var projection = builder()
        let before = projection.nativeAppKitRow(entry, expandedTurnIds: [])
        let activeKey = try XCTUnwrap(before.expandableTurnId)
        XCTAssertTrue(projection.nativeAppKitRow(entry, expandedTurnIds: [activeKey]).isExpanded)
        projection.executionTurn = try JSONDecoder().decode(ConversationExecutionTurn.self, from: Data(
            #"{"turnId":"turn:one","bindingId":"b","status":"completed","startedAt":"2026-11-26T06:35:05.254Z","endedAt":"2026-11-26T06:42:14.403Z"}"#.utf8))
        let after = projection.nativeAppKitRow(entry, expandedTurnIds: [activeKey])
        XCTAssertEqual(after.id, before.id)
        XCTAssertFalse(after.isExpanded)
        let completedKey = try XCTUnwrap(after.expandableTurnId)
        XCTAssertNotEqual(completedKey, activeKey)
        XCTAssertTrue(projection.nativeAppKitRow(entry, expandedTurnIds: [completedKey]).isExpanded)
        XCTAssertEqual(before.processState, .running)
        XCTAssertEqual(after.processState, .completed)
        XCTAssertEqual(after.processDuration, "7m 9s")
        XCTAssertNil(after.processStartedAt)
        XCTAssertNotEqual(before.contentRevision, after.contentRevision)
    }

    func testLinkedAndOrphanedFailuresAreNeverMountedOnMessagesOrInTheTimeline() throws {
        let projection = builder()
        let owner = try item(["id": "original", "type": "userMessage", "presentationRole": "user"])
        let newer = try item(["id": "later", "type": "userMessage", "presentationRole": "user"])
        let notice = try item(["id": "notice", "text": "diagnostic", "rawMetadataJSON":
            #"{"replyToMessageId":"original","coordinationEvent":{"kind":"failure"}}"#])
        for items in [[owner, newer, notice], [newer, notice], [notice]] {
            let rows = items.map { projection.nativeAppKitRow(.init(kind: .message($0)), expandedTurnIds: []) }
            var dock = ConversationChecklistDockProjection(rows: rows)
            XCTAssertEqual(dock.timelineRows.map(\.id), rows.dropLast().map(\.id))
            XCTAssertFalse(dock.update(rows: rows, previousRows: rows))
            XCTAssertEqual(dock.timelineRows.map(\.contentRevision), rows.dropLast().map(\.contentRevision))
            XCTAssertEqual(ConversationErrorProjection(items: items).records.map(\.text), ["diagnostic"])
        }
    }

    func testHistoricalCoordinationMessagesUseSpecialCardsWithoutReplyIdentityOrActions() throws {
        var projection = builder()
        projection.replyIdentity = .init(roleID: "role", name: "Engineer", avatarPath: nil)
        let entries = try ["summary", "failure", "delivery", "receipt", "decision", "verification_budget"].map { kind in
            let metadata = String(decoding: try JSONSerialization.data(withJSONObject: ["coordinationEvent": ["kind": kind]]), as: UTF8.self)
            let historical = String(decoding: try JSONSerialization.data(withJSONObject: ["id": "old-" + kind, "rawMetadataJSON": metadata]), as: UTF8.self)
            return ChatDisplayEntry(kind: .message(try item(["id": "old-" + kind, "turnId": "turn-" + kind,
                "text": kind == "summary" ? "**后台汇总**\n\n真实结果" : "请求处理失败", "rawMetadataJSON": historical])))
        }
        let rows = entries.map { projection.nativeAppKitRow($0, expandedTurnIds: []) }
        let rendered = projection.applyingReplyIdentity(to: rows, entries: entries)
        for row in rendered {
            XCTAssertNotNil(row.coordinationEvent)
            XCTAssertTrue(MacSharedMessageTextCard.supports(row))
            XCTAssertFalse(row.showsHeader)
            XCTAssertFalse(row.showsReplyActions)
            XCTAssertTrue(row.actions.isEmpty)
            XCTAssertNil(row.replyIdentity)
            XCTAssertEqual(row.replyIdentityHeight, 0)
            _ = NSApplication.shared
            let cell = AppKitSharedMessageTextCell(identifier: .init("historical-special-card"))
            cell.frame = .init(x: 0, y: 0, width: 480, height: 200)
            cell.setContent(row, availableWidth: 480, onToggleExpansion: { _ in })
            XCTAssertTrue(cell.subviews.contains { $0 is NSHostingView<MacSharedMessageTextCard> })
        }
    }

    func testSummaryDisclosureUsesRowIdentityRevisionAndBoundedWidthWithoutUnusedMarkdownParsing() throws {
        let source = String(repeating: "仍缺少完整查询证明与生产接线，保留全部报告内容。\n\n", count: 20)
        let message = try item(["id": "notice", "turnId": "turn:notice", "text": "**后台汇总**\n\n" + source,
            "rawMetadataJSON": #"{"coordinationEvent":{"kind":"decision"}}"#])
        let entry = ChatDisplayEntry(kind: .message(message))
        let key = CoordinationSummaryContent.expansionID(for: message.id)
        let collapsed = builder().nativeAppKitRow(entry, expandedTurnIds: [])
        let expanded = builder().nativeAppKitRow(entry, expandedTurnIds: [key])
        XCTAssertEqual(collapsed.expandableTurnId, key)
        XCTAssertFalse(collapsed.isExpanded); XCTAssertTrue(expanded.isExpanded)
        XCTAssertNotEqual(collapsed.contentRevision, expanded.contentRevision)
        XCTAssertEqual(collapsed.contentSurfaceRole, .structured)
        XCTAssertEqual(collapsed.readingTypography(ConversationSkin.codexFlat.typography(for: .assistant)), .classic)
        for width in [320.0, 480.0, 1200.0] {
            let layout = NativeTimelineLayoutCache.shared.intrinsicContent(for: collapsed, columnWidth: width, skin: .codexFlat)
            XCTAssertLessThanOrEqual(layout.cardWidth, min(780, width))
            XCTAssertEqual(layout.attributedText.length, 0)
            XCTAssertNil(layout.naturalWidthMetrics)
        }
    }

    func testLongSummaryHasCompactPreviewAndNaturalExpandedHeightInTheActualNativeRenderer() throws {
        _ = NSApplication.shared
        let message = try item(["id": "layout-notice", "turnId": "turn:notice", "text": "**后台汇总**\n\n" + String(repeating: "开发仍未完成，不能验收。生产接线和完整查询证明仍有缺口。\n\n", count: 16),
            "rawMetadataJSON": #"{"coordinationEvent":{"kind":"decision"}}"#])
        let entry = ChatDisplayEntry(kind: .message(message))
        let key = CoordinationSummaryContent.expansionID(for: message.id)
        for skin in ConversationSkin.allCases {
            for width in [320.0, 480.0, 1200.0] {
                var heights: [CGFloat] = []
                for expanded in [false, true] {
                    let row = builder().nativeAppKitRow(entry, expandedTurnIds: expanded ? [key] : [])
                    let layout = NativeTimelineLayoutCache.shared.intrinsicContent(for: row, columnWidth: width, skin: skin)
                    let host = NSHostingView(rootView: MacSharedMessageTextCard(skin: skin, row: row, layout: layout)
                        .frame(width: width).fixedSize(horizontal: false, vertical: true))
                    host.frame = .init(x: 0, y: 0, width: width, height: 1)
                    host.layoutSubtreeIfNeeded()
                    let height = host.fittingSize.height
                    XCTAssertTrue(height.isFinite && height > 50)
                    heights.append(height)
                    XCTAssertLessThanOrEqual(host.fittingSize.width, width + 1)
                }
                XCTAssertLessThan(heights[0], 230, "Long reports must not dominate the collapsed timeline")
                XCTAssertGreaterThan(heights[1], heights[0] + 100, "Expanded content must grow the native row rather than paint over the next message")
            }
        }
    }

    func testBudgetPauseAndRestartFailureUseSharedStatusInsteadOfWaiting() throws {
        let block: [String: Any] = ["code":"VERIFICATION_BUDGET_EXHAUSTED","kind":"paused","message":"budget","instructionId":"i","sessionId":"logical:s"]
        let paused = try item(["id":"paused","type":"userMessage","userMessageStatus":"paused","status":"queued","taskId":"op","executionBlock":block])
        let row = builder().nativeAppKitRow(.init(kind:.message(paused)),expandedTurnIds:[])
        XCTAssertEqual(row.messageStatus?.kind,.processingPaused)
        XCTAssertEqual(row.queuedMessageTaskID,"op")
        XCTAssertTrue(row.messageStatus?.detail(languageCode:"zh").contains("不会自动继续") == true)
        let failed = try item(["id":"failed","type":"userMessage","userMessageStatus":"queued","status":"failed","processingError":"restart interrupted","executionBlock":block])
        let terminal = builder().nativeAppKitRow(.init(kind:.message(failed)),expandedTurnIds:[])
        XCTAssertEqual(terminal.messageStatus?.kind,.processingFailed)
        XCTAssertTrue(terminal.messageStatus?.detail(languageCode:"zh").contains("不会自动恢复") == true)
    }

    func testChildResultsAndScheduledTriggersUseSpecialCardsInBothSkins() throws {
        let summary = "收到 1 个子任务的执行结果。\n\n子任务 1 · 已完成\n实现完成"
        let notice = try item(["id": "mailbox-event:result", "type": "userMessage", "presentationRole": "system_event",
            "systemEventKind": "child_task_result", "systemEventSource": "task_coordination",
            "text": "private control preamble and JSON", "presentationText": summary])
        let row = builder().nativeAppKitRow(.init(kind: .message(notice)), expandedTurnIds: [])
        XCTAssertEqual(row.nativeStyle, .agent)
        XCTAssertEqual(row.contentSurfaceRole, .interaction)
        XCTAssertEqual(row.title, ConversationEventText(languageCode: AppLanguageController.shared.languageCode).systemKind("child_task_result"))
        XCTAssertTrue(row.showsHeader)
        XCTAssertNil(row.messageStatus)
        XCTAssertEqual(row.copyText, summary)
        XCTAssertFalse(row.nativeText.contains("private control"))
        XCTAssertFalse(row.nativeText.contains(ConversationEventText(languageCode: AppLanguageController.shared.languageCode).systemNotice))
        for skin in ConversationSkin.allCases {
            XCTAssertLessThanOrEqual(LegacyTimelineLayoutReference.shared.layout(for: row, columnWidth: 1000, skin: skin).cardWidth, 480)
        }
        let trigger = try item(["id": "trigger", "type": "userMessage", "presentationRole": "automation",
            "messageOrigin": "scheduled_task", "automationName": "定时检查", "automationRunId": "run:one",
            "automationRunStatus": "queued", "text": String(repeating: "完整触发消息。", count: 100)])
        let triggerRow = builder().nativeAppKitRow(.init(kind: .message(trigger)), expandedTurnIds: [])
        XCTAssertEqual(triggerRow.nativeStyle, .agent)
        XCTAssertEqual(triggerRow.contentSurfaceRole, .interaction)
        XCTAssertNotNil(triggerRow.scheduledTrigger)
        XCTAssertFalse(triggerRow.scheduledTrigger?.isExpanded ?? true)
        XCTAssertNil(triggerRow.messageStatus)
    }

    func testAuthoritativeProcessingRendersACollapsedProcessBeforeFirstProviderItem() throws {
        _ = NSApplication.shared
        let user = try item(["id": "early-user", "type": "userMessage", "presentationRole": NSNull(),
            "turnId": "turn:early", "turnStatus": "processing", "userMessageStatus": "processing"])
        let projected = ConversationReplyProgressProjection.entries(makeChatDisplayEntries(from: [user]))
        let entry = try XCTUnwrap(projected.last)
        let waiting = builder().nativeAppKitRow(entry, expandedTurnIds: [])
        XCTAssertEqual(waiting.id, "process:input:early-user")
        XCTAssertEqual(waiting.processCount, 0)
        XCTAssertEqual(waiting.processState, .running)
        XCTAssertFalse(waiting.isExpanded)
        XCTAssertTrue(waiting.processSummaryText(languageCode: "zh").contains("处理中"))
        XCTAssertTrue(MacSharedMessageTextCard.supportsProcess(waiting))
        let snapshotUser = try item(["id": "early-user", "type": "userMessage", "presentationRole": NSNull(),
            "turnId": "turn:early", "turnStatus": "inProgress", "status": "processing"])
        let snapshotEntries = ConversationReplyProgressProjection.entries(makeChatDisplayEntries(from: [snapshotUser]))
        let snapshotRow = builder().nativeAppKitRow(try XCTUnwrap(snapshotEntries.last), expandedTurnIds: [])
        XCTAssertEqual(snapshotRow.id, waiting.id)
        XCTAssertEqual(snapshotRow.processState, .running)
        XCTAssertEqual(snapshotRow.processCount, 0)
        for skin in ConversationSkin.allCases {
            let layout = LegacyTimelineLayoutReference.shared.layout(for: waiting, columnWidth: 600, skin: skin)
            XCTAssertGreaterThan(layout.rowHeight, 0)
            let cell = AppKitSharedMessageTextCell(identifier: .init("early-process"))
            cell.frame = .init(x: 0, y: 0, width: 600, height: layout.rowHeight)
            cell.updateAppearance(skin: skin)
            cell.setContent(waiting, availableWidth: 600, onToggleExpansion: { _ in })
            cell.layoutSubtreeIfNeeded()
            XCTAssertFalse(cell.subviews.isEmpty)
        }
        let step = try item(["id": "first-tool", "type": "mcpToolCall", "presentationRole": NSNull(),
            "turnId": "turn:early", "turnStatus": "inProgress"])
        let populated = ConversationReplyProgressProjection.entries(makeChatDisplayEntries(from: [user, step]))
        let working = builder().nativeAppKitRow(try XCTUnwrap(populated.last), expandedTurnIds: [])
        XCTAssertEqual(populated.first(where: { $0.processLayout == .elapsed })?.id, waiting.id)
        XCTAssertEqual(working.id, "process:run:first-tool")
        XCTAssertEqual(working.processLayout, .tools)
        XCTAssertNil(working.processStartedAt)
        XCTAssertEqual(working.processCount, 1)
        XCTAssertNotEqual(working.contentRevision, waiting.contentRevision)
    }

    func testScheduledTriggerPreviewsThreeVisualLinesAndExpandsWithoutTruncatingCopy() throws {
        let message = (0..<30).map { "Trigger line \($0): " + String(repeating: "完整任务内容 **literal** ", count: 8) }.joined(separator: "\n")
        let entry = ChatDisplayEntry(kind: .message(try item(["id": "scheduled-preview", "type": "automationEvent",
            "presentationRole": "automation", "automationEventType": "ScheduledSessionTaskCreated",
            "automationName": "A scheduled task", "text": message])))
        let collapsed = builder().nativeAppKitRow(entry, expandedTurnIds: [])
        let id = try XCTUnwrap(collapsed.scheduledTrigger?.expansionID)
        XCTAssertEqual(collapsed.copyText, message)
        XCTAssertFalse(collapsed.nativeText.contains("Trigger line"))
        XCTAssertEqual(collapsed.expandableTurnId, id)
        let expanded = builder().nativeAppKitRow(entry, expandedTurnIds: [id])
        XCTAssertNotEqual(expanded.contentRevision, collapsed.contentRevision)
        for width: CGFloat in [320, 1000, 2400] {
            let preview = LegacyTimelineLayoutReference.shared.layout(for: collapsed, columnWidth: width)
            let full = LegacyTimelineLayoutReference.shared.layout(for: expanded, columnWidth: width)
            XCTAssertEqual(preview.cardWidth, min(480, width - 14))
            XCTAssertTrue(preview.triggerCanExpand)
            XCTAssertEqual(preview.triggerTextHeight, NativeTextKitLayout.height(of: try XCTUnwrap(preview.triggerText),
                width: preview.cardWidth - 20, maximumLines: 3))
            XCTAssertGreaterThan(full.rowHeight, preview.rowHeight)
            XCTAssertEqual(full.triggerText?.string, message)
            XCTAssertTrue(preview.attributedText === full.attributedText)
            XCTAssertEqual(LegacyTimelineLayoutReference.shared.layout(for: collapsed, columnWidth: width).rowHeight, preview.rowHeight)
        }
        _ = NSApplication.shared
        let layout = LegacyTimelineLayoutReference.shared.layout(for: collapsed, columnWidth: 1000)
        let cell = AppKitSharedMessageTextCell(identifier: .init("scheduled-preview"))
        cell.frame = .init(x: 0, y: 0, width: 1000, height: layout.rowHeight)
        var toggled: String?
        cell.setContent(collapsed, availableWidth: 1000, onToggleExpansion: { toggled = $0 })
        cell.layoutSubtreeIfNeeded()
        func textViews(_ view: NSView) -> [NativeTimelineTextView] {
            if let text = view as? NativeTimelineTextView { return [text] }
            return view.subviews.flatMap(textViews)
        }
        let triggerView = try XCTUnwrap(textViews(cell).first { $0.string == message })
        XCTAssertEqual(triggerView.textContainer?.maximumNumberOfLines, 3)
        cell.toggleRepresentedProcess()
        XCTAssertEqual(toggled, id)
        cell.copyRepresentedMessage()
        XCTAssertEqual(NSPasteboard.general.string(forType: .string), message)
        let short = ChatDisplayEntry(kind: .message(try item(["id": "short-scheduled", "type": "automationEvent",
            "presentationRole": "automation", "text": "Short trigger"])))
        let shortRow = builder().nativeAppKitRow(short, expandedTurnIds: [])
        XCTAssertFalse(LegacyTimelineLayoutReference.shared.layout(for: shortRow, columnWidth: 1000).triggerCanExpand)
    }

    func testFunctionalCardsStayCompactWhileReplyDocumentsUseTheWideLane() {
        let text = String(repeating: "A long document response. ", count: 300)
        let document = AppKitChatTimelineRow(id: "document", contentRevision: 0, nativeText: text, copyText: text,
            nativeStyle: .agent, title: "", metadata: "", expandableTurnId: nil, isExpanded: false, showsHeader: false)
        let card = AppKitChatTimelineRow(id: "functional-card", contentRevision: 0, nativeText: text, copyText: text,
            nativeStyle: .agent, title: "Event", metadata: "", expandableTurnId: nil, isExpanded: false, showsHeader: true)
        for typography in [ConversationTypography.classic, .codexReading] {
            // Plain replies reserve only the shared 4-point lane gutter.
            XCTAssertEqual(LegacyTimelineLayoutReference.shared.layout(for: document, columnWidth: 1600, typography: typography).cardWidth, 1596)
            XCTAssertEqual(LegacyTimelineLayoutReference.shared.layout(for: card, columnWidth: 1600, typography: typography).cardWidth, 480)
            XCTAssertEqual(LegacyTimelineLayoutReference.shared.layout(for: card, columnWidth: 320, typography: typography).cardWidth, 306)
        }
    }

    func testProcessingClockStartsAtExecutionAfterLongQueueWait() throws {
        let input = try item(["type": "userMessage", "presentationRole": NSNull(),
            "userMessageStatus": "processing", "turnStatus": "inProgress", "status": "running",
            "createdAt": "2026-11-22T04:21:03.893Z", "processStartedAt": "2026-11-22T04:57:58.578Z"])
        let step = try item(["id": "tool", "type": "commandExecution", "presentationRole": NSNull(),
            "turnStatus": "inProgress", "status": "running", "createdAt": "2026-11-22T04:58:09Z"])
        let now = try XCTUnwrap(ISO8601DateFormatter.corptieThreadItemDate(from: "2026-11-22T04:59:15Z"))
        for items in [[input], [input, step]] {
            let entries = ConversationReplyProgressProjection.entries(makeChatDisplayEntries(from: items))
            let process = try XCTUnwrap(entries.first(where: \.isProcessGroup))
            let row = builder().nativeAppKitRow(process, expandedTurnIds: [])
            XCTAssertEqual(row.processState, .running)
            XCTAssertEqual(row.processLayout, .elapsed)
            XCTAssertEqual(row.processStartedAt, ISO8601DateFormatter.corptieThreadItemDate(from: input.processStartedAt!))
            XCTAssertTrue(row.processSummaryText(now: now, advancing: true, languageCode: "en").contains("1m 16s"))
        }
    }

    func testCommentaryStopsPriorAnalysisWithoutReplacingTheRow() throws {
        let thought = try item(["id": "step", "type": "reasoning", "presentationRole": NSNull(),
                                "status": "inProgress", "turnStatus": "running"])
        let note = try item(["id": "note", "presentationRole": "commentary", "turnStatus": "running"])
        func row(_ items: [CodexThreadItem]) throws -> AppKitChatTimelineRow {
            let entries = ConversationReplyProgressProjection.entries(makeChatDisplayEntries(from: items))
            let group = try XCTUnwrap(entries.first { $0.processLayout == .tools })
            return builder().nativeAppKitRow(group, expandedTurnIds: ["run:step"])
        }
        let live = try row([thought])
        let history = try row([thought, note])
        XCTAssertEqual(live.id, history.id)
        XCTAssertTrue(history.isExpanded)
        XCTAssertNotEqual(live.contentRevision, history.contentRevision)
        XCTAssertEqual(live.processSummaryText(languageCode: "zh"), "正在分析")
        XCTAssertEqual(history.processSummaryText(languageCode: "zh"), "分析")
        XCTAssertEqual(history.processState, .running)
    }

    func testMergedProcessClockIgnoresClosedSegmentsUntilWholeReplyEnds() throws {
        let first = try item(["id": "first-tool", "type": "mcpToolCall", "turnStatus": "running",
            "createdAt": "2026-10-29T12:00:01Z", "processStartedAt": "2026-10-29T12:00:00Z",
            "processEndedAt": "2026-10-29T12:00:02Z"])
        let explanation = try item(["id": "explanation", "presentationRole": "commentary", "turnStatus": "running",
            "createdAt": "2026-10-29T12:00:03Z"])
        let last = try item(["id": "last-tool", "type": "mcpToolCall", "turnStatus": "running",
            "createdAt": "2026-10-29T12:00:04Z", "processStartedAt": "2026-10-29T12:00:04Z"])
        let entries: [ChatDisplayEntry] = [.init(kind: .process(turnId: "turn:one", items: [first])),
            .init(kind: .message(explanation)), .init(kind: .process(turnId: "turn:one:process-segment:1", items: [last]))]
        let projected = ConversationReplyProgressProjection.entries(entries)
        XCTAssertEqual(projected.map(\.id), ["process:turn:one", "process:run:first-tool", "message:explanation", "process:run:last-tool"])
        let running = builder().nativeAppKitRow(projected[0], expandedTurnIds: [])
        let toolRows = [projected[1], projected[3]].map { builder().nativeAppKitRow($0, expandedTurnIds: []) }
        XCTAssertTrue(toolRows.allSatisfy { $0.processStartedAt == nil && $0.processLayout == .tools })
        XCTAssertEqual(running.processState, .running)
        let start = try XCTUnwrap(running.processStartedAt)
        XCTAssertTrue(running.processSummaryText(now: start.addingTimeInterval(5), advancing: true, languageCode: "en").contains("Working for 5s"))
        XCTAssertTrue(running.processSummaryText(now: start.addingTimeInterval(6), advancing: true, languageCode: "en").contains("Working for 6s"))
        guard case .process(_, let source) = projected[1].kind else { return XCTFail("Missing aggregate") }
        XCTAssertEqual(source[0].processEndedAt, first.processEndedAt)
        let again = ConversationReplyProgressProjection.entries(projected)
        XCTAssertEqual(again[1].processReplyState, .running)
        for (status, expected) in [("completed", ConversationProcessState.completed), ("failed", .failed), ("interrupted", .cancelled)] {
            let final = ChatDisplayEntry(kind: .message(try item(["id": "final", "turnStatus": status,
                "createdAt": "2026-10-29T12:00:10Z"])))
            let ended = ConversationReplyProgressProjection.entries(entries + [final])
            let completed = builder().nativeAppKitRow(ended[0], expandedTurnIds: [])
            XCTAssertEqual(ConversationReplyProgressProjection.entries(ended)[0].processReplyState, expected)
            XCTAssertEqual(completed.processState, expected)
            XCTAssertNil(completed.processStartedAt)
            XCTAssertNotEqual(running.contentRevision, completed.contentRevision)
        }
    }

    func testLiveExplanationsStayBesideTheirCallsAndCompletionArchivesAll() throws {
        let oldText = String(repeating: "Earlier explanation in full.\n", count: 40)
        let old = try item(["id": "old", "text": oldText, "presentationRole": "commentary", "turnStatus": "running"])
        let latest = try item(["id": "latest", "text": "Latest explanation", "presentationRole": "commentary", "turnStatus": "running"])
        let tool = try item(["id": "tool", "type": "mcpToolCall", "presentationRole": NSNull(), "turnStatus": "running"])
        let original: [ChatDisplayEntry] = [.init(kind: .message(old)), .init(kind: .process(turnId: "turn:one", items: [tool])), .init(kind: .message(latest))]
        let projected = ConversationReplyProgressProjection.entries(original)
        XCTAssertEqual(projected.map(\.id), ["process:turn:one", "message:old", "process:run:tool", "message:latest"])
        let paragraph = builder().nativeAppKitRow(projected[1], expandedTurnIds: [])
        XCTAssertTrue(paragraph.isCommentary)
        XCTAssertEqual(paragraph.contentSurfaceRole, .assistant)
        XCTAssertTrue(paragraph.copyText.contains("Earlier explanation in full."))
        XCTAssertEqual(projected[1].messageItems.first?.text, oldText)
        let expanded = builder().nativeAppKitRow(projected[2], expandedTurnIds: ["run:tool"])
        XCTAssertTrue(expanded.isExpanded)
        XCTAssertEqual(expanded.processSteps.map(\.id), ["tool"])
        let again = ConversationReplyProgressProjection.entries(projected)
        XCTAssertEqual(again.map(\.id), projected.map(\.id))
        XCTAssertEqual(again[2].id, expanded.id)
        let final = ChatDisplayEntry(kind: .message(try item(["id": "final", "turnStatus": "completed"])))
        let completed = ConversationReplyProgressProjection.entries(original + [final])
        XCTAssertEqual(completed.count, 2)
        XCTAssertEqual(completed.last?.id, final.id)
        XCTAssertTrue(completed[0].processReplyCompleted)
        guard case .process(_, let archived) = completed[0].kind else { return XCTFail("Missing archive") }
        XCTAssertEqual(archived.map(\.id), ["old", "tool", "latest"])
        XCTAssertEqual(builder().nativeAppKitRow(completed[0], expandedTurnIds: []).processState, .completed)
        XCTAssertEqual(ConversationReplyProgressProjection.archivedProcess(forRowID: "message:latest", in: completed)?.id, completed[0].id)
        let single = ConversationReplyProgressProjection.entries([.init(kind: .message(latest))])
        XCTAssertEqual(single.map(\.id), ["process:commentary:latest", "message:latest"])
    }

    func testArchivedExplanationsDoNotHideQuestionsOrCreatePhantomHistoryWeight() throws {
        let first = try item(["id": "first", "presentationRole": "commentary", "turnStatus": "running"])
        let question = try item(["id": "question", "type": "userInput", "presentationRole": NSNull(), "turnId": "question:synthetic"])
        let next = try item(["id": "next", "presentationRole": "commentary", "turnStatus": "running"])
        let final = try item(["id": "final", "turnStatus": "completed"])
        let entries: [ChatDisplayEntry] = [first, question, next, final].map { .init(kind: .message($0)) }
        let cache = DetailDisplayCache(sessionId: "session", displayItems: [first, question, next, final],
            displayEntries: entries, totalDisplayEntryCount: 4, visibleMessageLimit: 100,
            signature: "source", sourceSignature: "source", restorationAnchorRowID: "message:first")
        let projected = cache.projectingReplyProgress()
        XCTAssertEqual(projected.displayEntries.count, 3)
        XCTAssertEqual(projected.displayEntries[1].id, "message:question")
        XCTAssertEqual(projected.displayEntries[2].id, "message:final")
        XCTAssertEqual(projected.totalDisplayEntryCount, projected.displayEntries.reduce(0) { $0 + $1.displayWeight })
        XCTAssertEqual(projected.restorationAnchorRowID, projected.displayEntries[0].id)
        XCTAssertEqual(projected.projectingReplyProgress().totalDisplayEntryCount, projected.totalDisplayEntryCount)
        let user = try item(["id": "user", "type": "userMessage", "presentationRole": NSNull()])
        let separated = ConversationReplyProgressProjection.entries([.init(kind: .message(first)), .init(kind: .message(user)), .init(kind: .message(next))])
        XCTAssertEqual(separated.map(\.id), ["process:commentary:first", "message:first", "message:user", "process:commentary:next", "message:next"])
    }

    func testSpecialReplyCardsKeepTheSameTypographyAndMeasurementsAcrossSkins() throws {
        for fields: [String: Any] in [
            ["id": "automation", "type": "automationEvent", "presentationRole": "automation"],
            ["id": "system", "presentationRole": "system_event"],
        ] {
            let model = builder().nativeAppKitRow(.init(kind: .message(try item(fields))), expandedTurnIds: [])
            XCTAssertEqual(model.contentSurfaceRole, .interaction)
            let classic = LegacyTimelineLayoutReference.shared.layout(for: model, columnWidth: 640, typography: .classic)
            let codex = LegacyTimelineLayoutReference.shared.layout(for: model, columnWidth: 640, typography: .codexReading)
            XCTAssertEqual(codex.typography, .classic)
            XCTAssertEqual(codex.rowHeight, classic.rowHeight)
            XCTAssertEqual(codex.cardWidth, classic.cardWidth)
            XCTAssertTrue(codex.attributedText === classic.attributedText)
        }
    }

    func testReplyIdentityCarriesProviderBrandingAsValues() throws {
        // Real provider identities must resolve to a bundled logo asset.
        XCTAssertEqual(ProviderBrandIcon.assetName(for: "codex-app-server", providers: []), "codex")
        XCTAssertEqual(ProviderBrandIcon.assetName(for: "claude-sdk", providers: []), "claude-code")

        let legacy = ConversationReplyIdentity(roleID: "agent:one", name: "Developer", avatarPath: nil)
        let codex = ConversationReplyIdentity(roleID: "agent:one", name: "Developer", avatarPath: nil,
            providerLabel: "Codex", providerIconAsset: "codex")
        let claude = ConversationReplyIdentity(roleID: "agent:one", name: "Developer", avatarPath: nil,
            providerLabel: "Claude Code", providerIconAsset: "claude-code")
        XCTAssertNil(legacy.providerLabel)
        XCTAssertNil(legacy.providerIconAsset)
        XCTAssertNotEqual(legacy, codex)
        // A provider switch must invalidate the cached header identity.
        XCTAssertNotEqual(codex, claude)

        var projection = builder()
        projection.replyIdentity = codex
        let entry = ChatDisplayEntry(kind: .message(try item(["id": "final"])))
        let rows = projection.applyingReplyIdentity(
            to: [projection.nativeAppKitRow(entry, expandedTurnIds: [])], entries: [entry])
        XCTAssertEqual(rows[0].replyIdentity, codex)
        projection.replyIdentity = claude
        let refreshed = projection.applyingReplyIdentity(to: rows, entries: [entry])
        XCTAssertEqual(refreshed[0].replyIdentity, claude)
    }

    func testAgentIdentityAppearsOncePerReplyAndSkipsSpecialMessages() throws {
        var projection = builder()
        let identity = ConversationReplyIdentity(roleID: "agent:one", name: "Developer", avatarPath: nil)
        projection.replyIdentity = identity
        let entries: [ChatDisplayEntry] = [
            .init(kind: .message(try item(["id": "u1", "type": "userMessage", "presentationRole": NSNull()]))),
            .init(kind: .message(try item(["id": "event", "type": "automationEvent", "presentationRole": "automation"]))),
            .init(kind: .process(turnId: "turn:one", items: [try item(["id": "tool", "type": "mcpToolCall", "presentationRole": NSNull()])])),
            .init(kind: .message(try item(["id": "comment", "presentationRole": "commentary"]))),
            .init(kind: .message(try item(["id": "system", "presentationRole": "system_event"]))),
            .init(kind: .message(try item(["id": "final"]))),
            .init(kind: .message(try item(["id": "u2", "turnId": "turn:two", "type": "userMessage", "presentationRole": NSNull()]))),
            .init(kind: .message(try item(["id": "reply2", "turnId": "turn:two"]))),
        ]
        let base = entries.map { projection.nativeAppKitRow($0, expandedTurnIds: []) }
        let rows = projection.applyingReplyIdentity(to: base, entries: entries)
        XCTAssertEqual(rows.indices.filter { rows[$0].replyIdentity != nil }, [2, 7])
        XCTAssertEqual(rows[2].replyIdentity, identity)
        XCTAssertEqual(rows.map(\.id), base.map(\.id))
        for index in [2, 7] {
            let original = LegacyTimelineLayoutReference.shared.layout(for: base[index], columnWidth: 640)
            let decorated = LegacyTimelineLayoutReference.shared.layout(for: rows[index], columnWidth: 640)
            XCTAssertEqual(decorated.rowHeight, original.rowHeight + ReplyIdentityLayout.topSpacing + ReplyIdentityLayout.headerHeight)
            XCTAssertEqual(decorated.cardHeight, original.cardHeight)
            XCTAssertEqual(decorated.cardWidth, original.cardWidth)
            XCTAssertTrue(decorated.attributedText === original.attributedText)
        }
        let expandedBase = entries.map { projection.nativeAppKitRow($0, expandedTurnIds: ["turn:one"]) }
        let expanded = projection.applyingReplyIdentity(to: expandedBase, entries: entries)
        XCTAssertEqual(expanded.indices.filter { expanded[$0].replyIdentity != nil }, [2, 7])
    }

    func testProseInsetsBelongToTheRowAcrossTurnBoundaries() throws {
        let projection = builder() // The layout relation must work without identity metadata.
        let process = ChatDisplayEntry(kind: .process(turnId: "turn:one", items: [try item([
            "id": "tool", "type": "mcpToolCall", "presentationRole": NSNull()
        ])]))
        let body = ChatDisplayEntry(kind: .message(try item(["id": "body"])))
        let nextTurn = ChatDisplayEntry(kind: .message(try item(["id": "next", "turnId": "turn:two"])))
        let entries = [process, body, nextTurn]
        let rows = projection.applyingReplyIdentity(to: entries.map {
            projection.nativeAppKitRow($0, expandedTurnIds: [])
        }, entries: entries)
        XCTAssertEqual(rows[1].contentTopInset, 2)
        XCTAssertEqual(rows[2].contentTopInset, rows[1].contentTopInset)
        let reused = projection.applyingReplyIdentity(to: [rows[1]], entries: [body])
        XCTAssertEqual(reused[0].contentTopInset, rows[1].contentTopInset)
        XCTAssertEqual(reused[0].contentRevision, rows[1].contentRevision)
    }

    func testReplyIdentityMovesToEarlierContentWhenHistoryIsPrepended() throws {
        var projection = builder()
        projection.replyIdentity = .init(roleID: "agent:one", name: "Developer", avatarPath: nil)
        let final = ChatDisplayEntry(kind: .message(try item(["id": "final"])))
        let earlier = ChatDisplayEntry(kind: .message(try item(["id": "earlier", "presentationRole": "commentary"])))
        let initial = projection.applyingReplyIdentity(to: [projection.nativeAppKitRow(final, expandedTurnIds: [])], entries: [final])
        let entries = [earlier, final]
        let rows = projection.applyingReplyIdentity(to: entries.map { projection.nativeAppKitRow($0, expandedTurnIds: []) }, entries: entries)
        XCTAssertNotNil(initial[0].replyIdentity)
        XCTAssertNotNil(rows[0].replyIdentity)
        XCTAssertNil(rows[1].replyIdentity)
        XCTAssertEqual(initial[0].id, rows[1].id)
        XCTAssertEqual(initial[0].contentRevision, rows[1].contentRevision)
        XCTAssertNotEqual(initial[0].replyIdentity, rows[1].replyIdentity)
    }

    func testReplyIdentitySurvivesStreamingTailReplacementAndReusedPrefix() throws {
        var projection = builder()
        projection.replyIdentity = .init(roleID: "agent:one", name: "Developer", avatarPath: nil)
        let first = ChatDisplayEntry(kind: .message(try item(["id": "first", "text": "Partial"])))
        let initial = projection.applyingReplyIdentity(to: [projection.nativeAppKitRow(first, expandedTurnIds: [])], entries: [first])
        let streamed = ChatDisplayEntry(kind: .message(try item(["id": "first", "text": "Complete answer"])))
        let rebuilt = projection.applyingReplyIdentity(to: [projection.nativeAppKitRow(streamed, expandedTurnIds: [])], entries: [streamed])
        XCTAssertEqual(rebuilt[0].replyIdentity, initial[0].replyIdentity)
        let final = ChatDisplayEntry(kind: .message(try item(["id": "final"])))
        let entries = [streamed, final]
        let appended = projection.applyingReplyIdentity(to: rebuilt + [projection.nativeAppKitRow(final, expandedTurnIds: [])], entries: entries)
        let repeated = projection.applyingReplyIdentity(to: appended, entries: entries)
        XCTAssertEqual(repeated.map(\.replyIdentity), [projection.replyIdentity, nil])
        XCTAssertEqual(repeated.map(\.contentRevision), appended.map(\.contentRevision))
        projection.replyIdentity = nil
        XCTAssertTrue(projection.applyingReplyIdentity(to: repeated, entries: entries).allSatisfy { $0.replyIdentity == nil })
    }

    func testCommentaryAndFinalRepliesKeepIdentityButUseDifferentCardRoles() throws {
        let commentary = builder().nativeAppKitRow(ChatDisplayEntry(kind: .message(try item([
            "presentationRole": "commentary"]))), expandedTurnIds: [])
        let final = builder().nativeAppKitRow(ChatDisplayEntry(kind: .message(try item())), expandedTurnIds: [])
        XCTAssertTrue(commentary.isCommentary)
        XCTAssertFalse(final.isCommentary)
        XCTAssertEqual(commentary.id, final.id)
        XCTAssertNotEqual(commentary.contentRevision, final.contentRevision)
        XCTAssertTrue(MacSharedMessageTextCard.supports(commentary))
        XCTAssertFalse(commentary.showsHeader)
    }

    func testStreamingLinkOnlyHidesItsUnfinishedDestination() throws {
        let source = "请看[详情](https://example.invalid/long/part"
        func reply(_ text: String, status: String = "inProgress") throws -> AppKitChatTimelineRow {
            let value = try item(["text": text, "turnStatus": "running", "status": status])
            return builder().nativeAppKitRow(.init(kind: .message(value)), expandedTurnIds: [])
        }
        let partial = try reply(source)
        XCTAssertEqual(partial.nativeText, "请看详情")
        XCTAssertEqual(partial.copyText, source)
        XCTAssertEqual(try reply(source + ")").nativeText, source + ")")
        for status in ["completed", "cancelled"] {
            let stopped = try reply(source, status: status)
            XCTAssertTrue(stopped.nativeText.contains("example.invalid/long/part"))
            XCTAssertEqual(stopped.copyText, source)
        }
        XCTAssertEqual(try reply(source).nativeText, partial.nativeText)
    }

    func testStreamingLinkFilterLeavesLiteralAndNonTrailingTextAlone() {
        let link = "[详情](https://example.invalid/path"
        for text in ["!" + link, "\\" + link, "`" + link, "```swift\n" + link, "~~~\n" + link,
                     link + "\n后续文字", "https://example.invalid/path", link + ")"] {
            XCTAssertEqual(ClickableMessageText.rewriteLinks(in: text, baseDirectory: nil, streaming: true),
                           ClickableMessageText.rewriteLinks(in: text, baseDirectory: nil), text)
        }
    }

    func testDesktopProjectionSplitsSyntheticOutboundCollaborationTurn() throws {
        let items = try [item(["id": "u", "type": "userMessage", "presentationRole": NSNull(), "turnStatus": "running"]),
            item(["id": "t1", "type": "mcpToolCall", "presentationRole": NSNull(), "turnStatus": "running"]),
            item(["id": "sent", "type": "userMessage", "presentationRole": "collaboration",
                  "turnId": "session-channel-message:sent", "collaborationDirection": "outbound",
                  "presentationText": "Status update", "collaborationChannelId": "channel:authorized",
                  "collaborationInitiatorSessionId": "logical:source", "collaborationRecipientSessionId": "logical:target",
                  "collaborationSourceProjectId": "project:source", "collaborationTargetProjectId": "project:target"]),
            item(["id": "t2", "type": "mcpToolCall", "presentationRole": NSNull(), "turnStatus": "running"])]
        let entries = ConversationTimeline.makeEntries(from: items)
        XCTAssertEqual(entries.map(\.id), ["message:u", "process:turn:one", "message:sent", "process:turn:one:process-segment:1"])
        let rows = entries.map { builder().nativeAppKitRow($0, expandedTurnIds: []) }
        XCTAssertTrue(rows[2].isCollaboration)
        XCTAssertEqual(rows[3].processState, .running)
        XCTAssertFalse(rows[2].isCommentary)
    }

    func testCollaborationCardsAcceptEverySessionKindAndOptionalProjectInBothSkins() throws {
        for direction in ["inbound", "outbound"] {
            for sourceKind in ["assistantChat", "projectChat", "worker"] {
                for targetKind in ["assistantChat", "projectChat", "worker"] {
                    let message = try item([
                        "id": "collaboration", "type": "userMessage", "presentationRole": "collaboration",
                        "text": "Authored collaboration message", "presentationText": NSNull(),
                        "collaborationDirection": direction, "collaborationChannelId": "channel:one",
                        "collaborationProcessingStatus": direction == "outbound" ? "sent" : "running",
                        "collaborationInitiatorSessionId": "logical:source", "collaborationInitiatorSessionTitle": "Source",
                        "collaborationRecipientSessionId": "logical:target", "collaborationRecipientSessionTitle": "Target",
                        "collaborationInitiatorSessionKind": sourceKind, "collaborationRecipientSessionKind": targetKind,
                        "collaborationSourceProjectId": sourceKind == "assistantChat" ? NSNull() : "project:source",
                        "collaborationTargetProjectId": targetKind == "assistantChat" ? NSNull() : "project:target"
                    ])
                    let row = builder().nativeAppKitRow(.init(kind: .message(message)), expandedTurnIds: [])
                    XCTAssertEqual(row.nativeStyle, .agent)
                    XCTAssertTrue(row.isCollaboration)
                    XCTAssertTrue(row.showsHeader)
                    XCTAssertEqual(row.contentSurfaceRole, .interaction)
                    XCTAssertNil(row.messageStatus, "Collaboration must not get the user status halo")
                    XCTAssertEqual(row.copyText, "Authored collaboration message")
                    XCTAssertFalse(MacSharedMessageTextCard.supports(row))
                    XCTAssertTrue(row.metadata.contains(L10n(direction == "inbound" ? "收到" : "发出")))
                    if direction == "outbound" {
                        XCTAssertTrue(row.metadata.contains(L10n("已发送")))
                        XCTAssertTrue(row.actions.isEmpty)
                    }
                    let route = try XCTUnwrap(row.collaborationRoute)
                    XCTAssertEqual(route.destinationKind, .existingSession)
                    if sourceKind == "assistantChat" { XCTAssertEqual(route.sourceProject, "Project · " + L10n("未关联项目")) }
                    if targetKind == "assistantChat" { XCTAssertEqual(route.targetProject, "Project · " + L10n("未关联项目")) }
                    for skin in ConversationSkin.allCases {
                        XCTAssertEqual(skin.surface(for: row.contentSurfaceRole), .legacy)
                        let layout = LegacyTimelineLayoutReference.shared.layout(for: row, columnWidth: 900,
                            typography: skin.typography(for: .assistant), skin: skin)
                        XCTAssertEqual(layout.typography, .classic)
                        XCTAssertLessThanOrEqual(layout.cardWidth, ChatBubbleWidthPolicy.functionalCardMaximumWidth)
                        XCTAssertFalse(layout.scrollsUserContent)
                    }
                }
            }
        }
    }

    func testNativeCollaborationSurfaceStaysDistinctAcrossSkinAndCellReuse() throws {
        _ = NSApplication.shared
        let cell = AppKitChatNativeTextCell(identifier: .init("collaboration-surface"))
        let user = builder().nativeAppKitRow(.init(kind: .message(try item([
            "id": "user", "type": "userMessage", "presentationRole": NSNull()]))), expandedTurnIds: [])
        let partial = builder().nativeAppKitRow(.init(kind: .message(try item([
            "id": "partial", "type": "userMessage", "presentationRole": "collaboration",
            "text": "Historic message", "presentationText": NSNull()]))), expandedTurnIds: [])
        var classicColor: CGColor?
        for skin in ConversationSkin.allCases {
            cell.updateAppearance(skin: skin)
            cell.setContent(user, availableWidth: 800, onToggleExpansion: { _ in })
            let surface = try XCTUnwrap(cell.subviews.compactMap { $0 as? NativeContentCardSurface }.first)
            let userColor = try XCTUnwrap(surface.layer?.backgroundColor)
            cell.setContent(partial, availableWidth: 800, onToggleExpansion: { _ in })
            let collaborationColor = try XCTUnwrap(surface.layer?.backgroundColor)
            XCTAssertNotEqual(collaborationColor, userColor)
            if let classicColor { XCTAssertEqual(collaborationColor, classicColor) }
            else { classicColor = collaborationColor }
            XCTAssertEqual(surface.layer?.borderWidth, 0)
            XCTAssertNil(partial.messageStatus)
        }
    }

    func testPartialCollaborationKeepsCardAndCannotInventConfirmationActions() throws {
        for role in ["collaboration", "collaboration_confirmation"] {
            for confirmationID: Any in [NSNull(), "", "   "] {
                let message = try item([
                    "type": "userMessage", "presentationRole": role, "status": "pending",
                    "collaborationAuthorizationKind": "session_channel",
                    "collaborationConfirmationId": confirmationID, "text": "Historic collaboration"
                ])
                let row = builder().nativeAppKitRow(.init(kind: .message(message)), expandedTurnIds: [])
                XCTAssertTrue(row.isCollaboration)
                XCTAssertEqual(row.nativeStyle, .agent)
                XCTAssertNil(row.collaborationRoute)
                XCTAssertTrue(row.actions.isEmpty)
                XCTAssertEqual(row.copyText, "Historic collaboration")
                XCTAssertFalse(row.nativeText.contains(L10n("确认后将创建新会话，并发送这条消息。")))
            }
        }
        let retired = try item(["type": "collaborationConfirmation", "presentationRole": "collaboration_confirmation",
            "collaborationAuthorizationKind": "session_channel", "collaborationRecipientSessionId": "session:target",
            "status": "pending", "collaborationConfirmationId": "confirmation:old"])
        let row = builder().nativeAppKitRow(.init(kind: .message(retired)), expandedTurnIds: [])
        XCTAssertTrue(row.actions.isEmpty)
        XCTAssertTrue(row.metadata.contains(L10n("未发送")))
        let pending = try item(["type": "userMessage", "presentationRole": "collaboration_confirmation",
            "status": "pending", "collaborationConfirmationId": "confirmation:one"])
        XCTAssertEqual(builder().nativeAppKitRow(.init(kind: .message(pending)), expandedTurnIds: []).actions.count, 2)
        let completed = try item(["type": "userMessage", "presentationRole": "collaboration_confirmation",
            "status": "confirmed", "collaborationConfirmationId": "confirmation:one"])
        XCTAssertTrue(builder().nativeAppKitRow(.init(kind: .message(completed)), expandedTurnIds: []).actions.isEmpty)
    }

    func testFixingCollaborationAppearancePreservesProcessAndFinalReplyOrder() throws {
        let items = try [item(["id": "user", "type": "userMessage", "presentationRole": NSNull()]),
            item(["id": "tool", "type": "mcpToolCall", "presentationRole": NSNull()]),
            item(["id": "collaboration", "type": "userMessage", "presentationRole": "collaboration",
                "turnId": "channel-message:one", "collaborationDirection": "outbound",
                "collaborationInitiatorSessionId": "logical:source", "collaborationRecipientSessionId": "logical:target"]),
            item(["id": "final", "presentationRole": "final_answer"])]
        let entries = ConversationReplyProgressProjection.entries(ConversationTimeline.makeEntries(from: items))
        XCTAssertEqual(entries.map(\.id), ["message:user", "process:turn:one", "message:collaboration", "message:final"])
        let rows = entries.map { builder().nativeAppKitRow($0, expandedTurnIds: []) }
        XCTAssertEqual(rows[0].nativeStyle, .user)
        XCTAssertTrue(rows[2].isCollaboration)
        XCTAssertFalse(rows[3].isCollaboration)
        XCTAssertEqual(rows.map(\.id), entries.map(\.id))
    }

    func testCollaborationBodyPreviewPreservesRouteCopyAndDisclosureAcrossDirections() throws {
        let body = String(repeating: "中文 👨‍👩‍👧‍👦 **literal** `code` https://example.com/path\n", count: 100) + "END_SENTINEL"
        for direction in ["inbound", "outbound"] {
            let entry = ChatDisplayEntry(kind: .message(try item([
                "id": "preview-\(direction)", "type": "userMessage", "presentationRole": "collaboration",
                "text": body, "collaborationDirection": direction,
                "collaborationInitiatorSessionId": "logical:source", "collaborationRecipientSessionId": "logical:target"
            ])))
            let collapsed = builder().nativeAppKitRow(entry, expandedTurnIds: [])
            let id = try XCTUnwrap(collapsed.expandableTurnId)
            XCTAssertTrue(id.hasPrefix("collaboration-body:"))
            XCTAssertLessThanOrEqual(collapsed.nativeText.count, 161)
            XCTAssertFalse(collapsed.nativeText.contains("END_SENTINEL"))
            XCTAssertTrue(collapsed.nativeText.contains("**literal**"))
            XCTAssertEqual(collapsed.copyText, body)
            XCTAssertNotNil(collapsed.collaborationRoute)
            let action = try XCTUnwrap(collapsed.actions.last)
            guard case .toggleMessageExpansion(let target) = action.kind else { return XCTFail("Missing disclosure") }
            XCTAssertEqual(target, id)
            let expanded = builder().nativeAppKitRow(entry, expandedTurnIds: [id])
            XCTAssertTrue(expanded.isExpanded)
            XCTAssertTrue(expanded.nativeText.contains("END_SENTINEL"))
            XCTAssertEqual(expanded.copyText, body)
            XCTAssertEqual(expanded.collaborationRoute, collapsed.collaborationRoute)
            XCTAssertNotEqual(expanded.contentRevision, collapsed.contentRevision)

            let cell = AppKitChatNativeTextCell(identifier: .init("collaboration-preview"))
            func bodyView(_ view: NSView) -> NativeTimelineTextView? {
                if let text = view as? NativeTimelineTextView,
                   text.identifier?.rawValue == "chat.timeline.body" { return text }
                return view.subviews.lazy.compactMap(bodyView).first
            }
            cell.setContent(collapsed, availableWidth: 320, onToggleExpansion: { _ in })
            let text = try XCTUnwrap(bodyView(cell))
            XCTAssertEqual(text.textContainer?.maximumNumberOfLines, 2)
            XCTAssertEqual(text.string, collapsed.nativeText, "Preview must stay plain text")
            cell.setContent(expanded, availableWidth: 320, onToggleExpansion: { _ in })
            XCTAssertEqual(text.textContainer?.maximumNumberOfLines, 0)
            cell.setContent(collapsed, availableWidth: 320, onToggleExpansion: { _ in })
            XCTAssertEqual(text.textContainer?.maximumNumberOfLines, 2)
        }
        let short = builder().nativeAppKitRow(.init(kind: .message(try item([
            "type": "userMessage", "presentationRole": "collaboration", "text": "简短消息"
        ]))), expandedTurnIds: [])
        XCTAssertNil(short.expandableTurnId)
        XCTAssertFalse(short.actions.contains { if case .toggleMessageExpansion = $0.kind { return true }; return false })
    }

    private func item(_ overrides: [String: Any] = [:]) throws -> CodexThreadItem {
        var fields: [String: Any] = [
            "id": "message:one", "turnId": "turn:one", "turnStatus": "completed",
            "type": "agentMessage", "title": "Agent", "text": "Answer",
            "status": "completed", "presentationRole": "final_answer"
        ]
        fields.merge(overrides) { _, new in new }
        return try JSONDecoder().decode(
            CodexThreadItem.self, from: JSONSerialization.data(withJSONObject: fields)
        )
    }

    private func builder(allowsFork: Bool = true, unavailableReason: String? = nil) -> ConversationNativeRowBuilder {
        ConversationNativeRowBuilder(
            sessionTitle: "Session", workingDirectory: nil, allowsFork: allowsFork,
            forkUnavailableReason: unavailableReason,
            imageURL: { _ in nil }
        )
    }

    func testReplyActionIconsKeepDisabledButtonsNeutral() {
        let button = ReplyActionIconButton()
        let event = NSEvent()
        button.mouseEntered(with: event)
        XCTAssertEqual(button.contentTintColor, .labelColor)
        button.mouseExited(with: event)
        XCTAssertEqual(button.contentTintColor, .secondaryLabelColor)
        button.isEnabled = false
        button.mouseEntered(with: event)
        XCTAssertEqual(button.contentTintColor, .secondaryLabelColor)
    }

    func testFinalReplyActionsAreOutsideContentAndRespectLifecycleAndCapabilities() throws {
        let final = builder().nativeAppKitRow(.init(kind: .message(try item([
            "createdAt": "2026-10-29T12:00:00Z"]))), expandedTurnIds: [])
        XCTAssertTrue(final.showsReplyActions)
        for overrides: [String: Any] in [["turnStatus": "running"], ["presentationRole": "commentary"],
            ["type": "userMessage"], ["type": "systemMessage"], ["messageOrigin": "scheduled_task"]] {
            XCTAssertFalse(builder().nativeAppKitRow(.init(kind: .message(try item(overrides))), expandedTurnIds: []).showsReplyActions)
        }
        var without = final
        without.showsReplyActions = false
        for typography in [ConversationTypography.classic, .codexReading] {
            let layout = LegacyTimelineLayoutReference.shared.layout(for: final, columnWidth: 900, typography: typography)
            let previous = LegacyTimelineLayoutReference.shared.layout(for: without, columnWidth: 900, typography: typography)
            XCTAssertEqual(layout.rowHeight - previous.rowHeight, 26)
            XCTAssertEqual(layout.cardHeight, previous.cardHeight)
            XCTAssertEqual(layout.cardWidth, previous.cardWidth)
            XCTAssertTrue(layout.attributedText === previous.attributedText)
        }
        _ = NSApplication.shared
        func button(_ view: NSView, _ suffix: String) -> NSButton? {
            if let result = view as? NSButton, result.identifier?.rawValue == "chat.timeline.reply-actions." + suffix { return result }
            return view.subviews.lazy.compactMap { button($0, suffix) }.first
        }
        for shared in [false, true] {
            var acted: String?
            let renderer: any AppKitChatRowRendering = shared
                ? AppKitSharedMessageTextCell(identifier: .init("shared-actions"))
                : AppKitChatNativeTextCell(identifier: .init("native-actions"))
            let cell = try XCTUnwrap(renderer as? NSView)
            let layout = LegacyTimelineLayoutReference.shared.layout(for: final, columnWidth: 900)
            cell.frame = .init(x: 0, y: 0, width: 900, height: layout.rowHeight)
            renderer.setContent(final, availableWidth: 900, baseDirectory: nil, onToggleExpansion: { _ in },
                onAction: { acted = $0.id })
            cell.layoutSubtreeIfNeeded()
            let copy = try XCTUnwrap(button(cell, "copy"))
            copy.performClick(nil)
            XCTAssertEqual(NSPasteboard.general.string(forType: .string), final.copyText)
            let clock = try XCTUnwrap(button(cell, "timestamp"))
            XCTAssertFalse(clock.isHiddenOrHasHiddenAncestor)
            XCTAssertEqual(clock.title, final.contextTimestamp)
            XCTAssertEqual(clock.imagePosition, .noImage)
            clock.performClick(nil)
            XCTAssertEqual(NSPasteboard.general.string(forType: .string), final.contextTimestamp)
            let fork = try XCTUnwrap(button(cell, "fork"))
            fork.performClick(nil)
            XCTAssertEqual(acted, "fork:" + (final.forkItemID ?? ""))
            let unavailable = builder(allowsFork: false, unavailableReason: "Unavailable")
                .nativeAppKitRow(.init(kind: .message(try item())), expandedTurnIds: [])
            renderer.setContent(unavailable, availableWidth: 900, baseDirectory: nil, onToggleExpansion: { _ in }, onAction: { _ in })
            cell.layoutSubtreeIfNeeded()
            let disabled = try XCTUnwrap(button(cell, "fork"))
            XCTAssertFalse(disabled.isEnabled)
            XCTAssertEqual(disabled.toolTip, "Unavailable")
            renderer.setContent(without, availableWidth: 900, baseDirectory: nil, onToggleExpansion: { _ in }, onAction: { _ in })
            cell.layoutSubtreeIfNeeded()
            XCTAssertTrue(button(cell, "copy")?.isHiddenOrHasHiddenAncestor ?? true)
        }
    }

    func testCompletedAnswerExplainsUnavailableForkWithoutMakingItActionable() throws {
        let row = builder(allowsFork: false, unavailableReason: "项目讨论不支持分叉")
            .nativeAppKitRow(ChatDisplayEntry(kind: .message(try item())), expandedTurnIds: [])
        XCTAssertNil(row.forkItemID)
        XCTAssertEqual(row.forkUnavailableReason, "项目讨论不支持分叉")
    }

    func testUserInputOptionsRenderInlineWithoutAnswerSheetAction() throws {
        let input: [String: Any] = [
            "schemaVersion": 1, "isBlocking": true,
            "questions": [["id": "route", "header": "Route", "question": "Choose route",
                "isOther": false, "isSecret": false,
                "options": [["label": "A", "description": "Fast"],
                    ["label": "B", "description": "Safe"]]]]
        ]
        let pending = ChatDisplayEntry(kind: .message(try item([
            "type": "userInput", "status": "pending", "userInput": input
        ])))
        let row = builder().nativeAppKitRow(pending, expandedTurnIds: [])
        XCTAssertTrue(row.actions.isEmpty)
        XCTAssertNotNil(row.userInput)
        XCTAssertEqual(row.id, "message:message:one")
        XCTAssertEqual(row.userInputItemID, "message:one")
        XCTAssertTrue(row.copyText.contains("Choose route"))
        XCTAssertTrue(row.copyText.contains("A — Fast"))
        XCTAssertTrue(MacSharedMessageTextCard.supports(row))
        let layout = LegacyTimelineLayoutReference.shared.layout(for: row, columnWidth: 600)
        XCTAssertGreaterThan(layout.rowHeight, 180)
        _ = NSApplication.shared
        let cell = AppKitSharedMessageTextCell(identifier: .init("user-input-copy"))
        cell.setContent(row, availableWidth: 600, onToggleExpansion: { _ in })
        XCTAssertNotNil(cell.menu?.items.first { $0.identifier?.rawValue == "chat.timeline.context.copy" })
        cell.copyRepresentedMessage()
        XCTAssertEqual(NSPasteboard.general.string(forType: .string), row.copyText)

        let submitted = ChatDisplayEntry(kind: .message(try item([
            "type": "userInput", "status": "submitted", "userInput": input.merging(
                ["selectedOptions": ["route": ["B"]]]) { _, new in new }
        ])))
        let completedRow = builder().nativeAppKitRow(submitted, expandedTurnIds: [])
        XCTAssertEqual(completedRow.userInput?.selectedOptions?["route"], ["B"])
        XCTAssertNotEqual(row.contentRevision, completedRow.contentRevision)
    }

    func testQuestionRowHeightMatchesRenderedFormWithoutTrailingBlankSpace() throws {
        _ = NSApplication.shared
        for status in ["pending", "submitted", "cancelled"] {
            for width: CGFloat in [320, 900] {
                let input: [String: Any] = ["schemaVersion": 1, "isBlocking": true, "canCancel": true,
                    "selectedOptions": ["route": ["A"]], "submittedAnswers": ["route": ["A"]],
                    "questions": [["id": "route", "header": "Route", "question": "Choose how to proceed",
                        "isOther": true, "isSecret": false, "options": [
                            ["label": "A", "description": "A short description"],
                            ["label": "B", "description": String(repeating: "Long wrapped description. ", count: 8)]]]]]
                let row = builder().nativeAppKitRow(.init(kind: .message(try item([
                    "type": "userInput", "status": status, "userInput": input]))), expandedTurnIds: [])
                for skin in ConversationSkin.allCases {
                    let layout = LegacyTimelineLayoutReference.shared.layout(for: row, columnWidth: width,
                        typography: skin.typography(for: .assistant))
                    let host = NSHostingView(rootView: MacSharedMessageTextCard(skin: skin, row: row, layout: layout)
                        .frame(width: width).fixedSize(horizontal: false, vertical: true))
                    host.frame = .init(x: 0, y: 0, width: width, height: layout.rowHeight)
                    host.layoutSubtreeIfNeeded()
                    XCTAssertEqual(layout.rowHeight, ceil(host.fittingSize.height), accuracy: 1,
                        "Question row reserves unused space: status=\(status), width=\(width), skin=\(skin)")
                    XCTAssertEqual(layout.rowHeight, layout.cardHeight + 2 * layout.typography.rowInset)
                    XCTAssertEqual(LegacyTimelineLayoutReference.shared.layout(for: row, columnWidth: width,
                        typography: skin.typography(for: .assistant)).rowHeight, layout.rowHeight)
                }
            }
        }
    }

    func testSubmittedTextAnswerExpandsCardInsteadOfBeingClipped() throws {
        let longAnswer = String(repeating: "This is a complete answer. ", count: 35)
        let question: [String: Any] = [
            "id": "answer", "header": "", "question": "Explain your choice",
            "isOther": false, "isSecret": true, "options": NSNull()
        ]
        let base: [String: Any] = ["schemaVersion": 1, "isBlocking": true, "questions": [question]]
        let short = builder().nativeAppKitRow(ChatDisplayEntry(kind: .message(try item([
            "type": "userInput", "status": "submitted", "userInput": base.merging(
                ["submittedAnswers": ["answer": ["Short"]]]) { _, new in new }
        ]))), expandedTurnIds: [])
        let long = builder().nativeAppKitRow(ChatDisplayEntry(kind: .message(try item([
            "type": "userInput", "status": "submitted", "userInput": base.merging(
                ["submittedAnswers": ["answer": [longAnswer]]]) { _, new in new }
        ]))), expandedTurnIds: [])
        XCTAssertNotEqual(short.contentRevision, long.contentRevision)
        XCTAssertGreaterThan(LegacyTimelineLayoutReference.shared.layout(for: long, columnWidth: 500).rowHeight,
                             LegacyTimelineLayoutReference.shared.layout(for: short, columnWidth: 500).rowHeight)
    }

    func testFinalAnswerForkAvailabilityChangesRevisionWithoutChangingIdentity() throws {
        let entry = ChatDisplayEntry(kind: .message(try item()))
        let enabled = builder()
        let disabled = builder(allowsFork: false)
        let first = enabled.nativeAppKitRow(entry, expandedTurnIds: [])
        let second = disabled.nativeAppKitRow(entry, expandedTurnIds: [])
        XCTAssertEqual(first.id, second.id)
        XCTAssertEqual(first.forkItemID, "message:one")
        XCTAssertNil(second.forkItemID)
        XCTAssertNotEqual(first.contentRevision, second.contentRevision)
        XCTAssertEqual(first.copyText, "Answer")
    }

    func testUnfinishedAnswerDoesNotOfferFork() throws {
        let entry = ChatDisplayEntry(kind: .message(try item(["turnStatus": "inProgress"])))
        XCTAssertNil(builder().forkItemID(for: entry))
    }

    func testProcessExpansionUsesTheSameRowAndDoesNotExposeRawMetadata() throws {
        let entry = ChatDisplayEntry(kind: .process(turnId: "turn:one", items: [
            try item(["type": "commandExecution", "text": "Inspect project", "presentationRole": "commentary"])
        ]))
        let projection = builder()
        let collapsed = projection.nativeAppKitRow(entry, expandedTurnIds: [])
        let expanded = projection.nativeAppKitRow(entry, expandedTurnIds: ["turn:one"])
        XCTAssertEqual(collapsed.id, expanded.id)
        XCTAssertFalse(collapsed.isExpanded)
        XCTAssertTrue(expanded.isExpanded)
        XCTAssertEqual(collapsed.copyText, "")
        XCTAssertEqual(collapsed.rawStatusText, "")
        XCTAssertEqual(expanded.rawStatusText, "")
        XCTAssertNotEqual(collapsed.contentRevision, expanded.contentRevision)
    }

    func testCompactionHasNoDisclosureEvenWithRestoredExpansion() throws {
        let json = #"{"id":"c","turnId":"t","turnStatus":"running","type":"contextCompaction","status":"completed","text":"","durationMs":32812}"#
        let item = CodexThreadItem(syncMessage: try JSONDecoder().decode(ClientMessage.self, from: Data(json.utf8)))
        let entry = ChatDisplayEntry(kind: .process(turnId: "t", items: [item]), processReplyState: .running, processLayout: .tools)
        let row = builder().nativeAppKitRow(entry, expandedTurnIds: [entry.processDisclosureID()])
        XCTAssertNil(row.expandableTurnId)
        XCTAssertFalse(row.isExpanded)
        XCTAssertTrue(MacSharedMessageTextCard.supportsProcess(row))
        XCTAssertEqual(row.processSteps.first?.durationMs, 32812)
        XCTAssertEqual(row.processSummaryText(languageCode: "zh"), "上下文压缩")
    }

    func testEmptyProcessHasNoDisclosureEvenWithRestoredExpansion() {
        for state in [ConversationProcessState.running, .failed] {
            let entry = ChatDisplayEntry(kind: .process(turnId: "turn:one", items: []), processReplyState: state)
            let row = builder().nativeAppKitRow(entry, expandedTurnIds: [entry.processDisclosureID()])
            XCTAssertNil(row.expandableTurnId)
            XCTAssertFalse(row.isExpanded)
            XCTAssertNil(row.processCurrentStepTitle)
            XCTAssertTrue(MacSharedMessageTextCard.supportsProcess(row))
        }
    }

    func testFailedReplyWithoutStepsCanOpenItsRecordedReason() {
        let reason = "The provider did not confirm the Session Tool schema."
        let entry = ChatDisplayEntry(kind: .process(turnId: "turn:failed", items: []),
            processReplyState: .failed, processFailureDetail: reason)
        let projection = builder()
        let collapsed = projection.nativeAppKitRow(entry, expandedTurnIds: [])
        XCTAssertEqual(collapsed.expandableTurnId, entry.processDisclosureID())
        XCTAssertEqual(collapsed.processFailureDetail, reason)
        XCTAssertNil(collapsed.processCurrentStepTitle)
        XCTAssertFalse(collapsed.isExpanded)
        XCTAssertTrue(MacSharedMessageTextCard.supportsProcess(collapsed))

        let expanded = projection.nativeAppKitRow(entry, expandedTurnIds: [entry.processDisclosureID()])
        XCTAssertTrue(expanded.isExpanded)
        XCTAssertEqual(expanded.nativeText, reason)
        XCTAssertEqual(expanded.copyText, reason)
    }

    func testStableProcessDisclosureInvalidatesExpansionAndChangedEarlierStep() throws {
        func entry(_ text: String) throws -> ChatDisplayEntry {
            .init(kind: .process(turnId: "provider-turn", items: [
                try item(["id": "first-step", "type": "commandExecution", "text": text]),
                try item(["id": "last-step", "type": "commandExecution", "text": "Unchanged last step"])
            ]), processRowIdentity: "input:stable")
        }
        let projection = builder(), original = try entry("Earlier output")
        let collapsed = projection.nativeAppKitRow(original, expandedTurnIds: [])
        let expanded = projection.nativeAppKitRow(original, expandedTurnIds: [original.processDisclosureID()])
        let updated = projection.nativeAppKitRow(try entry("Updated earlier output"),
            expandedTurnIds: [original.processDisclosureID()])
        XCTAssertEqual(collapsed.id, expanded.id)
        XCTAssertEqual(expanded.expandableTurnId, "input:stable")
        XCTAssertTrue(expanded.isExpanded)
        XCTAssertNotEqual(collapsed.contentRevision, expanded.contentRevision)
        XCTAssertNotEqual(expanded.contentRevision, updated.contentRevision)
        XCTAssertEqual(collapsed.contentRevision,
            projection.nativeAppKitRow(original, expandedTurnIds: ["unrelated-process"]).contentRevision)
    }

    func testPendingApprovalUsesAllDeclaredOptionsAndKeepsIdentityOnExpiry() throws {
        let longLabel = "Yes, and don't ask again for " + String(repeating: "this long path/", count: 18)
        let options = [["id": "once", "label": "Yes", "role": "approve"],
                       ["id": "persist", "label": longLabel, "role": "approve_always"],
                       ["id": "deny", "label": "No, and tell Codex what to do differently", "role": "deny"]]
        let projection = builder()
        func row(_ status: String) throws -> AppKitChatTimelineRow {
            let entry = ChatDisplayEntry(kind: .message(try item([
                "type": "choice", "status": status, "presentationRole": "", "options": options
            ])))
            return projection.nativeAppKitRow(entry, expandedTurnIds: [])
        }
        let first = try row("pending")
        let second = try row("expired")
        let approval = try XCTUnwrap(first.approval)
        XCTAssertEqual(first.id, second.id)
        XCTAssertTrue(first.isPendingInteraction)
        XCTAssertTrue(first.actions.isEmpty)
        XCTAssertTrue(MacSharedMessageTextCard.supports(first))
        XCTAssertNil(AppKitSharedMessageTextCell.bodyRequest(for: first, skin: .codexFlat))
        XCTAssertEqual(approval.itemID, "message:one")
        XCTAssertEqual(approval.options.map(\.id), ["once", "persist", "deny"])
        XCTAssertEqual(approval.options[1].label, longLabel)
        XCTAssertEqual(second.approval?.status, "expired")
        XCTAssertFalse(second.isPendingInteraction)
        XCTAssertTrue(second.actions.isEmpty)
        _ = NSApplication.shared
        let view = ConversationInlineApproval(title: "Approval", text: "Read file", status: "pending",
                                              options: approval.options) { _ in XCTFail("Unexpected submission") }
        let narrow = NSHostingView(rootView: view.frame(width: 260))
        let wide = NSHostingView(rootView: view.frame(width: 650))
        XCTAssertGreaterThan(narrow.fittingSize.height, wide.fittingSize.height)
    }

    func testApprovalWithoutOptionsCannotCreateSyntheticActions() throws {
        let entry = ChatDisplayEntry(kind: .message(try item([
            "type": "choice", "status": "pending", "presentationRole": ""
        ])))
        let row = builder().nativeAppKitRow(entry, expandedTurnIds: [])
        XCTAssertEqual(row.approval?.options.count, 0)
        XCTAssertTrue(row.actions.isEmpty)
    }
}
