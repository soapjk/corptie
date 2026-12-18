import AppKit
import CorptieClientCore
import CorptieConversation
import SwiftUI
import XCTest
@testable import CorptieMac

/// Production components in an isolated SDK-owned table. The app's table is
/// deliberately unchanged until the remaining migration gates have passed.
@MainActor
final class SDKProductionCardTests: XCTestCase {
    func testProductionProseIdentityActionsAndSelectionUseSDKHeight() async throws {
        for skin in ConversationSkin.allCases {
            var row = message(String(repeating: "A **paragraph** with 中文 and a [link](https://example.com), followed by a long visible explanation that must wrap differently when the actual message column becomes narrow.\n\n", count: 12))
            row.replyIdentity = .init(roleID: "role", name: "Agent", avatarPath: nil)
            row.showsReplyActions = true
            row.forkItemID = "reply"
            let harness = ProductionSDKHarness(row: row, skin: skin)
            defer { harness.window.contentView = nil }
            await harness.settle()
            let wide = harness.height
            let text = try XCTUnwrap(harness.descendants.compactMap { $0 as? NativeTimelineTextView }.first)
            text.setSelectedRange(.init(location: 2, length: 5))
            XCTAssertNotNil(harness.descendants.compactMap { $0 as? ReplyActionBar }.first)
            XCTAssertTrue(harness.cell.menu?.items.contains { $0.identifier?.rawValue == "chat.timeline.context.fork" } == true)
            await harness.resize(width: 340)
            XCTAssertGreaterThan(harness.height, wide)
            XCTAssertTrue(harness.descendants.contains { $0 === text })
            XCTAssertEqual(text.selectedRange(), NSRange(location: 2, length: 5))
            let content = NativeTimelineLayoutCache.shared.intrinsicContent(for: row, columnWidth: 340, skin: skin)
            XCTAssertEqual(content.rowHeight, 0)
            XCTAssertEqual(content.cardHeight, 0, "No parallel exact card-height truth")
            XCTAssertEqual(content.textHeight, 0)
            XCTAssertGreaterThan(content.attributedText.length, 0)
        }
    }

    private func receiptImage<Content: View>(_ name: String, width: CGFloat, scheme: ColorScheme,
                                             @ViewBuilder content: () -> Content) throws -> CGImage {
        let renderer = ImageRenderer(content: content()
            .frame(width: width).background(scheme == .light ? Color.white : Color.black)
            .environment(\.locale, Locale(identifier: "zh-Hans"))
            .environment(\.colorScheme, scheme))
        renderer.scale = 2
        let image = try XCTUnwrap(renderer.cgImage)
        XCTAssertEqual(image.width, Int(width * renderer.scale))
        if let directory = ProcessInfo.processInfo.environment["CORPTIE_RECEIPT_SNAPSHOT_DIRECTORY"] {
            let url = URL(fileURLWithPath: directory).appendingPathComponent("\(name).png")
            let bitmap = NSBitmapImageRep(cgImage: image)
            try XCTUnwrap(bitmap.representation(using: .png, properties: [:])).write(to: url)
        }
        return image
    }

