import Foundation

/// Provider-neutral Project and Task context for user-facing notifications.
public struct NotificationResourceContext: Equatable, Sendable {
    public let projectName: String?
    public let taskTitle: String?

    public init(projectName: String? = nil, taskTitle: String? = nil) {
        self.projectName = Self.nonEmpty(projectName)
        self.taskTitle = Self.nonEmpty(taskTitle)
    }

    public var isEmpty: Bool { projectName == nil && taskTitle == nil }

    public func displayLine(projectLabel: String = "项目", taskLabel: String = "Task") -> String? {
        let parts = [
            projectName.map { "\(projectLabel)：\($0)" },
            taskTitle.map { "\(taskLabel)：\($0)" }
        ].compactMap { $0 }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    private static func nonEmpty(_ value: String?) -> String? {
        guard let value = value?.trimmingCharacters(in: .whitespacesAndNewlines), !value.isEmpty else {
            return nil
        }
        return value
    }
}

/// A compact lookup built from the current inventory. Exact Session IDs win;
/// provider/logical aliases are only used when their suffix has one match.
public struct NotificationResourceIndex: Sendable {
    public struct Project: Sendable {
        public let id: String
        public let name: String
        public init(id: String, name: String) { self.id = id; self.name = name }
    }

    public struct WorkerSession: Sendable {
        public let id: String
        public let title: String
        public let projectID: String
        public init(id: String, title: String, projectID: String) {
            self.id = id; self.title = title; self.projectID = projectID
        }
    }

    public struct Session: Sendable {
        public let id: String
        public let projectID: String?
        public let workerSessionID: String?
        public let logicalSessionID: String?
        public let title: String?
        public init(id: String, projectID: String?, workerSessionID: String?, logicalSessionID: String? = nil, title: String? = nil) {
            self.id = id; self.projectID = projectID; self.workerSessionID = workerSessionID
            self.logicalSessionID = logicalSessionID; self.title = title
        }
    }

    private let projectsByID: [String: Project]
    private let tasksByID: [String: WorkerSession]
    private let sessionsByID: [String: Session]
    private let sessionsByLogicalID: [String: Session]
    private let uniqueSessionsByAlias: [String: Session]

    public init(projects: [Project] = [], tasks: [WorkerSession] = [], sessions: [Session] = []) {
        projectsByID = Dictionary(uniqueKeysWithValues: projects.map { ($0.id, $0) })
        tasksByID = Dictionary(uniqueKeysWithValues: tasks.map { ($0.id, $0) })
        sessionsByID = Dictionary(uniqueKeysWithValues: sessions.map { ($0.id, $0) })

        sessionsByLogicalID = Dictionary(grouping: sessions.filter { $0.logicalSessionID != nil },
            by: { $0.logicalSessionID! }).reduce(into: [:]) { result, entry in
                if entry.value.count == 1 { result[entry.key] = entry.value[0] }
            }
        let groups = Dictionary(grouping: sessions.filter { $0.logicalSessionID == nil }, by: { Self.alias(for: $0.id) })
        uniqueSessionsByAlias = groups.reduce(into: [:]) { result, entry in
            if entry.value.count == 1 { result[entry.key] = entry.value[0] }
        }
    }

    public init(projects: [ClientProject], tasks: [ClientWorkerSession], sessions: [ClientSession]) {
        self.init(
            projects: projects.map { Project(id: $0.id, name: $0.name) },
            tasks: tasks.map { WorkerSession(id: $0.id, title: $0.title, projectID: $0.projectId) },
            sessions: sessions.map { Session(id: $0.id, projectID: $0.projectId, workerSessionID: $0.workerSessionId, logicalSessionID: $0.logicalSessionId, title: $0.title) }
        )
    }

    public func context(forSessionID sessionID: String?) -> NotificationResourceContext {
        guard let sessionID else { return NotificationResourceContext() }
        let session = sessionsByLogicalID[sessionID] ?? sessionsByID[sessionID] ?? uniqueSessionsByAlias[Self.alias(for: sessionID)]
        guard let session else { return NotificationResourceContext() }
        let task = session.workerSessionID.flatMap { tasksByID[$0] }
        let projectID = session.projectID ?? task?.projectID
        return NotificationResourceContext(
            projectName: projectID.flatMap { projectsByID[$0]?.name },
            taskTitle: session.title ?? task?.title
        )
    }

    private static func alias(for sessionID: String) -> String {
        let parts = sessionID.split(separator: ":", maxSplits: 1, omittingEmptySubsequences: false)
        return parts.count == 2 ? String(parts[1]) : sessionID
    }
}
