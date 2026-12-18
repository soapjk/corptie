import Foundation
import Testing
@testable import CorptieClientCore

struct AutomationGroupTests {
    typealias Entry = ConversationEntry<ClientMessage>
    typealias Group = ConversationAutomationGroup<ClientMessage>
    private let zh = ConversationEventText(languageCode: "zh-Hans")

    private func receipt(_ id: String, _ automation: String?, _ status: String? = nil,
                         at time: String = "2026-12-17T12:30:00Z", error: String? = nil) throws -> ClientMessage {
        var body: [String: Any] = ["schemaVersion": 1, "revision": id + (status ?? "created"),
            "plan": ["original": "private plan", "message": "literal **message**"]]
        if let status {
            var execution = ["status": status, "original": "private execution"]
            execution["errorMessage"] = error
            body["execution"] = execution
        }
        var fields: [String: Any] = ["id": id, "turnId": id, "type": "automationEvent", "text": "",
            "createdAt": time, "automationName": "Same name", "automationReceipt": body]
        if let automation { fields["automationId"] = automation }
        if let status { fields["automationRunId"] = id; fields["automationRunStatus"] = status }
        return try JSONDecoder().decode(ClientMessage.self, from: JSONSerialization.data(withJSONObject: fields))
    }

    private func project(_ source: [ClientMessage]) -> [Entry] {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(secondsFromGMT: 0)!
        return Group.grouping(source.map { Entry(kind: .message($0)) }, calendar: calendar)
    }

    @Test func sixReceiptsKeepThreeIndependentItemsAndAllOriginalAnchors() throws {
        let messages = try (1...3).flatMap { id in
            [try receipt("created-\(id)", "\(id)"), try receipt("run-\(id)", "\(id)", "running")]
        }
        #expect(try JSONDecoder().decode(ClientMessage.self, from: JSONEncoder().encode(messages[1])).automationId == "1")
        let entries = project(messages)
        #expect(entries.count == 1)
        #expect(entries[0].messageItems == messages)
        #expect(entries[0].displayWeight == 1)
        let group = try #require(entries.first?.automationGroup)
        #expect(group.sections.map(\.indices) == [[0, 1], [2, 3], [4, 5]])
        let projection = ConversationReplyProgressProjection.project(entries)
        for message in messages {
            #expect(projection.resolveRowID("message:" + message.id) == "message:created-1")
        }
        var expanded: Set<String> = []
        let collapsed = group.rows(expanded: expanded)
        #expect(collapsed.count == 1)
        #expect(collapsed[0].label(zh) == "自动化 · 3 项处理中")
        group.toggle(collapsed[0].key, in: &expanded)
        let opened = group.rows(expanded: expanded)
        #expect(opened.count == 4)
        #expect(opened[0].label(zh) == "自动化 · 3 项 · 6 条记录")
        group.toggle(opened[2].key, in: &expanded)
        group.toggle(opened[3].key, in: &expanded)
        let details = group.rows(expanded: expanded)
        #expect(details.count == 8)
        #expect(details.contains { $0.id == "automation-record:run-2" && $0.expanded })
        #expect(details.contains { $0.id == "automation-record:created-3" && !$0.expanded })
        #expect(!details.contains { $0.id == "automation-record:run-1" })
        group.toggle(opened[0].key, in: &expanded)
        #expect(group.rows(expanded: expanded) == collapsed)
        group.toggle(opened[0].key, in: &expanded)
        #expect(group.rows(expanded: expanded) == details)
    }

    @Test func neverCrossesActionsProseRemindersOrLocalMidnight() throws {
        let first = try receipt("a", "one", at: "2026-12-17T00:01:00Z")
        let second = try receipt("b", "one", "running", at: "2026-12-17T23:59:59Z")
        let third = try receipt("c", "one", "completed", at: "2026-12-18T00:00:00Z")
        #expect(project([]).isEmpty)
        #expect(project([first])[0].automationGroup == nil)
        #expect(project([first, second, third]).map(\.id) == ["message:a", "message:c"])
        for type in ["userMessage", "agentMessage", "approval", "choice", "userInput", "collaborationConfirmation",
                     "systemEvent", "executionPlan", "automationEvent"] {
            let source = try JSONSerialization.data(withJSONObject: [
                "id": "barrier", "type": type, "text": "visible", "automationId": "one"])
            let barrier = try JSONDecoder().decode(ClientMessage.self, from: source)
            #expect(project([first, barrier, second]).count == 3)
        }
        var reminder = try receipt("actual-reminder", "one")
        reminder.messageOrigin = "scheduled_task"
        #expect(project([first, reminder, second]).count == 3)
        let process = Entry(kind: .process(turnId: "t", items: []))
        #expect(Group.grouping(project([first]) + [process] + project([second])).count == 3)
    }