    func testAutomationGroupUsesOneCompactRowAndExposesFailuresAtNarrowWidths() async throws {
        _ = NSApplication.shared
        let builder = ConversationNativeRowBuilder(sessionTitle: "Test", workingDirectory: nil, allowsFork: false,
                                                   forkUnavailableReason: nil, imageURL: { _ in nil })
        func make(_ count: Int, failures: Int = 0) throws -> AppKitChatTimelineRow {
            let entries: [ChatDisplayEntry] = try (0..<count).map { index in
                let status = index >= count - failures ? "failed" : "running"
                let fields: [String: Any] = ["id": "id\(index)", "type": "automationEvent", "text": "",
                    "automationId": "job\(index)", "automationName": "自动化验证",
                    "automationRunStatus": status, "automationRunId": "run\(index)",
                    "automationEventType": "ScheduledSessionRunStarted"]
                let data = try JSONSerialization.data(withJSONObject: fields)
                let message = try JSONDecoder().decode(ClientMessage.self, from: data)
                return ChatDisplayEntry(kind: .message(CodexThreadItem(syncMessage: message)))
            }
            let projected = ConversationAutomationGroup.grouping(entries)
            XCTAssertEqual(projected.count, 1)
            return builder.nativeAppKitRow(try XCTUnwrap(projected.first), expandedTurnIds: [])
        }
        let short = try make(3), large = try make(1_000), failed = try make(3, failures: 1)
        let widespread = try make(100, failures: 100)
        let summary = try XCTUnwrap(short.automationDisclosure?.control)
        let alert = try XCTUnwrap(failed.automationDisclosure?.control)
        let alerts = try XCTUnwrap(widespread.automationDisclosure?.control)
        for scheme in [ColorScheme.light, .dark] {
            let compact = try receiptImage("group-\(scheme)", width: 360, scheme: scheme) {
                ConversationAutomationDisclosure(row: summary, laneWidth: 360, toggle: {})
            }
            XCTAssertGreaterThan(compact.height, 36)
            XCTAssertLessThanOrEqual(compact.height, 76)
            let error = try receiptImage("group-alert-\(scheme)", width: 245, scheme: scheme) {
                ConversationAutomationDisclosure(row: alert, laneWidth: 245, toggle: {})
                    .environment(\.dynamicTypeSize, .accessibility2)
            }
            XCTAssertGreaterThan(error.height, compact.height)
            let many = try receiptImage("group-many-alerts-\(scheme)", width: 245, scheme: scheme) {
                ConversationAutomationDisclosure(row: alerts, laneWidth: 245, toggle: {})
            }
            XCTAssertGreaterThan(many.height, compact.height)
            XCTAssertLessThan(many.height, 320)
        }
        let harness = ProductionSDKHarness(row: short, skin: .codexFlat)
        defer { harness.window.contentView = nil }
        await harness.settle()
        let height = harness.height
        XCTAssertGreaterThan(height, 20)
        XCTAssertLessThan(height, 65)
        await harness.replace(large)
        XCTAssertEqual(harness.height, height, accuracy: 2)
        XCTAssertEqual(large.automationDisclosure?.children.count, 0)
        await harness.replace(failed)
        XCTAssertGreaterThan(harness.height, height)
    }

    func testCompactAutomationReceiptsKeepQueueAndPolicyOffTheSummary() throws {
        _ = NSApplication.shared
        let created = "2026-12-15T13:12:04Z"
        let queued = "2026-12-15T13:26:12Z"
        let now = try XCTUnwrap(ConversationTimestampText.date(from: queued))
        func card(_ status: String? = nil, policy: Bool = true) throws -> ConversationAutomationReceipt.Presentation {
            var plan: [String: Any] = [
                "triggerType": "processExit", "timezone": "Asia/Shanghai", "createdAt": created, "runAt": created,
                "message": "桌面缩放优化的首轮离线验证已退出。请读取验证结果，检查是否仍有回归。",
                "original": "{}"
            ]
            if policy {
                plan["misfire"] = "fireOnce"
                plan["maxRetries"] = 5
                plan["timeoutSeconds"] = 3600
            }
            var object: [String: Any] = ["schemaVersion": 1, "revision": "sample", "plan": plan]
            if let status {
                var run: [String: Any] = ["status": status, "scheduledFor": queued, "queuedAt": queued,
                                           "attemptCount": 1, "original": "{}"]
                if status == "failed" { run["errorMessage"] = String(repeating: "等待进程退出超时。\n", count: 500) }
                object["execution"] = run
            }
            let data = try JSONSerialization.data(withJSONObject: object)
            let receipt = try JSONDecoder().decode(ConversationAutomationReceipt.self, from: data)
            return receipt.presentation(title: "缩放回归验证结果", words: .init(languageCode: "zh-Hans"),
                                        processInterval: 5, now: now)
        }
        let creation = try card(), queue = try card("queued"), bare = try card(policy: false), failure = try card("failed")
        let width = ConversationAutomationReceiptCard.maximumWidth
        let normal = try receiptImage("created", width: width, scheme: .light) {
            ConversationAutomationReceiptCard(creation)
        }
        XCTAssertGreaterThan(normal.height, 110)
        XCTAssertLessThan(normal.height, 190, "A common receipt fits within 95 pt at 2x")
        let withoutPolicy = try receiptImage("without-policy", width: width, scheme: .light) {
            ConversationAutomationReceiptCard(bare)
        }
        XCTAssertEqual(normal.height, withoutPolicy.height)
        let pair = try receiptImage("automation-receipts", width: width + 24, scheme: .light) {
            VStack(spacing: 6) {
                ConversationAutomationReceiptCard(creation)
                ConversationAutomationReceiptCard(queue)
            }.padding(12)
        }
        XCTAssertEqual(pair.height, 2 * normal.height + 60, accuracy: 3)
        let opened = try receiptImage("details", width: width, scheme: .light) {
            ConversationAutomationReceiptCard(queue, messageExpanded: .constant(true))
        }
        XCTAssertGreaterThan(opened.height, normal.height)
        let error = try receiptImage("failed", width: 280, scheme: .dark) {
            ConversationAutomationReceiptCard(failure)
        }
        XCTAssertGreaterThan(error.height, normal.height)
        XCTAssertLessThan(error.height, 320, "Failure previews must not measure the full diagnostic")
        let accessible = try receiptImage("accessible", width: 280, scheme: .dark) {
            ConversationAutomationReceiptCard(queue).environment(\.dynamicTypeSize, .accessibility2)
        }
        XCTAssertGreaterThan(accessible.height, normal.height)
    }

