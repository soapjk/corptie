import Foundation
import Testing
@testable import CorptieClientCore

struct ConversationReplyProgressProjectionTests {
    private func message(_ id: String, type: String = "agentMessage", role: String? = "commentary",
                         status: String = "running", turn: String? = "turn", origin: String? = nil,
                         date: String? = nil, image: Bool = false, end: String? = nil) throws -> ClientMessage {
        var value: [String: Any] = ["id": id, "type": type, "text": String(repeating: id + "\n", count: 30), "turnStatus": status]
        value["turnId"] = turn; value["presentationRole"] = role; value["messageOrigin"] = origin
        value["createdAt"] = date; value["processEndedAt"] = end
        if image { value["images"] = [["managedPath": "chat-resources/test/image.png"]] }
        return try JSONDecoder().decode(ClientMessage.self, from: JSONSerialization.data(withJSONObject: value))
    }

    private func project(_ items: [ClientMessage]) -> ConversationReplyProgressProjection.Result<ClientMessage> {
        ConversationReplyProgressProjection.project(ConversationTimeline.makeEntries(from: items))
    }

    @Test func onlyAdjacentHostCoordinationFailuresFoldAndEveryOriginalRowRemainsAddressable() throws {
        func failure(_ n: Int) throws -> ClientMessage {
            let turn = "coordination:\(n)"
            return try message(turn + ":failure", type: "system", role: nil, status: "failed", turn: turn,
                               date: "2026-12-13T08:00:0\(n)Z")
        }
        let records = try (0..<8).map(failure)
        #expect(records.allSatisfy(ConversationReplyProgressProjection.isCoordinationFailure))
        let user = try message("coordination:1:failure", type: "userMessage", status: "failed", turn: "coordination:1")
        let image = try message("coordination:1:failure", type: "system", status: "failed", turn: "coordination:1", image: true)
        #expect(!ConversationReplyProgressProjection.isCoordinationFailure(user))
        #expect(!ConversationReplyProgressProjection.isCoordinationFailure(image))
        let group = project(records)
        #expect(group.entries.count == 1)
        #expect(group.entries.first?.coordinationFailures == records)
        #expect(group.entries.first?.messageItems == records)
        for record in records {
            #expect(group.resolveRowID("message:" + record.id) == group.entries.first?.id)
        }
        #expect(ConversationReplyProgressProjection.entries(group.entries) == group.entries)
        let boundary = try message("ordinary:failure", type: "system", role: nil, status: "failed", turn: "ordinary")
        let request = try message("coordination:request:reply", role: "final_answer", status: "failed", turn: "coordination:request")
        let separated = project([records[0], boundary, records[1], request, records[2], records[3]])
        #expect(separated.entries.map(\.coordinationFailures.count) == [1, 0, 1, 0, 2])
        #expect(project([]).entries.isEmpty)
    }

