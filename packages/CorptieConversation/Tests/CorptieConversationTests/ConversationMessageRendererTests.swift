import Foundation
import Testing
import XCTest
import CorptieClientCore
@testable import CorptieConversation
#if os(macOS)
import AppKit
#else
import UIKit
#endif

struct ConversationMessageRendererTests {
    fileprivate static func request(_ text: String, session: String = "s",
                                style: MessageMarkdown.Style = .agent) -> ConversationMessageRenderer.Request {
        .init(sessionID: session, messageID: "id", text: text, style: style, typography: .codexReading)
    }

    @Test func remountedRowOnlyReusesTheCurrentCompleteSnapshot() async throws {
        let worker = ConversationMessageRenderer()
        let first = Self.request("长回复内容")
        let content = try await worker.prepare(first)
        #expect(worker.cachedSnapshot(for: first) == nil)
        let layout = try await worker.layout(content, width: 330)
        #expect(worker.cachedSnapshot(for: first)?.content === layout.content)
        #expect(worker.cachedSnapshot(for: Self.request(first.text, session: "other")) == nil)
        #expect(worker.cachedSnapshot(for: Self.request(first.text, style: .user)) == nil)
        let revision = Self.request(first.text + "，更新")
        #expect(worker.cachedSnapshot(for: revision) == nil)
        let replacement = try await worker.prepare(revision)
        _ = try await worker.layout(replacement, width: 200)
        _ = try await worker.layout(content, width: 330)
        #expect(worker.cachedSnapshot(for: first) == nil)
        #expect(worker.cachedSnapshot(for: revision)?.width == 200)
        await worker.removeAll()
        #expect(worker.cachedSnapshot(for: revision) == nil)
    }

    @Test func nativeTextSizingPreservesContentAndOtherLayouts() async throws {
        let normal = ConversationMessageRenderer()
        let native = ConversationMessageRenderer(premeasureText: false)
        let source = "## 结果\n\n| 标题 | 数据 |\n| --- | --- |\n| 测试 | 123 |\n\n**末行** Complete"
        let input = Self.request(source)
        let images = [MessageImageGeometry(pixelWidth: 600, pixelHeight: 400)]
        let a = try await normal.layout(normal.prepare(input), width: 337.5, images: images)
        let b = try await native.layout(native.prepare(input), width: 337.5, images: images)
        #expect(a.content.request == b.content.request)
        #expect(a.fragments.map(\.id) == b.fragments.map(\.id))
        #expect(a.images == b.images)
        #expect(b.fragments.compactMap(\.table).count == 1)
        #expect(b.fragments.contains { $0.text != nil })
        for (old, new) in zip(a.fragments, b.fragments) {
            #expect(old.text?.value.string == new.text?.value.string)
            if old.text != nil {
                #expect(old.height > 0 && new.height == 0)
            } else {
                #expect(old.height == new.height)
                #expect(old.table?.viewportWidth == new.table?.viewportWidth)
            }
        }
        let user = Self.request(String(repeating: "用户消息需要随窗口宽度自动换行。", count: 12), style: .user)
        let userA = try await normal.layout(normal.prepare(user), width: 337)
        let userB = try await native.layout(native.prepare(user), width: 337)
        #expect((userA.fragments.first?.height ?? 0) > 0)
        #expect(userB.fragments.first?.height == 0)
        #expect(userB.fragments.first?.text?.value.string == user.text)
        #expect(userB.content.naturalWidth == userA.content.naturalWidth)
    }

    @Test func richContentUsesOneWidthAndPreservesSource() async throws {
        let source = """
        **结果** [说明](https://example.com)

        | 项目 | 说明 |
        | --- | --- |
        | A | 需要随窗口宽度换行的单元格 |

        ``` corptie-chart
        {"version":1,"type":"bar","title":"变化","data":[{"label":"A","value":-2},{"label":"B","value":2}]}
        ```

        结束
        """
        let worker = ConversationMessageRenderer()
        let input = Self.request(source)
        let content = try await worker.prepare(input)
        let image = MessageImageGeometry(pixelWidth: 600, pixelHeight: 400)
        let wide = try await worker.layout(content, width: 320, images: [image])
        let narrow = try await worker.layout(content, width: 160, images: [image])
        let last = try await worker.layout(content, width: 320, images: [nil])
        #expect(content.fullWidth)
        #expect(wide.content === narrow.content)
        #expect(wide.gallery(matching: [image], width: 320) == wide.images)
        #expect(wide.gallery(matching: [], width: 320) == nil)
        #expect(wide.gallery(matching: [image], width: 160) == nil)
        #expect(wide.fragments.map(\.id) == narrow.fragments.map(\.id))
        #expect(wide.fragments.compactMap(\.table).count == 1)
        #expect(wide.fragments.compactMap(\.plot).first?.positions == [0, 1])
        #expect(wide.images.size.width == 320)
        #expect(narrow.images.size.width == 160)
        #expect(last.images.size.width == 88)
        let body = try #require(wide.fragments.first?.text?.value)
        #expect(body.string.contains("结果"))
        let link = (body.string as NSString).range(of: "说明")
        try #require(link.location != NSNotFound)
        #expect(body.attribute(.link, at: link.location, effectiveRange: nil) != nil)
        #expect(wide.fragments.first?.text === narrow.fragments.first?.text)
        #expect((wide.fragments.first?.height ?? 0) > 0)
        #expect(content.request.text == source)
    }

