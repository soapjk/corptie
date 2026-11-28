import Foundation
import Testing
@testable import CorptieClientCore

struct ConversationProcessPresentationTests {
    @Test func runningWithoutStepsShowsOnlyWorkingLabel() {
        for duration: String? in [nil, "", "0s", "30s"] {
            let empty = ConversationProcessPresentation(state: .running, count: 0,
                duration: duration, currentStepTitle: "Reasoning")
            #expect(empty.summary(languageCode: "zh-Hans") == "处理中")
            #expect(empty.summary(languageCode: "en") == "Working")
        }
        let failed = ConversationProcessPresentation(state: .failed, count: 0, duration: "30s")
        #expect(failed.summary(languageCode: "zh-Hans") == "出现错误")
        #expect(failed.summary(languageCode: "en") == "An error occurred")
        let active = ConversationProcessPresentation(state: .running, count: 1)
        #expect(active.summary(languageCode: "zh-Hans") == "处理中… · 1 步")
        #expect(active.summary(languageCode: "en") == "Working… · 1 step")
        #expect(ConversationProcessPresentation(state: .completed, count: 0)
            .summary(languageCode: "zh-Hans") == "已完成 · 0 步")
    }

    @Test(arguments: [(0.01, "0s"), (4.2, "4s"), (9.999, "10s"), (22.61, "23s"),
        (59.49, "59s"), (59.5, "1m 0s"), (59.999, "1m 0s"), (60.01, "1m 0s"),
        (3599.999, "1h 0m 0s"), (3661.234, "1h 1m 1s")])
    func wholeSecondsRoundBeforeMinuteAndHourSplitting(seconds: Double, expected: String) {
        let start = Date(timeIntervalSince1970: 1000)
        #expect(ConversationProcessPresentation.durationText(startedAt: start,
            endingAt: start.addingTimeInterval(seconds)) == expected)
    }

    @Test(arguments: ["running", "completed", "failed", "interrupted"])
    func everyProcessOutcomeUsesWholeSeconds(status: String) throws {
        let start = "2026-09-19T00:00:00Z"
        let end = "2026-09-19T00:00:22.610Z"
        var fields = ["id": "tool", "type": "commandExecution", "text": "result",
            "turnStatus": status, "processStartedAt": start]
        if status != "running" { fields["processEndedAt"] = end }
        let item = try JSONDecoder().decode(ClientMessage.self,
            from: JSONSerialization.data(withJSONObject: fields))
        let base = try #require(ISO8601DateFormatter().date(from: start))
        let duration = ConversationProcessPresentation.durationText(for: [item],
            now: base.addingTimeInterval(22.61))
        #expect(duration == "23s")
        let presentation = ConversationProcessPresentation(
            state: ConversationProcessPresentation.state(for: [item]), count: 6, duration: duration)
        let prefixes = ["running": ("Working for", "处理中"), "completed": ("Completed in", "已完成"),
            "failed": ("Execution failed after", "处理失败，耗时"), "interrupted": ("Execution stopped after", "已停止处理，耗时")]
        let prefix = try #require(prefixes[status])
        #expect(presentation.summary(languageCode: "en") == "\(prefix.0) 23s · 6 steps")
        #expect(presentation.summary(languageCode: "zh-Hans") == "\(prefix.1) 23秒 · 6 步")
        #expect(item.processStartedAt == start)
        #expect(item.processEndedAt == (status == "running" ? nil : end))
    }

    @Test func durationUsesProjectedBoundsAndDoesNotInventMissingTime() throws {
        func item(_ fields: [String: String]) throws -> ClientMessage {
            let data = try JSONSerialization.data(withJSONObject:
                ["id": "tool", "type": "commandExecution", "text": "result"].merging(fields) { _, next in next })
            return try JSONDecoder().decode(ClientMessage.self, from: data)
        }
        let start = "2026-09-19T00:00:00Z"
        let single = try item(["createdAt": start, "turnStatus": "completed"])
        #expect(ConversationProcessPresentation.durationText(for: [single]) == nil)
        let completed = try item(["createdAt": "2026-09-19T00:00:10Z", "turnStatus": "completed",
            "processStartedAt": start, "processEndedAt": "2026-09-19T00:01:12Z"])
        #expect(ConversationProcessPresentation.durationText(for: [completed]) == "1m 12s")
        #expect(ConversationProcessPresentation.durationText(for: [completed],
            now: Date(timeIntervalSince1970: 2_000_000_000)) == "1m 12s")
        let running = try item(["processStartedAt": start, "turnStatus": "running"])
        let base = try #require(ISO8601DateFormatter().date(from: start))
        for (seconds, expected) in [(0.01, "0s"), (4.2, "4s"), (17.0, "17s"),
                                    (60.0, "1m 0s"), (3660.0, "1h 1m 0s")] {
            #expect(ConversationProcessPresentation.durationText(for: [running],
                now: base.addingTimeInterval(seconds)) == expected)
        }
        #expect(ConversationProcessPresentation.durationText(for: [running],
            now: base.addingTimeInterval(-5)) == nil)
        #expect(ConversationProcessPresentation.startedAt(for: [running]) == base)
        #expect(ConversationProcessPresentation.durationText(for: [running], now: base) == "0s")
        #expect(ConversationProcessPresentation.elapsedRefreshInterval == 1.0)
        // The live label is a wall-clock read on a one-second cadence. A
        // sub-second repeating timer on the main thread regresses window drag.
        #expect(ConversationProcessPresentation.elapsedRefreshInterval >= 1.0)
        #expect(ConversationProcessPresentation.durationText(
            startedAt: base, endingAt: base.addingTimeInterval(5), showSeconds: true, fractionDigits: 0) == "5s")
        #expect(ConversationProcessPresentation.durationText(
            startedAt: base, endingAt: base.addingTimeInterval(59.6), showSeconds: true, fractionDigits: 0) == "1m 0s")
        #expect(ConversationProcessPresentation.durationText(
            startedAt: base, endingAt: base.addingTimeInterval(3_661), showSeconds: true, fractionDigits: 0) == "1h 1m 1s")
        #expect(ConversationProcessPresentation.durationText(
            startedAt: base, endingAt: base.addingTimeInterval(5)) == "5s")
        #expect(ConversationProcessPresentation.durationText(
            startedAt: base, endingAt: base.addingTimeInterval(6)) == "6s")
        #expect(ConversationProcessPresentation.durationText(
            startedAt: base, endingAt: base.addingTimeInterval(60), showSeconds: true) == "1m 0s")
        #expect(ConversationProcessPresentation.durationText(
            startedAt: base, endingAt: base.addingTimeInterval(3_660), showSeconds: true) == "1h 1m 0s")
        #expect(ConversationProcessPresentation.durationText(
            startedAt: base, endingAt: base.addingTimeInterval(3_661), showSeconds: true) == "1h 1m 1s")
        let invalid = try item(["createdAt": "bad-date", "turnStatus": "completed"])
        #expect(ConversationProcessPresentation.durationText(for: [invalid]) == nil)
    }

    @Test func outcomeUsesTurnLifecycleInsteadOfIndividualToolFailure() throws {
        for (turn, expected) in [("running", ConversationProcessState.running), ("completed", .completed),
                                  ("failed", .failed), ("interrupted", .cancelled)] {
            let data = try JSONSerialization.data(withJSONObject: ["id": "tool", "type": "commandExecution",
                "text": "output", "status": "failed", "turnStatus": turn])
            let item = try JSONDecoder().decode(ClientMessage.self, from: data)
            #expect(ConversationProcessPresentation.state(for: [item]) == expected)
        }
    }

    @Test func summariesKeepDesktopWordingAndDurationRules() {
        let completed = ConversationProcessPresentation(state: .completed, count: 3, duration: "1s")
        #expect(completed.summary(languageCode: "en") == "Completed in 1s · 3 steps")
        #expect(completed.summary(languageCode: "zh-Hans") == "已完成 1秒 · 3 步")
        #expect(ConversationProcessPresentation(state: .completed, count: 1, duration: "1m 12s")
            .summary(languageCode: "zh") == "已完成 1分钟 12秒 · 1 步")
        #expect(ConversationProcessPresentation(state: .completed, count: 1, duration: "1h 2m")
            .summary(languageCode: "zh") == "已完成 1小时 2分钟 · 1 步")
        #expect(ConversationProcessPresentation(state: .running, count: 2).summary == "Working… · 2 steps")
        #expect(ConversationProcessPresentation(state: .completed, count: 1).summary == "Completed · 1 step")
        #expect(ConversationProcessPresentation(state: .failed, count: 2, duration: "· 3s").summary == "Execution failed after 3s · 2 steps")
        #expect(ConversationProcessPresentation(state: .cancelled, count: 2).summary == "Execution stopped · 2 steps")
    }
}
