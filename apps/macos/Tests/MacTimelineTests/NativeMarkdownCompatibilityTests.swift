import AppKit
import XCTest
import CorptieClientCore
@testable import CorptieMac

final class NativeMarkdownCompatibilityTests: XCTestCase {
    @MainActor
    func testSubagentNotificationsDecodeAndAggregateOnMac() throws {
        let source: [[String: Any]] = ["started", "completed", "interacted"].enumerated().map { index, event in
            ["id": "event\(index)", "turnId": "turn", "type": "subAgentActivity", "title": "subAgentActivity", "text": "", "turnStatus": "inProgress",
             "subagentActivity": ["schemaVersion": 1, "activityId": "event\(index)", "childId": "child", "name": "worker", "event": event,
                "status": event == "started" ? "running" : event == "completed" ? "completed" : "unknown"]]
        }
        let items = try JSONDecoder().decode([CodexThreadItem].self, from: JSONSerialization.data(withJSONObject: source))
        let steps = NativeExecutionTimelineProjection.steps(for: items)
        XCTAssertEqual(steps.count, 1)
        XCTAssertEqual(steps[0].state, .unknown)
        XCTAssertEqual(steps[0].subagent?.activities.count, 3)
        let text = NativeExecutionTimelineAttributedText.make(steps: steps).string
        XCTAssertTrue(text.contains("worker"))
        XCTAssertTrue(text.contains(L10n("Subagent follow-up sent")))
        XCTAssertFalse(text.contains("subAgentActivity"))
    }

    @MainActor
    func testInlineChartCopyRespectsExplicitSafePresentationAndKeepsRawOtherwise() {
        let raw = "Before\n```corptie-chart\n{\"version\":1,\"type\":\"bar\",\"title\":\"A\",\"data\":[{\"label\":\"B\",\"value\":2}]}\n```\nAfter"
        var agent = item(id: "chart-copy", type: "agentMessage", text: raw)
        agent.presentationText = "Rendered chart"
        XCTAssertEqual(ChatTimelineRowRouting.displayText(for: agent), "Rendered chart")
        XCTAssertEqual(ChatTimelineRowRouting.copyText(for: agent), "Rendered chart")

        agent.presentationText = nil
        XCTAssertEqual(ChatTimelineRowRouting.copyText(for: agent), raw)

        var user = item(id: "user-copy", type: "userMessage", text: "raw envelope")
        user.presentationText = "safe projection"
        XCTAssertEqual(ChatTimelineRowRouting.copyText(for: user), "safe projection")
    }

    func testRichBlocksRequestTheFullNativeContentWidth() {
        XCTAssertTrue(NativeMarkdownCompatibility.requiresFullWidthLayout("![alt](image.png)"))
        XCTAssertTrue(NativeMarkdownCompatibility.requiresFullWidthLayout("- [ ] unfinished"))
        XCTAssertTrue(NativeMarkdownCompatibility.requiresFullWidthLayout("| A | B |\n|---|---|\n| 1 | 2 |"))
        XCTAssertTrue(NativeMarkdownCompatibility.requiresFullWidthLayout("```swift\nlet value = 42\n```"))
        XCTAssertTrue(NativeMarkdownCompatibility.requiresFullWidthLayout("<details>\ntext\n</details>"))
    }

    func testKeepsSupportedMarkdownOnNativePath() {
        let markdown = """
        # Heading

        - first
        - second

        > quote with **bold**, ~~deleted~~, and [link](https://example.com)
        """

        XCTAssertFalse(NativeMarkdownCompatibility.requiresFullWidthLayout(markdown))
    }

    func testStandaloneProcessUsesNativeExpandableRow() {
        let reasoning = item(id: "reasoning", type: "reasoning", text: "Thinking")
        XCTAssertEqual(
            ChatTimelineRowRouting.route(
                for: ChatDisplayEntry(kind: .process(turnId: "turn", items: [reasoning]))
            ),
            .native
        )
    }