    @Test func heldTableWidthOnlyAffectsTablesAndExpiresAtTheSameLaneWidth() async throws {
        let worker = ConversationMessageRenderer()
        let paragraph = String(repeating: "正文随窗口宽度自动换行。", count: 12)
        let content = try await worker.prepare(Self.request(paragraph + "\n\n| 项目 | 说明 |\n| --- | --- |\n| A | 追加 |"))
        let images = [MessageImageGeometry(pixelWidth: 600, pixelHeight: 400)]
        let narrow = try await worker.layout(content, width: 240, images: images)
        let held = try await worker.layout(content, width: 240, images: images, tableWidth: 520)
        let released = try await worker.layout(content, width: 240, images: images)

        #expect(narrow.fragments.compactMap(\.table).first?.viewportWidth == 240)
        #expect(held.fragments.compactMap(\.table).first?.viewportWidth == 520)
        #expect(released.fragments.compactMap(\.table).first?.viewportWidth == 240)
        #expect(held.fragments.first?.height == narrow.fragments.first?.height)
        #expect(held.images == narrow.images)
        #expect(held.width == 240)
    }

    @Test func streamingRetainsOnlyCompatibleRunsAndHandlesFenceClosure() async throws {
        let worker = ConversationMessageRenderer()
        let initial = Self.request("首行 **粗体**\n```swift\nlet value = 42\n")
        let append = Self.request(initial.text + "```\n末行")
        let first = try await worker.prepare(initial)
        let second = try await worker.prepare(append)
        let hit = try await worker.prepare(append)
        #expect(first !== second)
        #expect(second === hit)
        #expect(initial.canDisplayWhilePreparing(append))
        #expect(!append.canDisplayWhilePreparing(initial))
        #expect(!append.canDisplayWhilePreparing(Self.request("已撤回")))
        #expect(!append.canDisplayWhilePreparing(Self.request(append.text, session: "other")))
        #expect(!append.canDisplayWhilePreparing(Self.request(append.text, style: .user)))
        let count = await worker.reusedLineCount
        #expect(count >= 2)
        let run = try #require(second.fragments.first?.text?.value)
        #expect(run.string == "首行 粗体\nlet value = 42\n末行")
        let offset = (run.string as NSString).range(of: "let").location
        try #require(offset != NSNotFound)
        var range = NSRange()
        _ = run.attribute(.foregroundColor, at: offset, effectiveRange: &range)
        #expect(range.length == 3)
        let amended = try await worker.prepare(Self.request("改写"))
        #expect(amended.fragments.first?.text?.value.string == "改写")
        await worker.removeAll()
        let hits = await worker.reusedLineCount
        #expect(hits == 0)
        let cold = try await worker.prepare(amended.request)
        #expect(cold !== amended)
    }

    @Test func formulaRetainsCopyTextAndMalformedInputStaysReadable() async throws {
        let worker = ConversationMessageRenderer()
        let line = #"收益为 \(r_i^2\)"#
        let content = try await worker.prepare(Self.request(line))
        let snapshot = try await worker.layout(content, width: 260)
        let text = try #require(snapshot.fragments.first?.text?.value)
        #expect(MessageMarkdown.mathCopyText(from: text) == line)
        #expect(MessageMarkdown.mathImageCost(in: text) > 0)
        let broken = #"未完成 \(x^{2\)"#
        let fallback = try await worker.prepare(Self.request(broken))
        #expect(fallback.fragments.first?.text?.value.string.contains("x^{2") == true)
    }

