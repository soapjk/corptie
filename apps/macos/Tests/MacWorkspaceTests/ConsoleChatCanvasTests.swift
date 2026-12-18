import Foundation
import Testing
@testable import CorptieMac

struct ConsoleChatCanvasTests {
    @Test func discussionIndicatorUsesOwnSessionAndIsolatesAnimation() throws {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("Sources/CopetsMac")
        let canvas = try String(contentsOf: root.appendingPathComponent("ConsoleCardWorkspace.swift"), encoding: .utf8)
        let indicator = try String(contentsOf: root.appendingPathComponent("../../../../packages/CorptieConversation/Sources/CorptieConversation/ProjectActivity.swift"), encoding: .utf8)
        #expect(canvas.contains("isChatRunning: canvas.runningDiscussions.contains(project.id)"))
        #expect(canvas.contains("if session.executionTaskStatus == .running { next.runningDiscussions.insert(projectID) }"))
        #expect(canvas.contains("guard session.archived != true else { continue }"))
        #expect(canvas.contains("if session.resolvedSessionKind == .projectChat, let projectID = session.projectId"))
        #expect(canvas.contains("isChatSelected: canvas.discussionIDs[project.id].map { selectedSessionID == $0 } ?? false"))
        #expect(canvas.contains("isChatSelected ? Color.accentColor : Color.secondary"))
        #expect(canvas.contains("isChatSelected ? Color.accentColor.opacity(0.16)"))
        #expect(canvas.contains("ConsoleDiscussionActivityIndicator(isRunning: isChatRunning, isActive: isActive)"))
        #expect(indicator.contains("paused: !isVisible || !isActive || reduceMotion"))
        #expect(indicator.contains(".allowsHitTesting(false)"))
        #expect(indicator.contains(".fill(AngularGradient("))
        let indicatorBody = try #require(indicator.range(of: "public struct ConsoleDiscussionActivityIndicator"))
        #expect(!indicator[indicatorBody.lowerBound...].contains("GeometryReader"))
        #expect(!indicator[indicatorBody.lowerBound...].contains(".strokeBorder("))
        #expect(ConsoleProjectFlowingGradientPolicy.progress(at: Date(timeIntervalSinceReferenceDate: 0.5))
            != ConsoleProjectFlowingGradientPolicy.progress(at: Date(timeIntervalSinceReferenceDate: 1)))
    }

    @Test func runningTaskTitleReusesProjectGradientWithoutChangingStatusRules() throws {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("Sources/CopetsMac")
        let canvas = try String(contentsOf: root.appendingPathComponent("ConsoleCardWorkspace.swift"), encoding: .utf8)
        let shared = try String(contentsOf: root.appendingPathComponent("../../../../packages/CorptieConversation/Sources/CorptieConversation/ProjectActivity.swift"), encoding: .utf8)
        let label = try String(contentsOf: root.appendingPathComponent("ConsoleConversationCardLabel.swift"), encoding: .utf8)
        #expect(canvas.contains("ConsoleConversationCardLabel(title: task.title"))
        #expect(label.contains("ConsoleProjectTitle(title: title, isWorking: execution == .running, isActive: isActive"))
        // The CA-painted macOS title needs the native font the SwiftUI row uses.
        #expect(label.contains("fontSize: 13, weight: .semibold"))
        #expect(shared.contains("animates: !accessibilityReduceMotion && isActive"))
        #expect(shared.contains("paused: !isVisible"))
    }

    @Test func previewShowsSummaryRegardlessOfInterventionAndMarksStaleContent() {
        let content = TaskUserSummary.Content(schemaVersion: 1, focus: "当前目标", progress: "已完成初步分析",
            intervention: "not_required", reason: "无需操作", nextAction: "继续执行", sourceRefs: [],
            generatedAt: "", providerID: nil, model: nil,
            basis: .init(taskRevision: 1, sessionID: "s", timelineRevision: 1), messageSummary: "最新消息摘要")
        #expect(TaskCardSummaryPreview.text(content: content, isCurrent: true,
            sessionSummary: "会话摘要") == "最新消息摘要")
        #expect(TaskCardSummaryPreview.text(content: content, isCurrent: false,
            sessionSummary: nil).hasPrefix("旧摘要 · 待更新 · "))
        #expect(TaskCardSummaryPreview.text(content: nil, isCurrent: false,
            sessionSummary: "会话摘要") == "会话摘要")
        #expect(TaskCardSummaryPreview.text(content: nil, isCurrent: false,
            sessionSummary: " \n") == "摘要待生成")
        #expect(TaskCardSummaryPreview.text(content: nil, isCurrent: false,
            sessionSummary: nil) == "摘要待生成")
        #expect(TaskCardSummaryPreview.text(content: nil, isCurrent: false,
            sessionSummary: String(repeating: "文", count: 500)).count == 101)
    }

    @Test func chatLivesInCanvasAndSharesInteractionWithoutAttentionFiltering() throws {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("Sources/CopetsMac")
        let console = try String(contentsOf: root.appendingPathComponent("UnifiedConsoleView.swift"), encoding: .utf8)
        let canvas = try String(contentsOf: root.appendingPathComponent("ConsoleCardWorkspace.swift"), encoding: .utf8)
        let chat = try String(contentsOf: root.appendingPathComponent("ConsoleChatCanvasCard.swift"), encoding: .utf8)
        #expect(!console.contains("cardChatVisible"))
        #expect(canvas.contains("ConsoleChatCanvasCard(sessions: canvas.chats"))
        #expect(canvas.contains(".modifier(groupInteraction(for: Self.chatCardID, availableWidth:"))
        #expect(canvas.contains(".modifier(groupInteraction(for: project.id, availableWidth:"))
        #expect(chat.contains("ForEach(sessions)"))
        #expect(chat.contains("ConsoleConversationCardLabel(title: session.title"))
        #expect(chat.contains("session.hasPendingScheduledWake == true"))
        #expect(chat.contains("SessionContextMenuContent(session: session"))
        #expect(chat.contains("session.attention?.reason ?? session.summary"))
        #expect(!chat.contains("ConsoleAttentionPolicy"))
    }
}