    func testExecutionTimelineProjectsStableReadableContextActionAndResultSteps() {
        let longDetail = String(repeating: "verbose output ", count: 30)
        let items = [
            item(id: "reasoning", type: "reasoning", text: "Inspecting the message flow"),
            item(id: "command", type: "commandExecution", text: "swift test\n\(longDetail)"),
            item(id: "warning", type: "warning", text: "One retry was required")
        ]

        let steps = NativeExecutionTimelineProjection.steps(for: items)

        XCTAssertEqual(steps.map(\.id), ["reasoning", "command", "warning"])
        XCTAssertEqual(steps.map(\.kind), [.context, .action, .result])
        XCTAssertEqual(steps.last?.state, .failed)
        XCTAssertLessThanOrEqual(steps[1].detail?.count ?? 0, NativeExecutionTimelineProjection.detailCharacterLimit)
        XCTAssertFalse(NativeExecutionTimelineProjection.plainText(for: steps).contains("**"))
    }

    @MainActor
    func testExpandedExecutionUsesDedicatedTimelineTypographyInsteadOfRawMarkdownMarkers() {
        let steps = NativeExecutionTimelineProjection.steps(for: [
            item(id: "reasoning", type: "reasoning", text: "Inspecting code"),
            item(id: "command", type: "commandExecution", text: "swift test")
        ])
        let row = AppKitChatTimelineRow(
            id: "structured-process",
            contentRevision: 1,
            nativeText: NativeExecutionTimelineProjection.plainText(for: steps),
            copyText: "Inspecting code\nswift test",
            nativeStyle: .process,
            title: "",
            metadata: "",
            expandableTurnId: "turn",
            isExpanded: true,
            processCount: steps.count,
            processSteps: steps,
            showsHeader: false
        )

        let layout = LegacyTimelineLayoutReference.shared.layout(for: row, columnWidth: 480)

        XCTAssertEqual(layout.processBlocks.count, 2)
        XCTAssertTrue(layout.processBlocks[0].attributedText.string.contains(L10n("Execution Context").uppercased()))
        XCTAssertTrue(layout.processBlocks[1].attributedText.string.contains(L10n("Execution Action").uppercased()))
        XCTAssertFalse(layout.processBlocks.map(\.attributedText.string).joined().contains("**"))
    }

    func testUserMessageAndExecutionProcessBecomeSeparateDisplayEntries() {
        let user = item(id: "user", type: "userMessage", text: "hi")
        let reasoning = item(id: "reasoning", type: "reasoning", text: "Thinking")

        let entries = makeChatDisplayEntriesForTurn([user, reasoning])

        XCTAssertEqual(entries.count, 2)
        guard entries.count == 2 else { return }
        if case .message(let message) = entries[0].kind {
            XCTAssertEqual(message.id, user.id)
        } else {
            XCTFail("The first entry should remain the user message")
        }
        if case .process(let turnId, let items) = entries[1].kind {
            XCTAssertEqual(turnId, "turn")
            XCTAssertEqual(items.map(\.id), [reasoning.id])
        } else {
            XCTFail("The execution process should be its own display entry")
        }
    }

    func testContextCompactionAppearsInsideExecutionProcessInsteadOfAsMessageCard() {
        let user = item(id: "user", type: "userMessage", text: "Continue")
        let compaction = item(
            id: "compaction",
            type: "contextCompaction",
            text: "Conversation context was compacted"
        )

        let entries = makeChatDisplayEntriesForTurn([user, compaction])

        XCTAssertEqual(entries.map(\.id), ["message:user", "process:turn"])
        guard case .process(_, let processItems) = entries[1].kind else {
            return XCTFail("Context compaction should be part of the execution process")
        }
        XCTAssertEqual(processItems.map(\.id), [compaction.id])

        let step = try? XCTUnwrap(NativeExecutionTimelineProjection.steps(for: processItems).first)
        XCTAssertEqual(step?.kind, .context)
        XCTAssertEqual(step?.title, "Context compacted")
    }

    func testExecutionProcessAppearsOnlyAfterItHasContent() {
        let user = item(id: "user", type: "userMessage", text: "hi", turnStatus: "inProgress")

        let userOnlyEntries = makeChatDisplayEntriesForTurn([user])

        XCTAssertEqual(userOnlyEntries.count, 1)
        guard case .message(let message) = userOnlyEntries[0].kind else {
            return XCTFail("A user-only turn should not create an empty execution process")
        }
        XCTAssertEqual(message.id, user.id)

        let reasoning = item(
            id: "reasoning",
            type: "reasoning",
            text: "Thinking",
            turnStatus: "inProgress"
        )
        let entriesWithProcessContent = makeChatDisplayEntriesForTurn([user, reasoning])

        XCTAssertEqual(entriesWithProcessContent.count, 2)
        guard case .process(_, let processItems) = entriesWithProcessContent[1].kind else {
            return XCTFail("The first execution item should create the process card")
        }
        XCTAssertEqual(processItems.map(\.id), [reasoning.id])
        XCTAssertEqual(projectedProcessState(for: processItems), .running)
    }

