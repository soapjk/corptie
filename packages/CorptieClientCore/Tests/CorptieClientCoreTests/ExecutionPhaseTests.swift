import XCTest
@testable import CorptieClientCore

final class ExecutionPhaseTests: XCTestCase {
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