    func testProductionAutomationReceiptIsVisibleAndBoundsLongLiteralContent() async throws {
        func makeRow(_ lines: Int, diagnosticLines: Int = 1, expanded: Bool = false) throws -> AppKitChatTimelineRow {
            let plan: [String: Any] = [
                "triggerType": "condition", "conditionKind": "verificationMarker", "timezone": "Asia/Shanghai",
                "createdAt": "2026-12-13T14:47:50.353Z", "expiresAt": "2026-12-13T15:22:50.353Z",
                "misfire": "fireOnce", "maxRetries": 5, "timeoutSeconds": 3600,
                "message": Array(repeating: "读取本次验证结果，结合已采集的调用栈继续分析。如果该批次已经处理，请勿重复运行或汇报。",
                                 count: lines).joined(separator: "\n"),
                "original": String(repeating: "internal diagnostics\n", count: diagnosticLines)
            ]
            let data = try JSONSerialization.data(withJSONObject: [
                "schemaVersion": 1, "revision": "r\(lines)", "plan": plan
            ] as [String: Any])
            let receipt = try JSONDecoder().decode(ConversationAutomationReceipt.self, from: data)
            let now = try XCTUnwrap(ConversationTimestampText.date(from: "2026-12-14T00:00:00Z"))
            let card = receipt.presentation(title: "新建页缩放对照验证完成后分析",
                words: ConversationEventText(languageCode: "zh-Hans"), conditionInterval: 8, now: now)
            var row = AppKitChatTimelineRow(id: "receipt", contentRevision: lines + diagnosticLines + (expanded ? 1 : 0),
                nativeText: "", copyText: card.copyText, nativeStyle: .agent, title: card.title, metadata: card.status,
                expandableTurnId: "trigger", isExpanded: expanded, showsHeader: true)
            row.scheduledTrigger = .init(text: "", isExpanded: expanded, expansionID: "trigger", receipt: card)
            return row
        }
        _ = NSApplication.shared
        let row = try makeRow(1)
        let card = try XCTUnwrap(row.scheduledTrigger?.receipt)
        XCTAssertEqual(card.schedule?.label, "触发条件")
        XCTAssertEqual(card.schedule?.value, "检测到验证完成标记")
        XCTAssertEqual(card.schedule?.note, "每 8 秒检查")
        let maximum = ConversationAutomationReceiptCard.maximumWidth
        XCTAssertEqual(ChatBubbleWidthPolicy.cardWidth(for: row, availableWidth: 900), maximum)
        for (width, scheme) in [(maximum, ColorScheme.light), (CGFloat(280), ColorScheme.dark)] {
            let image = try receiptImage("receipt-\(Int(width))", width: width, scheme: scheme) {
                ConversationAutomationReceiptCard(card)
            }
            XCTAssertGreaterThan(image.height, 160)
            XCTAssertLessThan(image.height, 320)
        }
        for skin in ConversationSkin.allCases {
            let harness = ProductionSDKHarness(row: row, skin: skin)
            defer { harness.window.contentView = nil }
            await harness.settle()
            let short = harness.height
            XCTAssertGreaterThan(short, 80)
            XCTAssertLessThan(short, 150)
            try await harness.replace(makeRow(1, diagnosticLines: 1000))
            XCTAssertEqual(harness.height, short, accuracy: 2)
            let hostUpdates = harness.cell.hostUpdateCount
            await harness.resize(width: 230)
            XCTAssertGreaterThan(harness.height, short)
            await harness.resize(width: 620)
            XCTAssertEqual(harness.height, short, accuracy: 2)
            XCTAssertEqual(harness.cell.hostUpdateCount, hostUpdates)
            try await harness.replace(makeRow(100))
            XCTAssertEqual(harness.height, short, accuracy: 2, "Collapsed rows never measure the whole message")
            try await harness.replace(makeRow(1, expanded: true))
            let disclosed = harness.height
            XCTAssertGreaterThan(disclosed, short)
            try await harness.replace(makeRow(100, expanded: true))
            let long = harness.height
            XCTAssertGreaterThan(long, disclosed)
            XCTAssertLessThanOrEqual(long, disclosed + MessageCardMetrics.maximumUserCardHeight)
            try await harness.replace(makeRow(1000, expanded: true))
            XCTAssertEqual(harness.height, long, accuracy: 2)
            try await harness.replace(makeRow(1000))
            XCTAssertEqual(harness.height, short, accuracy: 2)
        }
    }

