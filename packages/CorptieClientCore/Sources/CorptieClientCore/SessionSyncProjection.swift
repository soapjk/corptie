import Foundation

typealias SyncValue = ClientInspectorValue

extension ClientInspectorValue {
    func required(_ key: String) throws -> String {
        guard let value = self[key].text, !value.isEmpty else { throw SyncMergeError.invalid }
        return value
    }
    func list(_ key: String) throws -> [Self] {
        guard case let .array(values) = self[key] else { throw SyncMergeError.invalid }
        return values
    }
    func decode<T: Decodable>(_ type: T.Type) throws -> T {
        try JSONDecoder().decode(type, from: JSONEncoder().encode(self))
    }
}

// Decimal cursors have no platform integer-width limit.
struct SyncRevision: Comparable {
    let raw: String
    init(_ value: SyncValue) throws {
        guard let raw = value.text, !raw.isEmpty, raw.utf8.allSatisfy({ (48...57).contains($0) }),
              raw == "0" || raw.first != "0" else { throw SyncMergeError.invalid }
        self.raw = raw
    }
    static func < (lhs: Self, rhs: Self) -> Bool {
        if lhs.raw.utf8.count == rhs.raw.utf8.count { return lhs.raw < rhs.raw }
        return lhs.raw.utf8.count < rhs.raw.utf8.count
    }
    func successor() -> String {
        var digits = Array(raw.utf8)
        for i in digits.indices.reversed() {
            if digits[i] < 57 {
                digits[i] += 1
                return String(decoding: digits, as: UTF8.self)
            }
            digits[i] = 48
        }
        return "1" + String(decoding: digits, as: UTF8.self)
    }
}

struct SessionSyncProjection {
    var view: SessionViewUpdate
    private var contentBaseline: (id: String, revision: String)?
    private var index: [String: Int] = [:]
    private(set) var deleted: Set<String> = []
    // An older history response may still contain a failed message which
    // has since been retried or cancelled. Keep these IDs only during I/O,
    // never in the checkpoint or a second copy of the timeline.
    var hiddenWhilePaging: Set<String>?

    init(id: String) { view = SessionViewUpdate(sessionID: id) }

    init(checkpoint: SessionSyncCheckpoint) throws {
        self.init(id: checkpoint.sessionID)
        view.revision = try SyncRevision(.string(checkpoint.revision)).raw
        guard Set(checkpoint.messages.map(\.id)).count == checkpoint.messages.count else { throw SyncMergeError.invalid }
        view.messages = checkpoint.messages
        view.messageQueue = try checkpoint.messageQueue?.validated()
        view.turns = checkpoint.turns
        view.activeTurnID = checkpoint.activeTurnID
        view.latestFinishedTurnID = checkpoint.latestFinishedTurnID
        view.before = checkpoint.before
        deleted = checkpoint.deleted
        rebuildIndex()
    }

    var checkpoint: SessionSyncCheckpoint? {
        guard let revision = view.revision else { return nil }
        return .init(sessionID: view.sessionID, revision: revision, messages: view.messages, turns: view.turns,
                     activeTurnID: view.activeTurnID, latestFinishedTurnID: view.latestFinishedTurnID, before: view.before,
                     deleted: deleted, messageQueue: view.messageQueue, queueFormat: 1)
    }

    func message(id: String) -> ClientMessage? {
        index[id].map { view.messages[$0] }
    }

    private mutating func put(_ item: ClientMessage) {
        deleted.remove(item.id)
        if let i = index[item.id] { view.messages[i] = item }
        else {
            index[item.id] = view.messages.count
            view.messages.append(item)
        }
    }

    mutating func prepend(_ page: ClientMessagePage) {
        var seen = Set<String>()
        let prefix = page.items.filter {
            index[$0.id] == nil && !deleted.contains($0.id) && hiddenWhilePaging?.contains($0.id) != true
                && seen.insert($0.id).inserted
        }
        view.messages.insert(contentsOf: prefix, at: 0)
        rebuildIndex()
        view.before = page.nextBefore
        if let cursor = view.before, hiddenWhilePaging?.contains(cursor) == true {
            view.before = view.messages.first?.id
        }
        view.queueChangeBase = nil
        view.textChangeBase = nil
    }

