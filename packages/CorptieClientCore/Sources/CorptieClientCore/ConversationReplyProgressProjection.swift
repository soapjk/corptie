import Foundation

/// Preserve the source order and streaming message identities while running.
/// At completion, keep the same order in a single disclosure above the answer.
public enum ConversationReplyProgressProjection {
    /// Only these paragraphs join the execution log when the reply finishes.
    public static func isProgressNote<Item: ConversationTimelineItem>(_ item: Item) -> Bool {
        item.timelineMessageOrigin != "scheduled_task" && !item.timelineHasImages
            && !item.timelineTurnID.isEmpty
            && ConversationPresentationKind.isCommentary(type: item.type, presentationRole: item.presentationRole)
    }

    // Only the host's :failure envelope is a background diagnostic.
    // Preserve actionable requests, approvals and ordinary system events.
    public static func isCoordinationFailure<Item: ConversationTimelineItem>(_ item: Item) -> Bool {
        item.type == "system" && item.timelineTurnID.hasPrefix("coordination:")
            && item.id == item.timelineTurnID + ":failure"
            && (item.timelineTurnStatus == "failed" || item.timelineLegacyMessageStatus == "failed")
            && !item.timelineHasImages
    }

    public static func entries<Item: ConversationTimelineItem>(_ entries: [ConversationEntry<Item>]) -> [ConversationEntry<Item>] {
        var result: [ConversationEntry<Item>] = []
        result.reserveCapacity(entries.count)
        func append(_ entry: ConversationEntry<Item>) {
            guard case .message(let item) = entry.kind, isCoordinationFailure(item) else {
                result.append(entry)
                return
            }
            let records = entry.coordinationFailures.isEmpty ? [item] : entry.coordinationFailures
            if let last = result.indices.last, !result[last].coordinationFailures.isEmpty {
                result[last].coordinationFailures.append(contentsOf: records)
            } else {
                var group = entry
                group.coordinationFailures = records
                result.append(group)
            }
        }
        func isUser(_ index: Int) -> Bool {
            if case .message(let item) = entries[index].kind {
                return ConversationPresentationKind.resolve(type: item.type, presentationRole: item.presentationRole) == .userMessage
            }
            return false
        }
        func isIntermediate(_ index: Int) -> Bool {
            switch entries[index].kind {
            case .process: return true
            case .message(let item): return Self.isProgressNote(item)
            }
        }
        func replyStatus(_ index: Int) -> String? {
            switch entries[index].kind {
            case .process(_, let items):
                switch entries[index].processReplyState {
                case .sending: return "sending"
                case .confirmingDelivery: return "confirmingDelivery"
                case .waiting: return "waiting"
                case .running: return "running"
                case .completed: return "completed"
                case .failed: return "failed"
                case .cancelled: return "cancelled"
                case nil: return items.last?.timelineTurnStatus
                }
            case .message(let item):
                guard item.timelineMessageOrigin != "scheduled_task",
                      ConversationPresentationKind.resolve(type: item.type, presentationRole: item.presentationRole) == .agentMessage else { return nil }
                return item.timelineTurnStatus.isEmpty && item.presentationRole?.lowercased() == "final_answer"
                    ? "completed" : item.timelineTurnStatus
            }
        }
        var input: Item?
        var index = 0
        while index < entries.count {
            if isUser(index), case .message(let user) = entries[index].kind {
                input = user
                result.append(entries[index]); index += 1; continue
            }
            let start = index
            var turnID: String?
            var lastStatus: String?
            while index < entries.count && !isUser(index) {
                if let status = replyStatus(index) {
                    let candidate = Self.turnID(for: entries[index])
                    if !candidate.isEmpty {
                        if let turnID, candidate != turnID { break }
                        turnID = candidate
                    }
                    if !status.isEmpty { lastStatus = status.lowercased() }
                }
                index += 1
            }
            let segment = start..<index
            func isPlan(_ index: Int) -> Bool {
                guard case .message(let item) = entries[index].kind,
                      item.type == "executionPlan" || item.type == "executionChecklist" || item.type == "plan"
                else { return false }
                return item.timelineTurnID == turnID
            }
            var intermediate: [Int] = []
            var plans: [Int] = []
            var lastActivity = start
            for index in segment {
                if isIntermediate(index) { intermediate.append(index) }
                else if isPlan(index) { plans.append(index); continue }
                // A checklist can be pinned after a live group without advancing the reply.
                lastActivity = index
            }
            guard let first = intermediate.first else { for entry in entries[segment] { append(entry) }; continue }
            let completed = ["complete", "completed"].contains(lastStatus ?? "")
                || intermediate.contains { entries[$0].processReplyCompleted }
            let ended = completed || ["failed", "error", "cancelled", "canceled", "interrupted"].contains(lastStatus ?? "")
            let request = input?.timelineTurnID == turnID ? input : nil
            if !ended {
                if intermediate.contains(where: { entries[$0].processLayout == .elapsed }) {
                    for entry in entries[segment] { append(entry) }
                    continue
                }
                let process = intermediate.first { entries[$0].isProcessGroup }.map { entries[$0] }
                let id: String
                let identity: String?
                if let process, case .process(let key, _) = process.kind {
                    id = key
                    identity = process.processRowIdentity
                } else {
                    id = turnID ?? entries[first].id
                    identity = entries[first].messageItems.first.map { "commentary:" + $0.id }
                }
                let firstItem = intermediate.lazy.compactMap { index -> Item? in
                    switch entries[index].kind {
                    case .message(let item): return item
                    case .process(_, let items): return items.first
                    }
                }.first
                let state: ConversationProcessState
                switch lastStatus {
                case "sending": state = .sending
                case "confirmingdelivery": state = .confirmingDelivery
                case "waiting", "blocked": state = .waiting
                default: state = .running
                }
                let startedAt = request?.processStartedAt ?? process?.replyStartedAt
                    ?? firstItem?.processStartedAt ?? firstItem?.createdAt
                let execution = request?.executionTurn ?? entries[first].executionTurn
                let headerIndex = min(first, plans.first ?? first)
                var hasParagraph = false
                for current in segment {
                    var entry = entries[current]
                    if current == headerIndex {
                        append(.init(kind: .process(turnId: id, items: []), processReplyState: state,
                            processRowIdentity: identity, replyStartedAt: startedAt,
                            executionTurn: execution, processLayout: .elapsed))
                    }
                    if case .process(let key, let items) = entry.kind {
                        guard let head = items.first else { continue }
                        append(.init(kind: .process(turnId: key, items: items), processReplyState: state,
                            processRowIdentity: "run:" + head.id, replyStartedAt: startedAt,
                            executionTurn: execution, processLayout: .tools,
                            isReplyTail: current == lastActivity && state == .running))
                    } else {
                        if isIntermediate(current) {
                            entry.sharesProgressSlot = hasParagraph
                            hasParagraph = true
                        }
                        append(entry)
                    }
                }
                continue
            }
            var archived: [Item] = []
            var processID: String?
            var processIdentity: String?
            for child in intermediate {
                switch entries[child].kind {
                case .message(let item): archived.append(item)
                case .process(let id, let items):
                    if processID == nil { processID = id; processIdentity = entries[child].processRowIdentity }
                    archived.append(contentsOf: items)
                }
            }
            func isQuestion(_ index: Int) -> Bool {
                if case .message(let item) = entries[index].kind {
                    return item.type == "userInput" || item.type == "approval" || item.type == "choice"
                }
                return false
            }
            // Standalone plans and actionable questions stay outside the archive.
            for preceding in start..<first where !isQuestion(preceding) && !isPlan(preceding) { append(entries[preceding]) }
            if (!completed || !archived.isEmpty), let archiveID = processID ?? archived.first.map({ "commentary:" + $0.id }) {
                var reason: String?
                if !completed {
                    reason = intermediate.lazy.compactMap { entries[$0].processFailureDetail }.last
                        ?? request?.timelineFailureDetail
                    // An earlier warning is not an explanation for stopping the turn.
                    if reason == nil, lastStatus == "failed" || lastStatus == "error",
                       let diagnostic = archived.last(where: {
                        $0.type == "error" || $0.id.hasPrefix("turn-failure:") || $0.id.hasPrefix("provider-response-timeout:")
                    }) {
                        reason = diagnostic.text.trimmingCharacters(in: .whitespacesAndNewlines)
                    }
                }
                result.append(.init(kind: .process(turnId: archiveID, items: archived),
                    processReplyCompleted: completed, processReplyState: completed ? .completed :
                        (["failed", "error"].contains(lastStatus ?? "") ? .failed : .cancelled), processFailureDetail: reason,
                    processRowIdentity: processIdentity, replyStartedAt:
                        request?.processStartedAt
                        ?? intermediate.lazy.compactMap { entries[$0].replyStartedAt }.first,
                    executionTurn: input?.executionTurn.flatMap { $0.turnId == turnID ? $0 : nil }))
            }
            for plan in plans { append(entries[plan]) }
            for remaining in segment where !isIntermediate(remaining) && !isPlan(remaining) && (remaining >= first || isQuestion(remaining)) {
                append(entries[remaining])
            }
        }
        return result
    }

