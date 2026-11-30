import Foundation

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
            else { activity = current?.error?.message }
        }

        var rows = update.messages
        var lastIndex: [String: Int] = [:]
        var errors = Set<String>()
        for index in rows.indices {
            guard let id = rows[index].turnId, let turn = update.turns[id] else { continue }
            lastIndex[id] = index
            if let failure = turn.error, rows[index].text == failure.message {
                switch rows[index].type {
                case "error", "system", "warning": errors.insert(id)
                default: break
                }
            }
            rows[index].executionTurn = Self.turn(turn, template: rows[index].executionTurn)
            rows[index].turnStatus = Self.status(turn)
            if rows[index].type == "userMessage", rows[index].withdrawn != true {
                switch turn.status {
                case "running": rows[index].userMessageStatus = "processing"
                case "queued": rows[index].userMessageStatus = "queued"
                case "succeeded": rows[index].userMessageStatus = "consumed"
                case "stopped": rows[index].userMessageStatus = "cancelled"
                case "failed":
                    rows[index].userMessageStatus = "failed"
                    rows[index].processingError = turn.error?.message
                default: break
                }
            }
        }

        // Place an outcome next to its own turn, even if a newer turn is active.
        var outcomes: [(Int, ClientMessage)] = []
        var standaloneOutcome: ClientMessage?
        for turn in update.turns.values {
            guard !errors.contains(turn.turnID), let text = turn.error?.message ?? turn.outcomeSummary else { continue }
            // The snapshot's recent turns can reach much further back than its message window.
            // Only the current outcome may stand alone without an on-screen turn anchor.
            guard lastIndex[turn.turnID] != nil || turn.turnID == currentID else { continue }
            let fields = ["id": "session-sync:outcome:" + turn.turnID, "turnId": turn.turnID,
                          "type": turn.error == nil ? "systemMessage" : "error", "text": text,
                          "turnStatus": Self.status(turn)]
            let data = try JSONEncoder().encode(fields)
            var row = try JSONDecoder().decode(ClientMessage.self, from: data)
            row.executionTurn = Self.turn(turn, template: nil)
            if let last = lastIndex[turn.turnID] {
                outcomes.append((last + 1, row))
            } else {
                standaloneOutcome = row
            }
        }
        for (commandID, error) in update.rejectedCommands {
            guard let messageID = update.rejectedMessageIDs[commandID] else { continue }
            if let index = rows.firstIndex(where: { $0.type == "userMessage" && ($0.id == messageID || $0.clientMessageId == messageID) }) {
                rows[index].userMessageStatus = "failed"
                rows[index].processingError = error.message
            } else if let sentAt = update.rejectedSendDates[commandID],
                      let date = ConversationTimestampText.date(from: sentAt) {
                let position = rows.firstIndex { row in
                    row.createdAt.flatMap(ConversationTimestampText.date).map { $0 > date } ?? false
                } ?? rows.endIndex
                if position == 0, update.before != nil { continue }
                let fields = ["createdAt": sentAt, "id": messageID, "turnId": "command:" + commandID, "type": "error",
                              "turnStatus": "failed", "text": error.message]
                outcomes.append((position, try JSONDecoder().decode(ClientMessage.self, from: JSONEncoder().encode(fields))))
            }
        }
        for (index, row) in outcomes.sorted(by: { ($0.0, $0.1.createdAt ?? "", $0.1.id) > ($1.0, $1.1.createdAt ?? "", $1.1.id) }) {
            rows.insert(row, at: index)
        }
        if let standaloneOutcome { rows.append(standaloneOutcome) }
        messages = rows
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