    private mutating func rebuildIndex() {
        index = Dictionary(uniqueKeysWithValues: view.messages.enumerated().map { ($0.element.id, $0.offset) })
    }

    /// Stage every operation, including the cursor, in a value copy. A bad last op
    /// cannot publish earlier mutations from the same transaction.
    mutating func apply(_ frame: SyncValue, scope: String) throws -> Bool {
        let revision = try SyncRevision(frame["revision"])
        let prior = try view.revision.map { try SyncRevision(.string($0)) }
        switch frame["type"].text {
        case "page", "snapshot":
            if let prior, revision < prior { throw SyncMergeError.gap }
            var next = Self(id: view.sessionID)
            let snapshot = frame[frame["type"].text == "page" ? "page" : "snapshot"]
            guard case .object = snapshot else { throw SyncMergeError.invalid }
            if scope == "session" {
                for row in try snapshot.list("items") { next.put(try row.decode(ClientMessage.self)) }
                if snapshot["messageQueue"] != .null {
                    next.view.messageQueue = try snapshot["messageQueue"].decode(ClientMessageQueueSummary.self).validated()
                }
                next.view.before = snapshot["nextBefore"].text
                let execution = snapshot["execution"]
                for turn in execution["turns"].items {
                    try next.installTurn(turn, status: try turn.required("status"))
                }
                next.view.activeTurnID = execution["activeTurnId"].text ?? snapshot["activeTurnId"].text
            } else {
                for summary in try snapshot.list("summaries") {
                    next.view.summaries[try summary.required("sessionId")] = summary
                }
            }
            next.view.rejectedCommands = view.rejectedCommands
            next.view.status = view.status
            next.view.rejectedMessageIDs = view.rejectedMessageIDs
            next.view.stoppingTurnID = view.stoppingTurnID == next.view.activeTurnID ? view.stoppingTurnID : nil
            next.view.revision = revision.raw
            self = next
        case "delta":
            if let prior, revision <= prior { return false }
            let base = try SyncRevision(frame["baseRevision"])
            guard prior == base else { throw SyncMergeError.gap }
            var next = self
            next.view.summaryBaseRevision = base.raw
            next.view.changedSummaryIDs.removeAll(keepingCapacity: true)
            var textOnly = true, queueOnly = true
            var textID: String?
            var last = base
            for change in try frame.list("changes") {
                let r = try SyncRevision(change["revision"])
                guard last.successor() == r.raw else { throw SyncMergeError.gap }
                let ops = try change.list("ops")
                guard !ops.isEmpty else { throw SyncMergeError.invalid }
                for op in ops {
                    if op["op"].text == "message.append", let id = op["messageId"].text,
                       textID == nil || textID == id { textID = id } else { textOnly = false }
                    if op["op"].text != "queue.update" || op["hiddenItemId"].text.flatMap({ next.index[$0] }) != nil {
                        queueOnly = false
                    }
                    try next.perform(op, revision: r.raw)
                }
                for op in ops where op["op"].text == "turn.finish" && op["outcome"].text == "succeeded" {
                    for ref in op["finalMessageIds"].items {
                        guard let id = ref.text, let i = next.index[id],
                              next.view.messages[i].turnId == op["turnId"].text else { throw SyncMergeError.gap }
                    }
                }
                last = r
            }
            guard last == revision else { throw SyncMergeError.gap }
            next.view.queueChangeBase = queueOnly ? base.raw : nil
            next.view.textChangeIndex = textOnly ? textID.flatMap { next.index[$0] } : nil
            next.view.textChangeBase = next.view.textChangeIndex == nil ? nil : base.raw
            next.view.revision = revision.raw
            self = next
        default: throw SyncMergeError.unsupported
        }
        return true
    }

