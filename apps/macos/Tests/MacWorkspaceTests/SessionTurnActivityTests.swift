import Testing
import CorptieClientCore
@testable import CorptieMac

struct SessionTurnActivityTests {
    @Test func settledTurnReturnsToIdle() {
        for status in ["complete", "completed", "idle"] {
            #expect(TaskSessionActivity.resolve(hasBinding: true, sessionExecutionStatus: status,
                taskExecutionStatus: nil) == .idle)
        }
    }
}
