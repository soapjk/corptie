import SwiftUI
import CorptieClientCore
#if os(macOS)
import AppKit
#endif
import Testing
@testable import CorptieConversation

@Suite("Message bubble width policy")
struct MessageBubbleWidthPolicyTests {
    @Test("Following collapse handle stays inside a process card visible only at the top")
    func processCollapseFollowsVisibleCardEnd() {
        let placement = ProcessCollapsePlacementPolicy.placement(
            candidates: [ProcessCollapseCandidate(id: "process", frame: CGRect(x: 16, y: -400,
                width: 480, height: 600), headerHeight: 32)],
            viewport: CGRect(x: 0, y: 0, width: 600, height: 500),
            handleSize: CGSize(width: 80, height: 44))
        #expect(placement?.id == "process")
        #expect(placement?.origin.y == 146)
        #expect(placement?.origin.x == 406)
    }

    @Test("Following collapse handle does not duplicate a visible header or appear on a sliver")
    func processCollapseVisibilityRules() {
        let viewport = CGRect(x: 0, y: 0, width: 600, height: 500)
        let size = CGSize(width: 80, height: 44)
        #expect(ProcessCollapsePlacementPolicy.placement(candidates: [
            ProcessCollapseCandidate(id: "header", frame: CGRect(x: 16, y: 10, width: 480,
                height: 800), headerHeight: 32)
        ], viewport: viewport, handleSize: size) == nil)
        #expect(ProcessCollapsePlacementPolicy.placement(candidates: [
            ProcessCollapseCandidate(id: "sliver", frame: CGRect(x: 16, y: -500, width: 480,
                height: 540), headerHeight: 32)
        ], viewport: viewport, handleSize: size) == nil)
    }

    @Test("Only the process containing the viewport center gets a following handle")
    func processCollapseChoosesCenterCard() {
        let placement = ProcessCollapsePlacementPolicy.placement(candidates: [
            ProcessCollapseCandidate(id: "upper", frame: CGRect(x: 16, y: -600,
                width: 480, height: 760), headerHeight: 32),
            ProcessCollapseCandidate(id: "center", frame: CGRect(x: 16, y: -120,
                width: 480, height: 600), headerHeight: 32)
        ], viewport: CGRect(x: 0, y: 0, width: 600, height: 500),
           handleSize: CGSize(width: 80, height: 44))
        #expect(placement?.id == "center")
    }

    @Test("Process summary text has no line cap on either platform")
    func processSummaryDoesNotTruncate() throws {
        let source = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/CorptieConversation/ProcessCard.swift")
        let contents = try String(contentsOf: source, encoding: .utf8)
        let start = try #require(contents.range(of: "Text(verbatim: summary)"))
        let end = try #require(contents.range(of: "if let progressLabel", range: start.upperBound..<contents.endIndex))
        let summary = contents[start.lowerBound..<end.lowerBound]
        #expect(summary.contains(".lineLimit(nil)"))
        #expect(summary.contains(".fixedSize(horizontal: false, vertical: true)"))
    }

    @Test @MainActor func phaseListAddsNoGapsAroundButtonsOrExpandedSteps() {
        let titles = ["Codex", "运行命令", String(repeating: "Search for device connections ", count: 5)]
        let steps = titles.enumerated().map { index, title in
            ConversationExecutionStep(id: "step-\(index)", kind: .action, state: .completed, title: title, detail: nil)
        }
        let phases = ExecutionPhase.project(steps)
        for width: CGFloat in [300, 480] {
            func height(of view: some View) -> CGFloat {
                var height: CGFloat = 0
                let renderer = ImageRenderer(content: view.frame(width: width).dynamicTypeSize(.large))
                renderer.render { size, _ in height = size.height }
                return height
            }
            let rows = titles.map { height(of: ExecutionPhaseButton($0, expanded: false, language: "zh") {}) }
            #if os(iOS)
            #expect(rows[0] == 44)
            #endif
            #expect(rows[2] > rows[0])
            var state = ExecutionPhaseDisclosure(phases: phases)
            func listHeight() -> CGFloat {
                height(of: ExecutionPhaseList(steps: steps, phases: phases, phaseState: state,
                    languageCode: "zh", failureDetail: nil, changePhases: { _ in }) { _ in
                    Color.clear.frame(height: 60)
                })
            }
            let collapsed = listHeight()
            #expect(abs(collapsed - rows.reduce(0, +)) < 1)
            state.toggle(steps[1].id)
            #expect(abs(listHeight() - collapsed - 60) < 1)
            state.toggle(steps[1].id)
            #expect(listHeight() == collapsed)
        }
    }

    #if os(macOS)
    @Test @MainActor func inlineActivityFitsBesideHistoryAndRevealsFailuresInBothAppearances() throws {
        _ = NSApplication.shared
        let steps = (0..<15).map { index in
            ConversationExecutionStep(id: "cmd-\(index)", kind: .action, state: .completed,
                title: "command \(index)", detail: nil, sourceType: "commandExecution")
        }
        let phases = ExecutionPhase.project(steps)
        func row(_ state: ConversationProcessState, reason: String? = nil) -> some View {
            ProcessCardLayout(expanded: false, laneWidth: 300) {
                ProcessCard(presentation: .init(state: state, count: steps.count,
                    duration: state == .running ? "1m 11s" : "1m 18s",
                    currentStepTitle: state == .running ? "正在核对远端记录" : nil),
                    phases: phases, languageCode: "zh-Hans", failureDetail: reason,
                    isActive: false, expanded: false, toggle: {}) {
                        Color.clear.frame(height: 1_000)
                    }
            }
        }
        let done = NSHostingView(rootView: row(.completed)).fittingSize
        let live = NSHostingView(rootView: row(.running)).fittingSize
        let error = NSHostingView(rootView: row(.failed, reason: "远端查询超时，请稍后查看同步记录。")).fittingSize
        #expect(live.height > done.height)
        #expect(error.height > done.height)
        #expect([done, live, error].allSatisfy { $0.width <= 296 && $0.height < 120 })

        func column(_ scheme: ColorScheme) -> some View {
            VStack(alignment: .leading, spacing: 15) {
                row(.running)
                Divider()
                row(.completed)
                Divider()
                row(.failed, reason: "远端查询超时，请稍后查看同步记录。")
            }
            .frame(width: 300, alignment: .leading)
            .padding(20)
            .background(scheme == .light ? Color.white : Color(white: 0.12))
            .environment(\.colorScheme, scheme)
        }
        let host = NSHostingView(rootView: HStack(spacing: 0) { column(.light); column(.dark) })
        host.setFrameSize(host.fittingSize)
        #expect(abs(host.bounds.width - 680) < 1)
        guard let path = ProcessInfo.processInfo.environment["CORPTIE_INLINE_PROCESS_PREVIEW"] else { return }
        let window = NSWindow(contentRect: host.bounds, styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        defer { window.contentView = nil; window.close() }
        host.layoutSubtreeIfNeeded()
        host.displayIfNeeded()
        let image = try #require(host.bitmapImageRepForCachingDisplay(in: host.bounds))
        host.cacheDisplay(in: host.bounds, to: image)
        let png = try #require(image.representation(using: .png, properties: [:]))
        try png.write(to: URL(fileURLWithPath: path))
    }

    @Test @MainActor func processCardNativeFittingWidth() {
        for (natural, expanded, lane, expected): (CGFloat, Bool, CGFloat, CGFloat) in [
            (120, false, 700, 120), (140, false, 700, 140), (900, false, 320, 316),
            (120, true, 700, 480), (120, true, 320, 316)
        ] {
            let host = NSHostingView(rootView: ProcessCardLayout(expanded: expanded, laneWidth: lane) {
                Color.clear.frame(idealWidth: natural).frame(height: 24)
            })
            #expect(abs(host.fittingSize.width - expected) < 1)
        }
    }

    @Test @MainActor func collapsedSummaryMeasuresWrappedHeightInAnIntrinsicHost() {
        for language in ["zh", "en"] {
            func size(_ lane: CGFloat) -> CGSize {
                let host = NSHostingView(rootView: ProcessCardLayout(expanded: false, laneWidth: lane) {
                    ProcessCard(presentation: .init(state: .completed, count: 1, duration: "1h 2m 2s"),
                                phases: [], languageCode: language, expanded: false, toggle: {}) { EmptyView() }
                })
                return host.fittingSize
            }
            let wide = size(620)
            let narrow = size(140)
            #expect(wide.width < 616)
            #expect(narrow.width <= 136)
            #expect(narrow.height > wide.height + 6, "\(language) narrow \(narrow), wide \(wide)")
        }
    }
    #endif

    @Test("Collapsed process cards fit their summary without filling the lane")
    func collapsedProcessCard() {
        #expect(MessageBubbleWidthPolicy.processCardWidth(
            summaryWidth: 160,
            expanded: false,
            laneWidth: 700
        ) == 218)
    }

    @Test("Short collapsed process cards hug their visible header")
    func shortCollapsedProcessCard() {
        #expect(MessageBubbleWidthPolicy.processCardWidth(
            summaryWidth: 42,
            expanded: false,
            laneWidth: 700
        ) == 100)
    }

    @Test("Collapsed process cards include progress and secondary rows")
    func collapsedProcessCardVisibleRows() {
        #expect(MessageBubbleWidthPolicy.processCardWidth(
            summaryWidth: 80,
            secondaryWidth: 190,
            progressLabelWidth: 48,
            expanded: false,
            laneWidth: 700
        ) == 230)
    }

    @Test("Expanded process cards stay bounded within the timeline lane")
    func expandedProcessCard() {
        #expect(MessageBubbleWidthPolicy.processCardWidth(
            summaryWidth: 80,
            expanded: true,
            laneWidth: 700
        ) == MessageBubbleWidthPolicy.maximumProcessWidth)
    }

    @Test("Process cards clamp to narrow lanes")
    func narrowProcessCard() {
        #expect(MessageBubbleWidthPolicy.processCardWidth(
            summaryWidth: 300,
            expanded: false,
            laneWidth: 150
        ) == 146)
    }

    @Test("Message card width hugs short text and clamps long text")
    func messageCardWidthHugsAndClamps() {
        // Short text (bodyWidth: 30) hugs natural content: 30 + 20 = 50
        let shortWidth = MessageBubbleWidthPolicy.cardWidth(bodyWidth: 30, hasAttachments: false, laneWidth: 800)
        #expect(shortWidth == 50)
        #expect(shortWidth < MessageBubbleWidthPolicy.maximumWidth)

        // Long text (bodyWidth: 1000) clamps to maximumWidth = 640
        let longWidth = MessageBubbleWidthPolicy.cardWidth(bodyWidth: 1000, hasAttachments: false, laneWidth: 800)
        #expect(longWidth == MessageBubbleWidthPolicy.maximumWidth)

        // Narrow lane clamps available width: laneWidth 320 -> 316
        let narrowWidth = MessageBubbleWidthPolicy.cardWidth(bodyWidth: 1000, hasAttachments: false, laneWidth: 320)
        #expect(narrowWidth == 316)

        // Attachments enforce attachment floor of 220
        let attachmentWidth = MessageBubbleWidthPolicy.cardWidth(bodyWidth: 30, hasAttachments: true, laneWidth: 800)
        #expect(attachmentWidth == MessageBubbleWidthPolicy.attachmentMinimumWidth)
    }
}
