import XCTest
@testable import CorptieClientCore

final class ExecutionPhaseTests: XCTestCase {
    func testCommandOutcomeAndExitInLiveAndHistorySummaries() throws {
        func step(_ code: Int, outcome: String? = nil, result: String? = nil) -> ConversationExecutionStep {
            let failed = outcome != "no_matches"
            var tool = ConversationToolExecution(schemaVersion: 1, toolId: "run", name: "Command",
                status: failed ? "failed" : "completed", input: "rg -n pattern private", result: result)
            tool.exitCode = code
            tool.commandOutcome = outcome
            return .init(id: "run", kind: .action, state: failed ? .failed : .completed, title: "Command",
                         detail: nil, tool: tool, sourceType: "commandExecution")
        }
        let miss = step(1, outcome: "no_matches")
        let error = step(2, result: "private contents\npermission denied")
        for live in [true, false] {
            let label = ExecutionToolLabel(action: miss, live: live, language: "zh")
            XCTAssertEqual(label.title, "未找到匹配")
            XCTAssertEqual(label.exitStatus, "退出码 1")
            XCTAssertFalse(label.failed)
            XCTAssertEqual(ExecutionToolLabel([miss][...], live: live, language: "en")?.title, "No matches")
            let failure = try XCTUnwrap(ExecutionToolLabel([error, miss][...], live: live, language: "zh"))
            XCTAssertTrue(failure.failed)
            XCTAssertEqual(failure.preview, "rg · 退出码 2")
            let single = try XCTUnwrap(ExecutionToolLabel.summary([error][...], live: live, language: "zh"))
            XCTAssertTrue(single.isAction)
            XCTAssertEqual(single.title, "rg")
            XCTAssertEqual(single.preview, "退出码 2")
            XCTAssertEqual(single.stateLabel, "失败")
            XCTAssertEqual(ExecutionToolLabel.summary([step(1)][...], live: live, language: "en")?.preview, "Exit 1")
            XCTAssertEqual(ExecutionToolLabel([step(1)][...], live: live, language: "en")?.preview, "rg · Exit 1")
            let compound = tool("compound", name: "Bash", input: "echo $PATH; rg orca", state: .failed, result: "private output")
            let group = [miss, miss, compound]
            XCTAssertEqual(ExecutionToolLabel.summary(group[1...], live: live, language: "zh")?.preview, "命令 2")
        }
    }

    func testChecklistReceiptUsesOneSharedLabelAndNeverClearsAnotherCallFailure() throws {
        func step(_ id: String, state: ConversationExecutionStep.State, code: String? = nil,
                  recovered: Bool = false) throws -> ConversationExecutionStep {
            var tool = ConversationToolExecution(schemaVersion: 1, toolId: id, name: "corptie_execution_checklist_manage",
                status: code == nil ? "completed" : "failed", input: nil, result: code)
            tool.checklist = .init(action: "status", completedCount: 2, totalSteps: 4, errorCode: code,
                previousErrorCode: recovered ? "CHECKLIST_RESPONSE_LOST" : nil)
            let decoded = try JSONDecoder().decode(ConversationToolExecution.self, from: JSONEncoder().encode(tool))
            return .init(id: id, kind: .action, state: state, title: "Command", detail: nil,
                tool: decoded, sourceType: "commandExecution")
        }
        let success = try step("good", state: .completed)
        let failed = try step("bad", state: .failed, code: "CHECKLIST_ITEM_NOT_FOUND")
        let lost = try step("lost", state: .failed, code: "CHECKLIST_RESPONSE_LOST")
        let recovered = try step("ok", state: .completed, recovered: true)
        XCTAssertEqual(success.phaseCategory, .plan)
        XCTAssertFalse(success.isCommand)
        XCTAssertEqual(ExecutionToolLabel(action: success, live: false, language: "zh").title, "已更新清单 · 2/4")
        XCTAssertEqual(ExecutionToolLabel(action: lost, live: false, language: "zh").title, "清单更新待确认")
        XCTAssertEqual(ExecutionToolLabel(action: recovered, live: false, language: "zh").title, "已更新清单 · 已恢复 · 2/4")
        let summary = try XCTUnwrap(ExecutionToolLabel.summary([failed, success, recovered][...], live: false, language: "zh"))
        XCTAssertTrue(summary.failed)
        XCTAssertTrue(summary.title.contains("清单事项不存在"))
        XCTAssertEqual(summary.preview, "CHECKLIST_ITEM_NOT_FOUND")
        let command = ConversationExecutionStep(id: "shell", kind: .action, state: .failed,
            title: "corptie_execution_checklist_manage", detail: nil, sourceType: "commandExecution")
        XCTAssertTrue(command.isCommand)
        XCTAssertEqual(ExecutionPhase.project([success, command, recovered]).map(\.category), [.plan, .command, .plan])
    }

