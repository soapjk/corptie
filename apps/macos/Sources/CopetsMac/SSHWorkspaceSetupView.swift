import Observation
import SwiftUI
import CorptieConversation

struct SSHConnectionResource: Decodable, Identifiable, Hashable {
    let connectionId: String
    let label: String
    let hostIdentity: String
    let hostAlias: String
    var id: String { connectionId }
}

struct SSHConnectionsEnvelope: Decodable {
    let connections: [SSHConnectionResource]
    let aliases: [String]
}

struct SSHHostInspection: Decodable {
    struct Target: Decodable {
        let hostname: String
        let port: String
        let user: String
    }
    struct Key: Decodable, Identifiable {
        let algorithm: String
        let fingerprint: String
        var id: String { fingerprint }
    }
    let hostAlias: String
    let target: Target
    let scanned: Bool?
    let keys: [Key]
}

struct SSHConnectionEnvelope: Decodable {
    let connection: SSHConnectionResource
}

struct SSHWorkspaceObservationEnvelope: Decodable {
    let observation: SSHWorkspaceObservation?
}

struct SSHWorkspaceObservation: Decodable {
    struct Tree: Decodable, Identifiable {
        let path: String
        let headOid: String
        let branchRef: String?
        let detached: Bool
        let locked: Bool
        let prunable: Bool
        var id: String { path }
    }
    let rootPath: String
    let worktrees: [Tree]
    let observedAt: String
}

private struct SSHConfigurationAPIError: Decodable { let error: String; let code: String? }

@MainActor
protocol SSHWorkspaceAPI {
    func checkHost(_ connectionId: String) async throws -> String
    func removeConnection(_ id: String) async throws
    func listConnections() async throws -> SSHConnectionsEnvelope
    func inspectAlias(_ alias: String) async throws -> SSHHostInspection
    func testConnection(source: String, fingerprint: String) async throws -> Bool
    func registerConnection(alias: String, label: String, fingerprint: String) async throws -> SSHConnectionEnvelope
    func inspectCommand(_ command: String) async throws -> SSHHostInspection
    func registerCommand(_ command: String, label: String, fingerprint: String) async throws -> SSHConnectionEnvelope
    func registerWorkspace(connectionId: String, rootPath: String) async throws -> WorkspaceRegistrationEnvelope
    func observation(workspaceId: String) async throws -> SSHWorkspaceObservationEnvelope
    func probe(workspaceId: String) async throws -> SSHWorkspaceObservationEnvelope
}

@MainActor
struct SSHWorkspaceHTTPClient: SSHWorkspaceAPI {
    var baseURL = CorptieAppEnvironment.backendBaseURL
    var send: @MainActor (URLRequest) async throws -> (Data, URLResponse) = { request in
        let (data, response) = try await URLSession.shared.data(for: request)
        return (data, response)
    }

    private func sourceKey(_ source: String) -> String { source.contains(where: { $0.isWhitespace }) || source.hasPrefix("/") ? "command" : "hostAlias" }

    func removeConnection(_ id: String) async throws {
        struct Result: Decodable { let removed: Bool }
        let result: Result = try await request("ssh/connections/remove", input: ["connectionId": id])
        guard result.removed else { throw URLError(.badServerResponse) }
    }

    func listConnections() async throws -> SSHConnectionsEnvelope { try await request("ssh/connections") }
    func inspectAlias(_ alias: String) async throws -> SSHHostInspection {
        try await request("ssh/connections/inspect", input: [sourceKey(alias): alias])
    }
    func testConnection(source: String, fingerprint: String) async throws -> Bool {
        struct Result: Decodable { let connected: Bool; let serviceDetected: Bool }
        let result: Result = try await request("ssh/connections/test", input: [sourceKey(source): source, "fingerprint": fingerprint])
        guard result.connected else { throw URLError(.cannotConnectToHost) }
        return result.serviceDetected
    }
    func registerConnection(alias: String, label: String, fingerprint: String) async throws -> SSHConnectionEnvelope {
        try await request("ssh/connections", input: [sourceKey(alias): alias, "label": label, "fingerprint": fingerprint, "verifyConnection": "yes"])
    }
    func inspectCommand(_ command: String) async throws -> SSHHostInspection {
        try await request("ssh/connections/inspect", input: ["command": command])
    }
    func registerCommand(_ command: String, label: String, fingerprint: String) async throws -> SSHConnectionEnvelope {
        try await request("ssh/connections", input: ["command": command, "label": label, "fingerprint": fingerprint, "verifyConnection": "yes"])
    }
    func registerWorkspace(connectionId: String, rootPath: String) async throws -> WorkspaceRegistrationEnvelope {
        try await request("ssh/workspaces", input: ["connectionId": connectionId, "rootPath": rootPath])
    }
    func observation(workspaceId: String) async throws -> SSHWorkspaceObservationEnvelope {
        try await request("ssh/workspaces/\(workspaceId)/observation")
    }
    func probe(workspaceId: String) async throws -> SSHWorkspaceObservationEnvelope {
        try await request("ssh/workspaces/\(workspaceId)/probe", input: [:])
    }

