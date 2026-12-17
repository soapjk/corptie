import Foundation

extension ClientMessage {
    static func isToolType(_ type: String?) -> Bool {
        switch type {
        case "commandExecution", "fileChange", "dynamicToolCall", "mcpToolCall", "webSearch", "workspaceWrite": true
        default: false
        }
    }
}

/// The platform views render the same committed messages and turn records.
public struct SessionSyncPagePresentation: Sendable {
    public let messages: [ClientMessage]
    public let currentTurn: ConversationExecutionTurn?
    public let activeTurnID: String?
    public let executionStatus: String
    public let activity: String?

    public init(_ update: SessionViewUpdate) throws {
        let currentID = update.activeTurnID ?? update.latestFinishedTurnID
        activeTurnID = update.activeTurnID
        let current = currentID.flatMap { update.turns[$0] }
        executionStatus = current.map(Self.status) ?? (currentID == nil ? "idle" : "running")
        currentTurn = current.map { Self.turn($0, template: nil) }
        switch update.status {
        case .authenticationRequired: activity = "请重新连接账户"
        case .protocolUnsupported: activity = "请升级客户端"
        case .reconnecting: activity = "正在重新连接"
        case .failed(let message): activity = message
        case .removed: activity = "无法访问该会话"
        case .synchronizing: activity = "正在同步"
        case .live:
            if update.stoppingTurnID != nil { activity = "正在停止" }
            else if current?.status == "queued" { activity = "排队中" }
            else if current?.status == "waiting" { activity = "等待用户输入" }
            else if currentID == nil { activity = "空闲" }
            else if current?.status == "running", update.messages.contains(where: {
                $0.turnId == currentID && ClientMessage.isToolType($0.type)
                    && ["running", "inprogress", "in_progress", "pending", "started"].contains($0.status?.lowercased() ?? "")
            }) { activity = "正在使用工具" }
            else { activity = current?.error?.message }
        }

        var rows = update.messages
        for index in rows.indices {
            guard let id = rows[index].turnId, let turn = update.turns[id] else { continue }
            rows[index].executionTurn = Self.turn(turn, template: rows[index].executionTurn)
            rows[index].turnStatus = Self.status(turn)
            if rows[index].type == "userMessage", rows[index].withdrawn != true {
                switch turn.status {
                case "running", "waiting":
                    rows[index].userMessageStatus = "processing"
                    rows[index].status = "processing"
                    rows[index].processingError = nil
                    rows[index].executionBlock = nil
                case "queued": rows[index].userMessageStatus = "queued"
                case "succeeded": rows[index].userMessageStatus = "consumed"
                case "stopped": rows[index].userMessageStatus = "cancelled"
                case "failed":
                    rows[index].userMessageStatus = "failed"
                    rows[index].processingError = Self.reason(turn.error, existing: rows[index].timelineFailureDetail)
                default: break
                }
            }
        }

        for (commandID, error) in update.rejectedCommands {
            guard let messageID = update.rejectedMessageIDs[commandID] else { continue }
            if let index = rows.firstIndex(where: { $0.type == "userMessage" && ($0.id == messageID || $0.clientMessageId == messageID) }) {
                if let turnID = rows[index].turnId, let turn = update.turns[turnID],
                   ["running", "waiting", "succeeded", "stopped"].contains(turn.status) { continue }
                rows[index].userMessageStatus = "failed"
                rows[index].processingError = Self.reason(error, existing: rows[index].timelineFailureDetail)
            }
        }
        messages = rows
    }

    private static func reason(_ failure: SessionSyncFailure?, existing: String?) -> String? {
        guard let failure else { return existing }
        let message = failure.message.trimmingCharacters(in: .whitespacesAndNewlines)
        return message.isEmpty ? existing ?? failure.code : message
    }

    private static func status(_ turn: SessionSyncTurn) -> String {
        switch turn.status {
        case "waiting", "queued": "blocked"
        case "succeeded": "completed"
        case "stopped": "cancelled"
        default: turn.status
        }
    }

    private static func turn(_ value: SessionSyncTurn, template: ConversationExecutionTurn?) -> ConversationExecutionTurn {
        ConversationExecutionTurn(turnId: value.turnID, bindingId: template?.bindingId ?? "",
                                  status: status(value), startedAt: template?.startedAt, endedAt: template?.endedAt)
    }
}