    public static func archivedProcess<Item: ConversationTimelineItem>(forRowID rowID: String, in entries: [ConversationEntry<Item>]) -> ConversationEntry<Item>? {
        guard let prefix = ["message:", "process:run:", "process:commentary:"].first(where: { rowID.hasPrefix($0) }) else { return nil }
        let itemID = String(rowID.dropFirst(prefix.count))
        return entries.first { entry in
            if case .process(_, let items) = entry.kind { return items.contains { $0.id == itemID } }
            return false
        }
    }

    private static func turnID<Item: ConversationTimelineItem>(for entry: ConversationEntry<Item>) -> String {
        switch entry.kind {
        case .message(let item): return item.timelineTurnID
        case .process(let id, let items): return items.first?.timelineTurnID ?? id
        }
    }

    public struct ReplyBounds: Equatable, Sendable {
        public let startedAt: Date?
        public let endedAt: Date?
    }

    public struct Result<Item: ConversationTimelineItem>: Sendable {
        public let entries: [ConversationEntry<Item>]
        public let rowIDsBySourceID: [String: String]
        public let boundsByRowID: [String: ReplyBounds]
        public func resolveRowID(_ rowID: String) -> String? { rowIDsBySourceID[rowID] }
    }

    /// Builds bounded identity aliases without mutating any source payload.
    public static func project<Item: ConversationTimelineItem>(_ source: [ConversationEntry<Item>]) -> Result<Item> {
        let projected = entries(source)
        var aliases: [String: String] = [:]
        aliases.reserveCapacity(source.count * 2)
        var bounds: [String: ReplyBounds] = [:]
        var processStates: [String: ConversationProcessState] = [:]
        var elapsedStarts: [String: String] = [:]
        var precedingClock: String?
        for entry in projected {
            aliases[entry.id] = entry.id
            let items: [Item]
            switch entry.kind {
            case .message(let item):
                items = entry.messageItems
                if let precedingClock, ConversationPresentationKind.isCommentary(type: item.type, presentationRole: item.presentationRole) {
                    aliases["process:commentary:" + item.id] = precedingClock
                }
            case .process(let turnID, let value):
                if entry.processLayout != .tools || aliases["process:" + turnID] == nil {
                    aliases["process:" + turnID] = entry.id
                }
                if entry.processLayout == .elapsed { elapsedStarts[entry.id] = entry.replyStartedAt }
                items = value
                processStates[entry.id] = entry.processReplyState ?? ConversationProcessPresentation.state(for: value)
            }
            precedingClock = entry.processLayout == .elapsed ? entry.id : nil
            for item in items { aliases["message:" + item.id] = entry.id }
        }
        // Old process segments can merge; map them by retained source identity.
        for entry in source {
            if case .process(_, let items) = entry.kind, let head = items.first,
               let target = aliases["message:" + head.id] {
                if processStates[entry.id] == nil { aliases[entry.id] = target }
                aliases["process:run:" + head.id] = target
            }
        }
        // Accumulate dates per conversational segment, not raw turn ID: old
        // providers can reuse a turn ID after a new user instruction.
        var segmentTurnID: String?
        var segmentRows: Set<String> = []
        var startedAt: Date?
        var executionStartedAt: Date?
        var endedAt: Date?
        // Cache repeated whole-reply bounds only for this projection.
        var parsedDates: [String: Date] = [:]
        func parseDate(_ value: String) -> Date? {
            if let cached = parsedDates[value] { return cached }
            let date = ConversationTimestampText.projectionDate(from: value)
            if let date { parsedDates[value] = date }
            return date
        }
        func flushBounds() {
            for row in segmentRows {
                bounds[row] = ReplyBounds(startedAt: executionStartedAt ?? startedAt,
                    endedAt: processStates[row] == .running ? nil : endedAt)
            }
            segmentRows.removeAll(keepingCapacity: true)
            startedAt = nil; executionStartedAt = nil; endedAt = nil; segmentTurnID = nil
        }
        for entry in source {
            let items: [Item]
            switch entry.kind {
            case .message(let item):
                let kind = ConversationPresentationKind.resolve(type: item.type, presentationRole: item.presentationRole)
                if kind == .userMessage { flushBounds() }
                guard item.timelineMessageOrigin != "scheduled_task",
                      kind == .agentMessage || kind == .userMessage else { continue }
                items = [item]
            case .process(_, let value): items = value
            }
            if let turn = items.first?.timelineTurnID, !turn.isEmpty {
                if let segmentTurnID, turn != segmentTurnID { flushBounds() }
                segmentTurnID = turn
            }
            if case .process = entry.kind, let row = aliases[entry.id], processStates[row] != nil {
                segmentRows.insert(row)
            }
            for item in items {
                if let row = aliases["message:" + item.id], processStates[row] != nil { segmentRows.insert(row) }
                if item.type == "userMessage" { executionStartedAt = item.processStartedAt.flatMap(parseDate) }
                // Missing dates require no formatter calls or temporary arrays.
                if item.type != "userMessage", let value = item.createdAt, let date = parseDate(value) {
                    if startedAt == nil || date < startedAt! { startedAt = date }
                    if endedAt == nil || date > endedAt! { endedAt = date }
                }
                if let value = item.processStartedAt, let date = parseDate(value),
                   startedAt == nil || date < startedAt! { startedAt = date }
            }
        }
        flushBounds()
        // A commentary-only reply need not have a process row in the source.
        for (row, value) in elapsedStarts where bounds[row]?.startedAt == nil {
            bounds[row] = ReplyBounds(startedAt: parseDate(value), endedAt: nil)
        }
        return Result(entries: projected, rowIDsBySourceID: aliases, boundsByRowID: bounds)
    }
}