    func checkHost(_ connectionId: String) async throws -> String {
        struct Health: Decodable {
            let serviceDetected: Bool?
            let ready: Bool
            let version: String
        }
        let health: Health = try await request("ssh/connections/backend-health", input: ["connectionId": connectionId])
        if health.serviceDetected == false { return L10n("SSH 已连通，未检测到 Corptie 服务") }
        return health.ready ? "Corptie " + health.version + " · " + L10n("主机已就绪") : L10n("SSH 已连通，主机正在初始化")
    }

    func request<T: Decodable>(_ path: String, input: [String: String]? = nil) async throws -> T {
        var request = URLRequest(url: baseURL.appending(path: path))
        request.timeoutInterval = 30
        if let input {
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONEncoder().encode(input)
        }
        let (data, response) = try await send(request)
        try Task.checkCancellation()
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            let failure = try? JSONDecoder().decode(SSHConfigurationAPIError.self, from: data)
            let message = failure?.code == "SSH_CONNECTION_IN_USE" ? L10n("远端 Workspace 正在使用此连接，无法删除。") : (failure?.error ?? L10n("SSH 配置请求失败"))
            throw NSError(domain: "SSHWorkspace", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
        }
        return try JSONDecoder().decode(T.self, from: data)
    }
}

/// A confirmation is valid only for the input and host key that passed the login test.
@MainActor @Observable
final class SSHConnectionInput {
    private struct Review {
        let label: String
        let fingerprint: String
        let serviceDetected: Bool
    }

    private(set) var command = ""
    private(set) var alias = ""
    @ObservationIgnored private var revision = 0
    private var review: Review?
    private(set) var savedConnection: SSHConnectionResource?
    var serviceDetected: Bool? { review?.serviceDetected }
    private var source: String { alias.isEmpty ? command.trimmingCharacters(in: .whitespacesAndNewlines) : alias }
    var canInspect: Bool { !source.isEmpty }

    func enterCommand(_ value: String) {
        command = value
        alias = ""
        resetReview()
    }

    func selectAlias(_ value: String) {
        alias = value
        command = ""
        resetReview()
    }

    private func resetReview() {
        revision += 1
        review = nil
        savedConnection = nil
    }

    func test(using client: any SSHWorkspaceAPI) async throws {
        resetReview()
        let startedAt = revision
        let target = source
        guard !target.isEmpty else { return }
        let inspection: SSHHostInspection
        if alias.isEmpty { inspection = try await client.inspectCommand(target) }
        else { inspection = try await client.inspectAlias(target) }
        guard let fingerprint = inspection.keys.first?.fingerprint, !fingerprint.isEmpty else {
            throw URLError(.cannotParseResponse)
        }
        try Task.checkCancellation()
        guard revision == startedAt else { return }
        let detected = try await client.testConnection(source: target, fingerprint: fingerprint)
        try Task.checkCancellation()
        guard revision == startedAt else { return }
        review = Review(label: inspection.hostAlias, fingerprint: fingerprint, serviceDetected: detected)
    }

    func confirm(using client: any SSHWorkspaceAPI) async throws {
        guard let review else { return }
        // A failed confirmation must not leave an old success message or a reusable pin.
        self.review = nil
        let startedAt = revision
        let target = source
        let envelope: SSHConnectionEnvelope
        if alias.isEmpty {
            envelope = try await client.registerCommand(target, label: review.label, fingerprint: review.fingerprint)
        } else {
            envelope = try await client.registerConnection(alias: target, label: review.label, fingerprint: review.fingerprint)
        }
        try Task.checkCancellation()
        guard revision == startedAt else { return }
        savedConnection = envelope.connection
    }
}

