import Foundation
import Testing
@testable import CorptieClientCore

struct AutomationReceiptTests {
    private let chinese = ConversationEventText(languageCode: "zh-Hans")
    private let english = ConversationEventText(languageCode: "en-US")

    private func message(plan: [String: Any], execution: [String: Any]? = nil,
                         type: String = "automationEvent") throws -> ClientMessage {
        var envelope: [String: Any] = ["schemaVersion": 1, "revision": "event", "plan": plan]
        if let execution { envelope["execution"] = execution }
        let data = try JSONSerialization.data(withJSONObject: [
            "id": "item", "type": type, "text": "", "automationReceipt": envelope
        ])
        return try JSONDecoder().decode(ClientMessage.self, from: data)
    }

    @Test func creationPreservesTheTimeZoneDeadlineAndLiteralInstructions() throws {
        let instruction = "仅限 06:00 到 06:05 之前\n" + String(repeating: "**literal**\n", count: 1300) + "最后一行"
        let plan: [String: Any] = ["triggerType": "at", "timezone": "Asia/Shanghai",
            "runAt": "2026-12-12T22:00:00.000Z", "expiresAt": "2026-12-12T22:05:00.000Z",
            "misfire": "skip", "maxRetries": 0, "message": instruction, "original": #"{"maxRetries":0}"#]
        let client = try message(plan: plan)
        let receipt = try #require(client.automationReceipt)
        #expect(receipt.plan.message == instruction)
        #expect(receipt.execution == nil)
        #expect(receipt.statusLabel(chinese) == "已创建")
        let fields = receipt.fields(chinese)
        #expect(fields.contains { $0.label == "时区" && $0.value == "Asia/Shanghai" })
        #expect(fields.contains { $0.label == "执行计划" && $0.value.contains("6:00:00") })
        #expect(fields.contains { $0.label == "过期时间" && $0.value.contains("6:05:00") })
        #expect(fields.contains { $0.label == "执行策略" && $0.value == "错过不补 · 不重试" })
        let card = receipt.presentation(title: "提醒", words: chinese)
        #expect(card.messages.map(\.value) == [instruction])
        #expect(card.copyText.hasSuffix(instruction))
        #expect(!card.copyText.contains(receipt.plan.original))
        #expect(try JSONDecoder().decode(ClientMessage.self, from: JSONEncoder().encode(client)).automationReceipt == receipt)
        #expect(try message(plan: plan, type: "userMessage").automationReceipt == nil)
    }

    @Test func legacyConditionPreservesCopyFieldsAndOmitsDiagnosticParameters() throws {
        let client = try message(plan: [
            "triggerType": "condition", "timezone": "Asia/Shanghai",
            "createdAt": "2026-12-13T14:47:50.353Z", "runAt": "2026-12-13T14:47:50.353Z",
            "expiresAt": "2026-12-13T15:22:50.353Z",
            "misfire": "coalesce_once", "maxRetries": 5, "timeoutSeconds": 3600,
            "message": "读取验证结果。", "original": #"{"trigger":{"condition":{"script":"internal"}}}"#
        ])
        let receipt = try #require(client.automationReceipt)
        let card = receipt.presentation(title: "缩放验证", words: chinese, conditionInterval: 8)
        #expect(card.status == "已创建")
        #expect(card.schedule?.value == "自定义检查通过")
        #expect(card.fields.map(\.label) == ["执行计划", "时区", "创建时间", "过期时间", "执行策略"])
        #expect(card.fields.first?.value == "条件满足时执行 · 每 8 秒检查一次")
        #expect(card.fields.contains { $0.value.contains("22:47:50") })
        #expect(card.fields.contains { $0.value.contains("23:22:50") })
        #expect(card.fields.last?.value == "恢复后补一次 · 最多重试 5 次 · 超时 1 小时")
        #expect(card.messages.map(\.label) == ["计划消息"])
        #expect(!card.copyText.contains("internal"))
    }

    @Test func conditionAndCadenceAreDistinctFromTitleAndMetadata() throws {
        let stamp = "2026-12-13T14:47:50.353Z"
        let now = try #require(ConversationTimestampText.date(from: stamp))
        let instruction = "读取验证结果。\n\n" + String(repeating: "保留全文", count: 900) + "最后一行"
        let client = try message(plan: [
            "triggerType": "condition", "conditionKind": "verificationMarker", "timezone": "Asia/Shanghai",
            "createdAt": stamp, "runAt": stamp, "expiresAt": "2026-12-13T15:22:50.353Z",
            "misfire": "coalesce_once", "maxRetries": 5, "timeoutSeconds": 3600,
            "message": instruction, "original": "private diagnostics"
        ])
        let receipt = try #require(client.automationReceipt)
        let card = receipt.presentation(title: "缩放验证", words: chinese, conditionInterval: 8, now: now)
        #expect(card.title == "缩放验证")
        #expect(card.schedule?.kind == .condition)
        #expect(card.schedule?.label == "触发条件")
        #expect(card.schedule?.value == "检测到验证完成标记")
        #expect(card.schedule?.note == "每 8 秒检查")
        #expect(card.schedule?.description == "检测到验证完成标记 · 每 8 秒检查")
        #expect(card.summary.eventTime?.value == "12/13 22:47:50")
        #expect(card.summary.expiry?.value == "12/13 23:22:50")
        #expect(card.summary.timeZone?.value == "UTC+8")
        #expect(card.details.map(\.label) == ["创建", "执行策略"])
        #expect(card.details.last?.value == "恢复后补一次 · 最多重试 5 次 · 超时 1 小时")
        let displayed = try #require(card.messages.first)
        #expect(!displayed.preview.contains("\n"))
        #expect(displayed.preview.count <= 161)
        #expect(displayed.value == instruction)
        #expect(card.copyText.contains("Asia/Shanghai"))
        #expect(card.copyText.contains("检测到验证完成标记"))
        #expect(card.copyText.hasSuffix(instruction))
        #expect(!card.copyText.contains("private diagnostics"))
    }

    @Test func fixedTimesIntervalsAndClockOffsetsUsePlanTime() throws {
        let now = try #require(ConversationTimestampText.date(from: "2026-12-14T00:00:00Z"))
        let client = try message(plan: [
            "triggerType": "at", "timezone": "Asia/Kathmandu", "runAt": "2026-12-13T17:15:00Z",
            "createdAt": "2025-10-18T02:15:20Z", "expiresAt": "2027-01-01T10:45:00Z", "original": "{}"
        ])
        let receipt = try #require(client.automationReceipt)
        let card = receipt.presentation(title: "提醒", words: chinese, now: now)
        #expect(card.schedule?.kind == .time)
        #expect(card.schedule?.label == "执行时间")
        #expect(card.schedule?.value == "12/13 23:00")
        #expect(card.schedule?.note == nil)
        #expect(card.summary.eventTime?.value == "2025/10/18 08:00:20")
        #expect(card.summary.expiry?.value == "01/01 16:30:00")
        #expect(card.summary.timeZone?.value == "UTC+5:45")

        let recurring = try message(plan: [
            "triggerType": "interval", "intervalSeconds": 600, "timezone": "America/New_York",
            "runAt": "2026-12-15T15:00:00Z", "expiresAt": "2027-06-15T15:00:00Z", "original": "{}"
        ])
        let interval = try #require(recurring.automationReceipt).presentation(title: "Timer", words: english, now: now)
        #expect(interval.schedule?.kind == .interval)
        #expect(interval.schedule?.description == "Every 10 min")
        #expect(interval.summary.timeZone?.value == "America/New_York")
        #expect(interval.details.contains { $0.label == "First run" && $0.value == "12/15 10:00:00" })
    }

    @Test func queuedObserverShowsTheQueueTimeOnceAndKeepsSeparateCopyFields() throws {
        let created = "2026-12-15T13:12:04Z"
        let queued = "2026-12-15T13:26:12Z"
        let now = try #require(ConversationTimestampText.date(from: queued))
        let client = try message(plan: [
            "triggerType": "processExit", "createdAt": created, "runAt": created, "timezone": "Asia/Shanghai",
            "misfire": "fireOnce", "maxRetries": 5, "timeoutSeconds": 3600, "expiresAt": "  ",
            "message": "读取验证结果", "original": "internal"
        ], execution: [
            "status": "queued", "scheduledFor": queued, "queuedAt": queued, "attemptCount": 1, "original": "{}"
        ])
        let card = try #require(client.automationReceipt).presentation(title: "缩放回归验证结果",
            words: chinese, processInterval: 5, now: now)
        #expect(card.schedule?.description == "监控的进程退出 · 每 5 秒检查")
        #expect(card.status == "已排队")
        #expect(card.summary.eventTime?.label == "排队时间")
        #expect(card.summary.eventTime?.value == "12/15 21:26:12")
        #expect(card.summary.timeZone?.value == "UTC+8")
        #expect(card.summary.expiry == nil)
        #expect(card.details.map(\.label) == ["创建", "执行策略", "本次计划 · 排队时间", "尝试次数"])
        #expect(card.fields.suffix(3).map(\.label) == ["本次计划", "排队时间", "尝试次数"])
        #expect(!card.copyText.contains("internal"))
    }