    func testCompactionIsTimedButNeverCountedOrOpenedAsATool() throws {
        let source = #"[{"id":"a","turnId":"t","type":"commandExecution","text":"pwd","turnStatus":"running"},{"id":"c","turnId":"t","type":"contextCompaction","text":"","durationMs":32812,"status":"completed","turnStatus":"running"},{"id":"b","turnId":"t","type":"commandExecution","text":"ls","turnStatus":"running"}]"#
        let items = try JSONDecoder().decode([ClientMessage].self, from: Data(source.utf8))
        let runs = ConversationReplyProgressProjection.entries(ConversationTimeline.entriesForTurn(items))
        XCTAssertEqual(runs.map(\.processLayout), [.elapsed, .tools, .tools, .tools])
        let steps = ConversationExecutionProjection.steps(for: items)
        let context = steps[1]
        XCTAssertTrue(context.isStatusOnly)
        XCTAssertFalse(context.isToolCall)
        XCTAssertFalse(ConversationProcessLayout.tools.hasDetails(steps: [context], failureDetail: nil))
        XCTAssertTrue(ConversationProcessLayout.turn.hasDetails(steps: steps, failureDetail: nil))
        let label = try XCTUnwrap(ExecutionToolLabel.summary(steps[1...1], live: true, language: "zh-Hans"))
        XCTAssertEqual(label.title, "上下文压缩")
        XCTAssertEqual(label.duration, "32.8 秒")
        XCTAssertTrue(label.isStatusOnly)
        let phases = ExecutionPhase.project(steps)
        XCTAssertEqual(phases.reduce(0) { $0 + $1.calls }, 2)
        var disclosure = ExecutionPhaseDisclosure(phases: phases)
        disclosure.toggle("item/c")
        for compact in [false, true] {
            let rows = ExecutionPhaseSections(steps: steps, phases: phases, layout: .turn, disclosure: disclosure,
                                              live: false, language: "zh", compact: compact)
            XCTAssertEqual(rows.map(\.id), ["item/a", "item/c", "item/b"])
            XCTAssertEqual(rows[1].label, label)
            XCTAssertFalse(rows[1].expanded)
            XCTAssertNil(rows[1].members)
            XCTAssertTrue(rows[1].visibleSteps.isEmpty)
        }
        let actual = tool("mcp", name: "example", input: "{}", result: "{}")
        XCTAssertTrue(ConversationProcessLayout.tools.hasDetails(steps: [actual], failureDetail: nil))
        XCTAssertTrue(actual.isToolCall)
    }

    func testContextCompactionStateDoesNotImplySuccessfulCompletion() {
        for state in [ConversationExecutionStep.State.running, .failed, .cancelled] {
            let step = ConversationExecutionStep(id: "c", kind: .context, state: state, title: "Context",
                detail: nil, sourceType: "contextCompaction")
            let label = ExecutionToolLabel(action: step, live: true, language: "zh")
            XCTAssertEqual(label.title, state == .running ? "正在压缩上下文" : "上下文压缩")
            XCTAssertEqual(label.stateLabel, state == .failed ? "失败" : state == .cancelled ? "已停止" : nil)
            XCTAssertEqual(label.failed, state == .failed)
            XCTAssertNil(label.duration)
        }
    }