    func testProductionScheduledTriggerAndProcessExpandNaturally() async throws {
        for skin in ConversationSkin.allCases {
            var row = message("事件类型：创建\n创建时间：2026-11-05\n执行计划：每天\n过期时间：未设置")
            let trigger = String(repeating: "Long trigger message 中文 content that wraps naturally.\n", count: 15)
            row.scheduledTrigger = .init(text: trigger, isExpanded: false, expansionID: "trigger")
            let harness = ProductionSDKHarness(row: row, skin: skin)
            defer { harness.window.contentView = nil }
            await harness.settle()
            let preview = harness.height
            row.scheduledTrigger = .init(text: trigger, isExpanded: true, expansionID: "trigger")
            row.contentRevision += 1
            await harness.replace(row)
            XCTAssertGreaterThan(harness.height, preview + 100)

            let process = AppKitChatTimelineRow(id: "process", contentRevision: 0,
                nativeText: String(repeating: "Execution detail that wraps with the window.\n", count: 12),
                rawStatusText: "Raw diagnostic state", copyText: "detail", nativeStyle: .process,
                title: "Process", metadata: "", expandableTurnId: "turn", isExpanded: true,
                processCount: 3, processStartedAt: Date(), processState: .running, showsHeader: false)
            await harness.replace(process)
            let expanded = harness.height
            let hostUpdates = harness.cell.hostUpdateCount
            for second in 0..<100 { harness.cell.refreshProcessElapsed(now: Date().addingTimeInterval(Double(second))) }
            XCTAssertEqual(harness.cell.hostUpdateCount, hostUpdates)
            var collapsed = process; collapsed.isExpanded = false; collapsed.contentRevision += 1
            await harness.replace(collapsed)
            XCTAssertLessThan(harness.height, expanded)
            XCTAssertGreaterThan(harness.height, 20)
        }
    }