    private mutating func installTurn(_ op: SyncValue, status: String) throws {
        let id = try op.required("turnId")
        let error = try op["error"] == .null ? nil : op["error"].decode(SessionSyncFailure.self)
        let ids = try op["finalMessageIds"].items.map { value in
            guard let id = value.text else { throw SyncMergeError.invalid }
            return id
        }
        var summary = op["outcomeSummary"].text
        switch status {
        case "running", "queued", "waiting":
            if status != "waiting" || view.activeTurnID == nil || view.activeTurnID == id { view.activeTurnID = id }
        case "succeeded", "failed", "stopped":
            guard status != "failed" || error != nil else { throw SyncMergeError.invalid }
            if view.activeTurnID == id { view.activeTurnID = nil }
            if view.stoppingTurnID == id { view.stoppingTurnID = nil }
            view.latestFinishedTurnID = id
            if status == "succeeded", ids.isEmpty, summary == nil { summary = "本轮结束，未收到最终回复" }
        default: throw SyncMergeError.unsupported
        }
        view.turns[id] = .init(turnID: id, status: status, outcomeSummary: summary, error: error, finalMessageIDs: ids)
    }

    mutating func perform(_ op: SyncValue, revision: String? = nil) throws {
        switch try op.required("op") {
        case "queue.update":
            let summary = try op["messageQueue"].decode(ClientMessageQueueSummary.self).validated()
            guard summary.revision >= (view.messageQueue?.revision ?? 0) else { throw SyncMergeError.gap }
            view.messageQueue = summary
            if let id = op["hiddenItemId"].text {
                hiddenWhilePaging?.insert(id)
                guard let i = index[id] else { return }
                guard view.messages[i].type == "userMessage" else { throw SyncMergeError.invalid }
                deleted.insert(id)
                view.messages.remove(at: i)
                rebuildIndex()
                if view.before == id { view.before = view.messages.first?.id }
            }
        case "turn.start": try installTurn(op, status: "running")
        case "turn.wait": try installTurn(op, status: "waiting")
        case "turn.finish":
            let outcome = try op.required("outcome")
            guard ["succeeded", "failed", "stopped"].contains(outcome) else { throw SyncMergeError.unsupported }
            try installTurn(op, status: outcome)
        case "timeline.upsert":
            let row = try op["item"].decode(ClientMessage.self)
            guard try row.id == op.required("itemId") else { throw SyncMergeError.invalid }
            put(row)
        case "message.append":
            let id = try op.required("messageId")
            guard let revision, let i = index[id], contentBaseline?.id == id,
                  contentBaseline?.revision == op["baseContentRevision"].text,
                  op["contentRevision"].text == revision,
                  view.messages[i].turnId == op["turnId"].text,
                  let suffix = op["text"].text else { throw SyncMergeError.gap }
            view.messages[i].text.append(contentsOf: suffix)
            contentBaseline = (id, revision)
        case "message.upsert":
            let id = try op.required("messageId")
            let role = try op.required("role")
            let phase = try op.required("phase")
            guard let text = op["text"].text, ["partial", "final"].contains(phase) else { throw SyncMergeError.invalid }
            var fields = op["item"].fields
            fields["id"] = .string(id)
            fields["text"] = .string(text)
            fields["turnId"] = .string(try op.required("turnId"))
            if fields["type"] == nil {
                switch role {
                case "user": fields["type"] = .string("userMessage")
                case "assistant": fields["type"] = .string("agentMessage")
                case "system": fields["type"] = .string("systemEvent")
                case "tool": fields["type"] = .string("toolCall")
                default: throw SyncMergeError.unsupported
                }
            }
            // A partial body can already be the final answer. Keep the same
            // presentation as timeline.upsert while more text is arriving.
            if role == "assistant", phase == "final" { fields["presentationRole"] = .string("final_answer") }
            for key in ["createdAt", "images", "rawMetadataJSON"] where op[key] != .null { fields[key] = op[key] }
            put(try SyncValue.object(fields).decode(ClientMessage.self))
            contentBaseline = phase == "partial" ? revision.map { (id, $0) } : nil
        case "timeline.delete":
            let id = try op.required("itemId")
            if let i = index[id] { view.messages.remove(at: i); rebuildIndex() }
            deleted.insert(id)
        case "summary.upsert":
            guard case .object = op["summary"] else { throw SyncMergeError.invalid }
            view.summaries[try op.required("sessionId")] = op["summary"]
        case "summary.delete":
            let id = try op.required("sessionId")
            view.summaries[id] = nil
            view.changedSummaryIDs.insert(id)
        default: throw SyncMergeError.unsupported
        }
    }
}