    @Test func localDayBoundaryUsesTheInstantAndAcceptsFractionalSeconds() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try #require(TimeZone(secondsFromGMT: 8 * 3600))
        let messages = [
            try receipt("a", "job", at: "2026-12-17T23:30:00+08:00"),
            try receipt("b", "job", at: "2026-12-17T15:59:59.999Z"),
            try receipt("c", "job", at: "2026-12-17T16:00:00.000Z"),
            try receipt("d", "job", at: "2026-12-18T00:00:01+08:00")
        ]
        let entries = Group.grouping(messages.map { Entry(kind: .message($0)) }, calendar: calendar)
        #expect(entries.map { $0.messageItems.map(\.id) } == [["a", "b"], ["c", "d"]])
        let group = try #require(entries.first?.automationGroup)
        guard case .section(_, let time, _, _) = group.rows(expanded: [group.key])[1].content else {
            Issue.record("Expected a section with the last event time")
            return
        }
        let date = try #require(time)
        #expect(calendar.component(.hour, from: date) == 23)
        #expect(calendar.component(.second, from: date) == 59)
    }

    @Test func manyFailuresKeepSummaryBoundedAndLastRecordReachable() throws {
        let messages = try (0..<100).map { try receipt("run:\($0)", "job:\($0)", "failed", error: "reason \($0)") }
        let group = try #require(project(messages).first?.automationGroup)
        let header = group.rows(expanded: [])[0]
        #expect(header.label(zh) == "自动化 · 100 项失败")
        #expect(header.alerts.count == 2)
        #expect(header.additionalAlerts == 98)
        var expanded = Set<String>()
        let target = try #require(group.reveal("run:99", in: &expanded))
        let rows = group.rows(expanded: expanded)
        #expect(rows.contains { $0.id == target && $0.expanded })
        group.toggle(try #require(rows.last?.key), in: &expanded)
        let other: Set<String> = ["unrelated", "automation-group:run:100", "scheduled-trigger:run:100",
                                  "automation-more:24:automation-group:run:100"]
        #expect(group.disclosureKeys(in: expanded.union(other)) == expanded)
        #expect(group.disclosureKeys(in: expanded.subtracting([group.key])).isEmpty)
    }

    @Test func missingIdentityLegacyAndRedeliveryStaySafe() throws {
        let unknown = [try receipt("a", nil), try receipt("b", "  ")]
        let legacy = try JSONDecoder().decode(ClientMessage.self, from: Data(
            #"{"id":"old","type":"automationEvent","text":"original","automationEventType":"ScheduledSessionTaskCreated"}"#.utf8))
        let records = try #require(project(unknown + [legacy]).first?.automationGroup)
        #expect(records.sections.count == 3)
        #expect(records.rows(expanded: [])[0].label(zh) == "自动化 · 3 条记录")
        let created = try receipt("c", "job")
        let failed = try receipt("r", "job", "failed", error: String(repeating: "problem ", count: 300))
        let retried = try receipt("r", "job", "retry_wait")
        let result = try #require(project([created, retried, failed]).first?.automationGroup)
        #expect(result.items.count == 2)
        let header = result.rows(expanded: [])[0]
        #expect(header.alerts.count == 1)
        #expect(header.alerts.first?.reason?.hasPrefix("problem") == true)
        #expect((header.alerts.first?.reason?.count ?? 0) <= 161)
        #expect(!header.label(zh).contains("private"))
        for status in ["expired", "missed", "skipped", "failed"] {
            let event = try receipt("r", "job", status)
            #expect(project([created, event]).first?.automationGroup?.rows(expanded: []).first?.alerts.count == 1)
        }
        let completed = try receipt("r", "job", "completed")
        let updated = try #require(project([created, completed]).first?.automationGroup)
        #expect(updated.revision != result.revision)
        #expect(updated.rows(expanded: [])[0].alerts.isEmpty)
        #expect(updated.rows(expanded: [])[0].label(zh) == "自动化 · 1 项调度已完成")
        #expect(updated.rows(expanded: [])[0].label(.init(languageCode: "en")).contains("scheduler completed"))
        let retry = try #require(project([created, retried]).first?.automationGroup)
        #expect(retry.rows(expanded: [])[0].label(zh).contains("等待重试"))
    }

    @Test func growingAndPrependingKeepTheReadersOpenDetails() throws {
        let first = try receipt("c", "job")
        let run = try receipt("r", "job", "running")
        let prior = try receipt("old", "job")
        let pair = project([first, run])
        let carried = Group.preservingDisclosure(["scheduled-trigger:c"], from: project([first]), to: pair)
        let withHistory = project([prior, first, run])
        let group = try #require(withHistory.first?.automationGroup)
        var expanded = Group.preservingDisclosure(carried, from: pair, to: withHistory)
        #expect(group.rows(expanded: expanded).contains { $0.id == "automation-record:c" && $0.expanded })
        group.toggle(group.key, in: &expanded)
        let next = project([prior, first, run, try receipt("d", "next")])
        let closed = Group.preservingDisclosure(expanded, from: withHistory, to: next)
        #expect(next[0].automationGroup?.rows(expanded: closed).count == 1)
    }

    @Test func tenThousandMixedRowsRetainSourceOrderWithBoundedPresentation() throws {
        var source: [Entry] = []
        source.reserveCapacity(10_000)
        for i in 0..<10_000 {
            let id = "m\(i)"
            let message = i.isMultiple(of: 100) ? ClientMessage(id: id, text: id)
                : try receipt(id, "job\(i / 2)", "running")
            source.append(.init(kind: .message(message)))
        }
        let start = ContinuousClock.now
        let grouped = Group.grouping(source)
        let elapsed = start.duration(to: .now)
        print("Automation grouping 10000 -> \(grouped.count) rows in \(elapsed)")
        #expect(grouped.count == 200)
        let retained = grouped.flatMap(\.messageItems).map(\.id)
        #expect(retained == (0..<10_000).map { "m\($0)" })
        #expect(grouped.compactMap(\.automationGroup).allSatisfy { $0.rows(expanded: []).count == 1 })
    }

    @Test func largeGroupsPageBothAxesAndJumpDirectlyToOffscreenDetails() throws {
        let entries = try (0..<1_000).map { try receipt("r\($0)", "task\($0)", "running") }
        let group = try #require(project(entries).first?.automationGroup)
        #expect(group.rows(expanded: []).count == 1)
        var expanded: Set<String> = [group.key]
        let page = group.rows(expanded: expanded)
        #expect(page.count == 26)
        group.toggle(try #require(page.last?.key), in: &expanded)
        #expect(group.rows(expanded: expanded).count == 50)
        let target = group.reveal("r999", in: &expanded)
        let focused = group.rows(expanded: expanded)
        #expect(focused.count == 52)
        #expect(focused.contains { $0.id == target && $0.expanded })
        #expect(Set(focused.map(\.id)).count == focused.count)
        let runs = entries.map { message in
            var message = message
            message.automationId = "recurring"
            return message
        }
        let history = try #require(project(runs).first?.automationGroup)
        #expect(history.rows(expanded: [])[0].label(zh).contains("1000 次运行"))
        var open: Set<String> = []
        #expect(history.reveal("r0", in: &open) == "automation-record:r0")
        let details = history.rows(expanded: open)
        #expect(details.count == 12)
        #expect(details.contains { $0.id == "automation-record:r0" && $0.expanded })
        history.toggle(try #require(details.last?.key), in: &open)
        #expect(history.disclosureKeys(in: open) == open)
        #expect(history.rows(expanded: open).count == 20)
        #expect(history.reveal("absent", in: &open) == nil)
    }
}
