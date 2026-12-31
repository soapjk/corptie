import Foundation

private func nonblank(_ value: String?) -> String? {
    guard let value, value.contains(where: { !$0.isWhitespace }) else { return nil }
    return value
}

/// Only the product's receipt rows participate. In particular, the delivered
/// reminder is a separate message, even if it has the same run ID.
public protocol ConversationAutomationItem: ConversationTimelineItem {
    var automationId: String? { get }
    var automationName: String? { get }
    var automationRunId: String? { get }
    var automationRunStatus: String? { get }
    var automationRunError: String? { get }
    var automationReceipt: ConversationAutomationReceipt? { get }
    var automationEventType: String? { get }
    var automationEventOccurredAt: String? { get }
}

public extension ConversationAutomationItem {
    var isAutomationReceipt: Bool {
        guard type == "automationEvent", !id.isEmpty, !timelineHasImages, !timelineIsWithdrawn,
              timelineMessageOrigin != "scheduled_task",
              ConversationPresentationKind.resolve(type: type, presentationRole: presentationRole) == .automationEvent
        else { return false }
        if let automationReceipt { return automationReceipt.schemaVersion == 1 }
        switch automationEventType {
        case "ScheduledSessionTaskCreated", "ScheduledSessionTaskDue", "ScheduledSessionTaskExpired",
             "ScheduledSessionRunQueued", "ScheduledSessionRunStarted", "ScheduledSessionRunCompleted",
             "ScheduledSessionRunFailed", "ScheduledSessionRunMissed", "ScheduledSessionRunCancelled":
            return true
        default: return false
        }
    }

    fileprivate var receiptStatus: String {
        let state = automationReceipt?.execution?.status ?? automationRunStatus
        if automationRunError != nil && state != "retry_wait" { return "failed" }
        if let state { return state }
        switch automationEventType {
        case "ScheduledSessionTaskExpired": return "expired"
        case "ScheduledSessionTaskDue": return "pending"
        case "ScheduledSessionRunQueued": return "queued"
        case "ScheduledSessionRunStarted": return "running"
        case "ScheduledSessionRunCompleted": return "completed"
        case "ScheduledSessionRunFailed": return "failed"
        case "ScheduledSessionRunCancelled": return "cancelled"
        case "ScheduledSessionRunMissed": return "missed"
        default: return automationRunId == nil ? "created" : "unknown"
        }
    }

    fileprivate var receiptTitle: String? {
        guard let name = automationName, !name.isEmpty, name != automationReceipt?.plan.message else { return nil }
        return ConversationAutomationReceipt.Field.preview(name)
    }
}

/// Compact, language-independent metadata. The native lists materialize an
/// original receipt only for a visible record in a disclosed section.
public struct ConversationAutomationRow: Equatable, Hashable, Sendable, Identifiable {
    public struct StatusCount: Hashable, Sendable {
        public let status: String
        public let count: Int
    }

    public struct Alert: Hashable, Sendable {
        public let title: String?
        public let status: String
        public let reason: String?
    }

    public enum Content: Hashable, Sendable {
        case group(count: Int, records: Int, runs: Int, hasUnidentified: Bool, states: [StatusCount],
                   alerts: [Alert], additionalAlerts: Int)
        case section(title: String?, time: Date?, status: String, runs: Int)
        case more(remaining: Int)
        case record(index: Int)
    }

    public let id: String
    public let key: String
    public let expanded: Bool
    public let content: Content

    public static func detailKey(_ id: String) -> String { "scheduled-trigger:" + id }
    public static func recordID(_ id: String) -> String { "automation-record:" + id }

    public static func status(_ status: String, words: ConversationEventText) -> String {
        ConversationAutomationReceipt.statusLabel(status == "created" ? nil : status, words: words)
    }

    public var alerts: [Alert] {
        if case .group(_, _, _, _, _, let alerts, _) = content { return alerts }
        return []
    }

    public var additionalAlerts: Int {
        if case .group(_, _, _, _, _, _, let count) = content { return count }
        return 0
    }

    public func label(_ words: ConversationEventText) -> String {
        let (title, detail) = heading(words)
        return detail.isEmpty ? title : title + " · " + detail
    }

