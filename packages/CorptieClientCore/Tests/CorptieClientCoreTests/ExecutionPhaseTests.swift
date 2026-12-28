import XCTest
@testable import CorptieClientCore

final class ExecutionPhaseTests: XCTestCase {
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
        XCTAssertEqual(done.historyLabel(phases: [], languageCode: "zh"), "用时 1 分 18 秒 · 16 步")
        XCTAssertEqual(done.historyLabel(phases: [], languageCode: "en"), "Worked for 1m 18s · 16 steps")
        let failed = ConversationProcessPresentation(state: .failed, count: 2, duration: "1m 8s")
        XCTAssertEqual(failed.historyLabel(phases: [], languageCode: "zh"), "处理失败 · 1 分 8 秒 · 2 步")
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

    func testSharedSectionsExposeOnlyOpenedStepsAndKeepEarlierHeadingsReachable() {
        let steps = (0..<8).map { ConversationExecutionStep(id: "step-\($0)", kind: .action,
            state: $0 == 0 ? .failed : .completed, title: "Tool \($0)", detail: nil) }
        let phases = ExecutionPhase.project(steps)
        var disclosure = ExecutionPhaseDisclosure(phases: phases)
        func sections() -> ExecutionPhaseSections {
            ExecutionPhaseSections(steps: steps, phases: phases, disclosure: disclosure, language: "en")
        }

        XCTAssertEqual(sections().count, 5)
        XCTAssertTrue(sections()[0].title.contains("1 failed"))
        XCTAssertTrue(sections().allSatisfy { $0.visibleSteps.isEmpty })
        sections()[1].toggle(in: &disclosure)
        XCTAssertEqual(sections()[1].visibleSteps, 4..<5)
        sections()[0].toggle(in: &disclosure)
        XCTAssertEqual(sections().count, 8)
        XCTAssertEqual(sections()[4].visibleSteps, 4..<5)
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
