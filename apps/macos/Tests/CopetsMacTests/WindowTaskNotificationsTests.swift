import AppKit
import CorptieClientCore
import SwiftUI
import Testing
@testable import CorptieMac

@MainActor
struct WindowTaskNotificationsTests {
    private let now = ContinuousClock.now

    private func item(_ id: String, _ state: TaskSessionCleanupItem.State,
                      _ reason: String? = nil) -> TaskSessionCleanupItem {
        var result = TaskSessionCleanupItem(workerSessionId: id, logicalSessionId: id,
                                            sessionId: id, title: "Task \(id)")
        result.state = state
        result.reason = reason
        return result
    }

    private func cleanup(_ phase: TaskSessionCleanup.Notice.Phase,
                         _ items: [TaskSessionCleanupItem]) throws -> WindowTaskNotice {
        try #require(WindowTaskNotice(cleanupID: "cleanup", phase: phase, items: items))
    }

    @Test func undoAndFastCompletionDoNotFlashProgress() throws {
        let queue = WindowTaskNotifications()
        let single = item("a", .eligible)
        #expect(WindowTaskNotice(cleanupID: "cleanup", phase: .reversible, items: [single]) == nil)
        let pending = try cleanup(.processing, [single])
        #expect(pending.progress == nil)
        queue.synchronize([pending], at: now)
        #expect(queue.nextDeadline == now.advanced(by: .seconds(1)))
        #expect(queue.entries.first?.display.isVisible == false)
        let finished = try cleanup(.finished, [item("a", .deleted)])
        let end = now.advanced(by: .milliseconds(120))
        queue.synchronize([finished], at: end)
        #expect(queue.entries.count == 1)
        #expect(queue.entries.first?.notice.status == .success)
        #expect(queue.nextDeadline == end.advanced(by: .seconds(3)))
    }

    @Test func progressDoesNotRestartTheTimerAndReconciliationDoesNotUndoClosing() throws {
        let queue = WindowTaskNotifications()
        let waiting = item("a", .pending)
        let initial = try cleanup(.processing, [waiting, item("b", .eligible), item("c", .retained)])
        queue.synchronize([initial], at: now)
        queue.advance(to: now.advanced(by: .seconds(1))) { _ in Issue.record("Dismissed progress") }
        let changed = [waiting, item("b", .deleted), item("c", .retained)]
        let progress = try cleanup(.processing, changed)
        queue.synchronize([progress], at: now.advanced(by: .seconds(3)))
        #expect(queue.entries.first?.notice.progress == WindowTaskNotice.Progress(processed: 2, total: 3))
        #expect(queue.nextDeadline == now.advanced(by: .seconds(4)))
        queue.advance(to: now.advanced(by: .seconds(4))) { _ in Issue.record("Dismissed progress") }
        #expect(queue.entries.first?.display == .folded)
        queue.reveal(progress.id, at: now.advanced(by: .seconds(5)))
        #expect(queue.entries.first?.display.isVisible == true)
        queue.close(progress.id) { _ in Issue.record("Closing a card must not dismiss its task") }
        queue.synchronize([try cleanup(.reconciling, changed)], at: now.advanced(by: .seconds(6)))
        #expect(queue.entries.first?.display == .folded)
        #expect(queue.nextDeadline == nil)
        let result = try cleanup(.finished, [item("a", .deleted), item("b", .deleted),
                                              item("c", .retained, "LOCAL_DRAFT")])
        queue.synchronize([result], at: now.advanced(by: .seconds(7)))
        #expect(queue.entries.first?.notice.status == .partial)
        #expect(queue.nextDeadline == now.advanced(by: .seconds(13)))
        #expect(result.details.count == 1 && result.details[0].contains("Task c"))
    }

    @Test func pausedResultSurvivesOwnerExpiryAndResumesWithRemainingTime() throws {
        let queue = WindowTaskNotifications()
        let result = try cleanup(.finished, [item("a", .deleted, "WORKTREE_RETAINED_FOR_PROCESS")])
        #expect(result.status == .partial && !result.details.isEmpty)
        queue.synchronize([result], at: now)
        queue.setPaused(true, id: result.id, at: now.advanced(by: .seconds(2)))
        queue.synchronize([], at: now.advanced(by: .seconds(5)))
        #expect(queue.nextDeadline == nil)
        #expect(queue.entries.first?.display == .paused(.seconds(4)))
        queue.setPaused(false, id: result.id, at: now.advanced(by: .seconds(10)))
        #expect(queue.nextDeadline == now.advanced(by: .seconds(14)))
        var dismissed: [WindowTaskNotice.ID] = []
        queue.advance(to: now.advanced(by: .seconds(14))) { dismissed.append($0) }
        #expect(dismissed == [result.id] && queue.entries.isEmpty)
    }