    @Test func pausedUserMessageDoesNotCreateAnEmptyWaitingProcess() throws {
        let message = try JSONDecoder().decode(ClientMessage.self, from: Data(#"{"id":"paused","type":"userMessage","text":"继续","status":"queued","turnId":"project:paused","turnStatus":"paused","userMessageStatus":"paused","queuedMessageOperationId":"operation","executionBlock":{"code":"VERIFICATION_BUDGET_EXHAUSTED","kind":"paused","message":"budget","instructionId":"i","sessionId":"s"}}"#.utf8))
        let value = project([message])
        #expect(!value.entries.contains { $0.isProcessGroup })
        #expect(message.cancellableQueuedMessageOperationID == "operation")
        #expect(message.executionBlock?.instructionId == "i")
    }

    @Test func authoritativeProcessingShowsTheExistingProcessCardBeforeAnyOutput() throws {
        func user(_ status: String) throws -> ClientMessage {
            let value: [String: Any] = ["id": "user", "type": "userMessage", "text": "request",
                "turnId": "turn", "turnStatus": status, "userMessageStatus": status]
            return try JSONDecoder().decode(ClientMessage.self, from: JSONSerialization.data(withJSONObject: value))
        }
        for state in ["queued", "preparing"] {
            #expect(project([try user(state)]).entries.map(\.id) == ["message:user"])
        }
        for state in ["failed", "cancelled"] {
            #expect(project([try user(state)]).entries.map(\.id) == ["message:user", "process:input:user"])
        }
        #expect(project([try user("consumed")]).entries.map(\.id) == ["message:user"])
        let running = try user("processing")
        let waiting = project([running])
        #expect(waiting.entries.map(\.id) == ["message:user", "process:input:user"])
        #expect(waiting.entries.last?.processReplyState == .running)
        let checklist = try message("checklist", type: "executionChecklist", role: nil, status: "completed")
        let withChecklist = project([running, checklist])
        #expect(withChecklist.entries.map(\.id) == ["message:user", "process:input:user", "message:checklist"])
        #expect(withChecklist.entries.first(where: { $0.isProcessGroup })?.processReplyState == .running)
        if case .process(_, let items) = waiting.entries.last?.kind { #expect(items.isEmpty) }
        else { Issue.record("Missing pending process card") }
        let commentary = try message("commentary")
        #expect(project([running, commentary]).entries.map(\.id) == ["message:user", "process:input:user", "message:commentary"])
        let step = try message("step", type: "mcpToolCall", role: nil)
        let started = project([running, step, commentary])
        #expect(started.entries.filter { $0.id == "process:input:user" }.count == 1)
        #expect(started.entries.map(\.id) == ["message:user", "process:input:user", "process:run:step", "message:commentary"])
        let final = try message("final", role: "final_answer", status: "completed")
        #expect(project([running, final]).entries.map(\.id) == ["message:user", "message:final"])
        #expect(project([running, step, final]).entries.map(\.id) == ["message:user", "process:input:user", "message:final"])
        #expect(ConversationReplyProgressProjection.entries(waiting.entries).map(\.id) == waiting.entries.map(\.id))
        let collaborationData: [String: Any] = ["id": "collaboration", "type": "userMessage", "text": "request",
            "turnId": "turn", "presentationRole": "collaboration", "userMessageStatus": "processing"]
        let collaboration = try JSONDecoder().decode(ClientMessage.self, from: JSONSerialization.data(withJSONObject: collaborationData))
        #expect(project([collaboration]).entries.allSatisfy { !$0.isProcessGroup })
        var inboundData = collaborationData
        inboundData["collaborationDirection"] = "inbound"
        let inbound = try JSONDecoder().decode(ClientMessage.self, from: JSONSerialization.data(withJSONObject: inboundData))
        #expect(project([inbound]).entries.map(\.id) == ["message:collaboration", "process:turn"])
        inboundData["collaborationDirection"] = "outbound"
        let outbound = try JSONDecoder().decode(ClientMessage.self, from: JSONSerialization.data(withJSONObject: inboundData))
        #expect(project([outbound]).entries.allSatisfy { !$0.isProcessGroup })
        for role in ["system_event", "automation"] {
            var notificationData = collaborationData
            notificationData["presentationRole"] = role
            let notice = try JSONDecoder().decode(ClientMessage.self, from: JSONSerialization.data(withJSONObject: notificationData))
            #expect(project([notice]).entries.map(\.id) == ["message:collaboration", "process:turn"])
        }
    }

    @Test(arguments: ["executionPlan", "executionChecklist", "plan"])
    func keepsOnePlanBesideTheProcessAndBeforeTheFinalAnswer(type: String) throws {
        let user = try message("user", type: "userMessage", role: nil)
        let plan = try message("plan", type: type, role: nil, status: "completed")
        let tool = try message("tool", type: "mcpToolCall", role: nil)
        let more = try message("more", type: "mcpToolCall", role: nil)
        let old = try message("old"), latest = try message("latest")
        let final = try message("answer", role: "final_answer", status: "completed")
        for items in [[user, plan, tool, old], [user, tool, old, plan, more],
                      [user, tool, old, more, latest, plan], [user, tool, old, more, plan, latest, final]] {
            let result = project(items)
            if items.contains(where: { $0.id == "answer" }) {
                #expect(result.entries.map(\.id) == ["message:user", "process:turn", "message:plan", "message:answer"])
            } else {
                #expect(result.entries.filter { $0.processLayout == .elapsed }.count == 1)
                let paragraphs = result.entries.filter { $0.id != "message:plan" && $0.processLayout != .elapsed }
                let expected = items.filter { $0.id != "plan" }.map { ($0.type == "mcpToolCall" ? "process:run:" : "message:") + $0.id }
                #expect(paragraphs.map(\.id) == expected)
                #expect(result.entries.filter { $0.id == "message:plan" }.count == 1)
            }
            #expect(result.resolveRowID("message:plan") == "message:plan")
            #expect(ConversationReplyProgressProjection.entries(result.entries).map(\.id) == result.entries.map(\.id))
        }
    }

    @Test func completionClosesLiveHistoryWithoutChangingRowOrLosingActions() throws {
        let step = try message("cmd", type: "commandExecution", role: nil)
        let note = try message("note")
        let prompt = try message("approval", type: "approval", role: nil)
        let live = project([step, note, prompt])
        #expect(live.entries.map(\.id) == ["process:turn", "process:run:cmd", "message:note", "message:approval"])
        let done = project([step, note, prompt, try message("answer", role: "final_answer", status: "completed")])
        #expect(done.entries.map(\.id) == ["process:turn", "message:approval", "message:answer"])
        #expect(done.entries[0].processDisclosureID() != live.entries[0].processDisclosureID())
        #expect(done.resolveRowID("message:note") == live.entries[0].id)
        #expect(ConversationReplyProgressProjection.entries(done.entries).map(\.id) == done.entries.map(\.id))
    }

    @Test func failureAfterStepsRetainsRequestReasonAndNeverReusesItAcrossTurns() throws {
        let user = try JSONDecoder().decode(ClientMessage.self, from: Data(
            #"{"id":"user","type":"userMessage","text":"check","turnId":"turn","turnStatus":"failed","processingError":"Remote lookup timed out"}"#.utf8))
        let tool = try message("step", type: "commandExecution", role: nil, status: "failed")
        let failure = try #require(project([user, tool]).entries.last)
        #expect(failure.processReplyState == .failed)
        #expect(failure.processFailureDetail == "Remote lookup timed out")
        let fresh = try message("other", type: "commandExecution", role: nil, status: "failed", turn: "other")
        #expect(project([user, fresh]).entries.last?.processFailureDetail == nil)
    }

    @Test func usesTurnDiagnosisButDoesNotPromoteAnIncidentalWarning() throws {
        let warning = try message("early", type: "warning", role: nil, status: "failed")
        let timeout = try message("provider-response-timeout:turn", type: "system", role: nil, status: "failed")
        let failureRow = project([timeout, warning]).entries.first(where: \.isProcessGroup)
        let failed = try #require(failureRow)
        #expect(failed.processFailureDetail == timeout.text.trimmingCharacters(in: .whitespacesAndNewlines))
        let cancelled = try message("stopped", type: "warning", role: nil, status: "cancelled")
        let stoppedRow = project([cancelled]).entries.first(where: \.isProcessGroup)
        let stopped = try #require(stoppedRow)
        #expect(stopped.processReplyState == .cancelled)
        #expect(stopped.processFailureDetail == nil)
    }

    @Test func onlyTheCurrentAnalysisRunsAcrossLiveGroupsAndWithinOneGroup() throws {
        var source: [ClientMessage] = []
        for index in 0..<20 {
            var thought = try message("r\(index)", type: "reasoning", role: nil)
            if index.isMultiple(of: 2) { thought.status = "inProgress" }
            source.append(thought)
            source.append(try message("note\(index)"))
        }
        var earlier = try message("earlier", type: "reasoning", role: nil)
        earlier.status = "running"
        source += [earlier, try message("current", type: "reasoning", role: nil)]
        let checklist = try message("plan", type: "executionChecklist", role: nil, status: "completed")
        func activeIDs(_ items: [ClientMessage]) -> [String] {
            project(items).entries.flatMap { entry -> [String] in
                guard case .process(_, let group) = entry.kind else { return [] }
                return ConversationExecutionProjection.steps(for: group, isReplyTail: entry.isReplyTail)
                    .filter { $0.state == .running }.map(\.id)
            }
        }
        #expect(activeIDs([earlier, checklist]) == ["earlier"])
        #expect(activeIDs(source) == ["current"])
        var blocked = earlier
        blocked.turnStatus = "blocked"
        #expect(activeIDs([blocked]).isEmpty)
        let answer = try message("answer", role: "final_answer")
        #expect(activeIDs(source + [answer]).isEmpty)
        for status in ["completed", "failed", "cancelled"] {
            let final = try message("final", role: "final_answer", status: status)
            #expect(activeIDs(source + [final]).isEmpty)
        }
    }

    @Test func newAnalysisDoesNotHideAnEarlierParallelCommand() throws {
        var thought = try message("thought", type: "reasoning", role: nil)
        thought.status = "inProgress"
        var slow = try message("slow", type: "commandExecution", role: nil)
        slow.status = "running"
        var fast = try message("fast", type: "commandExecution", role: nil)
        fast.status = "completed"
        let note = try message("note")
        let current = try message("current", type: "reasoning", role: nil)
        func summaries() -> [ExecutionToolLabel] {
            project([thought, slow, fast, note, current]).entries.compactMap { entry in
                guard case .process(_, let group) = entry.kind else { return nil }
                let steps = ConversationExecutionProjection.steps(for: group, isReplyTail: entry.isReplyTail)
                return ExecutionToolLabel(steps[...], live: entry.processReplyState == .running, language: "zh")
            }
        }
        #expect(summaries().map(\.title) == ["正在运行第 1 条命令", "正在分析"])
        slow.status = "completed"
        #expect(summaries().map(\.running) == [false, true])
    }

    @Test func runningKeepsEveryExplanationAndGroupsOnlyAdjacentCalls() throws {
        let old = try message("old"), latest = try message("latest")
        let tool = try message("tool", type: "mcpToolCall", role: nil)
        let other = try message("other", type: "commandExecution", role: nil)
        let last = try message("last", type: "commandExecution", role: nil)
        let source = [old, tool, other, latest, last]
        let result = project(source)
        #expect(result.entries.map(\.id) == ["process:turn", "message:old", "process:run:tool", "message:latest", "process:run:last"])
        #expect(result.entries.map(\.displayWeight) == [0, 1, 0, 0, 0])
        #expect(result.entries[0].processLayout == .elapsed)
        #expect(result.entries[1].messageItems.first?.text == old.text)
        guard case .process(_, let grouped) = result.entries[2].kind else { Issue.record("Missing group"); return }
        #expect(grouped.map(\.id) == ["tool", "other"])
        #expect(result.resolveRowID("message:other") == "process:run:tool")
        #expect(result.resolveRowID("message:old") == "message:old")
        #expect(result.resolveRowID("message:latest") == "message:latest")
        #expect(ConversationReplyProgressProjection.entries(result.entries) == result.entries)
        let done = project(source + [try message("answer", role: "final_answer", status: "completed")])
        #expect(done.resolveRowID("process:run:last") == "process:turn")
        #expect(done.resolveRowID("message:latest") == "process:turn")
        #expect(ConversationReplyProgressProjection.archivedProcess(forRowID: "process:run:tool", in: done.entries)?.id == "process:turn")
    }

    @Test(arguments: ["completed", "complete", "failed", "error", "cancelled", "canceled", "interrupted"])
    func terminalArchivesAllAndRemainsIdempotent(status: String) throws {
        let old = try message("old"), latest = try message("latest")
        let final = try message("final", role: "final_answer", status: status)
        let result = project([old, latest, final])
        #expect(result.entries.map(\.id) == ["process:commentary:old", "message:final"])
        let expected: ConversationProcessState = ["complete", "completed"].contains(status) ? .completed
            : (["failed", "error"].contains(status) ? .failed : .cancelled)
        #expect(result.entries[0].processReplyState == expected)
        #expect(result.entries[0].processReplyCompleted == (expected == .completed))
        let repeated = ConversationReplyProgressProjection.project(result.entries)
        #expect(repeated.entries.map(\.id) == result.entries.map(\.id))
        #expect(repeated.entries[0].processReplyState == expected)
        #expect(result.resolveRowID("message:latest") == result.entries[0].id)
    }

    @Test func scheduledMediaInteractionsAndUnknownMessagesStayIndependent() throws {
        let items = try [message("old"), message("scheduled", origin: "scheduled_task"),
            message("media", image: true), message("unknown", role: nil),
            message("question", type: "userInput", role: nil),
            message("approval", type: "approval", role: nil),
            message("choice", type: "choice", role: nil),
            message("system", type: "systemEvent", role: "system_event"),
            message("collab", type: "agentMessage", role: "collaboration", status: "completed"),
            message("final", role: "final_answer", status: "completed")]
        let result = project(items)
        for id in ["scheduled", "media", "unknown", "question", "approval", "choice", "system", "collab", "final"] {
            #expect(result.entries.contains { $0.id == "message:" + id })
        }
        #expect(result.resolveRowID("message:old")?.hasPrefix("process:") == true)
    }

    @Test func unknownTurnAndRoleAreNotHidden() throws {
        let result = project(try [message("one", turn: nil), message("two", turn: nil),
                                  message("final", role: "final_answer", status: "completed", turn: nil)])
        #expect(result.entries.map(\.id) == ["message:one", "message:two", "message:final"])
    }

    @Test func turnsAndUserBoundariesDoNotMerge() throws {
        let result = project(try [message("one", turn: "a"),
            message("user", type: "userMessage", role: nil, turn: "b"), message("two", turn: "b")])
        #expect(result.entries.map(\.id) == ["process:commentary:one", "message:one", "message:user", "process:commentary:two", "message:two"])
    }

    @Test func fullReplyClockIgnoresClosedToolSegmentsAndIncludesFinal() throws {
        var user = try message("user", type: "userMessage", role: nil, date: "2026-10-30T23:23:00Z")
        user.processStartedAt = "2026-10-31T00:00:00Z"
        let tool = try message("tool", type: "mcpToolCall", role: nil,
            date: "2026-10-31T00:00:01Z", end: "2026-10-31T00:00:02Z")
        let comment = try message("comment", date: "2026-10-31T00:00:03Z")
        let live = project([user, tool, comment])
        #expect(live.entries[1].processReplyState == .running)
        #expect(live.entries[1].replyStartedAt == user.processStartedAt)
        #expect(live.boundsByRowID[live.entries[1].id]?.startedAt == ConversationTimestampText.date(from: user.processStartedAt!))
        #expect(live.boundsByRowID[live.entries[1].id]?.endedAt == nil)
        let final = try message("final", role: "final_answer", status: "completed", date: "2026-10-31T00:00:10Z")
        let ended = project([user, tool, comment, final])
        let bounds = try #require(ended.boundsByRowID[ended.entries[1].id])
        #expect(bounds.startedAt == ConversationTimestampText.date(from: "2026-10-31T00:00:00Z"))
        #expect(bounds.endedAt?.timeIntervalSince(try #require(bounds.startedAt)) == 10)
        #expect(tool.processEndedAt == "2026-10-31T00:00:02Z")
    }

    @Test func segmentIdentitiesFollowLiveRunsThenResolveToHistory() throws {
        let first = try message("first", type: "mcpToolCall", role: nil)
        let second = try message("second", type: "mcpToolCall", role: nil)
        let source: [ConversationEntry<ClientMessage>] = [
            .init(kind: .process(turnId: "turn", items: [first])),
            .init(kind: .message(try message("explanation"))),
            .init(kind: .process(turnId: "turn:process-segment:1", items: [second]))]
        let result = ConversationReplyProgressProjection.project(source)
        #expect(result.resolveRowID("process:turn:process-segment:1") == "process:run:second")
        let final = try message("answer", role: "final_answer", status: "completed")
        let done = ConversationReplyProgressProjection.project(source + [.init(kind: .message(final))])
        #expect(done.resolveRowID("process:turn:process-segment:1") == "process:turn")
    }

    @Test func reusedTurnIDDoesNotMergeReplyClocksAcrossUserBoundaries() throws {
        let result = project(try [
            message("user:1", type: "userMessage", role: nil, date: "2026-10-31T00:00:00Z"),
            message("comment:1", status: "completed", date: "2026-10-31T00:00:01Z"),
            message("final:1", role: "final_answer", status: "completed", date: "2026-10-31T00:00:02Z"),
            message("user:2", type: "userMessage", role: nil, date: "2026-10-31T01:00:00Z"),
            message("comment:2", status: "completed", date: "2026-10-31T01:00:01Z"),
            message("final:2", role: "final_answer", status: "completed", date: "2026-10-31T01:00:03Z")])
        let cards = result.entries.filter(\.isProcessGroup)
        #expect(cards.count == 2)
        for (index, card) in cards.enumerated() {
            let bounds = try #require(result.boundsByRowID[card.id])
            #expect(bounds.endedAt?.timeIntervalSince(try #require(bounds.startedAt)) == Double(index + 1))
        }
    }

    @Test(arguments: ["2026-10-31T00:00:01Z", "2026-10-31T00:00:01.123Z", "2026-10-31T08:00:01+08:00", "2026-10-31T08:00:01.123+08:00"])
    func replyClockAcceptsSharedTimestampFormats(timestamp: String) throws {
        let result = project(try [message("comment", date: timestamp),
            message("final", role: "final_answer", status: "completed", date: timestamp)])
        let bounds = try #require(result.boundsByRowID[result.entries[0].id])
        let parsed = try #require(bounds.startedAt)
        let legacy = try #require(ConversationTimestampText.date(from: timestamp))
        // FormatStyle preserves sub-millisecond precision; ICU's formatter
        // rounds the same ISO value slightly differently in binary floating point.
        #expect(abs(parsed.timeIntervalSince(legacy)) < 0.000001)
        #expect(bounds.endedAt == bounds.startedAt)
    }

    @Test func projectionScalesAcrossResidentWindows() throws {
        for count in [1_000, 5_000, 10_000] {
            let formatter = ISO8601DateFormatter()
            let items = try (0..<count).map { index in
                try message("item:\(index)", role: index % 5 == 4 ? "final_answer" : "commentary",
                    status: "completed", turn: "turn:\(index / 5)",
                    date: formatter.string(from: Date(timeIntervalSince1970: 1_700_000_000 + Double(index))))
            }
            let base = ConversationTimeline.makeEntries(from: items)
            let clock = ContinuousClock()
            let groupingTime = clock.measure {
                #expect(ConversationReplyProgressProjection.entries(base).count == count / 5 * 2)
            }
            let elapsed = clock.measure {
                let result = ConversationReplyProgressProjection.project(base)
                #expect(result.entries.count == count / 5 * 2)
                #expect(result.rowIDsBySourceID.count >= count)
            }
            print("Reply progress projection \(count) items: grouping=\(groupingTime), full=\(elapsed)")
            // Record wall time, but do not turn contention on a shared build
            // host into a functional failure. Device frame/memory validation
            // remains a separate acceptance check, not a claim from this test.
        }
    }
}
