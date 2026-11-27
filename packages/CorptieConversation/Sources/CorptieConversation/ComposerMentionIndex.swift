import Foundation

extension ComposerMentionCatalog {
    /// Immutable search data. Search returns identities, not eagerly formatted
    /// row presentations; the lazy menu resolves only the rows it displays.
    public struct Index: Sendable {
        public struct Match: Identifiable, Sendable, Equatable {
            public let id: String
            public let position: Int
        }

        private struct Entry: Sendable {
            let id: String
            let targetID: String
            let name: String
            let kind: ComposerMentionSuggestion.Kind
            let projectName: String?
            let projectLabel: String

            var detail: String {
                switch kind {
                case .project: projectLabel
                case .session: projectName.map { "Session · Project: \($0)" } ?? "Session"
                case .skill: "Skill"
                case .mcp: "MCP"
                }
            }
        }

        private let entries: [Entry]

        public init(projects: [Project], sessions: [Session], projectLabel: String = "Project", abilities: [Ability] = []) throws {
            let groups = Dictionary(grouping: sessions, by: { $0.projectId ?? "" })
            let projectIDs = Set(projects.map(\.id))
            var entries: [Entry] = []
            entries.reserveCapacity(projects.count + sessions.count)
            func append(_ session: Session, projectName: String?) {
                entries.append(Entry(id: "session:" + session.id, targetID: session.id,
                    name: session.title, kind: .session, projectName: projectName, projectLabel: projectLabel))
            }
            for project in projects {
                try Task.checkCancellation()
                entries.append(Entry(id: "project:" + project.id, targetID: project.id,
                    name: project.name, kind: .project, projectName: nil, projectLabel: projectLabel))
                for session in groups[project.id] ?? [] { append(session, projectName: project.name) }
            }
            for (offset, session) in sessions.enumerated() {
                if offset.isMultiple(of: 128) { try Task.checkCancellation() }
                if !projectIDs.contains(session.projectId ?? "") { append(session, projectName: nil) }
            }
            for ability in abilities where ability.kind == .skill || ability.kind == .mcp {
                try Task.checkCancellation()
                entries.append(Entry(id: ability.kind.rawValue + ":" + ability.id, targetID: ability.id,
                    name: ability.name, kind: ability.kind, projectName: nil, projectLabel: projectLabel))
            }
            self.entries = entries
        }

        public func matches(query: String, currentSessionID: String,
                            activeMentionIDs: Set<String>) throws -> [Match] {
            guard activeMentionIDs.count < ComposerShellMetrics.maximumMentions else { return [] }
            let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
            var result: [Match] = []
            for (position, entry) in entries.enumerated() {
                if position.isMultiple(of: 128) { try Task.checkCancellation() }
                guard !(entry.kind == .session && entry.targetID == currentSessionID),
                      !activeMentionIDs.contains(entry.id) else { continue }
                if needle.isEmpty || entry.name.localizedCaseInsensitiveContains(needle)
                    || entry.targetID.localizedCaseInsensitiveContains(needle)
                    || entry.detail.localizedCaseInsensitiveContains(needle) {
                    result.append(Match(id: entry.id, position: position))
                }
            }
            return result
        }

        public func suggestion(for match: Match) -> ComposerMentionSuggestion? {
            guard entries.indices.contains(match.position), entries[match.position].id == match.id else { return nil }
            let entry = entries[match.position]
            return ComposerMentionSuggestion(kind: entry.kind, targetId: entry.targetID,
                displayName: entry.name, detail: entry.detail)
        }
    }
}
