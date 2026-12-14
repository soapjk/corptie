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

    @Test func conditionUsesFiveCompactFieldsAndOmitsDiagnosticParameters() throws {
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
        #expect(card.fields.map(\.label) == ["执行计划", "时区", "创建时间", "过期时间", "执行策略"])
        #expect(card.fields.first?.value == "条件满足时执行 · 每 8 秒检查一次")
        #expect(card.fields.contains { $0.value.contains("22:47:50") })
        #expect(card.fields.contains { $0.value.contains("23:22:50") })
        #expect(card.fields.last?.value == "恢复后补一次 · 最多重试 5 次 · 超时 1 小时")
        #expect(card.messages.map(\.label) == ["计划消息"])
        #expect(!card.copyText.contains("internal"))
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
        #expect(card.error == "Request timed out")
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
        #expect(card.fields.contains { $0.label == "操作" && $0.value == "激活会话" })
        #expect(card.messages.map(\.label) == ["通知 · 提醒", "通知"])
        #expect(card.messages.map(\.value) == ["第一行\n第二行", "另一条"])
        #expect(!card.copyText.contains("internal"))
    }

    @Test func noDeadlineIsExplicitAndOnlyIntervalsRepeatIndefinitely() throws {
        for trigger in ["interval", "at"] {
            let client = try message(plan: ["triggerType": trigger, "intervalSeconds": 600,
                                            "expiresAt": NSNull(), "original": "{}"])
            let receipt = try #require(client.automationReceipt)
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
