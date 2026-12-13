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
        #expect(fields.contains { $0.label == "最多重试次数" && $0.value == "0" })
        #expect(fields.contains { $0.label == "错过执行时" && $0.value == "跳过" })
        #expect(try JSONDecoder().decode(ClientMessage.self, from: JSONEncoder().encode(client)).automationReceipt == receipt)
        #expect(try message(plan: plan, type: "userMessage").automationReceipt == nil)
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
                                   ("failed", "Failed"), ("missed", "Missed run"), ("retry_wait", "Waiting to retry")] {
            let client = try message(plan: ["original": "{}"], execution: [
                "status": status, "attemptCount": 1, "original": record
            ])
            let receipt = try #require(client.automationReceipt)
            #expect(receipt.statusLabel(english) == expected)
            #expect(receipt.execution?.original == record)
            #expect(receipt.fields(english).contains { $0.label == "Attempts" && $0.value == "1" })
        }
    }
}
