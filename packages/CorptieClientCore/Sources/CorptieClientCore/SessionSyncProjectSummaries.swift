import Foundation
import Observation

/// Window-local row observation. A status change in one session only updates
/// readers of that row. Membership changes invalidate the lookup table.
@MainActor @Observable
public final class SessionSyncProjectSummaries {
    @MainActor @Observable
    public final class Row {
        public fileprivate(set) var value: Summary
        fileprivate init(_ value: Summary) { self.value = value }
    }

    public struct Summary: Decodable, Equatable, Sendable {
        public let sessionId: String
        public let title: String
        public let executionStatus: String
        public let lastAgentMessageSequence: Int
        public let lastReadMessageSequence: Int
        public var unread: Bool {
            SessionReadAttention.needsUserAttention(executionStatus: executionStatus,
                lastAgentMessageSequence: lastAgentMessageSequence, lastReadMessageSequence: lastReadMessageSequence)
        }
    }

    private var rows: [String: Row] = [:]
    @ObservationIgnored private var generation = UUID()
    public init() {}

    public func summary(for id: String?) -> Summary? {
        guard let id else { return nil }
        return rows[id]?.value
    }

    public func observe(project: String, client: SessionSyncClient) async {
        let token = UUID()
        generation = token
        rows.removeAll()
        let handle = await client.observeSessions(in: project)
        var appliedRevision: String?
        for await update in handle.updates {
            guard !Task.isCancelled, generation == token else { break }
            guard let revision = update.revision, revision != appliedRevision else { continue }
            do {
                let ids = appliedRevision != nil && appliedRevision == update.summaryBaseRevision
                    ? update.changedSummaryIDs : Set(rows.keys).union(update.summaries.keys)
                for id in ids {
                    guard let value = update.summaries[id] else { rows[id] = nil; continue }
                    let summary = try value.decode(Summary.self)
                    if let row = rows[id] {
                        if row.value != summary { row.value = summary }
                    } else { rows[id] = Row(summary) }
                }
                appliedRevision = revision
            } catch {
                ClientFailureDiagnostics.log(error, operation: "SessionSyncProjectSummaries.decode")
            }
        }
        if generation == token { rows.removeAll() }
        await handle.close()
    }
}