    func testCollapsedProcessSummaryFitsLiveMinutesAndHoursInAvailableColumn() async throws {
        for language in ["zh-Hans", "en"] {
            let start = Date()
            var row = AppKitChatTimelineRow(id: "live-summary-\(language)", contentRevision: 0,
                nativeText: "", copyText: "", nativeStyle: .process, title: "", metadata: "",
                expandableTurnId: "turn", isExpanded: false, processCount: 1, processStartedAt: start,
                processState: .running,
                processCurrentStepTitle: language == "en" ? "Waiting for model" : "等待模型响应", showsHeader: false)
            row.processLanguageCode = language
            let harness = ProductionSDKHarness(row: row, skin: .codexFlat)
            defer { harness.window.contentView = nil }
            await harness.settle()
            let host = try XCTUnwrap(harness.cell.subviews.compactMap { $0 as? NSHostingView<MacSharedMessageTextCard> }.first)
            XCTAssertTrue(host.window === harness.window)
            let singleLineHeight = harness.height
            let contentHeight = host.intrinsicContentSize.height
            XCTAssertGreaterThan(singleLineHeight, 0)
            XCTAssertGreaterThan(contentHeight, 0)
            let hostUpdates = harness.cell.hostUpdateCount
            let configurations = harness.cell.contentConfigurationCount
            for (seconds, chinese, english) in [(5, "处理中 5秒 · 1 步", "Working for 5s · 1 step"),
                                                (142, "处理中 2分钟 22秒 · 1 步", "Working for 2m 22s · 1 step"),
                                                (3_722, "处理中 1小时 2分钟 2秒 · 1 步", "Working for 1h 2m 2s · 1 step")] {
                harness.cell.refreshProcessElapsed(now: start.addingTimeInterval(Double(seconds)))
                await harness.settle()
                let expected = language == "en" ? english : chinese
                XCTAssertEqual(harness.cell.displayedProcessSummary, expected)
                XCTAssertEqual(host.intrinsicContentSize.height, contentHeight, accuracy: 1, expected)
                XCTAssertEqual(harness.height, singleLineHeight, accuracy: 1, expected)
            }
            XCTAssertEqual(harness.cell.hostUpdateCount, hostUpdates)
            XCTAssertEqual(harness.cell.contentConfigurationCount, configurations)

            await harness.resize(width: 140)
            XCTAssertGreaterThan(harness.height, singleLineHeight + 6, "Wrap in a genuinely narrow column")
            await harness.resize(width: 620)
            XCTAssertEqual(harness.height, singleLineHeight, accuracy: 1)
            XCTAssertTrue(host.window === harness.window)
        }
    }

    func testUserCapCrossingKeepsScrollAndSelection() async throws {
        let row = message(String(repeating: "中文 user content wraps at a narrow width. ", count: 12), style: .user)
        let harness = ProductionSDKHarness(row: row, skin: .codexFlat)
        defer { harness.window.contentView = nil }
        await harness.settle()
        let wide = harness.height
        await harness.resize(width: 230)
        let cap = MessageCardMetrics.maximumUserCardHeight + row.topRowInset + row.bottomRowInset
        XCTAssertGreaterThan(harness.height, wide)
        XCTAssertEqual(harness.height, cap, accuracy: 1)
        let native = try XCTUnwrap(harness.descendants.compactMap { $0 as? NativeTimelineTextView }.first)
        let selection = NSRange(location: 1, length: 3)
        native.setSelectedRange(selection)
        await harness.resize(width: 245)
        XCTAssertEqual(harness.height, cap, accuracy: 1)
        XCTAssertTrue(harness.descendants.contains { $0 === native })
        XCTAssertEqual(native.selectedRange(), selection)
        await harness.resize(width: 620)
        XCTAssertEqual(harness.height, wide, accuracy: 1)
    }