    public func heading(_ words: ConversationEventText) -> (title: String, detail: String) {
        switch content {
        case .group(let count, let records, let runs, let unidentified, let states, _, _):
            let title = words.text("自动化", "Automations")
            let recordLabel = words.text("\(records) 条记录", "\(records) records")
            let itemLabel = words.text("\(count) 项", count == 1 ? "1 item" : "\(count) items")
            var parts: [String] = []
            if unidentified {
                parts.append(recordLabel)
            } else if expanded {
                parts += [itemLabel, recordLabel]
            }
            if !expanded && !unidentified {
                for state in states {
                    let status = Self.status(state.status, words: words)
                    parts.append(words.text("\(state.count) 项\(status)", "\(state.count) \(status.lowercased())"))
                }
                if runs > count { parts.append(words.text("\(runs) 次运行", "\(runs) runs")) }
            }
            return (title, parts.joined(separator: " · "))
        case .section(let title, _, _, _):
            return (title ?? words.automationTitle, "")
        case .more(let remaining):
            return (words.text("显示更多（剩余 \(remaining)）", "Show more (\(remaining) remaining)"), "")
        case .record: return ("", "")
        }
    }
}

/// The first source ID remains the scroll anchor. All other source IDs remain
/// addressable, including when a history prepend extends the group.
public final class ConversationAutomationGroup<Item: ConversationTimelineItem>: Sendable {
    public struct Section: Equatable, Sendable {
        public let key: String
        public fileprivate(set) var indices: [Int]
        public fileprivate(set) var runs: Int
    }

    public let items: [Item]
    public let sections: [Section]
    public let revision: Int
    public let key: String
    private let summary: ConversationAutomationRow.Content
    private let locations: [String: (section: Int, offset: Int)]

    public func contains(rowID: String) -> Bool {
        rowID.hasPrefix("message:") && locations[String(rowID.dropFirst("message:".count))] != nil
    }

    private init(items: [Item], sections: [Section], locations: [String: (section: Int, offset: Int)],
                 summary: ConversationAutomationRow.Content, revision: Int) {
        self.items = items
        self.sections = sections
        self.locations = locations
        self.summary = summary
        self.revision = revision
        key = "automation-group:" + items[0].id
    }
}

extension ConversationAutomationGroup: Equatable where Item: Equatable {
    public static func == (lhs: ConversationAutomationGroup, rhs: ConversationAutomationGroup) -> Bool {
        lhs === rhs || (lhs.revision == rhs.revision && lhs.items == rhs.items)
    }
}

public extension ConversationAutomationGroup where Item: ConversationAutomationItem {
    /// Group before windowing. Keep boundaries introduced by prose, actions,
    /// process rows and local calendar days. No time-gap heuristic.
    static func grouping(_ source: [ConversationEntry<Item>], calendar: Calendar = .current) -> [ConversationEntry<Item>] {
        guard source.count > 1, source.contains(where: {
            if case .message(let item) = $0.kind { return item.type == "automationEvent" }
            return false
        }) else { return source }
        var result: [ConversationEntry<Item>] = []
        var buffer: [Item] = []
        var positions: [String: Int] = [:]
        var day: DateInterval?
        func flush() {
            guard let first = buffer.first else { return }
            var entry = ConversationEntry<Item>(kind: .message(first))
            if buffer.count > 1 { entry.automationGroup = make(buffer) }
            result.append(entry)
            buffer = []
            positions.removeAll(keepingCapacity: true)
            day = nil
        }
        for entry in source {
            guard case .message(let item) = entry.kind, item.isAutomationReceipt,
                  entry.automationGroup == nil, entry.mediaItems.isEmpty else {
                flush()
                result.append(entry)
                continue
            }
            // Reconciliation can redeliver one run with its latest status.
            // The scheduler keeps the same source ID throughout that run.
            if let index = positions[item.id] {
                buffer[index] = item
                continue
            }
            if let time = (item.createdAt ?? item.automationEventOccurredAt).flatMap(ConversationTimestampText.projectionDate) {
                // Calendar days need not last 24 hours. Midnight belongs to the next day.
                if let day, time < day.start || time >= day.end { flush() }
                if day == nil { day = calendar.dateInterval(of: .day, for: time) }
            }
            positions[item.id] = buffer.count
            buffer.append(item)
        }
        flush()
        return result
    }