struct SSHWorkspaceSetupView: View {
    @Binding var workspaceId: String?
    var hostSetup = false
    var initialConnection: String? = nil
    @State private var backendStatus: String?
    @Environment(\.dismiss) private var dismiss
    @State private var connections: [SSHConnectionResource] = []
    @State private var aliases: [String] = []
    @State private var selectedConnection = ""
    @State var input = SSHConnectionInput()
    @State private var rootPath = ""
    @State private var errorMessage: String?
    private var savedConnection: SSHConnectionResource? { input.savedConnection }
    @State private var confirmingRemoval = false
    @State private var removedLabel: String?
    @State private var isBusy = false
    @State private var operation: Task<Void, Never>?
    var client: any SSHWorkspaceAPI = SSHWorkspaceHTTPClient()

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(hostSetup ? L10n("SSH 项目主机") : L10n("SSH 远程 Workspace")).font(.title3.bold())
            Form {
                if let savedConnection {
                    Label("\(L10n("已保存")) · \(savedConnection.label)", systemImage: "checkmark.circle.fill")
                        .accessibilityIdentifier("ssh.connection.success")
                } else {
                    connectionForm
                }
                if savedConnection == nil && !input.canInspect && !connections.isEmpty {
                    CorptiePicker(L10n("SSH 连接"), selection: $selectedConnection) {
                        Text(L10n("请选择连接")).tag("")
                        ForEach(connections) { connection in
                            Text("\(connection.label) · \(connection.hostAlias)").tag(connection.connectionId)
                        }
                    }
                    .accessibilityIdentifier("ssh.workspace.connection")
                }
                if !selectedConnection.isEmpty {
                    Button(L10n("删除已保存的连接"), role: .destructive) { confirmingRemoval = true }
                        .corptieFormRow()
                }
                if !hostSetup && !selectedConnection.isEmpty {
                    TextField(L10n("远端仓库绝对根目录"), text: $rootPath, prompt: Text("/home/user/project"))
                        .accessibilityIdentifier("ssh.workspace.root")
                    Text(L10n("目录是命令工作目录，不是安全沙箱。项目和 Worktree 保留在远端，Provider 与认证保留在本机。"))
                        .font(.caption).foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .formStyle(.grouped)
            .disabled(isBusy)

            if hostSetup {
                if let backendStatus { Text(backendStatus).accessibilityIdentifier("ssh.connection.health") }
            } else if !selectedConnection.isEmpty {
                Text(L10n("保存仅记录本机配置。尚未验证远端仓库、Provider 工具路由和进程管理，暂不能用于项目执行。"))
                    .font(.callout).foregroundStyle(.secondary)
                    .accessibilityIdentifier("ssh.workspace.availability")
            }
            if let removedLabel {
                Label("\(L10n("已删除连接")) · \(removedLabel)", systemImage: "checkmark.circle")
            }
            if let errorMessage {
                Text(errorMessage).font(.callout).foregroundStyle(.red).textSelection(.enabled)
                    .accessibilityIdentifier("ssh.connection.error")
            }
            HStack {
                if isBusy { ProgressView().controlSize(.small) }
                Spacer()
                Button(savedConnection == nil ? L10n("取消") : L10n("完成")) { operation?.cancel(); dismiss() }
                    .buttonStyle(.corptieInline)
                    .keyboardShortcut(.cancelAction)
                if hostSetup {
                    Button(L10n("测试主机连接")) { run(checkBackend) }.buttonStyle(.corptieAction)
                        .disabled(isBusy || selectedConnection.isEmpty)
                        .accessibilityIdentifier("ssh.connection.checkHost")
                } else if !selectedConnection.isEmpty {
                    Button(L10n("保存配置")) { run(saveWorkspace) }.buttonStyle(.corptiePrimary)
                        .keyboardShortcut(.defaultAction)
                        .disabled(isBusy || selectedConnection.isEmpty || !rootPath.hasPrefix("/"))
                        .accessibilityIdentifier("ssh.workspace.save")
                }
            }
        }
        .padding(16)
        .frame(width: 520)
        .alert(L10n("删除已保存的连接"), isPresented: $confirmingRemoval) {
            Button(L10n("取消"), role: .cancel) {}
            Button(L10n("删除"), role: .destructive) { run(removeSelectedConnection) }
        } message: {
            Text(connections.first { $0.id == selectedConnection }?.label ?? "")
        }
        .task { await loadConnections() }
        .onDisappear { operation?.cancel() }
        .onChange(of: selectedConnection) { _, _ in backendStatus = nil }
    }