    func testExecutionDurationUsesTheCompleteTurnInsteadOfOnlyProcessItems() {
        let user = item(
            id: "user",
            type: "userMessage",
            text: "run tests",
            createdAt: "2026-08-12T03:55:40.000Z"
        )
        let command = item(
            id: "command",
            type: "commandExecution",
            text: "swift test",
            createdAt: "2026-08-12T03:55:44.000Z"
        )
        var final = item(
            id: "final",
            type: "agentMessage",
            text: "Done",
            createdAt: "2026-08-12T03:55:52.610Z"
        )
        final.presentationRole = "final_answer"

        let entries = makeChatDisplayEntriesForTurn([user, command, final])
        guard case .process(_, let processItems) = entries[1].kind else {
            return XCTFail("Expected an execution process")
        }

        XCTAssertEqual(processItems.first?.processStartedAt, user.createdAt)
        XCTAssertEqual(processItems.first?.processEndedAt, final.createdAt)
        XCTAssertEqual(executionProcessDurationText(for: processItems), "13s")
    }

    func testStoredTimelineJSONProjectsCommentaryAsDirectMessageAndToolInsideProcess() throws {
        let data = Data(#"""
        [
          {"id":"user","turnId":"turn","turnStatus":"completed","type":"userMessage","title":"User","text":"Do it","options":null,"status":"completed","createdAt":"2026-08-25T00:00:00Z"},
          {"id":"commentary","turnId":"turn","turnStatus":"completed","type":"agentMessage","title":"Agent","text":"Working","options":null,"status":"completed","createdAt":"2026-08-25T00:00:01Z","presentationRole":"commentary"},
          {"id":"tool","turnId":"turn","turnStatus":"completed","type":"commandExecution","title":"Tool","text":"swift test","options":null,"status":"completed","createdAt":"2026-08-25T00:00:02Z"},
          {"id":"final","turnId":"turn","turnStatus":"completed","type":"agentMessage","title":"Agent","text":"Done","options":null,"status":"completed","createdAt":"2026-08-25T00:00:03Z","presentationRole":"final_answer"}
        ]
        """#.utf8)
        let items = try JSONDecoder().decode([CodexThreadItem].self, from: data)

        let entries = makeChatDisplayEntriesForTurn(items)

        XCTAssertEqual(entries.map(\.id), ["message:user", "message:commentary", "process:turn", "message:final"])
        guard case .process(_, let processItems) = entries[2].kind else {
            return XCTFail("Expected tool output inside the process card")
        }
        XCTAssertEqual(processItems.map(\.id), ["tool"])
    }

    func testSingleTimestampDoesNotInventSubsecondExecutionDuration() {
        let command = item(id: "command", type: "commandExecution", text: "swift test")

        XCTAssertNil(executionProcessDurationText(for: [command]))
    }

    @MainActor
    func testCollaborationQuestionShowsSessionRouteAndMessageWithoutAgentNames() throws {
        var collaboration = item(
            id: "collaboration",
            type: "userMessage",
            text: "trusted envelope"
        )
        collaboration.sourceType = "collaboration"
        collaboration.presentationRole = "collaboration"
        collaboration.collaborationWorkerSessionId = "task:review"
        collaboration.presentationText = "Please review the API contract."
        collaboration.collaborationSenderName = "Platform Agent"
        collaboration.collaborationSenderAgentId = "agent:platform"
        collaboration.collaborationRecipientName = "macOS Agent"
        collaboration.collaborationRecipientAgentId = "agent:macos"
        collaboration.collaborationRecipientSessionTitle = "Sessions UI"
        collaboration.collaborationRecipientSessionId = "session:ui"
        collaboration.collaborationRecipientSessionKind = "worker"
        collaboration.collaborationTargetWorkerSessionId = "task:ui"
        collaboration.collaborationInitiatorSessionTitle = "Platform Project Chat"
        collaboration.collaborationInitiatorSessionId = "session:platform"
        collaboration.collaborationInitiatorSessionKind = "projectChat"
        collaboration.collaborationSourceProjectName = "Platform"
        collaboration.collaborationSourceProjectId = "project:platform"
        collaboration.collaborationTargetProjectName = "macOS"
        collaboration.collaborationTargetProjectId = "project:macos"
        collaboration.collaborationTaskTitle = "Review collaboration card"
        collaboration.collaborationMessageKind = "question"
        collaboration.collaborationProcessingStatus = "running"

        let presentation = try XCTUnwrap(nativeCollaborationCardPresentation(
            for: collaboration,
            currentSessionTitle: "Fallback Session"
        ))
        let route = try XCTUnwrap(presentation.route)

        XCTAssertEqual(presentation.title, "\(L10n("跨会话协作")) · \(L10n("请求"))")
        XCTAssertTrue(presentation.metadata.contains(L10n("处理中")))
        XCTAssertEqual(route.destinationKind, .existingSession)
        XCTAssertEqual(route.routeLabel, L10n("发送到现有会话"))
        XCTAssertEqual(route.sourceSession, "Session · Platform Project Chat")
        XCTAssertEqual(route.sourceProject, "Project · Platform")
        XCTAssertEqual(route.targetName, "Session · Sessions UI")
        XCTAssertEqual(route.targetProject, "Project · macOS")
        let visibleContent = [
            presentation.bodyMarkdown,
            route.sourceSession,
            route.sourceProject,
            route.targetName,
            route.targetProject
        ].joined(separator: "\n")
        XCTAssertFalse(visibleContent.contains("Platform Agent"))
        XCTAssertFalse(visibleContent.contains("macOS Agent"))
        XCTAssertFalse(visibleContent.contains("agent:platform"))
        XCTAssertFalse(visibleContent.contains("agent:macos"))
        XCTAssertFalse(visibleContent.contains("session:platform"))
        XCTAssertFalse(visibleContent.contains("session:ui"))
        XCTAssertFalse(visibleContent.contains("project:platform"))
        XCTAssertFalse(visibleContent.contains("project:macos"))
        XCTAssertFalse(visibleContent.contains("task:ui"))
        XCTAssertTrue(presentation.bodyMarkdown.contains("Please review the API contract."))
        XCTAssertEqual(presentation.messageText, "Please review the API contract.")
    }

    @MainActor
    func testAuthorizedSessionChannelSendRendersAsSentWithoutTaskIdentity() throws {
        var message = item(id: "channel-message", type: "userMessage", text: "Status update")
        message.sourceType = "session_channel"
        message.presentationRole = "collaboration"
        message.presentationText = "Status update"
        message.collaborationChannelId = "channel:authorized"
        message.collaborationDirection = "outbound"
        message.collaborationInitiatorSessionId = "logical:source"
        message.collaborationInitiatorSessionTitle = "Source Project Chat"
        message.collaborationRecipientSessionId = "logical:target"
        message.collaborationRecipientSessionTitle = "Target Worker"
        message.collaborationSourceProjectId = "project:source"
        message.collaborationSourceProjectName = "Source Project"
        message.collaborationTargetProjectId = "project:target"
        message.collaborationTargetProjectName = "Target Project"
        message.collaborationMessageKind = "update"
        message.collaborationProcessingStatus = "sent"

        let presentation = try XCTUnwrap(nativeCollaborationCardPresentation(
            for: message,
            currentSessionTitle: "Source Project Chat"
        ))
        let route = try XCTUnwrap(presentation.route)

        XCTAssertTrue(presentation.metadata.contains(L10n("已发送")))
        XCTAssertEqual(route.destinationKind, .existingSession)
        XCTAssertEqual(route.sourceSession, "Session · Source Project Chat")
        XCTAssertEqual(route.targetName, "Session · Target Worker")
        XCTAssertEqual(presentation.messageText, "Status update")
    }

    @MainActor
    func testCollaborationConfirmationShowsNewSessionOnlyForChannelAuthorization() throws {
        var confirmation = item(
            id: "collaboration-confirmation",
            type: "collaborationConfirmation",
            text: ""
        )
        confirmation.presentationRole = "collaboration_confirmation"
        confirmation.presentationText = "Investigate the delivery failure."
        confirmation.collaborationInitiatorSessionTitle = "Source Worker"
        confirmation.collaborationInitiatorSessionId = "session:source"
        confirmation.collaborationSourceProjectName = "Platform"
        confirmation.collaborationSourceProjectId = "project:platform"
        confirmation.collaborationTargetProjectName = "macOS"
        confirmation.collaborationTargetProjectId = "project:macos"
        confirmation.collaborationRecipientSessionTitle = "Repair delivery"
        confirmation.collaborationConfirmationStatus = "pending"
        confirmation.collaborationConfirmationId = "request:delivery"
        XCTAssertNil(nativeCollaborationCardPresentation(
            for: confirmation, currentSessionTitle: "Source Worker"
        )?.route)
        confirmation.collaborationAuthorizationKind = "session_channel"

        let presentation = try XCTUnwrap(nativeCollaborationCardPresentation(
            for: confirmation,
            currentSessionTitle: "Source Worker"
        ))
        let route = try XCTUnwrap(presentation.route)

        XCTAssertEqual(route.destinationKind, .newSession)
        XCTAssertTrue(presentation.bodyMarkdown.contains(L10n("确认后将创建新会话，并发送这条消息。")))
        XCTAssertEqual(route.routeLabel, L10n("将创建新会话"))
        XCTAssertEqual(route.sourceSession, "Session · Source Worker")
        XCTAssertEqual(route.sourceProject, "Project · Platform")
        XCTAssertEqual(route.targetName, "Session · Repair delivery")
        XCTAssertEqual(route.targetProject, "Project · macOS")
        let visibleContent = [
            presentation.bodyMarkdown,
            route.sourceSession,
            route.sourceProject,
            route.targetName,
            route.targetProject
        ].joined(separator: "\n")
        XCTAssertFalse(visibleContent.contains("session:source"))
        XCTAssertFalse(visibleContent.contains("project:platform"))
        XCTAssertFalse(visibleContent.contains("project:macos"))
        XCTAssertTrue(presentation.bodyMarkdown.contains("Investigate the delivery failure."))
    }

    @MainActor
    func testIncompleteCollaborationEnvelopeKeepsCardWithoutInventingRoute() throws {
        var collaboration = item(id: "collaboration", type: "userMessage", text: "Need context")
        collaboration.sourceType = "collaboration"
        collaboration.presentationRole = "collaboration"
        collaboration.collaborationSenderName = "Peer Agent"
        collaboration.collaborationRecipientName = "Current Agent"

        let presentation = nativeCollaborationCardPresentation(
            for: collaboration,
            currentSessionTitle: "Current Project Session"
        )

        let card = try XCTUnwrap(presentation)
        XCTAssertNil(card.route)
        XCTAssertEqual(card.messageText, "Need context")
        XCTAssertFalse(card.bodyMarkdown.contains(L10n("确认后将创建新会话，并发送这条消息。")))
    }

    @MainActor
    func testTaskC4471174CardUsesDistinctHistoricalNamesWithoutExposingStableIDs() throws {
        var collaboration = item(
            id: "c4471174-177e-4fe9-ab1d-cd10e070da35",
            type: "userMessage",
            text: "Repair the historical route."
        )
        collaboration.sourceType = "collaboration"
        collaboration.presentationRole = "collaboration"
        collaboration.presentationText = "Repair the historical route."
        collaboration.collaborationWorkerSessionId = "task:c4471174"
        collaboration.collaborationSenderAgentId = "agent:initiator"
        collaboration.collaborationRecipientAgentId = "agent:recipient"
        collaboration.collaborationInitiatorSessionId = "session:historical-initiator"
        collaboration.collaborationInitiatorSessionTitle = "Historical Initiator Session"
        collaboration.collaborationRecipientSessionId = "session:recipient-current"
        collaboration.collaborationRecipientSessionTitle = "Recipient Worker Session"
        collaboration.collaborationSourceProjectId = "project:source"
        collaboration.collaborationTargetProjectId = "project:target"

        let presentation = try XCTUnwrap(nativeCollaborationCardPresentation(
            for: collaboration,
            currentSessionTitle: "Recipient Worker Session"
        ))
        let route = try XCTUnwrap(presentation.route)

        XCTAssertEqual(route.sourceSession, "Session · Historical Initiator Session")
        XCTAssertEqual(route.targetName, "Session · Recipient Worker Session")
        let visibleContent = [
            presentation.bodyMarkdown,
            route.sourceSession,
            route.sourceProject,
            route.targetName,
            route.targetProject
        ].joined(separator: "\n")
        XCTAssertFalse(visibleContent.contains("agent:initiator"))
        XCTAssertFalse(visibleContent.contains("agent:recipient"))
        XCTAssertFalse(visibleContent.contains("project:source"))
        XCTAssertFalse(visibleContent.contains("project:target"))
        XCTAssertFalse(visibleContent.contains("session:historical-initiator"))
        XCTAssertFalse(visibleContent.contains("session:recipient-current"))
    }

    @MainActor
    func testCollaborationTurnAgentOutputAndAutomationToolDoNotBecomeUnknownAgentCards() {
        var final = item(id: "final", type: "agentMessage", text: "Created two Automations.")
        final.sourceType = "collaboration"
        final.presentationRole = "final_answer"
        XCTAssertNil(nativeCollaborationCardPresentation(for: final, currentSessionTitle: "Session"))

        var tool = item(id: "tool", type: "mcpToolCall", text: "corptie_automations_create")
        tool.sourceType = "collaboration"
        XCTAssertNil(nativeCollaborationCardPresentation(for: tool, currentSessionTitle: "Session"))
    }

    @MainActor
    func testAutomationCardShowsOnlyUserFacingFieldsAndNaturalExecutionPlan() throws {
        var automation = item(id: "automation", type: "automationEvent", text: "Inspect the process")
        automation.presentationRole = "automation"
        automation.automationId = "scheduled_task:b2cb2ad1-9048-40c6-a18b-b79ec6df8b43"
        automation.automationName = "Shadow exit monitor"
        automation.automationTriggerType = "processExit"
        automation.automationEventType = "ScheduledSessionTaskCreated"
        automation.automationEventSource = "scheduled_session_task"
        automation.automationRunId = "scheduled_run:secret"
        automation.automationProcessPollIntervalSeconds = 5
        automation.automationEventOccurredAt = "2026-08-12T03:55:44.520Z"
        automation.automationExpiresAt = "2026-08-13T03:55:44.520Z"

        let presentation = try XCTUnwrap(nativeAutomationCardPresentation(for: automation))
        XCTAssertEqual(presentation.title, "Shadow exit monitor")
        XCTAssertTrue(presentation.bodyMarkdown.contains("Inspect the process"))
        XCTAssertTrue(presentation.bodyMarkdown.contains("5"))
        XCTAssertFalse(presentation.bodyMarkdown.contains("scheduled_task:"))
        XCTAssertFalse(presentation.bodyMarkdown.contains("scheduled_run:"))
        XCTAssertFalse(presentation.bodyMarkdown.contains("ScheduledSession"))
        XCTAssertFalse(presentation.bodyMarkdown.contains("scheduled_session_task"))
    }

    @MainActor
    func testAutomationReceiptDisclosesPolicyWithoutAMessageButSkipsEmptyDetails() throws {
        let builder = ConversationNativeRowBuilder(sessionTitle: nil, workingDirectory: nil,
            allowsFork: false, forkUnavailableReason: nil, imageURL: { _ in nil })
        let id = ScheduledTriggerPresentation.expansionID(for: "automation")
        for policy in [true, false] {
            var plan: [String: Any] = ["original": "{}"]
            if policy { plan["maxRetries"] = 0 }
            let object: [String: Any] = [
                "id": "automation", "type": "automationEvent", "text": "", "presentationRole": "automation",
                "automationName": "Watch", "automationEventType": "ScheduledSessionTaskCreated",
                "automationReceipt": ["schemaVersion": 1, "revision": "creation", "plan": plan] as [String: Any]
            ]
            let client = try JSONDecoder().decode(ClientMessage.self, from: JSONSerialization.data(withJSONObject: object))
            let entry = CodexThreadItem(syncMessage: client)
            let row = builder.nativeAppKitRow(.init(kind: .message(entry)), expandedTurnIds: [])
            XCTAssertEqual(row.scheduledTrigger?.receipt?.messages.isEmpty, true)
            XCTAssertEqual(row.expandableTurnId, policy ? id : nil)
            if policy {
                let opened = builder.nativeAppKitRow(.init(kind: .message(entry)), expandedTurnIds: [id])
                XCTAssertEqual(opened.scheduledTrigger?.isExpanded, true)
                XCTAssertNotEqual(opened.contentRevision, row.contentRevision)
                XCTAssertEqual(opened.copyText, row.copyText)
            }
        }
    }

    @MainActor
    func testAutomationReceiptPreservesRawRecordsOnlyAcrossSyncAndCopiesVisibleText() throws {
        let object: [String: Any] = [
            "id": "automation-run:one", "type": "automationEvent", "text": "", "presentationRole": "automation",
            "automationName": "Reminder", "automationEventType": "ScheduledSessionRunCompleted",
            "automationConditionCheckIntervalSeconds": 8,
            "automationReceipt": ["schemaVersion": 1, "revision": "finished",
                "plan": ["triggerType": "condition", "original": #"{"expiresAt":null}"#,
                         "message": "**literal**\n![link](file:///example)"],
                "execution": ["status": "completed", "triggerMessage": "Actual trigger",
                              "original": #"{"status":"completed"}"#]] as [String: Any]
        ]
        let client = try JSONDecoder().decode(ClientMessage.self, from: JSONSerialization.data(withJSONObject: object))
        let automation = CodexThreadItem(syncMessage: client)
        let receipt = try XCTUnwrap(automation.automationReceipt)
        XCTAssertEqual(receipt.revision, "finished")
        XCTAssertEqual(receipt.plan.original, #"{"expiresAt":null}"#)
        XCTAssertEqual(receipt.execution?.original, #"{"status":"completed"}"#)
        let card = try XCTUnwrap(nativeAutomationCardPresentation(for: automation))
        XCTAssertEqual(card.title, "Reminder")
        XCTAssertEqual(card.detailsMarkdown, "")
        XCTAssertEqual(card.bodyMarkdown, "")
        XCTAssertTrue(card.messageText.contains("**literal**\n![link](file:///example)"))
        XCTAssertEqual(card.messageText, card.receipt?.copyText)
        XCTAssertTrue(card.messageText.contains("Actual trigger"))
        XCTAssertTrue(card.receipt?.fields.first?.value.contains("8") == true)
        XCTAssertFalse(card.messageText.contains(#"{"expiresAt":null}"#))
        XCTAssertFalse(card.messageText.contains(#"{"status":"completed"}"#))
        let builder = ConversationNativeRowBuilder(sessionTitle: nil, workingDirectory: nil,
            allowsFork: false, forkUnavailableReason: nil, imageURL: { _ in nil })
        let row = builder.nativeAppKitRow(.init(kind: .message(automation)), expandedTurnIds: [])
        XCTAssertEqual(row.scheduledTrigger?.receipt, card.receipt)
        XCTAssertEqual(row.copyText, card.messageText)
        XCTAssertTrue(row.images.isEmpty)
        let disclosure = ScheduledTriggerPresentation.expansionID(for: automation.id)
        XCTAssertEqual(row.expandableTurnId, disclosure)
        XCTAssertEqual(row.scheduledTrigger?.isExpanded, false)
        let expanded = builder.nativeAppKitRow(.init(kind: .message(automation)), expandedTurnIds: [disclosure])
        XCTAssertEqual(expanded.scheduledTrigger?.isExpanded, true)
        XCTAssertNotEqual(expanded.contentRevision, row.contentRevision)
        XCTAssertEqual(expanded.copyText, row.copyText)
        XCTAssertTrue(expanded.images.isEmpty)
    }

    @MainActor
    func testCompletedAutomationEventRetainsItsMessageCard() throws {
        var automation = item(id: "automation", type: "automationEvent", text: "Done")
        automation.presentationRole = "automation"
        automation.automationName = "Nightly review"
        automation.automationEventType = "ScheduledSessionRunCompleted"
        let card = try XCTUnwrap(nativeAutomationCardPresentation(for: automation))
        XCTAssertEqual(card.title, "Nightly review")
        XCTAssertEqual(card.messageText, "Done")
    }

    @MainActor
    func testUnqueryableCollaborationUsesNonExecutableSystemEventPresentation() throws {
        var anomaly = item(id: "anomaly", type: "userMessage", text: "raw")
        anomaly.presentationRole = "system_event"
        anomaly.collaborationWorkerSessionId = "task:missing"
        anomaly.systemEventKind = "invalid_collaboration_envelope"
        anomaly.systemEventReason = "task_not_found"
        anomaly.systemEventSource = "collaboration"

        XCTAssertNil(nativeCollaborationCardPresentation(for: anomaly, currentSessionTitle: "Session"))
        let presentation = try XCTUnwrap(nativeSystemEventCardPresentation(for: anomaly))
        let words = ConversationEventText(languageCode: AppLanguageController.shared.languageCode)
        XCTAssertEqual(presentation.title, words.systemKind(anomaly.systemEventKind))
        XCTAssertTrue(presentation.bodyMarkdown.contains("task:missing"))
        XCTAssertTrue(presentation.bodyMarkdown.contains(words.systemNotice))
    }

    func testOnlyPendingApprovalsOfferActions() {
        for type in ["approval", "choice"] {
            XCTAssertTrue(nativeTimelineAllowsChoiceActions(type: type, status: "pending"))
            for status in [nil, "selected", "submitted", "dispatching", "unknown", "expired", "completed"] {
                XCTAssertFalse(nativeTimelineAllowsChoiceActions(type: type, status: status))
            }
        }
        XCTAssertTrue(nativeTimelineAllowsChoiceActions(type: "agentMessage", status: nil))
        XCTAssertFalse(nativeTimelineAllowsChoiceActions(type: "agentMessage", status: "selected"))
    }

    func testPendingInteractionFlagIsExplicitRowState() {
        let row = AppKitChatTimelineRow(id: "approval", contentRevision: 1,
            nativeText: "Allow access?", copyText: "Allow access?", nativeStyle: .agent,
            title: "需要确认", metadata: "", expandableTurnId: nil, isExpanded: false,
            isPendingInteraction: true)
        XCTAssertTrue(row.isPendingInteraction)
    }

    func testPlainUserAndAgentMessagesRemainNative() {
        XCTAssertEqual(
            ChatTimelineRowRouting.route(
                for: ChatDisplayEntry(kind: .message(item(id: "user", type: "userMessage", text: "hi")))
            ),
            .native
        )
        XCTAssertEqual(
            ChatTimelineRowRouting.route(
                for: ChatDisplayEntry(kind: .message(item(id: "agent", type: "agentMessage", text: "Ready")))
            ),
            .native
        )
    }

    func testLongAgentReplyUsesDeterministicNativeLayoutPath() {
        let longReply = String(repeating: "A long model reply that wraps across several lines. ", count: 20)
        XCTAssertEqual(
            ChatTimelineRowRouting.route(
                for: ChatDisplayEntry(kind: .message(item(id: "long", type: "agentMessage", text: longReply)))
            ),
            .native
        )
        let manyLines = (0..<12).map { "line \($0)" }.joined(separator: "\n")
        XCTAssertEqual(
            ChatTimelineRowRouting.route(
                for: ChatDisplayEntry(kind: .message(item(id: "lines", type: "agentMessage", text: manyLines)))
            ),
            .native
        )
    }

    func testRichMarkdownStillUsesTheNativeTimelineLayout() {
        let markdown = "```swift\nlet value = 42\n```"
        XCTAssertEqual(
            ChatTimelineRowRouting.route(
                for: ChatDisplayEntry(kind: .message(item(id: "code", type: "agentMessage", text: markdown)))
            ),
            .native
        )
    }

    private func item(
        id: String,
        type: String,
        text: String,
        turnStatus: String = "complete",
        createdAt: String = "2026-08-12T03:55:44.520Z"
    ) -> CodexThreadItem {
        CodexThreadItem(
            id: id,
            turnId: "turn",
            turnStatus: turnStatus,
            type: type,
            title: type == "userMessage" ? "User" : "Claude Code",
            text: text,
            options: nil,
            status: nil,
            createdAt: createdAt
        )
    }
}