    private static func make(_ items: [Item]) -> ConversationAutomationGroup {
        var sections: [Section] = []
        var byAutomation: [String: Int] = [:]
        var bySource: [String: (section: Int, offset: Int)] = [:]
        var hash = Hasher()
        var counts: [String: Int] = [:]
        var alerts: [ConversationAutomationRow.Alert] = []
        var additionalAlerts = 0
        var runs = 0
        var unidentified = false
        for (index, item) in items.enumerated() {
            let id = nonblank(item.automationId)
            let section = id.flatMap { byAutomation[$0] } ?? sections.count
            if section == sections.count {
                if let id { byAutomation[id] = section } else { unidentified = true }
                sections.append(.init(key: "automation-item:" + item.id, indices: [], runs: 0))
            }
            bySource[item.id] = (section, sections[section].indices.count)
            sections[section].indices.append(index)
            if item.automationRunId?.isEmpty == false {
                sections[section].runs += 1
                runs += 1
            }
            hash.combine(item.id)
            hash.combine(id)
            hash.combine(item.automationReceipt?.revision)
            hash.combine(item.automationName)
            hash.combine(item.automationRunId)
            hash.combine(item.receiptStatus)
            hash.combine(item.automationEventOccurredAt ?? item.createdAt)
            if item.automationReceipt == nil { hash.combine(item.text) }
        }
        for section in sections {
            guard let last = section.indices.last else { continue }
            let item = items[last]
            let status = item.receiptStatus
            counts[status, default: 0] += 1
            let execution = item.automationReceipt?.execution
            let reason = nonblank(execution?.errorMessage) ?? nonblank(execution?.errorCode)
            if ["failed", "expired", "missed", "skipped"].contains(status) || reason != nil || item.automationRunError != nil {
                // Keep the summary bounded even during a widespread failure.
                // Every affected item still has its own status in the list.
                guard alerts.count < 2 else {
                    additionalAlerts += 1
                    continue
                }
                alerts.append(.init(title: item.receiptTitle, status: status,
                    reason: reason.map(ConversationAutomationReceipt.Field.preview)))
            }
        }
        let states = counts.keys.sorted().map { ConversationAutomationRow.StatusCount(status: $0, count: counts[$0] ?? 0) }
        let summary = ConversationAutomationRow.Content.group(count: sections.count, records: items.count,
            runs: runs, hasUnidentified: unidentified, states: states, alerts: alerts, additionalAlerts: additionalAlerts)
        hash.combine(summary)
        return .init(items: items, sections: sections, locations: bySource,
                     summary: summary, revision: hash.finalize())
    }

    /// Native row reuse only needs the keys that can change this group. Do
    /// not regenerate section titles, dates and record rows on every text delta.
    func disclosureKeys(in expanded: Set<String>) -> Set<String> {
        guard expanded.contains(key) else { return [] }
        return expanded.filter { id in
            var owner = id[...]
            if id.hasPrefix("automation-more:") {
                // A page key wraps its group or section key. Source IDs may contain colons.
                let page = id.dropFirst("automation-more:".count)
                guard let end = page.firstIndex(of: ":") else { return false }
                owner = page[page.index(after: end)...]
            }
            if owner == key { return true }
            guard owner.hasPrefix("automation-item:") || owner.hasPrefix("scheduled-trigger:"),
                  let separator = owner.firstIndex(of: ":") else { return false }
            return locations[String(owner[owner.index(after: separator)...])] != nil
        }
    }