    func testInlineCommandGroupDoesNotExposeCommandLinesOrKeepFinishedActionRunning() throws {
        let command = "export PATH=/private/bin; run-check"
        var steps = (0..<15).map { i in
            ConversationExecutionStep(id: "c\(i)", kind: .action, state: .completed,
                title: command, detail: nil, sourceType: "commandExecution")
        }
        let running = ConversationProcessPresentation(state: .running, count: steps.count)
        let completed = ExecutionPhase.project(steps)
        XCTAssertEqual(running.historyLabel(phases: completed, languageCode: "zh"), "已运行 15 条命令")
        XCTAssertNil(steps.last?.currentActionTitle)
        XCTAssertEqual(running.activityLabel(phases: completed, languageCode: "zh"), "处理中")

        let tool = try JSONDecoder().decode(ConversationToolExecution.self, from: Data(
            #"{"schemaVersion":1,"toolId":"last","name":"Bash","status":"running"}"#.utf8))
        steps[14] = .init(id: "c14", kind: .action, state: .running, title: command, detail: nil, tool: tool)
        let phases = ExecutionPhase.project(steps)
        XCTAssertEqual(phases.count, 1)
        XCTAssertEqual(running.historyLabel(phases: phases, languageCode: "en"), "15 commands")
        XCTAssertEqual(running.activityLabel(phases: phases, languageCode: "zh-Hans"), "正在运行命令")
        XCTAssertNil(steps[14].currentActionTitle)
        XCTAssertFalse(phases[0].label(first: steps[0], language: "en").contains(command))
        let single = try XCTUnwrap(ExecutionPhase.project([steps[14]]).first)
        XCTAssertFalse(single.label(first: steps[14], language: "zh").contains(command))
        XCTAssertTrue(ConversationExecutionProjection.plainText(for: steps).contains(command))
    }

    func testInlineLabelsUseOnlyRealStepsAndLocalizeElapsedTime() {
        let empty = ConversationProcessPresentation(state: .running, count: 0)
        XCTAssertNil(empty.historyLabel(phases: [], languageCode: "en"))
        XCTAssertEqual(empty.activityLabel(phases: [], languageCode: "zh"), "处理中")
        let done = ConversationProcessPresentation(state: .completed, count: 16, duration: "1m 18s")
        XCTAssertEqual(done.historyLabel(phases: [], languageCode: "zh"), "已完成 · 1 分 18 秒")
        XCTAssertEqual(done.historyLabel(phases: [], languageCode: "en"), "Worked for 1m 18s")
        let failed = ConversationProcessPresentation(state: .failed, count: 2, duration: "1m 8s")
        XCTAssertEqual(failed.historyLabel(phases: [], languageCode: "zh"), "处理失败 · 1 分 8 秒")
        let mixed = ConversationProcessPresentation(state: .running, count: 4,
            currentStepTitle: "Checking receipt", subagentCount: 1)
        XCTAssertEqual(mixed.activityLabel(phases: [], languageCode: "en"), "Checking receipt")
        XCTAssertEqual(mixed.historyLabel(phases: [], languageCode: "zh"), "执行过程 · 3 步 · 1 个子 agent")
    }

    func testGroupsOnlyAdjacentActionsAndKeepsTheirIdentities() {
        let types = ["webSearch", "imageView", "fileChange", "webSearch"]
        let steps = types.enumerated().map { index, type in
            ConversationExecutionStep(id: "s\(index)", kind: .action, state: index == 1 ? .failed : .completed,
                title: type, detail: index == 1 ? "Timed out" : nil, sourceType: type)
        }
        let phases = ExecutionPhase.project(steps)
        XCTAssertEqual(phases.map(\.id), ["s0", "s2", "s3"])
        XCTAssertEqual(phases.map(\.range), [0..<2, 2..<3, 3..<4])
        XCTAssertEqual(phases[0].label(first: steps[0], language: "zh"), "查找与读取 · 2 步 · 1 项失败 · Timed out")
        XCTAssertTrue(ExecutionPhase.project([]).isEmpty)
    }

    private func tool(_ id: String, name: String, input: String? = nil,
                      state: ConversationExecutionStep.State = .completed, result: String? = nil) -> ConversationExecutionStep {
        .init(id: id, kind: .action, state: state, title: name, detail: nil,
              tool: .init(schemaVersion: 1, toolId: id, name: name, status: "completed", input: input, result: result))
    }

    func testClockAndHistoryCountOnlyActualCallsAndNeverReplayActivity() throws {
        let note = ConversationExecutionStep(id: "note", kind: .context, state: .completed,
            title: "Assistant", detail: "Looking at the export.", sourceType: "agentMessage", isCommentary: true)
        let read = [tool("s", name: "grep"), tool("r", name: "Read", input: #"{"file_path":"/work/export.swift"}"#),
                    tool("r2", name: "read_file")]
        XCTAssertEqual(ExecutionToolLabel(read[...], live: true, language: "zh")?.title, "已搜索 1 次，读取 2 个文件")
        XCTAssertEqual(ExecutionToolLabel(read[1...1], live: true, language: "en")?.preview, "export.swift")
        let cmd = [tool("run", name: "Bash"), tool("cmd", name: "exec_command", input: "swift test --filter CSVExportTests", state: .running)]
        let label = try XCTUnwrap(ExecutionToolLabel(cmd[...], live: true, language: "zh"))
        XCTAssertEqual(label.title, "正在运行第 2 条命令")
        XCTAssertEqual(label.preview, "swift test --filter CSVExportTests")
        XCTAssertFalse(try XCTUnwrap(ExecutionToolLabel(cmd[...], live: false, language: "zh")).running)
        let steps = [note] + read + [ConversationExecutionStep(id: "summary", kind: .context, state: .completed,
            title: "Assistant", detail: "Running tests.", sourceType: "agentMessage", isCommentary: true)] + cmd
        let done = ConversationProcessPresentation(state: .completed, count: steps.count, duration: "1m 18s")
        let phases = ExecutionPhase.project(steps)
        XCTAssertEqual(done.historyLabel(phases: phases, languageCode: "zh"), "已完成 · 1 分 18 秒 · 5 次调用")
        XCTAssertEqual(done.historyLabel(phases: phases, languageCode: "en"), "Worked for 1m 18s · 5 calls")
        let failed = ConversationProcessPresentation(state: .failed, count: steps.count, duration: "1m 18s")
        XCTAssertEqual(failed.historyLabel(phases: phases, languageCode: "zh"), "处理失败 · 1 分 18 秒 · 5 次调用")
        let stopped = ConversationProcessPresentation(state: .cancelled, count: steps.count)
        XCTAssertEqual(stopped.historyLabel(phases: phases, languageCode: "en"), "Execution stopped · 5 calls")
        let log = ExecutionPhaseSections(steps: steps, phases: phases, layout: .turn,
            disclosure: .init(phases: phases), live: false, language: "zh")
        XCTAssertEqual(log.map(\.id), ["body/note", "group/s", "body/summary", "group/run"])
        XCTAssertEqual(log.flatMap(\.visibleSteps), [0, 4])
    }

    func testCompletionMetricsSeparateElapsedTimeFromActualCallCount() {
        let note = ConversationExecutionStep(id: "note", kind: .context, state: .completed,
            title: "Checking", detail: nil, isCommentary: true)
        let calls = (0..<35).map { tool("call-\($0)", name: "Read") }
        func metrics(_ time: String?, _ steps: [ConversationExecutionStep], _ language: String) -> String {
            ConversationProcessPresentation(state: .completed, count: steps.count, duration: time)
                .completionMetrics(phases: ExecutionPhase.project(steps), languageCode: language)
        }
        XCTAssertEqual(metrics("5m 0s", [note] + calls, "zh-Hans"), "5 分钟 · 35 次调用")
        XCTAssertEqual(metrics("1h 0m 0s", [note], "zh"), "1 小时")
        XCTAssertEqual(metrics("1m 8s", [note, calls[0]], "en"), "1m 8s · 1 call")
        XCTAssertEqual(metrics(nil, calls, "en"), "35 calls")
        XCTAssertEqual(metrics(nil, [note], "zh"), "")
    }

    func testStillRunningParallelCommandWinsAndPreviewNeverForwardsBootstrapOrOutput() throws {
        let commands = [
            tool("a", name: "Bash", input: "export PATH=/private/bin; git status", state: .running),
            tool("b", name: "Bash", input: "swift test --token secret", result: "secret")]
        let active = try XCTUnwrap(ExecutionToolLabel(commands[...], live: true, language: "zh"))
        XCTAssertEqual(active.title, "正在运行第 1 条命令")
        XCTAssertTrue(active.running)
        XCTAssertNil(active.preview)
        XCTAssertEqual(ExecutionToolLabel(commands[1...], live: true, language: "en")?.preview, "swift test")
        let failed = [tool("c", name: "Bash", state: .failed, result: "Build timed out\nfull result")]
        let failure = try XCTUnwrap(ExecutionToolLabel(failed[...], live: true, language: "zh"))
        XCTAssertTrue(failure.failed)
        XCTAssertFalse(failure.running)
        XCTAssertEqual(failure.preview, "Build timed out")
        XCTAssertNil(ExecutionToolLabel([][...], live: true, language: "en"))
    }

    func testGatewaySummariesUseOnlyTheOuterBusinessTool() {
        let call = tool("mcp", name: "mcp__ctc__corptie_tool_call",
            input: #"{"tool":"corptie_project_list","arguments":{"tool":"not_real","query":"private"}}"#, state: .running)
        let label = ExecutionToolLabel([call][...], live: true, language: "zh-Hans")
        XCTAssertEqual(label?.title, "正在查询项目")
        XCTAssertNil(label?.preview)
        let malformed = tool("mcp", name: "ctc.corptie_tool_call", input: #"{"tool":"partial"#)
        XCTAssertEqual(ExecutionToolLabel([malformed][...], live: true, language: "zh")?.title, "已调用工具")
    }

    func testWrappedHostToolsNeverInflateCommandCountInLongRuns() throws {
        let steps = (0..<512).map { index -> ConversationExecutionStep in
            let shell = index.isMultiple(of: 2)
            var item = ConversationToolExecution(schemaVersion: 1, toolId: String(index),
                name: shell ? "Command" : "corptie_project_list", status: "completed",
                input: nil, result: String(repeating: "x", count: 2000))
            item.gateway = !shell
            return .init(id: item.toolId, kind: .action, state: .completed, title: "Command", detail: nil,
                         tool: item, sourceType: "commandExecution")
        }
        let phases = ExecutionPhase.project(steps)
        XCTAssertEqual(steps.filter(\.isCommand).count, 256)
        XCTAssertEqual(ExecutionToolLabel(action: steps[1], live: false, language: "zh").title, "查询项目")
        let initial = ExecutionPhaseDisclosure(phases: phases)
        let compact = ExecutionPhaseSections(steps: steps, phases: phases, layout: .tools,
            disclosure: initial, live: false, language: "zh", compact: true)
        XCTAssertEqual(compact.count, 1)
        XCTAssertEqual(compact[0].members, steps.indices)
        XCTAssertTrue(compact[0].visibleSteps.isEmpty)
        var state = initial
        state.toggle("item/255")
        let desktop = ExecutionPhaseSections(steps: steps, phases: phases, layout: .tools,
            disclosure: state, live: false, language: "zh")
        XCTAssertEqual(desktop.flatMap(\.visibleSteps), [255])
    }

    func testSingleCallOpensDirectlyAndGroupOnlyMountsSelectedDetails() {
        let first = tool("first", name: "Bash")
        let second = tool("second", name: "Bash")
        let phases = ExecutionPhase.project([first, second])
        var disclosure = ExecutionPhaseDisclosure(phases: phases)
        func rows(_ steps: [ConversationExecutionStep], _ layout: ConversationProcessLayout) -> ExecutionPhaseSections {
            ExecutionPhaseSections(steps: steps, phases: ExecutionPhase.project(steps), layout: layout,
                disclosure: disclosure, live: layout == .tools, language: "en")
        }
        XCTAssertEqual(rows([first], .tools).map(\.id), ["body/first"])
        let steps = [first, second]
        XCTAssertEqual(rows(steps, .tools).map(\.id), ["item/first", "item/second"])
        XCTAssertEqual(rows(steps, .turn).map(\.id), ["group/first"])
        rows(steps, .turn)[0].toggle(in: &disclosure)
        XCTAssertTrue(rows(steps, .turn).flatMap(\.visibleSteps).isEmpty)
        rows(steps, .turn)[2].toggle(in: &disclosure)
        XCTAssertEqual(rows(steps, .turn).flatMap(\.visibleSteps), [1])
        rows(steps, .turn)[0].toggle(in: &disclosure)
        XCTAssertTrue(rows(steps, .turn).flatMap(\.visibleSteps).isEmpty)
    }

    func testCompactRunKeepsAllTwelveCallsAndUsesOnlyOneCount() throws {
        let commands = ["rg -n 'deleteSession' Sources", "sed -n '10,20p' /tmp/SessionMenu.swift", "git status --short"]
        let steps = (0..<12).map { tool("s\($0)", name: "Bash", input: commands[$0 % commands.count]) }
        let phases = ExecutionPhase.project(steps)
        let state = ExecutionPhaseDisclosure(phases: phases)
        let header = try XCTUnwrap(ExecutionToolLabel.summary(steps[...], live: true, language: "zh"))
        XCTAssertEqual(header.title, "已运行 12 条命令")
        let mobile = ExecutionPhaseSections(steps: steps, phases: phases, layout: .tools,
            disclosure: state, live: true, language: "zh", compact: true)
        XCTAssertEqual(mobile.count, 1)
        XCTAssertEqual(mobile.first?.members, 0..<12)
        XCTAssertTrue(mobile.flatMap(\.visibleSteps).isEmpty)
        let desktop = ExecutionPhaseSections(steps: steps, phases: phases, layout: .tools,
            disclosure: state, live: true, language: "zh")
        XCTAssertEqual(desktop.count, 12)
        XCTAssertTrue(desktop.allSatisfy { $0.nested && $0.label?.isAction == true })
        XCTAssertEqual(desktop.prefix(3).compactMap { $0.label?.title }, ["搜索", "读取", ""])
        XCTAssertEqual(desktop.prefix(3).compactMap { $0.label?.preview }, ["deleteSession", "SessionMenu.swift", "git status --short"])
        XCTAssertEqual(ExecutionToolLabel.summary(steps[1...1], live: true, language: "zh")?.title, "读取")
    }

    func testCompactTranscriptUsesCommentaryBoundariesAndKeepsSingleActionsDirect() throws {
        let note = ConversationExecutionStep(id: "note", kind: .context, state: .completed, title: "检查菜单",
                                             detail: nil, isCommentary: true)
        let steps = [tool("a", name: "Read"), note] + (0..<10).map { tool("b\($0)", name: $0.isMultiple(of: 2) ? "Bash" : "Read") }
        let phases = ExecutionPhase.project(steps)
        var disclosure = ExecutionPhaseDisclosure(phases: phases)
        func sections() -> ExecutionPhaseSections {
            ExecutionPhaseSections(steps: steps, phases: phases, layout: .turn,
                disclosure: disclosure, live: false, language: "zh", compact: true)
        }
        XCTAssertEqual(sections().map(\.id), ["item/a", "body/note", "group/b0"])
        XCTAssertEqual(sections()[0].members, 0..<1)
        XCTAssertEqual(sections()[1].visibleSteps, 1..<2)
        sections()[2].toggle(in: &disclosure)
        XCTAssertEqual(sections().last?.members, 2..<12)
        XCTAssertEqual(sections()[2].label?.title, "10 次工具调用")
        XCTAssertEqual(ExecutionToolLabel.summary(steps[2...], live: true, language: "zh", compact: true)?.title,
                       sections()[2].label?.title)
        XCTAssertEqual(ExecutionToolLabel.summary(steps[2...], live: false, language: "zh")?.title, "已调用工具 10 次")
        let repeated = (0..<16).map { tool("read-\($0)", name: "Read") }
        let readGroup = try XCTUnwrap(ExecutionToolLabel.summary(repeated[...], live: false, language: "zh", compact: true))
        XCTAssertEqual(readGroup.title, "16 次工具调用")
        XCTAssertEqual(readGroup.symbol, sections()[2].label?.symbol)
        let failed = [steps[2], tool("failure", name: "Read", state: .failed, result: "Missing file")]
        let failure = try XCTUnwrap(ExecutionToolLabel.summary(failed[...], live: false, language: "en", compact: true))
        XCTAssertTrue(failure.failed)
        XCTAssertEqual(failure.preview, "Missing file")
    }

    func testLeafPreviewNeverUsesArbitraryShellArgumentsOrOutput() throws {
        for input in ["export KEY=secret; git status", "curl --token abc", "env PASS=secret", "rg sk-secret"] {
            let step = tool("cmd", name: "exec_command", input: input, state: .failed, result: "sensitive output")
            let label = ExecutionToolLabel(action: step, live: false, language: "zh", ordinal: 4)
            XCTAssertTrue(label.failed)
            XCTAssertEqual(label.stateLabel, "失败")
            XCTAssertFalse([label.title, label.preview].compactMap { $0 }.joined().contains("secret"))
            XCTAssertFalse(label.preview?.contains("output") == true)
            XCTAssertNil(label.duration)
            XCTAssertNil(label.exitStatus)
        }
        let metadata = try JSONDecoder().decode(ConversationToolExecution.self, from: Data(
            #"{"schemaVersion":1,"name":"Bash","toolId":"t","status":"completed","durationMs":320,"exitCode":0}"#.utf8))
        let step = ConversationExecutionStep(id: "t", kind: .action, state: .completed, title: "Bash", detail: nil, tool: metadata)
        let label = ExecutionToolLabel(action: step, live: false, language: "zh")
        XCTAssertEqual(label.duration, "320 ms")
        XCTAssertEqual(label.exitStatus, "退出码 0")
        XCTAssertNil(label.stateLabel)
    }

    func testEarlierFailuresRemainReachableWithoutMountingAllDetails() {
        let steps = (0..<8).map { ConversationExecutionStep(id: "step-\($0)", kind: .action,
            state: $0 == 0 ? .failed : .completed, title: "Tool \($0)", detail: nil) }
        let phases = ExecutionPhase.project(steps)
        var disclosure = ExecutionPhaseDisclosure(phases: phases)
        func sections() -> ExecutionPhaseSections {
            ExecutionPhaseSections(steps: steps, phases: phases, layout: .tools,
                disclosure: disclosure, live: true, language: "en")
        }
        XCTAssertEqual(sections().count, 5)
        XCTAssertTrue(sections()[0].label?.title.contains("1 failed") == true)
        XCTAssertTrue(sections().allSatisfy { $0.visibleSteps.isEmpty })
        sections()[1].toggle(in: &disclosure)
        XCTAssertEqual(sections().flatMap(\.visibleSteps), [4])
        sections()[0].toggle(in: &disclosure)
        XCTAssertEqual(sections().count, 9)
        XCTAssertEqual(sections().flatMap(\.visibleSteps), [4])
    }

    func testReadingWindowDoesNotMoveWhenNewStepsArrive() {
        let steps = (0..<10).map { ConversationExecutionStep(id: "s\($0)", kind: .action, state: .completed,
            title: "Tool \($0)", detail: nil) }
        var phases = ExecutionPhase.project(Array(steps.prefix(7)))
        var state = ExecutionPhaseDisclosure(phases: phases)
        XCTAssertEqual(state.hiddenCount(in: phases), 3)
        state.toggle("s4")
        phases = ExecutionPhase.project(steps)
        XCTAssertEqual(state.hiddenCount(in: phases), 3)
        XCTAssertTrue(state.expanded.contains("s4"))
        state.showEarlier()
        XCTAssertEqual(state.hiddenCount(in: phases), 0)
    }
}
