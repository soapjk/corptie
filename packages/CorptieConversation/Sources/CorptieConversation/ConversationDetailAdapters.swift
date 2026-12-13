import SwiftUI
import CorptieClientCore

public enum ConversationReferenceAddKind: String, CaseIterable, Identifiable {
    case localFile, webURL, project, task, agent, session
    public var id: String { rawValue }
    public var title: String {
        switch self {
        case .localFile: "本地文件…"
        case .webURL: "网页链接…"
        case .project: "Project…"
        case .task: "Task…"
        case .agent: "Role…"
        case .session: "其他会话…"
        }
    }
}

public enum ConversationReferenceOperation: String, Identifiable {
    case open, reveal, copyPath, refresh, replace, enable, disable, remove
    public var id: String { rawValue }
    var title: String {
        switch self {
        case .open: "打开引用"
        case .reveal: "在 Finder 中显示"
        case .copyPath: "复制路径"
        case .refresh: "重新检查／刷新"
        case .replace: "重新选择文件…"
        case .enable: "启用引用"
        case .disable: "停用引用"
        case .remove: "移除引用"
        }
    }
}

/// Native platform registration only; reference IDs are resolved by the trusted host.
@MainActor public struct ConversationReferenceManagement {
    let addKinds: [ConversationReferenceAddKind]
    let importFile: (() -> Void)?
    let canAdd: Bool
    let add: (ConversationReferenceAddKind) -> Void
    let operations: (String) -> [ConversationReferenceOperation]
    let perform: (String, ConversationReferenceOperation) -> Void
    public init(addKinds: [ConversationReferenceAddKind], canAdd: Bool,
                add: @escaping (ConversationReferenceAddKind) -> Void,
                operations: @escaping (String) -> [ConversationReferenceOperation],
                perform: @escaping (String, ConversationReferenceOperation) -> Void,
                importFile: (() -> Void)? = nil) {
        self.addKinds = addKinds; self.canAdd = canAdd; self.add = add
        self.operations = operations; self.perform = perform; self.importFile = importFile
    }
}

/// Platform boundaries carry data and actions, never arbitrary card Views.
@MainActor public struct ConversationDetailAdapters {
    public struct Resident {
        let taskTitle: String
        let projectName: String
        let projectDescription: String
        let maintenanceBranch: String?
        public init(taskTitle: String = "", projectName: String = "", projectDescription: String = "", maintenanceBranch: String? = nil) {
            self.maintenanceBranch = maintenanceBranch
            self.taskTitle = taskTitle; self.projectName = projectName; self.projectDescription = projectDescription
        }
    }
    let providerIcon: Image?
    let configuration: ClientDetailConfiguration?
    let selectConfiguration: @MainActor (ClientDetailConfiguration.Field, String) async throws -> Void
    let reloadConfiguration: @MainActor () async -> Void
    let readTurnSummary: @MainActor (String) async throws -> ClientTurnSummary
    let readTurnTrace: @MainActor (String, String?) async throws -> ClientTurnTrace
    let worktreeAPI: @MainActor (String?) async throws -> ClientSessionWorktreeAPI
    let onWorktreeJob: @MainActor (ClientWorktreeJob) -> Void
    let resident: Resident
    let turnSnapshot: ClientTurnSummary?
    let referenceManagement: ConversationReferenceManagement?
    let manageMemory: (@MainActor () -> Void)?
    let openArtifact: ((ClientResourceFocus) -> Void)?
    let openSession: ((String) -> Void)?
    public init(configuration: ClientDetailConfiguration? = nil, providerIcon: Image? = nil,
                selectConfiguration: @escaping @MainActor (ClientDetailConfiguration.Field, String) async throws -> Void = { _, _ in throw ClientDetailConfigurationFailure.unavailable },
                reloadConfiguration: @escaping @MainActor () async -> Void = {},
                readTurnSummary: @escaping @MainActor (String) async throws -> ClientTurnSummary,
                readTurnTrace: @escaping @MainActor (String, String?) async throws -> ClientTurnTrace,
                worktreeAPI: @escaping @MainActor (String?) async throws -> ClientSessionWorktreeAPI,
                onWorktreeJob: @escaping @MainActor (ClientWorktreeJob) -> Void,
                resident: Resident, turnSnapshot: ClientTurnSummary? = nil,
                referenceManagement: ConversationReferenceManagement? = nil,
                manageMemory: (@MainActor () -> Void)? = nil,
                openArtifact: ((ClientResourceFocus) -> Void)? = nil,
                openSession: ((String) -> Void)? = nil) {
        self.providerIcon = providerIcon
        self.configuration = configuration; self.selectConfiguration = selectConfiguration
        self.reloadConfiguration = reloadConfiguration; self.readTurnSummary = readTurnSummary; self.readTurnTrace = readTurnTrace
        self.worktreeAPI = worktreeAPI; self.onWorktreeJob = onWorktreeJob; self.resident = resident
        self.turnSnapshot = turnSnapshot
        self.referenceManagement = referenceManagement
        self.manageMemory = manageMemory
        self.openArtifact = openArtifact
        self.openSession = openSession
    }
}

struct ConversationDetailResidentPreview: View {
    let value: ConversationDetailAdapters.Resident
    var isSyncing = false
    var body: some View {
        ConversationDetailModuleCard(title: "当前会话", systemImage: "bubble.left", headerActions: {
            if isSyncing {
                ProgressView()
                    .controlSize(.mini)
                    .accessibilityLabel("正在同步其余详情")
                    .help("正在同步其余详情")
            }
        }) {
            if !value.taskTitle.isEmpty { Text(value.taskTitle).font(.system(size: 12, weight: .medium)).textSelection(.enabled) }
            if !value.projectName.isEmpty { Text(value.projectName).font(.caption).foregroundStyle(.secondary) }
            if !value.projectDescription.isEmpty { Text(value.projectDescription).font(.caption).foregroundStyle(.secondary).lineLimit(4) }
        }
    }
}