    /// Page both axes so opening a long history never lays out a thousand cards.
    /// Explicitly located records are included without loading all earlier pages.
    func rows(expanded: Set<String>) -> [ConversationAutomationRow] {
        let open = expanded.contains(key)
        var result = [ConversationAutomationRow(id: "message:" + items[0].id, key: key, expanded: open, content: summary)]
        guard open else { return result }
        // Extra rows are bounded by the user's explicit selections, even for
        // a jump directly to a very old record in a long run history.
        var opened = Set<Int>()
        var details: [Int: Set<Int>] = [:]
        for id in expanded {
            if id.hasPrefix("automation-item:"), let index = locations[String(id.dropFirst("automation-item:".count))]?.section {
                opened.insert(index)
            } else if id.hasPrefix("scheduled-trigger:") {
                let source = String(id.dropFirst("scheduled-trigger:".count))
                if let location = locations[source] {
                    details[location.section, default: []].insert(sections[location.section].indices.count - 1 - location.offset)
                }
            }
        }
        func page(_ key: String, count: Int, size: Int, extra: Set<Int>, show: (Int) -> Void) {
            var limit = min(size, count)
            while limit < count, expanded.contains("automation-more:\(limit):" + key) { limit = min(limit + size, count) }
            for index in 0..<limit { show(index) }
            let additional = extra.filter { $0 >= limit }.sorted()
            for index in additional { show(index) }
            if limit + additional.count < count {
                let id = "automation-more:\(limit):" + key
                result.append(.init(id: id, key: id, expanded: false, content: .more(remaining: count - limit - additional.count)))
            }
        }
        page(key, count: sections.count, size: 24, extra: opened) { index in
            let section = sections[index]
            guard let last = section.indices.last else { return }
            let latest = items[last]
            let time = (latest.automationEventOccurredAt ?? latest.createdAt).flatMap(ConversationTimestampText.projectionDate)
            let disclosed = expanded.contains(section.key)
            result.append(.init(id: section.key, key: section.key, expanded: disclosed,
                content: .section(title: latest.receiptTitle, time: time, status: latest.receiptStatus, runs: section.runs)))
            guard disclosed else { return }
            page(section.key, count: section.indices.count, size: 8, extra: details[index] ?? []) { offset in
                let i = section.indices[section.indices.count - 1 - offset]
                let id = items[i].id
                let detail = ConversationAutomationRow.detailKey(id)
                result.append(.init(id: ConversationAutomationRow.recordID(id), key: detail,
                                    expanded: expanded.contains(detail), content: .record(index: i)))
            }
        }
        return result
    }

    func toggle(_ disclosure: String, in expanded: inout Set<String>) {
        if expanded.remove(disclosure) != nil { return }
        expanded.insert(disclosure)
        if disclosure.hasPrefix("automation-item:"),
           let index = locations[String(disclosure.dropFirst("automation-item:".count))]?.section,
           let latest = sections[index].indices.last {
            expanded.insert(ConversationAutomationRow.detailKey(items[latest].id))
        }
    }

    @discardableResult
    func reveal(_ sourceID: String, in expanded: inout Set<String>) -> String? {
        guard let index = locations[sourceID]?.section else { return nil }
        let section = sections[index]
        expanded.insert(key)
        expanded.insert(section.key)
        expanded.insert(ConversationAutomationRow.detailKey(sourceID))
        return ConversationAutomationRow.recordID(sourceID)
    }

    /// A previously visible single receipt, or the first group on an older
    /// page, may now be inside a group whose first source ID is different.
    static func preservingDisclosure(_ expanded: Set<String>, from previous: [ConversationEntry<Item>],
                                     to next: [ConversationEntry<Item>]) -> Set<String> {
        guard !expanded.isEmpty else { return expanded }
        var result = expanded
        let groups = next.compactMap(\.automationGroup)
        guard !groups.isEmpty else { return expanded }
        for entry in previous {
            guard case .message(let item) = entry.kind, item.type == "automationEvent" else { continue }
            if let old = entry.automationGroup {
                guard expanded.contains(old.key),
                      let new = groups.first(where: { $0.locations[item.id] != nil }), new.key != old.key else { continue }
                result.insert(new.key)
                for section in old.sections where expanded.contains(section.key) {
                    if let first = section.indices.first, let index = new.locations[old.items[first].id]?.section {
                        result.insert(new.sections[index].key)
                    }
                }
            } else if expanded.contains(ConversationAutomationRow.detailKey(item.id)) {
                groups.first { $0.locations[item.id] != nil }?.reveal(item.id, in: &result)
            }
        }
        return result
    }
}
