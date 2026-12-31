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

    @Test @MainActor func phaseListAddsNoGapsAroundButtonsOrExpandedSteps() throws {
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
            var state = ExecutionPhaseDisclosure(phases: phases)
            let sections = ExecutionPhaseSections(steps: steps, phases: phases, layout: .tools,
                                                  disclosure: state, live: false, language: "zh")
            try #require(sections.count == titles.count)
            let rows = try sections.map { section in
                let label = try #require(section.label)
                return height(of: ExecutionPhaseButton(label, expanded: false) {})
            }
            #if os(iOS)
            #expect(rows[0] == 44)
            #endif
            #expect(rows[2] > rows[0])
            func listHeight() -> CGFloat {
                height(of: ExecutionPhaseList(steps: steps, phases: phases, layout: .tools,
                    live: false, phaseState: state,
                    languageCode: "zh", failureDetail: nil, changePhases: { _ in }) { _ in
                    Color.clear.frame(height: 60)
                })
            }
            let collapsed = listHeight()
            #expect(abs(collapsed - rows.reduce(0, +)) < 1, "lane \(width), list \(collapsed), rows \(rows)")
            sections[1].toggle(in: &state)
            #expect(abs(listHeight() - collapsed - 60) < 1)
            sections[1].toggle(in: &state)
            #expect(listHeight() == collapsed)
        }
    }

    #if os(macOS)
    @Test @MainActor func compactAutomationPlacesTheFirstItemDirectlyUnderItsHeader() throws {
        _ = NSApplication.shared
        let items = try JSONDecoder().decode([ClientMessage].self, from: Data("""
            [{"id":"created","turnId":"c","type":"automationEvent","text":"","automationId":"upgrade",
              "automationName":"Windows 构建结束后继续原位升级","automationEventType":"ScheduledSessionTaskCreated"},
             {"id":"done","turnId":"d","type":"automationEvent","text":"","automationId":"upgrade",
              "automationName":"Windows 构建结束后继续原位升级","automationEventType":"ScheduledSessionRunCompleted",
              "automationEventOccurredAt":"2026-12-31T15:33:00+08:00"}]
            """.utf8))
        let entries = ConversationAutomationGroup<ClientMessage>.grouping(items.map { .init(kind: .message($0)) })
        let group = try #require(entries.first?.automationGroup)
        let rows = group.rows(expanded: [group.key])
        try #require(rows.count == 2)
        let heading = rows[0].heading(ConversationEventText(languageCode: "zh"))
        #expect(heading.title == "自动化")
        #expect(heading.detail == "1 项 · 2 条记录")
        func content(_ width: CGFloat, size: DynamicTypeSize = .large) -> some View {
            VStack(alignment: .leading, spacing: 0) {
                ForEach(rows) { row in
                    ConversationAutomationDisclosure(row: row, laneWidth: width, compact: true, toggle: {})
                        .overlay(alignment: .topLeading) {
                            ProcessTimelineGuide(row.id == rows[0].id ? .header : .lastNote)
                        }
                }
            }
            .frame(width: width)
            .environment(\.locale, Locale(identifier: "zh-Hans"))
            .environment(\.dynamicTypeSize, size)
        }
        let actual = NSHostingView(rootView: content(345)).fittingSize
        #expect(actual.width == 345)
        #expect(actual.height == 88, "header and section measured \(actual)")
        let narrow = NSHostingView(rootView: content(178)).fittingSize
        #expect(narrow.height > actual.height)
        #expect(narrow.width == 178)
        guard let path = ProcessInfo.processInfo.environment["CORPTIE_AUTOMATION_SPACING_PREVIEW"] else { return }
        let host = NSHostingView(rootView: content(345).padding(.horizontal, 24).padding(.vertical, 12)
            .background(Color.white).environment(\.colorScheme, .light))
        host.setFrameSize(host.fittingSize)
        try writePreview(host, to: path)
    }

    @Test @MainActor func liveNotesAndToolGroupsHaveTheSameHeightAsTheirArchivedRows() {
        _ = NSApplication.shared
        let note = ConversationExecutionStep(id: "n", kind: .context, state: .completed,
            title: "核对赛事", detail: nil, isCommentary: true)
        let calls = (0..<16).map { ConversationExecutionStep(id: "call\($0)", kind: .action,
            state: .completed, title: "搜索", detail: nil, sourceType: "webSearch") }
        let steps = [note] + calls
        for width: CGFloat in [264, 345, 480] {
            let text = Text(verbatim: note.title).frame(height: 20)
            let noteWidth = width - ProcessTimelineGuide.indent
            let paragraph = ConversationOrdinaryMessageCard(id: "n", fromUser: false, commentary: true,
                width: noteWidth + MessageBubbleWidthPolicy.horizontalPadding, status: nil, surface: nil,
                topInset: 0, bottomInset: 0, source: nil, copy: {}, reply: { EmptyView() }, images: { EmptyView() },
                prose: { _ in text }, handlers: { EmptyView() }, resources: { EmptyView() }, actions: { EmptyView() })
            let group = ProcessCard(presentation: .init(state: .running, count: calls.count),
                phases: ExecutionPhase.project(calls), languageCode: "zh", layout: .tools, steps: calls,
                compact: true, expanded: false, toggle: {}) { EmptyView() }
                .frame(width: noteWidth, alignment: .leading)
                .fixedSize(horizontal: false, vertical: true)
            let live = VStack(alignment: .leading, spacing: 0) {
                paragraph
                group.padding(.leading, ProcessTimelineGuide.indent)
            }
            .frame(width: width)
            .overlay(alignment: .topLeading) { ProcessTimelineGuide(.lastNote) }
            let replay = ExecutionPhaseList(steps: steps, phases: ExecutionPhase.project(steps), layout: .turn,
                live: false, phaseState: nil, languageCode: "zh", failureDetail: nil, changePhases: { _ in },
                inspect: { _ in }) { _ in text }.frame(width: width)
            let noteHeight = NSHostingView(rootView: paragraph).fittingSize.height
            let toolHeight = NSHostingView(rootView: group).fittingSize.height
            let liveHeight = NSHostingView(rootView: live).fittingSize.height
            let replayHeight = NSHostingView(rootView: replay).fittingSize.height
            let metrics = "width=\(width) note=\(noteHeight) tools=\(toolHeight) live=\(liveHeight) replay=\(replayHeight)"
            #expect(noteHeight == 20, "\(metrics)")
            #expect(toolHeight == 44, "\(metrics)")
            #expect(liveHeight == 64, "\(metrics)")
            #expect(replayHeight == liveHeight, "\(metrics)")
        }
    }

    @Test @MainActor func compactProcessKeepsTheHeaderAndOnlyOpensTheSelectedRun() throws {
        _ = NSApplication.shared
        let notes = ["我会分开看职业赛事、围棋培训和大众参与，核对不同地区的变化。",
                     "再看看哪些变化在 AlphaGo 出现前就已经开始，以及职业棋手的收入来源。",
                     "最后核对学棋人数和职业赛事的统计口径。"]
        let steps = notes.enumerated().flatMap { i, note in
            [ConversationExecutionStep(id: "p\(i)", kind: .context, state: .completed,
                title: note, detail: nil, isCommentary: true),
             ConversationExecutionStep(id: "s\(i)", kind: .action, state: .completed,
                title: "搜索", detail: nil, sourceType: "webSearch"),
             ConversationExecutionStep(id: "c\(i)", kind: .action, state: .completed,
                title: "命令", detail: "$ git status --short", sourceType: "commandExecution")]
        }
        let phases = ExecutionPhase.project(steps)
        let closed = ExecutionPhaseDisclosure(phases: phases)
        var open = closed
        open.toggle("group/s0")
        func card(_ expanded: Bool, _ state: ExecutionPhaseDisclosure, width: CGFloat,
                  scheme: ColorScheme = .light) -> some View {
            ProcessCard(presentation: .init(state: .completed, count: steps.count, duration: "5m 0s"),
                        phases: phases, languageCode: "zh", steps: steps, compact: true,
                        expanded: expanded, toggle: {}) {
                ExecutionPhaseList(steps: steps, phases: phases, layout: .turn, live: false,
                    phaseState: state, languageCode: "zh", failureDetail: nil, changePhases: { _ in },
                    inspect: { _ in }) { step in
                    Text(verbatim: step.title).font(.system(size: 14)).lineSpacing(3)
                        .foregroundStyle(Color.primary.opacity(0.7)).fixedSize(horizontal: false, vertical: true)
                }
            }
            .environment(\.locale, Locale(identifier: "zh-Hans"))
            .environment(\.colorScheme, scheme)
            .frame(width: width)
        }
        for width: CGFloat in [264, 345, 480] {
            let header = NSHostingView(rootView: card(false, open, width: width)).fittingSize
            let summary = NSHostingView(rootView: card(true, closed, width: width)).fittingSize
            let detail = NSHostingView(rootView: card(true, open, width: width)).fittingSize
            #expect(header.width == width && summary.width == width && detail.width == width)
            #expect(header.height >= 44 && summary.height > header.height + 3 * 44)
            #expect(abs(detail.height - summary.height - (2 * 32 + 12)) < 1)
        }
        guard let path = ProcessInfo.processInfo.environment["CORPTIE_COMPACT_PROCESS_PREVIEW"] else { return }
        let host = NSHostingView(rootView: HStack(alignment: .top, spacing: 0) {
            card(true, closed, width: 345).padding(24).background(Color.white)
            card(true, open, width: 345, scheme: .dark).padding(24).background(Color(white: 0.06))
        })
        host.setFrameSize(host.fittingSize)
        try writePreview(host, to: path)
    }

    @Test @MainActor func inlineActivityFitsBesideHistoryAndRevealsFailuresInBothAppearances() throws {
        _ = NSApplication.shared
        func step(_ id: String, name: String, command: String? = nil, running: Bool = false) throws -> ConversationExecutionStep {
            let json: [String: Any] = ["schemaVersion": 1, "toolId": id, "name": name,
                "status": running ? "running" : "completed", "input": command ?? ""]
            let tool = try JSONDecoder().decode(ConversationToolExecution.self, from: JSONSerialization.data(withJSONObject: json))
            return .init(id: id, kind: .action, state: running ? .running : .completed, title: name, detail: nil, tool: tool)
        }
        let searches = try [step("a", name: "search"), step("b", name: "Read"), step("c", name: "Read")]
        let commands = try [step("d", name: "Bash"), step("e", name: "Bash", command: "swift test --filter CSVExportTests", running: true)]
        let completed = searches + [commands[0], try step("e", name: "Bash")]
        func row(_ layout: ConversationProcessLayout, _ steps: [ConversationExecutionStep], width: CGFloat = 480,
                 state: ConversationProcessState = .running, reason: String? = nil) -> some View {
            ProcessCardLayout(expanded: false, laneWidth: width) {
                ProcessCard(presentation: .init(state: state, count: steps.count,
                    duration: state == .running ? "1m 11s" : "1m 18s"),
                    phases: ExecutionPhase.project(steps), languageCode: "zh-Hans", layout: layout, steps: steps,
                    failureDetail: reason, isActive: false, expanded: false, toggle: layout == .elapsed ? nil : {}) {
                        Color.clear.frame(height: 1_000)
                    }
            }
        }
        let failure = "导出测试超时，已保留本次运行的输出。"
        let done = NSHostingView(rootView: row(.turn, completed, width: 300, state: .completed)).fittingSize
        let live = NSHostingView(rootView: row(.tools, commands, width: 300)).fittingSize
        let error = NSHostingView(rootView: row(.turn, completed, width: 300, state: .failed, reason: failure)).fittingSize
        #expect(live.height <= done.height + 2)
        #expect(error.height > done.height)
        #expect([done, live, error].allSatisfy { $0.width <= 296 && $0.height > 0 && $0.height < 120 })
        let narrow = NSHostingView(rootView: row(.tools, commands, width: 180)).fittingSize
        #expect(narrow.width <= 176 && narrow.height < 90)

        func paragraph(_ text: String, user: Bool = false) -> some View {
            ConversationOrdinaryMessageCard(id: text, fromUser: user, commentary: !user,
                width: user ? 310 : 480, status: nil, surface: user ? .user : .assistant,
                topInset: user ? MessageCardMetrics.contentInset : 2, source: nil, copy: {},
                reply: { EmptyView() }, images: { EmptyView() },
                prose: { _ in Text(verbatim: text).font(.system(size: 15)).lineSpacing(4)
                    .fixedSize(horizontal: false, vertical: true) },
                handlers: { EmptyView() }, resources: { EmptyView() }, actions: { EmptyView() })
        }
        func column(_ scheme: ColorScheme) -> some View {
            VStack(alignment: .leading, spacing: 10) {
                paragraph("导出的 CSV 有重复行，帮我查一下。", user: true)
                    .frame(maxWidth: .infinity, alignment: .trailing)
                row(.elapsed, []).padding(.leading, MessageCardMetrics.contentInset)
                paragraph("我先看看导出逻辑，确认重复行是从哪一步开始出现的。")
                row(.tools, searches).padding(.leading, MessageCardMetrics.contentInset)
                paragraph("导出时会直接拼接每页的结果。我会检查前一页的末行是否在下一页重复出现。")
                row(.tools, commands).padding(.leading, MessageCardMetrics.contentInset)
                Divider().padding(.vertical, 6)
                row(.turn, completed, state: .completed).padding(.leading, MessageCardMetrics.contentInset)
                Divider().padding(.vertical, 6)
                row(.turn, completed, state: .failed, reason: failure).padding(.leading, MessageCardMetrics.contentInset)
            }
            .frame(width: 480, alignment: .leading)
            .padding(20)
            .background(scheme == .light ? Color.white : Color(white: 0.12))
            .environment(\.colorScheme, scheme)
        }
        let host = NSHostingView(rootView: HStack(spacing: 0) { column(.light); column(.dark) })
        host.setFrameSize(host.fittingSize)
        #expect(abs(host.bounds.width - 1040) < 1)
        guard let path = ProcessInfo.processInfo.environment["CORPTIE_INLINE_PROCESS_PREVIEW"] else { return }
        try writePreview(host, to: path)
    }

    @Test @MainActor func checklistActionsFitTheSameRowAndOnlyExpandTheSelectedDetail() throws {
        _ = NSApplication.shared
        let states = ["", "CHECKLIST_ITEM_NOT_FOUND", "CHECKLIST_RESPONSE_LOST", ""]
        let steps = try states.enumerated().map { index, code in
            var checklist: [String: Any] = ["action": "status", "completedCount": 2, "totalSteps": 4]
            if !code.isEmpty { checklist["errorCode"] = code }
            if index == 3 { checklist["previousErrorCode"] = "CHECKLIST_RESPONSE_LOST" }
            let data: [String: Any] = ["schemaVersion": 1, "toolId": String(index),
                "name": "corptie_execution_checklist_manage", "gateway": true, "checklist": checklist,
                "input": "status", "result": code.isEmpty ? "检查已完成" : code,
                "status": code.isEmpty ? "completed" : "failed"]
            let tool = try JSONDecoder().decode(ConversationToolExecution.self, from: JSONSerialization.data(withJSONObject: data))
            return ConversationExecutionStep(id: String(index), kind: .action,
                state: code.isEmpty ? .completed : .failed, title: "Command", detail: nil, tool: tool, sourceType: "commandExecution")
        }
        let phases = ExecutionPhase.project(steps)
        let closed = ExecutionPhaseDisclosure(phases: phases)
        var open = closed
        open.toggle("item/1")
        for width: CGFloat in [300, 480] {
            for scheme in [ColorScheme.light, .dark] {
                func size(_ state: ExecutionPhaseDisclosure) -> CGSize {
                    let list = ExecutionPhaseList(steps: steps, phases: phases, layout: .tools, live: false,
                        phaseState: state, languageCode: "zh", failureDetail: nil, changePhases: { _ in }) { step in
                        ExecutionToolFields(step: step)
                    }.frame(width: width).environment(\.colorScheme, scheme)
                    return NSHostingView(rootView: list).fittingSize
                }
                let collapsed = size(closed), expanded = size(open)
                #expect(abs(collapsed.width - width) < 1 && abs(expanded.width - width) < 1)
                #expect(collapsed.height >= 4 * 26 && collapsed.height < 4 * 28)
                #expect(expanded.height > collapsed.height)
                #expect(size(closed) == collapsed)
            }
        }
    }

    @Test @MainActor func compactionStatusFitsWithoutMountingEmptyDetails() {
        _ = NSApplication.shared
        let step = ConversationExecutionStep(id: "c", kind: .context, state: .completed, title: "Context", detail: nil,
                                             sourceType: "contextCompaction", durationMs: 32812)
        #expect(!ExecutionToolFields.supports(step))
        for width: CGFloat in [240, 700] {
            let card = ProcessCard(presentation: .init(state: .running, count: 1), phases: ExecutionPhase.project([step]),
                                   languageCode: "zh", layout: .tools, steps: [step], expanded: true, toggle: nil) {
                Color.clear.frame(height: 200)
            }.frame(width: width, alignment: .leading)
            let size = NSHostingView(rootView: card).fittingSize
            #expect(size.width == width)
            #expect(size.height >= 26 && size.height < 40)
        }
    }

    @Test @MainActor func historicalTerminalReferenceShowsMissingOutputOnlyForFlaggedRows() throws {
        _ = NSApplication.shared
        func detail(_ missing: Bool) throws -> ConversationExecutionStep {
            var json: [String: Any] = ["schemaVersion": 1, "name": "Command", "toolId": "exec-a", "status": "failed"]
            if missing { json["commandOutcome"] = "output_not_recorded" }
            let tool = try JSONDecoder().decode(ConversationToolExecution.self, from: JSONSerialization.data(withJSONObject: json))
            return .init(id: "exec-a", kind: .action, state: .failed, title: "Command", detail: nil,
                         tool: tool, sourceType: "commandExecution")
        }
        let missing = try detail(true), empty = try detail(false)
        #expect(ExecutionToolFields.supports(missing))
        #expect(!ExecutionToolFields.supports(empty))
        func height(_ step: ConversationExecutionStep) -> CGFloat {
            NSHostingView(rootView: ExecutionToolFields(step: step).frame(width: 300)).fittingSize.height
        }
        #expect(height(missing) > height(empty))
    }

    @Test @MainActor func compactCommandActionsExpandInlineWithoutMountingEveryOutput() throws {
        _ = NSApplication.shared
        let commands = [
            "rg -n 'deleteSession' Sources", "sed -n '38,42p' Sources/SessionMenu.swift",
            "cat Sources/SessionStore.swift", "rg -n 'canDelete' Sources", "head -n 30 Sources/SessionActions.swift",
            "git status --short", "git diff", "rg -n 'isRunning' Sources", "cat Sources/SessionPolicy.swift",
            "swift test --filter SessionMenuTests", "rg -n 'archiveSession' Sources", "git status --short"
        ]
        let steps: [ConversationExecutionStep] = try commands.enumerated().map { index, command in
            let data: [String: Any] = ["schemaVersion": 1, "toolId": String(index), "name": "Bash",
                "input": command, "result": "guard !session.isRunning else { return }\ntry store.deleteSession(session.id)",
                "status": "completed", "durationMs": 320, "exitCode": 0]
            let tool = try JSONDecoder().decode(ConversationToolExecution.self, from: JSONSerialization.data(withJSONObject: data))
            return .init(id: String(index), kind: .action, state: .completed, title: "命令", detail: nil, tool: tool)
        }
        let phases = ExecutionPhase.project(steps)
        let closed = ExecutionPhaseDisclosure(phases: phases)
        var selection = closed
        selection.toggle("item/1")
        let selected = selection
        func run(_ state: ExecutionPhaseDisclosure) -> some View {
            ProcessCard(presentation: .init(state: .running, count: steps.count), phases: phases,
                        languageCode: "zh", layout: .tools, steps: steps, isActive: false, expanded: true, toggle: {}) {
                ExecutionPhaseList(steps: steps, phases: phases, layout: .tools, live: true,
                    phaseState: state, languageCode: "zh", failureDetail: nil, changePhases: { _ in }) { step in
                    ExecutionToolFields(step: step).padding(.leading, 42)
                }
            }.frame(width: 480, alignment: .leading)
        }
        let height = NSHostingView(rootView: run(closed)).fittingSize.height
        #expect(height >= 13 * 26 && height < 13 * 28)
        let opened = NSHostingView(rootView: run(selected)).fittingSize.height
        #expect(opened > height + 40 && opened < height + 210, "closed \(height) pt, expanded \(opened) pt")
        let longResult: [String: Any] = ["schemaVersion": 1, "toolId": "more", "name": "Bash",
            "result": String(repeating: "line\n", count: 300), "status": "completed"]
        let tool = try JSONDecoder().decode(ConversationToolExecution.self, from: JSONSerialization.data(withJSONObject: longResult))
        let longStep = ConversationExecutionStep(id: "more", kind: .action, state: .completed, title: "命令", detail: nil, tool: tool)
        let longHeight = NSHostingView(rootView: ExecutionToolFields(step: longStep).frame(width: 320)).fittingSize.height
        #expect(longHeight >= 280 && longHeight < 310, "long output \(longHeight) pt")
        guard let path = ProcessInfo.processInfo.environment["CORPTIE_INLINE_ACTION_PREVIEW"] else { return }
        func column(_ scheme: ColorScheme) -> some View {
            VStack(alignment: .leading, spacing: 12) {
                ProcessCard(presentation: .init(state: .running, count: 0, duration: "1m 11s"), phases: [],
                    languageCode: "zh", layout: .elapsed, expanded: false, toggle: nil) { EmptyView() }
                Text("我先检查删除菜单和会话状态，看看哪个条件挡住了操作。")
                    .font(.system(size: 15)).fixedSize(horizontal: false, vertical: true)
                run(selected)
                Divider().padding(.vertical, 4)
                ProcessCard(presentation: .init(state: .completed, count: steps.count, duration: "1m 24s"),
                    phases: phases, languageCode: "zh", layout: .turn, steps: steps, expanded: false, toggle: {}) { EmptyView() }
                Text("会话仍在执行时，删除菜单会禁用。停止执行后就可以删除。")
                    .font(.system(size: 15)).fixedSize(horizontal: false, vertical: true)
            }
            .frame(width: 480, alignment: .leading)
            .padding(24)
            .background(scheme == .light ? Color.white : Color(white: 0.10))
            .environment(\.locale, Locale(identifier: "zh-Hans"))
            .environment(\.colorScheme, scheme)
        }
        let host = NSHostingView(rootView: HStack(spacing: 0) { column(.light); column(.dark) })
        host.setFrameSize(host.fittingSize)
        try writePreview(host, to: path)
    }

    @MainActor private func writePreview(_ host: NSView, to path: String) throws {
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