    @Test func disclosureRequiresContentAndDoesNotDependOnAMessage() throws {
        let empty = try message(plan: ["original": "{}"])
        let bare = try #require(empty.automationReceipt).presentation(title: "Empty", words: english)
        #expect(bare.schedule == nil && bare.summary.timeZone == nil && bare.summary.expiry == nil)
        #expect(!bare.hasDetails)

        let policy = try message(plan: ["misfire": "skip", "maxRetries": 0, "original": "{}"])
        let configured = try #require(policy.automationReceipt).presentation(title: "Timer", words: english)
        #expect(configured.hasDetails && configured.messages.isEmpty)
        #expect(configured.details.map(\.value) == ["Skip missed runs · No retries"])

        let error = String(repeating: "出错\n", count: 1000) + "最后一行"
        let failed = try message(plan: ["original": "{}"], execution: [
            "status": "failed", "errorMessage": error, "original": "diagnostics"
        ])
        let card = try #require(failed.automationReceipt).presentation(title: "Failure", words: english)
        #expect(card.hasDetails && card.details.isEmpty && card.messages.isEmpty)
        let preview = try #require(card.errorPreview)
        #expect(preview.count <= 161 && !preview.contains("\n"))
        #expect(card.copyText.hasSuffix(error))
    }

    @Test func unknownConditionNeverRendersUntrustedText() throws {
        let client = try message(plan: ["triggerType": "condition", "conditionKind": "do-not-show",
                                        "original": #"{"script":"hidden"}"#])
        let card = try #require(client.automationReceipt).presentation(title: "Check", words: english)
        #expect(card.schedule?.value == "Custom check passes")
        #expect(card.schedule?.note == nil)
        #expect(!card.copyText.contains("do-not-show"))
        #expect(!card.copyText.contains("hidden"))
    }

    @Test func executionKeepsDistinctMessagesTimesAndFailureWithoutRawRecords() throws {
        let client = try message(plan: [
            "triggerType": "processExit", "createdAt": "created", "runAt": "delayed",
            "misfire": "unknown_policy", "message": "Original\n**literal**",
            "original": "private-plan"
        ], execution: [
            "status": "failed", "triggerMessage": "Actual\n[link](file:///path)", "scheduledFor": "scheduled",
            "queuedAt": "queued", "startedAt": "started", "completedAt": "ended", "attemptCount": 2,
            "errorCode": "INTERNAL", "errorMessage": "Request timed out", "original": "private-execution"
        ])
        let receipt = try #require(client.automationReceipt)
        let card = receipt.presentation(title: "Watch", words: english, processInterval: 60)
        #expect(card.status == "Failed")
        #expect(card.executionStatus == "failed")
        #expect(card.schedule?.value == "Monitored process exits")
        #expect(card.schedule?.note == "Check every 1 min")
        #expect(card.error == "Request timed out")
        #expect(card.summary.eventTime?.value == "ended")
        #expect(card.details.suffix(5).map(\.value) == ["scheduled", "queued", "started", "ended", "2"])
        #expect(card.fields.first?.value.contains("Check every 1 min") == true)
        #expect(card.fields.contains { $0.label == "First check" && $0.value == "delayed" })
        #expect(card.fields.suffix(5).map(\.value) == ["scheduled", "queued", "started", "ended", "2"])
        #expect(card.messages.map(\.label) == ["Trigger message", "Scheduled message"])
        #expect(card.messages.map(\.value) == ["Actual\n[link](file:///path)", "Original\n**literal**"])
        #expect(!card.copyText.contains("private-"))
        #expect(!card.copyText.contains("unknown_policy"))
    }

    @Test func duplicateAndEmptyContentDoesNotCreateExtraRows() throws {
        let stamp = "2026-12-12T22:00:00Z"
        let client = try message(plan: [
            "triggerType": "at", "runAt": stamp, "message": "Hello", "timezone": " ", "original": "{}"
        ], execution: [
            "status": "retry_wait", "triggerMessage": "Hello", "scheduledFor": stamp,
            "errorCode": "OBSERVER_TIMEOUT", "errorMessage": " \n", "original": "{}"
        ])
        let receipt = try #require(client.automationReceipt)
        let card = receipt.presentation(title: "Hello", words: english)
        #expect(card.title == english.automationTitle)
        #expect(card.summary.timeZone == nil)
        #expect(card.fields.map(\.label) == ["Schedule", "Expires at"])
        #expect(card.messages.map(\.value) == ["Hello"])
        #expect(card.error == "OBSERVER_TIMEOUT")
        #expect(card.copyText.components(separatedBy: "Hello").count == 2)
    }

    @Test func notificationAndSessionActionsNeedNoRawPayloadOrScheduledMessage() throws {
        let client = try message(plan: [
            "message": " \n", "original": "internal", "supplementalActions": [
                ["type": "localNotification", "title": "提醒", "text": "第一行\n第二行"],
                ["type": "activateSession"], ["type": "localNotification", "text": "另一条"],
                ["type": "future_action", "text": "internal"]
            ]
        ])
        let receipt = try #require(client.automationReceipt)
        let card = receipt.presentation(title: "检查", words: chinese)
        #expect(card.summary.action?.value == "激活会话")
        #expect(card.fields.contains { $0.label == "操作" && $0.value == "激活会话" })
        #expect(card.messages.map(\.label) == ["通知 · 提醒", "通知"])
        #expect(card.messages.map(\.value) == ["第一行\n第二行", "另一条"])
        #expect(!card.copyText.contains("internal"))
    }

    @Test func noDeadlineIsExplicitOnlyInCopyAndOnlyIntervalsRepeatIndefinitely() throws {
        for trigger in ["interval", "at"] {
            let client = try message(plan: ["triggerType": trigger, "intervalSeconds": 600,
                                            "expiresAt": NSNull(), "original": "{}"])
            let receipt = try #require(client.automationReceipt)
            let card = receipt.presentation(title: "提醒", words: chinese)
            #expect(card.summary.expiry == nil)
            #expect(!card.hasDetails)
            #expect(card.copyText.contains("不过期"))
            let fields = receipt.fields(chinese)
            let expiry = try #require(fields.first { $0.label == "过期时间" })
            #expect(expiry.value.contains("不过期"))
            #expect(expiry.value.contains("永久循环") == (trigger == "interval"))
            #expect(receipt.plan.message == nil)
        }
    }

    @Test func reportsTheSchedulerStatusWithoutInferringABusinessOutcome() throws {
        let record = #"{"actionResults":[{"status":"requested"}]}"#
        for (status, expected) in [("completed", "Scheduler completed"), ("expired", "Schedule expired"),
                                   ("failed", "Failed"), ("missed", "Missed run"), ("retry_wait", "Waiting to retry"),
                                   ("cancelled", "Cancelled"), ("queued", "Queued")] {
            let client = try message(plan: ["original": "{}"], execution: [
                "status": status, "attemptCount": 1, "original": record
            ])
            let receipt = try #require(client.automationReceipt)
            #expect(receipt.statusLabel(english) == expected)
            #expect(receipt.execution?.original == record)
            #expect(receipt.fields(english).contains { $0.label == "Attempts" && $0.value == "1" })
            let card = receipt.presentation(title: "Task", words: english)
            #expect(card.messages.isEmpty && card.error == nil)
            #expect(!card.copyText.contains("actionResults"))
        }
    }
}