    func testProductionUserCapTableAndPlanHaveFiniteIntrinsicHeights() async throws {
        let plan = try JSONDecoder().decode(ConversationExecutionPlan.self, from: Data(#"{"schemaVersion":1,"planId":"sdk-actual","revision":1,"lifecycle":"active","steps":[{"stepId":"one","ordinal":0,"text":"Verify the production checklist card wraps naturally in a narrow window","status":"completed"}],"updatedAt":"2026-11-05"}"#.utf8))
        for skin in ConversationSkin.allCases {
            let user = message(String(repeating: "Long user message 中文.\n", count: 100), style: .user)
            let harness = ProductionSDKHarness(row: user, skin: skin)
            defer { harness.window.contentView = nil }
            await harness.settle()
            XCTAssertLessThanOrEqual(harness.height, 360 + 2 * skin.typography(for: .user).rowInset + 1)
            XCTAssertGreaterThan(harness.height, 300)
            await harness.replace(message("| Name | Details |\n| --- | --- |\n| A | Long content that uses the available message width and wraps with the window |\n| B | 中文 |"))
            XCTAssertGreaterThan(harness.height, 40)
            await harness.resize(width: 340)
            XCTAssertTrue(harness.height.isFinite && harness.height > 40)
            var planned = message(""); planned.executionPlan = plan
            await harness.replace(planned)
            XCTAssertTrue(harness.height.isFinite && harness.height > 40)
        }
    }

    func testProductionNativeCollaborationCardUsesIntrinsicTextAndRetainsSelection() async throws {
        for skin in ConversationSkin.allCases {
            let text = String(repeating: "A collaboration notification with a long visible explanation of the implementation and its verification, including 中文 and a [link](https://example.com).\n\n", count: 8)
                + "| Name | Details |\n| --- | --- |\n| A | Visible table detail |\n"
            let route = NativeCollaborationRoutePresentation(destinationKind: .existingSession,
                routeLabel: "会话协作", sourceLabel: "来源", sourceSession: "Source", sourceProject: "Project",
                targetLabel: "目标", targetName: "Target", targetProject: "Project")
            let row = AppKitChatTimelineRow(id: "native-collaboration", contentRevision: 0,
                nativeText: text, copyText: text, nativeStyle: .agent, title: "Collaboration", metadata: "12:34",
                isCollaboration: true, collaborationRoute: route, expandableTurnId: nil, isExpanded: false,
                showsCollaborationSentStatus: true)
            let harness = ProductionSDKHarness(row: row, skin: skin, native: true)
            defer { harness.window.contentView = nil }
            await harness.settle()
            let wide = harness.height
            let body = try XCTUnwrap(harness.descendants.compactMap { $0 as? NativeTimelineTextView }.first)
            XCTAssertTrue(body.string.contains("Visible table detail"), "Unsupported rich cards retain their native text fallback")
            body.setSelectedRange(.init(location: 3, length: 7))
            XCTAssertTrue(harness.descendants.contains { $0 is NativeCollaborationRouteSummaryView })
            await harness.resize(width: 340)
            XCTAssertGreaterThan(harness.height, wide)
            XCTAssertTrue(harness.descendants.contains { $0 === body })
            XCTAssertEqual(body.selectedRange(), NSRange(location: 3, length: 7))
        }
    }

    func testProductionImagesChartsAndQuestionUseSDKHeight() async throws {
        let question = try JSONDecoder().decode(ConversationUserInput.self, from: Data(#"{"schemaVersion":1,"isBlocking":true,"questions":[{"id":"route","header":"Route","question":"Choose the route and preserve this question card in a narrow window","isOther":false,"isSecret":false,"selectionMode":"single","options":[{"label":"A","description":"Fast route"},{"label":"B","description":"Safe route"}]}]}"#.utf8))
        for skin in ConversationSkin.allCases {
            var image = message("", style: .user)
            image.images = [.init(managedPath: "sdk-image-placeholder", displayURL: nil, originalPath: nil,
                geometry: .init(pixelWidth: 400, pixelHeight: 250))]
            let harness = ProductionSDKHarness(row: image, skin: skin)
            defer { harness.window.contentView = nil }
            await harness.settle()
            XCTAssertTrue(harness.height.isFinite && harness.height > 50)
            var asked = message(""); asked.userInput = question; asked.userInputStatus = "pending"
            await harness.replace(asked)
            XCTAssertGreaterThan(harness.height, 50)
            let chart = message("```corptie-chart\n{\"version\":1,\"type\":\"bar\",\"title\":\"Comparison\",\"data\":[{\"label\":\"A\",\"value\":2},{\"label\":\"B\",\"value\":3}]}\n```")
            await harness.replace(chart)
            XCTAssertTrue(harness.height.isFinite && harness.height > 100)
            await harness.resize(width: 340)
            XCTAssertTrue(harness.height.isFinite && harness.height > 100)
        }
    }

    func testProductionProcessBlocksReuseOnlyAcrossStableWidthChanges() async throws {
        let plan = try JSONDecoder().decode(ConversationExecutionPlan.self, from: Data(#"{"schemaVersion":1,"planId":"process-plan","revision":1,"lifecycle":"active","steps":[{"stepId":"one","ordinal":0,"text":"Verify actual nested process plan","status":"completed"}],"updatedAt":"2026-11-05"}"#.utf8))
        func process(_ revision: Int) -> AppKitChatTimelineRow {
            .init(id: "actual-blocks", contentRevision: revision, nativeText: "fallback", copyText: "full",
                nativeStyle: .process, title: "", metadata: "", expandableTurnId: "turn", isExpanded: true,
                processCount: 2, processSteps: [
                    .init(id: "plain", kind: .result, state: .completed, title: "Result", detail: "revision-\(revision)"),
                    .init(id: "plan", kind: .action, state: .completed, title: "Plan", detail: nil, plan: plan)
                ], showsHeader: false)
        }
        for skin in ConversationSkin.allCases {
            let first = process(0)
            let content = NativeTimelineLayoutCache.shared.intrinsicContent(for: first, columnWidth: 620, skin: skin)
            let resized = NativeTimelineLayoutCache.shared.intrinsicContent(for: first, columnWidth: 340, skin: skin, reusing: content)
            XCTAssertEqual(resized.processBlocks.count, 2)
            XCTAssertTrue(resized.processBlocks[0].attributedText === content.processBlocks[0].attributedText)
            let harness = ProductionSDKHarness(row: message("Previous ordinary row"), skin: skin)
            defer { harness.window.contentView = nil }
            await harness.settle()
            await harness.replace(first)
            XCTAssertTrue(harness.descendants.compactMap { $0 as? NativeTimelineTextView }.contains { $0.string.contains("revision-0") })
            await harness.replace(process(1))
            XCTAssertTrue(harness.descendants.compactMap { $0 as? NativeTimelineTextView }.contains { $0.string.contains("revision-1") })
            XCTAssertFalse(harness.descendants.compactMap { $0 as? NativeTimelineTextView }.contains { $0.string.contains("revision-0") })
        }
    }

    func testPreparedProseAndRawStatusSurviveWidthChangesButNotNewRevisions() {
        func model(_ revision: Int, text: String, raw: String) -> AppKitChatTimelineRow {
            .init(id: "prepared-content", contentRevision: revision, nativeText: text, rawStatusText: raw,
                copyText: text, nativeStyle: .agent, title: "", metadata: "",
                expandableTurnId: nil, isExpanded: false, showsHeader: false)
        }
        for skin in ConversationSkin.allCases {
            for raw in ["", "raw_status: first"] {
                let row = model(0, text: "Intro **bold** text\n\n| Name | Content |\n| --- | --- |\n| A | A long description that wraps to the available width |", raw: raw)
                let original = NativeTimelineLayoutCache.shared.intrinsicContent(for: row, columnWidth: 620, skin: skin)
                let narrowed = NativeTimelineLayoutCache.shared.intrinsicContent(for: row, columnWidth: 340, skin: skin, reusing: original)
                XCTAssertTrue(narrowed.attributedText === original.attributedText)
                XCTAssertTrue(narrowed.rawStatusText === original.rawStatusText)
                if raw.isEmpty { XCTAssertFalse(original.richBlocks.isEmpty) }
                XCTAssertEqual(narrowed.richBlocks.count, original.richBlocks.count)
                for (old, new) in zip(original.richBlocks, narrowed.richBlocks) {
                    if case let .markdown(_, a, _) = old, case let .markdown(_, b, _) = new {
                        XCTAssertTrue(a === b)
                    }
                }
                let replacement = model(1, text: "Replacement body", raw: "raw_status: second")
                let changed = NativeTimelineLayoutCache.shared.intrinsicContent(for: replacement, columnWidth: 340, skin: skin, reusing: original)
                XCTAssertEqual(changed.attributedText.string, "Replacement body")
                XCTAssertEqual(changed.rawStatusText?.string, "raw_status: second")
                XCTAssertTrue(changed.richBlocks.isEmpty)
            }
        }
    }

    private func message(_ text: String, style: AppKitChatTimelineRow.NativeStyle = .agent) -> AppKitChatTimelineRow {
        .init(id: "actual", contentRevision: 0, nativeText: text, copyText: text,
            nativeStyle: style, title: "Scheduled task", metadata: "12:34", expandableTurnId: nil,
            isExpanded: false, showsHeader: false, contextTimestamp: "12:34")
    }
}

@MainActor
private final class ProductionSDKHarness: NSObject, NSTableViewDataSource, NSTableViewDelegate {
    let table = NSTableView()
    let window = NSWindow(contentRect: .init(x: 0, y: 0, width: 620, height: 700),
        styleMask: [.borderless], backing: .buffered, defer: false)
    let cell = AppKitSharedMessageTextCell(identifier: .init("sdk-actual"))
    private let nativeCell = AppKitChatNativeTextCell(identifier: .init("sdk-native-actual"))
    private let usesNative: Bool
    private var renderedCell: NSTableCellView & AppKitChatRowRendering { usesNative ? nativeCell : cell }
    private var row: AppKitChatTimelineRow
    init(row: AppKitChatTimelineRow, skin: ConversationSkin, native: Bool = false) {
        self.row = row; self.usesNative = native
        super.init()
        _ = NSApplication.shared
        window.isReleasedWhenClosed = false
        let column = NSTableColumn(identifier: .init("sdk-actual")); column.width = 620; column.minWidth = 100
        table.addTableColumn(column)
        table.headerView = nil; table.intercellSpacing = .zero
        table.usesAutomaticRowHeights = true; table.rowHeight = 100
        table.columnAutoresizingStyle = .noColumnAutoresizing
        table.dataSource = self; table.delegate = self
        let scroll = NSScrollView(); scroll.documentView = table
        table.frame = .init(x: 0, y: 0, width: 620, height: 700)
        window.contentView = scroll
        renderedCell.updateAppearance(skin: skin)
        configure()
        table.reloadData()
    }
    func numberOfRows(in tableView: NSTableView) -> Int { 1 }
    func tableView(_ tableView: NSTableView, heightOfRow row: Int) -> CGFloat { -1 }
    func tableView(_ tableView: NSTableView, viewFor tableColumn: NSTableColumn?, row: Int) -> NSView? { renderedCell }
    var height: CGFloat { table.rect(ofRow: 0).height }
    var descendants: [NSView] {
        func collect(_ view: NSView) -> [NSView] { [view] + view.subviews.flatMap(collect) }
        return collect(renderedCell)
    }
    private func configure() {
        renderedCell.setContent(row, availableWidth: table.tableColumns[0].width, baseDirectory: nil, onToggleExpansion: { _ in }, onAction: { _ in })
    }
    func settle() async {
        window.layoutIfNeeded(); window.contentView?.layoutSubtreeIfNeeded(); table.layoutSubtreeIfNeeded()
        try? await Task.sleep(for: .milliseconds(80))
        table.layoutSubtreeIfNeeded()
    }
    func resize(width: CGFloat) async {
        window.setContentSize(.init(width: width, height: 700))
        table.tableColumns[0].width = width
        table.setFrameSize(.init(width: width, height: table.frame.height))
        _ = renderedCell.updateLayoutIfContentUnchanged(row, availableWidth: width)
        renderedCell.layoutSubtreeIfNeeded()
        table.noteHeightOfRows(withIndexesChanged: [0])
        await settle()
    }
    func replace(_ row: AppKitChatTimelineRow) async {
        self.row = row; configure(); renderedCell.layoutSubtreeIfNeeded()
        table.noteHeightOfRows(withIndexesChanged: [0]); await settle()
    }
}