    @MainActor private func checkBackend() async throws {
        backendStatus = nil
        backendStatus = try await client.checkHost(selectedConnection)
    }

    private var connectionForm: some View {
        VStack(alignment: .leading, spacing: 10) {
            TextField(L10n("SSH 命令"), text: Binding(get: { input.command }, set: { input.enterCommand($0); invalidateSelection() }), prompt: Text("ssh -p 22 user@host"))
                .accessibilityIdentifier("ssh.connection.command")
            CorptiePicker(L10n("或选择 OpenSSH Host"), selection: Binding(get: { input.alias }, set: { input.selectAlias($0); invalidateSelection() })) {
                Text(L10n("请选择 Host")).tag("")
                ForEach(aliases, id: \.self) { Text($0).tag($0) }
            }
            .controlSize(.small)
            .accessibilityIdentifier("ssh.connection.alias")
            if aliases.isEmpty {
                Text(L10n("未找到本机 Host 别名，可在上方输入 SSH 命令。"))
                    .font(.caption).foregroundStyle(.secondary)
            }
            Button(L10n("测试连接")) { run { try await input.test(using: client) } }
                .buttonStyle(.corptieAction)
                .disabled(!input.canInspect)
                .accessibilityIdentifier("ssh.connection.test")
            if let serviceDetected = input.serviceDetected {
                Text(serviceDetected ? L10n("SSH 已连通，已检测到 Corptie 服务") : L10n("SSH 已连通，未检测到 Corptie 服务"))
                    .font(.callout)
                    .accessibilityIdentifier("ssh.connection.result")
                Button(L10n("确认连接")) { run(registerConnection) }
                    .buttonStyle(.corptiePrimary)
                    .accessibilityIdentifier("ssh.connection.confirm")
            }
        }
        .padding(.vertical, 8)
    }

    private func invalidateSelection() {
        selectedConnection = ""
        backendStatus = nil
        errorMessage = nil
    }

    private func run(_ action: @escaping @MainActor () async throws -> Void) {
        guard !isBusy else { return }
        isBusy = true
        removedLabel = nil
        errorMessage = nil
        operation = Task { @MainActor in
            defer { isBusy = false }
            do { try await action() }
            catch is CancellationError { }
            catch { if !Task.isCancelled { errorMessage = error.localizedDescription } }
        }
    }

    @MainActor private func removeSelectedConnection() async throws {
        guard let target = connections.first(where: { $0.id == selectedConnection }) else { return }
        try await client.removeConnection(target.id)
        connections.removeAll { $0.id == target.id }
        input = SSHConnectionInput()
        invalidateSelection()
        rootPath = ""
        removedLabel = target.label
    }

    @MainActor private func loadConnections() async {
        isBusy = true
        defer { isBusy = false }
        do {
            let envelope = try await client.listConnections()
            connections = envelope.connections
            aliases = envelope.aliases
            if selectedConnection.isEmpty {
                selectedConnection = connections.first { $0.connectionId == initialConnection }?.connectionId ?? (hostSetup ? connections.first?.connectionId : nil) ?? ""
            }
        } catch { if !Task.isCancelled { errorMessage = error.localizedDescription } }
    }

    @MainActor private func registerConnection() async throws {
        try await input.confirm(using: client)
        guard let connection = input.savedConnection else { return }
        connections.removeAll { $0.connectionId == connection.connectionId }
        connections.append(connection)
        selectedConnection = connection.connectionId
        if hostSetup {
            let directory = AppStateStore.shared.deviceProjects
            await directory.discover(loadProjects: false)
            await directory.connect(connection)
        }
    }

    @MainActor private func saveWorkspace() async throws {
        let registration = try await client.registerWorkspace(connectionId: selectedConnection, rootPath: rootPath)
        await EntityAPIClient.shared.refreshWorkspaces()
        workspaceId = registration.workspace.workspaceId
        dismiss()
    }
}