    @Test func attentionAndRetryableFailuresStayDistinct() throws {
        let queue = WindowTaskNotifications()
        let attention = try cleanup(.finished, [item("a", .attention, "RECEIPT_UNAVAILABLE")])
        let failed = WindowTaskNotice(record: .init(id: "cleanup", title: "Sync", state: .failed, detail: "Offline"))
        queue.synchronize([attention, failed], at: now)
        #expect(attention.status == .attention && !attention.allowsRetry)
        #expect(failed.allowsRetry && failed.details == ["Offline"])
        #expect(queue.nextDeadline == now.advanced(by: .seconds(8)))
        queue.advance(to: now.advanced(by: .seconds(8))) { id in #expect(id == attention.id) }
        #expect(queue.entries.count == 1 && queue.entries.first?.display == .folded)
        queue.toggle(failed.id)
        #expect(queue.entries.first?.display.isVisible == true)
        queue.toggle(failed.id)
        #expect(queue.entries.first?.display == .folded)
        queue.reveal(failed.id)
        queue.close(failed.id) { id in #expect(id == failed.id) }
        #expect(queue.entries.isEmpty)
    }

    @Test func maximumBatchDoesNotAccumulateCardsOrMoveTheDeadline() throws {
        let queue = WindowTaskNotifications()
        var items = (0..<500).map { item(String($0), .pending) }
        queue.synchronize([try cleanup(.processing, items)], at: now)
        queue.advance(to: now.advanced(by: .seconds(1))) { _ in Issue.record("Dismissed progress") }
        for i in items.indices {
            items[i].state = .deleted
            queue.synchronize([try cleanup(.processing, items)], at: now.advanced(by: .milliseconds(1000 + i)))
        }
        #expect(queue.entries.count == 1)
        #expect(queue.entries.first?.notice.progress?.processed == 500)
        #expect(queue.nextDeadline == now.advanced(by: .seconds(4)))
    }

    @Test func overflowWaitsForSpaceWithoutLosingCompletedRecords() {
        let queue = WindowTaskNotifications()
        let records = (1...5).map { number in
            WindowTaskNotice(record: .init(id: String(number), title: "Sync", state: .succeeded, detail: "Done"))
        }
        queue.synchronize(records, at: now)
        #expect(queue.entries.filter { $0.display.isVisible }.count == 3)
        queue.synchronize([], at: now.advanced(by: .seconds(3)))
        queue.advance(to: now.advanced(by: .seconds(3))) { _ in }
        #expect(queue.entries.map(\.notice) == Array(records.suffix(2)))
        #expect(queue.nextDeadline == now.advanced(by: .seconds(6)))
        queue.advance(to: now.advanced(by: .seconds(6))) { _ in }
        #expect(queue.entries.isEmpty && queue.nextDeadline == nil)
    }

    @Test(arguments: [ColorScheme.light, .dark])
    func glassCardFitsContentAndConstrainsLongMessages(scheme: ColorScheme) throws {
        let center = BackgroundTaskCenter()
        let single = try cleanup(.processing, [item("a", .pending)])
        let batch = try cleanup(.processing, [item("a", .pending), item("b", .deleted)])
        let long = WindowTaskNotice(record: .init(id: "long", title: String(repeating: "测试长任务名称", count: 32),
                                                  state: .failed, detail: "Offline"))
        @MainActor func size(_ notice: WindowTaskNotice, _ width: CGFloat) -> NSSize {
            let host = NSHostingController(rootView: WindowTaskCard(notice: notice, center: center)
                .environment(\.colorScheme, scheme))
            return host.sizeThatFits(in: NSSize(width: width, height: 500))
        }
        let compact = size(single, 340)
        #expect(compact.width > 100 && compact.width < 300)
        #expect(abs(compact.height - 50) <= 1)
        #expect(size(batch, 340).height > compact.height)
        for width: CGFloat in [280, 340] {
            let measured = size(long, width)
            #expect(measured.width <= width + 1 && measured.height < 150)
        }
    }
}