    @Test func chartAxesHandleExtremeValuesAndSeparateSeries() {
        let max = Double.greatestFiniteMagnitude
        let plot = ConversationChartPlot(.init(kind: .line, title: "趋势", unit: nil, sourceNote: nil, data: [
            .init(label: nil, x: .number(-max), value: -max, series: "A"),
            .init(label: nil, x: .number(max), value: max, series: "A"),
            .init(label: nil, x: .number(0), value: 0, series: "B")
        ]))
        #expect(plot.lines == [[CGPoint(x: 0, y: 1), CGPoint(x: 1, y: 0)], [CGPoint(x: 0.5, y: 0.5)]])
        #expect(plot.legend == ["A", "B"])
        let pie = ConversationChartPlot(.init(kind: .pie, title: "占比", unit: nil, sourceNote: nil, data: [
            .init(label: "A", x: nil, value: max), .init(label: "B", x: nil, value: max)
        ]))
        #expect(pie.positions == [0.5, 1])
    }

    #if os(macOS)
    @Test func preparedResizeRunsMatchVisibleTextAtAnotherWidth() async throws {
        let worker = ConversationMessageRenderer()
        let request = Self.request(String(repeating: "**流式** 中英混排 Swift 🧭 [链接](https://example.com)\n\n", count: 18))
        let content = try await worker.prepare(request)
        let initial = try await worker.layout(content, width: 430)
        let source = try #require(initial.fragments.first?.resizeSource)
        let narrow = try await worker.layout(content, width: 190)
        #expect(narrow.fragments.first?.resizeSource === source)
        let heights = await ConversationTextMeasurement().heights(for: [.init(source, width: 190)])
        let expectedHeight = try #require(narrow.fragments.first?.height)
        #expect(heights == [expectedHeight])
        let replacement = try await worker.prepare(Self.request("替换后的内容"))
        #expect(replacement.fragments.first?.resizeSource !== source)
    }
    #endif

    @Test func listChangesUseNewIndicesAndOnlyPrefetchNeighbors() async throws {
        let planner = ConversationTimelinePlanner()
        let old = (0..<5000).map { (String($0), 0) }
        var next = old
        next.remove(at: 42)
        next.remove(at: 10)
        next.insert(("-1", 0), at: 0)
        next.append(("5000", 0))
        next[41].1 = 1
        let plan = try await planner.changes(from: old, to: next)
        #expect(plan.deletions == [10, 42])
        #expect(plan.insertions == [0, 4999])
        #expect(plan.replacements == [41])
        let changes = try await planner.refresh(ids: ["new", "a", "b"], installed: ["a", "b"],
            previous: ["a": 1, "b": 1], next: ["new": 0, "a": 2, "b": 1], widthChanged: false)
        #expect(changes == ["a"])
        #expect(ConversationTimelinePlanner.neighbors(of: 1..<8, count: 10) == [0, 8, 9])
        #expect(ConversationTimelinePlanner.neighbors(of: 0..<0, count: 10).isEmpty)
        #expect(ConversationTimelinePlanner.neighbors(of: 30..<40, count: 5000).count == 6)
        #expect(ConversationTimelinePlanner.neighbors(of: 30..<40, count: 5000, previousStart: 29)
                == [40, 41, 42, 29, 28, 27])
        #expect(ConversationTimelinePlanner.neighbors(of: 30..<40, count: 5000, previousStart: 35)
                == [29, 28, 27, 40, 41, 42])
        #expect(ConversationTimelinePlanner.neighbors(of: 0..<5, count: 6, previousStart: 1) == [5])
    }
}

// Run with the serial XCTest cases, separate from Swift Testing's parallel
// window and animation suites that also occupy the main run loop.
@MainActor
final class ConversationMessageRendererIsolationTests: XCTestCase {
    func testStalledWorkerLeavesMainActorAndAnotherWindowAvailable() async throws {
        let (events, signal) = AsyncStream<String>.makeStream()
        let worker = ConversationMessageRenderer { text in
            signal.yield(Thread.isMainThread ? "wrong-thread" : "entered")
            Thread.sleep(forTimeInterval: 3)
            signal.yield("returned")
            return text
        }
        let slow = Task { try await worker.prepare(ConversationMessageRendererTests.request("慢消息")) }
        var iterator = events.makeAsyncIterator()
        let started = await iterator.next()
        XCTAssertEqual(started, "entered")
        signal.yield("main")
        let other = try await ConversationMessageRenderer().prepare(ConversationMessageRendererTests.request("另一个窗口"))
        let plan = try await ConversationTimelinePlanner().changes(from: [("a", 1)], to: [("a", 2)])
        XCTAssertEqual(other.fragments.first?.text?.value.string, "另一个窗口")
        XCTAssertEqual(plan.replacements, [0])
        signal.yield("independent")
        let main = await iterator.next()
        let independent = await iterator.next()
        XCTAssertEqual(main, "main")
        XCTAssertEqual(independent, "independent")
        slow.cancel()
        do {
            _ = try await slow.value
            XCTFail("Cancelled revision published")
        } catch is CancellationError {}
        signal.finish()
    }
}
