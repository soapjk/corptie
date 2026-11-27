import Testing
@testable import CorptieClientCore

@Suite("Notification resource context")
struct NotificationResourceContextTests {
    private let index = NotificationResourceIndex(
        projects: [.init(id: "project:btc", name: "BTC 五分钟反转策略")],
        tasks: [.init(id: "task:live", title: "实盘全链路本地开发", projectID: "project:btc")],
        sessions: [.init(id: "session:provider-thread", projectID: nil, taskID: "task:live")]
    )

    @Test func resolvesTaskAndItsOwningProject() {
        let context = index.context(forSessionID: "session:provider-thread")
        #expect(context.projectName == "BTC 五分钟反转策略")
        #expect(context.taskTitle == "实盘全链路本地开发")
        #expect(context.displayLine() == "项目：BTC 五分钟反转策略 · Task：实盘全链路本地开发")
    }

    @Test func resolvesUniqueLogicalAndProviderSessionAliases() {
        #expect(index.context(forSessionID: "logical:provider-thread").taskTitle == "实盘全链路本地开发")
    }

    @Test func ambiguousAliasesDoNotGuessAResource() {
        let ambiguous = NotificationResourceIndex(sessions: [
            .init(id: "session:same", projectID: "project:one", taskID: nil),
            .init(id: "logical:same", projectID: "project:two", taskID: nil)
        ])
        #expect(ambiguous.context(forSessionID: "provider:same").isEmpty)
    }
}
